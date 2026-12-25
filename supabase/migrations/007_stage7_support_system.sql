-- ============================================================================
-- Migration 007: Etapp 7 – Kundservice, 3-köers prioritetsrouting, atomär
--                unclaim/accept/mejl-hantering, köplats-RPC & Push-RLS
-- Täcker: SE-014, SE-074, SE-075, SE-076, SE-078, SE-081, SE-082, SE-104
-- Egenskaper: Transaktionssäker (BEGIN/COMMIT), 100% idempotent, noll dataförlust.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Säkerställ kolumner & status-stöd utan att påverka befintlig data
-- ----------------------------------------------------------------------------
ALTER TABLE public.chat_sessions
  ADD COLUMN IF NOT EXISTS customer_email TEXT,
  ADD COLUMN IF NOT EXISTS assignment_version BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_push_notified_version BIGINT NOT NULL DEFAULT 0;

-- SE-110: Ta bort föråldrad oautentiserad pg_net push-trigger från live-schemat
DROP TRIGGER IF EXISTS on_ticket_assigned_send_push ON public.chat_sessions;
DROP FUNCTION IF EXISTS public.trigger_push_on_assignment();

-- SE-110: Monoton tilldelningsräknare som enbart ökar vid ny/ändrad tilldelning (aldrig vid on_new_chat_message)
CREATE OR REPLACE FUNCTION public.bump_chat_assignment_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status = 'assigned'
     AND NEW.assigned_to IS NOT NULL
     AND (OLD.status IS DISTINCT FROM 'assigned' OR OLD.assigned_to IS DISTINCT FROM NEW.assigned_to) THEN
    NEW.assignment_version := COALESCE(OLD.assignment_version, 0) + 1;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.bump_chat_assignment_version() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_chat_assignment_version ON public.chat_sessions;
CREATE TRIGGER on_chat_assignment_version
  BEFORE UPDATE ON public.chat_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.bump_chat_assignment_version();

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS first_name TEXT,
  ADD COLUMN IF NOT EXISTS last_name TEXT;

-- Säkerställ att agent_sessions.status tillåter samtliga giltiga agentstatusar
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'agent_sessions'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.agent_sessions DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;

  ALTER TABLE public.agent_sessions
    ADD CONSTRAINT agent_sessions_status_check
    CHECK (status IN ('offline', 'available', 'busy', 'post_work', 'break', 'lunch', 'other_absence', 'cooldown'));
END $$;

-- ----------------------------------------------------------------------------
-- 2. SE-081: admin_push_subscriptions – deduplicering + RLS för både admins & chat_agents
-- ----------------------------------------------------------------------------
DELETE FROM public.admin_push_subscriptions a
USING (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY lower(admin_email), (subscription ->> 'endpoint')
        ORDER BY created_at DESC, id DESC
      ) AS rn
    FROM public.admin_push_subscriptions
    WHERE COALESCE(subscription ->> 'endpoint', '') <> ''
  ) ranked
  WHERE ranked.rn > 1
) dup
WHERE a.id = dup.id;

CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_push_subs_email_endpoint
  ON public.admin_push_subscriptions (lower(admin_email), (subscription ->> 'endpoint'))
  WHERE COALESCE(subscription ->> 'endpoint', '') <> '';

ALTER TABLE public.admin_push_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can manage their push subscriptions" ON public.admin_push_subscriptions;
DROP POLICY IF EXISTS "Admins can manage admin push subscriptions" ON public.admin_push_subscriptions;
DROP POLICY IF EXISTS "admin_push_subs_admin_or_agent_access" ON public.admin_push_subscriptions;
CREATE POLICY "admin_push_subs_admin_or_agent_access"
  ON public.admin_push_subscriptions
  FOR ALL
  TO authenticated
  USING (
    public.is_user_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = auth.uid() AND p.chat_agent = true
      )
      AND lower(admin_email) = lower(COALESCE(auth.jwt() ->> 'email', ''))
    )
  )
  WITH CHECK (
    public.is_user_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = auth.uid() AND p.chat_agent = true
      )
      AND lower(admin_email) = lower(COALESCE(auth.jwt() ->> 'email', ''))
    )
  );

-- ----------------------------------------------------------------------------
-- 3. SE-078: Kanonisk sync_chat_open_from_agents (räknar även 'cooldown' som aktiv)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_chat_open_from_agents()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_active_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_active_count
  FROM public.agent_sessions
  WHERE status IN ('available', 'busy', 'cooldown');

  INSERT INTO public.global_settings (key, value)
  VALUES ('chat_open', CASE WHEN v_active_count > 0 THEN 'true' ELSE 'false' END)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_chat_open_from_agents() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_agent_status_change ON public.agent_sessions;
CREATE TRIGGER on_agent_status_change
  AFTER INSERT OR UPDATE OR DELETE ON public.agent_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_chat_open_from_agents();

-- ----------------------------------------------------------------------------
-- 4. SE-104 & SE-101: 3-köers prioritetsrouting med FOR UPDATE SKIP LOCKED
--    (chat, support-mejl, info-mejl; intern funktion – ej körbar från klient)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.system_auto_assign_ticket(target_agent_id UUID DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_session_id UUID;
  v_ticket_type TEXT;
  v_inbound_addr TEXT;
  v_agent_id UUID;
  v_agent_email TEXT;
  v_handles_chat BOOLEAN;
  v_handles_email BOOLEAN;
  v_handles_info BOOLEAN;
  v_prio_chat INTEGER;
  v_prio_email INTEGER;
  v_prio_info INTEGER;
BEGIN
  IF target_agent_id IS NOT NULL THEN
    -- Lås agentraden så samtidiga tilldelningar aldrig dubbeltilldelar samma agent
    SELECT
      a.agent_id,
      p.email,
      COALESCE(p.handles_chat, true),
      COALESCE(p.handles_email, false),
      COALESCE(p.handles_info, false),
      COALESCE(p.prio_chat, 1),
      COALESCE(p.prio_email, 1),
      COALESCE(p.prio_info, 1)
    INTO
      v_agent_id,
      v_agent_email,
      v_handles_chat,
      v_handles_email,
      v_handles_info,
      v_prio_chat,
      v_prio_email,
      v_prio_info
    FROM public.agent_sessions a
    JOIN public.profiles p ON p.id = a.agent_id
    WHERE a.agent_id = target_agent_id
      AND a.status = 'available'
      AND p.chat_agent = true
    FOR UPDATE OF a SKIP LOCKED;

    IF v_agent_id IS NULL THEN
      RETURN;
    END IF;

    -- Välj högsta prioritet bland tillåtna köer, därefter äldst skapat ärende
    SELECT cs.id INTO v_session_id
    FROM public.chat_sessions cs
    WHERE cs.status = 'waiting'
      AND (
        (v_handles_chat = true AND (cs.ticket_type IS NULL OR cs.ticket_type = 'chat'))
        OR
        (v_handles_info = true AND cs.ticket_type = 'email' AND lower(COALESCE(cs.inbound_address, '')) LIKE '%info@%')
        OR
        (v_handles_email = true AND cs.ticket_type = 'email' AND lower(COALESCE(cs.inbound_address, '')) NOT LIKE '%info@%')
      )
    ORDER BY
      CASE
        WHEN cs.ticket_type IS NULL OR cs.ticket_type = 'chat' THEN v_prio_chat
        WHEN cs.ticket_type = 'email' AND lower(COALESCE(cs.inbound_address, '')) LIKE '%info@%' THEN v_prio_info
        ELSE v_prio_email
      END DESC,
      cs.created_at ASC,
      cs.id ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1;

    IF v_session_id IS NOT NULL THEN
      UPDATE public.chat_sessions
      SET status = 'assigned',
          assigned_to = v_agent_id,
          assigned_name = v_agent_email,
          updated_at = now()
      WHERE id = v_session_id;

      UPDATE public.agent_sessions
      SET status = 'busy',
          cooldown_until = NULL,
          updated_at = now()
      WHERE agent_id = v_agent_id;

      INSERT INTO public.chat_messages (session_id, sender_type, message)
      VALUES (v_session_id, 'system', 'En agent har tagit över ärendet.');
    END IF;
  ELSE
    -- Gå igenom väntande ärenden i strikt FIFO-ordning med radlås
    FOR v_session_id, v_ticket_type, v_inbound_addr IN
      SELECT cs.id, cs.ticket_type, cs.inbound_address
      FROM public.chat_sessions cs
      WHERE cs.status = 'waiting'
      ORDER BY cs.created_at ASC, cs.id ASC
      FOR UPDATE SKIP LOCKED
    LOOP
      v_agent_id := NULL;
      v_agent_email := NULL;

      SELECT a.agent_id, p.email
      INTO v_agent_id, v_agent_email
      FROM public.agent_sessions a
      JOIN public.profiles p ON p.id = a.agent_id
      WHERE a.status = 'available'
        AND p.chat_agent = true
        AND (
          ((v_ticket_type IS NULL OR v_ticket_type = 'chat') AND COALESCE(p.handles_chat, true) = true)
          OR
          (v_ticket_type = 'email' AND lower(COALESCE(v_inbound_addr, '')) LIKE '%info@%' AND COALESCE(p.handles_info, false) = true)
          OR
          (v_ticket_type = 'email' AND lower(COALESCE(v_inbound_addr, '')) NOT LIKE '%info@%' AND COALESCE(p.handles_email, false) = true)
        )
      ORDER BY
        CASE
          WHEN v_ticket_type IS NULL OR v_ticket_type = 'chat' THEN COALESCE(p.prio_chat, 1)
          WHEN v_ticket_type = 'email' AND lower(COALESCE(v_inbound_addr, '')) LIKE '%info@%' THEN COALESCE(p.prio_info, 1)
          ELSE COALESCE(p.prio_email, 1)
        END DESC,
        a.updated_at ASC,
        a.agent_id ASC
      FOR UPDATE OF a SKIP LOCKED
      LIMIT 1;

      IF v_agent_id IS NOT NULL THEN
        UPDATE public.chat_sessions
        SET status = 'assigned',
            assigned_to = v_agent_id,
            assigned_name = v_agent_email,
            updated_at = now()
        WHERE id = v_session_id;

        UPDATE public.agent_sessions
        SET status = 'busy',
            cooldown_until = NULL,
            updated_at = now()
        WHERE agent_id = v_agent_id;

        INSERT INTO public.chat_messages (session_id, sender_type, message)
        VALUES (v_session_id, 'system', 'En agent har tagit över ärendet.');
      END IF;
    END LOOP;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.system_auto_assign_ticket(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trigger_on_new_ticket()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status = 'waiting' THEN
    PERFORM public.system_auto_assign_ticket(NULL);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trigger_on_new_ticket() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_new_ticket_auto_assign ON public.chat_sessions;
CREATE TRIGGER on_new_ticket_auto_assign
  AFTER INSERT ON public.chat_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_on_new_ticket();

CREATE OR REPLACE FUNCTION public.trigger_on_agent_available()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status = 'available' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'available') THEN
    PERFORM public.system_auto_assign_ticket(NEW.agent_id);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trigger_on_agent_available() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_agent_available_auto_assign ON public.agent_sessions;
CREATE TRIGGER on_agent_available_auto_assign
  AFTER INSERT OR UPDATE ON public.agent_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_on_agent_available();

-- ----------------------------------------------------------------------------
-- 5. Agent-livscykel: agent_connect, agent_disconnect, agent_set_status, release_chat_session
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.agent_connect()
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

  IF NOT (
    public.is_user_admin()
    OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND p.chat_agent = true)
  ) THEN
    RAISE EXCEPTION 'Obehörig. Endast kundserviceagenter kan koppla upp.';
  END IF;

  INSERT INTO public.agent_sessions (agent_id, status, cooldown_until, connected_at, updated_at)
  VALUES (v_uid, 'available', NULL, now(), now())
  ON CONFLICT (agent_id) DO UPDATE
    SET status = 'available',
        cooldown_until = NULL,
        updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.agent_connect() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_connect() TO authenticated;

CREATE OR REPLACE FUNCTION public.agent_disconnect()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_released INTEGER;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  -- Sätt agenten offline FÖRST (SE-074) så inget ärende någonsin kan studsa tillbaka
  UPDATE public.agent_sessions
  SET status = 'offline',
      cooldown_until = NULL,
      updated_at = now()
  WHERE agent_id = v_uid;

  -- Släpp eventuella icke-stängda tilldelade/aktiva ärenden tillbaka till kön
  UPDATE public.chat_sessions
  SET assigned_to = NULL,
      assigned_name = NULL,
      status = 'waiting',
      updated_at = now()
  WHERE assigned_to = v_uid
    AND status IN ('assigned', 'active');

  GET DIAGNOSTICS v_released = ROW_COUNT;
  IF v_released > 0 THEN
    PERFORM public.system_auto_assign_ticket(NULL);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.agent_disconnect() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_disconnect() TO authenticated;

CREATE OR REPLACE FUNCTION public.agent_set_status(new_status TEXT)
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

  IF new_status NOT IN ('offline', 'available', 'busy', 'post_work', 'break', 'lunch', 'other_absence', 'cooldown') THEN
    RAISE EXCEPTION 'Ogiltig agentstatus: %', COALESCE(new_status, '<null>');
  END IF;

  IF NOT (
    public.is_user_admin()
    OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND p.chat_agent = true)
  ) THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  INSERT INTO public.agent_sessions (agent_id, status, cooldown_until, connected_at, updated_at)
  VALUES (v_uid, new_status, NULL, now(), now())
  ON CONFLICT (agent_id) DO UPDATE
    SET status = EXCLUDED.status,
        cooldown_until = CASE WHEN EXCLUDED.status = 'cooldown' THEN now() + interval '20 seconds' ELSE NULL END,
        updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.agent_set_status(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_set_status(TEXT) TO authenticated;

DROP FUNCTION IF EXISTS public.release_chat_session(UUID);
DROP FUNCTION IF EXISTS public.release_chat_session(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.release_chat_session(
  target_session_id UUID,
  next_status TEXT DEFAULT 'available'
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_status TEXT;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  v_status := COALESCE(next_status, 'available');
  IF v_status NOT IN ('available', 'post_work', 'break', 'lunch', 'other_absence', 'cooldown', 'offline') THEN
    v_status := 'available';
  END IF;

  UPDATE public.chat_sessions
  SET status = 'closed',
      updated_at = now()
  WHERE id = target_session_id
    AND assigned_to = v_uid;

  UPDATE public.agent_sessions
  SET status = v_status,
      cooldown_until = CASE WHEN v_status = 'cooldown' THEN now() + interval '20 seconds' ELSE NULL END,
      updated_at = now()
  WHERE agent_id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.release_chat_session(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_chat_session(UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. SE-074: Atomär unclaim_chat_session(target_session_id, next_agent_status)
--    Sätter agentens slutstatus INNAN ärendet läggs tillbaka i kön!
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.unclaim_chat_session(UUID);
DROP FUNCTION IF EXISTS public.unclaim_chat_session(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.unclaim_chat_session(
  target_session_id UUID,
  next_agent_status TEXT DEFAULT 'available'
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_next TEXT;
  v_updated INTEGER;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  v_next := COALESCE(NULLIF(btrim(next_agent_status), ''), 'available');
  IF v_next NOT IN ('offline', 'available', 'post_work', 'break', 'lunch', 'other_absence', 'cooldown') THEN
    RAISE EXCEPTION 'Ogiltig målstatus för agent: %', v_next;
  END IF;

  -- STEG 1 (SE-074): Sätt agentens slutstatus FÖRST så triggern aldrig kan studsa ärendet tillbaka
  UPDATE public.agent_sessions
  SET status = v_next,
      cooldown_until = NULL,
      updated_at = now()
  WHERE agent_id = v_uid;

  -- STEG 2: Släpp ärendet tillbaka till kön
  UPDATE public.chat_sessions
  SET assigned_to = NULL,
      assigned_name = NULL,
      status = 'waiting',
      updated_at = now()
  WHERE id = target_session_id
    AND assigned_to = v_uid
    AND status IN ('assigned', 'active');

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  -- STEG 3: Om annan ledig behörig agent väntar, tilldela direkt (aldrig tillbaka till frånvarande agent)
  IF v_updated > 0 AND v_next <> 'available' THEN
    PERFORM public.system_auto_assign_ticket(NULL);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.unclaim_chat_session(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unclaim_chat_session(UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. SE-075: Null-säker accept_assigned_chat_session som returnerar JSONB (NULL vid 0 rader)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.accept_assigned_chat_session(UUID);
DROP FUNCTION IF EXISTS public.accept_assigned_chat_session(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.accept_assigned_chat_session(
  target_session_id UUID,
  p_first_name TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_session public.chat_sessions%ROWTYPE;
  v_customer_email TEXT;
  v_clean_name TEXT;
  v_welcome TEXT;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  UPDATE public.chat_sessions
  SET status = 'active',
      updated_at = now()
  WHERE id = target_session_id
    AND status = 'assigned'
    AND assigned_to = v_uid
  RETURNING * INTO v_session;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_session.ticket_type IS NULL OR v_session.ticket_type = 'chat' THEN
    v_clean_name := NULLIF(btrim(COALESCE(p_first_name, '')), '');
    IF v_clean_name IS NOT NULL THEN
      v_welcome := format('Hej! Mitt namn är %s, vad kan jag hjälpa dig med?', v_clean_name);
    ELSE
      v_welcome := 'Agenten är här, vad kan jag hjälpa dig med?';
    END IF;

    INSERT INTO public.chat_messages (session_id, sender_type, message)
    VALUES (v_session.id, 'admin', v_welcome);
  END IF;

  IF v_session.user_id IS NOT NULL THEN
    SELECT p.email INTO v_customer_email
    FROM public.profiles p
    WHERE p.id = v_session.user_id;
  END IF;

  RETURN jsonb_build_object(
    'id', v_session.id,
    'user_id', v_session.user_id,
    'visitor_id', v_session.visitor_id,
    'status', v_session.status,
    'assigned_to', v_session.assigned_to,
    'assigned_name', v_session.assigned_name,
    'created_at', v_session.created_at,
    'updated_at', v_session.updated_at,
    'ticket_type', v_session.ticket_type,
    'inbound_address', v_session.inbound_address,
    'customer_email', v_session.customer_email,
    'email_subject', v_session.email_subject,
    'profiles', CASE WHEN v_customer_email IS NOT NULL THEN jsonb_build_object('email', v_customer_email) ELSE NULL END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.accept_assigned_chat_session(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_assigned_chat_session(UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. SE-076: Atomär create_outbound_email_ticket (draft -> message -> queued)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.create_outbound_email_ticket(TEXT, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.create_outbound_email_ticket(
  p_from_address TEXT,
  p_to_email TEXT,
  p_subject TEXT,
  p_message TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_agent_email TEXT;
  v_from TEXT;
  v_to TEXT;
  v_subject TEXT;
  v_body TEXT;
  v_session_id UUID;
  v_msg_id UUID;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Obehörig.';
  END IF;

  IF NOT (
    public.is_user_admin()
    OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND p.chat_agent = true)
  ) THEN
    RAISE EXCEPTION 'Obehörig. Endast kundserviceagenter kan skicka utgående mejl.';
  END IF;

  v_from := NULLIF(btrim(COALESCE(p_from_address, '')), '');
  v_to := NULLIF(btrim(COALESCE(p_to_email, '')), '');
  v_subject := NULLIF(btrim(COALESCE(p_subject, '')), '');
  v_body := NULLIF(btrim(COALESCE(p_message, '')), '');

  IF v_to IS NULL OR v_subject IS NULL OR v_body IS NULL THEN
    RAISE EXCEPTION 'Mottagare, ämne och meddelande krävs.';
  END IF;

  SELECT p.email INTO v_agent_email FROM public.profiles p WHERE p.id = v_uid;

  -- Skriv som 'draft' först, lägg in meddelandet, och sätt sedan 'queued' i samma atomära transaktion
  INSERT INTO public.chat_sessions (
    user_id, status, assigned_to, assigned_name, ticket_type,
    inbound_address, customer_email, email_subject
  )
  VALUES (
    v_uid, 'draft', v_uid, COALESCE(v_agent_email, auth.jwt() ->> 'email'),
    'email', COALESCE(v_from, 'support@smartekonomi.nu'), v_to, v_subject
  )
  RETURNING id INTO v_session_id;

  INSERT INTO public.chat_messages (session_id, sender_type, message)
  VALUES (v_session_id, 'admin', v_body)
  RETURNING id INTO v_msg_id;

  UPDATE public.chat_sessions
  SET status = 'queued', updated_at = now()
  WHERE id = v_session_id;

  RETURN jsonb_build_object('session_id', v_session_id, 'message_id', v_msg_id);
END;
$$;

REVOKE ALL ON FUNCTION public.create_outbound_email_ticket(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_outbound_email_ticket(TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 9. SE-014: Atomär ingest_incoming_email_ticket (service_role only)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.ingest_incoming_email_ticket(TEXT, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.ingest_incoming_email_ticket(
  p_from_email TEXT,
  p_to_email TEXT,
  p_subject TEXT,
  p_body TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_session_id UUID;
  v_msg_id UUID;
  v_final_status TEXT;
  v_assigned_to UUID;
  v_assigned_name TEXT;
BEGIN
  IF NULLIF(btrim(COALESCE(p_from_email, '')), '') IS NULL
     OR NULLIF(btrim(COALESCE(p_body, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Avsändare och meddelande krävs.';
  END IF;

  -- Skapa som 'draft' -> infoga mejltext -> sätt 'waiting' -> kör auto-assign atomärt
  INSERT INTO public.chat_sessions (
    ticket_type, customer_email, inbound_address, email_subject, status
  )
  VALUES (
    'email',
    btrim(p_from_email),
    COALESCE(NULLIF(btrim(COALESCE(p_to_email, '')), ''), 'support@smartekonomi.nu'),
    COALESCE(NULLIF(btrim(COALESCE(p_subject, '')), ''), '(Inget ämne)'),
    'draft'
  )
  RETURNING id INTO v_session_id;

  INSERT INTO public.chat_messages (session_id, sender_type, message)
  VALUES (v_session_id, 'visitor', p_body)
  RETURNING id INTO v_msg_id;

  UPDATE public.chat_sessions
  SET status = 'waiting', updated_at = now()
  WHERE id = v_session_id;

  PERFORM public.system_auto_assign_ticket(NULL);

  SELECT cs.status, cs.assigned_to, cs.assigned_name
  INTO v_final_status, v_assigned_to, v_assigned_name
  FROM public.chat_sessions cs
  WHERE cs.id = v_session_id;

  RETURN jsonb_build_object(
    'session_id', v_session_id,
    'message_id', v_msg_id,
    'status', v_final_status,
    'assigned_to', v_assigned_to,
    'assigned_name', v_assigned_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_incoming_email_ticket(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_incoming_email_ticket(TEXT, TEXT, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 9b. SE-110: Atomär push-deduplicering per tilldelning (0 dubbla & 0 missade pushnotiser)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.claim_assignment_push(UUID);
CREATE OR REPLACE FUNCTION public.claim_assignment_push(p_session_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_session public.chat_sessions%ROWTYPE;
BEGIN
  IF p_session_id IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT *
  INTO v_session
  FROM public.chat_sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  IF v_session.status <> 'assigned' OR v_session.assigned_to IS NULL THEN
    RETURN FALSE;
  END IF;

  IF COALESCE(v_session.assignment_version, 0) <= 0
     OR COALESCE(v_session.last_push_notified_version, 0) >= v_session.assignment_version THEN
    RETURN FALSE;
  END IF;

  UPDATE public.chat_sessions
  SET last_push_notified_version = v_session.assignment_version
  WHERE id = p_session_id;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_assignment_push(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_assignment_push(UUID) TO service_role;

-- ----------------------------------------------------------------------------
-- 10. SE-082: Exakt chatt-köplats + säker kundstängning av väntande/tilldelad chatt
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_chat_queue_position(UUID);
CREATE OR REPLACE FUNCTION public.get_chat_queue_position(p_session_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_created_at TIMESTAMPTZ;
  v_ahead INTEGER;
BEGIN
  IF p_session_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT cs.created_at INTO v_created_at
  FROM public.chat_sessions cs
  WHERE cs.id = p_session_id
    AND cs.status = 'waiting'
    AND (cs.ticket_type IS NULL OR cs.ticket_type = 'chat');

  IF v_created_at IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(*) INTO v_ahead
  FROM public.chat_sessions cs
  WHERE cs.status = 'waiting'
    AND (cs.ticket_type IS NULL OR cs.ticket_type = 'chat')
    AND (
      cs.created_at < v_created_at
      OR (cs.created_at = v_created_at AND cs.id < p_session_id)
    );

  RETURN v_ahead + 1;
END;
$$;

REVOKE ALL ON FUNCTION public.get_chat_queue_position(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_chat_queue_position(UUID) TO anon, authenticated;

DROP FUNCTION IF EXISTS public.close_customer_chat_session(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.close_customer_chat_session(
  p_session_id UUID,
  p_visitor_id TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid UUID;
  v_session public.chat_sessions%ROWTYPE;
BEGIN
  IF p_session_id IS NULL THEN
    RETURN FALSE;
  END IF;

  v_uid := auth.uid();

  SELECT * INTO v_session
  FROM public.chat_sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- Strikt ägarverifiering (SE-073 / SE-082)
  IF v_session.user_id IS NOT NULL THEN
    IF v_uid IS NULL OR v_session.user_id <> v_uid THEN
      RAISE EXCEPTION 'Obehörig.';
    END IF;
  ELSE
    IF p_visitor_id IS NULL OR v_session.visitor_id IS DISTINCT FROM p_visitor_id THEN
      RAISE EXCEPTION 'Obehörig.';
    END IF;
  END IF;

  IF v_session.status IN ('waiting', 'assigned') THEN
    UPDATE public.chat_sessions
    SET status = 'closed',
        updated_at = now()
    WHERE id = p_session_id;

    -- Om sessionen redan var tilldelad men ej accepterad: frigör agenten till ledig igen
    IF v_session.status = 'assigned' AND v_session.assigned_to IS NOT NULL THEN
      UPDATE public.agent_sessions
      SET status = 'available',
          updated_at = now()
      WHERE agent_id = v_session.assigned_to
        AND status = 'busy';
    END IF;
    RETURN TRUE;
  ELSIF v_session.status = 'active' THEN
    INSERT INTO public.chat_messages (session_id, sender_type, message)
    VALUES (p_session_id, 'user', '👋 *Kunden har stängt chatten*');
    RETURN TRUE;
  END IF;

  RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.close_customer_chat_session(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.close_customer_chat_session(UUID, TEXT) TO anon, authenticated;

COMMIT;
