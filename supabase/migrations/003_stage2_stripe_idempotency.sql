-- ============================================================================
-- Migration 003: Etapp 2 – Stripe-idempotens, atomär checkout-låsning & VIP-skydd
-- Täcker: SE-002 (lås/kundåteranvändning), SE-008, SE-102, SE-103 (webhook funnel)
-- Egenskaper: Transaktionssäker (BEGIN/COMMIT), 100% idempotent, noll dataförlust.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Tabell för transaktionsomfattande Stripe webhook-idempotens (SE-102)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  event_created BIGINT NOT NULL DEFAULT 0,
  household_id UUID REFERENCES public.households(id) ON DELETE SET NULL,
  customer_id TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_stripe_webhook_events_customer
  ON public.stripe_webhook_events (customer_id)
  WHERE customer_id IS NOT NULL;

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stripe_webhook_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.stripe_webhook_events TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Additiva kolumner på public.households (bevarar all befintlig data)
-- ----------------------------------------------------------------------------
ALTER TABLE public.households
  ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_last_event_created BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS stripe_checkout_lock_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_households_stripe_customer_id
  ON public.households (stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. Atomär checkout-låsning per hushåll (förhindrar dubbla kunder/checkouts, SE-002)
--    Anropas enbart server-side med service_role.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.acquire_household_checkout_lock(
  p_household_id UUID,
  p_lock_seconds INTEGER DEFAULT 30
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_hh public.households%ROWTYPE;
  v_ttl INTEGER;
BEGIN
  IF p_household_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_household');
  END IF;

  -- Radlås (FOR UPDATE) serialiserar samtidiga checkout-försök för samma hushåll
  SELECT *
  INTO v_hh
  FROM public.households
  WHERE id = p_household_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF v_hh.stripe_status IN ('active', 'vip') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'already_subscribed',
      'stripe_status', v_hh.stripe_status
    );
  END IF;

  IF v_hh.stripe_checkout_lock_until IS NOT NULL AND v_hh.stripe_checkout_lock_until > now() THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'checkout_in_progress'
    );
  END IF;

  v_ttl := GREATEST(1, LEAST(COALESCE(p_lock_seconds, 30), 120));

  UPDATE public.households
  SET stripe_checkout_lock_until = now() + make_interval(secs => v_ttl)
  WHERE id = p_household_id;

  RETURN jsonb_build_object(
    'ok', true,
    'stripe_status', v_hh.stripe_status,
    'stripe_customer_id', v_hh.stripe_customer_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_household_checkout_lock(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_household_checkout_lock(UUID, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.release_household_checkout_lock(
  p_household_id UUID,
  p_stripe_customer_id TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_household_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.households
  SET stripe_checkout_lock_until = NULL,
      stripe_customer_id = COALESCE(stripe_customer_id, NULLIF(trim(COALESCE(p_stripe_customer_id, '')), ''))
  WHERE id = p_household_id;
END;
$$;

REVOKE ALL ON FUNCTION public.release_household_checkout_lock(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_household_checkout_lock(UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Atomär, transaktionsomfattande Stripe-webhook-behandling (SE-008, SE-102, SE-103)
--    Eventet markeras i stripe_webhook_events i SAMMA transaktion som
--    households-uppdateringen och funnel_events-loggningen.
--    Vid minsta fel rullar PostgreSQL tillbaka ALLT så eventet kan återförsökas säkert.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_stripe_webhook_event(
  p_event_id TEXT,
  p_event_type TEXT,
  p_event_created BIGINT,
  p_household_id UUID DEFAULT NULL,
  p_customer_id TEXT DEFAULT NULL,
  p_subscription_id TEXT DEFAULT NULL,
  p_target_status TEXT DEFAULT NULL,
  p_funnel_session_id TEXT DEFAULT NULL,
  p_user_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_inserted_event_id TEXT;
  v_hh public.households%ROWTYPE;
  v_clean_customer_id TEXT;
  v_clean_sub_id TEXT;
  v_clean_funnel_id TEXT;
  v_valid_user_id UUID := NULL;
  v_final_status TEXT := NULL;
  v_vip_protected BOOLEAN := false;
BEGIN
  IF p_event_id IS NULL OR trim(p_event_id) = '' THEN
    RAISE EXCEPTION 'Missing Stripe event_id';
  END IF;

  IF p_target_status IS NOT NULL AND p_target_status NOT IN ('active', 'past_due', 'canceled', 'free') THEN
    RAISE EXCEPTION 'Invalid target stripe_status: %', p_target_status;
  END IF;

  v_clean_customer_id := NULLIF(trim(COALESCE(p_customer_id, '')), '');
  v_clean_sub_id := NULLIF(trim(COALESCE(p_subscription_id, '')), '');
  v_clean_funnel_id := NULLIF(trim(COALESCE(p_funnel_session_id, '')), '');

  -- 1. Atomär idempotensregistrering (household_id sätts först när raden verifierats för att undvika FK-fel)
  INSERT INTO public.stripe_webhook_events (
    event_id,
    event_type,
    event_created,
    household_id,
    customer_id
  )
  VALUES (
    trim(p_event_id),
    COALESCE(NULLIF(trim(COALESCE(p_event_type, '')), ''), 'unknown'),
    COALESCE(p_event_created, 0),
    NULL,
    v_clean_customer_id
  )
  ON CONFLICT (event_id) DO NOTHING
  RETURNING event_id INTO v_inserted_event_id;

  IF v_inserted_event_id IS NULL THEN
    RETURN jsonb_build_object(
      'processed', false,
      'duplicate', true
    );
  END IF;

  -- 2. Lås mål-hushåll med FOR UPDATE (via household_id först, annars stripe_customer_id)
  --    v_hh är typad som public.households%ROWTYPE så v_hh.id är säkert NULL när ingen rad hittats.
  IF p_household_id IS NOT NULL THEN
    SELECT *
    INTO v_hh
    FROM public.households
    WHERE id = p_household_id
    FOR UPDATE;
  END IF;

  IF v_hh.id IS NULL AND v_clean_customer_id IS NOT NULL THEN
    SELECT *
    INTO v_hh
    FROM public.households
    WHERE stripe_customer_id = v_clean_customer_id
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_hh.id IS NOT NULL THEN
    -- Uppdatera webhook-loggens household_id nu när FK-raden garanterat existerar
    UPDATE public.stripe_webhook_events
    SET household_id = v_hh.id
    WHERE event_id = v_inserted_event_id;

    -- 3. Ovillkorligt VIP-skydd på samtliga Stripe-event (SE-008 & Scenario 8)
    IF v_hh.stripe_status = 'vip' THEN
      v_vip_protected := true;
      v_final_status := 'vip';
      UPDATE public.households
      SET stripe_customer_id = COALESCE(stripe_customer_id, v_clean_customer_id),
          stripe_subscription_id = COALESCE(v_clean_sub_id, stripe_subscription_id),
          stripe_last_event_created = GREATEST(COALESCE(stripe_last_event_created, 0), COALESCE(p_event_created, 0)),
          stripe_checkout_lock_until = NULL
      WHERE id = v_hh.id;
    ELSIF p_target_status IS NOT NULL THEN
      v_final_status := p_target_status;
      UPDATE public.households
      SET stripe_status = p_target_status,
          stripe_customer_id = COALESCE(v_clean_customer_id, stripe_customer_id),
          stripe_subscription_id = COALESCE(v_clean_sub_id, stripe_subscription_id),
          stripe_last_event_created = GREATEST(COALESCE(stripe_last_event_created, 0), COALESCE(p_event_created, 0)),
          stripe_checkout_lock_until = NULL
      WHERE id = v_hh.id;
    ELSE
      v_final_status := v_hh.stripe_status;
      UPDATE public.households
      SET stripe_customer_id = COALESCE(v_clean_customer_id, stripe_customer_id),
          stripe_last_event_created = GREATEST(COALESCE(stripe_last_event_created, 0), COALESCE(p_event_created, 0)),
          stripe_checkout_lock_until = NULL
      WHERE id = v_hh.id;
    END IF;

    -- 4. Logga premium_complete exakt en gång i samma atomära transaktion (SE-103)
    --    Verifiera p_user_id mot auth.users (fallback NULL om kontot raderats) så FK aldrig rullar tillbaka betalningen!
    IF p_event_type = 'checkout.session.completed' AND p_target_status = 'active' THEN
      IF p_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
        v_valid_user_id := p_user_id;
      END IF;

      INSERT INTO public.funnel_events (session_id, user_id, event, metadata)
      VALUES (
        COALESCE(v_clean_funnel_id, v_hh.id::TEXT),
        v_valid_user_id,
        'premium_complete',
        jsonb_build_object(
          'household_id', v_hh.id,
          'stripe_event_id', v_inserted_event_id
        )
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'processed', true,
    'duplicate', false,
    'household_id', v_hh.id,
    'final_status', v_final_status,
    'vip_protected', v_vip_protected
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_stripe_webhook_event(TEXT, TEXT, BIGINT, UUID, TEXT, TEXT, TEXT, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_stripe_webhook_event(TEXT, TEXT, BIGINT, UUID, TEXT, TEXT, TEXT, TEXT, UUID)
  TO service_role;

COMMIT;
