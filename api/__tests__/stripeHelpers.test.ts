import { describe, it, expect } from 'vitest';
import {
  REQUIRED_STRIPE_SECRET_KEYS,
  DEFAULT_APP_ORIGIN,
  evaluateStripeConfig,
  resolveAppOrigin,
  mapStripeSubscriptionStatus,
  resolveAuthoritativeStatusFromSubscriptions,
  sanitizeFunnelSessionId,
  extractStripeId,
  isEligibleSubscriptionCheckout,
  getFallbackStatusForWebhookEvent,
} from '../_stripeHelpers.js';

describe('api/_stripeHelpers.js – komplett säkerhets- & mutationssvit', () => {
  it('exponerar konstanter för 3 obligatoriska nycklar och standarddomän', () => {
    expect(REQUIRED_STRIPE_SECRET_KEYS).toEqual([
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'STRIPE_PRICE_ID',
    ]);
    expect(DEFAULT_APP_ORIGIN).toBe('https://www.smartekonomi.nu');
  });

  it('evaluateStripeConfig kräver samtliga 3 nycklar med icke-tomma strängvärden', () => {
    expect(evaluateStripeConfig(null)).toEqual({
      active: false,
      missingKeys: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_ID'],
      reason: 'Saknar konfiguration: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID',
    });

    expect(
      evaluateStripeConfig([
        null,
        { key: 123, value: 'x' },
        { key: 'STRIPE_SECRET_KEY', value: 'sk_test_1' },
        { key: 'STRIPE_WEBHOOK_SECRET', value: '   ' },
        { key: 'STRIPE_PRICE_ID', value: 42 },
      ])
    ).toEqual({
      active: false,
      missingKeys: ['STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_ID'],
      reason: 'Saknar konfiguration: STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID',
    });

    expect(
      evaluateStripeConfig([
        { key: 'STRIPE_SECRET_KEY', value: 'sk_test_1' },
        { key: 'STRIPE_WEBHOOK_SECRET', value: 'whsec_1' },
        { key: 'STRIPE_PRICE_ID', value: 'price_1' },
      ])
    ).toEqual({
      active: true,
      missingKeys: [],
    });
  });

  it('resolveAppOrigin godtar https, localhost enbart utanför prod, och faller tillbaka säkert', () => {
    expect(resolveAppOrigin({ APP_URL: 'https://app.smartekonomi.nu/path', NODE_ENV: 'production' })).toBe(
      'https://app.smartekonomi.nu'
    );
    expect(resolveAppOrigin({ APP_URL: 'http://localhost:5173/test', NODE_ENV: 'development' })).toBe(
      'http://localhost:5173'
    );
    expect(resolveAppOrigin({ APP_URL: 'http://127.0.0.1:5173', NODE_ENV: 'development' })).toBe(
      'http://127.0.0.1:5173'
    );
    expect(resolveAppOrigin({ APP_URL: 'http://localhost:5173', NODE_ENV: 'production' })).toBe(DEFAULT_APP_ORIGIN);
    expect(resolveAppOrigin({ APP_URL: 'http://localhost:5173', VERCEL_ENV: 'production' })).toBe(DEFAULT_APP_ORIGIN);
    expect(resolveAppOrigin({ APP_URL: 'http://evil.example', NODE_ENV: 'development' })).toBe(DEFAULT_APP_ORIGIN);
    expect(resolveAppOrigin({ APP_URL: 'ftp://localhost:5173', NODE_ENV: 'development' })).toBe(DEFAULT_APP_ORIGIN);
    expect(resolveAppOrigin({ APP_URL: 'javascript:alert(1)', NODE_ENV: 'development' })).toBe(DEFAULT_APP_ORIGIN);
    expect(resolveAppOrigin({ APP_URL: 'not-a-url' })).toBe(DEFAULT_APP_ORIGIN);
    expect(resolveAppOrigin({ APP_URL: { toString: () => 'https://evil.example' } as unknown as string })).toBe(
      DEFAULT_APP_ORIGIN
    );
    expect(resolveAppOrigin(null as unknown as NodeJS.ProcessEnv)).toBe(DEFAULT_APP_ORIGIN);
  });

  it('mapStripeSubscriptionStatus mappar alla Stripe-statusar deterministiskt', () => {
    expect(mapStripeSubscriptionStatus('active')).toBe('active');
    expect(mapStripeSubscriptionStatus('trialing')).toBe('active');
    expect(mapStripeSubscriptionStatus('past_due')).toBe('past_due');
    expect(mapStripeSubscriptionStatus('unpaid')).toBe('past_due');
    expect(mapStripeSubscriptionStatus('incomplete')).toBe('past_due');
    expect(mapStripeSubscriptionStatus('canceled')).toBe('canceled');
    expect(mapStripeSubscriptionStatus('incomplete_expired')).toBe('canceled');
    expect(mapStripeSubscriptionStatus('paused')).toBe('canceled');
    expect(mapStripeSubscriptionStatus('unknown')).toBeNull();
  });

  it('resolveAuthoritativeStatusFromSubscriptions väljer högsta auktoritativa status över multipla prenumerationer', () => {
    expect(resolveAuthoritativeStatusFromSubscriptions(null)).toEqual({ status: null, subscriptionId: null });
    expect(resolveAuthoritativeStatusFromSubscriptions([])).toEqual({ status: null, subscriptionId: null });
    expect(resolveAuthoritativeStatusFromSubscriptions([{ id: 'sub_unknown', status: 'mystery' }])).toEqual({
      status: null,
      subscriptionId: null,
    });

    // active slår past_due & canceled oavsett ordning
    expect(
      resolveAuthoritativeStatusFromSubscriptions([
        null,
        { id: 'sub_bad', status: 123 },
        { id: 'sub_unknown', status: 'mystery' },
        { id: 'sub_old', status: 'canceled' },
        { id: 'sub_due', status: 'past_due' },
        { id: 'sub_live', status: 'trialing' },
      ])
    ).toEqual({ status: 'active', subscriptionId: 'sub_live' });

    // past_due slår canceled
    expect(
      resolveAuthoritativeStatusFromSubscriptions([
        { id: 'sub_old', status: 'canceled' },
        { id: 'sub_due', status: 'past_due' },
      ])
    ).toEqual({ status: 'past_due', subscriptionId: 'sub_due' });

    // endast canceled (med icke-sträng id)
    expect(resolveAuthoritativeStatusFromSubscriptions([{ id: 42, status: 'canceled' }])).toEqual({
      status: 'canceled',
      subscriptionId: null,
    });

    // två lika-rankade: första behålls (strict >)
    expect(
      resolveAuthoritativeStatusFromSubscriptions([
        { id: 'sub_1', status: 'active' },
        { id: 'sub_2', status: 'active' },
      ])
    ).toEqual({ status: 'active', subscriptionId: 'sub_1' });
  });

  it('sanitizeFunnelSessionId trimmar giltiga strängar och avvisar tomma/för långa/icke-strängar', () => {
    expect(sanitizeFunnelSessionId('  sess-123  ')).toBe('sess-123');
    expect(sanitizeFunnelSessionId('a'.repeat(128))).toBe('a'.repeat(128));
    expect(sanitizeFunnelSessionId('a'.repeat(129))).toBeNull();
    expect(sanitizeFunnelSessionId('   ')).toBeNull();
    expect(sanitizeFunnelSessionId('')).toBeNull();
    expect(sanitizeFunnelSessionId(null)).toBeNull();
    expect(sanitizeFunnelSessionId(123)).toBeNull();
  });

  it('extractStripeId och isEligibleSubscriptionCheckout hanterar strängar, expanderade objekt och checkout-lägen', () => {
    expect(extractStripeId('  cus_123  ')).toBe('cus_123');
    expect(extractStripeId('   ')).toBeNull();
    expect(extractStripeId({ id: '  sub_456  ' })).toBe('sub_456');
    expect(extractStripeId({ id: '   ' })).toBeNull();
    expect(extractStripeId({ id: 123 })).toBeNull();
    expect(extractStripeId(null)).toBeNull();
    expect(extractStripeId(42)).toBeNull();

    expect(isEligibleSubscriptionCheckout(null)).toBe(false);
    expect(isEligibleSubscriptionCheckout('bad')).toBe(false);
    expect(isEligibleSubscriptionCheckout({ mode: 'payment', payment_status: 'paid' })).toBe(false);
    expect(isEligibleSubscriptionCheckout({ mode: 'subscription', payment_status: 'unpaid' })).toBe(false);
    expect(isEligibleSubscriptionCheckout({ mode: 'subscription', payment_status: 'paid' })).toBe(true);
    expect(isEligibleSubscriptionCheckout({ mode: 'subscription', payment_status: 'no_payment_required' })).toBe(true);
    expect(isEligibleSubscriptionCheckout({})).toBe(true);
  });

  it('getFallbackStatusForWebhookEvent returnerar rätt fallback för samtliga stödda event', () => {
    expect(getFallbackStatusForWebhookEvent('checkout.session.completed', { mode: 'subscription', payment_status: 'paid' })).toBe('active');
    expect(getFallbackStatusForWebhookEvent('checkout.session.completed', { mode: 'subscription', payment_status: 'unpaid' })).toBeNull();
    expect(getFallbackStatusForWebhookEvent('invoice.payment_succeeded', {})).toBe('active');
    expect(getFallbackStatusForWebhookEvent('invoice.payment_failed', {})).toBe('past_due');
    expect(getFallbackStatusForWebhookEvent('customer.subscription.deleted', {})).toBe('canceled');
    expect(getFallbackStatusForWebhookEvent('customer.subscription.created', { status: 'trialing' })).toBe('active');
    expect(getFallbackStatusForWebhookEvent('customer.subscription.updated', { status: 'past_due' })).toBe('past_due');
    expect(getFallbackStatusForWebhookEvent('customer.subscription.updated', null)).toBeNull();
    expect(getFallbackStatusForWebhookEvent('customer.subscription.canceled', { status: 'canceled' })).toBeNull();
  });
});
