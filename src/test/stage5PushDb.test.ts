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
});
