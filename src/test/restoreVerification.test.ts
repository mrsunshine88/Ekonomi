import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CORE_SCHEMA_SQL, createIsolatedPostgres, runAsUser } from './isolatedPostgres';

const SYNTH_ADMIN_ID = '10000000-0000-4000-8000-000000000001';
const SYNTH_USER_A_ID = '10000000-0000-4000-8000-000000000002';
const SYNTH_USER_B_ID = '10000000-0000-4000-8000-000000000003';
const SYNTH_HH_A_ID = '20000000-0000-4000-8000-000000000001';
const SYNTH_HH_B_ID = '20000000-0000-4000-8000-000000000002';

interface LogicalBackupSnapshot {
  schemaSql: string;
  tables: Record<string, Record<string, unknown>[]>;
  vercelCronConfig: unknown;
}

const BACKUP_TABLES = [
  'auth.users',
  'storage.buckets',
  'storage.objects',
  'public.households',
  'public.profiles',
  'public.system_admins',
  'public.accounts',
  'public.bills',
  'public.month_bill_amounts',
  'public.month_handled_payments',
  'public.private_bills',
  'public.private_month_amounts',
  'public.private_month_locks',
  'public.user_incomes',
  'public.household_settings',
  'public.global_settings',
  'public.admin_secrets',
  'public.chat_sessions',
  'public.chat_messages',
  'public.funnel_events',
] as const;

describe('Etapp 0: Faktisk backup- och återställningsverifiering i isolerad miljö', () => {
  it('återställer databasstruktur, syntetisk användardata, auth, RLS, triggers, RPC, lagrade filer och konfig till en helt ny isolerad DB', async () => {
    // 1. Bygg käll-DB (isolerad instans A) med syntetiska testdata (0 riktiga användare)
    const sourceDb = await createIsolatedPostgres();
    await sourceDb.exec(CORE_SCHEMA_SQL);

    await sourceDb.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at, last_sign_in_at) VALUES
        ('${SYNTH_ADMIN_ID}', 'synth-admin@test.invalid', now(), now()),
        ('${SYNTH_USER_A_ID}', 'synth-a@test.invalid', now(), now()),
        ('${SYNTH_USER_B_ID}', 'synth-b@test.invalid', now(), now());

      INSERT INTO public.households (id, stripe_status, stripe_customer_id) VALUES
        ('${SYNTH_HH_A_ID}', 'active', 'cus_synth_a'),
        ('${SYNTH_HH_B_ID}', 'free', NULL);

      INSERT INTO public.profiles (id, email, household_id, role, tos_accepted, setup_status, person_account_id) VALUES
        ('${SYNTH_ADMIN_ID}', 'synth-admin@test.invalid', '${SYNTH_HH_A_ID}', 'owner', true, 'subscriber', 'acc_admin'),
        ('${SYNTH_USER_A_ID}', 'synth-a@test.invalid', '${SYNTH_HH_A_ID}', 'member', true, 'subscriber', 'acc_a'),
        ('${SYNTH_USER_B_ID}', 'synth-b@test.invalid', '${SYNTH_HH_B_ID}', 'owner', true, 'subscriber', 'acc_b');

      INSERT INTO public.system_admins (user_id, email) VALUES
        ('${SYNTH_ADMIN_ID}', 'synth-admin@test.invalid');

      INSERT INTO public.accounts (id, household_id, name, type, transfer_method) VALUES
        ('acc_shared_a', '${SYNTH_HH_A_ID}', 'Gemensamt', 'shared', 'transfer'),
        ('acc_admin', '${SYNTH_HH_A_ID}', 'Admin', 'person', 'swish'),
        ('acc_a', '${SYNTH_HH_A_ID}', 'Medlem A', 'person', 'swish'),
        ('acc_b', '${SYNTH_HH_B_ID}', 'Medlem B', 'person', 'swish');

      INSERT INTO public.bills (id, household_id, name, account_id, split_type, default_amount, interval) VALUES
        ('bill_hyra', '${SYNTH_HH_A_ID}', 'Hyra', 'acc_shared_a', 'equal', 10000, 'all'),
        ('bill_el_b', '${SYNTH_HH_B_ID}', 'El B', 'acc_b', 'acc_b', 800, 'all');

      INSERT INTO public.month_bill_amounts (household_id, month_id, bill_id, amount) VALUES
        ('${SYNTH_HH_A_ID}', '2026-01', 'bill_hyra', 10000);

      INSERT INTO public.month_handled_payments (household_id, month_id, payment_id, is_handled) VALUES
        ('${SYNTH_HH_A_ID}', '2026-01', 'top_total_lock', true);

      INSERT INTO public.private_bills (id, household_id, user_id, name, default_amount) VALUES
        ('pb_a', '${SYNTH_HH_A_ID}', '${SYNTH_USER_A_ID}', 'Gym A', 499),
        ('pb_b', '${SYNTH_HH_B_ID}', '${SYNTH_USER_B_ID}', 'Golf B', 800);

      INSERT INTO public.private_month_locks (household_id, user_id, month_id, is_locked) VALUES
        ('${SYNTH_HH_A_ID}', '${SYNTH_USER_A_ID}', '2026-01', true);

      INSERT INTO public.user_incomes (household_id, user_id, name, amount, type) VALUES
        ('${SYNTH_HH_A_ID}', '${SYNTH_USER_A_ID}', 'Lön A', 35000, 'fixed');

      INSERT INTO public.household_settings (household_id, reminder_day) VALUES
        ('${SYNTH_HH_A_ID}', 25);

      INSERT INTO public.global_settings (key, value) VALUES
        ('paywall_active', 'false'),
        ('login_demo_enabled', 'true');

      INSERT INTO public.admin_secrets (key, value) VALUES
        ('STRIPE_PRICE_ID', 'price_synth_test_only');

      INSERT INTO storage.buckets (id, name, public) VALUES
        ('receipts', 'receipts', false);

      INSERT INTO storage.objects (bucket_id, name, owner, metadata) VALUES
        ('receipts', '2026/01/synth-receipt.pdf', '${SYNTH_USER_A_ID}', '{"size": 1024}'::jsonb);

      INSERT INTO public.chat_sessions (id, user_id, status, ticket_type) VALUES
        ('30000000-0000-4000-8000-000000000001', '${SYNTH_USER_A_ID}', 'waiting', 'chat');

      INSERT INTO public.chat_messages (session_id, sender_type, message) VALUES
        ('30000000-0000-4000-8000-000000000001', 'user', 'Syntetiskt supportmeddelande');
    `);

    // 2. Skapa backup-snapshot från käll-DB + schemaläggningskonfig (vercel.json)
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8')
    );

    const snapshot: LogicalBackupSnapshot = {
      schemaSql: CORE_SCHEMA_SQL,
      tables: {},
      vercelCronConfig: vercelConfig.crons,
    };

    for (const table of BACKUP_TABLES) {
      const res = await sourceDb.query<Record<string, unknown>>(`SELECT * FROM ${table}`);
      snapshot.tables[table] = res.rows;
    }

    // 3. Återställ backup till en HELT NY isolerad databasinstans B
    const restoredDb = await createIsolatedPostgres();
    await restoredDb.exec(snapshot.schemaSql);

    for (const table of BACKUP_TABLES) {
      const rows = snapshot.tables[table];
      for (const row of rows) {
        const cols = Object.keys(row);
        const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
        const values = cols.map((col) => {
          const val = row[col];
          if (val !== null && typeof val === 'object' && !(val instanceof Date) && !Array.isArray(val)) {
            return JSON.stringify(val);
          }
          return val;
        });
        await restoredDb.query(
          `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
          values
        );
      }
    }

    // 4a. Verifiera 0 dataförlust på samtliga tabeller inkl. auth.users och storage.objects
    for (const table of BACKUP_TABLES) {
      const srcCount = snapshot.tables[table].length;
      const dstRes = await restoredDb.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${table}`);
      expect(Number(dstRes.rows[0].count), `Row count mismatch for ${table}`).toBe(srcCount);
    }

    // 4b. Verifiera RLS + RPC efter återställning (positiva & negativa rollkontroller)
    const userABills = await runAsUser(
      restoredDb,
      { userId: SYNTH_USER_A_ID, email: 'synth-a@test.invalid' },
      () => restoredDb.query<{ id: string }>(`SELECT id FROM public.bills`)
    );
    expect(userABills.rows.map((r) => r.id)).toEqual(['bill_hyra']);

    const userASecrets = await runAsUser(
      restoredDb,
      { userId: SYNTH_USER_A_ID, email: 'synth-a@test.invalid' },
      () => restoredDb.query(`SELECT key FROM public.admin_secrets`)
    );
    expect(userASecrets.rows).toHaveLength(0);

    const adminCheck = await runAsUser(
      restoredDb,
      { userId: SYNTH_ADMIN_ID, email: 'synth-admin@test.invalid' },
      () => restoredDb.query<{ ok: boolean }>(`SELECT public.is_user_admin() AS ok`)
    );
    expect(adminCheck.rows[0].ok).toBe(true);

    const nonAdminCheck = await runAsUser(
      restoredDb,
      { userId: SYNTH_USER_B_ID, email: 'synth-b@test.invalid' },
      () => restoredDb.query<{ ok: boolean }>(`SELECT public.is_user_admin() AS ok`)
    );
    expect(nonAdminCheck.rows[0].ok).toBe(false);

    // 4c. Verifiera att trigger (on_new_chat_message) fungerar efter återställning
    const beforeTs = await restoredDb.query<{ updated_at: string }>(
      `SELECT updated_at::text FROM public.chat_sessions WHERE id = '30000000-0000-4000-8000-000000000001'`
    );
    await new Promise((r) => setTimeout(r, 20));
    await restoredDb.exec(`
      INSERT INTO public.chat_messages (session_id, sender_type, message)
      VALUES ('30000000-0000-4000-8000-000000000001', 'admin', 'Svar efter återställning');
    `);
    const afterTs = await restoredDb.query<{ updated_at: string }>(
      `SELECT updated_at::text FROM public.chat_sessions WHERE id = '30000000-0000-4000-8000-000000000001'`
    );
    expect(afterTs.rows[0].updated_at).not.toBe(beforeTs.rows[0].updated_at);

    // 4d. Verifiera schemaläggning (vercel.json cron) och lagrade filer (storage.objects)
    expect(snapshot.vercelCronConfig).toEqual([{ path: '/api/cron', schedule: '0 10 * * *' }]);
    const storageRes = await restoredDb.query<{ name: string }>(`SELECT name FROM storage.objects`);
    expect(storageRes.rows[0].name).toBe('2026/01/synth-receipt.pdf');

    await sourceDb.close();
    await restoredDb.close();
  }, 15_000);

  it('verifierar att testmiljön är tekniskt isolerad från produktionsmiljöns yttre tjänster', () => {
    // Ingen produktions-service-role eller Stripe/Postmark-hemlighet får existera i testprocessen
    expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(process.env.STRIPE_SECRET_KEY).toBeUndefined();
    expect(process.env.POSTMARK_SERVER_TOKEN).toBeUndefined();
    expect(process.env.VERCEL_ENV).not.toBe('production');
  });
});
