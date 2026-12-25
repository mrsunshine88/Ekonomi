// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import React from 'react';

const {
  useAuthMock,
  removeChannelMock,
  trackMock,
  presenceChannel,
} = vi.hoisted(() => {
  const trackMock = vi.fn();
  const removeChannelMock = vi.fn();
  const useAuthMock = vi.fn();
  const presenceChannel = {
    topic: 'realtime:live-presence',
    state: 'joined',
    on: vi.fn(),
    subscribe: vi.fn(),
    track: trackMock,
    unsubscribe: vi.fn(),
    presenceState: vi.fn(() => ({})),
  };
  presenceChannel.on.mockReturnValue(presenceChannel);
  presenceChannel.subscribe.mockImplementation((cb?: (status: string) => void) => {
    if (cb) cb('SUBSCRIBED');
    return presenceChannel;
  });
  return { useAuthMock, removeChannelMock, trackMock, presenceChannel };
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
      rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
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

describe('Stage 7 Presence Cleanup & TOKEN_REFRESHED Stability (SE-084)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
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

  it('SE-084: calls supabase.removeChannel on unmount (no leak) and keeps page_entered_at stable across TOKEN_REFRESHED (new user object ref, same user.id)', async () => {
    const baseAuth = {
      user: { id: 'u-1', email: 'user@example.com' },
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
    };
    useAuthMock.mockReturnValue(baseAuth);

    const { rerender, unmount } = render(<App />);

    const initialTrackCount = trackMock.mock.calls.length;
    expect(initialTrackCount).toBeGreaterThanOrEqual(1);

    // Simulate TOKEN_REFRESHED: brand new user object reference, identical user.id
    useAuthMock.mockReturnValue({
      ...baseAuth,
      user: { id: 'u-1', email: 'user@example.com' },
    });
    await act(async () => {
      rerender(<App />);
    });

    // Must NOT re-track or reset page_entered_at!
    expect(trackMock.mock.calls.length).toBe(initialTrackCount);

    // Unmount must call supabase.removeChannel(presenceChannel) rather than leaking via channel.unsubscribe()
    unmount();
    expect(removeChannelMock).toHaveBeenCalledWith(presenceChannel);
    expect(presenceChannel.unsubscribe).not.toHaveBeenCalled();
  });
});
