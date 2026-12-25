import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { supabase } from './supabase';
import type { User, Session } from '@supabase/supabase-js';
import {
  AuthAbortedError,
  abortableDelay,
  createAuthGuardState,
  isAuthReadyEvent,
  withTimeout,
} from './authHelpers';
import type { AuthStatus } from './authHelpers';
import { LAST_SEEN_PING_INTERVAL_MS, shouldPingLastSeen } from './adminHelpers';

export type { AuthStatus };

interface AuthState {
  user: User | null;
  session: Session | null;
  householdId: string | null;
  role: 'owner' | 'member' | null;
  tosAccepted: boolean;
  setupStatus: 'new_user' | 'setup_started' | 'readonly_user' | 'subscriber';
  loading: boolean;
  authStatus: AuthStatus;
  profileError: string | null;
  isRetryingProfile: boolean;
  bootstrapDegraded: boolean;
  refreshHousehold: () => Promise<void>;
  retryAuthBootstrap: () => void;
  acceptTos: () => Promise<{ ok: boolean; error?: string }>;
  isRecoveringPassword: boolean;
  setIsRecoveringPassword: (val: boolean) => void;
  isAdmin: boolean;
  isChatAgent: boolean;
  isNewlyConfirmed: boolean;
  setIsNewlyConfirmed: (val: boolean) => void;
  profileLoaded: boolean;
}

const AUTH_INIT_TIMEOUT_MS = 10_000;
const PROFILE_FETCH_TIMEOUT_MS = 8_000;
const ADMIN_CHECK_TIMEOUT_MS = 6_000;
const PROFILE_RETRY_DELAY_MS = 800;
const DEGRADED_RECOVERY_DELAY_MS = 5_000;
const OWNER_UI_EMAIL = 'apersson508@gmail.com';

// Fånga hash-fragmentet innan Supabase Auth rensar det
const initialHashStr = typeof window !== 'undefined' ? window.location.hash + window.location.search : '';
const initiallyConfirmed =
  initialHashStr.includes('type=signup') ||
  initialHashStr.includes('code=') ||
  initialHashStr.includes('access_token=');

const AuthContext = createContext<AuthState>({
  user: null,
  session: null,
  householdId: null,
  role: null,
  tosAccepted: false,
  setupStatus: 'new_user',
  loading: true,
  authStatus: 'initializing',
  profileError: null,
  isRetryingProfile: false,
  bootstrapDegraded: false,
  refreshHousehold: async () => {},
  retryAuthBootstrap: () => {},
  acceptTos: async () => ({ ok: false, error: 'Ej inloggad.' }),
  isRecoveringPassword: false,
  setIsRecoveringPassword: () => {},
  isAdmin: false,
  isChatAgent: false,
  isNewlyConfirmed: false,
  setIsNewlyConfirmed: () => {},
  profileLoaded: false,
});

export const useAuth = () => useContext(AuthContext);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [role, setRole] = useState<'owner' | 'member' | null>(null);
  const [tosAccepted, setTosAccepted] = useState(false);
  const [setupStatus, setSetupStatus] = useState<'new_user' | 'setup_started' | 'readonly_user' | 'subscriber'>('new_user');
  const [loading, setLoading] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatus>('initializing');
  const [profileError, setProfileError] = useState<string | null>(null);
  const [isRetryingProfile, setIsRetryingProfile] = useState(false);
  const [bootstrapDegraded, setBootstrapDegraded] = useState(false);
  const [isRecoveringPassword, setIsRecoveringPassword] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isChatAgent, setIsChatAgent] = useState(false);
  const [isNewlyConfirmed, setIsNewlyConfirmed] = useState(initiallyConfirmed);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);

  const guardRef = useRef(createAuthGuardState());
  const userRef = useRef<User | null>(null);
  const authStatusRef = useRef<AuthStatus>('initializing');
  const profileLoadedRef = useRef(false);
  const bootstrapDegradedRef = useRef(false);
  const isBootstrappingRef = useRef(false);
  const activeProfileFetchRef = useRef<{
    userId: string;
    generation: number;
    controller: AbortController;
    promise: Promise<boolean>;
  } | null>(null);

  const resetUserScopedState = useCallback(() => {
    if (activeProfileFetchRef.current) {
      activeProfileFetchRef.current.controller.abort();
      activeProfileFetchRef.current = null;
    }
    profileLoadedRef.current = false;
    bootstrapDegradedRef.current = false;
    isBootstrappingRef.current = false;
    setHouseholdId(null);
    setRole(null);
    setTosAccepted(false);
    setSetupStatus('new_user');
    setIsAdmin(false);
    setIsChatAgent(false);
    setProfileLoaded(false);
    setProfileError(null);
    setIsRetryingProfile(false);
    setBootstrapDegraded(false);
    setBootstrapAttempt(0);
    try {
      sessionStorage.removeItem('setupWizardState');
    } catch {
      // Ignorera om sessionStorage inte är tillgängligt
    }
  }, []);

  const fetchHousehold = useCallback(
    async (
      userId: string,
      generation: number,
      options: { forceFresh?: boolean; maxRetries?: number } = {}
    ): Promise<boolean> => {
      const { forceFresh = false, maxRetries = 1 } = options;
      const guard = guardRef.current;

      if (!guard.isContextValid(userId, generation)) {
        return false;
      }

      // Om en tidigare förfrågan pågår för samma (userId, generation):
      // - Vid explicit refreshHousehold (forceFresh=true): avbryt den äldre och starta en ny
      //   så att en databasändring som precis gjordes aldrig tappas av ett äldre in-flight-svar.
      // - Vid intern anropsdeduplicering (forceFresh=false): återanvänd pågående promise.
      const existing = activeProfileFetchRef.current;
      if (existing && existing.userId === userId && existing.generation === generation) {
        if (!forceFresh) {
          return existing.promise;
        }
        existing.controller.abort();
        activeProfileFetchRef.current = null;
      } else if (existing) {
        existing.controller.abort();
        activeProfileFetchRef.current = null;
      }

      const controller = new AbortController();
      const { reqSeq, chatAgentVerAtStart } = guard.beginProfileRequest();

      const run = async (): Promise<boolean> => {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          if (!guard.isLatestProfileRequest(userId, generation, reqSeq) || controller.signal.aborted) {
            return false;
          }

          try {
            const { data, error } = await withTimeout(
              (signal) =>
                supabase
                  .from('profiles')
                  .select('household_id, role, tos_accepted, setup_status, chat_agent')
                  .eq('id', userId)
                  .abortSignal(signal)
                  .single(),
              PROFILE_FETCH_TIMEOUT_MS,
              'fetchHousehold',
              controller.signal
            );

            if (!guard.isLatestProfileRequest(userId, generation, reqSeq)) {
              return false;
            }

            if (error) {
              throw error;
            }

            if (data?.household_id) {
              setHouseholdId(data.household_id);
              setRole(data.role || 'member');
            } else {
              setHouseholdId(null);
              setRole(null);
            }

            if (data) {
              setTosAccepted(Boolean(data.tos_accepted));
              setSetupStatus(data.setup_status || 'new_user');
              if (guard.canApplyProfileChatAgent(userId, generation, reqSeq, chatAgentVerAtStart)) {
                setIsChatAgent(Boolean(data.chat_agent));
              }
            }

            profileLoadedRef.current = true;
            setProfileLoaded(true);
            setProfileError(null);
            return true;
          } catch (err) {
            if (err instanceof AuthAbortedError || controller.signal.aborted) {
              return false;
            }
            if (!guard.isLatestProfileRequest(userId, generation, reqSeq)) {
              return false;
            }

            console.error(`Network or fetch error in fetchHousehold (attempt ${attempt + 1}):`, err);

            if (attempt < maxRetries) {
              const shouldRetry = await abortableDelay(
                PROFILE_RETRY_DELAY_MS,
                () => guard.isLatestProfileRequest(userId, generation, reqSeq),
                controller.signal
              );
              if (shouldRetry) {
                continue;
              }
              return false;
            }

            // Alla försök misslyckades. Nollställ inte befintlig profil om den redan laddats tidigare
            // (skyddar mot tillfälliga nätverksglapp på mobil).
            if (!profileLoadedRef.current && guard.isLatestProfileRequest(userId, generation, reqSeq)) {
              setProfileError('Kunde inte hämta din profil. Kontrollera internetuppkopplingen och försök igen.');
            }
            return false;
          }
        }
        return false;
      };

      const promise = run().finally(() => {
        if (activeProfileFetchRef.current?.controller === controller) {
          activeProfileFetchRef.current = null;
        }
      });

      activeProfileFetchRef.current = { userId, generation, controller, promise };
      return promise;
    },
    []
  );

  const acceptTos = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    const currentUser = userRef.current;
    if (!currentUser) return { ok: false, error: 'Du måste vara inloggad för att godkänna villkoren.' };
    const guard = guardRef.current;
    const targetUserId = currentUser.id;
    const targetGeneration = guard.authGeneration;

    if (!guard.isContextValid(targetUserId, targetGeneration)) {
      return { ok: false, error: 'Sessionen ändrades. Försök igen.' };
    }

    // SE-056: Sätt aldrig tosAccepted = true förrän databasuppdateringen bekräftats
    try {
      const { error } = await withTimeout(
        (signal) =>
          supabase
            .from('profiles')
            .update({ tos_accepted: true })
            .eq('id', targetUserId)
            .abortSignal(signal),
        PROFILE_FETCH_TIMEOUT_MS,
        'acceptTos'
      );
      if (!guard.isContextValid(targetUserId, targetGeneration)) {
        return { ok: false, error: 'Sessionen ändrades.' };
      }
      if (error) {
        console.error('Failed to accept TOS', error);
        setTosAccepted(false);
        return {
          ok: false,
          error: 'Kunde inte spara ditt godkännande. Kontrollera internetuppkopplingen och försök igen.',
        };
      }
      setTosAccepted(true);
      return { ok: true };
    } catch (e) {
      if (!guard.isContextValid(targetUserId, targetGeneration)) {
        return { ok: false, error: 'Sessionen ändrades.' };
      }
      console.error(e);
      setTosAccepted(false);
      return {
        ok: false,
        error: 'Kunde inte spara ditt godkännande. Kontrollera internetuppkopplingen och försök igen.',
      };
    }
  }, []);

  const retryAuthBootstrap = useCallback(() => {
    if (authStatusRef.current !== 'ready') return;
    if (!userRef.current) return;
    if (isBootstrappingRef.current) return;

    setProfileError(null);
    setIsRetryingProfile(true);
    setBootstrapAttempt((prev) => prev + 1);
  }, []);

  const refreshHousehold = useCallback(async () => {
    const currentUser = userRef.current;
    if (!currentUser || authStatusRef.current !== 'ready') return;
    const guard = guardRef.current;
    const targetUserId = currentUser.id;
    const targetGeneration = guard.authGeneration;

    if (!guard.isContextValid(targetUserId, targetGeneration)) return;

    // Kör alltid färsk profilhämtning först (så att caller som anropar await refreshHousehold()
    // efter en databasändring garanterat får färsk data).
    await fetchHousehold(targetUserId, targetGeneration, { forceFresh: true, maxRetries: 1 });

    // Om admin-initiering eller realtime fortfarande är degraderad (eller profil inte laddats),
    // trigga en full återställning av bootstrap-flödet.
    if (
      guard.isContextValid(targetUserId, targetGeneration) &&
      (!profileLoadedRef.current || bootstrapDegradedRef.current) &&
      !isBootstrappingRef.current
    ) {
      setProfileError(null);
      setIsRetryingProfile(true);
      setBootstrapAttempt((prev) => prev + 1);
    }
  }, [fetchHousehold]);

  // Effekt 1: Strikt SYNKRON lyssnare på Supabase Auth-events.
  // Gör ALDRIG await på supabase.from/rpc inuti callbacken (förhindrar deadlock med initializePromise).
  useEffect(() => {
    const guard = guardRef.current;
    guard.mounted = true;

    const authInitTimer = setTimeout(() => {
      if (!guard.mounted) return;
      if (authStatusRef.current === 'initializing') {
        authStatusRef.current = 'timed_out';
        setAuthStatus('timed_out');
        setLoading(false);
      }
    }, AUTH_INIT_TIMEOUT_MS);

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!guard.mounted) return;

      if (event === 'PASSWORD_RECOVERY') {
        setIsRecoveringPassword(true);
        setIsNewlyConfirmed(false);
      }

      const nextUser = newSession?.user ?? null;
      const nextUserId = nextUser?.id ?? null;

      setSession(newSession);
      userRef.current = nextUser;

      const { changed } = guard.transitionUser(nextUserId);
      if (changed) {
        resetUserScopedState();
        setUser(nextUser);
        if (nextUserId) {
          // Ny användare eller användarbyte A -> B: håll laddningsspärr tills profilen är klar
          // (men släpp inte låset om authStatus fortfarande är timed_out).
          if (authStatusRef.current !== 'timed_out') {
            setLoading(true);
          }
        } else {
          setLoading(false);
        }
      } else if (nextUser) {
        // Samma användare (t.ex. TOKEN_REFRESHED, flikbyte, USER_UPDATED, lösenordskontroll i MyPages):
        // uppdatera user-objektet utan att visa "Laddar..." eller riva profil/kanaler.
        setUser(nextUser);
      }

      // Endast INITIAL_SESSION bevisar att GoTrueClient.initializePromise är upplöst.
      if (isAuthReadyEvent(event)) {
        clearTimeout(authInitTimer);
        authStatusRef.current = 'ready';
        setAuthStatus('ready');

        if (!nextUserId) {
          setLoading(false);
        } else if (!profileLoadedRef.current) {
          setLoading(true);
        }
      }
    });

    return () => {
      clearTimeout(authInitTimer);
      subscription.unsubscribe();
      if (activeProfileFetchRef.current) {
        activeProfileFetchRef.current.controller.abort();
        activeProfileFetchRef.current = null;
      }
      guard.dispose();
    };
  }, [resetUserScopedState]);

  const userId = user?.id ?? null;
  const userEmail = user?.email ?? null;

  // Effekt 2: Hämtar profil, admin-status och realtime-prenumerationer först EFTER att
  // authStatus === 'ready' (initializePromise är garanterat upplöst).
  useEffect(() => {
    if (authStatus !== 'ready' || !userId) {
      return;
    }

    const guard = guardRef.current;
    const generation = guard.bumpGeneration();
    const effectAbortController = new AbortController();
    let adminChannel: ReturnType<typeof supabase.channel> | null = null;
    let chatAgentChannel: ReturnType<typeof supabase.channel> | null = null;
    let degradedRetryTimer: ReturnType<typeof setTimeout> | null = null;

    let adminCheckOk = false;
    let adminChannelSubscribed = userEmail === OWNER_UI_EMAIL;
    let chatAgentChannelSubscribed = false;
    let autoRecoveryScheduled = false;

    const updateDegradedStatus = () => {
      if (!guard.isContextValid(userId, generation)) return;
      const isDegraded = !adminCheckOk || !adminChannelSubscribed || !chatAgentChannelSubscribed;
      bootstrapDegradedRef.current = isDegraded;
      setBootstrapDegraded(isDegraded);

      // Om profilen laddades men admin-kontroll eller realtime fallerade:
      // schemalägg ett begränsat automatiskt återställningsförsök i bakgrunden.
      if (
        isDegraded &&
        profileLoadedRef.current &&
        !isBootstrappingRef.current &&
        !autoRecoveryScheduled &&
        bootstrapAttempt < 2
      ) {
        autoRecoveryScheduled = true;
        degradedRetryTimer = setTimeout(() => {
          if (!guard.isContextValid(userId, generation)) return;
          if (bootstrapDegradedRef.current && !isBootstrappingRef.current) {
            setBootstrapAttempt((prev) => prev + 1);
          }
        }, DEGRADED_RECOVERY_DELAY_MS);
      }
    };

    const runBootstrap = async () => {
      isBootstrappingRef.current = true;
      try {
        const profilePromise = fetchHousehold(userId, generation, {
          forceFresh: bootstrapAttempt > 0,
          maxRetries: 1,
        });

        const { adminVerAtStart } = guard.beginAdminCheck();
        const adminPromise = (async () => {
          // OBS: Klientens isAdmin styr endast UI-visning. Faktisk behörighetskontroll sker
          // alltid på serversidan via Postgres RLS och SECURITY DEFINER-funktioner (is_user_admin).
          if (userEmail === OWNER_UI_EMAIL) {
            if (guard.canApplyAdminCheck(userId, generation, adminVerAtStart)) {
              setIsAdmin(true);
            }
            adminCheckOk = true;
            return;
          }

          try {
            const { data, error } = await withTimeout(
              (signal) => supabase.rpc('is_user_admin').abortSignal(signal),
              ADMIN_CHECK_TIMEOUT_MS,
              'is_user_admin',
              effectAbortController.signal
            );
            if (!guard.isContextValid(userId, generation)) return;

            if (error || typeof data !== 'boolean') {
              console.error('Failed to fetch admin status (fail-closed):', error);
              if (guard.canApplyAdminCheck(userId, generation, adminVerAtStart)) {
                setIsAdmin(false);
              }
              adminCheckOk = false;
              return;
            }

            if (guard.canApplyAdminCheck(userId, generation, adminVerAtStart)) {
              setIsAdmin(data);
            }
            adminCheckOk = true;
          } catch (err) {
            if (err instanceof AuthAbortedError) return;
            if (!guard.isContextValid(userId, generation)) return;
            console.error('Failed to fetch admin status (fail-closed):', err);
            if (guard.canApplyAdminCheck(userId, generation, adminVerAtStart)) {
              setIsAdmin(false);
            }
            adminCheckOk = false;
          }
        })();

        await Promise.all([profilePromise, adminPromise]);

        if (!guard.isContextValid(userId, generation)) return;

        // Upprätta realtime-prenumerationer endast om kontexten fortfarande är giltig (StrictMode-säkert)
        try {
          if (userEmail !== OWNER_UI_EMAIL) {
            adminChannel = supabase
              .channel(`admin-changes-${userId}-${generation}`)
              .on(
                'postgres_changes',
                { event: '*', schema: 'public', table: 'system_admins', filter: `user_id=eq.${userId}` },
                (payload) => {
                  if (!guard.acceptRealtimeAdmin(userId, generation)) return;
                  if (payload.eventType === 'INSERT') setIsAdmin(true);
                  if (payload.eventType === 'DELETE') setIsAdmin(false);
                }
              )
              .subscribe((status) => {
                if (!guard.isContextValid(userId, generation)) return;
                if (status === 'SUBSCRIBED') {
                  adminChannelSubscribed = true;
                  updateDegradedStatus();
                } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                  adminChannelSubscribed = false;
                  updateDegradedStatus();
                }
              });
          }

          chatAgentChannel = supabase
            .channel(`chat-agent-changes-${userId}-${generation}`)
            .on(
              'postgres_changes',
              { event: 'UPDATE', schema: 'public', table: 'profiles', filter: `id=eq.${userId}` },
              (payload: { new: { chat_agent?: boolean } }) => {
                if (typeof payload.new?.chat_agent === 'boolean') {
                  if (!guard.acceptRealtimeChatAgent(userId, generation)) return;
                  setIsChatAgent(payload.new.chat_agent);
                }
              }
            )
            .subscribe((status) => {
              if (!guard.isContextValid(userId, generation)) return;
              if (status === 'SUBSCRIBED') {
                chatAgentChannelSubscribed = true;
                updateDegradedStatus();
              } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                chatAgentChannelSubscribed = false;
                updateDegradedStatus();
              }
            });
        } catch (err) {
          console.error('Failed to subscribe to auth realtime channels:', err);
          adminChannelSubscribed = userEmail === OWNER_UI_EMAIL;
          chatAgentChannelSubscribed = false;
        }

        isBootstrappingRef.current = false;
        updateDegradedStatus();
      } finally {
        isBootstrappingRef.current = false;
        if (guard.isContextValid(userId, generation)) {
          setIsRetryingProfile(false);
          setLoading(false);
        }
      }
    };

    runBootstrap();

    return () => {
      // Invalidera generationen FÖRE removeChannel så att synkrona 'CLOSED'-callbacks vid cleanup ignoreras.
      if (guard.authGeneration === generation) {
        guard.bumpGeneration();
      }
      effectAbortController.abort();
      if (degradedRetryTimer !== null) {
        clearTimeout(degradedRetryTimer);
      }
      if (activeProfileFetchRef.current?.generation === generation) {
        activeProfileFetchRef.current.controller.abort();
        activeProfileFetchRef.current = null;
      }
      if (adminChannel) {
        supabase.removeChannel(adminChannel);
      }
      if (chatAgentChannel) {
        supabase.removeChannel(chatAgentChannel);
      }
    };
  }, [authStatus, userId, userEmail, bootstrapAttempt, fetchHousehold]);

  // Effekt 3 (SE-090): Begränsad, icke-blockerande aktivitetsspårning (profiles.last_seen_at).
  // Samlar ALDRIG innehåll i tangenttryckningar eller ekonomidata, och pingar ALDRIG en övergiven flik.
  useEffect(() => {
    if (authStatus !== 'ready' || !userId || typeof window === 'undefined') {
      return;
    }

    let cancelled = false;
    let hasInteraction = false;
    let memoryLastPingMs: number | null = null;
    const storageKey = `last_seen_ping_${userId}`;

    const readLastPingMs = (): number | null => {
      let storedMs: number | null = null;
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) storedMs = parsed;
        }
      } catch {
        // Fallback till in-memory throttle om localStorage inte är tillgängligt
      }
      if (storedMs !== null && memoryLastPingMs !== null) {
        return Math.max(storedMs, memoryLastPingMs);
      }
      return storedMs ?? memoryLastPingMs;
    };

    const writeLastPingMs = (ms: number) => {
      memoryLastPingMs = ms;
      try {
        localStorage.setItem(storageKey, String(ms));
      } catch {
        // In-memory throttle skyddar mot stormar även när localStorage kastar fel
      }
    };

    const tryPing = (isInitialMount: boolean) => {
      if (cancelled || userRef.current?.id !== userId) return;
      const nowMs = Date.now();
      const isVisible =
        typeof document === 'undefined' || document.visibilityState === 'visible';
      const isOnline =
        typeof navigator === 'undefined' || navigator.onLine !== false;

      if (
        !shouldPingLastSeen({
          nowMs,
          lastPingMs: readLastPingMs(),
          minIntervalMs: LAST_SEEN_PING_INTERVAL_MS,
          isVisible,
          isOnline,
          hasInteraction,
          isInitialMount,
        })
      ) {
        return;
      }

      hasInteraction = false;
      writeLastPingMs(nowMs);
      Promise.resolve(supabase.rpc('touch_last_seen')).catch(() => {
        // Icke-kritisk aktivitetsspårning får aldrig påverka appens auth- eller laddningsflöde
      });
    };

    const markInteraction = () => {
      hasInteraction = true;
      tryPing(false);
    };

    const handleVisibilityOrOnline = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        tryPing(true);
      }
    };

    // Initial ping vid öppning/uppstart med befintlig session
    tryPing(true);

    const interactionEvents: (keyof WindowEventMap)[] = [
      'pointerdown',
      'keydown',
      'scroll',
      'touchstart',
    ];
    for (const evt of interactionEvents) {
      window.addEventListener(evt, markInteraction, { passive: true });
    }
    document.addEventListener('visibilitychange', handleVisibilityOrOnline);
    window.addEventListener('pageshow', handleVisibilityOrOnline);
    window.addEventListener('focus', handleVisibilityOrOnline);
    window.addEventListener('online', handleVisibilityOrOnline);

    // Periodisk kontroll (var 60:e sekund) som endast pingar om verklig interaktion skett
    const checkTimer = setInterval(() => {
      tryPing(false);
    }, 60_000);

    return () => {
      cancelled = true;
      clearInterval(checkTimer);
      for (const evt of interactionEvents) {
        window.removeEventListener(evt, markInteraction);
      }
      document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
      window.removeEventListener('pageshow', handleVisibilityOrOnline);
      window.removeEventListener('focus', handleVisibilityOrOnline);
      window.removeEventListener('online', handleVisibilityOrOnline);
    };
  }, [authStatus, userId]);

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        householdId,
        role,
        tosAccepted,
        setupStatus,
        loading,
        authStatus,
        profileError,
        isRetryingProfile,
        bootstrapDegraded,
        refreshHousehold,
        retryAuthBootstrap,
        acceptTos,
        isRecoveringPassword,
        setIsRecoveringPassword,
        isAdmin,
        isChatAgent,
        isNewlyConfirmed,
        setIsNewlyConfirmed,
        profileLoaded,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
