import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createIsolatedPostgres, CORE_SCHEMA_SQL, runAsUser } from './isolatedPostgres';

const MIGRATION_002 = resolve(process.cwd(), 'supabase/migrations/002_stage1_security_hardening.sql');
const MIGRATION_003 = resolve(process.cwd(), 'supabase/migrations/003_stage2_stripe_idempotency.sql');

const HH_FREE = '11111111-1111-4111-8111-111111111111';
const HH_VIP = '22222222-2222-4222-8222-222222222222';
const HH_ACTIVE = '33333333-3333-4333-8333-333333333333';
const USER_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

async function setupStage2Db() {
  const db = await createIsolatedPostgres();
  await db.exec(CORE_SCHEMA_SQL);
  await db.exec(readFileSync(MIGRATION_002, 'utf-8'));
  const m003 = readFileSync(MIGRATION_003, 'utf-8');
  // 2x idempotens verifieras direkt på varje setup
  await db.exec(m003);
  await db.exec(m003);

  await db.exec(`
    INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
      ('${USER_1}', 'buyer@example.test', now());

    INSERT INTO public.households (id, stripe_status, stripe_customer_id) VALUES
      ('${HH_FREE}', 'free', NULL),
      ('${HH_VIP}', 'vip', 'cus_vip_123'),
      ('${HH_ACTIVE}', 'active', 'cus_active_123');
  `);

  return db;
}

async function runAsServiceRole<T>(db: Awaited<ReturnType<typeof createIsolatedPostgres>>, fn: () => Promise<T>): Promise<T> {
  await db.exec('BEGIN');
  try {
    await db.exec('SET LOCAL ROLE service_role');
    const result = await fn();
    await db.exec('COMMIT');
    return result;
  } catch (err) {
    await db.exec('ROLLBACK');
    throw err;
  }
}

describe('Etapp 2 – Isolerad PostgreSQL Stripe-transaktionsidempotens, lås & VIP-skydd (SE-002, SE-008, SE-102, SE-103)', () => {
  it('Scenario 1: Samtidiga identiska webhook-leveranser med samma event_id ger exakt 1 uppdatering och exakt 1 premium_complete', async () => {
    const db = await setupStage2Db();

    const callWebhook = () =>
      db.query<{ process_stripe_webhook_event: { processed: boolean; duplicate: boolean; final_status: string } }>(
        `SELECT public.process_stripe_webhook_event(
          $1, $2, $3, $4::uuid, $5, $6, $7, $8, $9::uuid
        )`,
        [
          'evt_dup_001',
          'checkout.session.completed',
          1700000100,
          HH_FREE,
          'cus_new_001',
          'sub_new_001',
          'active',
          'funnel-sess-abc',
          USER_1,
        ]
      );

    const [r1, r2] = await Promise.all([callWebhook(), callWebhook()]);
    const results = [r1.rows[0].process_stripe_webhook_event, r2.rows[0].process_stripe_webhook_event];

    expect(results.filter((r) => r.processed && !r.duplicate)).toHaveLength(1);
    expect(results.filter((r) => !r.processed && r.duplicate)).toHaveLength(1);

    const hh = await db.query<{ stripe_status: string; stripe_customer_id: string }>(
      `SELECT stripe_status, stripe_customer_id FROM public.households WHERE id = $1`,
      [HH_FREE]
    );
    expect(hh.rows[0]).toEqual({ stripe_status: 'active', stripe_customer_id: 'cus_new_001' });

    const funnel = await db.query<{ session_id: string; user_id: string; event: string }>(
      `SELECT session_id, user_id, event FROM public.funnel_events WHERE event = 'premium_complete'`
    );
    expect(funnel.rows).toEqual([
      { session_id: 'funnel-sess-abc', user_id: USER_1, event: 'premium_complete' },
    ]);

    await db.close();
  });

  it('Scenario 2 & 3: Avbrott mitt i affärsuppdateringen rullar tillbaka HELA transaktionen (event ej markerat klart) och efterföljande retry lyckas', async () => {
    const db = await setupStage2Db();

    // Injicera ett äkta databasfel vid UPDATE på households (simulerar krasch mitt i transaktionen EFTER INSERT i stripe_webhook_events)
    await db.exec(`
      CREATE OR REPLACE FUNCTION public.test_fail_once_household_update()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Simulated transient DB failure mid-transaction';
      END;
      $$;
      CREATE TRIGGER trg_test_fail_hh_update
      BEFORE UPDATE ON public.households
      FOR EACH ROW EXECUTE FUNCTION public.test_fail_once_household_update();
    `);

    await expect(
      db.query(
        `SELECT public.process_stripe_webhook_event($1, $2, $3, $4::uuid, $5, $6, $7, $8, $9::uuid)`,
        ['evt_retry_001', 'checkout.session.completed', 1700000200, HH_FREE, 'cus_retry_1', 'sub_retry_1', 'active', 'funnel-retry-1', USER_1]
      )
    ).rejects.toThrow(/Simulated transient DB failure/);

    // Verifiera atomär rollback: varken stripe_webhook_events, households eller funnel_events har skrivits!
    const eventsAfterFail = await db.query(`SELECT event_id FROM public.stripe_webhook_events WHERE event_id = 'evt_retry_001'`);
    expect(eventsAfterFail.rows).toHaveLength(0);

    const hhAfterFail = await db.query<{ stripe_status: string }>(`SELECT stripe_status FROM public.households WHERE id = $1`, [HH_FREE]);
    expect(hhAfterFail.rows[0].stripe_status).toBe('free');

    // Ta bort det simulerade felet och kör om EXAKT samma event_id (Stripe retry) -> MÅSTE lyckas fullt ut!
    await db.exec(`DROP TRIGGER trg_test_fail_hh_update ON public.households;`);

    const retryRes = await db.query<{ process_stripe_webhook_event: { processed: boolean; duplicate: boolean; final_status: string } }>(
      `SELECT public.process_stripe_webhook_event($1, $2, $3, $4::uuid, $5, $6, $7, $8, $9::uuid)`,
      ['evt_retry_001', 'checkout.session.completed', 1700000200, HH_FREE, 'cus_retry_1', 'sub_retry_1', 'active', 'funnel-retry-1', USER_1]
    );

    expect(retryRes.rows[0].process_stripe_webhook_event).toMatchObject({
      processed: true,
      duplicate: false,
      final_status: 'active',
    });

    const hhAfterRetry = await db.query<{ stripe_status: string }>(`SELECT stripe_status FROM public.households WHERE id = $1`, [HH_FREE]);
    expect(hhAfterRetry.rows[0].stripe_status).toBe('active');

    await db.close();
  });

  it('Scenario 6 & 7: Atomär checkout-låsning hindrar samtidiga checkouts, blockerar active/vip och sparar customer_id säkert', async () => {
    const db = await setupStage2Db();

    // Active & VIP blockeras omedelbart
    const vipLock = await db.query<{ acquire_household_checkout_lock: { ok: boolean; reason: string } }>(
      `SELECT public.acquire_household_checkout_lock($1::uuid, 30)`,
      [HH_VIP]
    );
    expect(vipLock.rows[0].acquire_household_checkout_lock).toMatchObject({
      ok: false,
      reason: 'already_subscribed',
    });

    const activeLock = await db.query<{ acquire_household_checkout_lock: { ok: boolean; reason: string } }>(
      `SELECT public.acquire_household_checkout_lock($1::uuid, 30)`,
      [HH_ACTIVE]
    );
    expect(activeLock.rows[0].acquire_household_checkout_lock).toMatchObject({
      ok: false,
      reason: 'already_subscribed',
    });

    // Första checkout för HH_FREE får lås; andra samtidiga anrop blockeras med checkout_in_progress
    const firstLock = await db.query<{ acquire_household_checkout_lock: { ok: boolean; stripe_customer_id: string | null } }>(
      `SELECT public.acquire_household_checkout_lock($1::uuid, 30)`,
      [HH_FREE]
    );
    expect(firstLock.rows[0].acquire_household_checkout_lock).toMatchObject({
      ok: true,
      stripe_customer_id: null,
    });

    const secondLock = await db.query<{ acquire_household_checkout_lock: { ok: boolean; reason: string } }>(
      `SELECT public.acquire_household_checkout_lock($1::uuid, 30)`,
      [HH_FREE]
    );
    expect(secondLock.rows[0].acquire_household_checkout_lock).toEqual({
      ok: false,
      reason: 'checkout_in_progress',
    });

    // Släpp lås och spara stripe_customer_id -> nästa checkout återanvänder kunden
    await db.query(`SELECT public.release_household_checkout_lock($1::uuid, $2)`, [HH_FREE, 'cus_saved_once']);

    const thirdLock = await db.query<{ acquire_household_checkout_lock: { ok: boolean; stripe_customer_id: string } }>(
      `SELECT public.acquire_household_checkout_lock($1::uuid, 30)`,
      [HH_FREE]
    );
    expect(thirdLock.rows[0].acquire_household_checkout_lock).toMatchObject({
      ok: true,
      stripe_customer_id: 'cus_saved_once',
    });

    await db.close();
  });

  it('Scenario 8: VIP-status skyddas ovillkorligt på samtliga Stripe webhook-event (canceled, past_due, active)', async () => {
    const db = await setupStage2Db();

    for (const [idx, [evtType, status]] of [
      ['customer.subscription.deleted', 'canceled'],
      ['invoice.payment_failed', 'past_due'],
      ['checkout.session.completed', 'active'],
      ['customer.subscription.updated', 'canceled'],
    ].entries()) {
      const res = await db.query<{ process_stripe_webhook_event: { final_status: string; vip_protected: boolean } }>(
        `SELECT public.process_stripe_webhook_event($1, $2, $3, $4::uuid, $5, $6, $7, NULL, NULL)`,
        [`evt_vip_${idx}`, evtType, 1700000300 + idx, HH_VIP, 'cus_vip_123', 'sub_vip', status]
      );
      expect(res.rows[0].process_stripe_webhook_event).toMatchObject({
        final_status: 'vip',
        vip_protected: true,
      });
    }

    const hh = await db.query<{ stripe_status: string }>(`SELECT stripe_status FROM public.households WHERE id = $1`, [HH_VIP]);
    expect(hh.rows[0].stripe_status).toBe('vip');

    await db.close();
  });

  it('Säkerhet & produktionsdrift: service_role får köra alla Stripe-RPC:er + hanterar NULL household_id, okänt hushåll och raderad användare utan 55000/23503-krasch', async () => {
    const db = await setupStage2Db();

    // 1. Verifiera att service_role (ej superuser) har full körbehörighet på lås- och webhook-RPC:er + stripe_webhook_events
    const lockOk = await runAsServiceRole(db, async () => {
      const r = await db.query<{ acquire_household_checkout_lock: { ok: boolean } }>(
        `SELECT public.acquire_household_checkout_lock($1::uuid, 30)`,
        [HH_FREE]
      );
      await db.query(`SELECT public.release_household_checkout_lock($1::uuid, NULL)`, [HH_FREE]);
      return r.rows[0].acquire_household_checkout_lock.ok;
    });
    expect(lockOk).toBe(true);

    // 2. p_household_id = NULL -> matchar via stripe_customer_id (som alla subscription/invoice webhooks gör!)
    const custLookupRes = await runAsServiceRole(db, async () => {
      const r = await db.query<{ process_stripe_webhook_event: { processed: boolean; household_id: string; final_status: string } }>(
        `SELECT public.process_stripe_webhook_event($1, $2, $3, NULL, $4, $5, $6, NULL, NULL)`,
        ['evt_null_hh_1', 'customer.subscription.deleted', 1700000400, 'cus_active_123', 'sub_old', 'canceled']
      );
      return r.rows[0].process_stripe_webhook_event;
    });
    expect(custLookupRes).toMatchObject({
      processed: true,
      household_id: HH_ACTIVE,
      final_status: 'canceled',
    });

    // 3. Både p_household_id och p_customer_id NULL -> kraschar inte med 55000
    const bothNullRes = await runAsServiceRole(db, async () => {
      const r = await db.query<{ process_stripe_webhook_event: { processed: boolean; household_id: string | null } }>(
        `SELECT public.process_stripe_webhook_event($1, $2, $3, NULL, NULL, NULL, 'past_due', NULL, NULL)`,
        ['evt_both_null_1', 'invoice.payment_failed', 1700000401]
      );
      return r.rows[0].process_stripe_webhook_event;
    });
    expect(bothNullRes).toMatchObject({ processed: true, household_id: null });

    // 4. Raderat/obefintligt p_household_id -> inget FK-fel 23503 på stripe_webhook_events
    const ghostHhRes = await runAsServiceRole(db, async () => {
      const r = await db.query<{ process_stripe_webhook_event: { processed: boolean; household_id: string | null } }>(
        `SELECT public.process_stripe_webhook_event($1, $2, $3, $4::uuid, $5, $6, 'active', NULL, NULL)`,
        ['evt_ghost_hh_1', 'checkout.session.completed', 1700000402, '99999999-9999-4999-8999-999999999999', 'cus_ghost', 'sub_ghost']
      );
      return r.rows[0].process_stripe_webhook_event;
    });
    expect(ghostHhRes).toMatchObject({ processed: true, household_id: null });

    // 5. Raderad/obefintlig p_user_id vid checkout.session.completed -> inget FK-fel på funnel_events, hushållet aktiveras!
    const deletedUserRes = await runAsServiceRole(db, async () => {
      const r = await db.query<{ process_stripe_webhook_event: { processed: boolean; final_status: string } }>(
        `SELECT public.process_stripe_webhook_event($1, $2, $3, $4::uuid, $5, $6, 'active', 'funnel-del-user', $7::uuid)`,
        ['evt_del_user_1', 'checkout.session.completed', 1700000403, HH_FREE, 'cus_free_now_active', 'sub_free_1', '88888888-8888-4888-8888-888888888888']
      );
      return r.rows[0].process_stripe_webhook_event;
    });
    expect(deletedUserRes).toMatchObject({ processed: true, final_status: 'active' });

    const funnelRow = await runAsServiceRole(db, async () => {
      const r = await db.query<{ session_id: string; user_id: string | null }>(
        `SELECT session_id, user_id FROM public.funnel_events WHERE session_id = 'funnel-del-user'`
      );
      return r.rows[0];
    });
    expect(funnelRow).toEqual({ session_id: 'funnel-del-user', user_id: null });

    // 6. Negativt: authenticated och anon nekas fortfarande
    await expect(
      runAsUser(db, { userId: USER_1, email: 'buyer@example.test' }, async () => {
        await db.query(`SELECT * FROM public.stripe_webhook_events`);
      })
    ).rejects.toThrow(/permission denied/i);

    await expect(
      runAsUser(db, { userId: USER_1, email: 'buyer@example.test' }, async () => {
        await db.query(`SELECT public.process_stripe_webhook_event('e1', 'checkout.session.completed', 1, NULL, NULL, NULL, 'active', NULL, NULL)`);
      })
    ).rejects.toThrow(/permission denied/i);

    await expect(
      runAsUser(db, { userId: USER_1, email: 'buyer@example.test' }, async () => {
        await db.query(`SELECT public.acquire_household_checkout_lock($1::uuid, 30)`, [HH_FREE]);
      })
    ).rejects.toThrow(/permission denied/i);

    await db.close();
  });
});
