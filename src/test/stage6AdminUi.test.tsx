// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup, within } from '@testing-library/react';
import React from 'react';

const {
  rpcMock,
  fromMock,
  channelMock,
  removeChannelMock,
  getSessionMock,
  onAuthStateChangeMock,
  signUpMock,
  trackFunnelEventMock,
  subscribedTables,
  useAuthMock,
} = vi.hoisted(() => {
  const subscribedTables: string[] = [];
  const rpcMock = vi.fn();
  const fromMock = vi.fn();
  const removeChannelMock = vi.fn();
  const getSessionMock = vi.fn();
  const onAuthStateChangeMock = vi.fn();
  const signUpMock = vi.fn();
  const trackFunnelEventMock = vi.fn();
  const useAuthMock = vi.fn();

  const channelMock = vi.fn((name: string) => {
    const ch = {
      name,
      on: vi.fn((_event: string, filter: { table?: string }) => {
        if (filter?.table) subscribedTables.push(filter.table);
        return ch;
      }),
      subscribe: vi.fn((cb?: (status: string) => void) => {
        if (cb) cb('SUBSCRIBED');
        return ch;
      }),
    };
    return ch;
  });

  return {
    rpcMock,
    fromMock,
    channelMock,
    removeChannelMock,
    getSessionMock,
    onAuthStateChangeMock,
    signUpMock,
    trackFunnelEventMock,
    subscribedTables,
    useAuthMock,
  };
});

vi.mock('../supabase', () => ({
  supabase: {
    rpc: rpcMock,
    from: fromMock,
    channel: channelMock,
    removeChannel: removeChannelMock,
    auth: {
      getSession: getSessionMock,
      onAuthStateChange: onAuthStateChangeMock,
      signUp: signUpMock,
      signInWithPassword: vi.fn(),
      resetPasswordForEmail: vi.fn(),
    },
  },
}));

vi.mock('../hooks/useFunnelTracker', () => ({
  trackFunnelEvent: trackFunnelEventMock,
  getFunnelSessionId: () => 'test-funnel-session',
}));

vi.mock('../AuthContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../AuthContext')>();
  return {
    ...actual,
    useAuth: () => useAuthMock(),
  };
});

import AdminDashboard from '../components/AdminDashboard';
import AdminLearning from '../pages/AdminLearning';
import LoginScreen from '../components/Auth/LoginScreen';
import AuthModal from '../components/Auth/AuthModal';
import { AuthProvider } from '../AuthContext';
import { useStore } from '../store';

function makeChain(resolved: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  const methods = ['select', 'eq', 'neq', 'not', 'gte', 'lte', 'in', 'order', 'abortSignal', 'upsert'];
  for (const m of methods) {
    chain[m] = vi.fn(() => chain);
  }
  chain.single = vi.fn().mockResolvedValue(resolved);
  chain.maybeSingle = vi.fn().mockResolvedValue(resolved);
  chain.then = (resolve: (val: unknown) => void, reject?: (err: unknown) => void) =>
    Promise.resolve(resolved).then(resolve, reject);
  return chain;
}

describe('Stage 6 Admin Panel & Activity Tracking UI Tests', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    subscribedTables.length = 0;
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('fetch', fetchSpy);

    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({ active: false, reason: 'Saknar: STRIPE_WEBHOOK_SECRET' }),
    });

    getSessionMock.mockResolvedValue({
      data: { session: { access_token: 'admin-jwt-token', user: { id: 'admin-1', email: 'admin@example.com' } } },
    });

    useAuthMock.mockReturnValue({
      user: { id: 'admin-1', email: 'admin@example.com' },
      isAdmin: true,
      authStatus: 'ready',
      loading: false,
    });

    useStore.setState((s) => ({
      ...s,
      presenceSessions: [],
      state: { ...s.state, paywallActive: false },
    }));

    fromMock.mockImplementation((table: string) => {
      if (table === 'global_settings') {
        return makeChain({ data: [], error: null });
      }
      if (table === 'chat_sessions') {
        return makeChain({
          data: [
            {
              created_at: new Date(Date.now() - 135_000).toISOString(),
              ticket_type: 'chat',
              inbound_address: null,
              assigned_to: 'agent-1',
              updated_at: new Date().toISOString(),
            },
          ],
          error: null,
        });
      }
      if (table === 'agent_sessions') {
        return makeChain({
          data: [
            {
              agent_id: 'agent-1',
              status: 'available',
              updated_at: new Date(Date.now() - 65_000).toISOString(),
            },
          ],
          error: null,
        });
      }
      if (table === 'profiles') {
        // Simulate RLS hiding other users' profiles
        return makeChain({ data: [], error: null });
      }
      return makeChain({ data: [], error: null });
    });

    rpcMock.mockImplementation(async (name: string) => {
      if (name === 'admin_get_all_users') {
        return {
          data: [
            {
              id: 'user-blocked-1',
              email: 'blocked@example.com',
              created_at: '2026-01-01T10:00:00Z',
              last_sign_in_at: '2026-01-03T10:00:00Z',
              last_seen_at: '2026-03-10T15:30:00Z',
              is_blocked: true,
              is_vip: false,
              is_admin: false,
              chat_agent: false,
              handles_chat: true,
              handles_email: false,
              handles_info: false,
              prio_chat: 1,
              prio_email: 1,
              prio_info: 1,
              is_unconfirmed: false,
            },
            {
              id: 'agent-1',
              email: 'agent@example.com',
              created_at: '2026-01-01T10:00:00Z',
              last_sign_in_at: '2026-02-01T10:00:00Z',
              last_seen_at: '2026-03-10T16:00:00Z',
              is_blocked: false,
              is_vip: false,
              is_admin: false,
              chat_agent: true,
              handles_chat: true,
              handles_email: false,
              handles_info: false,
              prio_chat: 1,
              prio_email: 1,
              prio_info: 1,
              is_unconfirmed: false,
            },
          ],
          error: null,
        };
      }
      if (name === 'get_admin_stats') {
        return {
          data: [{ total_members: 2, active_households: 1, unconfirmed_users: 0 }],
          error: null,
        };
      }
      if (name === 'get_admin_funnel_stats') {
        return {
          data: [
            { event: 'page_view', unique_sessions: 1450 },
            { event: 'register_complete', unique_sessions: 88 },
          ],
          error: null,
        };
      }
      if (name === 'set_stripe_secrets') {
        return { data: { updated_keys: ['STRIPE_SECRET_KEY'] }, error: null };
      }
      if (name === 'admin_ban_user' || name === 'add_system_admin' || name === 'remove_system_admin') {
        return { data: 'Success', error: null };
      }
      if (name === 'touch_last_seen') {
        return { data: null, error: null };
      }
      return { data: null, error: null };
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('SE-090, SE-091, SE-096, SE-098: Users tab separates Senast aktiv & Senast inloggad, normalizes is_blocked, handles unlock, admin toggle, and empty search', async () => {
    render(<AdminDashboard />);

    fireEvent.click(screen.getByRole('button', { name: /Användare/i }));

    await waitFor(() => {
      expect(screen.getByText(/blocked@example\.com \(BLOCKERAD\)/)).toBeTruthy();
    });

    // Separate Senast aktiv and Senast inloggad lines
    expect(screen.getAllByText(/Senast aktiv:/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Senast inloggad:/i).length).toBeGreaterThanOrEqual(1);

    // Blocked user shows "Lås upp" and sends ban: false
    const unlockBtn = screen.getByRole('button', { name: /Lås upp/i });
    fireEvent.click(unlockBtn);
    fireEvent.click(screen.getByRole('button', { name: /Jag är säker/i }));

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('admin_ban_user', {
        target_user_id: 'user-blocked-1',
        ban: false,
      });
    });

    // Admin toggle calls add_system_admin (SE-096)
    const makeAdminBtns = screen.getAllByRole('button', { name: /Gör Admin/i });
    fireEvent.click(makeAdminBtns[0]);
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('add_system_admin', {
        target_email: 'blocked@example.com',
      });
    });

    // Empty search feedback (SE-098)
    const searchInput = screen.getByPlaceholderText(/Filtrera på e-post/i);
    fireEvent.change(searchInput, { target: { value: 'zzzz-finns-inte' } });
    expect(screen.getByText(/Inga användare matchade din sökning/i)).toBeTruthy();
  });

  it('SE-092, SE-095, SE-103: Stripe Vault button has visible text, validates prefixes, uses atomic set_stripe_secrets, checks errors, and sends Bearer auth to /api/check-stripe', async () => {
    render(<AdminDashboard />);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/check-stripe',
        expect.objectContaining({
          method: 'GET',
          headers: { Authorization: 'Bearer admin-jwt-token' },
        })
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /Inställningar/i }));

    // Stripe reason from /api/check-stripe displayed (SE-095)
    expect(screen.getByText(/Saknar: STRIPE_WEBHOOK_SECRET/)).toBeTruthy();

    // Visible button label (SE-092)
    const saveBtn = screen.getByRole('button', { name: /Spara Stripe-nycklar/i });
    expect(saveBtn).toBeTruthy();

    // Invalid prefix rejected client-side before RPC
    const inputs = screen.getAllByPlaceholderText(/Skriv över befintlig nyckel/i);
    fireEvent.change(inputs[0], { target: { value: 'pk_live_invalid' } });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByText(/måste börja med sk_live_ eller sk_test_/i)).toBeTruthy();
    });
    expect(rpcMock).not.toHaveBeenCalledWith('set_stripe_secrets', expect.anything());

    // Valid keys call single atomic set_stripe_secrets RPC; simulate server error -> must show error, never green toast
    rpcMock.mockImplementationOnce(async () => ({
      data: null,
      error: { message: 'Databasfel i transaktion' },
    }));
    fireEvent.change(inputs[0], { target: { value: 'sk_live_valid123' } });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('set_stripe_secrets', {
        p_secret_key: 'sk_live_valid123',
        p_webhook_secret: null,
        p_price_id: null,
      });
      expect(screen.getByText(/Databasfel i transaktion/i)).toBeTruthy();
    });
    expect(screen.queryByText(/kassavalvet/i)).toBeNull();
    expect(rpcMock).not.toHaveBeenCalledWith('set_admin_secret', expect.anything());
  });

  it('SE-093 & SE-094: Traffic tab uses get_admin_funnel_stats RPC (>1000 rows) and realtime listens to page_visits & demo_visits (never analytics)', async () => {
    render(<AdminDashboard />);

    await waitFor(() => {
      expect(subscribedTables).toContain('page_visits');
      expect(subscribedTables).toContain('demo_visits');
      expect(subscribedTables).not.toContain('analytics');
    });

    fireEvent.click(screen.getByRole('button', { name: /Trafik/i }));

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('get_admin_funnel_stats', { p_days: 30 });
      expect(screen.getByText('1450')).toBeTruthy();
      expect(screen.getByText('88')).toBeTruthy();
    });
    // Must not query raw funnel_events table directly
    expect(fromMock).not.toHaveBeenCalledWith('funnel_events');
  });

  it('SE-097: Support tab widgets resolve agent emails via admin_get_all_users, subscribe to agent_sessions, format wait time cleanly, and label Snittid (inkl. kö)', async () => {
    render(<AdminDashboard />);

    fireEvent.click(screen.getByRole('button', { name: /Kundservice/i }));

    await waitFor(() => {
      expect(subscribedTables).toContain('agent_sessions');
      expect(screen.getAllByText('agent@example.com').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('Snittid (inkl. kö)')).toBeTruthy();
    });

    // Never show "2:15 min" duplicate suffix
    expect(screen.queryByText(/längst \d+:\d+ min/i)).toBeNull();
    expect(screen.getByText(/längst \d+:\d{2}(?!\s*min)/i)).toBeTruthy();
  });

  it('SE-099: AdminLearning uses useAuth().isAdmin and distinguishes DB error from Åtkomst nekad', async () => {
    fromMock.mockImplementationOnce(() =>
      makeChain({ data: null, error: { message: 'Connection timeout' } })
    );

    render(<AdminLearning />);

    await waitFor(() => {
      expect(screen.getByText(/Connection timeout/i)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Försök igen/i })).toBeTruthy();
    });
    expect(screen.queryByText(/Åtkomst nekad/i)).toBeNull();

    // Non-admin user gets Åtkomst nekad
    cleanup();
    useAuthMock.mockReturnValue({
      user: { id: 'u1', email: 'regular@example.com' },
      isAdmin: false,
      authStatus: 'ready',
      loading: false,
    });
    render(<AdminLearning />);
    await waitFor(() => {
      expect(screen.getByText(/Åtkomst nekad/i)).toBeTruthy();
    });
  });

  it('SE-097: SupportAgentStatsWidget discards stale response when timeRange changes rapidly', async () => {
    let resolveFirst!: (val: { data: unknown; error: null }) => void;
    let callIdx = 0;

    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') {
        callIdx++;
        if (callIdx === 2) {
          // Slow "today" stats query in SupportAgentStatsWidget
          const pending = new Promise<{ data: unknown; error: null }>((res) => {
            resolveFirst = res;
          });
          const chain: Record<string, unknown> = {};
          for (const m of ['select', 'eq', 'neq', 'not', 'gte', 'lte', 'in', 'order']) {
            chain[m] = vi.fn(() => chain);
          }
          chain.then = (resolve: (val: unknown) => void, reject?: (err: unknown) => void) =>
            pending.then(resolve, reject);
          return chain;
        }
        // Fast "month" stats query
        return makeChain({
          data: [
            {
              created_at: new Date(Date.now() - 120_000).toISOString(),
              updated_at: new Date().toISOString(),
              assigned_to: 'agent-1',
              ticket_type: 'chat',
              inbound_address: null,
            },
            {
              created_at: new Date(Date.now() - 120_000).toISOString(),
              updated_at: new Date().toISOString(),
              assigned_to: 'agent-1',
              ticket_type: 'chat',
              inbound_address: null,
            },
          ],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    render(<AdminDashboard />);
    fireEvent.click(screen.getByRole('button', { name: /Kundservice/i }));

    await waitFor(() => {
      expect(screen.getByDisplayValue('Idag')).toBeTruthy();
    });

    // Switch immediately to 'month' before 'today' resolves
    fireEvent.change(screen.getByDisplayValue('Idag'), { target: { value: 'month' } });

    await waitFor(() => {
      const table = screen.getByRole('table');
      expect(within(table).getByText('2')).toBeTruthy();
    });

    // Now resolve the stale 'today' query with 99 rows -> MUST be ignored!
    await act(async () => {
      resolveFirst({
        data: Array.from({ length: 99 }, () => ({
          created_at: new Date(Date.now() - 60_000).toISOString(),
          updated_at: new Date().toISOString(),
          assigned_to: 'agent-1',
        })),
        error: null,
      });
      await Promise.resolve();
    });

    const statsTable = screen.getByRole('table');
    expect(within(statsTable).queryByText('99')).toBeNull();
    expect(within(statsTable).getByText('2')).toBeTruthy();
  });

  it('SE-093: LoginScreen tracks register_complete ONLY on real new signup, not on already-registered accounts', async () => {
    // 1. Existing user (identities: []) -> MUST NOT track register_complete
    signUpMock.mockResolvedValueOnce({
      data: { user: { id: 'u-existing', identities: [] }, session: null },
      error: null,
    });

    render(<LoginScreen />);
    fireEvent.click(screen.getByRole('button', { name: /Skapa gratis konto/i }));
    fireEvent.change(screen.getByPlaceholderText('namn@exempel.se'), {
      target: { value: 'existing@example.com' },
    });
    const pwInputs = screen.getAllByPlaceholderText('••••••••');
    fireEvent.change(pwInputs[0], { target: { value: 'secret123' } });
    fireEvent.change(pwInputs[1], { target: { value: 'secret123' } });
    fireEvent.submit(pwInputs[0].closest('form')!);

    await waitFor(() => {
      expect(signUpMock).toHaveBeenCalledTimes(1);
    });
    expect(trackFunnelEventMock).not.toHaveBeenCalledWith('register_complete', expect.anything());

    // 2. Real new user (non-empty identities) -> MUST track register_complete
    signUpMock.mockResolvedValueOnce({
      data: { user: { id: 'u-new', email: 'new@example.com', identities: [{ id: 'id-1' }] }, session: null },
      error: null,
    });
    fireEvent.change(screen.getByPlaceholderText('namn@exempel.se'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.submit(pwInputs[0].closest('form')!);

    await waitFor(() => {
      expect(trackFunnelEventMock).toHaveBeenCalledWith('register_complete', {
        source: 'login_screen',
      });
    });
  });

  it('SE-093: AuthModal tracks register_complete ONLY on real new signup', async () => {
    signUpMock.mockResolvedValueOnce({
      data: { user: { id: 'u-modal', email: 'modal@example.com', identities: [{ id: 'id-2' }] }, session: null },
      error: null,
    });

    render(<AuthModal />);
    fireEvent.change(screen.getByPlaceholderText('namn@exempel.se'), {
      target: { value: 'modal@example.com' },
    });
    const pwInputs = screen.getAllByPlaceholderText('••••••••');
    fireEvent.change(pwInputs[0], { target: { value: 'secret123' } });
    fireEvent.change(pwInputs[1], { target: { value: 'secret123' } });
    fireEvent.submit(pwInputs[0].closest('form')!);

    await waitFor(() => {
      expect(trackFunnelEventMock).toHaveBeenCalledWith('register_complete', {
        source: 'auth_modal',
      });
    });
  });

  it('SE-090: AuthContext tracks real continuous activity, ignores abandoned tabs, and resets on account switch', async () => {
    vi.useFakeTimers();
    let authCb: ((event: string, session: unknown) => void) | null = null;
    onAuthStateChangeMock.mockImplementation((cb: (event: string, session: unknown) => void) => {
      authCb = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });

    fromMock.mockImplementation(() =>
      makeChain({
        data: {
          household_id: 'hh-1',
          role: 'owner',
          tos_accepted: true,
          setup_status: 'subscriber',
          chat_agent: false,
        },
        error: null,
      })
    );
    rpcMock.mockImplementation((name: string) => {
      const res =
        name === 'is_user_admin'
          ? { data: false, error: null }
          : { data: null, error: null };
      const p = Promise.resolve(res) as Promise<typeof res> & {
        abortSignal: () => Promise<typeof res>;
      };
      p.abortSignal = () => p;
      return p;
    });

    render(
      <AuthProvider>
        <div>app</div>
      </AuthProvider>
    );

    // Emit INITIAL_SESSION for User A
    await act(async () => {
      authCb?.('INITIAL_SESSION', {
        access_token: 'tok-a',
        user: { id: 'user-A', email: 'a@example.com' },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Initial mount triggers 1 touch_last_seen ping
    const getTouchCalls = () => rpcMock.mock.calls.filter(([name]) => name === 'touch_last_seen').length;
    expect(getTouchCalls()).toBe(1);

    // Abandoned tab: advance 45 minutes with ZERO user interactions -> MUST NOT ping!
    await act(async () => {
      vi.advanceTimersByTime(45 * 60 * 1000);
      await Promise.resolve();
    });
    expect(getTouchCalls()).toBe(1);

    // Real user interaction during continuous session -> pings after >= 15 min
    await act(async () => {
      window.dispatchEvent(new Event('pointerdown'));
      vi.advanceTimersByTime(60 * 1000);
      await Promise.resolve();
    });
    expect(getTouchCalls()).toBe(2);

    // Switch account A -> B -> pings immediately for user B
    await act(async () => {
      authCb?.('SIGNED_IN', {
        access_token: 'tok-b',
        user: { id: 'user-B', email: 'b@example.com' },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getTouchCalls()).toBe(3);

    // Multi-tab throttle: another tab already pinged for user-B 1 minute ago -> visibilitychange does NOT ping
    localStorage.setItem('last_seen_ping_user-B', String(Date.now() - 60_000));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(getTouchCalls()).toBe(3);

    // Offline -> advance 20 min (genuinely stale in both memory & localStorage), visibilitychange does NOT ping while offline
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await act(async () => {
      vi.advanceTimersByTime(20 * 60 * 1000);
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(getTouchCalls()).toBe(3);

    // Back online (PWA resume) -> pings immediately!
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(getTouchCalls()).toBe(4);
  });

  it('SE-090 (Defect #2): AuthContext keeps in-memory 15-min throttle when localStorage throws', async () => {
    vi.useFakeTimers();
    let authCb: ((event: string, session: unknown) => void) | null = null;
    onAuthStateChangeMock.mockImplementation((cb: (event: string, session: unknown) => void) => {
      authCb = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });

    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError: storage blocked');
    });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    fromMock.mockImplementation(() =>
      makeChain({
        data: { household_id: 'hh-1', role: 'owner', tos_accepted: true, setup_status: 'subscriber', chat_agent: false },
        error: null,
      })
    );
    rpcMock.mockImplementation((name: string) => {
      const res = name === 'is_user_admin' ? { data: false, error: null } : { data: null, error: null };
      const p = Promise.resolve(res) as Promise<typeof res> & { abortSignal: () => Promise<typeof res> };
      p.abortSignal = () => p;
      return p;
    });

    try {
      render(
        <AuthProvider>
          <div>app</div>
        </AuthProvider>
      );

      await act(async () => {
        authCb?.('INITIAL_SESSION', {
          access_token: 'tok-mem',
          user: { id: 'user-mem', email: 'mem@example.com' },
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      const getTouchCalls = () => rpcMock.mock.calls.filter(([name]) => name === 'touch_last_seen').length;
      expect(getTouchCalls()).toBe(1);

      // Rapid scroll/keydown/pointerdown within 15 min MUST stay throttled via memoryLastPingMs!
      await act(async () => {
        for (let i = 0; i < 10; i++) {
          window.dispatchEvent(new Event('scroll'));
          window.dispatchEvent(new Event('keydown'));
          window.dispatchEvent(new Event('pointerdown'));
        }
        await Promise.resolve();
      });
      expect(getTouchCalls()).toBe(1);

      // After 16 min, real interaction triggers next ping
      await act(async () => {
        vi.advanceTimersByTime(16 * 60 * 1000);
        window.dispatchEvent(new Event('pointerdown'));
        await Promise.resolve();
      });
      expect(getTouchCalls()).toBe(2);
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it('SE-093 (Defect #3): Funnel period switch discards stale RPC responses and hides drop-off on error', async () => {
    let resolveSlow7d!: (val: { data: unknown; error: null }) => void;

    rpcMock.mockImplementation((name: string, args?: { p_days?: number | null }) => {
      if (name === 'get_admin_funnel_stats') {
        if (args?.p_days === 7) {
          return new Promise((res) => {
            resolveSlow7d = res;
          });
        }
        if (args?.p_days === null) {
          return Promise.resolve({ data: null, error: { message: 'Funnel RPC failed' } });
        }
        return Promise.resolve({
          data: [
            { event: 'page_view', unique_sessions: 100 },
            { event: 'demo_start', unique_sessions: 10 },
          ],
          error: null,
        });
      }
      if (name === 'admin_get_all_users') return Promise.resolve({ data: [], error: null });
      if (name === 'get_admin_stats') return Promise.resolve({ data: [{ total_members: 0, active_households: 0 }], error: null });
      return Promise.resolve({ data: null, error: null });
    });

    render(<AdminDashboard />);
    fireEvent.click(screen.getByRole('button', { name: /Trafik/i }));

    await waitFor(() => {
      expect(screen.getByText(/Störst drop-off/i)).toBeTruthy();
    });

    // Switch to 7d (wait 1 microtask so the slow RPC is actually in-flight), then switch to Totalt (errors)
    fireEvent.click(screen.getByRole('button', { name: '7 dagar' }));
    await waitFor(() => {
      expect(typeof resolveSlow7d).toBe('function');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Totalt' }));

    await waitFor(() => {
      expect(screen.getByText(/Funnel RPC failed/i)).toBeTruthy();
    });
    // Drop-off card MUST be hidden when funnelError is set!
    expect(screen.queryByText(/Störst drop-off/i)).toBeNull();

    // Now resolve the stale 7d request -> MUST NOT overwrite error state or resurrect stale counts
    await act(async () => {
      resolveSlow7d({
        data: [{ event: 'page_view', unique_sessions: 7777 }],
        error: null,
      });
      await Promise.resolve();
    });
    expect(screen.queryByText('7777')).toBeNull();
    expect(screen.getByText(/Funnel RPC failed/i)).toBeTruthy();
  });

  it('SE-099 (Defect #1): AdminLearning displays real PostgREST error message (never [object Object]) and hides empty card on loadError', async () => {
    // 1. Load error hides empty-state card
    fromMock.mockImplementationOnce(() =>
      makeChain({ data: null, error: { message: 'DB unreachable' } })
    );
    render(<AdminLearning />);
    await waitFor(() => {
      expect(screen.getByText(/DB unreachable/i)).toBeTruthy();
    });
    expect(screen.queryByText(/Inga kandidater just nu/i)).toBeNull();

    // 2. Approve RPC returns plain PostgREST error object -> displays actual message, NOT [object Object]
    cleanup();
    fromMock.mockImplementationOnce(() =>
      makeChain({
        data: [
          {
            normalized_name: 'TESTBOLAG',
            transaction_direction: 'OUT',
            category: 'BILL',
            household_count: 3,
            first_discovered_at: '2026-03-01T00:00:00Z',
          },
        ],
        error: null,
      })
    );
    rpcMock.mockImplementationOnce(async () => ({
      data: null,
      error: { message: 'RLS policy denied approve', code: '42501' },
    }));

    render(<AdminLearning />);
    await waitFor(() => {
      expect(screen.getByText('TESTBOLAG')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /OK/i }));
    fireEvent.click(screen.getByRole('button', { name: /Godkänn/i }));

    await waitFor(() => {
      expect(screen.getByText(/RLS policy denied approve/i)).toBeTruthy();
    });
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();
  });
});
