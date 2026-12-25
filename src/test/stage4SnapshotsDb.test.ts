import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CORE_SCHEMA_SQL,
  createIsolatedPostgres,
  runAsUser
} from './isolatedPostgres';

const MIGRATION_002 = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/002_stage1_security_hardening.sql'),
  'utf8'
);
const MIGRATION_003 = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/003_stage2_stripe_idempotency.sql'),
  'utf8'
);
const MIGRATION_004 = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/004_stage4_month_lock_snapshots.sql'),
  'utf8'
);

const HH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_ANNA = '11111111-1111-4111-8111-111111111111';
const USER_ERIK = '22222222-2222-4222-8222-222222222222';
const USER_OUTSIDER = '33333333-3333-4333-8333-333333333333';

async function setupStage4Db() {
  const db = await createIsolatedPostgres();
  await db.exec(CORE_SCHEMA_SQL);
  await db.exec(MIGRATION_002);
  await db.exec(MIGRATION_003);

  // Seed pre-existing households, users, and a pre-existing locked month (2026-01) BEFORE migration 004
  await db.exec(`
    INSERT INTO auth.users (id, email) VALUES
      ('${USER_ANNA}', 'anna@example.test'),
      ('${USER_ERIK}', 'erik@example.test'),
      ('${USER_OUTSIDER}', 'outsider@example.test');

    INSERT INTO public.households (id, stripe_status, created_by) VALUES
      ('${HH_A}', 'active', '${USER_ANNA}'),
      ('${HH_B}', 'active', '${USER_OUTSIDER}');

    UPDATE public.profiles SET household_id = '${HH_A}', role = 'owner', share_private_economy = false WHERE id = '${USER_ANNA}';
    UPDATE public.profiles SET household_id = '${HH_A}', role = 'member', share_private_economy = false WHERE id = '${USER_ERIK}';
    UPDATE public.profiles SET household_id = '${HH_B}', role = 'owner', share_private_economy = false WHERE id = '${USER_OUTSIDER}';

    INSERT INTO public.month_bill_amounts (household_id, month_id, bill_id, amount)
    VALUES ('${HH_A}', '2026-01', 'bill_rent', 10000);

    INSERT INTO public.month_handled_payments (household_id, month_id, payment_id, is_handled)
    VALUES ('${HH_A}', '2026-01', 'top_total_lock', true);

    INSERT INTO public.private_month_locks (household_id, user_id, month_id, is_locked)
    VALUES ('${HH_A}', '${USER_ANNA}', '2026-01', true);
  `);

  // Apply migration 004 TWICE to verify 2x idempotency
  await db.exec(MIGRATION_004);
  await db.exec(MIGRATION_004);
  return db;
}

describe('Stage 4 Migration 004: Month-Lock Snapshots, RLS & Non-Fabrication (SE-107)', () => {
  it('runs 2x idempotently without fabricating snapshots or altering pre-existing locked historical rows', async () => {
    const db = await setupStage4Db();
    try {
      const sharedSnaps = await db.query<{ count: string }>('SELECT count(*)::text AS count FROM public.month_lock_snapshots');
      const privSnaps = await db.query<{ count: string }>('SELECT count(*)::text AS count FROM public.private_month_lock_snapshots');
      expect(Number(sharedSnaps.rows[0].count)).toBe(0);
      expect(Number(privSnaps.rows[0].count)).toBe(0);

      // Pre-existing historical rows untouched
      const amt = await db.query<{ amount: string }>(
        `SELECT amount::text FROM public.month_bill_amounts WHERE household_id = '${HH_A}' AND month_id = '2026-01' AND bill_id = 'bill_rent'`
      );
      expect(Number(amt.rows[0].amount)).toBe(10000);
      const lock = await db.query<{ is_handled: boolean }>(
        `SELECT is_handled FROM public.month_handled_payments WHERE household_id = '${HH_A}' AND month_id = '2026-01' AND payment_id = 'top_total_lock'`
      );
      expect(lock.rows[0].is_handled).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('enforces strict household RLS on month_lock_snapshots across lock, unlock, and re-lock', async () => {
    const db = await setupStage4Db();
    try {
      const snapV1 = JSON.stringify({ version: 1, monthId: '2026-04', totalShared: 10000, calculation: { transfersToShared: {}, swishes: [] }, personSummaries: {} });
      const snapV2 = JSON.stringify({ version: 1, monthId: '2026-04', totalShared: 12000, calculation: { transfersToShared: {}, swishes: [] }, personSummaries: {} });

      // 1. Anna (HH_A member) locks 2026-04 -> inserts snapshot
      await runAsUser(db, { userId: USER_ANNA, email: 'anna@example.test' }, async () => {
        await db.query(
          `INSERT INTO public.month_lock_snapshots (household_id, month_id, snapshot_version, snapshot_data, locked_by)
           VALUES ($1, '2026-04', 1, $2::jsonb, $3)`,
          [HH_A, snapV1, USER_ANNA]
        );
      });

      // 2. Erik (same household HH_A) CAN read it
      const erikRead = await runAsUser(db, { userId: USER_ERIK, email: 'erik@example.test' }, async () => {
        return db.query<{ total: string }>(
          `SELECT (snapshot_data->>'totalShared') AS total FROM public.month_lock_snapshots WHERE household_id = $1 AND month_id = '2026-04'`,
          [HH_A]
        );
      });
      expect(erikRead.rows).toHaveLength(1);
      expect(erikRead.rows[0].total).toBe('10000');

      // 3. Outsider (HH_B) gets 0 rows on SELECT and CANNOT insert/update/delete HH_A snapshots
      const outsiderRead = await runAsUser(db, { userId: USER_OUTSIDER, email: 'outsider@example.test' }, async () => {
        return db.query(`SELECT * FROM public.month_lock_snapshots WHERE household_id = $1`, [HH_A]);
      });
      expect(outsiderRead.rows).toHaveLength(0);

      await expect(
        runAsUser(db, { userId: USER_OUTSIDER, email: 'outsider@example.test' }, async () => {
          await db.query(
            `INSERT INTO public.month_lock_snapshots (household_id, month_id, snapshot_version, snapshot_data, locked_by)
             VALUES ($1, '2026-05', 1, $2::jsonb, $3)`,
            [HH_A, snapV1, USER_OUTSIDER]
          );
        })
      ).rejects.toThrow();

      // 4. anon role is denied completely
      await expect(
        runAsUser(db, { userId: '', email: '', role: 'anon' }, async () => {
          await db.query(`SELECT * FROM public.month_lock_snapshots`);
        })
      ).rejects.toThrow(/permission denied/i);

      // 5. Unlock -> DELETE succeeds for household member; Re-lock -> INSERT v2 succeeds
      await runAsUser(db, { userId: USER_ANNA, email: 'anna@example.test' }, async () => {
        await db.query(`DELETE FROM public.month_lock_snapshots WHERE household_id = $1 AND month_id = '2026-04'`, [HH_A]);
        await db.query(
          `INSERT INTO public.month_lock_snapshots (household_id, month_id, snapshot_version, snapshot_data, locked_by)
           VALUES ($1, '2026-04', 1, $2::jsonb, $3)`,
          [HH_A, snapV2, USER_ANNA]
        );
      });

      // 6. service_role can read/manage snapshots
      await db.exec('BEGIN; SET LOCAL ROLE service_role;');
      const sr = await db.query<{ total: string }>(
        `SELECT (snapshot_data->>'totalShared') AS total FROM public.month_lock_snapshots WHERE household_id = $1 AND month_id = '2026-04'`,
        [HH_A]
      );
      await db.exec('COMMIT;');
      expect(sr.rows[0].total).toBe('12000');
    } finally {
      await db.close();
    }
  });

  it('enforces strict per-user privacy RLS on private_month_lock_snapshots (including share_private_economy toggle)', async () => {
    const db = await setupStage4Db();
    try {
      const annaSnap = JSON.stringify({ version: 1, monthId: '2026-04', userId: USER_ANNA, totalPrivateCost: 499, billAmounts: { pb_gym: 499 } });

      // Anna saves her private snapshot
      await runAsUser(db, { userId: USER_ANNA, email: 'anna@example.test' }, async () => {
        await db.query(
          `INSERT INTO public.private_month_lock_snapshots (household_id, user_id, month_id, snapshot_version, snapshot_data)
           VALUES ($1, $2, '2026-04', 1, $3::jsonb)`,
          [HH_A, USER_ANNA, annaSnap]
        );
      });

      // Erik CANNOT read Anna's private snapshot while share_private_economy = false
      const erikBefore = await runAsUser(db, { userId: USER_ERIK, email: 'erik@example.test' }, async () => {
        return db.query(`SELECT * FROM public.private_month_lock_snapshots WHERE user_id = $1`, [USER_ANNA]);
      });
      expect(erikBefore.rows).toHaveLength(0);

      // Erik CANNOT overwrite or delete Anna's private snapshot
      await expect(
        runAsUser(db, { userId: USER_ERIK, email: 'erik@example.test' }, async () => {
          await db.query(
            `INSERT INTO public.private_month_lock_snapshots (household_id, user_id, month_id, snapshot_version, snapshot_data)
             VALUES ($1, $2, '2026-05', 1, $3::jsonb)`,
            [HH_A, USER_ANNA, annaSnap]
          );
        })
      ).rejects.toThrow();

      // When Anna enables share_private_economy = true, Erik CAN read (still cannot write/delete), Outsider STILL gets 0 rows
      await db.exec(`UPDATE public.profiles SET share_private_economy = true WHERE id = '${USER_ANNA}';`);

      const erikAfter = await runAsUser(db, { userId: USER_ERIK, email: 'erik@example.test' }, async () => {
        return db.query<{ cost: string }>(
          `SELECT (snapshot_data->>'totalPrivateCost') AS cost FROM public.private_month_lock_snapshots WHERE user_id = $1`,
          [USER_ANNA]
        );
      });
      expect(erikAfter.rows).toHaveLength(1);
      expect(erikAfter.rows[0].cost).toBe('499');

      const outsiderAfter = await runAsUser(db, { userId: USER_OUTSIDER, email: 'outsider@example.test' }, async () => {
        return db.query(`SELECT * FROM public.private_month_lock_snapshots WHERE user_id = $1`, [USER_ANNA]);
      });
      expect(outsiderAfter.rows).toHaveLength(0);

      // Erik delete attempt removes 0 rows
      await runAsUser(db, { userId: USER_ERIK, email: 'erik@example.test' }, async () => {
        await db.query(`DELETE FROM public.private_month_lock_snapshots WHERE user_id = $1`, [USER_ANNA]);
      });
      const stillThere = await db.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.private_month_lock_snapshots WHERE user_id = '${USER_ANNA}'`);
      expect(Number(stillThere.rows[0].count)).toBe(1);
    } finally {
      await db.close();
    }
  });
});
