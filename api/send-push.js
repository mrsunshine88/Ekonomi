import webpush from 'web-push';
import { createClient } from '@supabase/supabase-js';
import {
  applyStrictCors,
  authenticateRequest,
  extractBearerToken,
  isValidUuid,
  timingSafeEqualStr,
  verifyInternalPushSecret,
  verifySystemAdmin,
} from './_auth.js';

export default async function handler(req, res) {
  const originAllowed = applyStrictCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(originAllowed ? 200 : 403).end();
  }

  if (!originAllowed) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const publicVapidKey = process.env.VITE_VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY;
  const privateVapidKey = process.env.VAPID_PRIVATE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({ error: 'Missing Supabase credentials' });
  }

  if (!publicVapidKey || !privateVapidKey) {
    return res.status(500).json({ error: 'Push notifications are not configured' });
  }

  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const supabase = createClient(supabaseUrl, supabaseServiceKey);
  const isInternalPush = verifyInternalPushSecret(req.headers, process.env.CRON_SECRET);
  const hasBearerHeader = extractBearerToken(req.headers) !== null;
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id.trim() : '';
  const visitorId = typeof payload.visitor_id === 'string' ? payload.visitor_id.trim() : '';

  let authenticatedUser = null;
  if (!isInternalPush) {
    if (hasBearerHeader) {
      const auth = await authenticateRequest(supabase, req);
      if (!auth.ok) {
        return res.status(auth.status).json({ error: auth.error });
      }
      authenticatedUser = auth.user;
    } else if (!isValidUuid(sessionId) || visitorId.length === 0) {
      return res.status(401).json({ error: 'Autentisering krävs.' });
    }
  }

  if (payload.action !== 'assigned') {
    return res.status(200).json({ message: 'Not an assignment event, ignored.' });
  }

  if (!isValidUuid(sessionId)) {
    return res.status(400).json({ error: 'Ogiltigt session_id.' });
  }

  try {
    // Verifiera faktiskt tilldelat ärende i databasen (lita aldrig på target_email från klienten)
    const { data: chatSession, error: sessionErr } = await supabase
      .from('chat_sessions')
      .select('id, user_id, visitor_id, status, assigned_to, assigned_name, ticket_type')
      .eq('id', sessionId)
      .maybeSingle();

    if (sessionErr) {
      console.error('Failed to verify chat session:', sessionErr);
      return res.status(500).json({ error: 'Kunde inte verifiera ärendet.' });
    }

    if (!chatSession) {
      return res.status(403).json({ error: 'Åtkomst nekad till detta ärende.' });
    }

    // Verifiera att anroparen är behörig för exakt denna session
    if (!isInternalPush) {
      if (authenticatedUser) {
        const isParticipant =
          chatSession.user_id === authenticatedUser.id ||
          chatSession.assigned_to === authenticatedUser.id;
        if (!isParticipant) {
          // Tillåt även verifierade supportagenter (t.ex. efter unclaim/omtilldelning till annan agent) samt systemadmins
          const { data: callerProfile } = await supabase
            .from('profiles')
            .select('chat_agent')
            .eq('id', authenticatedUser.id)
            .maybeSingle();
          const isSupportAgent = callerProfile?.chat_agent === true;
          if (!isSupportAgent) {
            const adminCheck = await verifySystemAdmin(supabase, authenticatedUser);
            if (!adminCheck.ok) {
              return res.status(403).json({ error: 'Åtkomst nekad till detta ärende.' });
            }
          }
        }
      } else {
        const isMatchingVisitor =
          chatSession.user_id === null &&
          typeof chatSession.visitor_id === 'string' &&
          timingSafeEqualStr(visitorId, chatSession.visitor_id);
        if (!isMatchingVisitor) {
          return res.status(403).json({ error: 'Åtkomst nekad till detta ärende.' });
        }
      }
    }

    if (chatSession.status !== 'assigned' || !chatSession.assigned_to) {
      return res.status(200).json({ success: true, sent: 0, failed: 0 });
    }

    // SE-110: Atomär push-deduplicering per (assigned_to, updated_at) så ChatBubble + SupportView
    // eller webhook_incoming_email aldrig skickar dubbla notiser för samma tilldelning
    const { data: pushClaimed, error: claimErr } = await supabase.rpc('claim_assignment_push', {
      p_session_id: sessionId,
    });
    if (claimErr) {
      console.error('Failed to claim assignment push:', claimErr);
      return res.status(500).json({ error: 'Kunde inte verifiera notisstatus.' });
    }
    if (pushClaimed === false) {
      return res.status(200).json({ success: true, sent: 0, failed: 0, deduplicated: true });
    }

    // Hämta tilldelad agents e-post från serverdata
    let targetEmail = chatSession.assigned_name || '';
    if (!targetEmail) {
      const { data: agentProfile } = await supabase
        .from('profiles')
        .select('email')
        .eq('id', chatSession.assigned_to)
        .maybeSingle();
      targetEmail = agentProfile?.email || '';
    }
    targetEmail = targetEmail.trim().toLowerCase();

    if (!targetEmail) {
      return res.status(200).json({ success: true, sent: 0, failed: 0 });
    }

    webpush.setVapidDetails(
      'mailto:support@smartekonomi.nu',
      publicVapidKey,
      privateVapidKey
    );

    const isEmailTicket = chatSession.ticket_type === 'email';
    const pushTitle = 'Nytt ärende tilldelat';
    const pushBody = isEmailTicket
      ? 'Du har blivit tilldelad ett nytt e-postärende.'
      : 'Du har blivit tilldelad en ny chatt.';

    const { data: subscriptions, error: subError } = await supabase
      .from('admin_push_subscriptions')
      .select('id, subscription')
      .eq('admin_email', targetEmail);

    if (subError) {
      console.error('Failed to fetch subscriptions:', subError);
      return res.status(500).json({ error: 'Kunde inte hämta push-prenumerationer.' });
    }

    if (!subscriptions || subscriptions.length === 0) {
      return res.status(200).json({ success: true, sent: 0, failed: 0 });
    }

    const pushPayload = JSON.stringify({
      title: pushTitle,
      body: pushBody,
      icon: '/icon-192x192.png',
      badge: '/icon-192x192.png',
      tag: 'ticket-assigned',
      data: { url: '/support' },
    });

    let sent = 0;
    let failed = 0;

    await Promise.all(
      subscriptions.map(async (record) => {
        try {
          const pushSubscription =
            typeof record.subscription === 'string'
              ? JSON.parse(record.subscription)
              : record.subscription;
          if (!pushSubscription || typeof pushSubscription !== 'object') {
            failed += 1;
            return;
          }
          await webpush.sendNotification(pushSubscription, pushPayload);
          sent += 1;
        } catch (pushErr) {
          failed += 1;
          // SE-015: Rensa permanenta dead-letter push-prenumerationer (404 / 410)
          if (pushErr && (pushErr.statusCode === 410 || pushErr.statusCode === 404)) {
            try {
              await supabase.from('admin_push_subscriptions').delete().eq('id', record.id);
            } catch {
              // Ignorera cleanup-fel så övriga utskick fortsätter
            }
          }
        }
      })
    );

    // Returnera aldrig privata push-endpoints eller VAPID-debuginfo (SE-004)
    return res.status(200).json({
      success: true,
      sent,
      failed,
    });
  } catch (error) {
    console.error('Push error:', error);
    return res.status(500).json({ error: 'Kunde inte skicka push-notis.' });
  }
}
