-- ============================================================================
-- Migration 009: RC5 – Säker per-användare närvaro & livscykel (SE-113)
-- Egenskaper:
--   - Transaktionssäker (BEGIN / COMMIT), 2x idempotent, 0 destruktiv DDL.
--   - Strikt admin-only RLS för läsning (ingen obehörig användare eller anon
--     kan någonsin läsa andra användares närvaroinformation via REST, RPC eller
--     Supabase Realtime postgres_changes).
--   - Per-flik/per-enhet isolering via session_id (UUID) ägt av auth.uid().
--   - Strikt server-side allowlist för page/page_label (inga URL-parametrar,
--     ekonomiska uppgifter eller användarinmatningar kan lagras).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.user_presence_sessions (
  session_id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  page TEXT NOT NULL DEFAULT '/',
  page_label TEXT NOT NULL DEFAULT 'Startsidan',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'idle')),
  page_entered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_presence_sessions_user_id
  ON public.user_presence_sessions (user_id);

CREATE INDEX IF NOT EXISTS idx_user_presence_sessions_updated_at
  ON public.user_presence_sessions (updated_at);

ALTER TABLE public.user_presence_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_presence_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_presence_sessions TO authenticated;

DROP POLICY IF EXISTS "Only admins can read presence sessions" ON public.user_presence_sessions;
CREATE POLICY "Only admins can read presence sessions"
  ON public.user_presence_sessions
  FOR SELECT
  TO authenticated
  USING (public.is_user_admin());

-- ----------------------------------------------------------------------------
-- 1. upsert_user_presence: skriv/uppdatera ENDAST egen session med allowlistad vy
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_user_presence(
  p_session_id UUID,
  p_page TEXT DEFAULT '/',
  p_status TEXT DEFAULT 'active'
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_role TEXT;
  v_clean_page TEXT;
  v_page_label TEXT;
  v_clean_status TEXT;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  IF p_session_id IS NULL THEN
    RAISE EXCEPTION 'Ogiltigt session_id.';
  END IF;

  v_role := CASE WHEN public.is_user_admin() THEN 'admin' ELSE 'user' END;

  -- Strikt allowlistad systemdel (inga query-parametrar, fragment eller fri text)
  CASE COALESCE(p_page, '/')
    WHEN '/month' THEN
      v_clean_page := '/month'; v_page_label := 'Månadsvy';
    WHEN '/stats' THEN
      v_clean_page := '/stats'; v_page_label := 'Statistik';
    WHEN '/manage' THEN
      v_clean_page := '/manage'; v_page_label := 'Hantera Räkningar';
    WHEN '/mypages' THEN
      v_clean_page := '/mypages'; v_page_label := 'Mina Sidor';
    WHEN '/privat' THEN
      v_clean_page := '/privat'; v_page_label := 'Privat';
    WHEN '/support' THEN
      v_clean_page := '/support'; v_page_label := 'Kundservice';
    WHEN '/admin' THEN
      v_clean_page := '/admin'; v_page_label := 'Admin';
    WHEN '/admin/learning' THEN
      v_clean_page := '/admin/learning'; v_page_label := 'Admin Inlärning';
    WHEN '/om' THEN
      v_clean_page := '/om'; v_page_label := 'Om SmartEkonomi';
    ELSE
      v_clean_page := '/'; v_page_label := 'Startsidan';
  END CASE;

  v_clean_status := CASE WHEN p_status = 'idle' THEN 'idle' ELSE 'active' END;

  -- Opportunistisk städning av utgångna föräldralösa sessioner (> 15 min utan heartbeat)
  DELETE FROM public.user_presence_sessions
  WHERE updated_at < now() - interval '15 minutes';

  -- Upsert på session_id med ägarskydd (kan aldrig skriva över annan användares session)
  INSERT INTO public.user_presence_sessions (
    session_id,
    user_id,
    role,
    page,
    page_label,
    status,
    page_entered_at,
    last_activity_at,
    updated_at
  )
  VALUES (
    p_session_id,
    v_uid,
    v_role,
    v_clean_page,
    v_page_label,
    v_clean_status,
    now(),
    now(),
    now()
  )
  ON CONFLICT (session_id) DO UPDATE SET
    role = EXCLUDED.role,
    page = EXCLUDED.page,
    page_label = EXCLUDED.page_label,
    status = EXCLUDED.status,
    page_entered_at = CASE
      WHEN public.user_presence_sessions.page = EXCLUDED.page
        THEN public.user_presence_sessions.page_entered_at
      ELSE now()
    END,
    last_activity_at = CASE
      WHEN EXCLUDED.status = 'active' THEN now()
      ELSE public.user_presence_sessions.last_activity_at
    END,
    updated_at = now()
  WHERE public.user_presence_sessions.user_id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_user_presence(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_user_presence(UUID, TEXT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. remove_user_presence: rensa ENDAST den egna stängda/övergivna fliken
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.remove_user_presence(p_session_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR p_session_id IS NULL THEN
    RETURN;
  END IF;

  DELETE FROM public.user_presence_sessions
  WHERE session_id = p_session_id
    AND user_id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.remove_user_presence(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_user_presence(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. admin_get_live_presence: enbart admins, returnerar endast färska rader (<= 2 min)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_get_live_presence()
RETURNS TABLE (
  session_id UUID,
  user_id UUID,
  role TEXT,
  page TEXT,
  page_label TEXT,
  status TEXT,
  page_entered_at TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.is_user_admin() THEN
    RAISE EXCEPTION 'Obehörig. Endast administratörer har åtkomst.';
  END IF;

  RETURN QUERY
  SELECT
    ups.session_id,
    ups.user_id,
    ups.role,
    ups.page,
    ups.page_label,
    ups.status,
    ups.page_entered_at,
    ups.last_activity_at,
    ups.updated_at
  FROM public.user_presence_sessions ups
  WHERE ups.updated_at >= now() - interval '2 minutes'
    AND ups.last_activity_at > now() - interval '15 minutes'
  ORDER BY ups.updated_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_live_presence() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_live_presence() TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Lägg till user_presence_sessions i supabase_realtime (idempotent, RLS-filtrerad)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'user_presence_sessions'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.user_presence_sessions;
    END IF;
  END IF;
END
$$;

COMMIT;
