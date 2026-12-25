export type SupportQueueType = 'chat' | 'support' | 'info';

export interface SupportAgentRoutingProfile {
  agentId: string;
  status: string;
  handlesChat: boolean;
  handlesEmail: boolean;
  handlesInfo: boolean;
  prioChat: number;
  prioEmail: number;
  prioInfo: number;
  updatedAtMs: number;
}

export interface SupportWaitingTicket {
  id: string;
  ticketType: string | null | undefined;
  inboundAddress: string | null | undefined;
  createdAtMs: number;
}

export interface RawAcceptedChatSession {
  id?: string | null;
  user_id?: string | null;
  visitor_id?: string | null;
  status?: string | null;
  assigned_to?: string | null;
  assigned_name?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  ticket_type?: 'chat' | 'email' | null;
  inbound_address?: string | null;
  customer_email?: string | null;
  email_subject?: string | null;
  profiles?: { email: string } | null;
}

export interface NormalizedAcceptedSession {
  id: string;
  user_id: string | null;
  visitor_id: string | null;
  status: string;
  assigned_to: string | null;
  assigned_name: string | null;
  created_at: string;
  updated_at?: string;
  ticket_type?: 'chat' | 'email';
  inbound_address?: string;
  customer_email?: string;
  email_subject?: string;
  profiles?: { email: string } | null;
}

export function classifyTicketQueue(
  ticketType: string | null | undefined,
  inboundAddress: string | null | undefined
): SupportQueueType {
  if (ticketType === 'email') {
    if (inboundAddress && inboundAddress.toLowerCase().includes('info@')) {
      return 'info';
    }
    return 'support';
  }
  return 'chat';
}

export function isAgentEligibleForQueue(
  agent: Pick<SupportAgentRoutingProfile, 'handlesChat' | 'handlesEmail' | 'handlesInfo'>,
  queue: SupportQueueType
): boolean {
  if (queue === 'info') return agent.handlesInfo;
  if (queue === 'support') return agent.handlesEmail;
  return agent.handlesChat;
}

export function getAgentQueuePriority(
  agent: Pick<SupportAgentRoutingProfile, 'prioChat' | 'prioEmail' | 'prioInfo'>,
  queue: SupportQueueType
): number {
  if (queue === 'info') return agent.prioInfo;
  if (queue === 'support') return agent.prioEmail;
  return agent.prioChat;
}

export function selectBestAgentForTicket(
  agents: readonly SupportAgentRoutingProfile[],
  queue: SupportQueueType
): SupportAgentRoutingProfile | null {
  let best: SupportAgentRoutingProfile | null = null;
  for (const agent of agents) {
    if (agent.status !== 'available' || !isAgentEligibleForQueue(agent, queue)) {
      continue;
    }
    if (best === null) {
      best = agent;
      continue;
    }
    const agentPrio = getAgentQueuePriority(agent, queue);
    const bestPrio = getAgentQueuePriority(best, queue);
    if (
      agentPrio > bestPrio ||
      (agentPrio === bestPrio && agent.updatedAtMs < best.updatedAtMs)
    ) {
      best = agent;
    }
  }
  return best;
}

export function selectBestTicketForAgent(
  tickets: readonly SupportWaitingTicket[],
  agent: SupportAgentRoutingProfile
): SupportWaitingTicket | null {
  if (agent.status !== 'available') {
    return null;
  }
  let best: SupportWaitingTicket | null = null;
  let bestPrio = 0;
  for (const ticket of tickets) {
    const queue = classifyTicketQueue(ticket.ticketType, ticket.inboundAddress);
    if (!isAgentEligibleForQueue(agent, queue)) {
      continue;
    }
    const prio = getAgentQueuePriority(agent, queue);
    if (best === null) {
      best = ticket;
      bestPrio = prio;
      continue;
    }
    if (
      prio > bestPrio ||
      (prio === bestPrio && ticket.createdAtMs < best.createdAtMs)
    ) {
      best = ticket;
      bestPrio = prio;
    }
  }
  return best;
}

export function normalizeAcceptedSession(
  raw: RawAcceptedChatSession | null | undefined
): NormalizedAcceptedSession | null {
  if (!raw || typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    return null;
  }
  return {
    id: raw.id,
    user_id: raw.user_id ?? null,
    visitor_id: raw.visitor_id ?? null,
    status: 'active',
    assigned_to: raw.assigned_to ?? null,
    assigned_name: raw.assigned_name ?? null,
    created_at: raw.created_at ?? '',
    updated_at: raw.updated_at ?? undefined,
    ticket_type: raw.ticket_type ?? undefined,
    inbound_address: raw.inbound_address ?? undefined,
    customer_email: raw.customer_email ?? undefined,
    email_subject: raw.email_subject ?? undefined,
    profiles: raw.profiles ?? null,
  };
}

export function formatEmailReplySubject(subject: string | null | undefined): string {
  const cleaned = (subject ?? '').trim();
  if (!cleaned) {
    return 'Re: (Inget ämne)';
  }
  if (/^re:/i.test(cleaned)) {
    return cleaned;
  }
  return `Re: ${cleaned}`;
}

export function extractCustomerEmailQuote(
  messages: readonly { sender_type: string; message: string }[]
): string {
  const customerMessages = messages
    .filter((m) => m.sender_type !== 'admin' && m.sender_type !== 'system')
    .map((m) => m.message);
  return customerMessages.join('\n\n');
}

export function computeRemainingCooldownSeconds(
  cooldownEndMs: number | null,
  nowMs: number
): number {
  if (!Number.isFinite(cooldownEndMs) || !Number.isFinite(nowMs)) {
    return 0;
  }
  return Math.max(0, Math.ceil(((cooldownEndMs as number) - nowMs) / 1000));
}
