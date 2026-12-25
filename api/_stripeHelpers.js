/**
 * Rena Stripe-säkerhets- och affärsregelfunktioner (Etapp 2).
 * Täcker: SE-002, SE-008, SE-010, SE-017, SE-095, SE-102, SE-103.
 */

export const REQUIRED_STRIPE_SECRET_KEYS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_ID',
];

export const DEFAULT_APP_ORIGIN = 'https://www.smartekonomi.nu';

/**
 * Kontrollerar att samtliga 3 obligatoriska Stripe-nycklar finns och är icke-tomma (SE-095).
 */
export function evaluateStripeConfig(secretRows) {
  const present = new Set();
  if (Array.isArray(secretRows)) {
    for (const row of secretRows) {
      if (row && typeof row.value === 'string' && row.value.trim().length > 0) {
        present.add(row.key);
      }
    }
  }

  const missingKeys = REQUIRED_STRIPE_SECRET_KEYS.filter((k) => !present.has(k));
  if (missingKeys.length > 0) {
    return {
      active: false,
      missingKeys,
      reason: `Saknar konfiguration: ${missingKeys.join(', ')}`,
    };
  }

  return {
    active: true,
    missingKeys: [],
  };
}

/**
 * Returnerar server-side godkänd origin för Stripe redirect-URL:er (SE-010).
 * Litar ALDRIG på klientens Host-header.
 */
export function resolveAppOrigin(env = process.env) {
  const safeEnv = env || {};
  if (typeof safeEnv.APP_URL === 'string') {
    try {
      const parsed = new URL(safeEnv.APP_URL);
      const isProd = safeEnv.VERCEL_ENV === 'production' || safeEnv.NODE_ENV === 'production';
      if (parsed.protocol === 'https:') {
        return parsed.origin;
      }
      if (!isProd && parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
        return parsed.origin;
      }
    } catch {
      // Fall tillbaka på kanonisk produktionsdomän
    }
  }
  return DEFAULT_APP_ORIGIN;
}

/**
 * Mappar en enskild Stripe-prenumerationsstatus till SmartEkonomis hushållsstatus.
 */
export function mapStripeSubscriptionStatus(stripeStatus) {
  if (stripeStatus === 'active' || stripeStatus === 'trialing') {
    return 'active';
  }
  if (stripeStatus === 'past_due' || stripeStatus === 'unpaid' || stripeStatus === 'incomplete') {
    return 'past_due';
  }
  if (stripeStatus === 'canceled' || stripeStatus === 'incomplete_expired' || stripeStatus === 'paused') {
    return 'canceled';
  }
  return null;
}

/**
 * Beräknar auktoritativ hushållsstatus från en kunds samtliga Stripe-prenumerationer (SE-102).
 * Prioriteringsordning (högst vinner):
 *   1. active / trialing -> 'active' (skyddar mot sena delete-event från en äldre uppsagd prenumeration)
 *   2. past_due / unpaid / incomplete -> 'past_due'
 *   3. canceled / incomplete_expired / paused -> 'canceled'
 */
export function resolveAuthoritativeStatusFromSubscriptions(subscriptions) {
  if (!Array.isArray(subscriptions)) {
    return { status: null, subscriptionId: null };
  }

  let bestStatus = null;
  let bestSubscriptionId = null;
  let bestRank = 0;

  for (const sub of subscriptions) {
    if (!sub) {
      continue;
    }
    const mapped = mapStripeSubscriptionStatus(sub.status);
    let rank = 0;
    if (mapped === 'active') {
      rank = 3;
    } else if (mapped === 'past_due') {
      rank = 2;
    } else if (mapped === 'canceled') {
      rank = 1;
    }
    if (rank > bestRank) {
      bestRank = rank;
      bestStatus = mapped;
      bestSubscriptionId = typeof sub.id === 'string' ? sub.id : null;
    }
  }

  return {
    status: bestStatus,
    subscriptionId: bestSubscriptionId,
  };
}

/**
 * Sanerar funnel_session_id från klienten innan det sparas i Stripe metadata (SE-103).
 */
export function sanitizeFunnelSessionId(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    return null;
  }
  return trimmed;
}

/**
 * Extraherar ett Stripe-objekt-ID säkert oavsett om fältet är en sträng ('cus_123')
 * eller ett expanderat Stripe-objekt ({ id: 'cus_123' }).
 */
export function extractStripeId(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (value && typeof value.id === 'string') {
    const trimmed = value.id.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/**
 * Avgör om ett checkout.session.completed-event ska behandlas som en giltig prenumeration.
 * Ignorerar icke-prenumerationslägen och avvisar obetalda ('unpaid') sessioner,
 * medan 'paid' och 'no_payment_required' (t.ex. 14 dagars provperiod) godtas.
 */
export function isEligibleSubscriptionCheckout(sessionObj) {
  if (!sessionObj || typeof sessionObj !== 'object') {
    return false;
  }
  if (typeof sessionObj.mode === 'string' && sessionObj.mode !== 'subscription') {
    return false;
  }
  if (sessionObj.payment_status === 'unpaid') {
    return false;
  }
  return true;
}

/**
 * Avgör fallback-målstatus enbart från Stripe-eventet när auktoritativ prenumerationslista är tom.
 */
export function getFallbackStatusForWebhookEvent(eventType, eventObject) {
  if (eventType === 'checkout.session.completed') {
    return isEligibleSubscriptionCheckout(eventObject) ? 'active' : null;
  }
  if (eventType === 'invoice.payment_succeeded') {
    return 'active';
  }
  if (eventType === 'invoice.payment_failed') {
    return 'past_due';
  }
  if (eventType === 'customer.subscription.deleted') {
    return 'canceled';
  }
  if (eventType === 'customer.subscription.created' || eventType === 'customer.subscription.updated') {
    return mapStripeSubscriptionStatus(eventObject ? eventObject.status : null);
  }
  return null;
}
