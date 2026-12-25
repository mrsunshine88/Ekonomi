-- ============================================================================
-- SmartEkonomi – Etapp 5: Push-prenumerationsdeduplicering (SE-053)
-- Transaktionell och 2x idempotent migrering.
-- Tar säkert bort dubbletter per (user_id, endpoint) med nyaste raden bevarad
-- och förhindrar framtida dubblettnotiser via unikt partiellt index.
-- ============================================================================

BEGIN;

-- 1. Rensa eventuella befintliga dubbletter på samma (user_id, endpoint), behåll nyaste raden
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

-- 2. Unikt partiellt index för att förhindra dubbletter framöver
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subs_user_endpoint
  ON public.push_subscriptions (user_id, (subscription->>'endpoint'))
  WHERE (subscription->>'endpoint') IS NOT NULL;

COMMIT;
