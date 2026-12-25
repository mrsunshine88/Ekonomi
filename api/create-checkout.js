import { createClient } from '@supabase/supabase-js';
import Stripe from 'stripe';
import { authenticateRequest, verifyHouseholdMembership } from './_auth.js';
import { resolveAppOrigin, sanitizeFunnelSessionId } from './_stripeHelpers.js';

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

  // 1. Verifiera Supabase JWT (SE-002)
  const auth = await authenticateRequest(supabase, req);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const householdId = body.householdId || null;
  if (!householdId) {
    return res.status(400).json({ error: 'Missing householdId' });
  }

  // 2. Verifiera hushållsmedlemskap (förhindrar IDOR)
  const membership = await verifyHouseholdMembership(supabase, auth.user.id, householdId);
  if (!membership.ok) {
    return res.status(membership.status).json({ error: membership.error });
  }

  // 3. Förvärva atomärt checkout-lås för hushållet (skyddar mot samtidiga checkouts, dubbla kunder & VIP/active, SE-002)
  const { data: lockResult, error: lockError } = await supabase.rpc('acquire_household_checkout_lock', {
    p_household_id: householdId,
    p_lock_seconds: 30,
  });

  if (lockError || !lockResult) {
    console.error('Checkout lock RPC error:', lockError);
    return res.status(500).json({ error: 'Kunde inte förbereda betalningssessionen.' });
  }

  if (!lockResult.ok) {
    if (lockResult.reason === 'already_subscribed') {
      return res.status(409).json({
        error: 'Hushållet har redan en aktiv prenumeration eller VIP-status.',
      });
    }
    if (lockResult.reason === 'checkout_in_progress') {
      return res.status(409).json({
        error: 'En betalning pågår redan för detta hushåll. Vänta ett ögonblick och försök igen.',
      });
    }
    return res.status(404).json({ error: 'Hushållet hittades inte.' });
  }

  let customerIdToPersist = lockResult.stripe_customer_id || null;
  let responseStatus = 500;
  let responseBody = { error: 'Kunde inte starta betalningssessionen.' };

  try {
    // 4. Hämta Stripe-nycklar och kontrollera att de är icke-tomma (SE-017)
    const { data: secrets, error: secretsError } = await supabase
      .from('admin_secrets')
      .select('key, value')
      .in('key', ['STRIPE_SECRET_KEY', 'STRIPE_PRICE_ID']);

    if (secretsError || !Array.isArray(secrets)) {
      responseStatus = 500;
      responseBody = { error: 'Stripe is not configured in Admin Dashboard.' };
    } else {
      const stripeSecret = (secrets.find((s) => s.key === 'STRIPE_SECRET_KEY')?.value || '').trim();
      const priceId = (secrets.find((s) => s.key === 'STRIPE_PRICE_ID')?.value || '').trim();

      if (!stripeSecret || !priceId) {
        responseStatus = 500;
        responseBody = { error: 'Incomplete Stripe configuration.' };
      } else {
        const stripe = new Stripe(stripeSecret, { apiVersion: '2023-10-16' });

        // 5. Återanvänd befintlig Stripe-kund (ingen ny 14-dagars provperiod), eller skapa kund 1 gång för ny kund
        const isReturningCustomer = Boolean(lockResult.stripe_customer_id);
        if (!customerIdToPersist) {
          const customer = await stripe.customers.create({
            email: auth.user.email || undefined,
            metadata: {
              household_id: householdId,
            },
          });
          customerIdToPersist = customer.id;
        }

        // Använd server-side APP_URL (aldrig obetrodd req.headers.host, SE-010)
        const origin = resolveAppOrigin(process.env);
        const funnelSessionId = sanitizeFunnelSessionId(body.funnelSessionId);

        const metadata = {
          household_id: householdId,
          user_id: auth.user.id,
        };
        if (funnelSessionId) {
          metadata.funnel_session_id = funnelSessionId;
        }

        const subscriptionData = {
          metadata: {
            household_id: householdId,
          },
        };
        if (!isReturningCustomer) {
          subscriptionData.trial_period_days = 14;
        }

        const session = await stripe.checkout.sessions.create({
          payment_method_types: ['card'],
          line_items: [
            {
              price: priceId,
              quantity: 1,
            },
          ],
          mode: 'subscription',
          success_url: `${origin}?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: origin,
          customer: customerIdToPersist,
          client_reference_id: householdId,
          metadata,
          subscription_data: subscriptionData,
        });

        responseStatus = 200;
        responseBody = { url: session.url };
      }
    }
  } catch (error) {
    console.error('Stripe Checkout Error:', error);
    responseStatus = 500;
    responseBody = { error: 'Kunde inte starta betalningssessionen.' };
  } finally {
    // Släpp alltid checkout-låset och spara eventuell nyskapad stripe_customer_id INNAN HTTP-svaret skickas
    try {
      const { error: releaseError } = await supabase.rpc('release_household_checkout_lock', {
        p_household_id: householdId,
        p_stripe_customer_id: customerIdToPersist,
      });
      if (releaseError) {
        console.error('Failed to release household checkout lock:', releaseError);
      }
    } catch (releaseErr) {
      console.error('Unexpected error releasing household checkout lock:', releaseErr);
    }
  }

  return res.status(responseStatus).json(responseBody);
}
