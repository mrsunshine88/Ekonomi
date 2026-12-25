import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSendNotification = vi.fn();
const mockSetVapidDetails = vi.fn();

vi.mock('web-push', () => ({
  default: {
    setVapidDetails: (...args: unknown[]) => mockSetVapidDetails(...args),
    sendNotification: (...args: unknown[]) => mockSendNotification(...args),
  },
}));

const mockCreateClient = vi.fn();
vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => mockCreateClient(...args),
}));

import sendPushHandler from '../send-push.js';
import cronHandler from '../cron.js';

function createRes() {
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    body: null as unknown,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.body = data;
      return res;
    },
    end(data?: unknown) {
      if (data !== undefined) res.body = data;
      return res;
    },
    headers,
  };
  return res;
}

describe('Stage 9 Red-Before-Green: Push Dedup, Server-to-Server Email Push & Cron Idempotency (SE-110, SE-112)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VITE_SUPABASE_URL = 'https://test.supabase.local';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_role_test_key';
    process.env.VITE_VAPID_PUBLIC_KEY = 'vapid_pub_test';
    process.env.VAPID_PRIVATE_KEY = 'vapid_priv_test';
    process.env.CRON_SECRET = 'super_secret_cron_32_chars_minimum';
    mockSendNotification.mockResolvedValue({ statusCode: 201 });
  });

  it('SE-110: sends EXACTLY ONE push when ChatBubble + SupportView race on the same assigned session, and allows internal CRON_SECRET push from webhook_incoming_email', async () => {
    const SESSION_ID = '11111111-1111-4111-8111-111111111111';
    const AGENT_ID = '22222222-2222-4222-8222-222222222222';
    const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';

    let pushClaimed = false;
    const mockRpc = vi.fn().mockImplementation((name: string) => {
      if (name === 'claim_assignment_push') {
        if (pushClaimed) return Promise.resolve({ data: false, error: null });
        pushClaimed = true;
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });

    const mockSupabase = {
      auth: {
        getUser: vi.fn().mockImplementation((token: string) => {
          if (token === 'customer_jwt') return Promise.resolve({ data: { user: { id: CUSTOMER_ID, email: 'kund@test.se' } }, error: null });
          if (token === 'agent_jwt') return Promise.resolve({ data: { user: { id: AGENT_ID, email: 'agent@smartekonomi.nu' } }, error: null });
          return Promise.resolve({ data: { user: null }, error: { message: 'invalid' } });
        }),
      },
      rpc: mockRpc,
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'chat_sessions') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({
                    data: {
                      id: SESSION_ID,
                      user_id: CUSTOMER_ID,
                      visitor_id: null,
                      status: 'assigned',
                      assigned_to: AGENT_ID,
                      assigned_name: 'Agent@SmartEkonomi.nu',
                      ticket_type: 'chat',
                    },
                    error: null,
                  }),
              }),
            }),
          };
        }
        if (table === 'admin_push_subscriptions') {
          return {
            select: () => ({
              ilike: () =>
                Promise.resolve({
                  data: [{ id: 'sub-1', subscription: { endpoint: 'https://push.test/agent-1' } }],
                  error: null,
                }),
              eq: () =>
                Promise.resolve({
                  data: [{ id: 'sub-1', subscription: { endpoint: 'https://push.test/agent-1' } }],
                  error: null,
                }),
            }),
          };
        }
        return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }) };
      }),
    };
    mockCreateClient.mockReturnValue(mockSupabase);

    // Concurrent calls from ChatBubble (customer) AND SupportView (agent) for the exact same assignment
    const res1 = createRes();
    const res2 = createRes();
    await Promise.all([
      sendPushHandler(
        {
          method: 'POST',
          headers: { origin: 'https://smartekonomi.nu', authorization: 'Bearer customer_jwt' },
          body: { action: 'assigned', session_id: SESSION_ID },
        },
        res1
      ),
      sendPushHandler(
        {
          method: 'POST',
          headers: { origin: 'https://smartekonomi.nu', authorization: 'Bearer agent_jwt' },
          body: { action: 'assigned', session_id: SESSION_ID },
        },
        res2
      ),
    ]);

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    // EXACTLY ONE push sent across both callers (0 duplicates!)
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockRpc).toHaveBeenCalledWith('claim_assignment_push', { p_session_id: SESSION_ID });

    // Server-to-server call from webhook_incoming_email (with X-Internal-Push-Secret = CRON_SECRET, no Origin header)
    pushClaimed = false; // Simulate a fresh assignment (e.g. incoming email)
    mockSendNotification.mockClear();
    const resEmail = createRes();
    await sendPushHandler(
      {
        method: 'POST',
        headers: { 'x-internal-push-secret': process.env.CRON_SECRET },
        body: { action: 'assigned', session_id: SESSION_ID },
      },
      resEmail
    );
    expect(resEmail.statusCode).toBe(200);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
  });

  it('SE-112: api/cron.js deduplicates repeated/concurrent same-day invocations via claim_cron_reminder_dispatches (EXACTLY 1 reminder per household)', async () => {
    const HH_1 = 'aaaa0000-0000-4000-8000-000000000001';
    const USER_1 = 'bbbb0000-0000-4000-8000-000000000001';
    const claimedKeys = new Set<string>();

    const mockRpc = vi.fn().mockImplementation((name: string, params: Record<string, unknown>) => {
      if (name === 'claim_cron_reminder_dispatches') {
        const ids = params.p_household_ids as string[];
        const keySuffix = `${params.p_target_month_id}|${params.p_dispatch_date}`;
        const won: { household_id: string }[] = [];
        for (const id of ids) {
          const k = `${id}|${keySuffix}`;
          if (!claimedKeys.has(k)) {
            claimedKeys.add(k);
            won.push({ household_id: id });
          }
        }
        return Promise.resolve({ data: won, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });

    const mockSupabase = {
      rpc: mockRpc,
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'household_settings') {
          return {
            select: () => ({
              in: () =>
                Promise.resolve({
                  data: [{ household_id: HH_1, reminder_day: new Date().getUTCDate(), enable_management_buttons: true }],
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
                  eq: () => ({
                    eq: () => Promise.resolve({ data: [], error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'profiles') {
          return {
            select: () => ({
              in: () => Promise.resolve({ data: [{ id: USER_1, household_id: HH_1 }], error: null }),
            }),
          };
        }
        if (table === 'push_subscriptions') {
          return {
            select: () => ({
              in: () =>
                Promise.resolve({
                  data: [{ id: 'ps-1', user_id: USER_1, subscription: { endpoint: 'https://push.test/u1' } }],
                  error: null,
                }),
            }),
          };
        }
        return { delete: () => ({ in: () => Promise.resolve({ error: null }) }) };
      }),
    };
    mockCreateClient.mockReturnValue(mockSupabase);

    // Fire 2 concurrent cron requests on the same day
    const r1 = createRes();
    const r2 = createRes();
    await Promise.all([
      cronHandler({ headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }, r1),
      cronHandler({ headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }, r2),
    ]);

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    // EXACTLY 1 reminder sent across both concurrent executions!
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockRpc).toHaveBeenCalledWith('claim_cron_reminder_dispatches', expect.objectContaining({ p_household_ids: [HH_1] }));
  });
});
