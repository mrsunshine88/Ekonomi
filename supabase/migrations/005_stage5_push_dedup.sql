-- ============================================================================
-- SmartEkonomi – Etapp 5: Push-deduplicering (SE-053) & Partner-inkomst RLS (SE-045)
-- Transaktionell och 2x idempotent migrering.
-- ============================================================================

BEGIN;

-- 1. SE-053: Rensa eventuella befintliga dubbletter på samma (user_id, endpoint), behåll nyaste raden
DELETE FROM public.push_subscriptions ps
USING (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY user_id, (subscription->>'endpoint')
        ORDER BY created_at DESC NULLS LAST, id DESC
      ) AS rn
    FROM public.push_subscriptions
    WHERE (subscription->>'endpoint') IS NOT NULL
  ) ranked
  WHERE ranked.rn > 1
) dup
WHERE ps.id = dup.id;

-- 2. SE-053: Unikt partiellt index för att förhindra dubbletter framöver
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subs_user_endpoint
  ON public.push_subscriptions (user_id, (subscription->>'endpoint'))
  WHERE (subscription->>'endpoint') IS NOT NULL;

-- 3. SE-045: Tillåt hushållsägare att spara/uppdatera inkomster för medlemmar i samma hushåll
-- (t.ex. vid gemensam bankimport), medan vanliga medlemmar enbart kan hantera sina egna inkomster
ALTER TABLE public.user_incomes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can insert incomes" ON public.user_incomes;
DROP POLICY IF EXISTS "Users can update incomes" ON public.user_incomes;
DROP POLICY IF EXISTS "Users can insert own incomes" ON public.user_incomes;
DROP POLICY IF EXISTS "Users can update own incomes" ON public.user_incomes;
DROP POLICY IF EXISTS "user_incomes_insert_self_or_owner" ON public.user_incomes;
DROP POLICY IF EXISTS "user_incomes_update_self_or_owner" ON public.user_incomes;

CREATE POLICY "user_incomes_insert_self_or_owner"
  ON public.user_incomes
  FOR INSERT TO authenticated
  WITH CHECK (
    public.user_incomes.household_id IN (
      SELECT p.household_id FROM public.profiles p WHERE p.id = auth.uid()
    )
    AND (
      public.user_incomes.user_id = auth.uid()
      OR (
        EXISTS (
          SELECT 1 FROM public.profiles caller
          WHERE caller.id = auth.uid()
            AND caller.household_id = public.user_incomes.household_id
            AND caller.role = 'owner'
        )
        AND EXISTS (
          SELECT 1 FROM public.profiles target
          WHERE target.id = public.user_incomes.user_id
            AND target.household_id = public.user_incomes.household_id
        )
      )
    )
  );

CREATE POLICY "user_incomes_update_self_or_owner"
  ON public.user_incomes
  FOR UPDATE TO authenticated
  USING (
    public.user_incomes.household_id IN (
      SELECT p.household_id FROM public.profiles p WHERE p.id = auth.uid()
    )
    AND (
      public.user_incomes.user_id = auth.uid()
      OR EXISTS (
        SELECT 1 FROM public.profiles caller
        WHERE caller.id = auth.uid()
          AND caller.household_id = public.user_incomes.household_id
          AND caller.role = 'owner'
      )
    )
  )
  WITH CHECK (
    public.user_incomes.household_id IN (
      SELECT p.household_id FROM public.profiles p WHERE p.id = auth.uid()
    )
    AND (
      public.user_incomes.user_id = auth.uid()
      OR (
        EXISTS (
          SELECT 1 FROM public.profiles caller
          WHERE caller.id = auth.uid()
            AND caller.household_id = public.user_incomes.household_id
            AND caller.role = 'owner'
        )
        AND EXISTS (
          SELECT 1 FROM public.profiles target
          WHERE target.id = public.user_incomes.user_id
            AND target.household_id = public.user_incomes.household_id
        )
      )
    )
  );

COMMIT;
