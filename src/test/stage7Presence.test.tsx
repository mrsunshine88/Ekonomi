// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import React from 'react';

const {
  useAuthMock,
  removeChannelMock,
  rpcMock,
  presenceChannel,
} = vi.hoisted(() => {
  const rpcMock = vi.fn();
  const removeChannelMock = vi.fn();
  const useAuthMock = vi.fn();
  const presenceChannel = {
    topic: 'realtime:admin-presence-watch',
    state: 'joined',
    on: vi.fn(),
    subscribe: vi.fn(),
    track: vi.fn(),
    unsubscribe: vi.fn(),
    presenceState: vi.fn(() => ({})),
  };
  presenceChannel.on.mockReturnValue(presenceChannel);
  presenceChannel.subscribe.mockImplementation((cb?: (status: string) => void) => {
    if (cb) cb('SUBSCRIBED');
    return presenceChannel;
  });
  return { useAuthMock, removeChannelMock, rpcMock, presenceChannel };
});

vi.mock('../AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

vi.mock('../supabase', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'insert', 'order', 'limit']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
  chain.single = vi.fn().mockResolvedValue({ data: null, error: null });
  chain.then = (resolve: (val: unknown) => void) => Promise.resolve({ data: [], error: null }).then(resolve);

  return {
    supabase: {
      from: vi.fn(() => chain),
      rpc: rpcMock,
      channel: vi.fn(() => presenceChannel),
      getChannels: vi.fn(() => [presenceChannel]),
      removeChannel: removeChannelMock,
      auth: {
        getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
        signOut: vi.fn().mockResolvedValue({ error: null }),
      },
    },
  };
});

vi.mock('../hooks/useFunnelTracker', () => ({
  trackFunnelEvent: vi.fn(),
  getFunnelSessionId: () => 'test-session',
}));

vi.mock('../components/ChatBubble', () => ({ default: () => null }));
vi.mock('../components/StartPage', () => ({ default: () => <div>StartPageMock</div> }));
vi.mock('../components/Footer', () => ({ default: () => null }));

import App from '../App';
import { useStore } from '../store';

describe('Stage 7 & RC5 Presence Cleanup & TOKEN_REFRESHED Stability (SE-084, SE-113)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    rpcMock.mockResolvedValue({ data: [], error: null });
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
  });

  it('SE-084 & SE-113: keeps presence stable across TOKEN_REFRESHED (new user ref, same user.id), cleans up session on unmount, and removes admin realtime channel via supabase.removeChannel', async () => {
    const baseAuth = {
      user: { id: 'admin-1', email: 'apersson508@gmail.com' },
      session: { access_token: 'tok-1' },
      householdId: 'hh-1',
      setupStatus: 'subscriber',
      loading: false,
      authStatus: 'ready',
      profileError: null,
      isRetryingProfile: false,
      retryAuthBootstrap: vi.fn(),
      isRecoveringPassword: false,
      isAdmin: true,
      isChatAgent: false,
      tosAccepted: true,
      isNewlyConfirmed: false,
      setIsNewlyConfirmed: vi.fn(),
      profileLoaded: true,
    };
    useAuthMock.mockReturnValue(baseAuth);

    const { rerender, unmount } = render(<App />);

    const initialUpsertCalls = rpcMock.mock.calls.filter(([fn]) => fn === 'upsert_user_presence').length;
    expect(initialUpsertCalls).toBe(1);

    // Simulate TOKEN_REFRESHED: brand new user & session object refs, identical user.id
    useAuthMock.mockReturnValue({
      ...baseAuth,
      user: { id: 'admin-1', email: 'apersson508@gmail.com' },
      session: { access_token: 'tok-2' },
    });
    await act(async () => {
      rerender(<App />);
    });

    // Must NOT re-upsert or churn channel on TOKEN_REFRESHED!
    const afterRefreshUpserts = rpcMock.mock.calls.filter(([fn]) => fn === 'upsert_user_presence').length;
    expect(afterRefreshUpserts).toBe(initialUpsertCalls);
    expect(removeChannelMock).not.toHaveBeenCalled();

    // Unmount must call remove_user_presence AND supabase.removeChannel(presenceChannel)
    unmount();
    expect(rpcMock).toHaveBeenCalledWith(
      'remove_user_presence',
      expect.objectContaining({ p_session_id: expect.any(String) })
    );
    expect(removeChannelMock).toHaveBeenCalledWith(presenceChannel);
    expect(presenceChannel.unsubscribe).not.toHaveBeenCalled();
  });
});
