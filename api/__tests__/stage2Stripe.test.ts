import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

const mockSupabaseFrom = vi.fn();
const mockSupabaseRpc = vi.fn();
const mockSupabaseAuthGetUser = vi.fn();

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: mockSupabaseFrom,
    rpc: mockSupabaseRpc,
    auth: { getUser: mockSupabaseAuthGetUser },
  })),
}));

const mockStripePortalCreate = vi.fn();
const mockStripeCheckoutCreate = vi.fn();
const mockStripeCustomerCreate = vi.fn();
const mockStripeSubscriptionsList = vi.fn();

vi.mock('stripe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('stripe')>();
  const MockStripe = vi.fn().mockImplementation(function () {
    return {
      billingPortal: { sessions: { create: mockStripePortalCreate } },
      checkout: { sessions: { create: mockStripeCheckoutCreate } },
      customers: { create: mockStripeCustomerCreate },
      subscriptions: { list: mockStripeSubscriptionsList },
      webhooks: {
        constructEvent: (payload: Buffer | string, sig: string, secret: string) =>
          actual.default.webhooks.constructEvent(payload, sig, secret),
      },
    };
  });
  return { default: MockStripe };
});

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    setHeader(k: string, v: string) {
      res.headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
    send(payload: unknown) {
      res.body = payload;
      return res;
    },
    end(payload?: unknown) {
      if (payload !== undefined) res.body = payload;
      return res;
    },
  };
  return res;
}

function createTableBuilder(resolver: (filters: Record<string, unknown>) => { data: unknown; error: unknown }) {
  const filters: Record<string, unknown> = {};
  const builder: Record<string, unknown> = {
    select: () => builder,
    update: () => builder,
    insert: () => builder,
    eq: (col: string, val: unknown) => {
      filters[col] = val;
      return builder;
    },
    in: (col: string, val: unknown) => {
      filters[col] = val;
      return builder;
    },
    single: async () => resolver(filters),
    maybeSingle: async () => resolver(filters),
    then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(resolver(filters)).then(onFulfilled, onRejected),
  };
  return builder;
}

function createSignedWebhookReq(eventObj: Record<string, unknown>, webhookSecret: string) {
  const payload = JSON.stringify(eventObj);
  const timestamp = Math.floor(Date.now() / 1000);
  const signedPayload = `${timestamp}.${payload}`;
  const signatureHex = createHmac('sha256', webhookSecret).update(signedPayload, 'utf8').digest('hex');
  const sig = `t=${timestamp},v1=${signatureHex}`;
  const stream = Readable.from([Buffer.from(payload, 'utf8')]);
  return Object.assign(stream, {
    method: 'POST',
    headers: { 'stripe-signature': sig },
  });
}

const HH_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const WEBHOOK_SECRET = 'whsec_synthetic_test_secret_1234567890';

describe('Etapp 2 – Stripe, betalningssäkerhet, 3-nyckelkontroll, APP_URL & Webhook-idempotens', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VITE_SUPABASE_URL = 'https://isolated-test.supabase.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic-service-role-key';
    process.env.APP_URL = 'https://www.smartekonomi.nu';

    mockStripePortalCreate.mockResolvedValue({ url: 'https://billing.stripe.com/p/session_test' });
    mockStripeCheckoutCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test' });
    mockStripeCustomerCreate.mockResolvedValue({ id: 'cus_newly_created_123' });
    mockStripeSubscriptionsList.mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('SE-095: api/check-stripe.js kräver samtliga 3 Stripe-nycklar', () => {
    it('returnerar active:false när endast 1 eller 2 nycklar finns, och active:true först när alla 3 är icke-tomma', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: ADMIN_ID, email: 'admin@example.test' } },
        error: null,
      });

      const { default: handler } = await import('../check-stripe.js');

      // Endast 1 nyckel -> active MUST be false!
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'system_admins') return createTableBuilder(() => ({ data: { user_id: ADMIN_ID }, error: null }));
        return createTableBuilder(() => ({
          data: [{ key: 'STRIPE_PRICE_ID', value: 'price_123' }],
          error: null,
        }));
      });
      const res1 = createMockRes();
      await handler(
        { method: 'GET', headers: { authorization: 'Bearer admin-jwt' } } as unknown as IncomingMessage,
        res1 as unknown as ServerResponse
      );
      expect(res1.statusCode).toBe(200);
      expect((res1.body as { active: boolean }).active).toBe(false);

      // 3 nycklar men 1 är tom sträng -> active MUST be false!
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'system_admins') return createTableBuilder(() => ({ data: { user_id: ADMIN_ID }, error: null }));
        return createTableBuilder(() => ({
          data: [
            { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
            { key: 'STRIPE_WEBHOOK_SECRET', value: '   ' },
            { key: 'STRIPE_PRICE_ID', value: 'price_123' },
          ],
          error: null,
        }));
      });
      const res2 = createMockRes();
      await handler(
        { method: 'GET', headers: { authorization: 'Bearer admin-jwt' } } as unknown as IncomingMessage,
        res2 as unknown as ServerResponse
      );
      expect((res2.body as { active: boolean }).active).toBe(false);

      // Alla 3 icke-tomma nycklar -> active: true
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'system_admins') return createTableBuilder(() => ({ data: { user_id: ADMIN_ID }, error: null }));
        return createTableBuilder(() => ({
          data: [
            { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
            { key: 'STRIPE_WEBHOOK_SECRET', value: 'whsec_123' },
            { key: 'STRIPE_PRICE_ID', value: 'price_123' },
          ],
          error: null,
        }));
      });
      const res3 = createMockRes();
      await handler(
        { method: 'GET', headers: { authorization: 'Bearer admin-jwt' } } as unknown as IncomingMessage,
        res3 as unknown as ServerResponse
      );
      expect((res3.body as { active: boolean }).active).toBe(true);
    });
  });

  describe('SE-010: Server-side APP_URL istället för obetrodd Host-header', () => {
    it('api/create-portal.js ignorerar manipulerad Host-header och använder server-side APP_URL', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_ID, email: 'u@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') return createTableBuilder(() => ({ data: { household_id: HH_ID }, error: null }));
        if (table === 'households') return createTableBuilder(() => ({ data: { stripe_customer_id: 'cus_123' }, error: null }));
        if (table === 'admin_secrets') return createTableBuilder(() => ({ data: { value: 'sk_test_123' }, error: null }));
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../create-portal.js');
      const res = createMockRes();
      await handler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer jwt', host: 'evil-phishing.example' },
          body: { householdId: HH_ID },
        } as unknown as IncomingMessage,
        res as unknown as ServerResponse
      );

      expect(res.statusCode).toBe(200);
      expect(mockStripePortalCreate).toHaveBeenCalledWith(
        expect.objectContaining({ return_url: 'https://www.smartekonomi.nu' })
      );
    });
  });

  describe('SE-002, SE-010, SE-103: api/create-checkout.js (lås, kundåteranvändning, ingen dubbel trial, VIP-skydd, funnel_session_id)', () => {
    it('blockerar redan active/vip hushåll med 409 och skapar aldrig checkout', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_ID, email: 'u@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') return createTableBuilder(() => ({ data: { household_id: HH_ID }, error: null }));
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      mockSupabaseRpc.mockResolvedValueOnce({
        data: { ok: false, reason: 'already_subscribed', stripe_status: 'vip' },
        error: null,
      });

      const { default: handler } = await import('../create-checkout.js');
      const res = createMockRes();
      await handler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer jwt', host: 'evil.example' },
          body: { householdId: HH_ID },
        } as unknown as IncomingMessage,
        res as unknown as ServerResponse
      );

      expect(res.statusCode).toBe(409);
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
    });

    it('blockerar samtidigt checkout-anrop (checkout_in_progress) med 409', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_ID, email: 'u@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') return createTableBuilder(() => ({ data: { household_id: HH_ID }, error: null }));
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      mockSupabaseRpc.mockResolvedValueOnce({
        data: { ok: false, reason: 'checkout_in_progress' },
        error: null,
      });

      const { default: handler } = await import('../create-checkout.js');
      const res = createMockRes();
      await handler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer jwt' },
          body: { householdId: HH_ID },
        } as unknown as IncomingMessage,
        res as unknown as ServerResponse
      );

      expect(res.statusCode).toBe(409);
      expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
    });

    it('återanvänder befintlig stripe_customer_id UTAN ny 14-dagars provperiod, skickar funnel_session_id och använder APP_URL', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_ID, email: 'u@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') return createTableBuilder(() => ({ data: { household_id: HH_ID }, error: null }));
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_PRICE_ID', value: 'price_123' },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      mockSupabaseRpc
        .mockResolvedValueOnce({
          data: { ok: true, stripe_status: 'canceled', stripe_customer_id: 'cus_existing_999' },
          error: null,
        })
        .mockResolvedValueOnce({ data: null, error: null });

      const { default: handler } = await import('../create-checkout.js');
      const res = createMockRes();
      await handler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer jwt', host: 'evil-host.example' },
          body: { householdId: HH_ID, funnelSessionId: 'funnel-sess-xyz' },
        } as unknown as IncomingMessage,
        res as unknown as ServerResponse
      );

      expect(res.statusCode).toBe(200);
      expect(mockStripeCustomerCreate).not.toHaveBeenCalled();
      expect(mockStripeCheckoutCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_existing_999',
          success_url: 'https://www.smartekonomi.nu?session_id={CHECKOUT_SESSION_ID}',
          cancel_url: 'https://www.smartekonomi.nu',
          metadata: expect.objectContaining({
            household_id: HH_ID,
            funnel_session_id: 'funnel-sess-xyz',
            user_id: USER_ID,
          }),
        })
      );
      const callArg = mockStripeCheckoutCreate.mock.calls[0][0];
      expect(callArg.subscription_data?.trial_period_days).toBeUndefined();
    });

    it('ger 14 dagars provperiod och skapar Stripe-kund enbart för helt ny kund utan stripe_customer_id', async () => {
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_ID, email: 'new@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') return createTableBuilder(() => ({ data: { household_id: HH_ID }, error: null }));
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_PRICE_ID', value: 'price_123' },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      mockSupabaseRpc
        .mockResolvedValueOnce({
          data: { ok: true, stripe_status: 'free', stripe_customer_id: null },
          error: null,
        })
        .mockResolvedValueOnce({ data: null, error: null });

      const { default: handler } = await import('../create-checkout.js');
      const res = createMockRes();
      await handler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer jwt' },
          body: { householdId: HH_ID, funnelSessionId: 'funnel-new-1' },
        } as unknown as IncomingMessage,
        res as unknown as ServerResponse
      );

      expect(res.statusCode).toBe(200);
      expect(mockStripeCustomerCreate).toHaveBeenCalledTimes(1);
      expect(mockStripeCheckoutCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_newly_created_123',
          subscription_data: {
            trial_period_days: 14,
            metadata: { household_id: HH_ID },
          },
        })
      );
      // Verifiera att låset släpps med nyskapad customer_id sparad
      expect(mockSupabaseRpc).toHaveBeenCalledWith('release_household_checkout_lock', {
        p_household_id: HH_ID,
        p_stripe_customer_id: 'cus_newly_created_123',
      });
    });

    it('släpper checkout-låset och sparar stripe_customer_id INNAN HTTP-svaret skickas (serverless-race)', async () => {
      const callOrder: string[] = [];
      mockSupabaseAuthGetUser.mockResolvedValue({
        data: { user: { id: USER_ID, email: 'order@example.test' } },
        error: null,
      });
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'profiles') return createTableBuilder(() => ({ data: { household_id: HH_ID }, error: null }));
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_PRICE_ID', value: 'price_123' },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      mockSupabaseRpc.mockImplementation(async (name: string) => {
        callOrder.push(`rpc:${name}`);
        if (name === 'acquire_household_checkout_lock') {
          return { data: { ok: true, stripe_status: 'free', stripe_customer_id: null }, error: null };
        }
        return { data: null, error: null };
      });

      const { default: handler } = await import('../create-checkout.js');
      const res = createMockRes();
      const origJson = res.json.bind(res);
      res.json = (payload: unknown) => {
        callOrder.push('res:json');
        return origJson(payload);
      };

      await handler(
        { method: 'POST', headers: { authorization: 'Bearer jwt' }, body: { householdId: HH_ID } } as unknown as IncomingMessage,
        res as unknown as ServerResponse
      );

      expect(res.statusCode).toBe(200);
      expect(callOrder).toEqual([
        'rpc:acquire_household_checkout_lock',
        'rpc:release_household_checkout_lock',
        'res:json',
      ]);
    });
  });

  describe('SE-008, SE-017, SE-102, SE-103: api/stripe-webhook.js (kryptografisk signatur, DB-fel->500, auktoritativ Stripe-status, atomär RPC)', () => {
    it('returnerar 500 (aldrig 200) när atomära DB-RPC:n misslyckas så Stripe gör retry', async () => {
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_WEBHOOK_SECRET', value: WEBHOOK_SECRET },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: { message: 'DB failure' } }));
      });
      mockStripeSubscriptionsList.mockResolvedValueOnce({
        data: [{ id: 'sub_1', status: 'active' }],
      });
      mockSupabaseRpc.mockResolvedValueOnce({ data: null, error: { message: 'DB connection lost' } });

      const { default: handler } = await import('../stripe-webhook.js');
      const req = createSignedWebhookReq(
        {
          id: 'evt_fail_1',
          type: 'checkout.session.completed',
          created: 1700000000,
          data: {
            object: {
              client_reference_id: HH_ID,
              customer: 'cus_123',
              subscription: 'sub_1',
              metadata: { household_id: HH_ID, funnel_session_id: 'funnel-1', user_id: USER_ID },
            },
          },
        },
        WEBHOOK_SECRET
      );
      const res = createMockRes();
      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(500);
    });

    it('hanterar sent/out-of-order customer.subscription.deleted via auktoritativ Stripe-slagning och behåller active när annan prenumeration är aktiv', async () => {
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_WEBHOOK_SECRET', value: WEBHOOK_SECRET },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      // Stripe API visar att kunden har 1 gammal 'canceled' OCH 1 ny 'active' prenumeration!
      mockStripeSubscriptionsList.mockResolvedValueOnce({
        data: [
          { id: 'sub_old', status: 'canceled' },
          { id: 'sub_new', status: 'active' },
        ],
      });
      mockSupabaseRpc.mockResolvedValueOnce({
        data: { processed: true, duplicate: false, final_status: 'active' },
        error: null,
      });

      const { default: handler } = await import('../stripe-webhook.js');
      const req = createSignedWebhookReq(
        {
          id: 'evt_late_delete_1',
          type: 'customer.subscription.deleted',
          created: 1700000000,
          data: {
            object: {
              id: 'sub_old',
              customer: 'cus_multi_sub',
              status: 'canceled',
            },
          },
        },
        WEBHOOK_SECRET
      );
      const res = createMockRes();
      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(200);
      expect(mockSupabaseRpc).toHaveBeenCalledWith(
        'process_stripe_webhook_event',
        expect.objectContaining({
          p_event_id: 'evt_late_delete_1',
          p_target_status: 'active',
          p_subscription_id: 'sub_new',
        })
      );
    });

    it('hanterar customer.subscription.updated (t.ex. past_due) och vidarebefordrar funnel_session_id vid checkout.session.completed', async () => {
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_WEBHOOK_SECRET', value: WEBHOOK_SECRET },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      mockStripeSubscriptionsList.mockResolvedValueOnce({
        data: [{ id: 'sub_upd', status: 'past_due' }],
      });
      mockSupabaseRpc.mockResolvedValueOnce({
        data: { processed: true, duplicate: false, final_status: 'past_due' },
        error: null,
      });

      const { default: handler } = await import('../stripe-webhook.js');
      const req = createSignedWebhookReq(
        {
          id: 'evt_sub_updated_1',
          type: 'customer.subscription.updated',
          created: 1700000000,
          data: {
            object: {
              id: 'sub_upd',
              customer: 'cus_upd',
              status: 'past_due',
            },
          },
        },
        WEBHOOK_SECRET
      );
      const res = createMockRes();
      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);

      expect(res.statusCode).toBe(200);
      expect(mockSupabaseRpc).toHaveBeenCalledWith(
        'process_stripe_webhook_event',
        expect.objectContaining({
          p_event_type: 'customer.subscription.updated',
          p_target_status: 'past_due',
        })
      );
    });

    it('avvisar ogiltig kryptografisk Stripe-signatur med 400 och hanterar två olika event med identisk event.created-sekund (Scenario 4)', async () => {
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_WEBHOOK_SECRET', value: WEBHOOK_SECRET },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });

      const { default: handler } = await import('../stripe-webhook.js');

      // Ogiltig signatur -> 400
      const badReq = createSignedWebhookReq({ id: 'evt_bad', type: 'checkout.session.completed', data: { object: {} } }, 'whsec_wrong_secret');
      const badRes = createMockRes();
      await handler(badReq as unknown as IncomingMessage, badRes as unknown as ServerResponse);
      expect(badRes.statusCode).toBe(400);
      expect(mockSupabaseRpc).not.toHaveBeenCalled();

      // Scenario 4: två olika event med identisk event.created (1700000500) -> auktoritativ Stripe-status avgör deterministiskt
      const SAME_TS = 1700000500;
      mockStripeSubscriptionsList.mockResolvedValue({ data: [{ id: 'sub_same_ts', status: 'active' }] });
      mockSupabaseRpc.mockResolvedValue({ data: { processed: true, duplicate: false, final_status: 'active' }, error: null });

      const req1 = createSignedWebhookReq(
        { id: 'evt_ts_a', type: 'customer.subscription.created', created: SAME_TS, data: { object: { id: 'sub_same_ts', customer: 'cus_ts', status: 'incomplete' } } },
        WEBHOOK_SECRET
      );
      const req2 = createSignedWebhookReq(
        { id: 'evt_ts_b', type: 'customer.subscription.updated', created: SAME_TS, data: { object: { id: 'sub_same_ts', customer: 'cus_ts', status: 'active' } } },
        WEBHOOK_SECRET
      );

      const res1 = createMockRes();
      const res2 = createMockRes();
      await handler(req1 as unknown as IncomingMessage, res1 as unknown as ServerResponse);
      await handler(req2 as unknown as IncomingMessage, res2 as unknown as ServerResponse);

      expect(res1.statusCode).toBe(200);
      expect(res2.statusCode).toBe(200);
      expect(mockSupabaseRpc).toHaveBeenNthCalledWith(
        1,
        'process_stripe_webhook_event',
        expect.objectContaining({ p_event_id: 'evt_ts_a', p_target_status: 'active' })
      );
      expect(mockSupabaseRpc).toHaveBeenNthCalledWith(
        2,
        'process_stripe_webhook_event',
        expect.objectContaining({ p_event_id: 'evt_ts_b', p_target_status: 'active' })
      );
    });

    it('ignorerar obetald/icke-prenumerations-checkout och stödjer expanderade Stripe-objekt samt limit:100', async () => {
      mockSupabaseFrom.mockImplementation((table: string) => {
        if (table === 'admin_secrets') {
          return createTableBuilder(() => ({
            data: [
              { key: 'STRIPE_SECRET_KEY', value: 'sk_test_123' },
              { key: 'STRIPE_WEBHOOK_SECRET', value: WEBHOOK_SECRET },
            ],
            error: null,
          }));
        }
        return createTableBuilder(() => ({ data: null, error: null }));
      });
      const { default: handler } = await import('../stripe-webhook.js');

      // Obetald checkout ignoreras
      const unpaidReq = createSignedWebhookReq(
        {
          id: 'evt_unpaid_1',
          type: 'checkout.session.completed',
          created: 1700000600,
          data: { object: { mode: 'subscription', payment_status: 'unpaid', customer: 'cus_u' } },
        },
        WEBHOOK_SECRET
      );
      const unpaidRes = createMockRes();
      await handler(unpaidReq as unknown as IncomingMessage, unpaidRes as unknown as ServerResponse);
      expect(unpaidRes.statusCode).toBe(200);
      expect((unpaidRes.body as { ignored?: boolean }).ignored).toBe(true);
      expect(mockSupabaseRpc).not.toHaveBeenCalled();

      // Expanderade Stripe-objekt { id: 'cus_exp_1' } + { id: 'sub_exp_1' } + no_payment_required (14 dagars trial) fungerar
      mockStripeSubscriptionsList.mockResolvedValueOnce({ data: [{ id: 'sub_exp_1', status: 'trialing' }] });
      mockSupabaseRpc.mockResolvedValueOnce({ data: { processed: true, duplicate: false, final_status: 'active' }, error: null });

      const expandedReq = createSignedWebhookReq(
        {
          id: 'evt_exp_1',
          type: 'checkout.session.completed',
          created: 1700000601,
          data: {
            object: {
              mode: 'subscription',
              payment_status: 'no_payment_required',
              client_reference_id: HH_ID,
              customer: { id: 'cus_exp_1' },
              subscription: { id: 'sub_exp_1' },
            },
          },
        },
        WEBHOOK_SECRET
      );
      const expandedRes = createMockRes();
      await handler(expandedReq as unknown as IncomingMessage, expandedRes as unknown as ServerResponse);
      expect(expandedRes.statusCode).toBe(200);
      expect(mockStripeSubscriptionsList).toHaveBeenCalledWith({
        customer: 'cus_exp_1',
        status: 'all',
        limit: 100,
      });
      expect(mockSupabaseRpc).toHaveBeenCalledWith(
        'process_stripe_webhook_event',
        expect.objectContaining({
          p_customer_id: 'cus_exp_1',
          p_subscription_id: 'sub_exp_1',
          p_target_status: 'active',
        })
      );
    });
  });
});
