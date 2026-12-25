import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  PROD_SCHEMA_SQL,
  createIsolatedPostgres,
  runAsUser,
  runAsServiceRole,
} from './isolatedPostgres';

const MIGRATION_NAMES = [
  '001_add_scale_indexes.sql',
  '002_stage1_security_hardening.sql',
  '003_stage2_stripe_idempotency.sql',
  '004_stage4_month_lock_snapshots.sql',
  '005_stage5_push_dedup.sql',
  '006_stage6_admin_panel.sql',
  '007_stage7_support_system.sql',
  '008_cron_reminder_idempotency.sql',
] as const;

const ADMIN_ID = 'd0000000-0000-4000-8000-000000000001';
const OWNER_ID = 'd0000000-0000-4000-8000-000000000002';
const MEMBER_ID = 'd0000000-0000-4000-8000-000000000003';
const AGENT_A_ID = 'd0000000-0000-4000-8000-000000000004';
const AGENT_B_ID = 'd0000000-0000-4000-8000-000000000005';
const OUTSIDER_ID = 'd0000000-0000-4000-8000-000000000006';

const HH_VIP_ID = 'e0000000-0000-4000-8000-000000000001';
const HH_ACTIVE_ID = 'e0000000-0000-4000-8000-000000000002';
const ACC_SHARED_ID = 'f0000000-0000-4000-8000-000000000001';
const ACC_OWNER_ID = 'f0000000-0000-4000-8000-000000000002';
const ACC_MEMBER_ID = 'f0000000-0000-4000-8000-000000000003';
const BILL_RENT_ID = 'f1000000-0000-4000-8000-000000000001';
const BILL_AUTO_ID = 'f1000000-0000-4000-8000-000000000002';

function loadMigrations() {
  return MIGRATION_NAMES.map((name) => {
    const filePath = resolve(process.cwd(), 'supabase/migrations', name);
    return {
      name,
      exists: existsSync(filePath),
      sql: existsSync(filePath) ? readFileSync(filePath, 'utf8') : '',
    };
  });
}

describe('Stage 9 Production-Exact Schema Parity, Push Chain & Cron Idempotency (SE-109, SE-110, SE-112)', () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await createIsolatedPostgres();
    await db.exec(PROD_SCHEMA_SQL);

    // Seed exact live-production data BEFORE running migrations 001 -> 008
    await db.exec(`
      INSERT INTO public.households (id, stripe_status, stripe_customer_id, name) VALUES
        ('${HH_VIP_ID}', 'vip', 'cus_vip_live_1', 'Test Hushåll VIP'),
        ('${HH_ACTIVE_ID}', 'active', 'cus_active_live_2', 'Test Hushåll Aktiv');

      INSERT INTO auth.users (id, email, created_at, last_sign_in_at, email_confirmed_at) VALUES
        ('${ADMIN_ID}', 'apersson508@gmail.com', now() - interval '120 days', now() - interval '20 days', now() - interval '120 days'),
        ('${OWNER_ID}', 'owner@example.test', now() - interval '90 days', now() - interval '10 days', now() - interval '90 days'),
        ('${MEMBER_ID}', 'member@example.test', now() - interval '80 days', now() - interval '8 days', now() - interval '80 days'),
        ('${AGENT_A_ID}', 'agenta@example.test', now() - interval '60 days', now() - interval '1 day', now() - interval '60 days'),
        ('${AGENT_B_ID}', 'agentb@example.test', now() - interval '50 days', now() - interval '1 day', now() - interval '50 days'),
        ('${OUTSIDER_ID}', 'outsider@example.test', now() - interval '40 days', now() - interval '5 days', now() - interval '40 days');

      INSERT INTO public.accounts (id, household_id, name, type) VALUES
        ('${ACC_SHARED_ID}', '${HH_VIP_ID}', 'Gemensamt', 'shared'),
        ('${ACC_OWNER_ID}', '${HH_VIP_ID}', 'Ägare', 'person'),
        ('${ACC_MEMBER_ID}', '${HH_VIP_ID}', 'Medlem', 'person');

      INSERT INTO public.profiles (id, email, household_id, role, tos_accepted, person_account_id, chat_agent, handles_chat, handles_email, handles_info) VALUES
        ('${ADMIN_ID}', 'apersson508@gmail.com', NULL, 'owner', true, NULL, true, true, true, true),
        ('${OWNER_ID}', 'owner@example.test', '${HH_VIP_ID}', 'owner', true, '${ACC_OWNER_ID}', false, false, false, false),
        ('${MEMBER_ID}', 'member@example.test', '${HH_VIP_ID}', 'member', true, '${ACC_MEMBER_ID}', false, false, false, false),
        ('${AGENT_A_ID}', 'agenta@example.test', NULL, 'owner', true, NULL, true, true, true, false),
        ('${AGENT_B_ID}', 'agentb@example.test', NULL, 'owner', true, NULL, true, true, true, true),
        ('${OUTSIDER_ID}', 'outsider@example.test', '${HH_ACTIVE_ID}', 'owner', true, NULL, false, false, false, false);

      INSERT INTO public.system_admins (user_id) VALUES ('${ADMIN_ID}');

      INSERT INTO public.bills (id, household_id, name, account_id, split_type, default_amount, interval, is_auto_transfer, fixed_fee, custom_split) VALUES
        ('${BILL_RENT_ID}', '${HH_VIP_ID}', 'Hyra', '${ACC_SHARED_ID}', 'equal', 12000, 'all', 'false', 0, NULL),
        ('${BILL_AUTO_ID}', '${HH_VIP_ID}', 'Bredband', '${ACC_SHARED_ID}', 'custom', 500, 'all', '${ACC_OWNER_ID}', 29, '{"${ACC_OWNER_ID}": 60, "${ACC_MEMBER_ID}": 40}'::jsonb);

      INSERT INTO public.month_bill_amounts (household_id, month_id, bill_id, amount, amortization, interest, fee) VALUES
        ('${HH_VIP_ID}', '2026-01', '${BILL_RENT_ID}', 12000, NULL, NULL, NULL),
        ('${HH_VIP_ID}', '2026-01', '${BILL_AUTO_ID}', 529, 0, 0, 29);

      INSERT INTO public.month_handled_payments (household_id, month_id, payment_id, is_handled) VALUES
        ('${HH_VIP_ID}', '2026-01', 'top_total_lock', true);

      INSERT INTO public.user_incomes (household_id, user_id, name, amount, type, pay_date) VALUES
        ('${HH_VIP_ID}', '${OWNER_ID}', 'Lön Ägare', 45000, 'fixed', NULL),
        ('${HH_VIP_ID}', '${MEMBER_ID}', 'Lön Medlem', 30000, 'fixed', NULL);

      INSERT INTO public.admin_secrets (key, value) VALUES
        ('STRIPE_SECRET_KEY', 'sk_test_exact_val'),
        ('STRIPE_WEBHOOK_SECRET', 'whsec_exact_val'),
        ('STRIPE_PRICE_ID', 'price_exact_val');

      INSERT INTO public.chat_sessions (id, user_id, status, ticket_type, email_subject) VALUES
        ('c0000000-0000-4000-8000-000000000001', '${OWNER_ID}', 'closed', 'chat', NULL),
        ('c0000000-0000-4000-8000-000000000002', NULL, 'queued', 'email', 'Utgående test');

      INSERT INTO public.chat_messages (session_id, sender_type, message) VALUES
        ('c0000000-0000-4000-8000-000000000001', 'user', 'Historiskt kundmeddelande'),
        ('c0000000-0000-4000-8000-000000000002', 'admin', 'Köat utgående mejl');

      INSERT INTO public.global_settings (key, value) VALUES ('chat_open', 'false');
    `);
  });

  afterEach(async () => {
    await db.close();
  });

  it('SE-109 & Req 4: applies full chain 001..008 2x idempotently on UUID prod schema, preserves field-level content, and kick_household_member works with UUID accounts.id & FK', async () => {
    const migs = loadMigrations();
    for (const m of migs) {
      expect(m.exists, `Migration ${m.name} must exist`).toBe(true);
      await db.exec(m.sql);
    }
    // 2x idempotent
    for (const m of migs) {
      await db.exec(m.sql);
    }

    // Verify exact field-by-field content preservation (not just row counts!)
    const hh = await db.query<{ stripe_status: string; stripe_customer_id: string; name: string; created_by: string }>(
      `SELECT stripe_status, stripe_customer_id, name, created_by FROM public.households WHERE id = $1`,
      [HH_VIP_ID]
    );
    expect(hh.rows[0]).toEqual({
      stripe_status: 'vip',
      stripe_customer_id: 'cus_vip_live_1',
      name: 'Test Hushåll VIP',
      created_by: OWNER_ID,
    });

    const bill2 = await db.query<{ name: string; split_type: string; default_amount: number; fixed_fee: number; custom_split: Record<string, number> }>(
      `SELECT name, split_type, default_amount::float8 AS default_amount, fixed_fee::float8 AS fixed_fee, custom_split FROM public.bills WHERE id = $1`,
      [BILL_AUTO_ID]
    );
    expect(bill2.rows[0]).toEqual({
      name: 'Bredband',
      split_type: 'custom',
      default_amount: 500,
      fixed_fee: 29,
      custom_split: { [ACC_OWNER_ID]: 60, [ACC_MEMBER_ID]: 40 },
    });

    const histAmt = await db.query<{ amount: number; fee: number }>(
      `SELECT amount::float8 AS amount, fee::float8 AS fee FROM public.month_bill_amounts WHERE household_id = $1 AND month_id = '2026-01' AND bill_id = $2`,
      [HH_VIP_ID, BILL_AUTO_ID]
    );
    expect(histAmt.rows[0]).toEqual({ amount: 529, fee: 29 });

    const secrets = await db.query<{ key: string; value: string }>(
      `SELECT key, value FROM public.admin_secrets ORDER BY key`
    );
    expect(secrets.rows).toEqual([
      { key: 'STRIPE_PRICE_ID', value: 'price_exact_val' },
      { key: 'STRIPE_SECRET_KEY', value: 'sk_test_exact_val' },
      { key: 'STRIPE_WEBHOOK_SECRET', value: 'whsec_exact_val' },
    ]);

    const queuedEmail = await db.query<{ status: string; email_subject: string; msg: string }>(
      `SELECT cs.status, cs.email_subject, cm.message AS msg
       FROM public.chat_sessions cs JOIN public.chat_messages cm ON cm.session_id = cs.id
       WHERE cs.id = 'c0000000-0000-4000-8000-000000000002'`
    );
    expect(queuedEmail.rows[0]).toEqual({
      status: 'queued',
      email_subject: 'Utgående test',
      msg: 'Köat utgående mejl',
    });

    // Zero fabricated historical snapshots
    const snapCount = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.month_lock_snapshots`);
    expect(snapCount.rows[0].c).toBe(0);

    // Verify old duplicate RLS policies from live prod were cleanly replaced (0 leftover live policy names)
    const leftoverPolicies = await db.query<{ tablename: string; policyname: string }>(
      `SELECT tablename, policyname FROM pg_policies
       WHERE schemaname = 'public'
         AND policyname IN (
           'Public kan läsa system_admins',
           'Users can insert incomes',
           'Users can update incomes',
           'Admins can manage their push subscriptions'
         )`
    );
    expect(leftoverPolicies.rows).toEqual([]);

    // SE-109 RED-BEFORE-GREEN: kick_household_member MUST succeed on UUID accounts.id + UUID profiles.person_account_id FK!
    const kickRes = await runAsUser(db, { userId: OWNER_ID, email: 'owner@example.test' }, async () =>
      db.query<{ res: { success: boolean; new_household_id: string } }>(
        `SELECT public.kick_household_member($1) AS res`,
        [MEMBER_ID]
      )
    );
    expect(kickRes.rows[0].res.success).toBe(true);
    const newHhId = kickRes.rows[0].res.new_household_id;
    const kickedProfile = await db.query<{ household_id: string; role: string; person_account_id: string | null }>(
      `SELECT household_id, role, person_account_id FROM public.profiles WHERE id = $1`,
      [MEMBER_ID]
    );
    expect(kickedProfile.rows[0].household_id).toBe(newHhId);
    expect(kickedProfile.rows[0].role).toBe('owner');
    expect(kickedProfile.rows[0].person_account_id).toBeTruthy();
  });

  it('SE-110 & Req 2: drops obsolete on_ticket_assigned_send_push trigger, provides atomic claim_assignment_push (0 duplicates, notifies on re-assignment), and returns assignment details from ingest_incoming_email_ticket', async () => {
    const migs = loadMigrations();
    for (const m of migs) {
      expect(m.exists, `Migration ${m.name} must exist`).toBe(true);
      await db.exec(m.sql);
    }

    // 1. Obsolete trigger and function MUST be completely dropped
    const oldTriggers = await db.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.chat_sessions'::regclass AND tgname = 'on_ticket_assigned_send_push'`
    );
    expect(oldTriggers.rows).toEqual([]);

    const oldFn = await db.query<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'trigger_push_on_assignment'`
    );
    expect(oldFn.rows).toEqual([]);

    // 2. Connect Agent A and Agent B
    await runAsUser(db, { userId: AGENT_A_ID, email: 'agenta@example.test' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
    });
    await runAsUser(db, { userId: AGENT_B_ID, email: 'agentb@example.test' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
    });

    // 3. Incoming email via ingest_incoming_email_ticket MUST return assignment metadata so Edge Function can trigger push when agent tab is closed
    const emailRes = await runAsServiceRole(db, async () =>
      db.query<{ res: { session_id: string; status: string; assigned_to: string | null; assigned_name: string | null } }>(
        `SELECT public.ingest_incoming_email_ticket('kund@example.test', 'support@smartekonomi.nu', 'Hej', 'Behöver hjälp') AS res`
      )
    );
    const sid = emailRes.rows[0].res.session_id;
    expect(emailRes.rows[0].res.status).toBe('assigned');
    expect(emailRes.rows[0].res.assigned_to).toBe(AGENT_A_ID);
    expect(emailRes.rows[0].res.assigned_name).toBe('agenta@example.test');

    // 4. Atomic claim_assignment_push: first call wins (true), then live on_new_chat_message
    // advances chat_sessions.updated_at on a new message -> second call MUST STILL return false (0 duplicate push!)
    const claim1 = await runAsServiceRole(db, async () =>
      db.query<{ ok: boolean }>(`SELECT public.claim_assignment_push($1) AS ok`, [sid])
    );
    expect(claim1.rows[0].ok).toBe(true);

    // Simulate ChatBubble inserting customer message right after auto-assign (fires live on_new_chat_message!)
    await new Promise((r) => setTimeout(r, 25));
    await db.query(
      `INSERT INTO public.chat_messages (session_id, sender_type, message) VALUES ($1, 'user', 'Kundmeddelande efter tilldelning')`,
      [sid]
    );

    const claim2AfterMsg = await runAsServiceRole(db, async () =>
      db.query<{ ok: boolean }>(`SELECT public.claim_assignment_push($1) AS ok`, [sid])
    );
    expect(claim2AfterMsg.rows[0].ok).toBe(false);

    // Ordinary authenticated user MUST be denied claim_assignment_push
    await expect(
      runAsUser(db, { userId: OUTSIDER_ID, email: 'outsider@example.test' }, async () => {
        await db.query(`SELECT public.claim_assignment_push($1)`, [sid]);
      })
    ).rejects.toThrow();

    // 5. Re-assignment after Agent A unclaims -> Agent B MUST receive a fresh push claim (true), then duplicate is blocked (false)
    await runAsUser(db, { userId: AGENT_A_ID, email: 'agenta@example.test' }, async () => {
      await db.query(`SELECT public.unclaim_chat_session($1, 'offline')`, [sid]);
    });
    const reassigned = await db.query<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM public.chat_sessions WHERE id = $1`,
      [sid]
    );
    expect(reassigned.rows[0]).toEqual({ status: 'assigned', assigned_to: AGENT_B_ID });

    const claimB1 = await runAsServiceRole(db, async () =>
      db.query<{ ok: boolean }>(`SELECT public.claim_assignment_push($1) AS ok`, [sid])
    );
    const claimB2 = await runAsServiceRole(db, async () =>
      db.query<{ ok: boolean }>(`SELECT public.claim_assignment_push($1) AS ok`, [sid])
    );
    expect(claimB1.rows[0].ok).toBe(true);
    expect(claimB2.rows[0].ok).toBe(false);
  });

  it('SE-112 & Req 5: atomic cron reminder dispatch claims prevent duplicate reminders on repeated or concurrent calls and allow retry after full failure', async () => {
    const migs = loadMigrations();
    for (const m of migs) {
      expect(m.exists, `Migration ${m.name} must exist`).toBe(true);
      await db.exec(m.sql);
    }

    // Ordinary authenticated user MUST be denied cron dispatch RPCs
    await expect(
      runAsUser(db, { userId: OUTSIDER_ID, email: 'outsider@example.test' }, async () => {
        await db.query(`SELECT public.claim_cron_reminder_dispatches(ARRAY[$1::uuid], '2026-02', '2026-01-25'::date)`, [HH_VIP_ID]);
      })
    ).rejects.toThrow();

    // First claim wins both households
    const first = await runAsServiceRole(db, async () =>
      db.query<{ household_id: string }>(
        `SELECT household_id FROM public.claim_cron_reminder_dispatches(ARRAY[$1::uuid, $2::uuid], '2026-02', '2026-01-25'::date) ORDER BY household_id`,
        [HH_VIP_ID, HH_ACTIVE_ID]
      )
    );
    expect(first.rows.map((r) => r.household_id)).toEqual([HH_VIP_ID, HH_ACTIVE_ID]);

    // Second (repeated or concurrent) claim on same day returns 0 households -> 0 duplicate pushes!
    const second = await runAsServiceRole(db, async () =>
      db.query<{ household_id: string }>(
        `SELECT household_id FROM public.claim_cron_reminder_dispatches(ARRAY[$1::uuid, $2::uuid], '2026-02', '2026-01-25'::date)`,
        [HH_VIP_ID, HH_ACTIVE_ID]
      )
    );
    expect(second.rows).toEqual([]);

    // Release on total push failure for HH_ACTIVE_ID -> retry re-claims ONLY HH_ACTIVE_ID (never HH_VIP_ID!)
    await runAsServiceRole(db, async () =>
      db.query(
        `SELECT public.release_cron_reminder_dispatch($1::uuid, '2026-02', '2026-01-25'::date)`,
        [HH_ACTIVE_ID]
      )
    );
    const retry = await runAsServiceRole(db, async () =>
      db.query<{ household_id: string }>(
        `SELECT household_id FROM public.claim_cron_reminder_dispatches(ARRAY[$1::uuid, $2::uuid], '2026-02', '2026-01-25'::date)`,
        [HH_VIP_ID, HH_ACTIVE_ID]
      )
    );
    expect(retry.rows.map((r) => r.household_id)).toEqual([HH_ACTIVE_ID]);

    // Next day or next month can cleanly claim again
    const nextMonth = await runAsServiceRole(db, async () =>
      db.query<{ household_id: string }>(
        `SELECT household_id FROM public.claim_cron_reminder_dispatches(ARRAY[$1::uuid], '2026-03', '2026-02-25'::date)`,
        [HH_VIP_ID]
      )
    );
    expect(nextMonth.rows.map((r) => r.household_id)).toEqual([HH_VIP_ID]);
  });

  it('Req 4 (Safe Rollback): post-migration data (snapshots, last_seen_at, stripe events) survives legacy client RPC operations without reopening any security holes', async () => {
    const migs = loadMigrations();
    for (const m of migs) {
      expect(m.exists, `Migration ${m.name} must exist`).toBe(true);
      await db.exec(m.sql);
    }

    // Create post-migration RC data
    await runAsUser(db, { userId: OWNER_ID, email: 'owner@example.test' }, async () => {
      await db.query(`SELECT public.touch_last_seen()`);
      await db.query(
        `INSERT INTO public.month_lock_snapshots (household_id, month_id, snapshot_version, snapshot_data, locked_by)
         VALUES ($1, '2026-02', 1, '{"total":12529,"source":"rc"}'::jsonb, $2)`,
        [HH_VIP_ID, OWNER_ID]
      );
      await db.query(
        `INSERT INTO public.private_month_lock_snapshots (household_id, user_id, month_id, snapshot_version, snapshot_data)
         VALUES ($1, $2, '2026-02', 1, '{"privateTotal":1500}'::jsonb)`,
        [HH_VIP_ID, OWNER_ID]
      );
    });
    await runAsServiceRole(db, async () => {
      await db.query(
        `SELECT public.process_stripe_webhook_event('evt_post_mig_1', 'customer.subscription.updated', 1700001000, $1, 'cus_vip_live_1', 'sub_1', 'active', NULL, NULL)`,
        [HH_VIP_ID]
      );
    });

    // Simulate legacy client RPC calls (rollback scenario with DB kept migrated)
    await runAsUser(db, { userId: ADMIN_ID, email: 'apersson508@gmail.com' }, async () => {
      await db.query(`SELECT public.set_admin_secret('STRIPE_PRICE_ID', 'price_exact_val')`);
      const users = await db.query(`SELECT id, last_sign_in_at, last_seen_at FROM public.admin_get_all_users()`);
      expect(users.rows.length).toBe(6);
    });
    await runAsUser(db, { userId: OWNER_ID, email: 'owner@example.test' }, async () => {
      await db.query(`SELECT public.set_user_role($1, 'owner')`, [MEMBER_ID]);
    });

    // Post-migration data MUST remain 100% intact
    const snap = await db.query<{ snapshot_data: { total: number; source: string } }>(
      `SELECT snapshot_data FROM public.month_lock_snapshots WHERE household_id = $1 AND month_id = '2026-02'`,
      [HH_VIP_ID]
    );
    expect(snap.rows[0].snapshot_data).toEqual({ total: 12529, source: 'rc' });

    const privSnap = await db.query<{ snapshot_data: { privateTotal: number } }>(
      `SELECT snapshot_data FROM public.private_month_lock_snapshots WHERE household_id = $1 AND user_id = $2 AND month_id = '2026-02'`,
      [HH_VIP_ID, OWNER_ID]
    );
    expect(privSnap.rows[0].snapshot_data).toEqual({ privateTotal: 1500 });

    const lastSeen = await db.query<{ last_seen_at: string | null }>(
      `SELECT last_seen_at FROM public.profiles WHERE id = $1`,
      [OWNER_ID]
    );
    expect(lastSeen.rows[0].last_seen_at).not.toBeNull();

    // Security holes MUST remain closed (anon cannot execute admin_delete_user / admin_get_all_users; member cannot demote founder)
    for (const badAnonSql of [
      `SELECT public.admin_get_all_users()`,
      `SELECT public.admin_delete_user('${OUTSIDER_ID}')`,
    ]) {
      await expect(runAsUser(db, null, async () => { await db.query(badAnonSql); })).rejects.toThrow();
    }
    await expect(
      runAsUser(db, { userId: MEMBER_ID, email: 'member@example.test' }, async () => {
        await db.query(`SELECT public.set_user_role($1, 'member')`, [OWNER_ID]);
      })
    ).rejects.toThrow();
  });
});
