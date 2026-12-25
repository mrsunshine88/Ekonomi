import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CORE_SCHEMA_SQL, createIsolatedPostgres, runAsUser } from './isolatedPostgres';

const MIGRATION_005_PATH = resolve(process.cwd(), 'supabase/migrations/005_stage5_push_dedup.sql');

describe('Stage 5 DB Migration 005 — Push Subscription Deduplication (SE-053)', () => {
  it('deduplicates pre-existing duplicate endpoints keeping newest, enforces uniqueness per (user_id, endpoint), and is 2x idempotent', async () => {
    const db = await createIsolatedPostgres();
    try {
      await db.exec(CORE_SCHEMA_SQL);
      const u1 = '11111111-1111-4111-8111-111111111111';
      const u2 = '22222222-2222-4222-8222-222222222222';
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES
          ('${u1}', 'anna@example.test'),
          ('${u2}', 'erik@example.test');
      `);

      // Seed duplicate endpoints for u1 + same endpoint for u2 (allowed across users)
      await db.exec(`
        INSERT INTO public.push_subscriptions (id, user_id, subscription, created_at) VALUES
          ('aaaa0000-0000-4000-8000-000000000001', '${u1}', '{"endpoint":"https://push.example.test/sub1","keys":{"p256dh":"old"}}'::jsonb, '2026-01-01T00:00:00Z'),
          ('aaaa0000-0000-4000-8000-000000000002', '${u1}', '{"endpoint":"https://push.example.test/sub1","keys":{"p256dh":"new"}}'::jsonb, '2026-02-01T00:00:00Z'),
          ('aaaa0000-0000-4000-8000-000000000003', '${u1}', '{"endpoint":"https://push.example.test/sub2","keys":{"p256dh":"other"}}'::jsonb, '2026-02-01T00:00:00Z'),
          ('aaaa0000-0000-4000-8000-000000000004', '${u2}', '{"endpoint":"https://push.example.test/sub1","keys":{"p256dh":"u2"}}'::jsonb, '2026-02-01T00:00:00Z');
      `);

      const migrationSql = readFileSync(MIGRATION_005_PATH, 'utf8');
      // Run 2x to prove idempotency
      await db.exec(migrationSql);
      await db.exec(migrationSql);

      const remaining = await db.query<{ id: string; user_id: string; key: string }>(
        `SELECT id::text, user_id::text, subscription->'keys'->>'p256dh' AS key FROM public.push_subscriptions ORDER BY user_id, id`
      );
      expect(remaining.rows).toHaveLength(3);
      // Oldest duplicate for u1/sub1 was removed; newest ("new") preserved!
      expect(remaining.rows.some(r => r.id === 'aaaa0000-0000-4000-8000-000000000001')).toBe(false);
      expect(remaining.rows.some(r => r.id === 'aaaa0000-0000-4000-8000-000000000002' && r.key === 'new')).toBe(true);
      expect(remaining.rows.some(r => r.id === 'aaaa0000-0000-4000-8000-000000000003')).toBe(true);
      expect(remaining.rows.some(r => r.id === 'aaaa0000-0000-4000-8000-000000000004')).toBe(true);

      // Inserting duplicate (u1, sub1) MUST now fail with unique violation (23505)
      await expect(
        runAsUser(db, { userId: u1, email: 'anna@example.test' }, async () => {
          await db.exec(`
            INSERT INTO public.push_subscriptions (user_id, subscription)
            VALUES ('${u1}', '{"endpoint":"https://push.example.test/sub1","keys":{"p256dh":"dup"}}'::jsonb);
          `);
        })
      ).rejects.toThrow(/duplicate key|unique/i);

      // Inserting a distinct endpoint for u1 succeeds under RLS
      await runAsUser(db, { userId: u1, email: 'anna@example.test' }, async () => {
        await db.exec(`
          INSERT INTO public.push_subscriptions (user_id, subscription)
          VALUES ('${u1}', '{"endpoint":"https://push.example.test/sub3","keys":{"p256dh":"ok"}}'::jsonb);
        `);
      });
      const countU1 = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.push_subscriptions WHERE user_id = '${u1}'`);
      expect(countU1.rows[0].c).toBe(3);
    } finally {
      await db.close();
    }
  });

  it('SE-066 & SE-045: enforces accounts RLS order on household creation and owner/self-only RLS on user_incomes', async () => {
    const db = await createIsolatedPostgres();
    try {
      await db.exec(CORE_SCHEMA_SQL);
      await db.exec(readFileSync(MIGRATION_005_PATH, 'utf8'));
      // Run 2x idempotently
      await db.exec(readFileSync(MIGRATION_005_PATH, 'utf8'));

      // Enable real production-like RLS on households insert & accounts
      await db.exec(`
        ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS "accounts_household_access" ON public.accounts;
        CREATE POLICY "accounts_household_access" ON public.accounts
          FOR ALL TO authenticated
          USING (public.user_in_household(household_id))
          WITH CHECK (public.user_in_household(household_id));

        DROP POLICY IF EXISTS "households_authenticated_insert" ON public.households;
        CREATE POLICY "households_authenticated_insert" ON public.households
          FOR INSERT TO authenticated
          WITH CHECK (true);
      `);

      const ownerA = '11111111-1111-4111-8111-111111111111';
      const memberA = '22222222-2222-4222-8222-222222222222';
      const ownerB = '33333333-3333-4333-8333-333333333333';
      const hhA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const hhB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const newHh = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES
          ('${ownerA}', 'ownerA@example.test'),
          ('${memberA}', 'memberA@example.test'),
          ('${ownerB}', 'ownerB@example.test');
        INSERT INTO public.households (id, stripe_status) VALUES
          ('${hhA}', 'active'),
          ('${hhB}', 'active');
        INSERT INTO public.profiles (id, email, household_id, role) VALUES
          ('${ownerA}', 'ownerA@example.test', '${hhA}', 'owner'),
          ('${memberA}', 'memberA@example.test', '${hhA}', 'member'),
          ('${ownerB}', 'ownerB@example.test', '${hhB}', 'owner');
      `);

      // SE-066: Proving accounts.insert BEFORE profiles.household_id fails RLS, while linking profile FIRST succeeds!
      await expect(
        runAsUser(db, { userId: memberA, email: 'memberA@example.test' }, async () => {
          await db.exec(`INSERT INTO public.households (id) VALUES ('${newHh}');`);
          await db.exec(`INSERT INTO public.accounts (id, household_id, name, type) VALUES ('acc_fail', '${newHh}', 'Gemensamt', 'shared');`);
        })
      ).rejects.toThrow(/row-level security/i);

      await runAsUser(db, { userId: memberA, email: 'memberA@example.test' }, async () => {
        await db.exec(`INSERT INTO public.households (id) VALUES ('${newHh}');`);
        await db.exec(`UPDATE public.profiles SET household_id = '${newHh}', role = 'owner', person_account_id = NULL WHERE id = '${memberA}';`);
        await db.exec(`
          INSERT INTO public.accounts (id, household_id, name, type) VALUES
            ('acc_s', '${newHh}', 'Gemensamt konto', 'shared'),
            ('acc_p', '${newHh}', 'memberA', 'person');
        `);
        await db.exec(`UPDATE public.profiles SET person_account_id = 'acc_p' WHERE id = '${memberA}';`);
      });

      const movedProfile = await db.query<{ household_id: string; person_account_id: string }>(
        `SELECT household_id::text, person_account_id FROM public.profiles WHERE id = '${memberA}'`
      );
      expect(movedProfile.rows[0]).toEqual({ household_id: newHh, person_account_id: 'acc_p' });

      // Move memberA back into hhA to test user_incomes RLS (SE-045)
      await db.exec(`UPDATE public.profiles SET household_id = '${hhA}', role = 'member', person_account_id = NULL WHERE id = '${memberA}';`);

      // Owner A CAN insert income for partner memberA in same household hhA
      await runAsUser(db, { userId: ownerA, email: 'ownerA@example.test' }, async () => {
        await db.exec(`
          INSERT INTO public.user_incomes (household_id, user_id, name, amount, type)
          VALUES ('${hhA}', '${memberA}', 'Partners Lön', 31000, 'fixed');
        `);
      });

      // Member A CANNOT insert income for ownerA (only own incomes allowed for non-owners!)
      await expect(
        runAsUser(db, { userId: memberA, email: 'memberA@example.test' }, async () => {
          await db.exec(`
            INSERT INTO public.user_incomes (household_id, user_id, name, amount, type)
            VALUES ('${hhA}', '${ownerA}', 'Fusk', 99999, 'fixed');
          `);
        })
      ).rejects.toThrow(/row-level security/i);

      // Owner A CANNOT insert income for outsider ownerB in hhB
      await expect(
        runAsUser(db, { userId: ownerA, email: 'ownerA@example.test' }, async () => {
          await db.exec(`
            INSERT INTO public.user_incomes (household_id, user_id, name, amount, type)
            VALUES ('${hhA}', '${ownerB}', 'Cross-HH', 1000, 'fixed');
          `);
        })
      ).rejects.toThrow(/row-level security/i);
    } finally {
      await db.close();
    }
  });
});
