-- ============================================================================
-- SMARTEKONOMI – SKRIVSKYDDAD PRODUKTIONSDIAGNOSTIK (ETAPP 0)
-- ============================================================================
-- SYFTE:
--   100% SKRIVSKYDDAD (ENDAST SELECT). Ändrar INGA tabeller, funktioner,
--   policies eller användardata.
--   Körs i Supabase SQL Editor för att verifiera nuvarande produktionstillstånd
--   inför Etapp 1–6 (system_admins, SECURITY DEFINER, vyer, triggers och ev.
--   historiska dataanomalier utan att fabricera eller ändra något).
-- ============================================================================

-- 1. Kontrollera kolumner i public.system_admins (SE-096)
SELECT '1_system_admins_columns' AS check_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'system_admins'
ORDER BY ordinal_position;

-- 2. Inventera samtliga SECURITY DEFINER-funktioner i public (SE-101, SE-106)
SELECT
  '2_security_definer_functions' AS check_name,
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS args,
  p.proconfig AS config_settings,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_can_exec,
  has_function_privilege('public', p.oid, 'EXECUTE') AS public_can_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prosecdef = true
ORDER BY p.proname;

-- 3. Kontrollera vyer i public (särskilt funnel_summary & security_invoker – SE-100)
SELECT
  '3_public_views' AS check_name,
  c.relname AS view_name,
  c.reloptions AS view_options,
  has_table_privilege('anon', c.oid, 'SELECT') AS anon_can_select,
  has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_can_select
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'v'
ORDER BY c.relname;

-- 4. Kontrollera triggers på auth.users (handle_new_user – SE-058) och chat_sessions/agent_sessions
SELECT
  '4_triggers' AS check_name,
  event_object_schema,
  event_object_table,
  trigger_name,
  event_manipulation,
  action_timing
FROM information_schema.triggers
WHERE event_object_schema IN ('public', 'auth')
  AND event_object_table IN ('users', 'chat_sessions', 'agent_sessions', 'profiles')
ORDER BY event_object_schema, event_object_table, trigger_name;

-- 5. Kontrollera om pg_cron-jobb finns schemalagda i Supabase (SE-005 påminnelsetjänst)
SELECT
  '5_pg_cron_check' AS check_name,
  EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') AS pg_cron_installed;

-- 6. Inventera ev. historiska dataanomalier (ENDAST ANTAL – inga PII/e-postadresser!)
SELECT '6a_bills_invalid_split_type' AS check_name, COUNT(*) AS row_count
FROM public.bills
WHERE split_type = 'split';

SELECT '6b_bills_custom_split_empty' AS check_name, COUNT(*) AS row_count
FROM public.bills
WHERE split_type = 'custom' AND (custom_split IS NULL OR custom_split = '{}'::jsonb);

SELECT '6c_archived_bills_with_default_amount' AS check_name, COUNT(*) AS row_count
FROM public.bills
WHERE is_archived = true AND COALESCE(default_amount, 0) > 0;

SELECT '6d_bills_proportional_count' AS check_name, COUNT(*) AS row_count
FROM public.bills
WHERE split_type = 'proportional';

SELECT '6e_bills_single_person_auto_transfer' AS check_name, COUNT(*) AS row_count
FROM public.bills
WHERE is_auto_transfer IS NOT NULL AND is_auto_transfer NOT IN ('', 'all');

SELECT '6f_orphaned_empty_households' AS check_name, COUNT(*) AS row_count
FROM public.households h
WHERE NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.household_id = h.id);

SELECT '6g_duplicate_push_subscriptions' AS check_name, COUNT(*) AS duplicate_groups
FROM (
  SELECT user_id, subscription->>'endpoint' AS ep
  FROM public.push_subscriptions
  GROUP BY user_id, subscription->>'endpoint'
  HAVING COUNT(*) > 1
) t;

SELECT '6h_duplicate_import_rules' AS check_name, COUNT(*) AS duplicate_groups
FROM (
  SELECT household_id, search_string, rule_target_type
  FROM public.household_import_rules
  WHERE household_id IS NOT NULL
  GROUP BY household_id, search_string, rule_target_type
  HAVING COUNT(*) > 1
) t;

SELECT '6i_locked_months_with_proportional_or_autotransfer' AS check_name, COUNT(DISTINCT (mhp.household_id, mhp.month_id)) AS locked_month_count
FROM public.month_handled_payments mhp
JOIN public.bills b ON b.household_id = mhp.household_id
WHERE mhp.is_handled = true
  AND (b.split_type = 'proportional' OR (b.is_auto_transfer IS NOT NULL AND b.is_auto_transfer NOT IN ('', 'all')));

SELECT '6j_admin_secrets_key_names_only' AS check_name, key
FROM public.admin_secrets
ORDER BY key;
