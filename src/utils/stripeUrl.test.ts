import { describe, it, expect } from 'vitest';
import { isValidStripeRedirectUrl } from './stripeUrl';

describe('src/utils/stripeUrl.ts (SE-060)', () => {
  it('godtar enbart https:// på checkout.stripe.com och billing.stripe.com', () => {
    expect(isValidStripeRedirectUrl('https://checkout.stripe.com/c/pay/cs_test_123')).toBe(true);
    expect(isValidStripeRedirectUrl('https://billing.stripe.com/p/session/bps_test_123')).toBe(true);

    expect(isValidStripeRedirectUrl('http://checkout.stripe.com/c/pay/cs_test_123')).toBe(false);
    expect(isValidStripeRedirectUrl('https://evil.example/checkout.stripe.com')).toBe(false);
    expect(isValidStripeRedirectUrl('https://checkout.stripe.com.evil.example/pay')).toBe(false);
    expect(isValidStripeRedirectUrl('javascript:alert(1)')).toBe(false);
    expect(isValidStripeRedirectUrl('not-a-url')).toBe(false);
    expect(isValidStripeRedirectUrl('')).toBe(false);
    expect(isValidStripeRedirectUrl(null)).toBe(false);
    expect(isValidStripeRedirectUrl(undefined)).toBe(false);
    expect(isValidStripeRedirectUrl({ toString: () => 'https://checkout.stripe.com/pay' })).toBe(false);
  });
});
