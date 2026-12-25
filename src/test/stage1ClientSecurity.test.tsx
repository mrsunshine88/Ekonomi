// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ExcelJS from 'exceljs';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import React from 'react';

// Capture exported blobs from file-saver
let lastSavedBlob: Blob | null = null;
vi.mock('file-saver', () => ({
  saveAs: vi.fn((blob: Blob) => {
    lastSavedBlob = blob;
  }),
}));

// Flexible Supabase mock for ChatBubble, TermsModal, LoginScreen, AuthModal, MyPages
const mockRemoveChannel = vi.fn();
const mockChannelOn = vi.fn();
const mockChannelSubscribe = vi.fn();
const mockChannel = vi.fn();
const mockFrom = vi.fn();
const mockSignUp = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockResetPasswordForEmail = vi.fn();
const mockGetSession = vi.fn();

vi.mock('../supabase', () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
    channel: (...args: unknown[]) => mockChannel(...args),
    removeChannel: (...args: unknown[]) => mockRemoveChannel(...args),
    auth: {
      signUp: (...args: unknown[]) => mockSignUp(...args),
      signInWithPassword: (...args: unknown[]) => mockSignInWithPassword(...args),
      resetPasswordForEmail: (...args: unknown[]) => mockResetPasswordForEmail(...args),
      getSession: (...args: unknown[]) => mockGetSession(...args),
    },
  },
}));

// Mock AuthContext with switchable state for ChatBubble / TermsModal / MyPages
const mockAuthState: {
  user: { id: string; email: string } | null;
  tosAccepted: boolean;
  acceptTos: ReturnType<typeof vi.fn>;
  householdId: string | null;
  role: 'owner' | 'member' | null;
  refreshHousehold: ReturnType<typeof vi.fn>;
} = {
  user: null,
  tosAccepted: false,
  acceptTos: vi.fn(),
  householdId: '11111111-1111-4111-8111-111111111111',
  role: 'owner',
  refreshHousehold: vi.fn(),
};

vi.mock('../AuthContext', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('../hooks/useFunnelTracker', () => ({
  trackFunnelEvent: vi.fn(),
  getFunnelSessionId: () => 'stage1-test-funnel-session',
}));

describe('Etapp 1 – Klient- & Integritetssäkerhet (SE-088, SE-038, SE-073, SE-056, SE-068)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lastSavedBlob = null;
    localStorage.clear();

    const chObj = {
      on: mockChannelOn,
      subscribe: mockChannelSubscribe,
    };
    mockChannelOn.mockReturnValue(chObj);
    mockChannelSubscribe.mockReturnValue(chObj);
    mockChannel.mockReturnValue(chObj);
  });

  afterEach(() => {
    cleanup();
  });

  describe('SE-088: Microsoft Clarity helt borttagen ur index.html', () => {
    it('innehåller inga referenser till clarity.ms eller Clarity-tagg i index.html', () => {
      const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf-8');
      expect(html.toLowerCase()).not.toContain('clarity.ms');
      expect(html).not.toContain('x8gc3z5r1r');
      expect(html.toLowerCase()).not.toContain('microsoft clarity');
    });
  });

  describe('SE-038: GDPR-export får aldrig inkludera auth-tokens ur localStorage', () => {
    it('MyPages GDPR-export exkluderar sb-*-auth-token och alla JWT/refresh_token ur genererad .xlsx', async () => {
      localStorage.setItem(
        'sb-isolated-auth-token',
        JSON.stringify({
          access_token: 'eyJhbGciOiJIUzI1NiJ9.SECRET_ACCESS_TOKEN_PAYLOAD.sig',
          refresh_token: 'SECRET_REFRESH_TOKEN_VALUE_999',
        })
      );
      localStorage.setItem('myPagesActiveTab', 'profile');

      mockAuthState.user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'usera@example.test' };
      mockFrom.mockImplementation(() => {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          order: () => Promise.resolve({ data: [], error: null }),
          maybeSingle: () => Promise.resolve({ data: { id: mockAuthState.user?.id, email: 'usera@example.test' }, error: null }),
          then: (cb: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(cb),
        };
        return b;
      });

      const { default: MyPages } = await import('../components/MyPages');
      render(React.createElement(MyPages));

      const exportBtn = await screen.findByRole('button', { name: /exportera all min data/i });
      fireEvent.click(exportBtn);

      await waitFor(() => {
        expect(lastSavedBlob).not.toBeNull();
      });

      const arrayBuffer = await lastSavedBlob!.arrayBuffer();
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(arrayBuffer);

      let fullWorkbookText = '';
      wb.eachSheet((sheet) => {
        sheet.eachRow((row) => {
          row.eachCell((cell) => {
            fullWorkbookText += String(cell.value ?? '') + '\n';
          });
        });
      });

      expect(fullWorkbookText).not.toContain('SECRET_ACCESS_TOKEN_PAYLOAD');
      expect(fullWorkbookText).not.toContain('SECRET_REFRESH_TOKEN_VALUE_999');
      expect(fullWorkbookText).not.toContain('sb-isolated-auth-token');
      expect(fullWorkbookText).toContain('myPagesActiveTab');
    });
  });

  describe('SE-073: ChatBubble rensar all chattdata vid utloggning och kontobyte A -> B', () => {
    it('visar aldrig User A:s chattmeddelanden för User B efter kontobyte', async () => {
      const USER_A = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'a@example.test' };
      const USER_B = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'b@example.test' };
      const SECRET_MSG = 'Hemlig ekonomisk fråga enbart för User A';

      mockAuthState.user = USER_A;

      mockFrom.mockImplementation((table: string) => {
        if (table === 'global_settings') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            single: async () => ({ data: { value: 'true' }, error: null }),
          };
          return b;
        }
        if (table === 'chat_sessions') {
          let filteredUserId: string | null = null;
          const b: Record<string, unknown> = {
            select: () => b,
            in: () => b,
            order: () => b,
            limit: () => b,
            eq: (col: string, val: string) => {
              if (col === 'user_id') filteredUserId = val;
              return b;
            },
            maybeSingle: async () => {
              if (filteredUserId === USER_A.id) {
                return { data: { id: 'sess-user-a', status: 'active' }, error: null };
              }
              return { data: null, error: null };
            },
          };
          return b;
        }
        if (table === 'chat_messages') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            order: async () => ({
              data: [{ id: 'msg-a-1', session_id: 'sess-user-a', sender_type: 'user', message: SECRET_MSG }],
              error: null,
            }),
          };
          return b;
        }
        return { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }) };
      });

      const { default: ChatBubble } = await import('../components/ChatBubble');
      const { rerender } = render(React.createElement(ChatBubble));

      // Öppna chattbubblan som User A och verifiera att User A:s meddelande laddas
      const bubbleBtn = await screen.findByRole('button', { name: '💬' });
      fireEvent.click(bubbleBtn);

      expect(await screen.findByText(SECRET_MSG)).toBeTruthy();

      // Byt nu användare till User B (som saknar aktiv session) utan sidomladdning
      mockChannel.mockClear();
      mockAuthState.user = USER_B;
      rerender(React.createElement(ChatBubble));

      await waitFor(() => {
        expect(screen.queryByText(SECRET_MSG)).toBeNull();
      });

      // Verifiera att ChatBubble ALDRIG återprenumererar på User A:s gamla sessionId under kontobytet
      const channelNamesAfterSwitch = mockChannel.mock.calls.map((c) => String(c[0]));
      expect(channelNamesAfterSwitch.some((name) => name.includes('sess-user-a'))).toBe(false);

      // Även om User B öppnar chattbubblan får 0 meddelanden från User A synas
      const bubbleBtnB = screen.queryByRole('button', { name: '💬' });
      if (bubbleBtnB) {
        fireEvent.click(bubbleBtnB);
      }
      expect(screen.queryByText(SECRET_MSG)).toBeNull();
      expect(mockRemoveChannel).toHaveBeenCalled();
    });

    it('läcker inte köplats från User A till väntande User B och återprenumererar inte på User A vid kontobyte (SE-073)', async () => {
      const USER_A = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'a@example.test' };
      const USER_B = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'b@example.test' };

      let resolveQueueCountA!: (val: { count: number; error: null }) => void;
      const queueCountPromiseA = new Promise<{ count: number; error: null }>((res) => {
        resolveQueueCountA = res;
      });
      // User B:s egen köfråga förblir pågående så en läckt setQueuePosition(5) från User A
      // skulle omedelbart rendera "Din köplats är 5." i User B:s väntande session!
      const pendingQueueCountPromiseB = new Promise<{ count: number; error: null }>(() => {});

      mockAuthState.user = USER_A;

      mockFrom.mockImplementation((table: string) => {
        if (table === 'global_settings') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            single: async () => ({ data: { value: 'true' }, error: null }),
          };
          return b;
        }
        if (table === 'chat_sessions') {
          let filteredUserId: string | null = null;
          let filteredSessionId: string | null = null;
          let isHeadCount = false;
          let ltCreatedAt: string | null = null;
          const b: Record<string, unknown> = {
            select: (_cols: string, opts?: { head?: boolean }) => {
              if (opts?.head) isHeadCount = true;
              return b;
            },
            in: () => b,
            order: () => b,
            limit: () => b,
            lt: (_col: string, val: string) => {
              ltCreatedAt = val;
              if (isHeadCount) {
                return ltCreatedAt === '2026-01-01T10:00:00Z' ? queueCountPromiseA : pendingQueueCountPromiseB;
              }
              return b;
            },
            eq: (col: string, val: string) => {
              if (col === 'user_id') filteredUserId = val;
              if (col === 'id') filteredSessionId = val;
              return b;
            },
            single: async () => ({
              data: {
                created_at: filteredSessionId === 'sess-waiting-a' ? '2026-01-01T10:00:00Z' : '2026-01-01T11:00:00Z',
              },
              error: null,
            }),
            maybeSingle: async () => {
              if (filteredUserId === USER_A.id) {
                return { data: { id: 'sess-waiting-a', status: 'waiting' }, error: null };
              }
              if (filteredUserId === USER_B.id) {
                return { data: { id: 'sess-waiting-b', status: 'waiting' }, error: null };
              }
              return { data: null, error: null };
            },
          };
          return b;
        }
        if (table === 'chat_messages') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            order: async () => ({ data: [], error: null }),
          };
          return b;
        }
        return { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }) };
      });

      const { default: ChatBubble } = await import('../components/ChatBubble');
      const { rerender } = render(React.createElement(ChatBubble));

      await waitFor(() => {
        expect(mockChannel.mock.calls.some((c) => String(c[0]).includes('sess-waiting-a'))).toBe(true);
      });

      // Byt användare A -> B (medan User A:s fetchQueue fortfarande är pågående)
      mockChannel.mockClear();
      mockAuthState.user = USER_B;
      rerender(React.createElement(ChatBubble));

      // Vänta tills User B:s egen 'waiting'-session är etablerad
      await waitFor(() => {
        expect(mockChannel.mock.calls.some((c) => String(c[0]).includes('sess-waiting-b'))).toBe(true);
      });

      // Verifiera att ingen ny kanal skapades för User A:s sess-waiting-a under kontobytet
      expect(mockChannel.mock.calls.some((c) => String(c[0]).includes('sess-waiting-a'))).toBe(false);

      // Öppna User B:s väntande chatt och lös upp User A:s gamla kö-query (count=4 -> plats 5)
      const bubbleBtnB = await screen.findByRole('button', { name: '💬' });
      fireEvent.click(bubbleBtnB);
      resolveQueueCountA({ count: 4, error: null });
      await new Promise((r) => setTimeout(r, 30));

      // Om skyddet i fetchQueue saknats skulle User B (som har status === 'waiting') visa "Din köplats är 5."
      expect(screen.queryByText(/din köplats är 5/i)).toBeNull();
    });

    it('återprenumererar inte på User A:s aktiva session vid direkt utloggning USER_A -> null trots visitor_session_id (SE-073)', async () => {
      const USER_A = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'a@example.test' };

      localStorage.setItem('visitor_session_id', 'visitor-shared-device');
      mockAuthState.user = USER_A;

      mockFrom.mockImplementation((table: string) => {
        if (table === 'global_settings') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            single: async () => ({ data: { value: 'true' }, error: null }),
          };
          return b;
        }
        if (table === 'chat_sessions') {
          let filteredUserId: string | null = null;
          const b: Record<string, unknown> = {
            select: () => b,
            in: () => b,
            order: () => b,
            limit: () => b,
            eq: (col: string, val: string) => {
              if (col === 'user_id') filteredUserId = val;
              return b;
            },
            maybeSingle: async () => {
              if (filteredUserId === USER_A.id) {
                return { data: { id: 'sess-logout-a', status: 'active' }, error: null };
              }
              return { data: null, error: null };
            },
          };
          return b;
        }
        if (table === 'chat_messages') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            order: async () => ({ data: [], error: null }),
          };
          return b;
        }
        return { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }) };
      });

      const { default: ChatBubble } = await import('../components/ChatBubble');
      const { rerender } = render(React.createElement(ChatBubble));

      // Vänta tills User A:s session är etablerad och prenumererad
      await waitFor(() => {
        expect(mockChannel.mock.calls.some((c) => String(c[0]).includes('sess-logout-a'))).toBe(true);
      });

      // Direkt utloggning USER_A -> null medan sess-logout-a var aktiv OCH visitor_session_id finns i localStorage
      mockChannel.mockClear();
      mockAuthState.user = null;
      rerender(React.createElement(ChatBubble));

      await new Promise((r) => setTimeout(r, 20));
      expect(mockChannel.mock.calls.some((c) => String(c[0]).includes('sess-logout-a'))).toBe(false);
    });

    it('kastar bort ett sent asynkront databassvar från User A efter kontobyte till User B (race condition)', async () => {
      const USER_A = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'a@example.test' };
      const USER_B = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'b@example.test' };
      const LATE_SECRET = 'Sent meddelande från User A som anlände efter kontobyte';

      let resolveLateUserASession!: (val: { data: { id: string; status: string }; error: null }) => void;
      const lateUserASessionPromise = new Promise<{ data: { id: string; status: string }; error: null }>((res) => {
        resolveLateUserASession = res;
      });

      mockAuthState.user = USER_A;

      mockFrom.mockImplementation((table: string) => {
        if (table === 'global_settings') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            single: async () => ({ data: { value: 'true' }, error: null }),
          };
          return b;
        }
        if (table === 'chat_sessions') {
          let filteredUserId: string | null = null;
          const b: Record<string, unknown> = {
            select: () => b,
            in: () => b,
            order: () => b,
            limit: () => b,
            eq: (col: string, val: string) => {
              if (col === 'user_id') filteredUserId = val;
              return b;
            },
            maybeSingle: () => {
              if (filteredUserId === USER_A.id) {
                return lateUserASessionPromise;
              }
              return Promise.resolve({ data: null, error: null });
            },
          };
          return b;
        }
        if (table === 'chat_messages') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            order: async () => ({
              data: [{ id: 'msg-late', session_id: 'sess-a', sender_type: 'user', message: LATE_SECRET }],
              error: null,
            }),
          };
          return b;
        }
        return { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }) };
      });

      const { default: ChatBubble } = await import('../components/ChatBubble');
      const { rerender } = render(React.createElement(ChatBubble));

      // Vänta tills bubblan visas för User A, byt sedan direkt till User B INNAN User A:s query svarar
      await screen.findByRole('button', { name: '💬' });
      mockAuthState.user = USER_B;
      rerender(React.createElement(ChatBubble));

      // Nu anländer User A:s sena svar
      resolveLateUserASession({ data: { id: 'sess-a', status: 'active' }, error: null });
      await new Promise((r) => setTimeout(r, 20));

      const bubbleBtnB = await screen.findByRole('button', { name: '💬' });
      fireEvent.click(bubbleBtnB);
      expect(screen.queryByText(LATE_SECRET)).toBeNull();
    });

    it('kastar bort ett pågående sendMessage-svar från User A efter kontobyte till User B (SE-073)', async () => {
      const USER_A = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'a@example.test' };
      const USER_B = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'b@example.test' };
      const IN_FLIGHT_SECRET = 'Pågående hemligt utkast från User A';

      let resolveInsertMsg!: (val: { data: { id: string; session_id: string; sender_type: string; message: string }; error: null }) => void;
      const insertMsgPromise = new Promise<{
        data: { id: string; session_id: string; sender_type: string; message: string };
        error: null;
      }>((res) => {
        resolveInsertMsg = res;
      });

      mockAuthState.user = USER_A;

      mockFrom.mockImplementation((table: string) => {
        if (table === 'global_settings') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            single: async () => ({ data: { value: 'true' }, error: null }),
          };
          return b;
        }
        if (table === 'chat_sessions') {
          const b: Record<string, unknown> = {
            select: () => b,
            in: () => b,
            order: () => b,
            limit: () => b,
            eq: () => b,
            maybeSingle: async () => ({ data: null, error: null }),
            insert: () => ({
              select: () => ({
                single: async () => ({ data: { id: 'sess-a-inflight' }, error: null }),
              }),
            }),
          };
          return b;
        }
        if (table === 'chat_messages') {
          const b: Record<string, unknown> = {
            select: () => b,
            eq: () => b,
            order: async () => ({ data: [], error: null }),
            insert: () => ({
              select: () => ({
                single: () => insertMsgPromise,
              }),
            }),
          };
          return b;
        }
        return { select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }) };
      });

      const { default: ChatBubble } = await import('../components/ChatBubble');
      const { rerender, container } = render(React.createElement(ChatBubble));

      const bubbleBtnA = await screen.findByRole('button', { name: '💬' });
      fireEvent.click(bubbleBtnA);

      const input = screen.getByPlaceholderText(/skriv ett meddelande/i);
      fireEvent.change(input, { target: { value: IN_FLIGHT_SECRET } });
      fireEvent.submit(container.querySelector('form')!);

      // Byt användare till User B MEDAN sendMessage fortfarande väntar på chat_messages.insert
      mockAuthState.user = USER_B;
      rerender(React.createElement(ChatBubble));

      // Nu anländer det sena svaret från User A:s insert
      resolveInsertMsg({
        data: { id: 'msg-inflight', session_id: 'sess-a-inflight', sender_type: 'user', message: IN_FLIGHT_SECRET },
        error: null,
      });
      await new Promise((r) => setTimeout(r, 20));

      const bubbleBtnB = await screen.findByRole('button', { name: '💬' });
      fireEvent.click(bubbleBtnB);
      expect(screen.queryByText(IN_FLIGHT_SECRET)).toBeNull();
    });
  });

  describe('SE-068: Neutralt registreringsmeddelande utan kontouppräkning', () => {
    it('LoginScreen visar identiskt neutralt meddelande vid befintlig e-post som vid ny e-post och försöker inte insert till profiles när session saknas (SE-058)', async () => {
      const insertSpy = vi.fn().mockResolvedValue({ error: null });
      mockFrom.mockImplementation(() => {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          single: async () => ({ data: null, error: null }),
          maybeSingle: async () => ({ data: null, error: null }),
          in: async () => ({ data: [], error: null }),
          insert: insertSpy,
          upsert: insertSpy,
        };
        return b;
      });

      // Fall 1: Befintlig e-post (Supabase returnerar identities: [])
      mockSignUp.mockResolvedValueOnce({
        data: { user: { id: 'u-1', email: 'existing@example.test', identities: [] }, session: null },
        error: null,
      });

      const { default: LoginScreen } = await import('../components/Auth/LoginScreen');
      const { container } = render(React.createElement(LoginScreen));

      // Växla till registrera-läge
      fireEvent.click(screen.getByRole('button', { name: /skapa gratis konto/i }));

      const emailInput = container.querySelector('input[type="email"]') as HTMLInputElement;
      const pwInputs = container.querySelectorAll('input[type="password"]');
      fireEvent.change(emailInput, { target: { value: 'existing@example.test' } });
      fireEvent.change(pwInputs[0], { target: { value: 'Secret123!' } });
      fireEvent.change(pwInputs[1], { target: { value: 'Secret123!' } });

      fireEvent.submit(container.querySelector('form')!);

      await waitFor(() => {
        expect(screen.queryByText(/används redan/i)).toBeNull();
        expect(container.querySelector('.login-alert.success')).not.toBeNull();
      });
      const existingMsg = container.querySelector('.login-alert.success')!.textContent;

      // Fall 2: Ny e-post (identities har 1 post, session: null)
      mockSignUp.mockResolvedValueOnce({
        data: { user: { id: 'u-2', email: 'brandnew@example.test', identities: [{ id: 'id-1' }] }, session: null },
        error: null,
      });

      fireEvent.change(emailInput, { target: { value: 'brandnew@example.test' } });
      fireEvent.submit(container.querySelector('form')!);

      await waitFor(() => {
        expect(container.querySelector('.login-alert.success')?.textContent).toBe(existingMsg);
      });
      // SE-058: Ingen oautentiserad insert till profiles när session === null
      expect(insertSpy).not.toHaveBeenCalled();
    });

    it('AuthModal visar identiskt neutralt meddelande utan att avslöja befintliga konton', async () => {
      mockFrom.mockImplementation(() => ({
        insert: async () => ({ error: null }),
        upsert: async () => ({ error: null }),
      }));
      mockSignUp.mockResolvedValueOnce({
        data: { user: { id: 'u-1', email: 'existing@example.test', identities: [] }, session: null },
        error: null,
      });

      const { default: AuthModal } = await import('../components/Auth/AuthModal');
      const { container } = render(React.createElement(AuthModal));

      const emailInput = container.querySelector('input[type="email"]') as HTMLInputElement;
      const pwInputs = container.querySelectorAll('input[type="password"]');
      fireEvent.change(emailInput, { target: { value: 'existing@example.test' } });
      fireEvent.change(pwInputs[0], { target: { value: 'Secret123!' } });
      fireEvent.change(pwInputs[1], { target: { value: 'Secret123!' } });
      fireEvent.submit(container.querySelector('form')!);

      await waitFor(() => {
        expect(screen.queryByText(/används redan/i)).toBeNull();
        expect(screen.getByText(/bekräftelselänk|inkorg/i)).toBeTruthy();
      });
    });
  });

  describe('SE-040: Klienter skickar Authorization Bearer-header till betalnings-API', () => {
    it('PaywallModal bifogar Authorization: Bearer <token> vid anrop till /api/create-checkout', async () => {
      mockGetSession.mockResolvedValueOnce({
        data: { session: { access_token: 'synthetic-jwt-abc', user: { email: 'usera@example.test' } } },
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: false,
        json: async () => ({ error: 'Stoppa redirect i test' }),
      } as Response);
      const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});

      const { useStore } = await import('../store');
      useStore.setState((s) => ({
        ...s,
        state: { ...s.state, paywallActive: true },
      }));

      const { default: PaywallModal } = await import('../components/PaywallModal');
      render(React.createElement(PaywallModal));

      fireEvent.click(screen.getByRole('button', { name: /köp abonnemang/i }));

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith(
          '/api/create-checkout',
          expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({
              Authorization: 'Bearer synthetic-jwt-abc',
            }),
          })
        );
      });

      fetchSpy.mockRestore();
      alertSpy.mockRestore();
    });
  });

  describe('SE-056: TermsModal visar felmeddelande och låter användaren försöka igen vid DB-fel', () => {
    it('visar felmeddelande när acceptTos misslyckas', async () => {
      mockAuthState.user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'usera@example.test' };
      mockAuthState.tosAccepted = false;
      mockAuthState.acceptTos = vi.fn().mockResolvedValue({ ok: false, error: 'Kunde inte spara ditt godkännande.' });

      mockFrom.mockImplementation(() => ({
        select: async () => ({ data: [], error: null }),
      }));

      const { default: TermsModal } = await import('../components/TermsModal');
      render(React.createElement(TermsModal));

      const checkboxes = screen.getAllByRole('checkbox');
      fireEvent.click(checkboxes[0]);
      fireEvent.click(checkboxes[1]);

      const btn = screen.getByRole('button', { name: /jag godkänner/i });
      fireEvent.click(btn);

      expect(await screen.findByText(/kunde inte spara/i)).toBeTruthy();
    });
  });
});
