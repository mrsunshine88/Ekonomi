// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import App from '../App';
import { useStore } from '../store';
import { createBaseFixture } from '../engine/testFixtures';

let mockAuthState = {
  user: null as { id: string; email: string } | null,
  householdId: null as string | null,
  setupStatus: 'completed',
  loading: false,
  authStatus: 'ready' as const,
  profileError: null,
  isRetryingProfile: false,
  retryAuthBootstrap: vi.fn(),
  isRecoveringPassword: false,
  isAdmin: false,
  isChatAgent: false,
  tosAccepted: true,
  isNewlyConfirmed: false,
  setIsNewlyConfirmed: vi.fn(),
  profileLoaded: true
};

vi.mock('../AuthContext', () => ({
  useAuth: () => mockAuthState
}));

vi.mock('../supabase', () => {
  const channelMock = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn(() => channelMock),
    track: vi.fn(),
    unsubscribe: vi.fn()
  };
  return {
    supabase: {
      auth: {
        getSession: vi.fn(async () => ({ data: { session: null } }))
      },
      rpc: vi.fn(() => Promise.resolve({ data: null, error: null })),
      from: vi.fn(() => ({
        insert: vi.fn(() => Promise.resolve({ error: null })),
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        lte: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(() => Promise.resolve({ data: null, error: null })),
        single: vi.fn(() => Promise.resolve({ data: null, error: null }))
      })),
      channel: vi.fn(() => channelMock),
      getChannels: vi.fn(() => []),
      removeChannel: vi.fn()
    }
  };
});

vi.mock('../components/MonthView', () => ({ default: ({ currentMonth }: { currentMonth: string }) => <div data-testid="month-view">{currentMonth}</div> }));
vi.mock('../components/Summary', () => ({ default: () => <div /> }));
vi.mock('../components/ChatBubble', () => ({ default: () => null }));
vi.mock('../components/Footer', () => ({ default: () => null }));

describe('SE-085: App.tsx loadedYears resets on demo -> authenticated transition', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/month');
    localStorage.setItem('smartEkonomi_currentView', 'month');
  });

  it('navigating to previous year in demo mode does NOT prevent loadYear from running after real login', async () => {
    const loadYearSpy = vi.fn(async () => true);
    const initCloudSpy = vi.fn();

    mockAuthState = {
      ...mockAuthState,
      user: null,
      householdId: null,
      profileLoaded: true
    };
    useStore.setState({
      isDemoMode: true,
      householdId: null,
      userId: null,
      state: createBaseFixture(),
      loadYear: loadYearSpy,
      initCloud: initCloudSpy
    });

    const { rerender } = render(<App />);
    // Navigate back 12 months while in demo mode -> previous year
    const prevBtn = screen.getByRole('button', { name: /←/i });
    for (let i = 0; i < 12; i++) {
      fireEvent.click(prevBtn);
    }

    const prevYear = String(new Date().getFullYear() - 1);
    expect(screen.getByTestId('month-view').textContent).toMatch(new RegExp(`^${prevYear}-`));
    // Demo mode must NOT call loadYear (and must NOT poison loadedYears!)
    expect(loadYearSpy).not.toHaveBeenCalled();

    // Now user signs in as real user with a real householdId
    mockAuthState = {
      ...mockAuthState,
      user: { id: 'user_real', email: 'real@example.test' },
      householdId: 'hh_real',
      profileLoaded: true
    };
    useStore.setState({
      isDemoMode: false,
      householdId: 'hh_real',
      userId: 'user_real',
      state: createBaseFixture(),
      loadYear: loadYearSpy,
      initCloud: initCloudSpy
    });

    rerender(<App />);
    await waitFor(() => {
      expect(loadYearSpy).toHaveBeenCalledWith(prevYear);
    });
  });
});
