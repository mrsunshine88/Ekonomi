import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

// Mock external SDKs so tests are 100% isolated from network/Stripe/Supabase/WebPush
const mockSupabaseFrom = vi.fn();
const mockSupabaseRpc = vi.fn();
const mockSupabaseAuthGetUser = vi.fn();
const mockCreateClient = vi.fn(() => ({
  from: mockSupabaseFrom,
  rpc: mockSupabaseRpc,
  auth: {
    getUser: mockSupabaseAuthGetUser,
  },
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: mockCreateClient,
}));

const mockStripePortalCreate = vi.fn();
const mockStripeCheckoutCreate = vi.fn();
const mockStripeCustomerCreate = vi.fn();
vi.mock('stripe', () => {
  return {
    default: vi.fn().mockImplementation(function () {
      return {
        billingPortal: {
          sessions: { create: mockStripePortalCreate },
        },
        checkout: {
          sessions: { create: mockStripeCheckoutCreate },
        },
        customers: {
          create: mockStripeCustomerCreate,
        },
      };
    }),
  };
});

const mockSendNotification = vi.fn();
const mockSetVapidDetails = vi.fn();
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: mockSetVapidDetails,
    sendNotification: mockSendNotification,
  },
}));

interface MockReq {
  method: string;
  headers: Record<string, string | undefined>;
  body?: unknown;
}

interface MockRes {
  statusCode: number;
  headers: Record<string, string | boolean>;
  body: unknown;
  ended: boolean;
  setHeader: (name: string, value: string | boolean) => void;
  status: (code: number) => MockRes;
  json: (payload: unknown) => MockRes;
  end: (payload?: unknown) => MockRes;
}

function createMockRes(): MockRes {
  const res: MockRes = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    setHeader(name: string, value: string | boolean) {
      res.headers[name.toLowerCase()] = value;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      res.ended = true;
      return res;
    },
    end(payload?: unknown) {
      if (payload !== undefined) res.body = payload;
      res.ended = true;
      return res;
    },
  };
  return res;
}

function createTableBuilder(resolver: (filters: Record<string, unknown>) => { data: unknown; error: unknown }) {
  const filters: Record<string, unknown> = {};
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: (col: string, val: unknown) => {
      filters[col] = val;
      return builder;
    },
    in: (col: string, val: unknown) => {
      filters[col] = val;
      return builder;
    },
    limit: () => builder,
    single: async () => resolver(filters),
    maybeSingle: async () => resolver(filters),
    then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(resolver(filters)).then(onFulfilled, onRejected),
  };
  return builder;
}

const VALID_HH_A = '11111111-1111-4111-8111-111111111111';
const VALID_HH_B = '22222222-2222-4222-8222-222222222222';
const USER_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SESSION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VISITOR_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

describe('Etapp 1 – API & Serverless säkerhet (SE-001, SE-002, SE-003, SE-004, SE-009, SE-095)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VITE_SUPABASE_URL = 'https://isolated-test.supabase.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic-service-role-key';
    process.env.VITE_VAPID_PUBLIC_KEY = 'synthetic-public-vapid-key';
    process.env.VAPID_PRIVATE_KEY = 'synthetic-private-vapid-key';
    process.env.CRON_SECRET = 'super-strong-cron-secret-32-chars-minimum';
    process.env.APP_URL = 'https://www.smartekonomi.nu';

    mockStripePortalCreate.mockResolvedValue({ url: 'https://billing.stripe.com/session/test_portal' });
    mockStripeCheckoutCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/pay/test_checkout' });
    mockStripeCustomerCreate.mockResolvedValue({ id: 'cus_stage1_test_1' });
    mockSupabaseRpc.mockImplementation((fnName: string) => {
      if (fnName === 'claim_assignment_push') {
        return Promise.resolve({ data: true, error: null });
      }
      if (fnName === 'claim_cron_reminder_dispatches') {
        return Promise.resolve({ data: [], error: null });
      }
      return Promise.resolve({ data: { ok: true, stripe_status: 'free', stripe_customer_id: null }, error: null });
    });
    mockSendNotification.mockResolvedValue({ statusCode: 201 });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('SE-001: api/create-portal.js (IDOR & JWT-skydd)', () => {
    it('avvisar anrop utan Authorization-header med 401 (även gamla/cachade klienter)', async () => {
      const { default: handler } = await import('../create-portal.js');
      const req: MockReq = {
        method: 'POST',
        headers: { host: 'www.smartekonomi.nu' },
        body: { householdId: VALID_HH_A },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(401);
      expect(mockStripePortalCreate).not.toHaveBeenCalled();
    });

    it('avvisar ogiltig/utgången Bearer-token med 401', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({ data: { user: null }, error: { message: 'JWT expired' } });
      const { default: handler } = await import('../create-portal.js');
      const req: MockReq = {
        method: 'POST',
        headers: { authorization: 'Bearer expired-token', host: 'www.smartekonomi.nu' },
        body: { householdId: VALID_HH_A },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(401);
      expect(mockStripePortalCreate).not.toHaveBeenCalled();
    });

    it('avvisar IDOR (User B försöker öppna User A:s Stripe-portal) med 403', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_B_ID, email: 'userb@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return createTableBuilder(() => ({ data: { household_id: VALID_HH_B }, error: null }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../create-portal.js');
      const req: MockReq = {
        method: 'POST',
        headers: { authorization: 'Bearer valid-user-b-jwt', host: 'www.smartekonomi.nu' },
        body: { householdId: VALID_HH_A },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(403);
      expect(mockStripePortalCreate).not.toHaveBeenCalled();
    });

    it('tillåter verifierad hushållsmedlem att öppna sin egen Stripe-portal (200)', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_A_ID, email: 'usera@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return createTableBuilder(() => ({ data: { household_id: VALID_HH_A }, error: null }));
        }
        if (table === 'households') {
          return createTableBuilder(() => ({ data: { stripe_customer_id: 'cus_test_123' }, error: null }));
        }
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({ data: { value: 'sk_test_synthetic' }, error: null }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../create-portal.js');
      const req: MockReq = {
        method: 'POST',
        headers: { authorization: 'Bearer valid-user-a-jwt', host: 'www.smartekonomi.nu' },
        body: { householdId: VALID_HH_A },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(200);
      expect((res.body as { url?: string }).url).toBe('https://billing.stripe.com/session/test_portal');
    });
  });

  describe('SE-002: api/create-checkout.js (JWT & hushållsmedlemskap)', () => {
    it('avvisar oautentiserat checkout-anrop med 401', async () => {
      const { default: handler } = await import('../create-checkout.js');
      const req: MockReq = {
        method: 'POST',
        headers: { host: 'www.smartekonomi.nu' },
        body: { householdId: VALID_HH_A, customerEmail: 'attacker@example.test' },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(401);
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
    });

    it('avvisar användare som inte tillhör angivet hushåll med 403', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_B_ID, email: 'userb@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return createTableBuilder(() => ({ data: { household_id: VALID_HH_B }, error: null }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../create-checkout.js');
      const req: MockReq = {
        method: 'POST',
        headers: { authorization: 'Bearer valid-user-b-jwt', host: 'www.smartekonomi.nu' },
        body: { householdId: VALID_HH_A },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(403);
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
    });

    it('tillåter verifierad hushållsmedlem att starta checkout (200)', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_A_ID, email: 'usera@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') {
          return createTableBuilder(() => ({ data: { household_id: VALID_HH_A }, error: null }));
        }
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_synthetic' },
              { key: 'STRIPE_PRICE_ID', value: 'price_test_123' },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../create-checkout.js');
      const req: MockReq = {
        method: 'POST',
        headers: { authorization: 'Bearer valid-user-a-jwt', host: 'www.smartekonomi.nu' },
        body: { householdId: VALID_HH_A, customerEmail: 'spoofed@example.test' },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(200);
      expect((res.body as { url?: string }).url).toBe('https://checkout.stripe.com/pay/test_checkout');
      // Verifiera att server-side auth-epost används vid kundskapande istället för spoofad customerEmail
      expect(mockStripeCustomerCreate).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'usera@example.test' })
      );
    });
  });

  describe('SE-003: api/cron.js (fail-closed CRON_SECRET)', () => {
    it('avvisar Bearer undefined när CRON_SECRET saknas (fail-closed 503/401)', async () => {
      delete process.env.CRON_SECRET;
      mockSupabaseFrom.mockImplementation(() => createTableBuilder(() => ({ data: [], error: null })));

      const { default: handler } = await import('../cron.js');
      const req: MockReq = {
        method: 'GET',
        headers: { authorization: 'Bearer undefined' },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect([401, 500, 503]).toContain(res.statusCode);
      expect(mockSupabaseFrom).not.toHaveBeenCalled();
    });

    it('avvisar tom CRON_SECRET med Bearer-header', async () => {
      process.env.CRON_SECRET = '   ';
      const { default: handler } = await import('../cron.js');
      const req: MockReq = {
        method: 'GET',
        headers: { authorization: 'Bearer    ' },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect([401, 500, 503]).toContain(res.statusCode);
    });

    it('avvisar felaktig hemlighet med 401 och godtar exakt CRON_SECRET', async () => {
      mockSupabaseFrom.mockImplementation(() => createTableBuilder(() => ({ data: [], error: null })));
      const { default: handler } = await import('../cron.js');

      const badRes = createMockRes();
      await handler(
        { method: 'GET', headers: { authorization: 'Bearer wrong-secret' } } as unknown as IncomingMessage,
        badRes as unknown as ServerResponse
      );
      expect(badRes.statusCode).toBe(401);

      const goodRes = createMockRes();
      await handler(
        {
          method: 'GET',
          headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
        } as unknown as IncomingMessage,
        goodRes as unknown as ServerResponse
      );
      expect(goodRes.statusCode).toBe(200);
    });
  });

  describe('SE-004 & SE-009: api/send-push.js (auth, DB-verifiering, inga läckor, strikt CORS)', () => {
    it('sätter aldrig ogiltig CORS-kombination (* + credentials:true) och blockerar okänd origin', async () => {
      const { default: handler } = await import('../send-push.js');
      const evilRes = createMockRes();

      await handler(
        { method: 'OPTIONS', headers: { origin: 'https://evil-attacker.example' } } as unknown as IncomingMessage,
        evilRes as unknown as ServerResponse
      );

      expect(evilRes.headers['access-control-allow-origin']).not.toBe('*');
      expect(evilRes.headers['access-control-allow-origin']).not.toBe('https://evil-attacker.example');
      expect(evilRes.headers['access-control-allow-credentials']).not.toBe(true);

      const allowedRes = createMockRes();
      await handler(
        { method: 'OPTIONS', headers: { origin: 'https://www.smartekonomi.nu' } } as unknown as IncomingMessage,
        allowedRes as unknown as ServerResponse
      );
      expect(allowedRes.statusCode).toBe(200);
      expect(allowedRes.headers['access-control-allow-origin']).toBe('https://www.smartekonomi.nu');
    });

    it('avvisar oautentiserat push-anrop med bara target_email (401) och triggar ingen push', async () => {
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'admin_push_subscriptions') {
          return createTableBuilder(() => ({
            data: [{ id: 'sub-1', subscription: { endpoint: 'https://fcm.googleapis.com/secret-endpoint-123' } }],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../send-push.js');
      const req: MockReq = {
        method: 'POST',
        headers: { origin: 'https://www.smartekonomi.nu' },
        body: { action: 'assigned', target_email: 'admin@example.test', ticket_type: 'chat' },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(401);
      expect(mockSendNotification).not.toHaveBeenCalled();
      expect(JSON.stringify(res.body ?? {})).not.toContain('secret-endpoint-123');
    });

    it('tillåter verifierad tilldelad session men läcker aldrig endpoint eller VAPID-debuginfo', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_A_ID, email: 'usera@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'chat_sessions') {
          return createTableBuilder(() => ({
            data: {
              id: SESSION_ID,
              user_id: USER_A_ID,
              visitor_id: null,
              status: 'assigned',
              assigned_to: AGENT_ID,
              assigned_name: 'agent@example.test',
              ticket_type: 'chat',
            },
            error: null,
          }));
        }
        if (table === 'profiles') {
          return createTableBuilder(() => ({
            data: { id: AGENT_ID, email: 'agent@example.test' },
            error: null,
          }));
        }
        if (table === 'admin_push_subscriptions') {
          return createTableBuilder(() => ({
            data: [
              {
                id: 'sub-1',
                subscription: { endpoint: 'https://fcm.googleapis.com/private-endpoint-xyz', keys: { p256dh: 'x', auth: 'y' } },
              },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../send-push.js');
      const req: MockReq = {
        method: 'POST',
        headers: { authorization: 'Bearer valid-user-a-jwt', origin: 'https://www.smartekonomi.nu' },
        body: { action: 'assigned', session_id: SESSION_ID },
      };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(200);
      expect(mockSendNotification).toHaveBeenCalledTimes(1);
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('private-endpoint-xyz');
      expect(serialized).not.toContain('endpoint');
      expect(serialized).not.toContain('debug');
      expect(serialized).not.toContain('Vapid');
      expect(serialized).not.toContain('synthetic-public');
    });

    it('tillåter anonym chattbesökare enbart med matchande (session_id, visitor_id) och nekar fel visitor_id', async () => {
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'chat_sessions') {
          return createTableBuilder(() => ({
            data: {
              id: SESSION_ID,
              user_id: null,
              visitor_id: VISITOR_ID,
              status: 'assigned',
              assigned_to: AGENT_ID,
              assigned_name: 'agent@example.test',
              ticket_type: 'chat',
            },
            error: null,
          }));
        }
        if (table === 'profiles') {
          return createTableBuilder(() => ({ data: { id: AGENT_ID, email: 'agent@example.test' }, error: null }));
        }
        if (table === 'admin_push_subscriptions') {
          return createTableBuilder(() => ({
            data: [{ id: 'sub-1', subscription: { endpoint: 'https://fcm.googleapis.com/private-endpoint-xyz' } }],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../send-push.js');

      const badRes = createMockRes();
      await handler(
        {
          method: 'POST',
          headers: { origin: 'https://www.smartekonomi.nu' },
          body: { action: 'assigned', session_id: SESSION_ID, visitor_id: '00000000-0000-4000-8000-000000000000' },
        } as unknown as IncomingMessage,
        badRes as unknown as ServerResponse
      );
      expect(badRes.statusCode).toBe(403);
      expect(mockSendNotification).not.toHaveBeenCalled();

      const okRes = createMockRes();
      await handler(
        {
          method: 'POST',
          headers: { origin: 'https://www.smartekonomi.nu' },
          body: { action: 'assigned', session_id: SESSION_ID, visitor_id: VISITOR_ID },
        } as unknown as IncomingMessage,
        okRes as unknown as ServerResponse
      );
      expect(okRes.statusCode).toBe(200);
      expect(mockSendNotification).toHaveBeenCalledTimes(1);
    });
  });

  describe('SE-095: api/check-stripe.js (GET, no-store, admin-JWT)', () => {
    it('avvisar oautentiserat anrop med 401 och sätter Cache-Control: no-store', async () => {
      const { default: handler } = await import('../check-stripe.js');
      const req: MockReq = { method: 'GET', headers: {} };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('avvisar POST med 405', async () => {
      const { default: handler } = await import('../check-stripe.js');
      const req: MockReq = { method: 'POST', headers: {} };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(405);
    });

    it('avvisar vanlig inloggad icke-admin med 403', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_A_ID, email: 'usera@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'system_admins') {
          return createTableBuilder(() => ({ data: null, error: null }));
        }
        return createTableBuilder(() => ({ data: [{ key: 'STRIPE_SECRET_KEY' }], error: null }));
      });

      const { default: handler } = await import('../check-stripe.js');
      const req: MockReq = { method: 'GET', headers: { authorization: 'Bearer user-jwt' } };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(403);
    });

    it('tillåter verifierad systemadmin med 200', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: ADMIN_ID, email: 'admin@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'system_admins') {
          return createTableBuilder(() => ({ data: { user_id: ADMIN_ID }, error: null }));
        }
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({ data: [{ key: 'STRIPE_SECRET_KEY' }], error: null }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../check-stripe.js');
      const req: MockReq = { method: 'GET', headers: { authorization: 'Bearer admin-jwt' } };
      const res = createMockRes();

      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
    });
  });
});
