import { createClient } from '@supabase/supabase-js';
import webpush from 'web-push';
import { verifyCronSecret } from './_auth.js';
import {
  buildReminderPushPayload,
  chunkItems,
  filterEligibleReminderHouseholds,
  getMatchingReminderDays,
  getReminderTargetMonthId,
} from './_cronHelpers.js';

export default async function handler(req, res) {
  // Verifiera fail-closed att anropet kommer från Vercel Cron (SE-003)
  const cronAuth = verifyCronSecret(req.headers, process.env.CRON_SECRET);
  if (!cronAuth.ok) {
    return res.status(cronAuth.status).end(cronAuth.error);
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const vapidPublicKey = process.env.VITE_VAPID_PUBLIC_KEY;
  const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;

  if (!supabaseUrl || !supabaseServiceKey || !vapidPublicKey || !vapidPrivateKey) {
    return res.status(500).json({ error: 'Missing environment variables' });
  }

  webpush.setVapidDetails(
    'mailto:support@smartekonomi.nu',
    vapidPublicKey,
    vapidPrivateKey
  );

  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  try {
    const nowDate = new Date();
    const matchingDays = getMatchingReminderDays(nowDate);
    const targetMonthId = getReminderTargetMonthId(nowDate);

    // SE-013: Inkludera reminder_day 29-31 på månadens sista dag i kortare månader
    const { data: rawHouseholds, error: hhErr } = await supabase
      .from('household_settings')
      .select('household_id, reminder_day, enable_management_buttons')
      .in('reminder_day', matchingDays);

    if (hhErr) throw hhErr;

    // SE-011: Filtrera bort hushåll med enable_management_buttons === false
    const households = filterEligibleReminderHouseholds(rawHouseholds);
    if (households.length === 0) {
      return res.status(200).json({ message: 'Inga hushåll att påminna idag.', sent: 0 });
    }

    const payload = buildReminderPushPayload();
    const householdChunks = chunkItems(households, 500);
    let sentCount = 0;

    for (const chunk of householdChunks) {
      const hhIds = chunk.map((hh) => hh.household_id);

      // SE-012: Kontrollera { error } på varje fråga — skicka aldrig falska påminnelser vid DB-fel
      const { data: handled, error: handledErr } = await supabase
        .from('month_handled_payments')
        .select('household_id')
        .in('household_id', hhIds)
        .eq('month_id', targetMonthId)
        .eq('is_handled', true);

      if (handledErr) throw handledErr;

      const handledSet = new Set((handled || []).map((h) => h.household_id));
      const unhandledHhIds = hhIds.filter((id) => !handledSet.has(id));
      if (unhandledHhIds.length === 0) continue;

      const { data: profiles, error: profilesErr } = await supabase
        .from('profiles')
        .select('id')
        .in('household_id', unhandledHhIds);

      if (profilesErr) throw profilesErr;
      if (!profiles || profiles.length === 0) continue;

      const userIds = profiles.map((p) => p.id);
      const { data: subs, error: subsErr } = await supabase
        .from('push_subscriptions')
        .select('id, subscription')
        .in('user_id', userIds);

      if (subsErr) throw subsErr;
      if (!subs || subs.length === 0) continue;

      // Begränsad parallell push-leverans i batchar om 25
      const deadLetterIds = [];
      for (const subBatch of chunkItems(subs, 25)) {
        const results = await Promise.allSettled(
          subBatch.map(async (subRow) => {
            try {
              await webpush.sendNotification(subRow.subscription, payload);
              return { ok: true, deadLetter: false, id: subRow.id };
            } catch (pushErr) {
              const statusCode = pushErr && pushErr.statusCode;
              if (statusCode === 410 || statusCode === 404) {
                return { ok: false, deadLetter: true, id: subRow.id };
              }
              console.error('Fel vid push:', pushErr);
              return { ok: false, deadLetter: false, id: subRow.id };
            }
          })
        );

        for (const r of results) {
          if (r.status === 'fulfilled') {
            if (r.value.ok) sentCount++;
            if (r.value.deadLetter) deadLetterIds.push(r.value.id);
          }
        }
      }

      if (deadLetterIds.length > 0) {
        const { error: deleteErr } = await supabase
          .from('push_subscriptions')
          .delete()
          .in('id', deadLetterIds);
        if (deleteErr) {
          console.error('Dead-letter cleanup error:', deleteErr);
        }
      }
    }

    return res.status(200).json({ success: true, sent: sentCount });
  } catch (error) {
    console.error('Cron error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
