-- ============================================================================
-- Migration 002: Etapp 1 – Säkerhet, RLS, Individuell SECURITY DEFINER-härdning
-- Täcker: SE-037, SE-051, SE-054, SE-058, SE-092 (search_path), SE-096,
--         SE-100, SE-101, SE-106
-- Egenskaper: Transaktionssäker (BEGIN/COMMIT), 100% idempotent, noll dataförlust.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. SE-096: Harmonisera public.system_admins utan dataförlust + säker RLS
-- ----------------------------------------------------------------------------
ALTER TABLE public.system_admins
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE public.system_admins
  ADD COLUMN IF NOT EXISTS email VARCHAR(255);

-- Backfilla saknad user_id från auth.users där email finns
UPDATE public.system_admins sa
SET user_id = u.id
FROM auth.users u
WHERE sa.user_id IS NULL
  AND sa.email IS NOT NULL
  AND lower(sa.email) = lower(u.email);

-- Backfilla saknad email från auth.users där user_id finns
UPDATE public.system_admins sa
SET email = u.email
FROM auth.users u
WHERE sa.email IS NULL
  AND sa.user_id IS NOT NULL
  AND sa.user_id = u.id;

DROP INDEX IF EXISTS public.idx_system_admins_user_id_unique;
CREATE UNIQUE INDEX IF NOT EXISTS idx_system_admins_user_id_unique
  ON public.system_admins (user_id);

-- Skärp RLS på system_admins (ingen publik/anon-läsning av hela adminlistan)
ALTER TABLE public.system_admins ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public kan läsa system_admins" ON public.system_admins;
DROP POLICY IF EXISTS "system_admins_select_self_or_admin" ON public.system_admins;
CREATE POLICY "system_admins_select_self_or_admin"
  ON public.system_admins
  FOR SELECT
  TO authenticated
  USING (
    user_id = auth.uid()
    OR lower(COALESCE(email, '')) = lower(COALESCE(auth.jwt() ->> 'email', ''))
  );

-- Kanonisk, fail-closed is_user_admin() (SE-096 & SE-106)
CREATE OR REPLACE FUNCTION public.is_user_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_email TEXT;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN FALSE;
  END IF;

  v_email := lower(COALESCE(auth.jwt() ->> 'email', ''));
  IF v_email = 'apersson508@gmail.com' THEN
    RETURN TRUE;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.system_admins sa
    WHERE sa.user_id = v_uid
       OR (v_email <> '' AND lower(COALESCE(sa.email, '')) = v_email)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.is_user_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_user_admin() TO authenticated;

-- Harmoniserade admin-hanteringsfunktioner (SE-096)
DROP FUNCTION IF EXISTS public.add_system_admin(VARCHAR);
DROP FUNCTION IF EXISTS public.add_system_admin(TEXT);
CREATE OR REPLACE FUNCTION public.add_system_admin(target_email TEXT)
RETURNS VARCHAR
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_clean_email TEXT;
  v_target_uid UUID;
BEGIN
  IF NOT public.is_user_admin() THEN
    RAISE EXCEPTION 'Obehörig. Endast administratörer kan lägga till administratörer.';
  END IF;

  v_clean_email := lower(trim(COALESCE(target_email, '')));
  IF v_clean_email = '' THEN
    RAISE EXCEPTION 'Ogiltig e-postadress.';
  END IF;

  IF v_clean_email = 'apersson508@gmail.com' THEN
    RETURN 'Denna person är redan superadmin.';
  END IF;

  SELECT id INTO v_target_uid
  FROM auth.users
  WHERE lower(email) = v_clean_email
  LIMIT 1;

  IF v_target_uid IS NULL THEN
    RAISE EXCEPTION 'Hittade inget användarkonto med den e-postadressen.';
  END IF;

  -- Hantera säkert både legacy email-PK och kanonisk user_id-PK utan konflikt (SE-096)
  UPDATE public.system_admins
  SET user_id = v_target_uid,
      email = v_clean_email
  WHERE user_id = v_target_uid
     OR lower(COALESCE(email, '')) = v_clean_email;

  IF NOT FOUND THEN
    INSERT INTO public.system_admins (user_id, email)
    VALUES (v_target_uid, v_clean_email)
    ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email;
  END IF;

  RETURN 'Success';
END;
$$;

REVOKE ALL ON FUNCTION public.add_system_admin(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_system_admin(TEXT) TO authenticated;

DROP FUNCTION IF EXISTS public.remove_system_admin(VARCHAR);
DROP FUNCTION IF EXISTS public.remove_system_admin(TEXT);
CREATE OR REPLACE FUNCTION public.remove_system_admin(target_email TEXT)
RETURNS VARCHAR
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_clean_email TEXT;
  v_target_uid UUID;
BEGIN
  IF NOT public.is_user_admin() THEN
    RAISE EXCEPTION 'Obehörig. Endast administratörer kan ta bort administratörer.';
  END IF;

  v_clean_email := lower(trim(COALESCE(target_email, '')));
  IF v_clean_email = 'apersson508@gmail.com' THEN
    RAISE EXCEPTION 'Du kan inte ta bort superadmin!';
  END IF;

  SELECT id INTO v_target_uid
  FROM auth.users
  WHERE lower(email) = v_clean_email
  LIMIT 1;

  DELETE FROM public.system_admins
  WHERE (v_target_uid IS NOT NULL AND user_id = v_target_uid)
     OR lower(COALESCE(email, '')) = v_clean_email;

  RETURN 'Success';
END;
$$;

REVOKE ALL ON FUNCTION public.remove_system_admin(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_system_admin(TEXT) TO authenticated;

DROP FUNCTION IF EXISTS public.get_system_admins();
CREATE OR REPLACE FUNCTION public.get_system_admins()
RETURNS TABLE(user_id UUID, email VARCHAR)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.is_user_admin() THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  RETURN QUERY
  SELECT sa.user_id, COALESCE(sa.email, u.email)::VARCHAR AS email
  FROM public.system_admins sa
  LEFT JOIN auth.users u ON u.id = sa.user_id
  ORDER BY sa.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_system_admins() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_system_admins() TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. SE-054: Explicit hushållsgrundare (households.created_by) + säker set_user_role
-- ----------------------------------------------------------------------------
ALTER TABLE public.households
  ADD COLUMN IF NOT EXISTS created_by UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE public.households
  ALTER COLUMN created_by SET DEFAULT auth.uid();

-- Säker backfill för befintliga hushåll: välj äldsta 'owner' (fallback äldsta medlem)
UPDATE public.households h
SET created_by = sub.founder_id
FROM (
  SELECT DISTINCT ON (p.household_id)
    p.household_id,
    p.id AS founder_id
  FROM public.profiles p
  WHERE p.household_id IS NOT NULL
  ORDER BY
    p.household_id,
    CASE WHEN p.role = 'owner' THEN 0 ELSE 1 END ASC,
    p.created_at ASC,
    p.id ASC
) sub
WHERE h.id = sub.household_id
  AND h.created_by IS NULL;

CREATE OR REPLACE FUNCTION public.set_user_role(target_user_id UUID, new_role TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller_id UUID;
  v_caller_hh UUID;
  v_caller_role TEXT;
  v_target_hh UUID;
  v_founder_id UUID;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  IF new_role NOT IN ('owner', 'member') THEN
    RAISE EXCEPTION 'Ogiltig roll. Tillåtna roller är owner och member.';
  END IF;

  IF target_user_id = v_caller_id THEN
    RAISE EXCEPTION 'Du kan inte ändra din egen roll.';
  END IF;

  SELECT household_id, role INTO v_caller_hh, v_caller_role
  FROM public.profiles
  WHERE id = v_caller_id;

  IF v_caller_hh IS NULL OR v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'Obehörig. Endast hushållsägare kan ändra roller.';
  END IF;

  SELECT household_id INTO v_target_hh
  FROM public.profiles
  WHERE id = target_user_id;

  IF v_target_hh IS NULL OR v_target_hh <> v_caller_hh THEN
    RAISE EXCEPTION 'Användaren tillhör inte samma hushåll.';
  END IF;

  SELECT created_by INTO v_founder_id
  FROM public.households
  WHERE id = v_caller_hh;

  IF v_founder_id IS NOT NULL AND target_user_id = v_founder_id THEN
    RAISE EXCEPTION 'Hushållets grundare kan inte ändras eller degraderas.';
  END IF;

  UPDATE public.profiles
  SET role = new_role
  WHERE id = target_user_id AND household_id = v_caller_hh;
END;
$$;

REVOKE ALL ON FUNCTION public.set_user_role(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_user_role(UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. SE-037: Atomär och RLS-säker kick_household_member(target_user_id UUID)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kick_household_member(target_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller_id UUID;
  v_caller_hh UUID;
  v_caller_role TEXT;
  v_target_hh UUID;
  v_target_email TEXT;
  v_founder_id UUID;
  v_new_hh_id UUID;
  v_shared_acc_id UUID;
  v_person_acc_id UUID;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  IF target_user_id IS NULL OR target_user_id = v_caller_id THEN
    RAISE EXCEPTION 'Du kan inte ta bort dig själv från hushållet.';
  END IF;

  SELECT household_id, role INTO v_caller_hh, v_caller_role
  FROM public.profiles
  WHERE id = v_caller_id;

  IF v_caller_hh IS NULL OR v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'Obehörig. Endast hushållsägare kan ta bort medlemmar.';
  END IF;

  SELECT household_id, email INTO v_target_hh, v_target_email
  FROM public.profiles
  WHERE id = target_user_id;

  IF v_target_hh IS NULL OR v_target_hh <> v_caller_hh THEN
    RAISE EXCEPTION 'Användaren tillhör inte samma hushåll.';
  END IF;

  SELECT created_by INTO v_founder_id
  FROM public.households
  WHERE id = v_caller_hh;

  IF v_founder_id IS NOT NULL AND target_user_id = v_founder_id THEN
    RAISE EXCEPTION 'Hushållets grundare kan inte tas bort.';
  END IF;

  -- Skapa nytt isolerat hushåll med standardkonton åt den borttagna medlemmen
  INSERT INTO public.households (stripe_status, created_by)
  VALUES ('free', target_user_id)
  RETURNING id INTO v_new_hh_id;

  v_shared_acc_id := gen_random_uuid();
  v_person_acc_id := gen_random_uuid();

  INSERT INTO public.accounts (id, household_id, name, type)
  VALUES
    (v_shared_acc_id, v_new_hh_id, 'Gemensamt konto', 'shared'),
    (v_person_acc_id, v_new_hh_id, COALESCE(NULLIF(split_part(COALESCE(v_target_email, ''), '@', 1), ''), 'Mitt konto'), 'person');

  UPDATE public.profiles
  SET household_id = v_new_hh_id,
      role = 'owner',
      person_account_id = v_person_acc_id
  WHERE id = target_user_id;

  RETURN jsonb_build_object(
    'success', true,
    'new_household_id', v_new_hh_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.kick_household_member(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kick_household_member(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. SE-051: Atomär och RLS-säker join_household_by_code(p_invite_code UUID)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.join_household_by_code(p_invite_code UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller_id UUID;
  v_caller_email TEXT;
  v_current_hh UUID;
  v_exists BOOLEAN;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  IF p_invite_code IS NULL THEN
    RAISE EXCEPTION 'Ogiltig inbjudningskod.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.households h WHERE h.id = p_invite_code
  ) INTO v_exists;

  IF NOT v_exists THEN
    RAISE EXCEPTION 'Kunde inte hitta hushållet. Ogiltig inbjudningskod.';
  END IF;

  SELECT household_id INTO v_current_hh
  FROM public.profiles
  WHERE id = v_caller_id;

  IF v_current_hh = p_invite_code THEN
    RETURN jsonb_build_object('success', true, 'household_id', p_invite_code);
  END IF;

  v_caller_email := COALESCE(
    NULLIF(btrim(COALESCE(auth.jwt() ->> 'email', '')), ''),
    (SELECT u.email FROM auth.users u WHERE u.id = v_caller_id),
    ''
  );

  INSERT INTO public.profiles (id, email, household_id, role, person_account_id)
  VALUES (v_caller_id, v_caller_email, p_invite_code, 'member', NULL)
  ON CONFLICT (id) DO UPDATE
  SET household_id = EXCLUDED.household_id,
      role = 'member',
      person_account_id = NULL;

  RETURN jsonb_build_object('success', true, 'household_id', p_invite_code);
END;
$$;

REVOKE ALL ON FUNCTION public.join_household_by_code(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_household_by_code(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. SE-058: Idempotent handle_new_user()-trigger på auth.users
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO public.profiles (id, email)
  VALUES (NEW.id, NEW.email)
  ON CONFLICT (id) DO UPDATE
  SET email = COALESCE(public.profiles.email, EXCLUDED.email);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 6. SE-100: Säkra public.funnel_summary (security_invoker + REVOKE)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'funnel_summary' AND c.relkind = 'v'
  ) THEN
    EXECUTE 'ALTER VIEW public.funnel_summary SET (security_invoker = true)';
    EXECUTE 'REVOKE ALL ON public.funnel_summary FROM PUBLIC, anon, authenticated';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 7. SE-101, SE-092 & SE-106: Individuell granskning & härdning per
--    SECURITY DEFINER-funktion (ingen blind massändring)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  -- Interna trigger-/systemfunktioner: aldrig direkt körbara från klient
  v_internal_sigs TEXT[] := ARRAY[
    'public.system_auto_assign_ticket(uuid)',
    'public.trigger_on_new_ticket()',
    'public.trigger_on_agent_available()',
    'public.sync_chat_open_from_agents()',
    'public.update_chat_session_timestamp()',
    'public.handle_new_user()',
    'public.check_gdpr_cascades()',
    'public.check_email_confirmed(text)'
  ];
  -- Admin-funktioner (alla med intern is_user_admin()-kontroll): endast authenticated
  v_admin_sigs TEXT[] := ARRAY[
    'public.admin_get_all_users()',
    'public.get_admin_stats()',
    'public.get_admin_funnel_stats(integer)',
    'public.admin_ban_user(uuid, boolean)',
    'public.admin_delete_user(uuid)',
    'public.add_system_admin(text)',
    'public.remove_system_admin(text)',
    'public.get_system_admins()',
    'public.set_household_vip_by_email(text)',
    'public.set_household_vip_by_email(character varying)',
    'public.revoke_household_vip_by_email(text)',
    'public.revoke_household_vip_by_email(character varying)',
    'public.get_vip_emails()',
    'public.toggle_paywall(boolean)',
    'public.set_global_setting(character varying, character varying)',
    'public.set_admin_secret(character varying, character varying)',
    'public.delete_admin_secret(character varying)',
    'public.toggle_chat_agent(text, boolean)',
    'public.toggle_chat_agent(text, boolean, boolean, boolean)',
    'public.toggle_chat_agent(text, boolean, boolean, boolean, boolean, integer, integer, integer)',
    'public.admin_approve_system_rule(text, text, text, integer)',
    'public.admin_approve_system_rule(text, text, text, text, integer)',
    'public.admin_reject_system_rule(text, text, text)'
  ];
  -- Agent- & slutanvändarfunktioner (med intern auth.uid()/rollkontroll): endast authenticated
  v_user_sigs TEXT[] := ARRAY[
    'public.is_user_admin()',
    'public.user_in_household(uuid)',
    'public.set_user_role(uuid, text)',
    'public.kick_household_member(uuid)',
    'public.join_household_by_code(uuid)',
    'public.toggle_share_private_economy(boolean)',
    'public.delete_user()',
    'public.create_initial_household_setup(text, jsonb, jsonb, jsonb)',
    'public.agent_connect()',
    'public.agent_disconnect()',
    'public.agent_set_status(text)',
    'public.auto_assign_oldest_chat()',
    'public.manual_assign_oldest_chat()',
    'public.claim_chat_session(uuid)',
    'public.accept_assigned_chat_session(uuid)',
    'public.accept_assigned_chat_session(uuid, text)',
    'public.release_chat_session(uuid)',
    'public.release_chat_session(uuid, text)',
    'public.unclaim_chat_session(uuid)'
  ];
  v_sig TEXT;
BEGIN
  FOREACH v_sig IN ARRAY v_internal_sigs LOOP
    IF to_regprocedure(v_sig) IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public', v_sig);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_sig);
    END IF;
  END LOOP;

  FOREACH v_sig IN ARRAY v_admin_sigs LOOP
    IF to_regprocedure(v_sig) IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public', v_sig);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', v_sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_sig);
    END IF;
  END LOOP;

  FOREACH v_sig IN ARRAY v_user_sigs LOOP
    IF to_regprocedure(v_sig) IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public', v_sig);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', v_sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_sig);
    END IF;
  END LOOP;
END $$;

COMMIT;
