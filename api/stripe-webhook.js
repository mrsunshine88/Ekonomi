import { createClient } from '@supabase/supabase-js';
import Stripe from 'stripe';
import { isValidUuid } from './_auth.js';
import {
  extractStripeId,
  getFallbackStatusForWebhookEvent,
  isEligibleSubscriptionCheckout,
  resolveAuthoritativeStatusFromSubscriptions,
  sanitizeFunnelSessionId,
} from './_stripeHelpers.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const SUPPORTED_WEBHOOK_EVENTS = new Set([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
]);

const buffer = async (readable) => {
  const chunks = [];
  for await (const chunk of readable) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({ error: 'Missing Supabase credentials' });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  try {
    // 1. Hämta och validera icke-tomma Stripe-hemligheter (SE-017)
    const { data: secrets, error: secretsError } = await supabase
      .from('admin_secrets')
      .select('key, value')
      .in('key', ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);

    if (secretsError || !Array.isArray(secrets)) {
      return res.status(500).json({ error: 'Stripe secrets not configured.' });
    }

    const stripeSecret = (secrets.find((s) => s.key === 'STRIPE_SECRET_KEY')?.value || '').trim();
    const webhookSecret = (secrets.find((s) => s.key === 'STRIPE_WEBHOOK_SECRET')?.value || '').trim();

    if (!stripeSecret || !webhookSecret) {
      return res.status(500).json({ error: 'Incomplete Stripe webhook configuration.' });
    }

    const signature = req.headers ? req.headers['stripe-signature'] : null;
    if (typeof signature !== 'string' || signature.trim().length === 0) {
      return res.status(400).json({ error: 'Missing stripe-signature header.' });
    }

    const stripe = new Stripe(stripeSecret, { apiVersion: '2023-10-16' });

    // 2. Läs raw body och verifiera kryptografisk Stripe-signatur
    const reqBuffer = await buffer(req);
    let event;
    try {
      event = stripe.webhooks.constructEvent(reqBuffer, signature, webhookSecret);
    } catch (err) {
      console.error('Webhook signature verification failed:', err.message);
      return res.status(400).json({ error: 'Invalid webhook signature.' });
    }

    if (!SUPPORTED_WEBHOOK_EVENTS.has(event.type)) {
      return res.status(200).json({ received: true, ignored: true });
    }

    const obj = event.data && event.data.object ? event.data.object : {};

    if (event.type === 'checkout.session.completed' && !isEligibleSubscriptionCheckout(obj)) {
      return res.status(200).json({ received: true, ignored: true });
    }

    const customerId = extractStripeId(obj.customer);
    const rawHouseholdId = obj.client_reference_id || obj.metadata?.household_id || null;
    const householdId = isValidUuid(rawHouseholdId) ? rawHouseholdId.trim() : null;
    const rawUserId = obj.metadata?.user_id || null;
    const userId = isValidUuid(rawUserId) ? rawUserId.trim() : null;
    const funnelSessionId = sanitizeFunnelSessionId(obj.metadata?.funnel_session_id);

    // 3. Auktoritativ statusverifiering mot Stripe API (löser identiska event.created, sena event & multipla prenumerationer, SE-102)
    let authoritativeStatus = null;
    let authoritativeSubscriptionId =
      extractStripeId(obj.subscription) ||
      (event.type.startsWith('customer.subscription.') ? extractStripeId(obj.id) : null);

    if (customerId) {
      const subList = await stripe.subscriptions.list({
        customer: customerId,
        status: 'all',
        limit: 100,
      });
      const resolved = resolveAuthoritativeStatusFromSubscriptions(subList?.data);
      if (resolved.status) {
        authoritativeStatus = resolved.status;
        authoritativeSubscriptionId = resolved.subscriptionId || authoritativeSubscriptionId;
      }
    }

    const targetStatus = authoritativeStatus || getFallbackStatusForWebhookEvent(event.type, obj);

    // 4. Exekvera idempotens + hushållsuppdatering (inkl. VIP-skydd) + funnel_events i EN atomär DB-transaktion (SE-008, SE-102, SE-103)
    const { data: rpcResult, error: rpcError } = await supabase.rpc('process_stripe_webhook_event', {
      p_event_id: event.id,
      p_event_type: event.type,
      p_event_created: typeof event.created === 'number' ? event.created : 0,
      p_household_id: householdId,
      p_customer_id: customerId,
      p_subscription_id: authoritativeSubscriptionId,
      p_target_status: targetStatus,
      p_funnel_session_id: funnelSessionId,
      p_user_id: userId,
    });

    if (rpcError) {
      console.error('Atomic webhook processing failed (returning 500 for Stripe retry):', rpcError);
      return res.status(500).json({ error: 'Webhook processing failed.' });
    }

    return res.status(200).json({
      received: true,
      duplicate: Boolean(rpcResult?.duplicate),
    });
  } catch (error) {
    console.error('Webhook handler error:', error);
    return res.status(500).json({ error: 'Webhook processing failed.' });
  }
}
