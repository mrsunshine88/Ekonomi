import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import {
  buildReminderPushPayload,
  chunkItems,
  filterEligibleReminderHouseholds,
  getDispatchDateIso,
  getMatchingReminderDays,
  getReminderTargetMonthId,
  // @ts-expect-error JS helper module
} from '../_cronHelpers.js';

const { sendNotificationMock, setVapidDetailsMock, createClientMock } = vi.hoisted(() => ({
  sendNotificationMock: vi.fn(),
  setVapidDetailsMock: vi.fn(),
  createClientMock: vi.fn(),
}));

vi.mock('web-push', () => ({
  default: {
    setVapidDetails: setVapidDetailsMock,
    sendNotification: sendNotificationMock,
  },
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: createClientMock,
}));

// @ts-expect-error JS Vercel handler
import cronHandler from '../cron.js';

function createRes() {
  const res: Record<string, unknown> = {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.body = data;
      return this;
    },
    end(data?: unknown) {
      this.body = data;
      return this;
    },
  };
  return res;
}

describe('Stage 8 Cron Helpers, api/cron.js & push-sw.js (SE-007, SE-011, SE-012, SE-013, SE-016)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = 'cron-secret-123';
    process.env.VITE_SUPABASE_URL = 'https://test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role';
    process.env.VITE_VAPID_PUBLIC_KEY = 'pub-key';
    process.env.VAPID_PRIVATE_KEY = 'priv-key';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('_cronHelpers (100% mutation coverage)', () => {
    it('SE-007: computes targetMonthId without Jan/Mar/May/Aug/Oct/Dec 29-31 overflow', () => {
      expect(getReminderTargetMonthId(new Date('2026-01-19T10:00:00Z'))).toBe('2026-01');
      expect(getReminderTargetMonthId(new Date('2026-01-20T10:00:00Z'))).toBe('2026-02');
      expect(getReminderTargetMonthId(new Date('2026-01-29T10:00:00Z'))).toBe('2026-02');
      expect(getReminderTargetMonthId(new Date('2026-01-31T10:00:00Z'))).toBe('2026-02');
      expect(getReminderTargetMonthId(new Date('2026-03-31T10:00:00Z'))).toBe('2026-04');
      expect(getReminderTargetMonthId(new Date('2026-05-31T10:00:00Z'))).toBe('2026-06');
      expect(getReminderTargetMonthId(new Date('2026-08-31T10:00:00Z'))).toBe('2026-09');
      expect(getReminderTargetMonthId(new Date('2026-10-31T10:00:00Z'))).toBe('2026-11');
      expect(getReminderTargetMonthId(new Date('2026-12-31T10:00:00Z'))).toBe('2027-01');
      expect(getDispatchDateIso(new Date('2026-01-05T08:00:00Z'))).toBe('2026-01-05');
      expect(getDispatchDateIso(new Date('2026-12-31T23:59:59Z'))).toBe('2026-12-31');
    });

    it('SE-013: matches reminder_day 29-31 on the last day of shorter months (non-leap Feb, leap Feb, April)', () => {
      expect(getMatchingReminderDays(new Date('2026-02-27T10:00:00Z'))).toEqual([27]);
      expect(getMatchingReminderDays(new Date('2026-02-28T10:00:00Z'))).toEqual([28, 29, 30, 31]);
      expect(getMatchingReminderDays(new Date('2028-02-28T10:00:00Z'))).toEqual([28]);
      expect(getMatchingReminderDays(new Date('2028-02-29T10:00:00Z'))).toEqual([29, 30, 31]);
      expect(getMatchingReminderDays(new Date('2026-04-30T10:00:00Z'))).toEqual([30, 31]);
      expect(getMatchingReminderDays(new Date('2026-01-31T10:00:00Z'))).toEqual([31]);
    });

    it('SE-011: filters out households with enable_management_buttons === false or missing id', () => {
      expect(filterEligibleReminderHouseholds(null)).toEqual([]);
      expect(
        filterEligibleReminderHouseholds([
          { household_id: 'hh-1', enable_management_buttons: true },
          { household_id: 'hh-2', enable_management_buttons: false },
          { household_id: 'hh-3' },
          { household_id: '' },
          null,
        ])
      ).toEqual([
        { household_id: 'hh-1', enable_management_buttons: true },
        { household_id: 'hh-3' },
      ]);
    });

    it('chunks items cleanly and rejects invalid inputs', () => {
      expect(chunkItems(null, 2)).toEqual([]);
      expect(chunkItems([1, 2, 3], 0)).toEqual([]);
      expect(chunkItems([1, 2, 3], -1)).toEqual([]);
      expect(chunkItems([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    });

    it('SE-016: builds reminder payload with distinct bill-reminder tag and both url & data.url', () => {
      const parsed = JSON.parse(buildReminderPushPayload());
      expect(parsed).toEqual({
        title: 'Dags att fixa ekonomin! 💸',
        body: 'Ni har obetalda eller ohanterade gemensamma räkningar för denna månad.',
        icon: '/icon-192x192.png',
        badge: '/icon-192x192.png',
        tag: 'bill-reminder',
        url: '/',
        data: { url: '/' },
      });
    });
  });

  describe('api/cron.js integration (SE-007, SE-011, SE-012, SE-013)', () => {
    it('SE-012: sends 0 pushes and returns 500 when month_handled_payments query fails', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-02-28T08:00:00Z'));

      createClientMock.mockReturnValue({
        from: vi.fn((table: string) => {
          if (table === 'household_settings') {
            return {
              select: () => ({
                in: vi.fn().mockResolvedValue({
                  data: [
                    { household_id: 'hh-enabled', reminder_day: 31, enable_management_buttons: true },
                    { household_id: 'hh-disabled', reminder_day: 31, enable_management_buttons: false },
                  ],
                  error: null,
                }),
              }),
            };
          }
          if (table === 'month_handled_payments') {
            return {
              select: () => ({
                in: () => ({
                  eq: () => ({
                    eq: vi.fn().mockResolvedValue({
                      data: null,
                      error: { message: 'DB read timeout' },
                    }),
                  }),
                }),
              }),
            };
          }
          return {};
        }),
      });

      const req = { headers: { authorization: 'Bearer cron-secret-123' } };
      const res = createRes();
      await cronHandler(req, res);

      expect(res.statusCode).toBe(500);
      expect(sendNotificationMock).not.toHaveBeenCalled();
    });

    it('SE-007, SE-011, SE-013: skips disabled households, queries matching short-month days, and uses 2026-02 on Jan 31', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-31T08:00:00Z'));

      let checkedMonthId = '';
      let checkedHhIds: string[] = [];

      createClientMock.mockReturnValue({
        rpc: vi.fn().mockImplementation((name: string, params: { p_household_ids?: string[] }) => {
          if (name === 'claim_cron_reminder_dispatches') {
            return Promise.resolve({
              data: (params.p_household_ids || []).map((id) => ({ household_id: id })),
              error: null,
            });
          }
          return Promise.resolve({ data: null, error: null });
        }),
        from: vi.fn((table: string) => {
          if (table === 'household_settings') {
            return {
              select: () => ({
                in: vi.fn().mockResolvedValue({
                  data: [
                    { household_id: 'hh-enabled', reminder_day: 31, enable_management_buttons: true },
                    { household_id: 'hh-disabled', reminder_day: 31, enable_management_buttons: false },
                  ],
                  error: null,
                }),
              }),
            };
          }
          if (table === 'month_handled_payments') {
            return {
              select: () => ({
                in: (_col: string, ids: string[]) => {
                  checkedHhIds = ids;
                  return {
                    eq: (_c2: string, monthId: string) => {
                      checkedMonthId = monthId;
                      return {
                        eq: vi.fn().mockResolvedValue({ data: [], error: null }),
                      };
                    },
                  };
                },
              }),
            };
          }
          if (table === 'profiles') {
            return {
              select: () => ({
                in: vi.fn().mockResolvedValue({ data: [{ id: 'u-1', household_id: 'hh-enabled' }], error: null }),
              }),
            };
          }
          if (table === 'push_subscriptions') {
            return {
              select: () => ({
                in: vi.fn().mockResolvedValue({
                  data: [{ id: 'sub-1', user_id: 'u-1', subscription: { endpoint: 'https://push.test/1' } }],
                  error: null,
                }),
              }),
            };
          }
          return {};
        }),
      });
      sendNotificationMock.mockResolvedValue({ statusCode: 201 });

      const req = { headers: { authorization: 'Bearer cron-secret-123' } };
      const res = createRes();
      await cronHandler(req, res);

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ success: true, sent: 1 });
      expect(checkedMonthId).toBe('2026-02');
      expect(checkedHhIds).toEqual(['hh-enabled']);
      expect(setVapidDetailsMock).toHaveBeenCalledWith(
        'mailto:support@smartekonomi.nu',
        'pub-key',
        'priv-key'
      );
    });
  });

  describe('public/push-sw.js (SE-016)', () => {
    function loadSw(mockClients: unknown[]) {
      const listeners: Record<string, (e: unknown) => void> = {};
      const showNotification = vi.fn().mockResolvedValue(undefined);
      const openWindow = vi.fn().mockResolvedValue(undefined);
      const sandbox = {
        URL,
        self: {
          location: { origin: 'https://smartekonomi.nu' },
          addEventListener: (evt: string, fn: (e: unknown) => void) => {
            listeners[evt] = fn;
          },
          registration: { showNotification },
        },
        clients: {
          matchAll: vi.fn().mockResolvedValue(mockClients),
          openWindow,
        },
      };
      const code = readFileSync(resolve(process.cwd(), 'public/push-sw.js'), 'utf8');
      vm.runInNewContext(code, sandbox);
      return { listeners, showNotification, openWindow };
    }

    it('reads both top-level url and data.url, uses distinct tags, and navigates instead of staying on /admin', async () => {
      const adminClient = {
        url: 'https://smartekonomi.nu/admin',
        focus: vi.fn().mockResolvedValue(undefined),
        navigate: vi.fn().mockResolvedValue(undefined),
      };
      const { listeners, showNotification } = loadSw([adminClient]);

      // 1. Top-level url reminder payload
      const waitPromises: Promise<unknown>[] = [];
      listeners.push({
        data: {
          json: () => ({ title: 'Påminnelse', body: 'Betala', url: '/', tag: 'bill-reminder' }),
        },
        waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
      });
      await Promise.all(waitPromises);
      expect(showNotification).toHaveBeenCalledWith(
        'Påminnelse',
        expect.objectContaining({
          tag: 'bill-reminder',
          data: { url: '/' },
        })
      );

      // 2. Support push payload (nested data.url) gets distinct tag 'ticket-assigned'
      waitPromises.length = 0;
      listeners.push({
        data: {
          json: () => ({
            title: 'Nytt ärende',
            body: 'Chatt',
            tag: 'ticket-assigned',
            data: { url: '/support' },
          }),
        },
        waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
      });
      await Promise.all(waitPromises);
      expect(showNotification).toHaveBeenCalledWith(
        'Nytt ärende',
        expect.objectContaining({
          tag: 'ticket-assigned',
          data: { url: '/support' },
        })
      );

      // 3. Clicking reminder notification while /admin is open MUST navigate to '/' before focusing!
      waitPromises.length = 0;
      listeners.notificationclick({
        notification: { close: vi.fn(), data: { url: '/' } },
        waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
      });
      await Promise.all(waitPromises);
      expect(adminClient.navigate).toHaveBeenCalledWith('/');
      expect(adminClient.focus).toHaveBeenCalled();
    });
  });
});
