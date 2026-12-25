-- ============================================================================
-- Migration 008: Etapp 9 – Atomär Cron-påminnelseidempotens (SE-112)
-- Täcker: Förhindrar dubbla månadspåminnelser vid samtidiga eller upprepade
--         Vercel Cron-anrop samma dag, samtidigt som misslyckad leverans kan
--         återförsökas säkert.
-- Egenskaper: Transaktionssäker (BEGIN/COMMIT), 100% idempotent, service_role-only.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.cron_reminder_dispatches (
  household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
  target_month_id TEXT NOT NULL,
  dispatch_date DATE NOT NULL,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, target_month_id, dispatch_date)
);

ALTER TABLE public.cron_reminder_dispatches ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.cron_reminder_dispatches FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.cron_reminder_dispatches TO service_role;

-- Atomär reservering: returnerar enbart de hushåll som vann reserveringen denna dag
DROP FUNCTION IF EXISTS public.claim_cron_reminder_dispatches(UUID[], TEXT, DATE);
CREATE OR REPLACE FUNCTION public.claim_cron_reminder_dispatches(
  p_household_ids UUID[],
  p_target_month_id TEXT,
  p_dispatch_date DATE
)
RETURNS TABLE (household_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_household_ids IS NULL OR array_length(p_household_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  IF p_target_month_id IS NULL OR btrim(p_target_month_id) = '' OR p_dispatch_date IS NULL THEN
    RAISE EXCEPTION 'Ogiltiga parametrar för cron-reservering.';
  END IF;

  RETURN QUERY
  INSERT INTO public.cron_reminder_dispatches (household_id, target_month_id, dispatch_date)
  SELECT DISTINCT unnest(p_household_ids), btrim(p_target_month_id), p_dispatch_date
  ON CONFLICT ON CONSTRAINT cron_reminder_dispatches_pkey DO NOTHING
  RETURNING public.cron_reminder_dispatches.household_id;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_cron_reminder_dispatches(UUID[], TEXT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_cron_reminder_dispatches(UUID[], TEXT, DATE) TO service_role;

-- Släpp reservering enbart vid totalt temporärt utskicksfel så nästa körning kan försöka igen
DROP FUNCTION IF EXISTS public.release_cron_reminder_dispatch(UUID, TEXT, DATE);
CREATE OR REPLACE FUNCTION public.release_cron_reminder_dispatch(
  p_household_id UUID,
  p_target_month_id TEXT,
  p_dispatch_date DATE
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_household_id IS NULL OR p_target_month_id IS NULL OR p_dispatch_date IS NULL THEN
    RETURN;
  END IF;

  DELETE FROM public.cron_reminder_dispatches
  WHERE household_id = p_household_id
    AND target_month_id = btrim(p_target_month_id)
    AND dispatch_date = p_dispatch_date;
END;
$$;

REVOKE ALL ON FUNCTION public.release_cron_reminder_dispatch(UUID, TEXT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_cron_reminder_dispatch(UUID, TEXT, DATE) TO service_role;

COMMIT;
