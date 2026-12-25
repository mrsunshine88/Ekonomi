-- =============================================================================
-- Migration 004: Stage 4 — Immutable Month-Lock Snapshots (SE-107, EM-22)
-- =============================================================================
-- - Transactional and 2x idempotent.
-- - Adds month_lock_snapshots & private_month_lock_snapshots for future locks.
-- - NEVER modifies or fabricates snapshots for pre-existing historical locked months.
-- - Enforces strict household & private-user RLS plus explicit service_role grants.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.month_lock_snapshots (
  household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
  month_id TEXT NOT NULL,
  snapshot_version INTEGER NOT NULL DEFAULT 1,
  snapshot_data JSONB NOT NULL,
  locked_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  locked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, month_id)
);

CREATE TABLE IF NOT EXISTS public.private_month_lock_snapshots (
  household_id UUID NOT NULL REFERENCES public.households(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  month_id TEXT NOT NULL,
  snapshot_version INTEGER NOT NULL DEFAULT 1,
  snapshot_data JSONB NOT NULL,
  locked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, user_id, month_id)
);

ALTER TABLE public.month_lock_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.private_month_lock_snapshots ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.month_lock_snapshots FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.private_month_lock_snapshots FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.month_lock_snapshots TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.private_month_lock_snapshots TO authenticated;
GRANT ALL ON TABLE public.month_lock_snapshots TO service_role;
GRANT ALL ON TABLE public.private_month_lock_snapshots TO service_role;

-- RLS policies for month_lock_snapshots (household members only)
DROP POLICY IF EXISTS "month_lock_snapshots_select_household" ON public.month_lock_snapshots;
CREATE POLICY "month_lock_snapshots_select_household"
  ON public.month_lock_snapshots
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.household_id = month_lock_snapshots.household_id
    )
  );

DROP POLICY IF EXISTS "month_lock_snapshots_insert_household" ON public.month_lock_snapshots;
CREATE POLICY "month_lock_snapshots_insert_household"
  ON public.month_lock_snapshots
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.household_id = month_lock_snapshots.household_id
    )
  );

DROP POLICY IF EXISTS "month_lock_snapshots_update_household" ON public.month_lock_snapshots;
CREATE POLICY "month_lock_snapshots_update_household"
  ON public.month_lock_snapshots
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.household_id = month_lock_snapshots.household_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.household_id = month_lock_snapshots.household_id
    )
  );

DROP POLICY IF EXISTS "month_lock_snapshots_delete_household" ON public.month_lock_snapshots;
CREATE POLICY "month_lock_snapshots_delete_household"
  ON public.month_lock_snapshots
  FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.household_id = month_lock_snapshots.household_id
    )
  );

-- RLS policies for private_month_lock_snapshots (strict user isolation; partner read only if share_private_economy = true)
DROP POLICY IF EXISTS "private_month_lock_snapshots_select" ON public.private_month_lock_snapshots;
CREATE POLICY "private_month_lock_snapshots_select"
  ON public.private_month_lock_snapshots
  FOR SELECT
  TO authenticated
  USING (
    (
      user_id = auth.uid()
      AND EXISTS (
        SELECT 1
        FROM public.profiles me
        WHERE me.id = auth.uid()
          AND me.household_id = private_month_lock_snapshots.household_id
      )
    )
    OR (
      EXISTS (
        SELECT 1
        FROM public.profiles me
        JOIN public.profiles owner_p ON owner_p.id = private_month_lock_snapshots.user_id
        WHERE me.id = auth.uid()
          AND me.household_id = private_month_lock_snapshots.household_id
          AND owner_p.household_id = private_month_lock_snapshots.household_id
          AND owner_p.share_private_economy = true
      )
    )
  );

DROP POLICY IF EXISTS "private_month_lock_snapshots_insert_own" ON public.private_month_lock_snapshots;
CREATE POLICY "private_month_lock_snapshots_insert_own"
  ON public.private_month_lock_snapshots
  FOR INSERT
  TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.profiles me
      WHERE me.id = auth.uid()
        AND me.household_id = private_month_lock_snapshots.household_id
    )
  );

DROP POLICY IF EXISTS "private_month_lock_snapshots_update_own" ON public.private_month_lock_snapshots;
CREATE POLICY "private_month_lock_snapshots_update_own"
  ON public.private_month_lock_snapshots
  FOR UPDATE
  TO authenticated
  USING (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.profiles me
      WHERE me.id = auth.uid()
        AND me.household_id = private_month_lock_snapshots.household_id
    )
  )
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.profiles me
      WHERE me.id = auth.uid()
        AND me.household_id = private_month_lock_snapshots.household_id
    )
  );

DROP POLICY IF EXISTS "private_month_lock_snapshots_delete_own" ON public.private_month_lock_snapshots;
CREATE POLICY "private_month_lock_snapshots_delete_own"
  ON public.private_month_lock_snapshots
  FOR DELETE
  TO authenticated
  USING (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.profiles me
      WHERE me.id = auth.uid()
        AND me.household_id = private_month_lock_snapshots.household_id
    )
  );

-- Add snapshot tables to supabase_realtime publication if it exists (idempotent)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'month_lock_snapshots'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.month_lock_snapshots;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'private_month_lock_snapshots'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.private_month_lock_snapshots;
    END IF;
  END IF;
END $$;

COMMIT;
