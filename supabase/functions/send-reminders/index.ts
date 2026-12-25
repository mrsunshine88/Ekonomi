import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import webpush from 'npm:web-push'
import { verifyBearerSecret } from '../_shared/auth.ts'

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY') ?? ''
const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY') ?? ''

if (vapidPublicKey && vapidPrivateKey) {
  webpush.setVapidDetails(
    'mailto:support@smartekonomi.nu',
    vapidPublicKey,
    vapidPrivateKey
  )
}

const supabase = createClient(supabaseUrl, supabaseServiceKey)

function getReminderTargetMonthId(nowDate: Date): string {
  const year = nowDate.getUTCFullYear()
  const monthIndex = nowDate.getUTCMonth()
  const day = nowDate.getUTCDate()
  const targetIndex = day >= 20 ? monthIndex + 1 : monthIndex
  const targetYear = year + Math.floor(targetIndex / 12)
  const targetMonth = (targetIndex % 12) + 1
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}`
}

function getMatchingReminderDays(nowDate: Date): number[] {
  const year = nowDate.getUTCFullYear()
  const monthIndex = nowDate.getUTCMonth()
  const day = nowDate.getUTCDate()
  const lastDayOfMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
  if (day === lastDayOfMonth) {
    return Array.from({ length: 31 - day + 1 }, (_, i) => day + i)
  }
  return [day]
}

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const authCheck = verifyBearerSecret(req.headers, Deno.env.get('CRON_SECRET'))
  if (!authCheck.ok) {
    return new Response(JSON.stringify({ error: authCheck.error }), {
      status: authCheck.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  if (!supabaseUrl || !supabaseServiceKey || !vapidPublicKey || !vapidPrivateKey) {
    return new Response(JSON.stringify({ error: 'Missing server configuration' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  try {
    const nowDate = new Date()
    const matchingDays = getMatchingReminderDays(nowDate)
    const targetMonthId = getReminderTargetMonthId(nowDate)

    // SE-011 & SE-013: Inkludera enable_management_buttons samt reminder_day 29-31 i kortare månader
    const { data: rawHouseholds, error: hhErr } = await supabase
      .from('household_settings')
      .select('household_id, reminder_day, enable_management_buttons')
      .in('reminder_day', matchingDays)

    if (hhErr) throw hhErr
    const households = (rawHouseholds || []).filter(
      (hh) => Boolean(hh.household_id) && hh.enable_management_buttons !== false
    )
    if (households.length === 0) {
      return new Response(JSON.stringify({ message: "Inga hushåll att påminna idag.", sent: 0 }), {
        headers: { "Content-Type": "application/json" },
      })
    }

    let sentCount = 0
    const CHUNK_SIZE = 500

    const chunkArray = <T>(arr: T[], size: number): T[][] => {
      const result: T[][] = []
      for (let i = 0; i < arr.length; i += size) {
        result.push(arr.slice(i, i + size))
      }
      return result
    }

    const householdChunks = chunkArray(households, CHUNK_SIZE)

    for (const chunk of householdChunks) {
      const hhIds = chunk.map(hh => hh.household_id)

      // SE-012: Kontrollera { error } — skicka aldrig falska påminnelser vid DB-fel
      const { data: handled, error: handledErr } = await supabase
        .from('month_handled_payments')
        .select('household_id')
        .in('household_id', hhIds)
        .eq('month_id', targetMonthId)
        .eq('is_handled', true)

      if (handledErr) throw handledErr

      const handledSet = new Set((handled || []).map(h => h.household_id))
      const unhandledHhIds = hhIds.filter(id => !handledSet.has(id))

      if (unhandledHhIds.length === 0) continue

      const { data: profiles, error: profilesErr } = await supabase
        .from('profiles')
        .select('id')
        .in('household_id', unhandledHhIds)

      if (profilesErr) throw profilesErr
      if (!profiles || profiles.length === 0) continue
      const userIds = profiles.map(p => p.id)

      const { data: subs, error: subsErr } = await supabase
        .from('push_subscriptions')
        .select('id, subscription')
        .in('user_id', userIds)

      if (subsErr) throw subsErr
      if (!subs || subs.length === 0) continue

      // SE-016: Distinkt tag + både toppnivå url och data.url
      const payload = JSON.stringify({
        title: 'Dags att fixa ekonomin! 💸',
        body: 'Ni har obetalda eller ohanterade gemensamma räkningar för denna månad.',
        icon: '/icon-192x192.png',
        badge: '/icon-192x192.png',
        tag: 'bill-reminder',
        url: '/',
        data: { url: '/' },
      })

      const deadLetterIds: string[] = []
      for (const subBatch of chunkArray(subs, 25)) {
        const results = await Promise.allSettled(
          subBatch.map(async (subRow) => {
            try {
              await webpush.sendNotification(subRow.subscription, payload)
              return { success: true, deadLetter: false, id: subRow.id }
            } catch (pushErr: unknown) {
              const statusCode =
                typeof pushErr === 'object' && pushErr !== null && 'statusCode' in pushErr
                  ? (pushErr as { statusCode?: number }).statusCode
                  : undefined
              if (statusCode === 410 || statusCode === 404) {
                return { success: false, deadLetter: true, id: subRow.id }
              }
              console.error("Fel vid push:", pushErr)
              return { success: false, deadLetter: false, id: subRow.id }
            }
          })
        )

        for (const res of results) {
          if (res.status === 'fulfilled') {
            if (res.value.success) sentCount++
            if (res.value.deadLetter) deadLetterIds.push(res.value.id)
          }
        }
      }

      if (deadLetterIds.length > 0) {
        const { error: deleteErr } = await supabase
          .from('push_subscriptions')
          .delete()
          .in('id', deadLetterIds)
        if (deleteErr) {
          console.error('Dead-letter cleanup error:', deleteErr)
        }
      }
    }

    return new Response(JSON.stringify({ success: true, sent: sentCount }), {
      headers: { "Content-Type": "application/json" },
    })
  } catch (error: unknown) {
    console.error('send-reminders error:', error)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    })
  }
})
