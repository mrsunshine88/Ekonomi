import { createClient } from '@supabase/supabase-js';
import { authenticateRequest, verifySystemAdmin } from './_auth.js';
import { evaluateStripeConfig, REQUIRED_STRIPE_SECRET_KEYS } from './_stripeHelpers.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({ active: false, reason: 'Missing server configuration' });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  // Verifiera systemadmin-JWT (SE-095)
  const auth = await authenticateRequest(supabase, req);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const adminCheck = await verifySystemAdmin(supabase, auth.user);
  if (!adminCheck.ok) {
    return res.status(adminCheck.status).json({ error: adminCheck.error });
  }

  try {
    // Kontrollera samtliga 3 obligatoriska Stripe-nycklar utan att någonsin returnera värden (SE-095)
    const { data, error } = await supabase
      .from('admin_secrets')
      .select('key, value')
      .in('key', REQUIRED_STRIPE_SECRET_KEYS);

    if (error) {
      return res.status(500).json({ active: false, reason: 'Database query failed' });
    }

    const status = evaluateStripeConfig(data);
    return res.status(200).json(status);
  } catch {
    return res.status(500).json({ active: false, reason: 'Internal error' });
  }
}
