import { describe, it, expect } from 'vitest';
import {
  classifyTicketQueue,
  computeRemainingCooldownSeconds,
  extractCustomerEmailQuote,
  formatEmailReplySubject,
  getAgentQueuePriority,
  isAgentEligibleForQueue,
  normalizeAcceptedSession,
  selectBestAgentForTicket,
  selectBestTicketForAgent,
  type SupportAgentRoutingProfile,
  type SupportWaitingTicket,
} from './supportHelpers';

describe('supportHelpers (SE-075, SE-078, SE-083, SE-104)', () => {
  describe('classifyTicketQueue', () => {
    it('classifies chat, support email, and info email accurately (case-insensitive)', () => {
      expect(classifyTicketQueue('chat', null)).toBe('chat');
      expect(classifyTicketQueue(null, 'info@smartekonomi.nu')).toBe('chat');
      expect(classifyTicketQueue('email', 'support@smartekonomi.nu')).toBe('support');
      expect(classifyTicketQueue('email', null)).toBe('support');
      expect(classifyTicketQueue('email', 'INFO@smartekonomi.nu')).toBe('info');
      expect(classifyTicketQueue('email', 'Info <info@smartekonomi.nu>')).toBe('info');
    });
  });

  describe('eligibility & priority', () => {
    const agent: SupportAgentRoutingProfile = {
      agentId: 'a1',
      status: 'available',
      handlesChat: true,
      handlesEmail: false,
      handlesInfo: true,
      prioChat: 2,
      prioEmail: 5,
      prioInfo: 8,
      updatedAtMs: 1000,
    };

    it('checks per-queue eligibility and priority', () => {
      expect(isAgentEligibleForQueue(agent, 'chat')).toBe(true);
      expect(isAgentEligibleForQueue(agent, 'support')).toBe(false);
      expect(isAgentEligibleForQueue(agent, 'info')).toBe(true);

      expect(getAgentQueuePriority(agent, 'chat')).toBe(2);
      expect(getAgentQueuePriority(agent, 'support')).toBe(5);
      expect(getAgentQueuePriority(agent, 'info')).toBe(8);
    });
  });

  describe('selectBestAgentForTicket (SE-104)', () => {
    const agents: SupportAgentRoutingProfile[] = [
      {
        agentId: 'busy-high',
        status: 'busy',
        handlesChat: true,
        handlesEmail: true,
        handlesInfo: true,
        prioChat: 10,
        prioEmail: 10,
        prioInfo: 10,
        updatedAtMs: 100,
      },
      {
        agentId: 'low-prio-oldest',
        status: 'available',
        handlesChat: true,
        handlesEmail: true,
        handlesInfo: false,
        prioChat: 1,
        prioEmail: 1,
        prioInfo: 1,
        updatedAtMs: 200,
      },
      {
        agentId: 'high-prio-newer',
        status: 'available',
        handlesChat: true,
        handlesEmail: false,
        handlesInfo: true,
        prioChat: 5,
        prioEmail: 5,
        prioInfo: 4,
        updatedAtMs: 500,
      },
      {
        agentId: 'high-prio-older',
        status: 'available',
        handlesChat: true,
        handlesEmail: false,
        handlesInfo: true,
        prioChat: 5,
        prioEmail: 5,
        prioInfo: 4,
        updatedAtMs: 300,
      },
    ];

    it('selects highest priority available eligible agent, breaking ties by oldest updatedAtMs', () => {
      expect(selectBestAgentForTicket(agents, 'chat')?.agentId).toBe('high-prio-older');
      expect(selectBestAgentForTicket(agents, 'support')?.agentId).toBe('low-prio-oldest');
      expect(selectBestAgentForTicket(agents, 'info')?.agentId).toBe('high-prio-older');
    });

    it('keeps existing best when candidate has lower priority or newer updatedAtMs on equal priority', () => {
      const pair: SupportAgentRoutingProfile[] = [
        { ...agents[3], agentId: 'first-best', prioChat: 5, updatedAtMs: 300 },
        { ...agents[1], agentId: 'lower', prioChat: 2, updatedAtMs: 50 },
        { ...agents[2], agentId: 'same-newer', prioChat: 5, updatedAtMs: 300 },
      ];
      expect(selectBestAgentForTicket(pair, 'chat')?.agentId).toBe('first-best');
    });

    it('returns null when no agent is eligible or available', () => {
      expect(selectBestAgentForTicket([agents[0]], 'chat')).toBeNull();
    });
  });

  describe('selectBestTicketForAgent (SE-104)', () => {
    const agent: SupportAgentRoutingProfile = {
      agentId: 'a1',
      status: 'available',
      handlesChat: true,
      handlesEmail: true,
      handlesInfo: false,
      prioChat: 3,
      prioEmail: 7,
      prioInfo: 10,
      updatedAtMs: 1000,
    };

    const tickets: SupportWaitingTicket[] = [
      { id: 'info-1', ticketType: 'email', inboundAddress: 'info@smartekonomi.nu', createdAtMs: 50 },
      { id: 'chat-old', ticketType: 'chat', inboundAddress: null, createdAtMs: 100 },
      { id: 'support-newer', ticketType: 'email', inboundAddress: 'support@smartekonomi.nu', createdAtMs: 500 },
      { id: 'support-older', ticketType: 'email', inboundAddress: 'support@smartekonomi.nu', createdAtMs: 300 },
      { id: 'support-same-ts', ticketType: 'email', inboundAddress: 'support@smartekonomi.nu', createdAtMs: 300 },
      { id: 'chat-newer', ticketType: 'chat', inboundAddress: null, createdAtMs: 200 },
    ];

    it('returns null if agent is not available', () => {
      expect(selectBestTicketForAgent(tickets, { ...agent, status: 'cooldown' })).toBeNull();
    });

    it('skips ineligible queues and picks highest priority, breaking ties by oldest createdAtMs', () => {
      expect(selectBestTicketForAgent(tickets, agent)?.id).toBe('support-older');
      expect(selectBestTicketForAgent([tickets[1]], { ...agent, prioChat: 0 })?.id).toBe('chat-old');
    });

    it('returns null when all tickets belong to queues agent does not handle', () => {
      expect(selectBestTicketForAgent([tickets[0]], agent)).toBeNull();
    });
  });

  describe('normalizeAcceptedSession (SE-075)', () => {
    it('rejects null, undefined, and Postgres all-NULL composite rows { id: null }', () => {
      expect(normalizeAcceptedSession(null)).toBeNull();
      expect(normalizeAcceptedSession(undefined)).toBeNull();
      expect(normalizeAcceptedSession({ id: null, status: null })).toBeNull();
      expect(normalizeAcceptedSession({ id: '   ' })).toBeNull();
    });

    it('normalizes valid accepted session and preserves profiles.email', () => {
      expect(
        normalizeAcceptedSession({
          id: 'sess-1',
          user_id: 'u-1',
          visitor_id: 'v-1',
          status: 'assigned',
          assigned_to: 'a-1',
          assigned_name: 'agent@example.com',
          created_at: '2026-03-01T10:00:00Z',
          updated_at: '2026-03-01T10:01:00Z',
          ticket_type: 'email',
          inbound_address: 'support@smartekonomi.nu',
          customer_email: 'cust@example.com',
          email_subject: 'Hjälp',
          profiles: { email: 'cust@example.com' },
        })
      ).toEqual({
        id: 'sess-1',
        user_id: 'u-1',
        visitor_id: 'v-1',
        status: 'active',
        assigned_to: 'a-1',
        assigned_name: 'agent@example.com',
        created_at: '2026-03-01T10:00:00Z',
        updated_at: '2026-03-01T10:01:00Z',
        ticket_type: 'email',
        inbound_address: 'support@smartekonomi.nu',
        customer_email: 'cust@example.com',
        email_subject: 'Hjälp',
        profiles: { email: 'cust@example.com' },
      });

      expect(normalizeAcceptedSession({ id: 'sess-min' })).toEqual({
        id: 'sess-min',
        user_id: null,
        visitor_id: null,
        status: 'active',
        assigned_to: null,
        assigned_name: null,
        created_at: '',
        updated_at: undefined,
        ticket_type: undefined,
        inbound_address: undefined,
        customer_email: undefined,
        email_subject: undefined,
        profiles: null,
      });
    });
  });

  describe('formatEmailReplySubject & extractCustomerEmailQuote (SE-083)', () => {
    it('formats empty, normal, and already-prefixed Re: subjects', () => {
      expect(formatEmailReplySubject(null)).toBe('Re: (Inget ämne)');
      expect(formatEmailReplySubject('   ')).toBe('Re: (Inget ämne)');
      expect(formatEmailReplySubject('Faktura')).toBe('Re: Faktura');
      expect(formatEmailReplySubject('Re: Faktura')).toBe('Re: Faktura');
      expect(formatEmailReplySubject('re: Faktura')).toBe('re: Faktura');
      expect(formatEmailReplySubject('Faktura re: mars')).toBe('Re: Faktura re: mars');
    });

    it('strips both admin and system messages from quoted customer email body', () => {
      const quote = extractCustomerEmailQuote([
        { sender_type: 'visitor', message: 'Hej, jag har en fråga.' },
        { sender_type: 'system', message: 'En agent har tagit över ärendet.' },
        { sender_type: 'admin', message: 'Mitt utkast' },
        { sender_type: 'user', message: 'Tack på förhand!' },
      ]);
      expect(quote).toBe('Hej, jag har en fråga.\n\nTack på förhand!');
    });
  });

  describe('computeRemainingCooldownSeconds (SE-078)', () => {
    it('returns 0 for invalid/past timestamps and ceils positive remaining seconds', () => {
      expect(computeRemainingCooldownSeconds(null, 1000)).toBe(0);
      expect(computeRemainingCooldownSeconds(NaN, 1000)).toBe(0);
      expect(computeRemainingCooldownSeconds(2000, NaN)).toBe(0);
      expect(computeRemainingCooldownSeconds(1000, 1000)).toBe(0);
      expect(computeRemainingCooldownSeconds(500, 1000)).toBe(0);
      expect(computeRemainingCooldownSeconds(1001, 1000)).toBe(1);
      expect(computeRemainingCooldownSeconds(20_500, 1000)).toBe(20);
    });
  });
});
