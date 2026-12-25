import { createClient } from '@supabase/supabase-js';
import Stripe from 'stripe';
import { authenticateRequest, verifyHouseholdMembership } from './_auth.js';
import { resolveAppOrigin } from './_stripeHelpers.js';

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

  // 1. Verifiera Supabase JWT (SE-001)
  const auth = await authenticateRequest(supabase, req);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const householdId = req.body && typeof req.body === 'object' ? req.body.householdId : null;
  if (!householdId) {
    return res.status(400).json({ error: 'Missing householdId' });
  }

  // 2. Verifiera att användaren faktiskt tillhör angivet hushåll (förhindrar IDOR)
  const membership = await verifyHouseholdMembership(supabase, auth.user.id, householdId);
  if (!membership.ok) {
    return res.status(membership.status).json({ error: membership.error });
  }

  try {
    // 3. Fetch household to get Stripe Customer ID
    const { data: hh, error: hhError } = await supabase
      .from('households')
      .select('stripe_customer_id')
      .eq('id', householdId)
      .single();

    if (hhError) {
      console.error('Stripe Portal Household Lookup Error:', hhError);
      return res.status(500).json({ error: 'Kunde inte hämta hushållsuppgifter.' });
    }

    if (!hh || !hh.stripe_customer_id) {
      return res.status(400).json({ error: 'No active subscription found for this household.' });
    }

    // 4. Fetch Stripe secret
    const { data: secrets, error: secretError } = await supabase
      .from('admin_secrets')
      .select('value')
      .eq('key', 'STRIPE_SECRET_KEY')
      .single();

    const stripeSecret = typeof secrets?.value === 'string' ? secrets.value.trim() : '';
    if (secretError || !stripeSecret) {
      return res.status(500).json({ error: 'Stripe is not configured in Admin Dashboard.' });
    }

    const stripe = new Stripe(stripeSecret, { apiVersion: '2023-10-16' });

    // Använd server-side konfigurerad APP_URL (aldrig obetrodd req.headers.host, SE-010)
    const origin = resolveAppOrigin(process.env);

    const session = await stripe.billingPortal.sessions.create({
      customer: hh.stripe_customer_id,
      return_url: origin,
    });

    return res.status(200).json({ url: session.url });
  } catch (error) {
    console.error('Stripe Portal Error:', error);
    return res.status(500).json({ error: 'Kunde inte öppna prenumerationsportalen.' });
  }
}
