import { PGlite } from '@electric-sql/pglite';

export interface IsolatedRoleContext {
  userId: string;
  email: string;
  role?: 'authenticated' | 'anon';
}

/**
 * Skapar en 100% isolerad, in-process PostgreSQL-instans (PGlite) med Supabase-kompatibelt
 * auth-schema (auth.users, auth.uid(), auth.jwt(), auth.role()) samt rollerna anon,
 * authenticated och service_role för äkta RLS-, trigger- och SECURITY DEFINER-verifiering.
 *
 * OBS: Ingen koppling till produktion eller nätverk existerar.
 */
export async function createIsolatedPostgres(): Promise<PGlite> {
  const db = new PGlite();

  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS storage;

    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      END IF;
    END $$;

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
    GRANT USAGE ON SCHEMA storage TO authenticated, service_role;

    CREATE TABLE IF NOT EXISTS auth.users (
      id UUID PRIMARY KEY,
      email VARCHAR(255) UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_sign_in_at TIMESTAMPTZ,
      email_confirmed_at TIMESTAMPTZ,
      banned_until TIMESTAMPTZ
    );

    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS UUID
    LANGUAGE sql
    STABLE
    AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::UUID;
    $$;

    CREATE OR REPLACE FUNCTION auth.role()
    RETURNS TEXT
    LANGUAGE sql
    STABLE
    AS $$
      SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), 'anon');
    $$;

    CREATE OR REPLACE FUNCTION auth.jwt()
    RETURNS JSONB
    LANGUAGE sql
    STABLE
    AS $$
      SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::JSONB;
    $$;

    CREATE TABLE IF NOT EXISTS storage.buckets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      public BOOLEAN NOT NULL DEFAULT false
    );

    CREATE TABLE IF NOT EXISTS storage.objects (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id TEXT NOT NULL REFERENCES storage.buckets(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      owner UUID REFERENCES auth.users(id) ON DELETE SET NULL,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  return db;
}

/**
 * Kärnschema för SmartEkonomi i isolerad testdatabas.
 * Speglar produktionens tabeller, foreign keys, RLS och grundfunktioner.
 */
export const CORE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS public.households (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    stripe_status TEXT NOT NULL DEFAULT 'free',
    stripe_customer_id TEXT,
    state_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email VARCHAR(255),
    household_id UUID REFERENCES public.households(id) ON DELETE SET NULL,
    role TEXT NOT NULL DEFAULT 'member',
    tos_accepted BOOLEAN NOT NULL DEFAULT false,
    setup_status TEXT NOT NULL DEFAULT 'new_user',
    share_private_economy BOOLEAN NOT NULL DEFAULT false,
    person_account_id TEXT,
    chat_agent BOOLEAN NOT NULL DEFAULT false,
    handles_chat BOOLEAN NOT NULL DEFAULT true,
    handles_email BOOLEAN NOT NULL DEFAULT false,
    handles_info BOOLEAN NOT NULL DEFAULT false,
    prio_chat INTEGER NOT NULL DEFAULT 1,
    prio_email INTEGER NOT NULL DEFAULT 1,
    prio_info INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.system_admins (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.accounts (
    id TEXT PRIMARY KEY,
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('shared', 'person')),
    transfer_method TEXT DEFAULT 'transfer'
  );

  CREATE TABLE IF NOT EXISTS public.bills (
    id TEXT PRIMARY KEY,
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    account_id TEXT NOT NULL,
    split_type TEXT NOT NULL DEFAULT 'equal',
    custom_split JSONB DEFAULT '{}'::jsonb,
    default_amount NUMERIC NOT NULL DEFAULT 0,
    interval TEXT NOT NULL DEFAULT 'all',
    custom_months INTEGER[],
    warn_if_zero BOOLEAN NOT NULL DEFAULT false,
    is_loan BOOLEAN NOT NULL DEFAULT false,
    total_debt NUMERIC,
    fixed_fee NUMERIC DEFAULT 0,
    is_archived BOOLEAN NOT NULL DEFAULT false,
    is_auto_transfer TEXT,
    start_month TEXT,
    end_month TEXT
  );

  CREATE TABLE IF NOT EXISTS public.month_bill_amounts (
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    month_id TEXT NOT NULL,
    bill_id TEXT NOT NULL,
    amount NUMERIC NOT NULL DEFAULT 0,
    amortization NUMERIC,
    interest NUMERIC,
    fee NUMERIC,
    PRIMARY KEY (household_id, month_id, bill_id)
  );

  CREATE TABLE IF NOT EXISTS public.month_handled_payments (
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    month_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    is_handled BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (household_id, month_id, payment_id)
  );

  CREATE TABLE IF NOT EXISTS public.private_bills (
    id TEXT PRIMARY KEY,
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    default_amount NUMERIC NOT NULL DEFAULT 0,
    interval TEXT NOT NULL DEFAULT 'all',
    custom_months INTEGER[],
    warn_if_zero BOOLEAN NOT NULL DEFAULT false,
    is_shared BOOLEAN NOT NULL DEFAULT false,
    is_loan BOOLEAN NOT NULL DEFAULT false,
    total_debt NUMERIC,
    fixed_fee NUMERIC DEFAULT 0,
    is_archived BOOLEAN NOT NULL DEFAULT false,
    start_month TEXT,
    end_month TEXT
  );

  CREATE TABLE IF NOT EXISTS public.private_month_amounts (
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    month_id TEXT NOT NULL,
    bill_id TEXT NOT NULL,
    amount NUMERIC NOT NULL DEFAULT 0,
    amortization NUMERIC,
    interest NUMERIC,
    fee NUMERIC,
    PRIMARY KEY (household_id, user_id, month_id, bill_id)
  );

  CREATE TABLE IF NOT EXISTS public.private_month_locks (
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    month_id TEXT NOT NULL,
    is_locked BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (household_id, user_id, month_id)
  );

  CREATE TABLE IF NOT EXISTS public.user_incomes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    amount NUMERIC NOT NULL DEFAULT 0,
    type TEXT NOT NULL CHECK (type IN ('fixed', 'variable')),
    pay_date DATE,
    include_in_proportional_split BOOLEAN NOT NULL DEFAULT true
  );

  CREATE TABLE IF NOT EXISTS public.household_settings (
    household_id UUID PRIMARY KEY REFERENCES public.households(id) ON DELETE CASCADE,
    show_summary BOOLEAN NOT NULL DEFAULT true,
    show_swish_summary BOOLEAN NOT NULL DEFAULT true,
    show_transfer_summary BOOLEAN NOT NULL DEFAULT true,
    enable_management_buttons BOOLEAN NOT NULL DEFAULT true,
    reminder_day INTEGER CHECK (reminder_day >= 1 AND reminder_day <= 31)
  );

  CREATE TABLE IF NOT EXISTS public.global_settings (
    key VARCHAR(255) PRIMARY KEY,
    value VARCHAR(255) NOT NULL
  );

  CREATE TABLE IF NOT EXISTS public.admin_secrets (
    key VARCHAR(255) PRIMARY KEY,
    value VARCHAR(255) NOT NULL
  );

  CREATE TABLE IF NOT EXISTS public.push_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    subscription JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.admin_push_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_email TEXT NOT NULL,
    subscription JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.chat_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    visitor_id TEXT,
    status TEXT NOT NULL DEFAULT 'waiting',
    ticket_type TEXT NOT NULL DEFAULT 'chat',
    inbound_address TEXT,
    email_subject TEXT,
    assigned_to UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    assigned_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES public.chat_sessions(id) ON DELETE CASCADE,
    sender_type TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.agent_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID UNIQUE NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'offline',
    cooldown_until TIMESTAMPTZ,
    connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.funnel_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id TEXT NOT NULL,
    user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    event TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.page_visits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    visited_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS public.demo_visits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id TEXT NOT NULL,
    visited_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE OR REPLACE FUNCTION public.is_user_admin()
  RETURNS BOOLEAN
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
  BEGIN
    IF auth.uid() IS NULL THEN
      RETURN FALSE;
    END IF;
    RETURN EXISTS (
      SELECT 1 FROM public.system_admins sa WHERE sa.user_id = auth.uid()
    );
  END;
  $$;

  CREATE OR REPLACE FUNCTION public.user_in_household(target_hh_id UUID)
  RETURNS BOOLEAN
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid() AND p.household_id = target_hh_id
    );
  $$;

  CREATE OR REPLACE FUNCTION public.update_chat_session_timestamp()
  RETURNS TRIGGER
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
  BEGIN
    UPDATE public.chat_sessions SET updated_at = now() WHERE id = NEW.session_id;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS on_new_chat_message ON public.chat_messages;
  CREATE TRIGGER on_new_chat_message
  AFTER INSERT ON public.chat_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.update_chat_session_timestamp();

  -- RLS & grundläggande behörigheter
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
  GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
  GRANT SELECT ON public.global_settings TO anon;

  ALTER TABLE public.households ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.bills ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.private_bills ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.admin_secrets ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.funnel_events ENABLE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS "household_members_select" ON public.households;
  CREATE POLICY "household_members_select" ON public.households
    FOR SELECT TO authenticated
    USING (public.user_in_household(id));

  DROP POLICY IF EXISTS "profiles_own_or_household" ON public.profiles;
  CREATE POLICY "profiles_own_or_household" ON public.profiles
    FOR SELECT TO authenticated
    USING (id = auth.uid() OR public.user_in_household(household_id));

  DROP POLICY IF EXISTS "profiles_update_self" ON public.profiles;
  CREATE POLICY "profiles_update_self" ON public.profiles
    FOR UPDATE TO authenticated
    USING (id = auth.uid())
    WITH CHECK (id = auth.uid());

  DROP POLICY IF EXISTS "bills_household_access" ON public.bills;
  CREATE POLICY "bills_household_access" ON public.bills
    FOR ALL TO authenticated
    USING (public.user_in_household(household_id))
    WITH CHECK (public.user_in_household(household_id));

  DROP POLICY IF EXISTS "private_bills_owner_access" ON public.private_bills;
  CREATE POLICY "private_bills_owner_access" ON public.private_bills
    FOR ALL TO authenticated
    USING (user_id = auth.uid())
    WITH CHECK (user_id = auth.uid());

  DROP POLICY IF EXISTS "admin_secrets_admin_only" ON public.admin_secrets;
  CREATE POLICY "admin_secrets_admin_only" ON public.admin_secrets
    FOR ALL TO authenticated
    USING (public.is_user_admin())
    WITH CHECK (public.is_user_admin());

  DROP POLICY IF EXISTS "funnel_events_admin_read" ON public.funnel_events;
  CREATE POLICY "funnel_events_admin_read" ON public.funnel_events
    FOR SELECT TO authenticated
    USING (public.is_user_admin());
`;

/**
 * Kör en SQL-funktion som en specifik simulerad Supabase-användare (äkta SET LOCAL ROLE + JWT claims)
 * inuti en transaktion så rolltillstånd aldrig läcker mellan frågor.
 */
export async function runAsUser<T>(
  db: PGlite,
  ctx: IsolatedRoleContext | null,
  fn: () => Promise<T>
): Promise<T> {
  await db.exec('BEGIN');
  try {
    if (!ctx || ctx.role === 'anon') {
      await db.exec(`SET LOCAL ROLE anon`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', '', true)`);
      await db.query(`SELECT set_config('request.jwt.claim.role', 'anon', true)`);
      await db.query(`SELECT set_config('request.jwt.claims', '{}', true)`);
    } else {
      await db.exec(`SET LOCAL ROLE authenticated`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [ctx.userId]);
      await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`, []);
      await db.query(
        `SELECT set_config('request.jwt.claims', $1, true)`,
        [JSON.stringify({ sub: ctx.userId, email: ctx.email, role: 'authenticated' })]
      );
    }
    const result = await fn();
    await db.exec('COMMIT');
    return result;
  } catch (err) {
    await db.exec('ROLLBACK');
    throw err;
  }
}
