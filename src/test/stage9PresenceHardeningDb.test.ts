import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createIsolatedPostgres, PROD_SCHEMA_SQL, runAsUser } from './isolatedPostgres';

const MIGRATION_FILES = [
  '001_add_scale_indexes.sql',
  '002_stage1_security_hardening.sql',
  '003_stage2_stripe_idempotency.sql',
  '004_stage4_month_lock_snapshots.sql',
  '005_stage5_push_dedup.sql',
  '006_stage6_admin_panel.sql',
  '007_stage7_support_system.sql',
  '008_cron_reminder_idempotency.sql',
  '009_stage9_presence_hardening.sql',
];

function loadMigration(name: string): string {
  return readFileSync(resolve(process.cwd(), 'supabase/migrations', name), 'utf8');
}

describe('RC5 Presence Hardening DB & RLS Security (009_stage9_presence_hardening.sql)', () => {
  it('enforces admin-only presence reads, per-session isolation across tabs/devices, allowlisted pages, TTL filtering, and 2x idempotency', async () => {
    const db = await createIsolatedPostgres();
    try {
      await db.exec(PROD_SCHEMA_SQL);
      const ADMIN_ID = 'aaaa0000-0000-4000-8000-000000000001';
      const USER_A = 'aaaa0000-0000-4000-8000-000000000002';
      const USER_B = 'aaaa0000-0000-4000-8000-000000000003';
      const SESS_A_TAB1 = 'bbbb0000-0000-4000-8000-000000000001';
      const SESS_A_TAB2 = 'bbbb0000-0000-4000-8000-000000000002';
      const SESS_B_PHONE = 'bbbb0000-0000-4000-8000-000000000003';

      const ctxAdmin = { userId: ADMIN_ID, email: 'apersson508@gmail.com' };
      const ctxUserA = { userId: USER_A, email: 'usera@test.se' };
      const ctxUserB = { userId: USER_B, email: 'userb@test.se' };

      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES
          ('${ADMIN_ID}', 'apersson508@gmail.com'),
          ('${USER_A}', 'usera@test.se'),
          ('${USER_B}', 'userb@test.se');
        INSERT INTO public.profiles (id, email) VALUES
          ('${ADMIN_ID}', 'apersson508@gmail.com'),
          ('${USER_A}', 'usera@test.se'),
          ('${USER_B}', 'userb@test.se');
      `);

      // Apply full chain 001..009 TWICE (2x idempotent)
      for (const pass of [1, 2]) {
        for (const f of MIGRATION_FILES) {
          await db.exec(loadMigration(f));
        }
        expect(pass).toBeGreaterThan(0);
      }

      // 1. User A opens 2 tabs (tab 1 on /month, tab 2 attempts sensitive query string -> sanitized to '/')
      await runAsUser(db, ctxUserA, async () => {
        await db.query(`SELECT public.upsert_user_presence($1, $2, $3)`, [SESS_A_TAB1, '/month', 'active']);
        await db.query(`SELECT public.upsert_user_presence($1, $2, $3)`, [SESS_A_TAB2, '/month?secret=99999', 'active']);
      });

      // 2. User B opens mobile session on /privat
      await runAsUser(db, ctxUserB, async () => {
        await db.query(`SELECT public.upsert_user_presence($1, $2, $3)`, [SESS_B_PHONE, '/privat', 'active']);
      });

      // 3. NEGATIVE SECURITY: Ordinary User A & anon CANNOT read ANY presence rows (neither via table SELECT nor admin_get_live_presence)
      const userASelect = await runAsUser(db, ctxUserA, async () => {
        return db.query(`SELECT * FROM public.user_presence_sessions`);
      });
      expect(userASelect.rows).toHaveLength(0);

      await expect(
        runAsUser(db, ctxUserA, async () => {
          return db.query(`SELECT * FROM public.admin_get_live_presence()`);
        })
      ).rejects.toThrow(/Obehörig/i);

      await expect(
        runAsUser(db, null, async () => {
          return db.query(`SELECT * FROM public.user_presence_sessions`);
        })
      ).rejects.toThrow();

      await expect(
        runAsUser(db, null, async () => {
          return db.query(`SELECT * FROM public.admin_get_live_presence()`);
        })
      ).rejects.toThrow();

      // 4. NEGATIVE SECURITY: User B CANNOT overwrite or delete User A's session_id
      await runAsUser(db, ctxUserB, async () => {
        await db.query(`SELECT public.upsert_user_presence($1, $2, $3)`, [SESS_A_TAB1, '/stats', 'idle']);
        await db.query(`SELECT public.remove_user_presence($1)`, [SESS_A_TAB1]);
      });

      // 5. POSITIVE ADMIN CHECK: Admin sees all 3 sessions, User A's tab 1 untouched (still /month active), tab 2 sanitized to '/'
      const adminRows = await runAsUser(db, ctxAdmin, async () => {
        return db.query<{
          session_id: string;
          user_id: string;
          role: string;
          page: string;
          page_label: string;
          status: string;
        }>(`SELECT session_id, user_id, role, page, page_label, status FROM public.admin_get_live_presence() ORDER BY session_id`);
      });
      expect(adminRows.rows).toHaveLength(3);
      expect(adminRows.rows[0]).toMatchObject({
        session_id: SESS_A_TAB1,
        user_id: USER_A,
        role: 'user',
        page: '/month',
        page_label: 'Månadsvy',
        status: 'active',
      });
      expect(adminRows.rows[1]).toMatchObject({
        session_id: SESS_A_TAB2,
        user_id: USER_A,
        page: '/',
        page_label: 'Startsidan',
        status: 'active',
      });
      expect(adminRows.rows[2]).toMatchObject({
        session_id: SESS_B_PHONE,
        user_id: USER_B,
        page: '/privat',
        page_label: 'Privat',
        status: 'active',
      });

      // 6. Idle transition preserves last_activity_at while updating status to 'idle'
      await db.exec(`
        UPDATE public.user_presence_sessions
        SET last_activity_at = now() - interval '4 minutes'
        WHERE session_id = '${SESS_A_TAB1}';
      `);
      const beforeIdle = await db.query<{ last_activity_at: string }>(
        `SELECT last_activity_at FROM public.user_presence_sessions WHERE session_id = $1`,
        [SESS_A_TAB1]
      );
      await runAsUser(db, ctxUserA, async () => {
        await db.query(`SELECT public.upsert_user_presence($1, $2, $3)`, [SESS_A_TAB1, '/month', 'idle']);
      });
      const afterIdle = await db.query<{ status: string; last_activity_at: string }>(
        `SELECT status, last_activity_at FROM public.user_presence_sessions WHERE session_id = $1`,
        [SESS_A_TAB1]
      );
      expect(afterIdle.rows[0].status).toBe('idle');
      expect(new Date(afterIdle.rows[0].last_activity_at).getTime()).toBe(
        new Date(beforeIdle.rows[0].last_activity_at).getTime()
      );

      // 7. Closing Tab 1 removes ONLY Tab 1; Tab 2 stays active for User A!
      await runAsUser(db, ctxUserA, async () => {
        await db.query(`SELECT public.remove_user_presence($1)`, [SESS_A_TAB1]);
      });
      const afterCloseTab1 = await runAsUser(db, ctxAdmin, async () => {
        return db.query<{ session_id: string }>(`SELECT session_id FROM public.admin_get_live_presence() ORDER BY session_id`);
      });
      expect(afterCloseTab1.rows.map((r) => r.session_id)).toEqual([SESS_A_TAB2, SESS_B_PHONE]);

      // 8. Stale TTL (> 2 min without heartbeat) is excluded automatically by admin_get_live_presence()
      await db.exec(`
        UPDATE public.user_presence_sessions
        SET updated_at = now() - interval '3 minutes'
        WHERE session_id = '${SESS_B_PHONE}';
      `);
      const afterStale = await runAsUser(db, ctxAdmin, async () => {
        return db.query<{ session_id: string }>(`SELECT session_id FROM public.admin_get_live_presence() ORDER BY session_id`);
      });
      expect(afterStale.rows.map((r) => r.session_id)).toEqual([SESS_A_TAB2]);
    } finally {
      await db.close();
    }
  }, 15_000);
});
