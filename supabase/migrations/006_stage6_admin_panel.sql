-- ============================================================================
-- Migration 006: Etapp 6 – Adminpanel, Aktivitetsspårning, Aggregerad Funnel
--                & Atomär Stripe-nyckelhantering
-- Täcker: SE-090, SE-091, SE-092, SE-093, SE-094, SE-096, SE-103
-- Egenskaper: Transaktionssäker (BEGIN/COMMIT), 100% idempotent, noll dataförlust.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. SE-090: Separat aktivitetsspårning (profiles.last_seen_at + touch_last_seen)
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION public.touch_last_seen()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  -- Serverbaserad tidsstämpel (now()) med 15 minuters server-side throttling
  UPDATE public.profiles
  SET last_seen_at = now()
  WHERE id = v_uid
    AND (last_seen_at IS NULL OR last_seen_at < now() - interval '15 minutes');
END;
$$;

REVOKE ALL ON FUNCTION public.touch_last_seen() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.touch_last_seen() TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. SE-090, SE-091 & SE-096: Uppdaterad admin_get_all_users() med last_seen_at
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.admin_get_all_users();

CREATE OR REPLACE FUNCTION public.admin_get_all_users()
RETURNS TABLE (
  id UUID,
  email VARCHAR,
  created_at TIMESTAMPTZ,
  last_sign_in_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  is_blocked BOOLEAN,
  is_vip BOOLEAN,
  is_admin BOOLEAN,
  chat_agent BOOLEAN,
  handles_chat BOOLEAN,
  handles_email BOOLEAN,
  handles_info BOOLEAN,
  prio_chat INTEGER,
  prio_email INTEGER,
  prio_info INTEGER,
  is_unconfirmed BOOLEAN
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
    u.id,
    CAST(u.email AS VARCHAR) AS email,
    u.created_at,
    u.last_sign_in_at,
    pr.last_seen_at,
    (u.banned_until IS NOT NULL AND u.banned_until > now()) AS is_blocked,
    EXISTS (
      SELECT 1
      FROM public.households h
      WHERE h.id = pr.household_id
        AND h.stripe_status = 'vip'
    ) AS is_vip,
    (
      lower(COALESCE(u.email, '')) = 'apersson508@gmail.com'
      OR EXISTS (
        SELECT 1
        FROM public.system_admins sa
        WHERE sa.user_id = u.id
           OR (u.email IS NOT NULL AND lower(COALESCE(sa.email, '')) = lower(u.email))
      )
    ) AS is_admin,
    COALESCE(pr.chat_agent, false) AS chat_agent,
    COALESCE(pr.handles_chat, true) AS handles_chat,
    COALESCE(pr.handles_email, false) AS handles_email,
    COALESCE(pr.handles_info, false) AS handles_info,
    COALESCE(pr.prio_chat, 1) AS prio_chat,
    COALESCE(pr.prio_email, 1) AS prio_email,
    COALESCE(pr.prio_info, 1) AS prio_info,
    (u.email_confirmed_at IS NULL) AS is_unconfirmed
  FROM auth.users u
  LEFT JOIN public.profiles pr ON pr.id = u.id
  ORDER BY u.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_all_users() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_all_users() TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. SE-093: Aggregerad funnel-RPC (eliminerar 1 000-rads PostgREST-trunkering)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_admin_funnel_stats(INTEGER);

CREATE OR REPLACE FUNCTION public.get_admin_funnel_stats(p_days INTEGER DEFAULT NULL)
RETURNS TABLE (
  event TEXT,
  unique_sessions BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.is_user_admin() THEN
    RAISE EXCEPTION 'Obehörig. Endast administratörer har åtkomst.';
  END IF;

  IF p_days IS NOT NULL AND p_days <= 0 THEN
    RAISE EXCEPTION 'Ogiltigt antal dagar.';
  END IF;

  RETURN QUERY
  SELECT
    fe.event::TEXT AS event,
    COUNT(DISTINCT fe.session_id)::BIGINT AS unique_sessions
  FROM public.funnel_events fe
  WHERE p_days IS NULL
     OR fe.created_at >= now() - make_interval(days => p_days)
  GROUP BY fe.event
  ORDER BY fe.event ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_funnel_stats(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_admin_funnel_stats(INTEGER) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. SE-092 & SE-103: Atomär transaktionell Stripe-nyckeluppdatering + härdad
--    set_admin_secret för bakåtkompatibilitet med äldre klienter
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_admin_secret(
  secret_key VARCHAR,
  secret_value VARCHAR
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_key TEXT;
  v_val TEXT;
BEGIN
  IF NOT public.is_user_admin() THEN
    RAISE EXCEPTION 'Obehörig. Endast administratörer kan ändra hemligheter.';
  END IF;

  v_key := btrim(COALESCE(secret_key, ''));
  v_val := btrim(COALESCE(secret_value, ''));

  IF v_key = '' OR v_val = '' THEN
    RAISE EXCEPTION 'Nyckel och värde får inte vara tomma.';
  END IF;

  INSERT INTO public.admin_secrets (key, value)
  VALUES (v_key, v_val)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
END;
$$;

REVOKE ALL ON FUNCTION public.set_admin_secret(VARCHAR, VARCHAR) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_admin_secret(VARCHAR, VARCHAR) TO authenticated;

DROP FUNCTION IF EXISTS public.set_stripe_secrets(TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.set_stripe_secrets(
  p_secret_key TEXT DEFAULT NULL,
  p_webhook_secret TEXT DEFAULT NULL,
  p_price_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_secret_key TEXT;
  v_webhook_secret TEXT;
  v_price_id TEXT;
  v_updated TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF NOT public.is_user_admin() THEN
    RAISE EXCEPTION 'Obehörig. Endast administratörer kan uppdatera Stripe-nycklar.';
  END IF;

  v_secret_key := NULLIF(btrim(COALESCE(p_secret_key, '')), '');
  v_webhook_secret := NULLIF(btrim(COALESCE(p_webhook_secret, '')), '');
  v_price_id := NULLIF(btrim(COALESCE(p_price_id, '')), '');

  IF v_secret_key IS NULL AND v_webhook_secret IS NULL AND v_price_id IS NULL THEN
    RAISE EXCEPTION 'Minst en Stripe-nyckel måste anges.';
  END IF;

  -- Strikt format- och prefixvalidering innan sparning (atomär rollback vid minsta fel)
  IF v_secret_key IS NOT NULL AND v_secret_key !~ '^sk_(live|test)_[^\s]+$' THEN
    RAISE EXCEPTION 'Ogiltig Stripe Secret Key (måste börja med sk_live_ eller sk_test_).';
  END IF;

  IF v_webhook_secret IS NOT NULL AND v_webhook_secret !~ '^whsec_[^\s]+$' THEN
    RAISE EXCEPTION 'Ogiltig Stripe Webhook Secret (måste börja med whsec_).';
  END IF;

  IF v_price_id IS NOT NULL AND v_price_id !~ '^price_[^\s]+$' THEN
    RAISE EXCEPTION 'Ogiltigt Stripe Price ID (måste börja med price_).';
  END IF;

  IF v_secret_key IS NOT NULL THEN
    INSERT INTO public.admin_secrets (key, value)
    VALUES ('STRIPE_SECRET_KEY', v_secret_key)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    v_updated := array_append(v_updated, 'STRIPE_SECRET_KEY');
  END IF;

  IF v_webhook_secret IS NOT NULL THEN
    INSERT INTO public.admin_secrets (key, value)
    VALUES ('STRIPE_WEBHOOK_SECRET', v_webhook_secret)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    v_updated := array_append(v_updated, 'STRIPE_WEBHOOK_SECRET');
  END IF;

  IF v_price_id IS NOT NULL THEN
    INSERT INTO public.admin_secrets (key, value)
    VALUES ('STRIPE_PRICE_ID', v_price_id)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    v_updated := array_append(v_updated, 'STRIPE_PRICE_ID');
  END IF;

  -- Returnera endast uppdaterade nyckelnamn, aldrig hemliga värden
  RETURN jsonb_build_object('updated_keys', to_jsonb(v_updated));
END;
$$;

REVOKE ALL ON FUNCTION public.set_stripe_secrets(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_stripe_secrets(TEXT, TEXT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. SE-094: Idempotent Realtime-publikation för page_visits & demo_visits
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.page_visits;
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.demo_visits;
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END IF;
END $$;

COMMIT;
