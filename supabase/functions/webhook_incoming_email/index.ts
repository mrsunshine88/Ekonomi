import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { validatePostmarkPayload, verifyPostmarkWebhookAuth } from '../_shared/auth.ts'

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 405,
    })
  }

  // Fail-closed Postmark-autentisering (SE-006)
  const authCheck = verifyPostmarkWebhookAuth(req.headers, Deno.env.get('POSTMARK_WEBHOOK_SECRET'))
  if (!authCheck.ok) {
    return new Response(JSON.stringify({ error: authCheck.error }), {
      headers: { 'Content-Type': 'application/json' },
      status: authCheck.status,
    })
  }

  let rawPayload: unknown
  try {
    rawPayload = await req.json()
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 400,
    })
  }

  const parsed = validatePostmarkPayload(rawPayload)
  if (!parsed.ok) {
    return new Response(JSON.stringify({ error: parsed.error }), {
      headers: { 'Content-Type': 'application/json' },
      status: parsed.status,
    })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  if (!supabaseUrl || !supabaseServiceKey) {
    return new Response(JSON.stringify({ error: 'Server configuration error' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 500,
    })
  }

  try {
    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey)

    // SE-014: Skapa ärende + meddelande i en enda atomär DB-transaktion innan auto-assign
    const { data, error } = await supabaseClient.rpc('ingest_incoming_email_ticket', {
      p_from_email: parsed.fromEmail,
      p_to_email: parsed.toEmail,
      p_subject: parsed.subject,
      p_body: parsed.body,
    })

    if (error || !data?.session_id) {
      throw error ?? new Error('Atomic email ingest returned no session_id')
    }

    // SE-110: Ersätter borttagna on_ticket_assigned_send_push — skicka autentiserad server-till-server
    // pushnotis om mejlet direkt tilldelades en ledig agent (även om agentens flik är stängd)
    const cronSecret = (Deno.env.get('CRON_SECRET') ?? '').trim()
    if (data.status === 'assigned' && data.assigned_to && cronSecret.length > 0) {
      const appUrl = (Deno.env.get('APP_URL') ?? 'https://www.smartekonomi.nu').replace(/\/+$/, '')
      try {
        await fetch(`${appUrl}/api/send-push`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Push-Secret': cronSecret,
          },
          body: JSON.stringify({
            action: 'assigned',
            session_id: data.session_id,
          }),
        })
      } catch (pushErr) {
        console.error('Best-effort assignment push failed (ticket still saved):', pushErr)
      }
    }

    return new Response(JSON.stringify({ success: true, session_id: data.session_id }), {
      headers: { 'Content-Type': 'application/json' },
      status: 200,
    })
  } catch (error) {
    console.error('Webhook error:', error)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 500,
    })
  }
})
