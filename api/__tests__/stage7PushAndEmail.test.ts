import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sendNotificationMock, setVapidDetailsMock, createClientMock, deletedSubIds } = vi.hoisted(() => {
  const deletedSubIds: string[] = [];
  const sendNotificationMock = vi.fn();
  const setVapidDetailsMock = vi.fn();
  const createClientMock = vi.fn();
  return { sendNotificationMock, setVapidDetailsMock, createClientMock, deletedSubIds };
});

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
import sendPushHandler from '../send-push.js';

function createRes() {
  const res: Record<string, unknown> = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: null as unknown,
    setHeader(k: string, v: string) {
      (this.headers as Record<string, string>)[k] = v;
      return this;
    },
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

describe('Stage 7 API Verification — api/send-push.js (SE-015)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deletedSubIds.length = 0;
    process.env.VITE_SUPABASE_URL = 'https://test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
    process.env.VITE_VAPID_PUBLIC_KEY = 'pub-key';
    process.env.VAPID_PRIVATE_KEY = 'priv-key';
  });

  it('SE-015: deletes expired 410 and 404 push subscriptions while delivering valid ones with /support URL', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const agentId = '22222222-2222-4222-8222-222222222222';

    createClientMock.mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ data: true, error: null }),
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: agentId, email: 'agent@smartekonomi.nu' } },
          error: null,
        }),
      },
      from: vi.fn((table: string) => {
        if (table === 'chat_sessions') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: {
                    id: sessionId,
                    user_id: '33333333-3333-4333-8333-333333333333',
                    visitor_id: null,
                    status: 'assigned',
                    assigned_to: agentId,
                    assigned_name: 'agent@smartekonomi.nu',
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
              eq: vi.fn().mockResolvedValue({
                data: [
                  { id: 'sub-gone-410', subscription: { endpoint: 'https://push.test/gone' } },
                  { id: 'sub-missing-404', subscription: { endpoint: 'https://push.test/missing' } },
                  { id: 'sub-valid', subscription: { endpoint: 'https://push.test/ok' } },
                ],
                error: null,
              }),
            }),
            delete: () => ({
              eq: vi.fn(async (_col: string, id: string) => {
                deletedSubIds.push(id);
                return { error: null };
              }),
            }),
          };
        }
        return {};
      }),
    });

    sendNotificationMock.mockImplementation(async (sub: { endpoint: string }) => {
      if (sub.endpoint.endsWith('/gone')) {
        const err = new Error('Gone') as Error & { statusCode?: number };
        err.statusCode = 410;
        throw err;
      }
      if (sub.endpoint.endsWith('/missing')) {
        const err = new Error('Not Found') as Error & { statusCode?: number };
        err.statusCode = 404;
        throw err;
      }
      return { statusCode: 201 };
    });

    const req = {
      method: 'POST',
      headers: {
        origin: 'https://smartekonomi.nu',
        authorization: 'Bearer agent-jwt',
      },
      body: {
        action: 'assigned',
        session_id: sessionId,
      },
    };
    const res = createRes();

    await sendPushHandler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, sent: 1, failed: 2 });
    expect(deletedSubIds.sort()).toEqual(['sub-gone-410', 'sub-missing-404']);

    // Verify /support URL in push payload
    const validCall = sendNotificationMock.mock.calls.find(
      ([sub]) => sub.endpoint === 'https://push.test/ok'
    );
    expect(validCall).toBeDefined();
    const parsedPayload = JSON.parse(validCall![1] as string);
    expect(parsedPayload.data.url).toBe('/support');
  });
});
