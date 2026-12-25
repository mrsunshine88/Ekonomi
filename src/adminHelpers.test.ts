import { describe, it, expect } from 'vitest';
import {
  AUTHENTICATED_STUCK_THRESHOLDS,
  LAST_SEEN_PING_INTERVAL_MS,
  formatQueueWaitTime,
  getStuckSessions,
  normalizeAdminUserRow,
  resolveLastActivity,
  shouldPingLastSeen,
  validateStripeSecretInputs,
} from './adminHelpers';
import type { PresenceEntry } from './store';

describe('adminHelpers', () => {
  describe('constants', () => {
    it('defines 15 minute last_seen ping interval and authenticated stuck routes', () => {
      expect(LAST_SEEN_PING_INTERVAL_MS).toBe(900_000);
      expect(AUTHENTICATED_STUCK_THRESHOLDS).toEqual({
        '/': 5,
        '/month': 10,
        '/manage': 10,
        '/privat': 10,
        '/stats': 8,
      });
    });
  });

  describe('normalizeAdminUserRow (SE-091)', () => {
    it('maps SQL is_blocked to canonical is_banned and preserves last_seen_at', () => {
      const row = normalizeAdminUserRow({
        id: 'u1',
        email: 'user@example.com',
        is_blocked: true,
        is_vip: true,
        is_admin: false,
        chat_agent: true,
        handles_chat: false,
        handles_email: true,
        handles_info: true,
        prio_chat: 3,
        prio_email: 2,
        prio_info: 4,
        created_at: '2026-01-01T10:00:00Z',
        last_sign_in_at: '2026-01-02T10:00:00Z',
        last_seen_at: '2026-01-05T12:00:00Z',
        is_unconfirmed: false,
      });

      expect(row).toEqual({
        id: 'u1',
        email: 'user@example.com',
        is_banned: true,
        is_vip: true,
        is_admin: false,
        chat_agent: true,
        handles_chat: false,
        handles_email: true,
        handles_info: true,
        prio_chat: 3,
        prio_email: 2,
        prio_info: 4,
        created_at: '2026-01-01T10:00:00Z',
        last_sign_in_at: '2026-01-02T10:00:00Z',
        last_seen_at: '2026-01-05T12:00:00Z',
        is_unconfirmed: false,
      });
    });

    it('falls back to is_banned and safe defaults when optional fields are null/undefined', () => {
      const row = normalizeAdminUserRow({
        id: 'u2',
        email: 'fallback@example.com',
        is_banned: true,
        created_at: '2026-01-01T00:00:00Z',
      });

      expect(row.is_banned).toBe(true);
      expect(row.handles_chat).toBe(true);
      expect(row.prio_chat).toBe(1);
      expect(row.prio_email).toBe(1);
      expect(row.prio_info).toBe(1);
      expect(row.last_sign_in_at).toBeNull();
      expect(row.last_seen_at).toBeNull();
      expect(row.is_vip).toBe(false);
      expect(row.is_admin).toBe(false);
      expect(row.chat_agent).toBe(false);
      expect(row.handles_email).toBe(false);
      expect(row.handles_info).toBe(false);
      expect(row.is_unconfirmed).toBe(false);
    });

    it('prefers explicit is_blocked=false over stale is_banned=true', () => {
      const row = normalizeAdminUserRow({
        id: 'u3',
        email: 'unblocked@example.com',
        is_blocked: false,
        is_banned: true,
        created_at: '2026-01-01T00:00:00Z',
      });

      expect(row.is_banned).toBe(false);
    });
  });

  describe('resolveLastActivity (SE-090)', () => {
    it('returns newer last_seen_at as lastActiveAt while keeping lastSignInAt separate', () => {
      const res = resolveLastActivity('2026-03-10T14:00:00Z', '2026-03-01T08:00:00Z');
      expect(res).toEqual({
        lastActiveAt: '2026-03-10T14:00:00Z',
        lastSignInAt: '2026-03-01T08:00:00Z',
      });
    });

    it('uses last_seen_at when timestamps are equal', () => {
      const res = resolveLastActivity('2026-03-10T14:00:00.000Z', '2026-03-10T14:00:00Z');
      expect(res.lastActiveAt).toBe('2026-03-10T14:00:00.000Z');
      expect(res.lastSignInAt).toBe('2026-03-10T14:00:00Z');
    });

    it('returns last_sign_in_at when sign-in is newer than last_seen_at', () => {
      const res = resolveLastActivity('2026-03-01T08:00:00Z', '2026-03-10T14:00:00Z');
      expect(res).toEqual({
        lastActiveAt: '2026-03-10T14:00:00Z',
        lastSignInAt: '2026-03-10T14:00:00Z',
      });
    });

    it('handles missing or invalid dates cleanly', () => {
      expect(resolveLastActivity('2026-03-10T14:00:00Z', null)).toEqual({
        lastActiveAt: '2026-03-10T14:00:00Z',
        lastSignInAt: null,
      });
      expect(resolveLastActivity(null, '2026-03-01T08:00:00Z')).toEqual({
        lastActiveAt: '2026-03-01T08:00:00Z',
        lastSignInAt: '2026-03-01T08:00:00Z',
      });
      expect(resolveLastActivity('invalid', 'not-a-date')).toEqual({
        lastActiveAt: null,
        lastSignInAt: null,
      });
      expect(resolveLastActivity(undefined, '')).toEqual({
        lastActiveAt: null,
        lastSignInAt: null,
      });
    });
  });

  describe('formatQueueWaitTime (SE-097)', () => {
    it('clamps non-finite, negative, and zero durations to 0:00', () => {
      expect(formatQueueWaitTime(NaN)).toBe('0:00');
      expect(formatQueueWaitTime(Infinity)).toBe('0:00');
      expect(formatQueueWaitTime(-5000)).toBe('0:00');
      expect(formatQueueWaitTime(0)).toBe('0:00');
    });

    it('formats seconds, minutes, and hours cleanly without duplicate min suffix', () => {
      expect(formatQueueWaitTime(9_900)).toBe('0:09');
      expect(formatQueueWaitTime(135_000)).toBe('2:15');
      expect(formatQueueWaitTime(3_599_000)).toBe('59:59');
      expect(formatQueueWaitTime(3_600_000)).toBe('1:00:00');
      expect(formatQueueWaitTime(3_665_000)).toBe('1:01:05');
    });
  });

  describe('validateStripeSecretInputs (SE-092 / SE-103)', () => {
    it('rejects completely empty or whitespace-only inputs', () => {
      const res = validateStripeSecretInputs({ secretKey: '  ', webhookSecret: '', priceId: '\t' });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('minst en Stripe-nyckel');
    });

    it('accepts valid live and test secret keys, webhook secret, and price id', () => {
      expect(
        validateStripeSecretInputs({
          secretKey: ' sk_live_abc123 ',
          webhookSecret: ' whsec_xyz789 ',
          priceId: ' price_12345 ',
        })
      ).toEqual({
        ok: true,
        payload: {
          p_secret_key: 'sk_live_abc123',
          p_webhook_secret: 'whsec_xyz789',
          p_price_id: 'price_12345',
        },
      });

      expect(
        validateStripeSecretInputs({
          secretKey: 'sk_test_demo',
          webhookSecret: '',
          priceId: '',
        })
      ).toEqual({
        ok: true,
        payload: {
          p_secret_key: 'sk_test_demo',
          p_webhook_secret: null,
          p_price_id: null,
        },
      });
    });

    it('rejects invalid prefixes and embedded whitespace for every key type', () => {
      const badSecretPrefix = validateStripeSecretInputs({
        secretKey: 'pk_live_wrong',
        webhookSecret: '',
        priceId: '',
      });
      expect(badSecretPrefix.ok).toBe(false);
      if (!badSecretPrefix.ok) expect(badSecretPrefix.error).toContain('sk_live_');

      const badSecretSpace = validateStripeSecretInputs({
        secretKey: 'sk_live_has space',
        webhookSecret: '',
        priceId: '',
      });
      expect(badSecretSpace.ok).toBe(false);

      const badWebhookPrefix = validateStripeSecretInputs({
        secretKey: '',
        webhookSecret: 'sec_invalid',
        priceId: '',
      });
      expect(badWebhookPrefix.ok).toBe(false);
      if (!badWebhookPrefix.ok) expect(badWebhookPrefix.error).toContain('whsec_');

      const badWebhookSpace = validateStripeSecretInputs({
        secretKey: '',
        webhookSecret: 'whsec_has space',
        priceId: '',
      });
      expect(badWebhookSpace.ok).toBe(false);

      const badPricePrefix = validateStripeSecretInputs({
        secretKey: '',
        webhookSecret: '',
        priceId: 'prod_123',
      });
      expect(badPricePrefix.ok).toBe(false);
      if (!badPricePrefix.ok) expect(badPricePrefix.error).toContain('price_');

      const badPriceSpace = validateStripeSecretInputs({
        secretKey: '',
        webhookSecret: '',
        priceId: 'price_has space',
      });
      expect(badPriceSpace.ok).toBe(false);
    });
  });

  describe('shouldPingLastSeen (SE-090)', () => {
    const base = {
      nowMs: 2_000_000,
      lastPingMs: null as number | null,
      minIntervalMs: 900_000,
      isVisible: true,
      isOnline: true,
      hasInteraction: false,
      isInitialMount: false,
    };

    it('allows initial mount when visible and online', () => {
      expect(shouldPingLastSeen({ ...base, isInitialMount: true })).toBe(true);
    });

    it('blocks when hidden or offline', () => {
      expect(shouldPingLastSeen({ ...base, isInitialMount: true, isVisible: false })).toBe(false);
      expect(shouldPingLastSeen({ ...base, isInitialMount: true, isOnline: false })).toBe(false);
    });

    it('never pings an abandoned tab with no interaction after mount', () => {
      expect(
        shouldPingLastSeen({
          ...base,
          lastPingMs: 0,
          hasInteraction: false,
          isInitialMount: false,
        })
      ).toBe(false);
    });

    it('pings during continuous work once minIntervalMs has elapsed with interaction', () => {
      expect(
        shouldPingLastSeen({
          ...base,
          lastPingMs: 1_100_000, // exactly 900_000 ms elapsed
          hasInteraction: true,
        })
      ).toBe(true);

      expect(
        shouldPingLastSeen({
          ...base,
          lastPingMs: 1_100_001, // 899_999 ms elapsed -> throttled
          hasInteraction: true,
        })
      ).toBe(false);
    });

    it('ignores non-finite lastPingMs and allows ping on interaction', () => {
      expect(
        shouldPingLastSeen({
          ...base,
          lastPingMs: NaN,
          hasInteraction: true,
        })
      ).toBe(true);
    });
  });

  describe('getStuckSessions (SE-098)', () => {
    const makeSession = (page: string, enteredIso: string, id: string): PresenceEntry => ({
      session_id: id,
      user_id: `user-${id}`,
      role: 'user',
      page,
      page_label: page,
      page_entered_at: enteredIso,
    });

    it('flags sessions strictly exceeding route threshold and ignores invalid dates', () => {
      const nowMs = Date.parse('2026-03-10T12:15:00Z');
      const sessions: PresenceEntry[] = [
        // '/' threshold = 5 min: 5 min exactly -> NOT stuck; 5m1s -> stuck
        makeSession('/', '2026-03-10T12:10:00Z', 's1'),
        makeSession('/', '2026-03-10T12:09:59Z', 's2'),
        // '/stats' threshold = 8 min: 9 min -> stuck
        makeSession('/stats', '2026-03-10T12:06:00Z', 's3'),
        // unknown route -> default 10 min: 10 min exact -> NOT stuck; 11 min -> stuck
        makeSession('/mypages', '2026-03-10T12:05:00Z', 's4'),
        makeSession('/mypages', '2026-03-10T12:04:00Z', 's5'),
        // invalid timestamp -> ignored
        makeSession('/', 'invalid-date', 's6'),
      ];

      const stuck = getStuckSessions(sessions, nowMs);
      expect(stuck.map((s) => s.session_id)).toEqual(['s2', 's3', 's5']);
    });
  });
});
