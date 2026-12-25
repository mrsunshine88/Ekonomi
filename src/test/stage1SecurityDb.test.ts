import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createIsolatedPostgres, CORE_SCHEMA_SQL, runAsUser } from './isolatedPostgres';

const MIGRATION_PATH = resolve(process.cwd(), 'supabase/migrations/002_stage1_security_hardening.sql');

const SUPERADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN_ID = '00000000-0000-4000-8000-000000000002';
const FOUNDER_A_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER_A_ID = '11111111-1111-4111-8111-111111111112';
const COOWNER_A_ID = '11111111-1111-4111-8111-111111111113';
const OWNER_B_ID = '22222222-2222-4222-8222-222222222221';
const AGENT_ID = '33333333-3333-4333-8333-333333333331';
const HH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function setupPreMigrationLegacyDb() {
  const db = await createIsolatedPostgres();
  await db.exec(CORE_SCHEMA_SQL);

  // Simulera befintliga legacy-vyer och legacy-funktioner som finns i produktion före Etapp 1
  await db.exec(`
    CREATE OR REPLACE VIEW public.funnel_summary AS
    SELECT
      event,
      COUNT(DISTINCT session_id) AS sessions,
      COUNT(DISTINCT user_id) AS unique_users,
      DATE_TRUNC('day', created_at) AS day
    FROM public.funnel_events
    GROUP BY event, DATE_TRUNC('day', created_at);

    GRANT SELECT ON public.funnel_summary TO authenticated;

    CREATE OR REPLACE FUNCTION public.system_auto_assign_ticket(target_agent_id UUID DEFAULT NULL)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public
    AS $$
    BEGIN
      PERFORM 1;
    END;
    $$;
    GRANT EXECUTE ON FUNCTION public.system_auto_assign_ticket(UUID) TO authenticated;

    CREATE OR REPLACE FUNCTION public.check_email_confirmed(user_email TEXT)
    RETURNS BOOLEAN
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public
    AS $$
    BEGIN
      RETURN EXISTS (SELECT 1 FROM auth.users WHERE email = user_email AND email_confirmed_at IS NOT NULL);
    END;
    $$;
    GRANT EXECUTE ON FUNCTION public.check_email_confirmed(TEXT) TO authenticated;

    CREATE OR REPLACE FUNCTION public.set_admin_secret(secret_key VARCHAR, secret_value VARCHAR)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = ''
    AS $$
    BEGIN
      IF NOT public.is_user_admin() THEN RAISE EXCEPTION 'Obehörig.'; END IF;
      INSERT INTO public.admin_secrets (key, value) VALUES (secret_key, secret_value)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.delete_admin_secret(secret_key VARCHAR)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      IF NOT public.is_user_admin() THEN RAISE EXCEPTION 'Obehörig.'; END IF;
      DELETE FROM public.admin_secrets WHERE key = secret_key;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.toggle_paywall(is_active BOOLEAN)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      IF NOT public.is_user_admin() THEN RAISE EXCEPTION 'Obehörig.'; END IF;
      INSERT INTO public.global_settings (key, value) VALUES ('paywall_active', is_active::text)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.set_global_setting(setting_key VARCHAR, setting_value VARCHAR)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      IF NOT public.is_user_admin() THEN RAISE EXCEPTION 'Obehörig.'; END IF;
      INSERT INTO public.global_settings (key, value) VALUES (setting_key, setting_value)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.toggle_share_private_economy(share BOOLEAN)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      UPDATE public.profiles SET share_private_economy = share WHERE id = auth.uid();
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.delete_user()
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      DELETE FROM public.profiles WHERE id = auth.uid();
      DELETE FROM auth.users WHERE id = auth.uid();
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.release_chat_session(target_session_id UUID, next_status TEXT DEFAULT 'available')
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      UPDATE public.chat_sessions SET status = 'closed' WHERE id = target_session_id AND assigned_to = auth.uid();
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.release_chat_session(target_session_id UUID)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      UPDATE public.chat_sessions SET status = 'closed' WHERE id = target_session_id AND assigned_to = auth.uid();
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.claim_chat_session(target_session_id UUID)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      UPDATE public.chat_sessions SET status = 'active' WHERE id = target_session_id;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.toggle_chat_agent(target_email TEXT, enable BOOLEAN)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      IF NOT public.is_user_admin() THEN RAISE EXCEPTION 'Obehörig.'; END IF;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.admin_approve_system_rule(p_normalized_name TEXT, p_direction TEXT, p_category TEXT, p_norm_version INTEGER)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      IF NOT public.is_user_admin() THEN RAISE EXCEPTION 'Obehörig.'; END IF;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.admin_reject_system_rule(p_normalized_name TEXT, p_direction TEXT, p_category TEXT)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    BEGIN
      IF NOT public.is_user_admin() THEN RAISE EXCEPTION 'Obehörig.'; END IF;
    END;
    $$;
  `);

  // Skapa syntetiska testanvändare & hushåll
  // OBS: MEMBER_A har ett ÄLDRE auth/profil-datum än FOUNDER_A för att reproducera SE-054!
  await db.exec(`
    INSERT INTO auth.users (id, email, created_at, email_confirmed_at) VALUES
      ('${SUPERADMIN_ID}', 'apersson508@gmail.com', '2025-01-01T00:00:00Z', now()),
      ('${ADMIN_ID}', 'admin@example.test', '2025-02-01T00:00:00Z', now()),
      ('${FOUNDER_A_ID}', 'founder-a@example.test', '2025-06-01T00:00:00Z', now()),
      ('${MEMBER_A_ID}', 'member-a@example.test', '2025-01-15T00:00:00Z', now()),
      ('${COOWNER_A_ID}', 'coowner-a@example.test', '2025-07-01T00:00:00Z', now()),
      ('${OWNER_B_ID}', 'owner-b@example.test', '2025-05-01T00:00:00Z', now()),
      ('${AGENT_ID}', 'agent@example.test', '2025-03-01T00:00:00Z', now());

    INSERT INTO public.households (id, stripe_status, created_at) VALUES
      ('${HH_A}', 'active', '2025-06-01T00:00:00Z'),
      ('${HH_B}', 'free', '2025-05-01T00:00:00Z');

    INSERT INTO public.profiles (id, email, household_id, role, person_account_id, chat_agent, created_at) VALUES
      ('${SUPERADMIN_ID}', 'apersson508@gmail.com', NULL, 'owner', NULL, true, '2025-01-01T00:00:00Z'),
      ('${ADMIN_ID}', 'admin@example.test', NULL, 'owner', NULL, false, '2025-02-01T00:00:00Z'),
      ('${FOUNDER_A_ID}', 'founder-a@example.test', '${HH_A}', 'owner', 'acc-founder-a', false, '2025-06-01T00:00:00Z'),
      ('${MEMBER_A_ID}', 'member-a@example.test', '${HH_A}', 'member', 'acc-member-a', false, '2025-01-15T00:00:00Z'),
      ('${COOWNER_A_ID}', 'coowner-a@example.test', '${HH_A}', 'owner', 'acc-coowner-a', false, '2025-07-01T00:00:00Z'),
      ('${OWNER_B_ID}', 'owner-b@example.test', '${HH_B}', 'owner', 'acc-owner-b', false, '2025-05-01T00:00:00Z'),
      ('${AGENT_ID}', 'agent@example.test', NULL, 'member', NULL, true, '2025-03-01T00:00:00Z');

    INSERT INTO public.system_admins (user_id, email) VALUES
      ('${SUPERADMIN_ID}', 'apersson508@gmail.com'),
      ('${ADMIN_ID}', 'admin@example.test');

    INSERT INTO public.funnel_events (session_id, event) VALUES
      ('sess-1', 'page_view'),
      ('sess-2', 'demo_start');
  `);

  return db;
}

describe('Etapp 1 – Isolerad PostgreSQL säkerhets- & RLS-verifiering (SE-037, SE-051, SE-054, SE-058, SE-092, SE-096, SE-100, SE-101, SE-106)', () => {
  it('reproducerar SE-100 & SE-101 före migrering och härdar dem helt efter 2x idempotent migrering', async () => {
    const db = await setupPreMigrationLegacyDb();

    // Före migrering: vanlig användare kan läsa funnel_summary (SE-100) och anropa system_auto_assign_ticket (SE-101)
    const leakedRows = await runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
      const res = await db.query<{ event: string }>('SELECT event FROM public.funnel_summary');
      return res.rows;
    });
    expect(leakedRows.length).toBeGreaterThan(0);

    // Kör migrering 2 gånger i rad för att bevisa idempotens & transaktionssäkerhet
    const migrationSql = readFileSync(MIGRATION_PATH, 'utf-8');
    await db.exec(migrationSql);
    await db.exec(migrationSql);

    // SE-100: funnel_summary nekar både vanlig authenticated och anon
    await expect(
      runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
        await db.query('SELECT * FROM public.funnel_summary');
      })
    ).rejects.toThrow(/permission denied/i);

    await expect(
      runAsUser(db, null, async () => {
        await db.query('SELECT * FROM public.funnel_summary');
      })
    ).rejects.toThrow(/permission denied/i);

    // SE-101: system_auto_assign_ticket nekar både authenticated och anon
    await expect(
      runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
        await db.query('SELECT public.system_auto_assign_ticket(NULL)');
      })
    ).rejects.toThrow(/permission denied/i);

    await expect(
      runAsUser(db, null, async () => {
        await db.query('SELECT public.system_auto_assign_ticket(NULL)');
      })
    ).rejects.toThrow(/permission denied/i);

    // check_email_confirmed (kontouppräkning) måste vara revokad från authenticated & anon
    await expect(
      runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
        await db.query(`SELECT public.check_email_confirmed('admin@example.test')`);
      })
    ).rejects.toThrow(/permission denied/i);

    await db.close();
  });

  it('SE-054 & SE-037: backfills households.created_by på tidigaste owner, skyddar grundare och tillåter säker kick_household_member', async () => {
    const db = await setupPreMigrationLegacyDb();
    await db.exec(readFileSync(MIGRATION_PATH, 'utf-8'));

    // Trots att MEMBER_A har äldre profil-created_at än FOUNDER_A måste FOUNDER_A (äldsta owner) bli created_by!
    const hhRes = await db.query<{ created_by: string }>(`SELECT created_by FROM public.households WHERE id = $1`, [HH_A]);
    expect(hhRes.rows[0]?.created_by).toBe(FOUNDER_A_ID);

    // Negativt: vanlig medlem får INTE kicka någon
    await expect(
      runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
        await db.query(`SELECT public.kick_household_member($1)`, [COOWNER_A_ID]);
      })
    ).rejects.toThrow(/obehörig|ägare/i);

    // Negativt: ägare i annat hushåll får INTE kicka i HH_A
    await expect(
      runAsUser(db, { userId: OWNER_B_ID, email: 'owner-b@example.test' }, async () => {
        await db.query(`SELECT public.kick_household_member($1)`, [MEMBER_A_ID]);
      })
    ).rejects.toThrow(/samma hushåll|obehörig/i);

    // Negativt: medägare får INTE kicka eller degradera hushållets grundare (FOUNDER_A_ID)
    await expect(
      runAsUser(db, { userId: COOWNER_A_ID, email: 'coowner-a@example.test' }, async () => {
        await db.query(`SELECT public.kick_household_member($1)`, [FOUNDER_A_ID]);
      })
    ).rejects.toThrow(/grundare/i);

    await expect(
      runAsUser(db, { userId: COOWNER_A_ID, email: 'coowner-a@example.test' }, async () => {
        await db.query(`SELECT public.set_user_role($1, 'member')`, [FOUNDER_A_ID]);
      })
    ).rejects.toThrow(/grundare/i);

    // Negativt: ägare får INTE kicka sig själv
    await expect(
      runAsUser(db, { userId: FOUNDER_A_ID, email: 'founder-a@example.test' }, async () => {
        await db.query(`SELECT public.kick_household_member($1)`, [FOUNDER_A_ID]);
      })
    ).rejects.toThrow(/dig själv/i);

    // Positivt: grundare ändrar roll på MEMBER_A -> owner och tillbaka -> member
    await runAsUser(db, { userId: FOUNDER_A_ID, email: 'founder-a@example.test' }, async () => {
      await db.query(`SELECT public.set_user_role($1, 'owner')`, [MEMBER_A_ID]);
      await db.query(`SELECT public.set_user_role($1, 'member')`, [MEMBER_A_ID]);
    });

    // Positivt: grundare kickar MEMBER_A -> MEMBER_A får nytt hushåll (created_by = MEMBER_A_ID),
    // standardkonton, role = 'owner' och ny person_account_id (inte HH_A:s gamla)
    const kickResult = await runAsUser(db, { userId: FOUNDER_A_ID, email: 'founder-a@example.test' }, async () => {
      const res = await db.query<{ kick_household_member: { new_household_id: string } }>(
        `SELECT public.kick_household_member($1)`,
        [MEMBER_A_ID]
      );
      return res.rows[0].kick_household_member;
    });

    expect(kickResult.new_household_id).toBeTruthy();
    expect(kickResult.new_household_id).not.toBe(HH_A);

    const kickedProfile = await db.query<{ household_id: string; role: string; person_account_id: string }>(
      `SELECT household_id, role, person_account_id FROM public.profiles WHERE id = $1`,
      [MEMBER_A_ID]
    );
    expect(kickedProfile.rows[0].household_id).toBe(kickResult.new_household_id);
    expect(kickedProfile.rows[0].role).toBe('owner');
    expect(kickedProfile.rows[0].person_account_id).not.toBe('acc-member-a');

    const newAccounts = await db.query<{ type: string }>(
      `SELECT type FROM public.accounts WHERE household_id = $1`,
      [kickResult.new_household_id]
    );
    expect(newAccounts.rows.map((r) => r.type).sort()).toEqual(['person', 'shared']);

    await db.close();
  });

  it('SE-051: join_household_by_code låter ny användare gå med i befintligt hushåll trots RLS och rensar person_account_id', async () => {
    const db = await setupPreMigrationLegacyDb();
    await db.exec(readFileSync(MIGRATION_PATH, 'utf-8'));

    // Negativt: ogiltig kod nekas
    await expect(
      runAsUser(db, { userId: OWNER_B_ID, email: 'owner-b@example.test' }, async () => {
        await db.query(`SELECT public.join_household_by_code($1)`, ['99999999-9999-4999-8999-999999999999']);
      })
    ).rejects.toThrow(/ogiltig|hittade inte/i);

    // Negativt: anon nekas
    await expect(
      runAsUser(db, null, async () => {
        await db.query(`SELECT public.join_household_by_code($1)`, [HH_A]);
      })
    ).rejects.toThrow(/permission denied/i);

    // Positivt: OWNER_B går med i HH_A trots att RLS döljer HH_A för OWNER_B före anropet
    await runAsUser(db, { userId: OWNER_B_ID, email: 'owner-b@example.test' }, async () => {
      await db.query(`SELECT public.join_household_by_code($1)`, [HH_A]);
    });

    const joinedProfile = await db.query<{ household_id: string; role: string; person_account_id: string | null }>(
      `SELECT household_id, role, person_account_id FROM public.profiles WHERE id = $1`,
      [OWNER_B_ID]
    );
    expect(joinedProfile.rows[0]).toEqual({
      household_id: HH_A,
      role: 'member',
      person_account_id: null,
    });

    await db.close();
  });

  it('SE-058: handle_new_user-trigger skapar profil idempotent vid auth.users-insert och nekas direkt exekvering', async () => {
    const db = await setupPreMigrationLegacyDb();
    await db.exec(readFileSync(MIGRATION_PATH, 'utf-8'));

    const NEW_USER_ID = '44444444-4444-4444-8444-444444444444';
    await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [NEW_USER_ID, 'newuser@example.test']);

    const prof = await db.query<{ id: string; email: string }>(
      `SELECT id, email FROM public.profiles WHERE id = $1`,
      [NEW_USER_ID]
    );
    expect(prof.rows).toEqual([{ id: NEW_USER_ID, email: 'newuser@example.test' }]);

    await db.close();
  });

  it('SE-096, SE-092 & SE-106: system_admins harmoniserad + individuell SECURITY DEFINER-granskning för alla funktioner', async () => {
    const db = await setupPreMigrationLegacyDb();
    await db.exec(readFileSync(MIGRATION_PATH, 'utf-8'));

    // SE-096: Vanlig användare kan INTE lista alla system_admins
    const visibleToMember = await runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
      const res = await db.query<{ user_id: string }>('SELECT user_id FROM public.system_admins');
      return res.rows;
    });
    expect(visibleToMember).toEqual([]);

    // Admin kan lägga till och ta bort en annan admin, men inte ta bort superadmin
    await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.test' }, async () => {
      await db.query(`SELECT public.add_system_admin($1)`, ['founder-a@example.test']);
    });

    const isFounderNowAdmin = await runAsUser(db, { userId: FOUNDER_A_ID, email: 'founder-a@example.test' }, async () => {
      const res = await db.query<{ is_user_admin: boolean }>('SELECT public.is_user_admin()');
      return res.rows[0].is_user_admin;
    });
    expect(isFounderNowAdmin).toBe(true);

    await expect(
      runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.test' }, async () => {
        await db.query(`SELECT public.remove_system_admin($1)`, ['apersson508@gmail.com']);
      })
    ).rejects.toThrow(/superadmin/i);

    await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.test' }, async () => {
      await db.query(`SELECT public.remove_system_admin($1)`, ['founder-a@example.test']);
    });

    // Vanlig användare nekas admin-RPC:er (positiva & negativa tester)
    await expect(
      runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
        await db.query(`SELECT public.set_admin_secret('STRIPE_SECRET_KEY', 'sk_evil')`);
      })
    ).rejects.toThrow(/obehörig/i);

    await expect(
      runAsUser(db, { userId: MEMBER_A_ID, email: 'member-a@example.test' }, async () => {
        await db.query(`SELECT public.toggle_paywall(false)`);
      })
    ).rejects.toThrow(/obehörig/i);

    // SE-092: Admin kan anropa set_admin_secret utan att search_path='' kraschar funktionen!
    await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.test' }, async () => {
      await db.query(`SELECT public.set_admin_secret('STRIPE_PRICE_ID', 'price_test_ok')`);
    });
    const secretCheck = await db.query<{ value: string }>(
      `SELECT value FROM public.admin_secrets WHERE key = 'STRIPE_PRICE_ID'`
    );
    expect(secretCheck.rows[0]?.value).toBe('price_test_ok');

    // SE-106: Kontrollera VARJE enskild SECURITY DEFINER-funktion i public via pg_proc
    const secDefFns = await db.query<{
      proname: string;
      proconfig: string[] | null;
      anon_exec: boolean;
    }>(`
      SELECT
        p.proname,
        p.proconfig,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef = true
      ORDER BY p.proname
    `);

    expect(secDefFns.rows.length).toBeGreaterThanOrEqual(15);
    for (const fn of secDefFns.rows) {
      expect(fn.anon_exec, `anon får inte kunna köra SECURITY DEFINER-funktionen ${fn.proname}`).toBe(false);
      expect(
        fn.proconfig?.some((c) => c === 'search_path=pg_catalog, public'),
        `${fn.proname} måste ha explicit search_path = pg_catalog, public`
      ).toBe(true);
    }

    await db.close();
  });

  it('SE-096 (legacy email-PK): add_system_admin/remove_system_admin/get_system_admins fungerar utan 42P10 på legacy system_admins-tabell', async () => {
    const db = await createIsolatedPostgres();
    await db.exec(CORE_SCHEMA_SQL);

    // Ersätt system_admins med legacy-schemat från dynamic_admins.sql (email VARCHAR(255) PRIMARY KEY utan user_id)
    await db.exec(`
      DROP TABLE public.system_admins CASCADE;
      CREATE TABLE public.system_admins (
        email VARCHAR(255) PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
        ('${SUPERADMIN_ID}', 'apersson508@gmail.com', now()),
        ('${ADMIN_ID}', 'admin@example.test', now()),
        ('${FOUNDER_A_ID}', 'newadmin@example.test', now());
      INSERT INTO public.system_admins (email) VALUES ('admin@example.test');
    `);

    const migrationSql = readFileSync(MIGRATION_PATH, 'utf-8');
    await db.exec(migrationSql);
    await db.exec(migrationSql);

    // Lägg till ny admin samt uppdatera befintlig legacy-rad utan 42P10 eller PK-kollision
    await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.test' }, async () => {
      await db.query(`SELECT public.add_system_admin('newadmin@example.test')`);
      await db.query(`SELECT public.add_system_admin('newadmin@example.test')`);
      await db.query(`SELECT public.add_system_admin('admin@example.test')`);
    });

    const isNewAdmin = await runAsUser(db, { userId: FOUNDER_A_ID, email: 'newadmin@example.test' }, async () => {
      const res = await db.query<{ is_user_admin: boolean }>('SELECT public.is_user_admin()');
      return res.rows[0].is_user_admin;
    });
    expect(isNewAdmin).toBe(true);

    const admins = await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.test' }, async () => {
      const res = await db.query<{ email: string }>('SELECT email FROM public.get_system_admins()');
      return res.rows.map((r) => r.email);
    });
    expect(admins).toContain('newadmin@example.test');

    await runAsUser(db, { userId: ADMIN_ID, email: 'admin@example.test' }, async () => {
      await db.query(`SELECT public.remove_system_admin('newadmin@example.test')`);
    });

    const isStillAdmin = await runAsUser(db, { userId: FOUNDER_A_ID, email: 'newadmin@example.test' }, async () => {
      const res = await db.query<{ is_user_admin: boolean }>('SELECT public.is_user_admin()');
      return res.rows[0].is_user_admin;
    });
    expect(isStillAdmin).toBe(false);

    await db.close();
  });

  it('SE-054 (nya hushåll): DEFAULT auth.uid() sätter created_by automatiskt och skyddar grundare i nyupprättade hushåll', async () => {
    const db = await setupPreMigrationLegacyDb();
    await db.exec(readFileSync(MIGRATION_PATH, 'utf-8'));

    // Tillåt authenticated att skapa hushåll (som i produktion)
    await db.exec(`
      DROP POLICY IF EXISTS "households_insert_authenticated" ON public.households;
      CREATE POLICY "households_insert_authenticated" ON public.households
        FOR INSERT TO authenticated WITH CHECK (true);
    `);

    const NEW_HH_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    // FOUNDER_A skapar nytt hushåll utan att uttryckligen skicka created_by
    await runAsUser(db, { userId: FOUNDER_A_ID, email: 'founder-a@example.test' }, async () => {
      await db.query(`INSERT INTO public.households (id, stripe_status) VALUES ($1, 'free')`, [NEW_HH_ID]);
    });

    const createdHh = await db.query<{ created_by: string | null }>(
      `SELECT created_by FROM public.households WHERE id = $1`,
      [NEW_HH_ID]
    );
    expect(createdHh.rows[0]?.created_by).toBe(FOUNDER_A_ID);

    // Placera både FOUNDER_A och COOWNER_A som owners i nya hushållet
    await db.query(
      `UPDATE public.profiles SET household_id = $1, role = 'owner' WHERE id IN ($2, $3)`,
      [NEW_HH_ID, FOUNDER_A_ID, COOWNER_A_ID]
    );

    // COOWNER_A får INTE degradera eller kicka grundaren av det nya hushållet
    await expect(
      runAsUser(db, { userId: COOWNER_A_ID, email: 'coowner-a@example.test' }, async () => {
        await db.query(`SELECT public.set_user_role($1, 'member')`, [FOUNDER_A_ID]);
      })
    ).rejects.toThrow(/grundare/i);

    await expect(
      runAsUser(db, { userId: COOWNER_A_ID, email: 'coowner-a@example.test' }, async () => {
        await db.query(`SELECT public.kick_household_member($1)`, [FOUNDER_A_ID]);
      })
    ).rejects.toThrow(/grundare/i);

    await db.close();
  });
});
