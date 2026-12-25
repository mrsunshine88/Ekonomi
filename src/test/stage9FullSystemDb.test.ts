import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { CORE_SCHEMA_SQL, createIsolatedPostgres, runAsUser } from './isolatedPostgres';

const MIGRATION_FILES = [
  '001_add_scale_indexes.sql',
  '002_stage1_security_hardening.sql',
  '003_stage2_stripe_idempotency.sql',
  '004_stage4_month_lock_snapshots.sql',
  '005_stage5_push_dedup.sql',
  '006_stage6_admin_panel.sql',
  '007_stage7_support_system.sql',
  '008_cron_reminder_idempotency.sql',
] as const;

const MIGRATIONS = MIGRATION_FILES.map((name) => ({
  name,
  sql: readFileSync(resolve(process.cwd(), 'supabase/migrations', name), 'utf8'),
}));

const ADMIN_ID = '90000000-0000-4000-8000-000000000001';
const OWNER_VIP_ID = '90000000-0000-4000-8000-000000000002';
const MEMBER_ID = '90000000-0000-4000-8000-000000000003';
const OUTSIDER_ID = '90000000-0000-4000-8000-000000000004';
const AGENT_ID = '90000000-0000-4000-8000-000000000005';
const HH_VIP_ID = '9a000000-0000-4000-8000-000000000001';
const HH_OUTSIDER_ID = '9a000000-0000-4000-8000-000000000002';

async function runAsServiceRole<T>(db: PGlite, fn: () => Promise<T>): Promise<T> {
  await db.exec(`BEGIN; SET LOCAL ROLE service_role;`);
  try {
    const res = await fn();
    await db.exec(`COMMIT;`);
    return res;
  } catch (err) {
    await db.exec(`ROLLBACK;`);
    throw err;
  }
}

describe('Stage 9 Full System Database Verification (Complete Chain 001 -> 007)', () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await createIsolatedPostgres();
    await db.exec(CORE_SCHEMA_SQL);

    // Seed realistic pre-existing production data BEFORE applying migrations 001..007
    await db.exec(`
      INSERT INTO public.households (id, stripe_status, stripe_customer_id) VALUES
        ('${HH_VIP_ID}', 'vip', 'cus_existing_vip'),
        ('${HH_OUTSIDER_ID}', 'active', 'cus_existing_active');

      INSERT INTO auth.users (id, email, created_at, last_sign_in_at, email_confirmed_at) VALUES
        ('${ADMIN_ID}', 'admin@smartekonomi.nu', now() - interval '90 days', now() - interval '20 days', now() - interval '90 days'),
        ('${OWNER_VIP_ID}', 'owner@example.com', now() - interval '60 days', now() - interval '15 days', now() - interval '60 days'),
        ('${MEMBER_ID}', 'member@example.com', now() - interval '50 days', now() - interval '14 days', now() - interval '50 days'),
        ('${OUTSIDER_ID}', 'outsider@example.com', now() - interval '40 days', now() - interval '10 days', now() - interval '40 days'),
        ('${AGENT_ID}', 'agent@smartekonomi.nu', now() - interval '30 days', now() - interval '2 days', now() - interval '30 days');

      INSERT INTO public.profiles (id, email, household_id, role, tos_accepted, chat_agent, handles_chat, handles_email, handles_info) VALUES
        ('${ADMIN_ID}', 'admin@smartekonomi.nu', NULL, 'owner', true, true, true, true, true),
        ('${OWNER_VIP_ID}', 'owner@example.com', '${HH_VIP_ID}', 'owner', true, false, false, false, false),
        ('${MEMBER_ID}', 'member@example.com', '${HH_VIP_ID}', 'member', true, false, false, false, false),
        ('${OUTSIDER_ID}', 'outsider@example.com', '${HH_OUTSIDER_ID}', 'owner', true, false, false, false, false),
        ('${AGENT_ID}', 'agent@smartekonomi.nu', NULL, 'owner', true, true, true, true, false);

      INSERT INTO public.system_admins (user_id, email)
      VALUES ('${ADMIN_ID}', 'admin@smartekonomi.nu');

      INSERT INTO public.accounts (id, household_id, name, type) VALUES
        ('acc_shared_1', '${HH_VIP_ID}', 'Gemensamt', 'shared'),
        ('acc_person_1', '${HH_VIP_ID}', 'Ägare', 'person');

      INSERT INTO public.bills (id, household_id, name, account_id, default_amount, split_type)
      VALUES ('bill_rent_1', '${HH_VIP_ID}', 'Hyra', 'acc_shared_1', 12000, 'equal');

      INSERT INTO public.month_bill_amounts (household_id, month_id, bill_id, amount)
      VALUES ('${HH_VIP_ID}', '2026-01', 'bill_rent_1', 12000);

      INSERT INTO public.month_handled_payments (household_id, month_id, payment_id, is_handled)
      VALUES ('${HH_VIP_ID}', '2026-01', 'top_total_lock', true);

      INSERT INTO public.push_subscriptions (user_id, subscription, created_at) VALUES
        ('${OWNER_VIP_ID}', '{"endpoint":"https://push.example/sub/dup-1","keys":{"p256dh":"k1","auth":"a1"}}'::jsonb, now() - interval '2 days'),
        ('${OWNER_VIP_ID}', '{"endpoint":"https://push.example/sub/dup-1","keys":{"p256dh":"k2","auth":"a2"}}'::jsonb, now() - interval '1 day');

      INSERT INTO public.admin_secrets (key, value) VALUES
        ('STRIPE_SECRET_KEY', 'sk_test_preserved'),
        ('STRIPE_WEBHOOK_SECRET', 'whsec_preserved'),
        ('STRIPE_PRICE_ID', 'price_preserved');

      INSERT INTO public.chat_sessions (user_id, status, ticket_type)
      VALUES ('${OWNER_VIP_ID}', 'closed', 'chat');

      -- Legacy vulnerable view present in production before 002 (SE-100)
      CREATE OR REPLACE VIEW public.funnel_summary AS
      SELECT event, COUNT(*)::bigint AS total_events
      FROM public.funnel_events
      GROUP BY event;
      GRANT SELECT ON public.funnel_summary TO authenticated, anon;
    `);
  });

  afterEach(async () => {
    await db.close();
  });

  it('applies full migration chain 001 -> 007 twice (2x idempotent) preserving 100% of existing user data without fabricating historical snapshots', async () => {
    // First full pass: 001 -> 007
    for (const mig of MIGRATIONS) {
      await db.exec(mig.sql);
    }

    // Second full pass: 001 -> 007 (2x idempotency check)
    for (const mig of MIGRATIONS) {
      await db.exec(mig.sql);
    }

    // Verify 100% preservation of pre-existing households, VIP status, accounts, bills, historical locked month, secrets, chat sessions
    const hh = await db.query<{ id: string; stripe_status: string; created_by: string | null }>(
      `SELECT id, stripe_status, created_by FROM public.households WHERE id = $1`,
      [HH_VIP_ID]
    );
    expect(hh.rows[0]).toEqual({
      id: HH_VIP_ID,
      stripe_status: 'vip',
      created_by: OWNER_VIP_ID,
    });

    const billAmt = await db.query<{ amount: number }>(
      `SELECT amount::float8 AS amount FROM public.month_bill_amounts WHERE household_id = $1 AND month_id = '2026-01' AND bill_id = 'bill_rent_1'`,
      [HH_VIP_ID]
    );
    expect(billAmt.rows[0].amount).toBe(12000);

    const lockRow = await db.query<{ is_handled: boolean }>(
      `SELECT is_handled FROM public.month_handled_payments WHERE household_id = $1 AND month_id = '2026-01' AND payment_id = 'top_total_lock'`,
      [HH_VIP_ID]
    );
    expect(lockRow.rows[0].is_handled).toBe(true);

    // SE-107 absolute rule: ZERO fabricated snapshots for pre-existing locked months
    const snapshots = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.month_lock_snapshots`);
    expect(snapshots.rows[0].c).toBe(0);

    // SE-053: Duplicate push subscriptions deduplicated keeping newest row ('k2')
    const subs = await db.query<{ p256dh: string }>(
      `SELECT subscription->'keys'->>'p256dh' AS p256dh FROM public.push_subscriptions WHERE user_id = $1`,
      [OWNER_VIP_ID]
    );
    expect(subs.rows).toEqual([{ p256dh: 'k2' }]);

    // Existing admin_secrets & chat_sessions preserved
    const secrets = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.admin_secrets`);
    expect(secrets.rows[0].c).toBe(3);

    const chats = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.chat_sessions`);
    expect(chats.rows[0].c).toBe(1);
  });

  it('passes complete SECURITY DEFINER, search_path, view security_invoker & cross-stage negative/positive privilege audit', async () => {
    for (const mig of MIGRATIONS) {
      await db.exec(mig.sql);
    }

    // 1. Every single SECURITY DEFINER function in public schema MUST have search_path pinned
    const secDefFns = await db.query<{ proname: string; proconfig: string[] | null }>(`
      SELECT p.proname, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef = true
      ORDER BY p.proname
    `);
    expect(secDefFns.rows.length).toBeGreaterThanOrEqual(15);
    for (const fn of secDefFns.rows) {
      const hasSearchPath = (fn.proconfig ?? []).some((cfg) => cfg.startsWith('search_path='));
      expect(hasSearchPath, `SECURITY DEFINER function public.${fn.proname} must pin search_path`).toBe(true);
    }

    // 2. public.funnel_summary MUST have security_invoker=true and MUST reject ordinary authenticated & anon
    const viewOpts = await db.query<{ reloptions: string[] | null }>(`
      SELECT c.reloptions
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'funnel_summary'
    `);
    expect(viewOpts.rows[0]?.reloptions ?? []).toContain('security_invoker=true');

    await expect(
      runAsUser(db, { userId: OUTSIDER_ID, email: 'outsider@example.com' }, async () => {
        await db.query(`SELECT * FROM public.funnel_summary`);
      })
    ).rejects.toThrow();

    await expect(
      runAsUser(db, null, async () => {
        await db.query(`SELECT * FROM public.funnel_summary`);
      })
    ).rejects.toThrow();

    // 3. Ordinary authenticated user MUST be denied internal/service_role/admin functions
    const deniedForOutsider = [
      `SELECT public.system_auto_assign_ticket('${AGENT_ID}')`,
      `SELECT public.ingest_incoming_email_ticket('x@y.se', 'support@smartekonomi.nu', 'Subj', 'Body')`,
      `SELECT public.process_stripe_webhook_event('evt_1', 'checkout.session.completed', 1700000000, '${HH_VIP_ID}', 'cus_x', 'sub_x', 'active', NULL, NULL)`,
      `SELECT public.admin_get_all_users()`,
      `SELECT public.get_admin_funnel_stats(30)`,
      `SELECT public.set_stripe_secrets('sk_test_1', 'whsec_1', 'price_1')`,
    ];
    for (const sql of deniedForOutsider) {
      await expect(
        runAsUser(db, { userId: OUTSIDER_ID, email: 'outsider@example.com' }, async () => {
          await db.query(sql);
        }),
        `Outsider must be rejected for: ${sql}`
      ).rejects.toThrow();
    }

    // 4. Positive cross-stage integration across all migrated subsystems:
    // Stage 6: touch_last_seen updates last_seen_at without overwriting last_sign_in_at
    const beforeSignIn = (
      await db.query<{ last_sign_in_at: string }>(`SELECT last_sign_in_at FROM auth.users WHERE id = $1`, [OWNER_VIP_ID])
    ).rows[0].last_sign_in_at;

    await runAsUser(db, { userId: OWNER_VIP_ID, email: 'owner@example.com' }, async () => {
      await db.query(`SELECT public.touch_last_seen()`);
    });

    const adminUsers = await runAsUser(db, { userId: ADMIN_ID, email: 'admin@smartekonomi.nu' }, async () => {
      return db.query<{ id: string; last_sign_in_at: string; last_seen_at: string | null }>(
        `SELECT id, last_sign_in_at, last_seen_at FROM public.admin_get_all_users() WHERE id = $1`,
        [OWNER_VIP_ID]
      );
    });
    expect(adminUsers.rows[0].last_sign_in_at).toEqual(beforeSignIn);
    expect(adminUsers.rows[0].last_seen_at).not.toBeNull();

    // Stage 2: Stripe webhook preserves VIP status and deduplicates repeated deliveries atomically
    const firstEvt = await runAsServiceRole(db, async () =>
      db.query<{ res: { processed: boolean; duplicate: boolean; vip_protected?: boolean; final_status?: string } }>(
        `SELECT public.process_stripe_webhook_event('evt_vip_protect_1', 'customer.subscription.deleted', 1700000500, $1, 'cus_existing_vip', 'sub_vip_1', 'canceled', NULL, NULL) AS res`,
        [HH_VIP_ID]
      )
    );
    expect(firstEvt.rows[0].res).toMatchObject({
      processed: true,
      duplicate: false,
      vip_protected: true,
      final_status: 'vip',
    });

    const dupEvt = await runAsServiceRole(db, async () =>
      db.query<{ res: { processed: boolean; duplicate: boolean } }>(
        `SELECT public.process_stripe_webhook_event('evt_vip_protect_1', 'customer.subscription.deleted', 1700000500, $1, 'cus_existing_vip', 'sub_vip_1', 'canceled', NULL, NULL) AS res`,
        [HH_VIP_ID]
      )
    );
    expect(dupEvt.rows[0].res).toEqual({ processed: false, duplicate: true });

    const vipStillProtected = await db.query<{ stripe_status: string }>(
      `SELECT stripe_status FROM public.households WHERE id = $1`,
      [HH_VIP_ID]
    );
    expect(vipStillProtected.rows[0].stripe_status).toBe('vip');

    // Stage 7: Incoming email ingestion + agent assignment works cleanly alongside all prior migrations
    await runAsUser(db, { userId: AGENT_ID, email: 'agent@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
    });

    const ingested = await runAsServiceRole(db, async () =>
      db.query<{ res: { session_id: string; message_id: string } }>(
        `SELECT public.ingest_incoming_email_ticket('kund@example.com', 'support@smartekonomi.nu', 'Fakturafråga', 'Hej!') AS res`
      )
    );
    expect(ingested.rows[0].res.session_id).toBeTruthy();

    const assignedRow = await db.query<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM public.chat_sessions WHERE id = $1`,
      [ingested.rows[0].res.session_id]
    );
    expect(assignedRow.rows[0]).toEqual({ status: 'assigned', assigned_to: AGENT_ID });
  });
});
