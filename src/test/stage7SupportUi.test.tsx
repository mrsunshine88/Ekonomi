// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import React from 'react';

const {
  rpcMock,
  fromMock,
  channelMock,
  removeChannelMock,
  getSessionMock,
  useAuthMock,
  chatChannelCalls,
  deleteFilterCalls,
  agentUpdateCalls,
} = vi.hoisted(() => {
  const chatChannelCalls: string[] = [];
  const deleteFilterCalls: { col: string; op: string; val: unknown }[] = [];
  const agentUpdateCalls: unknown[] = [];
  const rpcMock = vi.fn();
  const fromMock = vi.fn();
  const removeChannelMock = vi.fn();
  const getSessionMock = vi.fn();
  const useAuthMock = vi.fn();

  const channelMock = vi.fn((name: string) => {
    chatChannelCalls.push(name);
    const ch = {
      name,
      on: vi.fn(() => ch),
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
    useAuthMock,
    chatChannelCalls,
    deleteFilterCalls,
    agentUpdateCalls,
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
    },
  },
}));

vi.mock('../AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

import SupportView from '../components/SupportView';
import ChatBubble from '../components/ChatBubble';

function makeChain(resolved: { data: unknown; error: unknown }, table?: string) {
  const chain: Record<string, unknown> = {};
  const methods = ['select', 'eq', 'neq', 'in', 'order', 'limit', 'not', 'lt'];
  for (const m of methods) {
    chain[m] = vi.fn(() => chain);
  }
  chain.update = vi.fn((payload: unknown) => {
    if (table === 'agent_sessions') agentUpdateCalls.push(payload);
    return chain;
  });
  chain.insert = vi.fn(() => chain);
  chain.delete = vi.fn(() => chain);
  chain.filter = vi.fn((col: string, op: string, val: unknown) => {
    deleteFilterCalls.push({ col, op, val });
    return chain;
  });
  chain.single = vi.fn().mockResolvedValue(resolved);
  chain.maybeSingle = vi.fn().mockResolvedValue(resolved);
  chain.then = (resolve: (val: unknown) => void, reject?: (err: unknown) => void) =>
    Promise.resolve(resolved).then(resolve, reject);
  return chain;
}

describe('Stage 7 SupportView & ChatBubble Behavioral Tests (SE-074..SE-083, SE-089)', () => {
  const alertSpy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    chatChannelCalls.length = 0;
    deleteFilterCalls.length = 0;
    agentUpdateCalls.length = 0;
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('alert', alertSpy);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));

    useAuthMock.mockReturnValue({
      user: { id: 'agent-1', email: 'agent@smartekonomi.nu' },
      session: { access_token: 'agent-jwt-token' },
    });

    getSessionMock.mockResolvedValue({
      data: { session: { access_token: 'agent-jwt-token', user: { id: 'agent-1', email: 'agent@smartekonomi.nu' } } },
    });

    rpcMock.mockResolvedValue({ data: null, error: null });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('SE-074 & SE-075: disconnect passes next_agent_status="offline" to unclaim_chat_session, and all-NULL {id:null} accept response never crashes React', async () => {
    const assignedSession = {
      id: 'sess-assigned-1',
      user_id: 'cust-1',
      visitor_id: null,
      status: 'assigned',
      assigned_to: 'agent-1',
      assigned_name: 'agent@smartekonomi.nu',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ticket_type: 'chat',
    };

    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [assignedSession], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'busy', updated_at: new Date().toISOString() }, error: null }, table);
      if (table === 'profiles') return makeChain({ data: { email: 'cust@example.com' }, error: null }, table);
      return makeChain({ data: [], error: null }, table);
    });

    // Simulate Postgres composite all-NULL return { id: null, status: null } (SE-075)
    rpcMock.mockImplementation(async (name: string) => {
      if (name === 'accept_assigned_chat_session') {
        return { data: { id: null, status: null, user_id: null }, error: null };
      }
      return { data: null, error: null };
    });

    render(<SupportView />);

    await waitFor(() => {
      expect(screen.getByTitle('Ta ärende')).toBeTruthy();
    });

    // Clicking "Ta ärende" with all-NULL payload MUST NOT crash React (no null.slice TypeError!)
    fireEvent.click(screen.getByTitle('Ta ärende'));
    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalled();
    });

    // Re-render with assigned ticket and click Disconnect -> must call unclaim_chat_session with next_agent_status: 'offline'
    // AND trigger reassignment push with keepalive: true so a newly assigned agent with closed tab gets notified (SE-110 Defekt 2)
    cleanup();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    rpcMock.mockResolvedValue({ data: null, error: null });
    render(<SupportView />);
    await waitFor(() => {
      expect(screen.getByTitle('Ta ärende')).toBeTruthy();
    });
    fireEvent.click(screen.getByTitle('Koppla från'));

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('unclaim_chat_session', {
        target_session_id: 'sess-assigned-1',
        next_agent_status: 'offline',
      });
    });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/send-push',
        expect.objectContaining({
          method: 'POST',
          keepalive: true,
          headers: expect.objectContaining({
            Authorization: 'Bearer agent-jwt-token',
          }),
          body: JSON.stringify({ action: 'assigned', session_id: 'sess-assigned-1' }),
        })
      );
    });
  });

  it('SE-077: active chat creates support_chat channel ONCE over 15s (no 5s reconnect storm) and avoids redundant busy updates', async () => {
    vi.useFakeTimers();
    const activeSession = {
      id: 'sess-active-1',
      user_id: 'cust-1',
      visitor_id: null,
      status: 'active',
      assigned_to: 'agent-1',
      assigned_name: 'agent@smartekonomi.nu',
      created_at: '2026-03-01T10:00:00Z',
      updated_at: '2026-03-01T10:00:00Z',
      ticket_type: 'chat',
    };

    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [activeSession], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'busy', updated_at: '2026-03-01T10:00:00Z' }, error: null }, table);
      if (table === 'profiles') return makeChain({ data: { email: 'cust@example.com' }, error: null }, table);
      if (table === 'chat_messages') return makeChain({ data: [], error: null }, table);
      return makeChain({ data: [], error: null }, table);
    });

    render(<SupportView />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Advance 16 seconds (3 sync intervals of 5s)
    await act(async () => {
      vi.advanceTimersByTime(16_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    const msgChannels = chatChannelCalls.filter((c) => c.startsWith('support_chat_'));
    expect(msgChannels).toHaveLength(1);
    expect(agentUpdateCalls).toHaveLength(0);
  });

  it('SE-076 & SE-083: outbound email uses atomic create_outbound_email_ticket RPC, empty email_subject still allows reply, system messages stripped from quote, and Nytt mejl disabled while busy', async () => {
    const emailSession = {
      id: 'sess-email-1',
      user_id: null,
      visitor_id: null,
      status: 'active',
      assigned_to: 'agent-1',
      assigned_name: 'agent@smartekonomi.nu',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ticket_type: 'email',
      inbound_address: 'support@smartekonomi.nu',
      customer_email: 'kund@example.com',
      email_subject: '',
    };

    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [emailSession], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'busy', updated_at: new Date().toISOString() }, error: null }, table);
      if (table === 'chat_messages') {
        return makeChain(
          {
            data: [
              { id: 'm1', session_id: 'sess-email-1', sender_type: 'visitor', message: 'Hej från kund' },
              { id: 'm2', session_id: 'sess-email-1', sender_type: 'system', message: 'En agent har tagit över ärendet.' },
            ],
            error: null,
          },
          table
        );
      }
      return makeChain({ data: null, error: null }, table);
    });

    render(<SupportView />);

    await waitFor(() => {
      expect(screen.getByText('Re: (Inget ämne)')).toBeTruthy();
      expect(screen.getByText('Hej från kund')).toBeTruthy();
    });

    // System message stripped from quote
    expect(screen.queryByText(/En agent har tagit över ärendet/)).toBeNull();

    // Send button is ENABLED once reply text is entered even with empty email_subject
    fireEvent.change(screen.getByPlaceholderText(/Skriv ditt svar här/i), {
      target: { value: 'Hej! Här är ditt svar.' },
    });
    const sendBtn = screen.getByRole('button', { name: /Skicka ›/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    // Check Nytt mejl disabled when agentStatus === 'busy' (e.g., assigned view)
    cleanup();
    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [{ ...emailSession, status: 'assigned' }], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'busy', updated_at: new Date().toISOString() }, error: null }, table);
      return makeChain({ data: null, error: null }, table);
    });
    render(<SupportView />);
    await waitFor(() => {
      const newMailBtn = screen.getByTitle('Skapa nytt mejl') as HTMLButtonElement;
      expect(newMailBtn.disabled).toBe(true);
    });

    // Available agent opens Nytt mejl and sends -> calls atomic create_outbound_email_ticket RPC!
    cleanup();
    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'available', updated_at: new Date().toISOString() }, error: null }, table);
      return makeChain({ data: null, error: null }, table);
    });
    rpcMock.mockResolvedValue({ data: { session_id: 'out-1', message_id: 'msg-1' }, error: null });

    render(<SupportView />);
    await waitFor(() => {
      expect((screen.getByTitle('Skapa nytt mejl') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTitle('Skapa nytt mejl'));

    const emailInput = document.querySelector('input[type="email"]') as HTMLInputElement;
    const subjectInput = screen.getByPlaceholderText('Lägg till ett ämne');
    const bodyTextarea = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(emailInput, { target: { value: 'kund@exempel.se' } });
    fireEvent.change(subjectInput, { target: { value: 'Viktigt' } });
    fireEvent.change(bodyTextarea, { target: { value: 'Innehåll' } });
    fireEvent.click(screen.getByRole('button', { name: /Skicka/i }));

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('create_outbound_email_ticket', {
        p_from_address: expect.any(String),
        p_to_email: 'kund@exempel.se',
        p_subject: 'Viktigt',
        p_message: 'Innehåll',
      });
    });
  });

  it('SE-089: SupportView beforeunload sends authenticated keepalive disconnect request', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('VITE_SUPABASE_URL', 'https://isolated.supabase.local');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-test');

    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'available', updated_at: new Date().toISOString() }, error: null }, table);
      return makeChain({ data: null, error: null }, table);
    });

    render(<SupportView />);
    await waitFor(() => {
      expect(screen.getByTitle('Koppla från')).toBeTruthy();
    });

    window.dispatchEvent(new Event('beforeunload'));
    expect(fetchMock).toHaveBeenCalledWith(
      'https://isolated.supabase.local/rest/v1/rpc/agent_disconnect',
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
        headers: expect.objectContaining({
          Authorization: 'Bearer agent-jwt-token',
          apikey: 'anon-key-test',
        }),
      })
    );
  });

  it('SE-078 & SE-081: expired cooldown on F5 remount restores agent to available; push failure never sets notificationsEnabled=true and unsubscribe deletes only current endpoint', async () => {
    // Expired cooldown in localStorage while DB still says 'cooldown'
    localStorage.setItem('cooldown_end', String(Date.now() - 5000));
    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'cooldown', updated_at: new Date(Date.now() - 25000).toISOString() }, error: null }, table);
      if (table === 'admin_push_subscriptions') return makeChain({ data: null, error: { message: 'RLS denied' } }, table);
      return makeChain({ data: null, error: null }, table);
    });

    render(<SupportView />);

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('agent_set_status', { new_status: 'available' });
    });

    // SE-081: Failing push DB insert MUST NOT set notificationsEnabled=true!
    const fakeSub = {
      endpoint: 'https://push.example/device-1',
      unsubscribe: vi.fn().mockResolvedValue(true),
      toJSON: () => ({ endpoint: 'https://push.example/device-1' }),
    };
    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: vi.fn().mockResolvedValue('granted'),
    });
    vi.stubGlobal('PushManager', class {});
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve({
          pushManager: {
            getSubscription: vi.fn().mockResolvedValue(fakeSub),
            subscribe: vi.fn().mockResolvedValue(fakeSub),
          },
        }),
      },
    });
    vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U');

    fireEvent.click(screen.getByTitle('Notiser AV'));
    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalled();
    });
    expect(localStorage.getItem('chat_notifications')).not.toBe('true');
    expect(screen.getByTitle('Notiser AV')).toBeTruthy();

    // Now test unsubscribe deletes ONLY current endpoint (SE-081)
    cleanup();
    localStorage.setItem('chat_notifications', 'true');
    fromMock.mockImplementation((table: string) => {
      if (table === 'chat_sessions') return makeChain({ data: [], error: null }, table);
      if (table === 'agent_sessions') return makeChain({ data: { status: 'available', updated_at: new Date().toISOString() }, error: null }, table);
      return makeChain({ data: null, error: null }, table);
    });
    render(<SupportView />);
    await waitFor(() => {
      expect(screen.getByTitle('Notiser PÅ')).toBeTruthy();
    });
    fireEvent.click(screen.getByTitle('Notiser PÅ'));
    await waitFor(() => {
      expect(deleteFilterCalls).toContainEqual({
        col: 'subscription->>endpoint',
        op: 'eq',
        val: 'https://push.example/device-1',
      });
    });
  });

  it('SE-082 & SE-089: ChatBubble uses get_chat_queue_position RPC, closes waiting session in DB on X, renders system messages as system notices, and stops polling localStorage', async () => {
    localStorage.setItem('visitor_session_id', 'vis-abc');
    useAuthMock.mockReturnValue({ user: null });

    fromMock.mockImplementation((table: string) => {
      if (table === 'global_settings') return makeChain({ data: { value: 'true' }, error: null }, table);
      if (table === 'chat_sessions') return makeChain({ data: { id: 'chat-w-1', status: 'waiting' }, error: null }, table);
      if (table === 'chat_messages') {
        return makeChain(
          {
            data: [
              { id: 'm1', session_id: 'chat-w-1', sender_type: 'user', message: 'Hej' },
              { id: 'm2', session_id: 'chat-w-1', sender_type: 'system', message: 'En agent har tagit över ärendet.' },
            ],
            error: null,
          },
          table
        );
      }
      return makeChain({ data: null, error: null }, table);
    });

    rpcMock.mockImplementation(async (name: string) => {
      if (name === 'get_chat_queue_position') return { data: 2, error: null };
      if (name === 'close_customer_chat_session') return { data: true, error: null };
      return { data: null, error: null };
    });

    render(<ChatBubble />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '💬' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '💬' }));

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('get_chat_queue_position', { p_session_id: 'chat-w-1' });
      expect(screen.getByText(/Din köplats är 2\./)).toBeTruthy();
    });

    // System message rendered with data-sender-type="system" notice styling
    const sysMsg = screen.getByText('En agent har tagit över ärendet.');
    expect(sysMsg.closest('[data-sender-type="system"]')).not.toBeNull();

    // Clicking X closes the waiting session via close_customer_chat_session RPC
    fireEvent.click(screen.getByTitle('Avsluta chatt'));
    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith('close_customer_chat_session', {
        p_session_id: 'chat-w-1',
        p_visitor_id: 'vis-abc',
      });
    });
  });
});
