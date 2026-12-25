// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import React from 'react';

type AuthCallback = (event: string, session: unknown) => void;
let capturedAuthCallback: AuthCallback | null = null;
const mockProfilesUpdateResult = vi.fn();

vi.mock('../supabase', () => ({
  supabase: {
    auth: {
      onAuthStateChange: vi.fn((cb: AuthCallback) => {
        capturedAuthCallback = cb;
        return {
          data: {
            subscription: {
              unsubscribe: vi.fn(),
            },
          },
        };
      }),
    },
    from: vi.fn((table: string) => {
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              abortSignal: () => ({
                single: async () => ({
                  data: {
                    household_id: '11111111-1111-4111-8111-111111111111',
                    role: 'owner',
                    tos_accepted: false,
                    setup_status: 'subscriber',
                    chat_agent: false,
                  },
                  error: null,
                }),
              }),
            }),
          }),
          update: () => ({
            eq: () => ({
              abortSignal: () => mockProfilesUpdateResult(),
            }),
          }),
        };
      }
      return {
        select: () => Promise.resolve({ data: [], error: null }),
      };
    }),
    rpc: vi.fn(() => ({
      abortSignal: async () => ({ data: false, error: null }),
    })),
    channel: vi.fn(() => {
      const ch = {
        on: vi.fn(() => ch),
        subscribe: vi.fn((cb?: (s: string) => void) => {
          cb?.('SUBSCRIBED');
          return ch;
        }),
      };
      return ch;
    }),
    removeChannel: vi.fn(),
  },
}));

describe('SE-056: AuthProvider.acceptTos() rullar tillbaka / håller tosAccepted=false vid DB-fel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedAuthCallback = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('stänger inte TermsModal vid DB-fel, visar felmeddelande och lyckas på nästa försök (retry)', async () => {
    const { AuthProvider } = await import('../AuthContext');
    const { default: TermsModal } = await import('../components/TermsModal');

    render(React.createElement(AuthProvider, null, React.createElement(TermsModal)));

    // Simulera Supabase INITIAL_SESSION för inloggad användare utan godkända villkor
    capturedAuthCallback?.('INITIAL_SESSION', {
      access_token: 'synthetic-jwt',
      user: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'user@example.test' },
    });

    // TermsModal ska synas
    const checkboxes = await screen.findAllByRole('checkbox');
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);

    // Försök 1: databasen returnerar fel -> modalen MÅSTE förbli öppen och visa felmeddelande
    mockProfilesUpdateResult.mockResolvedValueOnce({ error: { message: 'DB 500 error' } });
    fireEvent.click(screen.getByRole('button', { name: /jag godkänner/i }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/kunde inte spara ditt godkännande/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /jag godkänner/i })).toBeTruthy();

    // Försök 2 (retry): databasen lyckas -> modalen stängs
    mockProfilesUpdateResult.mockResolvedValueOnce({ error: null });
    fireEvent.click(screen.getByRole('button', { name: /jag godkänner/i }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /jag godkänner/i })).toBeNull();
    });
  });
});
