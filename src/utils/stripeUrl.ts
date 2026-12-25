/**
 * Validerar att en omdirigeringslänk från betalnings-API verkligen pekar mot
 * Stripes officiella HTTPS-domäner innan window.location.href uppdateras (SE-060).
 */

const ALLOWED_STRIPE_HOSTS = new Set(['checkout.stripe.com', 'billing.stripe.com']);

export function isValidStripeRedirectUrl(url: unknown): url is string {
  if (typeof url !== 'string') {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && ALLOWED_STRIPE_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}
