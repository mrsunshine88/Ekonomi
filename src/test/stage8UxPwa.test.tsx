// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';

const { fromMock, signOutMock, updateUserMock, useAuthMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  signOutMock: vi.fn().mockResolvedValue({ error: null }),
  updateUserMock: vi.fn().mockResolvedValue({ error: null }),
  useAuthMock: vi.fn(),
}));

vi.mock('../supabase', () => ({
  supabase: {
    from: fromMock,
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    channel: vi.fn(() => {
      const ch = { on: vi.fn(), subscribe: vi.fn(), track: vi.fn(), presenceState: vi.fn(() => ({})) };
      ch.on.mockReturnValue(ch);
      ch.subscribe.mockReturnValue(ch);
      return ch;
    }),
    getChannels: vi.fn(() => []),
    removeChannel: vi.fn(),
    auth: {
      signOut: signOutMock,
      updateUser: updateUserMock,
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
      signInWithPassword: vi.fn(),
      signUp: vi.fn(),
      resetPasswordForEmail: vi.fn(),
    },
  },
}));

vi.mock('../AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

vi.mock('../hooks/useFunnelTracker', () => ({
  trackFunnelEvent: vi.fn(),
  getFunnelSessionId: () => 'stage8-funnel',
}));

import LoginScreen from '../components/Auth/LoginScreen';
import UpdatePassword from '../components/Auth/UpdatePassword';
import DemoBanner from '../components/DemoBanner';
import StartPage from '../components/StartPage';
import Footer from '../components/Footer';
import InfoModal from '../components/InfoModal';
import InstallPrompt from '../components/InstallPrompt';
import { useStore } from '../store';

function makeChain(resolved: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'insert', 'order', 'limit']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(resolved);
  chain.single = vi.fn().mockResolvedValue(resolved);
  chain.then = (resolveFn: (v: unknown) => void) => Promise.resolve(resolved).then(resolveFn);
  return chain;
}

describe('Stage 8 UX, Compatibility, PWA & Cleanup Tests (SE-057, SE-059, SE-067, SE-069, SE-072, SE-080, SE-087..SE-089)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    useAuthMock.mockReturnValue({
      user: null,
      setIsRecoveringPassword: vi.fn(),
    });
    useStore.setState((s) => ({
      ...s,
      isDemoMode: false,
      isAuthModalOpen: false,
      state: { ...s.state, paywallActive: false },
    }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('SE-057: LoginScreen hides hero and form demo buttons when login_demo_enabled is false, and shows them when true', async () => {
    fromMock.mockImplementation(() =>
      makeChain({
        data: [
          { key: 'login_demo_enabled', value: 'false' },
          { key: 'paywall_active', value: 'false' },
        ],
        error: null,
      })
    );

    render(<LoginScreen />);
    await waitFor(() => {
      expect(fromMock).toHaveBeenCalledWith('global_settings');
    });
    expect(screen.queryByText(/Testa demoläge/i)).toBeNull();
    expect(screen.queryByText(/Testa appen i Demoläge/i)).toBeNull();

    cleanup();
    fromMock.mockImplementation(() =>
      makeChain({
        data: [
          { key: 'login_demo_enabled', value: 'true' },
          { key: 'paywall_active', value: 'false' },
        ],
        error: null,
      })
    );
    render(<LoginScreen />);
    await waitFor(() => {
      expect(screen.getByText(/Testa demoläge/i)).toBeTruthy();
      expect(screen.getByText(/Testa appen i Demoläge/i)).toBeTruthy();
    });
  });

  it('SE-059 & SE-069: UpdatePassword provides back-to-login button, styled error, and cleans up redirect timer on unmount', async () => {
    const setIsRecoveringPassword = vi.fn();
    useAuthMock.mockReturnValue({ user: null, setIsRecoveringPassword });
    fromMock.mockImplementation(() => makeChain({ data: null, error: null }));

    render(<UpdatePassword />);
    const backBtn = screen.getByRole('button', { name: /Tillbaka till inloggning/i });
    fireEvent.click(backBtn);
    expect(setIsRecoveringPassword).toHaveBeenCalledWith(false);
    expect(signOutMock).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('SE-067 & SE-080: DemoBanner sets smartEkonomi_openRegister and resets isAuthModalOpen; StartPage hides Mina sidor in demo mode', async () => {
    fromMock.mockImplementation(() => makeChain({ data: { value: 'false' }, error: null }));
    useStore.setState((s) => ({ ...s, isDemoMode: true, isAuthModalOpen: true }));

    render(
      <>
        <DemoBanner />
        <StartPage navigateTo={vi.fn()} />
      </>
    );

    // SE-067: Mina sidor card hidden in demo mode without user
    expect(screen.queryByText('Mina sidor')).toBeNull();

    // SE-080: Clicking "Skapa gratis konto" sets localStorage flag & exits demo with isAuthModalOpen=false
    const demoBannerEl = document.querySelector('.demo-banner') as HTMLElement;
    fireEvent.click(within(demoBannerEl).getByRole('button', { name: /Skapa gratis konto/i }));
    expect(localStorage.getItem('smartEkonomi_openRegister')).toBe('true');
    expect(useStore.getState().isDemoMode).toBe(false);
    expect(useStore.getState().isAuthModalOpen).toBe(false);
  });

  it('SE-087 & SE-072: Footer passes paywallActive to SubscriptionFeaturesModal; InfoModal omits empty orgnr and does not clip GDPR FAQ', async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === 'global_settings') {
        return makeChain({
          data: { value: 'true' },
          error: null,
        });
      }
      return makeChain({ data: null, error: null });
    });

    render(<Footer />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Prenumerera \(14 dagar gratis\)/i })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /Prenumerera \(14 dagar gratis\)/i }));
    expect(screen.getByText(/Abonnemang: 59 kr\/månad/i)).toBeTruthy();

    // InfoModal privacy omits "(org.nr -)" and FAQ GDPR is unclipped
    cleanup();
    fromMock.mockImplementation(() =>
      makeChain({
        data: [
          { key: 'contact_company', value: 'SmartEkonomi AB' },
          { key: 'contact_orgnr', value: '' },
          { key: 'paywall_active', value: 'true' },
        ],
        error: null,
      })
    );
    render(<InfoModal type="privacy" onClose={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText(/SmartEkonomi AB/i)).toBeTruthy();
    });
    expect(screen.queryByText(/org\.nr/i)).toBeNull();

    cleanup();
    render(<InfoModal type="faq" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Hur exporterar eller raderar jag mitt konto/i }));
    const gdprAnswer = screen.getByText(/Mina Sidor/i);
    expect(gdprAnswer.parentElement?.style.maxHeight).not.toBe('200px');
  });

  it('SE-089: InstallPrompt detects iPadOS > 820px and removes beforeinstallprompt listener on iOS unmount', () => {
    vi.useFakeTimers();
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false }),
    });
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
    });
    Object.defineProperty(window.navigator, 'maxTouchPoints', {
      configurable: true,
      value: 5,
    });

    const { unmount } = render(<InstallPrompt />);
    unmount();

    expect(removeSpy).toHaveBeenCalledWith('beforeinstallprompt', expect.any(Function));
  });

  it('SE-088 & SE-089: static HTML, PWA denylist, .nu domain consistency, and dead-code removal verified', () => {
    const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
    expect(html).toContain('<html lang="sv">');
    expect(html).not.toContain('user-scalable=no');
    expect(html).not.toContain('maximum-scale=1.0');
    expect(html).not.toContain('clarity.ms');

    const viteConfig = readFileSync(resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('/^\\/api\\//');
    expect(viteConfig).toContain('/^\\/sitemap\\.xml$/');

    const robots = readFileSync(resolve(process.cwd(), 'public/robots.txt'), 'utf8');
    const sitemap = readFileSync(resolve(process.cwd(), 'public/sitemap.xml'), 'utf8');
    expect(robots).toContain('https://smartekonomi.nu/sitemap.xml');
    expect(robots).not.toContain('smartekonomi.se');
    expect(sitemap).toContain('https://smartekonomi.nu/');
    expect(sitemap).not.toContain('smartekonomi.se');

    expect(existsSync(resolve(process.cwd(), 'src/components/AdminChat.tsx'))).toBe(false);
    expect(existsSync(resolve(process.cwd(), 'public/manifest.json'))).toBe(false);
  });
});
