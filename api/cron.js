import { createClient } from '@supabase/supabase-js';
import webpush from 'web-push';
import { verifyCronSecret } from './_auth.js';
import {
  buildReminderPushPayload,
  chunkItems,
  filterEligibleReminderHouseholds,
  getDispatchDateIso,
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
    const dispatchDate = getDispatchDateIso(nowDate);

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

      // SE-112: Atomär daglig idempotensreservering per (household_id, target_month_id, dispatch_date)
      // Förhindrar dubbla utskick vid samtidiga eller upprepade cron-anrop samma dag
      const { data: claimedRows, error: claimErr } = await supabase.rpc('claim_cron_reminder_dispatches', {
        p_household_ids: unhandledHhIds,
        p_target_month_id: targetMonthId,
        p_dispatch_date: dispatchDate,
      });

      if (claimErr) throw claimErr;

      const claimedHhIds = (claimedRows || []).map((r) => r.household_id).filter(Boolean);
      if (claimedHhIds.length === 0) continue;

      const releaseClaims = async (idsToRelease) => {
        for (const hhId of idsToRelease) {
          const { error: relErr } = await supabase.rpc('release_cron_reminder_dispatch', {
            p_household_id: hhId,
            p_target_month_id: targetMonthId,
            p_dispatch_date: dispatchDate,
          });
          if (relErr) {
            console.error('Failed to release cron claim:', relErr);
          }
        }
      };

      const { data: profiles, error: profilesErr } = await supabase
        .from('profiles')
        .select('id, household_id')
        .in('household_id', claimedHhIds);

      if (profilesErr) {
        await releaseClaims(claimedHhIds);
        throw profilesErr;
      }
      if (!profiles || profiles.length === 0) continue;

      const userToHousehold = new Map();
      const userIds = [];
      for (const p of profiles) {
        userIds.push(p.id);
        if (p.household_id) userToHousehold.set(p.id, p.household_id);
      }

      const { data: subs, error: subsErr } = await supabase
        .from('push_subscriptions')
        .select('id, user_id, subscription')
        .in('user_id', userIds);

      if (subsErr) {
        await releaseClaims(claimedHhIds);
        throw subsErr;
      }
      if (!subs || subs.length === 0) continue;

      // Begränsad parallell push-leverans i batchar om 25 med per-hushåll-spårning för säker retry
      const hhStats = new Map();
      const deadLetterIds = [];
      for (const subBatch of chunkItems(subs, 25)) {
        const results = await Promise.allSettled(
          subBatch.map(async (subRow) => {
            const hhId = userToHousehold.get(subRow.user_id) || null;
            try {
              await webpush.sendNotification(subRow.subscription, payload);
              return { ok: true, deadLetter: false, id: subRow.id, hhId };
            } catch (pushErr) {
              const statusCode = pushErr && pushErr.statusCode;
              if (statusCode === 410 || statusCode === 404) {
                return { ok: false, deadLetter: true, id: subRow.id, hhId };
              }
              console.error('Fel vid push:', pushErr);
              return { ok: false, deadLetter: false, id: subRow.id, hhId };
            }
          })
        );

        for (const r of results) {
          if (r.status === 'fulfilled') {
            if (r.value.ok) sentCount++;
            if (r.value.deadLetter) deadLetterIds.push(r.value.id);
            if (r.value.hhId) {
              const stat = hhStats.get(r.value.hhId) || { ok: 0, transientFail: 0 };
              if (r.value.ok) stat.ok++;
              else if (!r.value.deadLetter) stat.transientFail++;
              hhStats.set(r.value.hhId, stat);
            }
          }
        }
      }

      // Släpp reserveringen enbart för hushåll där ALLA utskick misslyckades med temporärt fel
      const failedHhIds = [];
      for (const [hhId, stat] of hhStats.entries()) {
        if (stat.ok === 0 && stat.transientFail > 0) {
          failedHhIds.push(hhId);
        }
      }
      if (failedHhIds.length > 0) {
        await releaseClaims(failedHhIds);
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
