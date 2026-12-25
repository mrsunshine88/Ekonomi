import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { CORE_SCHEMA_SQL, createIsolatedPostgres, runAsUser } from './isolatedPostgres';

const MIGRATION_002 = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/002_stage1_security_hardening.sql'),
  'utf8'
);
const MIGRATION_006 = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/006_stage6_admin_panel.sql'),
  'utf8'
);

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const USER_A_ID = '22222222-2222-4222-8222-222222222222';
const USER_B_ID = '33333333-3333-4333-8333-333333333333';
const HH_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('Stage 6 Isolated Postgres DB Verification (006_stage6_admin_panel.sql)', () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await createIsolatedPostgres();
    await db.exec(CORE_SCHEMA_SQL);
    await db.exec(MIGRATION_002);
    await db.exec(MIGRATION_006);

    await db.exec(`
      INSERT INTO public.households (id, stripe_status)
      VALUES ('${HH_A_ID}', 'vip');

      INSERT INTO auth.users (id, email, created_at, last_sign_in_at, email_confirmed_at, banned_until)
      VALUES
        ('${ADMIN_ID}', 'admin@example.com', now() - interval '30 days', now() - interval '10 days', now() - interval '30 days', NULL),
        ('${USER_A_ID}', 'blocked@example.com', now() - interval '20 days', now() - interval '5 days', now() - interval '20 days', now() + interval '30 days'),
        ('${USER_B_ID}', 'unconfirmed@example.com', now() - interval '2 days', NULL, NULL, NULL);

      INSERT INTO public.profiles (id, email, household_id, role, chat_agent, handles_chat, handles_email, handles_info, prio_chat, prio_email, prio_info)
      VALUES
        ('${ADMIN_ID}', 'admin@example.com', NULL, 'owner', false, true, false, false, 1, 1, 1),
        ('${USER_A_ID}', 'blocked@example.com', '${HH_A_ID}', 'owner', true, true, true, false, 2, 3, 1),
        ('${USER_B_ID}', 'unconfirmed@example.com', NULL, 'member', false, true, false, false, 1, 1, 1)
      ON CONFLICT (id) DO UPDATE SET
        email = EXCLUDED.email,
        household_id = EXCLUDED.household_id,
        role = EXCLUDED.role,
        chat_agent = EXCLUDED.chat_agent,
        handles_chat = EXCLUDED.handles_chat,
        handles_email = EXCLUDED.handles_email,
        handles_info = EXCLUDED.handles_info,
        prio_chat = EXCLUDED.prio_chat,
        prio_email = EXCLUDED.prio_email,
        prio_info = EXCLUDED.prio_info;

      INSERT INTO public.system_admins (user_id, email)
      VALUES ('${ADMIN_ID}', 'admin@example.com');
    `);
  });

  afterEach(async () => {
    await db.close();
  });

  it('is 100% 2x idempotent and preserves existing data & admin_secrets', async () => {
    await db.exec(`
      INSERT INTO public.admin_secrets (key, value)
      VALUES ('STRIPE_SECRET_KEY', 'sk_live_existing123');
    `);

    await expect(db.exec(MIGRATION_006)).resolves.toBeDefined();

    const secrets = await db.query<{ key: string; value: string }>(
      `SELECT key, value FROM public.admin_secrets ORDER BY key`
    );
    expect(secrets.rows).toEqual([{ key: 'STRIPE_SECRET_KEY', value: 'sk_live_existing123' }]);
  });

  it('SE-090: touch_last_seen updates server timestamp with 15-min throttle and blocks anon', async () => {
    // Anon denied
    await expect(
      runAsUser(db, null, async () => {
        await db.query(`SELECT public.touch_last_seen()`);
      })
    ).rejects.toThrow();

    // First call sets last_seen_at
    await runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
      await db.query(`SELECT public.touch_last_seen()`);
    });

    const first = await db.query<{ last_seen_at: string | null }>(
      `SELECT last_seen_at FROM public.profiles WHERE id = $1`,
      [USER_A_ID]
    );
    expect(first.rows[0].last_seen_at).not.toBeNull();

    // Backdate to 5 minutes ago -> throttled (no update)
    await db.query(
      `UPDATE public.profiles SET last_seen_at = now() - interval '5 minutes' WHERE id = $1`,
      [USER_A_ID]
    );
    const fiveMinAgo = (
      await db.query<{ last_seen_at: string }>(
        `SELECT last_seen_at FROM public.profiles WHERE id = $1`,
        [USER_A_ID]
      )
    ).rows[0].last_seen_at;

    await runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
      await db.query(`SELECT public.touch_last_seen()`);
    });
    const afterThrottled = (
      await db.query<{ last_seen_at: string }>(
        `SELECT last_seen_at FROM public.profiles WHERE id = $1`,
        [USER_A_ID]
      )
    ).rows[0].last_seen_at;
    expect(afterThrottled).toEqual(fiveMinAgo);

    // Backdate to 20 minutes ago -> updated to server now()
    await db.query(
      `UPDATE public.profiles SET last_seen_at = now() - interval '20 minutes' WHERE id = $1`,
      [USER_A_ID]
    );
    const twentyMinAgo = (
      await db.query<{ last_seen_at: string }>(
        `SELECT last_seen_at FROM public.profiles WHERE id = $1`,
        [USER_A_ID]
      )
    ).rows[0].last_seen_at;

    await runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
      await db.query(`SELECT public.touch_last_seen()`);
    });
    const afterRefresh = (
      await db.query<{ last_seen_at: string }>(
        `SELECT last_seen_at FROM public.profiles WHERE id = $1`,
        [USER_A_ID]
      )
    ).rows[0].last_seen_at;
    expect(new Date(afterRefresh).getTime()).toBeGreaterThan(new Date(twentyMinAgo).getTime());
  });

  it('SE-090, SE-091, SE-096: admin_get_all_users returns last_seen_at, is_blocked, is_admin and blocks non-admins', async () => {
    await runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
      await db.query(`SELECT public.touch_last_seen()`);
    });

    // Non-admin and anon denied
    await expect(
      runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
        await db.query(`SELECT * FROM public.admin_get_all_users()`);
      })
    ).rejects.toThrow(/Obehörig/);

    await expect(
      runAsUser(db, null, async () => {
        await db.query(`SELECT * FROM public.admin_get_all_users()`);
      })
    ).rejects.toThrow();

    // Admin sees all users with accurate fields
    const rows = await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
      const res = await db.query<{
        id: string;
        email: string;
        last_seen_at: string | null;
        last_sign_in_at: string | null;
        is_blocked: boolean;
        is_vip: boolean;
        is_admin: boolean;
        is_unconfirmed: boolean;
        chat_agent: boolean;
        prio_chat: number;
      }>(`SELECT * FROM public.admin_get_all_users()`);
      return res.rows;
    });

    expect(rows).toHaveLength(3);
    const blocked = rows.find((r) => r.id === USER_A_ID)!;
    expect(blocked.is_blocked).toBe(true);
    expect(blocked.is_vip).toBe(true);
    expect(blocked.is_admin).toBe(false);
    expect(blocked.chat_agent).toBe(true);
    expect(blocked.prio_chat).toBe(2);
    expect(blocked.last_seen_at).not.toBeNull();
    expect(blocked.last_sign_in_at).not.toBeNull();

    const adminRow = rows.find((r) => r.id === ADMIN_ID)!;
    expect(adminRow.is_admin).toBe(true);
    expect(adminRow.is_blocked).toBe(false);

    const unconfirmed = rows.find((r) => r.id === USER_B_ID)!;
    expect(unconfirmed.is_unconfirmed).toBe(true);

    // Promote & demote admin via add_system_admin / remove_system_admin (SE-096)
    await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
      await db.query(`SELECT public.add_system_admin($1)`, ['blocked@example.com']);
    });
    const afterPromote = await runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
      const res = await db.query<{ is_user_admin: boolean }>(`SELECT public.is_user_admin()`);
      return res.rows[0].is_user_admin;
    });
    expect(afterPromote).toBe(true);

    await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
      await db.query(`SELECT public.remove_system_admin($1)`, ['blocked@example.com']);
    });
    const afterDemote = await runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
      const res = await db.query<{ is_user_admin: boolean }>(`SELECT public.is_user_admin()`);
      return res.rows[0].is_user_admin;
    });
    expect(afterDemote).toBe(false);
  });

  it('SE-093: get_admin_funnel_stats aggregates > 1,000 rows without truncation and respects p_days & admin RBAC', async () => {
    // Insert 1,250 synthetic page_view rows (1,150 distinct recent sessions + 100 duplicate + 50 old)
    await db.exec(`
      INSERT INTO public.funnel_events (session_id, event, created_at)
      SELECT 'sess-' || g, 'page_view', now() - interval '2 days'
      FROM generate_series(1, 1150) AS g;

      INSERT INTO public.funnel_events (session_id, event, created_at)
      SELECT 'sess-' || g, 'page_view', now() - interval '1 day'
      FROM generate_series(1, 100) AS g;

      INSERT INTO public.funnel_events (session_id, event, created_at)
      SELECT 'old-sess-' || g, 'page_view', now() - interval '45 days'
      FROM generate_series(1, 50) AS g;

      INSERT INTO public.funnel_events (session_id, event, created_at)
      SELECT 'sess-' || g, 'register_complete', now() - interval '2 days'
      FROM generate_series(1, 42) AS g;
    `);

    // Regular user denied
    await expect(
      runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
        await db.query(`SELECT * FROM public.get_admin_funnel_stats(30)`);
      })
    ).rejects.toThrow(/Obehörig/);

    // Invalid p_days denied
    await expect(
      runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
        await db.query(`SELECT * FROM public.get_admin_funnel_stats(0)`);
      })
    ).rejects.toThrow(/Ogiltigt antal dagar/);

    // 7 days: 1,150 distinct recent page_views + 42 register_complete
    const last7 = await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
      const res = await db.query<{ event: string; unique_sessions: number | string }>(
        `SELECT event, unique_sessions FROM public.get_admin_funnel_stats(7)`
      );
      return res.rows.map((r) => ({ event: r.event, unique_sessions: Number(r.unique_sessions) }));
    });
    expect(last7).toEqual([
      { event: 'page_view', unique_sessions: 1150 },
      { event: 'register_complete', unique_sessions: 42 },
    ]);

    // All time (NULL): 1,200 distinct page_views + 42 register_complete
    const allTime = await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
      const res = await db.query<{ event: string; unique_sessions: number | string }>(
        `SELECT event, unique_sessions FROM public.get_admin_funnel_stats(NULL)`
      );
      return res.rows.map((r) => ({ event: r.event, unique_sessions: Number(r.unique_sessions) }));
    });
    expect(allTime).toEqual([
      { event: 'page_view', unique_sessions: 1200 },
      { event: 'register_complete', unique_sessions: 42 },
    ]);
  });

  it('SE-092 & SE-103: set_stripe_secrets is atomic, rolls back completely on invalid key, and blocks non-admins', async () => {
    // Seed existing working keys
    await db.exec(`
      INSERT INTO public.admin_secrets (key, value) VALUES
        ('STRIPE_SECRET_KEY', 'sk_live_original'),
        ('STRIPE_WEBHOOK_SECRET', 'whsec_original'),
        ('STRIPE_PRICE_ID', 'price_original');
    `);

    // Regular user denied
    await expect(
      runAsUser(db, { userId: USER_A_ID, email: 'blocked@example.com' }, async () => {
        await db.query(`SELECT public.set_stripe_secrets('sk_live_hack', NULL, NULL)`);
      })
    ).rejects.toThrow(/Obehörig/);

    // Invalid second key must abort transaction -> first key MUST remain unchanged!
    await expect(
      runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
        await db.query(
          `SELECT public.set_stripe_secrets('sk_live_new_good', 'BAD_WEBHOOK_PREFIX', 'price_new_good')`
        );
      })
    ).rejects.toThrow(/whsec_/);

    const afterFailed = await db.query<{ key: string; value: string }>(
      `SELECT key, value FROM public.admin_secrets ORDER BY key`
    );
    expect(afterFailed.rows).toEqual([
      { key: 'STRIPE_PRICE_ID', value: 'price_original' },
      { key: 'STRIPE_SECRET_KEY', value: 'sk_live_original' },
      { key: 'STRIPE_WEBHOOK_SECRET', value: 'whsec_original' },
    ]);

    // Valid atomic update updates all provided keys and never leaks secret values in return JSON
    const res = await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.com' }, async () => {
      const q = await db.query<{ set_stripe_secrets: { updated_keys: string[] } }>(
        `SELECT public.set_stripe_secrets(' sk_live_rotated ', ' whsec_rotated ', ' price_rotated ')`
      );
      return q.rows[0].set_stripe_secrets;
    });

    expect(res).toEqual({
      updated_keys: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_ID'],
    });
    expect(JSON.stringify(res)).not.toContain('sk_live_rotated');

    const afterSuccess = await db.query<{ key: string; value: string }>(
      `SELECT key, value FROM public.admin_secrets ORDER BY key`
    );
    expect(afterSuccess.rows).toEqual([
      { key: 'STRIPE_PRICE_ID', value: 'price_rotated' },
      { key: 'STRIPE_SECRET_KEY', value: 'sk_live_rotated' },
      { key: 'STRIPE_WEBHOOK_SECRET', value: 'whsec_rotated' },
    ]);

    // service_role retains full access to admin_secrets
    await db.exec('BEGIN; SET LOCAL ROLE service_role;');
    const srRows = await db.query<{ key: string }>(`SELECT key FROM public.admin_secrets ORDER BY key`);
    await db.exec('COMMIT;');
    expect(srRows.rows.map((r) => r.key)).toEqual([
      'STRIPE_PRICE_ID',
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
    ]);
  });
});
