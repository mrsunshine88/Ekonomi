import { useState, useEffect, lazy, Suspense, useRef } from 'react';
import { useStore } from './store';
import { supabase } from './supabase';
import { useAuth } from './AuthContext';
import MonthView from './components/MonthView';
import Summary from './components/Summary';
import ManageBills from './components/ManageBills';
import { Toaster } from 'react-hot-toast';
const Statistics = lazy(() => import('./components/Statistics'));
import AuthModal from './components/Auth/AuthModal';
import MyPages from './components/MyPages';
import AdminDashboard from './components/AdminDashboard';
import PrivateView from './components/PrivateView';
import AdminLearning from './pages/AdminLearning';
import AboutView from './components/AboutView';

import Onboarding from './components/Onboarding';
import PaywallModal from './components/PaywallModal';
import TermsModal from './components/TermsModal';
import Footer from './components/Footer';
import UpdatePassword from './components/Auth/UpdatePassword';
import ChatBubble from './components/ChatBubble';
import ConfirmedModal from './components/Auth/ConfirmedModal';
import StartPage from './components/StartPage';
import SupportView from './components/SupportView';
import LoginScreen from './components/Auth/LoginScreen';
import DemoBanner from './components/DemoBanner';
import { trackFunnelEvent } from './hooks/useFunnelTracker';
import {
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  evaluateClientPresenceState,
  sanitizePresencePage,
  shouldSendPresenceUpdate,
} from './utils/presenceHelpers';

function App() {
  const { user, session, householdId, setupStatus, loading, authStatus, profileError, isRetryingProfile, retryAuthBootstrap, isRecoveringPassword, isAdmin, isChatAgent, tosAccepted, isNewlyConfirmed, setIsNewlyConfirmed, profileLoaded } = useAuth();
  const [dismissedAuthTimeout, setDismissedAuthTimeout] = useState(false);
  const initCloud = useStore(s => s.initCloud);
  const state = useStore(s => s.state);
  const isDemoMode = useStore(s => s.isDemoMode);
  const logDemoVisit = useStore(s => s.logDemoVisit);
  const isAuthModalOpen = useStore(s => s.isAuthModalOpen);
  const paywallActive = useStore(s => s.state.paywallActive);
  const stripeStatus = useStore(s => s.state.stripeStatus);

  type ViewType = 'start' | 'month' | 'stats' | 'manage' | 'mypages' | 'privat' | 'admin' | 'admin_learning' | 'support' | 'about';
  const URL_TO_VIEW: Record<string, ViewType> = {
    '/': 'start',
    '/month': 'month',
    '/stats': 'stats',
    '/manage': 'manage',
    '/mypages': 'mypages',
    '/privat': 'privat',
    '/admin': 'admin',
    '/admin/learning': 'admin_learning',
    '/support': 'support',
    '/om': 'about',
  };
  const VIEW_TO_URL: Record<ViewType, string> = {
    'start': '/',
    'month': '/month',
    'stats': '/stats',
    'manage': '/manage',
    'mypages': '/mypages',
    'privat': '/privat',
    'admin': '/admin',
    'admin_learning': '/admin/learning',
    'support': '/support',
    'about': '/om',
  };
  const [currentView, setCurrentView] = useState<ViewType>(() => {
    const path = window.location.pathname;
    return URL_TO_VIEW[path] || (localStorage.getItem('smartEkonomi_currentView') as ViewType) || 'start';
  });
  const [showPublicAbout, setShowPublicAbout] = useState<boolean>(() => window.location.pathname === '/om');
  const isPopStateRef = useRef(false);

  // SE-079: Stöd webbläsarens Bakåt-/Framåt-knappar via popstate
  useEffect(() => {
    const handlePopState = () => {
      const path = window.location.pathname;
      setShowPublicAbout(path === '/om');
      const targetView = URL_TO_VIEW[path] || 'start';
      isPopStateRef.current = true;
      setCurrentView(targetView);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // SE-086 & SE-067: Obehöriga vyer (/admin, /admin/learning, /support, /mypages i demoläge)
  // faller rent tillbaka till 'start' med history.replaceState så begränsad URL inte blir kvar
  const canAccessSupport = Boolean(isChatAgent || user?.email === 'apersson508@gmail.com');
  const isRestrictedView =
    ((currentView === 'admin' || currentView === 'admin_learning') && !isAdmin) ||
    (currentView === 'support' && !canAccessSupport) ||
    (currentView === 'mypages' && isDemoMode && !user);
  const canResolveRestriction =
    !loading && authStatus === 'ready' && ((Boolean(user) && profileLoaded) || isDemoMode);
  const effectiveView: ViewType = canResolveRestriction && isRestrictedView ? 'start' : currentView;

  useEffect(() => {
    if (isRestrictedView && !canResolveRestriction) return;
    localStorage.setItem('smartEkonomi_currentView', effectiveView);
    const newUrl = VIEW_TO_URL[effectiveView] || '/';
    if (canResolveRestriction && isRestrictedView) {
      if (window.location.pathname !== '/') {
        window.history.replaceState(null, '', '/');
      }
    } else if (isPopStateRef.current) {
      isPopStateRef.current = false;
    } else if (window.location.pathname !== newUrl) {
      window.history.pushState(null, '', newUrl);
    }
    // Funnel: spåra varje sidvy (ej demo-läge)
    if (!isDemoMode) {
      trackFunnelEvent('page_view', { view: effectiveView, path: newUrl });
    } else {
      logDemoVisit(effectiveView);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveView, isRestrictedView, canResolveRestriction, isDemoMode, logDemoVisit]);

  // Återställ vy när man byter användare, men ignorera den första uppstarten
  const authInitializedRef = useRef(false);
  const lastUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (loading || authStatus !== 'ready') return; // Vänta tills AuthContext är helt färdigladdad
    
    const nextUserId = user?.id ?? null;
    if (!authInitializedRef.current) {
      authInitializedRef.current = true;
      lastUserIdRef.current = nextUserId;
      return; // Vid första laddningen (efter auth), behåll nuvarande vy
    }
    
    if (lastUserIdRef.current !== nextUserId) {
      lastUserIdRef.current = nextUserId;
      // Om användaren faktiskt loggar in/ut/byter konto EFTER första laddningen, gå till start
      setCurrentView('start');
    }
  }, [user?.id, loading, authStatus]);
  
  useEffect(() => {
    if (loading || authStatus !== 'ready') return; // Vänta tills Supabase Auth är helt initierad
    if (user && !profileLoaded) return; // Starta aldrig initCloud förrän aktuell användares profil har laddats
    initCloud(householdId, user?.id || null);
  }, [householdId, user?.id, initCloud, loading, authStatus, profileLoaded, user]);

  // Visitor Tracking
  useEffect(() => {
    let sessionId = localStorage.getItem('visitor_session_id');
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      localStorage.setItem('visitor_session_id', sessionId);
    }
    
    const lastLog = sessionStorage.getItem('last_visit_log');
    const now = Date.now();
    if (!lastLog || now - parseInt(lastLog) > 1000 * 60 * 60) {
      supabase.from('page_visits').insert([{ session_id: sessionId, path: window.location.pathname }]).then(({ error }) => {
        if (!error) {
          sessionStorage.setItem('last_visit_log', now.toString());
        }
      });
    }
  }, []);

  // ─── Härdad per-session närvaro (RC5 / SE-113) ──────────────────────────
  // Skriver endast egen fliks/enhets status via SECURITY DEFINER-RPC (allowlistad
  // vy, 0 känslig data). Vanliga användare läser ALDRIG andra användares närvaro.
  const accessTokenRef = useRef<string | null>(null);
  const currentPresencePageRef = useRef<string>('/');

  useEffect(() => {
    accessTokenRef.current = session?.access_token ?? null;
  }, [session?.access_token]);

  const currentPresencePage = sanitizePresencePage(
    VIEW_TO_URL[effectiveView as keyof typeof VIEW_TO_URL] || '/'
  ).page;
  useEffect(() => {
    currentPresencePageRef.current = currentPresencePage;
  }, [currentPresencePage]);

  const presenceSyncRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const userId = user?.id ?? null;
    if (isDemoMode || !userId || authStatus !== 'ready') {
      presenceSyncRef.current = null;
      return;
    }

    let presenceSessionId = sessionStorage.getItem('presence_session_id');
    if (!presenceSessionId) {
      presenceSessionId = crypto.randomUUID();
      sessionStorage.setItem('presence_session_id', presenceSessionId);
    }

    let cancelled = false;
    let lastInteractionMs = Date.now();
    let lastSentMs: number | null = null;
    let lastSentPage: string | null = null;
    let lastSentStatus: 'active' | 'idle' | null = null;
    let isRemoved = false;
    let pageHideSent = false;

    const removeSessionRpc = () => {
      if (isRemoved) return;
      isRemoved = true;
      lastSentMs = null;
      lastSentPage = null;
      lastSentStatus = null;
      Promise.resolve(
        supabase.rpc('remove_user_presence', { p_session_id: presenceSessionId })
      ).catch(() => {});
    };

    const syncPresence = (forceCheck = false) => {
      if (cancelled) return;
      const nowMs = Date.now();
      const isVisible =
        typeof document === 'undefined' || document.visibilityState === 'visible';
      const isOnline =
        typeof navigator === 'undefined' || navigator.onLine !== false;

      const desired = evaluateClientPresenceState({
        isVisible,
        isOnline,
        nowMs,
        lastInteractionMs,
      });

      if (desired === 'disconnected') {
        if (isOnline && !isRemoved) {
          // Övergiven flik (>= 15 min inaktiv): ta bort sessionen direkt så den aldrig
          // står kvar som online på obestämd tid.
          removeSessionRpc();
        }
        return;
      }

      // Dold flik / mobil-PWA i bakgrunden: skicka högst EN 'idle'-övergång,
      // skicka ALDRIG upprepade heartbeats i bakgrunden (så 2-min TTL markerar Offline).
      if (!isVisible && lastSentStatus === 'idle') {
        return;
      }

      const nextPage = currentPresencePageRef.current;
      if (
        !forceCheck &&
        !shouldSendPresenceUpdate({
          nowMs,
          lastSentMs,
          lastSentPage,
          lastSentStatus,
          nextPage,
          nextStatus: desired,
        })
      ) {
        return;
      }

      isRemoved = false;
      pageHideSent = false;
      lastSentMs = nowMs;
      lastSentPage = nextPage;
      lastSentStatus = desired;
      Promise.resolve(
        supabase.rpc('upsert_user_presence', {
          p_session_id: presenceSessionId,
          p_page: nextPage,
          p_status: desired,
        })
      ).catch(() => {});
    };

    presenceSyncRef.current = () => syncPresence(false);

    const markInteraction = () => {
      lastInteractionMs = Date.now();
      syncPresence(false);
    };

    const handleResumeOrVisibility = () => {
      const isVisible =
        typeof document === 'undefined' || document.visibilityState === 'visible';
      if (isVisible) {
        lastInteractionMs = Date.now();
      }
      syncPresence(false);
    };

    const handleOnline = () => {
      lastInteractionMs = Date.now();
      syncPresence(true);
    };

    const handleOffline = () => {
      // Pausa nätverksanrop direkt; 2-min server-TTL markerar sessionen offline om avbrottet består.
      lastSentMs = null;
    };

    const handleUnload = () => {
      if (pageHideSent || isRemoved) return;
      pageHideSent = true;
      isRemoved = true;
      lastSentMs = null;
      lastSentPage = null;
      lastSentStatus = null;
      const token = accessTokenRef.current;
      const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
      const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
      if (token && supabaseUrl && supabaseKey) {
        try {
          void fetch(`${supabaseUrl}/rest/v1/rpc/remove_user_presence`, {
            method: 'POST',
            keepalive: true,
            headers: {
              'Content-Type': 'application/json',
              apikey: supabaseKey,
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ p_session_id: presenceSessionId }),
          }).catch(() => {});
        } catch {
          // Ignorera unload-fel
        }
      }
    };

    // Initial närvaroregistrering
    syncPresence(true);

    const interactionEvents: (keyof WindowEventMap)[] = [
      'pointerdown',
      'keydown',
      'scroll',
      'touchstart',
    ];
    for (const evt of interactionEvents) {
      window.addEventListener(evt, markInteraction, { passive: true });
    }
    document.addEventListener('visibilitychange', handleResumeOrVisibility);
    window.addEventListener('pageshow', handleResumeOrVisibility);
    window.addEventListener('focus', handleResumeOrVisibility);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('beforeunload', handleUnload);

    const heartbeatTimer = setInterval(() => {
      syncPresence(false);
    }, PRESENCE_HEARTBEAT_INTERVAL_MS);

    return () => {
      cancelled = true;
      presenceSyncRef.current = null;
      clearInterval(heartbeatTimer);
      for (const evt of interactionEvents) {
        window.removeEventListener(evt, markInteraction);
      }
      document.removeEventListener('visibilitychange', handleResumeOrVisibility);
      window.removeEventListener('pageshow', handleResumeOrVisibility);
      window.removeEventListener('focus', handleResumeOrVisibility);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('beforeunload', handleUnload);
      removeSessionRpc();
    };
  }, [isDemoMode, user?.id, authStatus]);

  // Uppdatera närvarosida direkt vid vybyte
  useEffect(() => {
    if (isDemoMode || !user?.id || authStatus !== 'ready') return;
    presenceSyncRef.current?.();
  }, [currentPresencePage, isDemoMode, user?.id, authStatus]);

  // ─── Admin-only Realtime-lyssnare på RLS-skyddad user_presence_sessions ──
  // Vanliga användare ansluter ALDRIG hit och får alltid tom presenceSessions.
  useEffect(() => {
    const userId = user?.id ?? null;
    if (isDemoMode || !userId || authStatus !== 'ready' || !isAdmin) {
      useStore.setState({ presenceSessions: [] });
      return;
    }

    let cancelled = false;
    const refreshAdminPresence = async () => {
      try {
        const { data, error } = await supabase.rpc('admin_get_live_presence');
        if (!cancelled && !error && Array.isArray(data)) {
          useStore.setState({
            presenceSessions: data as import('./store').PresenceEntry[],
          });
        }
      } catch {
        // Icke-kritiskt läsfel
      }
    };

    void refreshAdminPresence();

    const channel = supabase
      .channel('admin-presence-watch')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'user_presence_sessions' },
        () => {
          void refreshAdminPresence();
        }
      )
      .subscribe();

    const resyncTimer = setInterval(() => {
      void refreshAdminPresence();
    }, PRESENCE_HEARTBEAT_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(resyncTimer);
      supabase.removeChannel(channel);
      useStore.setState({ presenceSessions: [] });
    };
  }, [isDemoMode, user?.id, isAdmin, authStatus]);
  // ────────────────────────────────────────────────────────────────────────

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const navigateTo = (view: ViewType) => {
    setCurrentView(view);
    setMobileMenuOpen(false);
  };

  const handleSignOut = async () => {
    try {
      const sid = sessionStorage.getItem('presence_session_id');
      if (sid) {
        await supabase.rpc('remove_user_presence', { p_session_id: sid });
      }
    } catch {
      // Icke-kritisk närvarorensning får aldrig blockera utloggning
    }
    await supabase.auth.signOut();
  };
  
  // Defaults to current month YYYY-MM
  const [currentMonth, setCurrentMonth] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });

  const monthNames = [
    "Januari", "Februari", "Mars", "April", "Maj", "Juni", 
    "Juli", "Augusti", "September", "Oktober", "November", "December"
  ];

  const getMonthDisplay = (monthId: string) => {
    const [year, month] = monthId.split('-');
    const m = parseInt(month, 10);
    return `${monthNames[m - 1]} ${year}`;
  };

  const changeMonth = (delta: number) => {
    const [year, month] = currentMonth.split('-').map(Number);
    const newDate = new Date(year, month - 1 + delta, 1);
    const newId = `${newDate.getFullYear()}-${String(newDate.getMonth() + 1).padStart(2, '0')}`;
    setCurrentMonth(newId);
  };

  const loadYear = useStore(s => s.loadYear);
  const storeHouseholdId = useStore(s => s.householdId);
  const loadedYearsRef = useRef<Set<string>>(new Set([String(new Date().getFullYear())]));
  const loadedYearsContextRef = useRef<string>('');

  useEffect(() => {
    const contextKey = `${isDemoMode ? 'demo' : 'cloud'}:${user?.id || ''}:${storeHouseholdId || ''}`;
    if (loadedYearsContextRef.current !== contextKey) {
      loadedYearsContextRef.current = contextKey;
      loadedYearsRef.current = new Set([String(new Date().getFullYear())]);
    }

    if (isDemoMode || !storeHouseholdId || !user?.id) return;

    const year = currentMonth.split('-')[0];
    if (loadedYearsRef.current.has(year)) return;

    let cancelled = false;
    loadYear(year).then((ok) => {
      if (!cancelled && ok && loadedYearsContextRef.current === contextKey) {
        loadedYearsRef.current.add(year);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [currentMonth, isDemoMode, user?.id, storeHouseholdId, loadYear]);

  if (loading) return <div style={{ color: 'white', padding: '2rem', textAlign: 'center' }}>Laddar...</div>;

  // 0. HARD GATE: Auth-initieringen tog för lång tid (oavsett om user redan finns i state)
  if (authStatus === 'timed_out' && !isDemoMode && !(dismissedAuthTimeout && !user)) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem', background: 'var(--bg-color)' }}>
        <div style={{ maxWidth: '420px', width: '100%', padding: '2rem', borderRadius: '16px', background: 'var(--card-bg, rgba(15, 23, 42, 0.9))', border: '1px solid var(--border-color, rgba(255,255,255,0.1))', textAlign: 'center', color: 'var(--text-primary, #fff)' }}>
          <h2 style={{ marginTop: 0, marginBottom: '0.75rem', fontSize: '1.25rem' }}>Anslutningen tog för lång tid</h2>
          <p style={{ color: 'var(--text-secondary)', marginBottom: '1.5rem', lineHeight: 1.5 }}>
            Vi kunde inte verifiera din inloggning just nu. Kontrollera din internetuppkoppling och försök igen.
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{ padding: '0.75rem 1.25rem', borderRadius: '10px', border: 'none', background: 'var(--accent-gradient, #6366f1)', color: '#fff', fontWeight: 600, cursor: 'pointer' }}
            >
              Ladda om sidan
            </button>
            {!user ? (
              <button
                type="button"
                onClick={() => setDismissedAuthTimeout(true)}
                style={{ padding: '0.7rem 1.25rem', borderRadius: '10px', border: '1px solid var(--border-color, rgba(255,255,255,0.15))', background: 'transparent', color: 'var(--text-secondary, #cbd5e1)', cursor: 'pointer' }}
              >
                Fortsätt till inloggning
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSignOut}
                style={{ padding: '0.7rem 1.25rem', borderRadius: '10px', border: '1px solid var(--border-color, rgba(255,255,255,0.15))', background: 'transparent', color: '#f43f5e', cursor: 'pointer' }}
              >
                Logga ut
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (isRecoveringPassword) {
    return <UpdatePassword />;
  }

  // 1. HARD GATE: LoginScreen for unauthenticated users (men tillåt publika /om, SE-087)
  if (!user && !isDemoMode) {
    if (showPublicAbout) {
      return (
        <AboutView
          onBack={() => {
            window.history.pushState(null, '', '/');
            setShowPublicAbout(false);
          }}
        />
      );
    }
    return (
      <div style={{ minHeight: '100vh', padding: 0, width: '100%' }}>
        <Toaster position="top-center" toastOptions={{ style: { background: '#333', color: '#fff', borderRadius: '8px' } }} />
        <LoginScreen />
      </div>
    );
  }
  // 1. HARD GATE: Grattis-rutan vid ny bekräftelse
  if (isNewlyConfirmed) {
    return (
      <div className="container" style={{ minHeight: '100vh' }}>
        <ConfirmedModal onClose={() => setIsNewlyConfirmed(false)} />
      </div>
    );
  }

  // 2. HARD GATE: TOS & Privacy Policy
  if (!profileLoaded && !isDemoMode && user) {
    if (profileError || isRetryingProfile) {
      return (
        <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem', background: 'var(--bg-color)' }}>
          <div style={{ maxWidth: '420px', width: '100%', padding: '2rem', borderRadius: '16px', background: 'var(--card-bg, rgba(15, 23, 42, 0.9))', border: '1px solid var(--border-color, rgba(255,255,255,0.1))', textAlign: 'center', color: 'var(--text-primary, #fff)' }}>
            <h2 style={{ marginTop: 0, marginBottom: '0.75rem', fontSize: '1.25rem' }}>Kunde inte ladda profil</h2>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '1.5rem', lineHeight: 1.5 }}>
              {profileError || 'Försöker hämta din profil igen...'}
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <button
                type="button"
                disabled={isRetryingProfile}
                onClick={retryAuthBootstrap}
                style={{ padding: '0.75rem 1.25rem', borderRadius: '10px', border: 'none', background: 'var(--accent-gradient, #6366f1)', color: '#fff', fontWeight: 600, cursor: isRetryingProfile ? 'not-allowed' : 'pointer', opacity: isRetryingProfile ? 0.7 : 1 }}
              >
                {isRetryingProfile ? 'Försöker igen...' : 'Försök igen'}
              </button>
              <button
                type="button"
                onClick={handleSignOut}
                style={{ padding: '0.7rem 1.25rem', borderRadius: '10px', border: '1px solid var(--border-color, rgba(255,255,255,0.15))', background: 'transparent', color: '#f43f5e', cursor: 'pointer' }}
              >
                Logga ut
              </button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg-color)' }}>
        <div style={{ color: 'var(--text-secondary)' }}>Laddar profil...</div>
      </div>
    );
  }

  if (!tosAccepted && !isDemoMode) {
    return (
      <div className="container" style={{ minHeight: '100vh' }}>
        <Toaster position="top-center" toastOptions={{ style: { background: '#333', color: '#fff', borderRadius: '8px' } }} />
        <TermsModal />
      </div>
    );
  }

  // 2. HARD GATE: Onboarding (Create Household)
  const needsOnboarding = setupStatus === 'new_user' || setupStatus === 'setup_started';
  if (needsOnboarding && !isDemoMode) {
    return (
      <div className="container" style={{ minHeight: '100vh' }}>
        <Toaster position="top-center" toastOptions={{ style: { background: '#333', color: '#fff', borderRadius: '8px' } }} />
        <Onboarding />
      </div>
    );
  }


  // 3. HARD GATE: Paywall (lås aldrig ute när stripeStatus saknas/ej laddats p.g.a. DB-fel, SE-086)
  const isPaywallBlocked =
    paywallActive === true &&
    Boolean(stripeStatus) &&
    stripeStatus !== 'vip' &&
    stripeStatus !== 'active';
  if (isPaywallBlocked && !isDemoMode) {
    return (
      <div className="container" style={{ minHeight: '100vh' }}>
        <Toaster position="top-center" toastOptions={{ style: { background: '#333', color: '#fff', borderRadius: '8px' } }} />
        <PaywallModal />
      </div>
    );
  }

  const navButtonStyles = (view: string) => ({
    padding: '0.8rem 1.2rem',
    fontSize: '1rem',
    background: effectiveView === view ? 'var(--accent-gradient)' : 'transparent',
    color: effectiveView === view ? 'white' : 'var(--text-secondary)',
    border: 'none',
    borderRadius: '8px',
    cursor: 'pointer',
    fontWeight: effectiveView === view ? 'bold' as const : 'normal' as const,
    transition: 'all 0.2s',
    textAlign: 'left' as const,
    width: '100%'
  });

  return (
    <>
      <div className="app-layout">
        <Toaster position="top-center" toastOptions={{ style: { background: '#333', color: '#fff', borderRadius: '8px' } }} />
        {isAuthModalOpen && <AuthModal />}
      
      {/* DESKTOP SIDEBAR */}
      <aside className="desktop-sidebar">
        <h1 style={{ margin: 0, marginBottom: '2rem', fontSize: '1.8rem', background: 'var(--accent-gradient)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>
          SmartEkonomi
        </h1>
        
        <nav style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', flex: 1 }}>
          <button onClick={() => navigateTo('start')} style={navButtonStyles('start')}>🏠 Startsida</button>
          <button onClick={() => navigateTo('month')} style={navButtonStyles('month')}>📅 Gemensam</button>
          <button onClick={() => navigateTo('stats')} style={navButtonStyles('stats')}>📊 Statistik</button>
          <button onClick={() => navigateTo('privat')} style={navButtonStyles('privat')}>🔒 Privat</button>
          <button onClick={() => navigateTo('manage')} style={navButtonStyles('manage')}>⚙️ Inställningar</button>
          
          {(!isDemoMode || user) && (
            <>
              <button onClick={() => navigateTo('mypages')} style={navButtonStyles('mypages')}>👤 Mina sidor</button>
              {(isChatAgent || user?.email === 'apersson508@gmail.com') && (
                <button onClick={() => navigateTo('support')} style={navButtonStyles('support')}>💬 Kundservice</button>
              )}
              {isAdmin && (
                <>
                  <button onClick={() => navigateTo('admin')} style={navButtonStyles('admin')}>👑 Admin</button>
                  <button onClick={() => navigateTo('admin_learning')} style={navButtonStyles('admin_learning')}>🧠 Inlärning</button>
                </>
              )}
            </>
          )}
        </nav>

        {/* Utloggning i botten (SE-089: ouppnåelig utloggad knapp borttagen) */}
        <div style={{ marginTop: 'auto', paddingTop: '1rem', borderTop: '1px solid var(--border-color)' }}>
          {user && (
            <button 
              onClick={handleSignOut} 
              style={{ width: '100%', padding: '0.8rem', fontSize: '1rem', background: 'transparent', color: '#f43f5e', border: '1px solid #f43f5e', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold', transition: 'all 0.2s' }}
            >
              🚪 Logga ut
            </button>
          )}
        </div>
      </aside>

      {/* MAIN CONTENT AREA */}
      <main className="main-content">
        <DemoBanner />
        
        {/* MOBILE HEADER (Only visible on mobile) */}
        <div className="mobile-header">
          <button
            className="hamburger-btn"
            onClick={() => setMobileMenuOpen(prev => !prev)}
            aria-label="Meny"
          >
            {mobileMenuOpen ? '✕' : '☰'}
          </button>
          
          <h1 style={{ margin: 0, fontSize: '1.5rem', background: 'var(--accent-gradient)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>
            SmartEkonomi
          </h1>
          
          {mobileMenuOpen && (
            <>
              <div className="mobile-menu-backdrop" onClick={() => setMobileMenuOpen(false)} />
              <div className="mobile-menu-dropdown">
                <button onClick={() => navigateTo('start')} className={`mobile-menu-item ${effectiveView === 'start' ? 'active' : ''}`}>🏠 Startsida</button>
                <button onClick={() => navigateTo('month')} className={`mobile-menu-item ${effectiveView === 'month' ? 'active' : ''}`}>📅 Gemensam</button>
                <button onClick={() => navigateTo('stats')} className={`mobile-menu-item ${effectiveView === 'stats' ? 'active' : ''}`}>📊 Statistik</button>
                <button onClick={() => navigateTo('privat')} className={`mobile-menu-item ${effectiveView === 'privat' ? 'active' : ''}`}>🔒 Privat</button>
                <button onClick={() => navigateTo('manage')} className={`mobile-menu-item ${effectiveView === 'manage' ? 'active' : ''}`}>⚙️ Inställningar</button>
                {(!isDemoMode || user) && (
                  <>
                    <button onClick={() => navigateTo('mypages')} className={`mobile-menu-item ${effectiveView === 'mypages' ? 'active' : ''}`}>👤 Mina sidor</button>
                    {(isChatAgent || user?.email === 'apersson508@gmail.com') && (
                      <button onClick={() => navigateTo('support')} className={`mobile-menu-item ${effectiveView === 'support' ? 'active' : ''}`}>💬 Kundservice</button>
                    )}
                    {isAdmin && (
                      <>
                        <button onClick={() => navigateTo('admin')} className={`mobile-menu-item ${effectiveView === 'admin' ? 'active' : ''}`}>👑 Admin</button>
                        <button onClick={() => navigateTo('admin_learning')} className={`mobile-menu-item ${effectiveView === 'admin_learning' ? 'active' : ''}`}>🧠 Inlärning</button>
                      </>
                    )}
                  </>
                )}
                <div style={{ height: '1px', background: 'var(--border-color)', margin: '0.5rem 0' }}></div>
                {user && (
                  <button onClick={handleSignOut} className="mobile-menu-item" style={{ color: '#f43f5e' }}>🚪 Logga ut</button>
                )}
              </div>
            </>
          )}
        </div>

        <div className="container">
          {/* Old yellow demo banner has been removed */}

          {effectiveView === 'start' || isRestrictedView ? (
            <StartPage navigateTo={navigateTo} />
          ) : effectiveView === 'support' && canAccessSupport ? (
            <div>
              <h2 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>💬 Kundservice</h2>
              <SupportView />
            </div>
          ) : effectiveView === 'about' ? (
            <AboutView onBack={() => navigateTo('start')} />
          ) : effectiveView === 'admin' && isAdmin ? (
            <div>
              <button className="back-button" onClick={() => setCurrentView('start')}>← Tillbaka till Startsida</button>
              <AdminDashboard />
            </div>
          ) : effectiveView === 'admin_learning' && isAdmin ? (
            <div>
              <button className="back-button" onClick={() => setCurrentView('start')}>← Tillbaka till Startsida</button>
              <AdminLearning />
            </div>
          ) : effectiveView === 'mypages' && (!isDemoMode || user) ? (
            <div>
              <button className="back-button" onClick={() => setCurrentView('start')}>← Tillbaka till Startsida</button>
              <MyPages />
            </div>
          ) : effectiveView === 'manage' ? (
            <div>
              <ManageBills />
            </div>
          ) : effectiveView === 'stats' ? (
            <div>
              <button className="back-button" onClick={() => setCurrentView('start')}>← Tillbaka till Startsida</button>
              <Suspense fallback={<div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-secondary)' }}>Laddar statistik...</div>}>
                <Statistics />
              </Suspense>
            </div>
          ) : effectiveView === 'privat' ? (
            <>
              <div className="month-selector">
                <button onClick={() => changeMonth(-1)}>← Föregående</button>
                <button className="primary" style={{ cursor: 'default' }}>{getMonthDisplay(currentMonth)}</button>
                <button onClick={() => changeMonth(1)}>Nästa →</button>
              </div>

              <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
                <button 
                  onClick={() => useStore.getState().copyPrivateFromPreviousMonth(currentMonth)}
                  style={{ padding: '0.5rem 1rem', fontSize: '0.9rem', background: 'var(--surface-color)' }}
                >
                  📄 Hämta siffror från förra månaden
                </button>
              </div>

              <PrivateView currentMonth={currentMonth} />
            </>
          ) : (
            <>
              <div className="month-selector">
                <button onClick={() => changeMonth(-1)}>← Föregående</button>
                <button className="primary" style={{ cursor: 'default' }}>{getMonthDisplay(currentMonth)}</button>
                <button onClick={() => changeMonth(1)}>Nästa →</button>
              </div>

              {(state.settings?.showTransferSummary === true || state.settings?.showSwishSummary === true) && (
                <Summary currentMonth={currentMonth} />
              )}

              <MonthView currentMonth={currentMonth} />
            </>
          )}

          <Footer />
        </div>
      </main>

      {effectiveView !== 'support' && <ChatBubble />}
    </div>
    </>
  );
}

export default App;
