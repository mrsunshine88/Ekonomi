// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import React from 'react';

const mockGetSession = vi.fn();
const mockSignOut = vi.fn();
const mockFrom = vi.fn();

vi.mock('../supabase', () => ({
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      signOut: (...args: unknown[]) => mockSignOut(...args),
    },
    from: (...args: unknown[]) => mockFrom(...args),
    channel: vi.fn(() => {
      const ch = { on: vi.fn(() => ch), subscribe: vi.fn(() => ch) };
      return ch;
    }),
    removeChannel: vi.fn(),
  },
}));

vi.mock('../hooks/useFunnelTracker', () => ({
  trackFunnelEvent: vi.fn(),
  getFunnelSessionId: () => 'funnel-client-session-123',
}));

describe('Etapp 2 – Klientbetalningar & Paywall-säkerhet (SE-060, SE-086, SE-103)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({
      data: { session: { access_token: 'synthetic-jwt', user: { email: 'u@example.test' } } },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('SE-060: PaywallModal döljer köpknappen helt när paywallActive === false', async () => {
    const { useStore } = await import('../store');
    useStore.setState((s) => ({
      ...s,
      householdId: '11111111-1111-4111-8111-111111111111',
      state: { ...s.state, paywallActive: false },
    }));

    const { default: PaywallModal } = await import('../components/PaywallModal');
    render(React.createElement(PaywallModal));

    expect(screen.queryByRole('button', { name: /köp abonnemang/i })).toBeNull();
    expect(screen.getByText(/helt gratis/i)).toBeTruthy();
  });

  it('SE-060 & SE-103: PaywallModal skickar funnelSessionId och nekar osäker/ogiltig redirect-URL utan krasch', async () => {
    const { useStore } = await import('../store');
    useStore.setState((s) => ({
      ...s,
      householdId: '11111111-1111-4111-8111-111111111111',
      state: { ...s.state, paywallActive: true },
    }));

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ url: 'https://evil-phishing.example/steal' }),
    } as Response);

    const { default: PaywallModal } = await import('../components/PaywallModal');
    render(React.createElement(PaywallModal));

    fireEvent.click(screen.getByRole('button', { name: /köp abonnemang/i }));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/create-checkout',
        expect.objectContaining({
          body: expect.stringContaining('funnel-client-session-123'),
        })
      );
      expect(screen.getByRole('alert')).toBeTruthy();
    });

    // Knappen ska inte fastna i loading efter fel
    expect((screen.getByRole('button', { name: /köp abonnemang/i }) as HTMLButtonElement).disabled).toBe(false);
    fetchSpy.mockRestore();
  });

  it('SE-086: loadCloud skriver inte över en befintlig VIP/active stripeStatus med free vid databasfel på households', async () => {
    const { useStore } = await import('../store');
    useStore.setState((s) => ({
      ...s,
      isCloudLoaded: false,
      householdId: '11111111-1111-4111-8111-111111111111',
      state: { ...s.state, stripeStatus: 'vip', paywallActive: true },
    }));

    mockFrom.mockImplementation((table: string) => {
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        gte: () => b,
        limit: () => b,
        single: async () => ({ data: null, error: null }),
        maybeSingle: async () => {
          if (table === 'households') {
            return { data: null, error: { message: 'Temporary DB timeout' } };
          }
          if (table === 'global_settings') {
            return { data: { value: 'true' }, error: null };
          }
          return { data: null, error: null };
        },
        then: (cb: (v: unknown) => unknown) => {
          if (table === 'accounts') {
            return Promise.resolve({ data: [{ id: 'acc-1', name: 'Gemensamt', type: 'shared' }], error: null }).then(cb);
          }
          return Promise.resolve({ data: [], error: null }).then(cb);
        },
      };
      return b;
    });

    await useStore.getState().initCloud('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    await waitFor(() => {
      expect(useStore.getState().isCloudLoaded).toBe(true);
    });

    // VIP-användare får ALDRIG låsas ute p.g.a. tillfälligt DB-fel på households
    expect(useStore.getState().state.stripeStatus).toBe('vip');
  });
});
