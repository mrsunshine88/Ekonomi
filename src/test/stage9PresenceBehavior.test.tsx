// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import React from 'react';

const {
  useAuthMock,
  rpcMock,
  channelMock,
  removeChannelMock,
  fromMock,
  getSessionMock,
  channelNames,
} = vi.hoisted(() => {
  const channelNames: string[] = [];
  const rpcMock = vi.fn();
  const removeChannelMock = vi.fn();
  const fromMock = vi.fn();
  const getSessionMock = vi.fn();
  const useAuthMock = vi.fn();

  const channelMock = vi.fn((name: string) => {
    channelNames.push(name);
    const ch = {
      topic: `realtime:${name}`,
      state: 'joined',
      on: vi.fn(),
      subscribe: vi.fn(),
      track: vi.fn(),
      unsubscribe: vi.fn(),
      presenceState: vi.fn(() => ({})),
    };
    ch.on.mockReturnValue(ch);
    ch.subscribe.mockImplementation((cb?: (status: string) => void) => {
      if (cb) cb('SUBSCRIBED');
      return ch;
    });
    return ch;
  });

  return {
    useAuthMock,
    rpcMock,
    channelMock,
    removeChannelMock,
    fromMock,
    getSessionMock,
    channelNames,
  };
});

vi.mock('../AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

vi.mock('../supabase', () => ({
  supabase: {
    rpc: rpcMock,
    from: fromMock,
    channel: channelMock,
    getChannels: vi.fn(() => []),
    removeChannel: removeChannelMock,
    auth: {
      getSession: getSessionMock,
      signOut: vi.fn().mockResolvedValue({ error: null }),
    },
  },
}));

vi.mock('../hooks/useFunnelTracker', () => ({
  trackFunnelEvent: vi.fn(),
  getFunnelSessionId: () => 'test-funnel-session',
}));

vi.mock('../components/ChatBubble', () => ({ default: () => null }));
vi.mock('../components/StartPage', () => ({ default: () => <div>StartPageMock</div> }));
vi.mock('../components/Footer', () => ({ default: () => null }));

import App from '../App';
import AdminDashboard from '../components/AdminDashboard';
import { useStore } from '../store';

function makeChain(resolved: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'order', 'limit', 'insert', 'update']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(resolved);
  chain.single = vi.fn().mockResolvedValue(resolved);
  chain.then = (resolve: (v: unknown) => void) => Promise.resolve(resolved).then(resolve);
  return chain;
}

describe('RC5 Presence Lifecycle & Admin Per-User Online Status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    channelNames.length = 0;
    localStorage.clear();
    sessionStorage.clear();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });

    fromMock.mockImplementation(() => makeChain({ data: [], error: null }));
    rpcMock.mockResolvedValue({ data: null, error: null });
    getSessionMock.mockResolvedValue({
      data: { session: { access_token: 'jwt-test-token' } },
    });

    useStore.setState((s) => ({
      ...s,
      isDemoMode: false,
      presenceSessions: [],
      initCloud: vi.fn(),
      state: { ...s.state, paywallActive: false, stripeStatus: 'active' },
    }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('non-admin user NEVER subscribes to shared presence reads, updates active/idle/abandoned/offline/re-active lifecycle, and sends keepalive remove on pagehide', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('VITE_SUPABASE_URL', 'https://isolated.supabase.local');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-test');

    useAuthMock.mockReturnValue({
      user: { id: 'u-regular', email: 'regular@example.com' },
      session: { access_token: 'jwt-regular' },
      householdId: 'hh-1',
      setupStatus: 'subscriber',
      loading: false,
      authStatus: 'ready',
      profileError: null,
      isRetryingProfile: false,
      retryAuthBootstrap: vi.fn(),
      isRecoveringPassword: false,
      isAdmin: false,
      isChatAgent: false,
      tosAccepted: true,
      isNewlyConfirmed: false,
      setIsNewlyConfirmed: vi.fn(),
      profileLoaded: true,
    });

    const { unmount } = render(<App />);

    // 1. Initial mount writes own active presence via upsert_user_presence
    expect(rpcMock).toHaveBeenCalledWith(
      'upsert_user_presence',
      expect.objectContaining({ p_page: '/', p_status: 'active' })
    );
    // Security: Non-admin MUST NOT open live-presence or admin-presence-watch channels or call admin_get_live_presence!
    expect(channelNames).not.toContain('live-presence');
    expect(channelNames).not.toContain('admin-presence-watch');
    expect(rpcMock).not.toHaveBeenCalledWith('admin_get_live_presence');

    // 2. Background tab / mobile PWA hidden -> immediately transitions to 'idle'
    rpcMock.mockClear();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'upsert_user_presence',
      expect.objectContaining({ p_status: 'idle' })
    );

    // While hidden, 60s heartbeat MUST NOT keep refreshing presence forever
    rpcMock.mockClear();
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(rpcMock).not.toHaveBeenCalledWith('upsert_user_presence', expect.anything());

    // 3. Returning to foreground / PWA pageshow -> immediately returns to 'active'
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'upsert_user_presence',
      expect.objectContaining({ p_status: 'active' })
    );

    // 4. Open abandoned desktop tab: after 3 min without interaction -> 'idle'
    rpcMock.mockClear();
    act(() => {
      vi.advanceTimersByTime(3 * 60_000);
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'upsert_user_presence',
      expect.objectContaining({ p_status: 'idle' })
    );

    // 5. After 15 min total without interaction -> remove_user_presence and ZERO further heartbeats
    rpcMock.mockClear();
    act(() => {
      vi.advanceTimersByTime(12 * 60_000);
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'remove_user_presence',
      expect.objectContaining({ p_session_id: expect.any(String) })
    );
    rpcMock.mockClear();
    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    expect(rpcMock).not.toHaveBeenCalledWith('upsert_user_presence', expect.anything());

    // 6. New user interaction wakes abandoned tab back to 'active' automatically!
    act(() => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'upsert_user_presence',
      expect.objectContaining({ p_status: 'active' })
    );

    // 7. Network drop (offline) -> pauses writes; reconnect (online) -> restores 'active' immediately
    rpcMock.mockClear();
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('offline'));
      vi.advanceTimersByTime(60_000);
    });
    expect(rpcMock).not.toHaveBeenCalledWith('upsert_user_presence', expect.anything());

    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'upsert_user_presence',
      expect.objectContaining({ p_status: 'active' })
    );

    // 8. Tab/browser close (pagehide) sends authenticated keepalive remove_user_presence
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://isolated.supabase.local/rest/v1/rpc/remove_user_presence',
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
        headers: expect.objectContaining({
          Authorization: 'Bearer jwt-regular',
          apikey: 'anon-key-test',
        }),
      })
    );

    // 9. Resuming from bfcache (pageshow) re-registers presence, and unmount cleans up via remove_user_presence
    rpcMock.mockClear();
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(rpcMock).toHaveBeenCalledWith(
      'upsert_user_presence',
      expect.objectContaining({ p_status: 'active' })
    );

    rpcMock.mockClear();
    unmount();
    expect(rpcMock).toHaveBeenCalledWith(
      'remove_user_presence',
      expect.objectContaining({ p_session_id: expect.any(String) })
    );
  });

  it('AdminDashboard shows per-user Online/Inaktiv/Offline status with system area, last active, last sign-in, honest delay disclaimer, and preserves Live Traffic stats', async () => {
    const nowIso = new Date().toISOString();
    const fourMinAgoIso = new Date(Date.now() - 4 * 60_000).toISOString();
    const fiveMinAgoIso = new Date(Date.now() - 5 * 60_000).toISOString();

    useAuthMock.mockReturnValue({
      user: { id: 'admin-1', email: 'apersson508@gmail.com' },
      session: { access_token: 'jwt-admin' },
      isAdmin: true,
      authStatus: 'ready',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ configured: true }),
      })
    );

    rpcMock.mockImplementation(async (fn: string) => {
      if (fn === 'admin_get_all_users') {
        return {
          data: [
            {
              id: 'u-online',
              email: 'aktiv@test.se',
              created_at: '2026-01-01T10:00:00Z',
              last_sign_in_at: '2026-12-03T08:15:00Z',
              last_seen_at: nowIso,
              is_blocked: false,
              is_vip: false,
              is_admin: false,
              is_unconfirmed: false,
            },
            {
              id: 'u-idle',
              email: 'passiv@test.se',
              created_at: '2026-01-01T10:00:00Z',
              last_sign_in_at: '2026-12-03T08:15:00Z',
              last_seen_at: fourMinAgoIso,
              is_blocked: false,
              is_vip: false,
              is_admin: false,
              is_unconfirmed: false,
            },
            {
              id: 'u-offline',
              email: 'offline@test.se',
              created_at: '2026-01-01T10:00:00Z',
              last_sign_in_at: '2026-12-03T08:15:00Z',
              last_seen_at: '2026-12-20T14:30:00Z',
              is_blocked: false,
              is_vip: false,
              is_admin: false,
              is_unconfirmed: false,
            },
          ],
          error: null,
        };
      }
      if (fn === 'get_admin_stats') {
        return { data: [{ total_members: 3, active_households: 1, unconfirmed_users: 0 }], error: null };
      }
      if (fn === 'get_admin_funnel_stats') {
        return { data: [], error: null };
      }
      return { data: null, error: null };
    });

    useStore.setState((s) => ({
      ...s,
      presenceSessions: [
        {
          session_id: 's-1',
          user_id: 'u-online',
          role: 'user',
          page: '/month',
          page_label: 'Månadsvy',
          status: 'active',
          page_entered_at: nowIso,
          last_activity_at: nowIso,
          updated_at: nowIso,
        },
        {
          session_id: 's-2',
          user_id: 'u-idle',
          role: 'user',
          page: '/stats',
          page_label: 'Statistik',
          status: 'idle',
          page_entered_at: fourMinAgoIso,
          last_activity_at: fourMinAgoIso,
          updated_at: nowIso,
        },
        {
          // Stale session (5 min old updated_at) -> MUST render as Offline and NOT pollute Live Traffic!
          session_id: 's-stale',
          user_id: 'u-offline',
          role: 'user',
          page: '/privat',
          page_label: 'Privat',
          status: 'active',
          page_entered_at: fiveMinAgoIso,
          last_activity_at: fiveMinAgoIso,
          updated_at: fiveMinAgoIso,
        },
      ],
    }));

    render(<AdminDashboard />);

    // Open Användare tab
    fireEvent.click(screen.getByRole('button', { name: /Användare/i }));

    await waitFor(() => {
      expect(screen.getByText('aktiv@test.se')).toBeInTheDocument();
    });

    // Honest presence precision disclaimer shown
    expect(screen.getByTestId('presence-disclaimer')).toHaveTextContent(/uppskattad/i);

    // Per-user statuses
    expect(screen.getByTestId('presence-badge-u-online')).toHaveTextContent(/Online/i);
    expect(screen.getByTestId('presence-badge-u-online')).toHaveTextContent(/Månadsvy/);

    expect(screen.getByTestId('presence-badge-u-idle')).toHaveTextContent(/Inaktiv/i);
    expect(screen.getByTestId('presence-badge-u-idle')).toHaveTextContent(/Statistik/);

    expect(screen.getByTestId('presence-badge-u-offline')).toHaveTextContent(/Offline/i);

    // Both "Senast aktiv" and "Senast inloggad" shown separately for all 3 users
    expect(screen.getAllByText(/Senast aktiv:/i)).toHaveLength(3);
    expect(screen.getAllByText(/Senast inloggad:/i)).toHaveLength(3);

    // Open Trafik tab -> Live just nu excludes stale session (2 fresh sessions, 2 unique users)
    fireEvent.click(screen.getByRole('button', { name: /Trafik/i }));
    await waitFor(() => {
      expect(screen.getByText(/Live just nu/i)).toBeInTheDocument();
    });
    expect(screen.getByText('Månadsvy')).toBeInTheDocument();
    expect(screen.getByText('Statistik')).toBeInTheDocument();
    expect(screen.queryByText('Privat')).not.toBeInTheDocument();
  });
});
