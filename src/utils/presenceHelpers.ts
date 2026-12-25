import type { PresenceEntry } from '../store';

export const PRESENCE_HEARTBEAT_INTERVAL_MS = 60_000;
export const PRESENCE_IDLE_THRESHOLD_MS = 3 * 60_000;
export const PRESENCE_ABANDON_TIMEOUT_MS = 15 * 60_000;
export const PRESENCE_STALE_TTL_MS = 2 * 60_000;

export const ALLOWED_PRESENCE_PAGES: Record<string, string> = {
  '/': 'Startsidan',
  '/month': 'Månadsvy',
  '/stats': 'Statistik',
  '/manage': 'Hantera Räkningar',
  '/mypages': 'Mina Sidor',
  '/privat': 'Privat',
  '/support': 'Kundservice',
  '/admin': 'Admin',
  '/admin/learning': 'Admin Inlärning',
  '/om': 'Om SmartEkonomi',
};

export interface SanitizedPresencePage {
  page: string;
  page_label: string;
}

export function sanitizePresencePage(rawPath: string): SanitizedPresencePage {
  const pathOnly = rawPath.trim().split(/[?#]/, 1)[0];
  const label = ALLOWED_PRESENCE_PAGES[pathOnly];
  if (label) {
    return { page: pathOnly, page_label: label };
  }
  return { page: '/', page_label: ALLOWED_PRESENCE_PAGES['/'] };
}

export type ClientPresenceState = 'active' | 'idle' | 'disconnected';

export interface ClientPresenceParams {
  isVisible: boolean;
  isOnline: boolean;
  nowMs: number;
  lastInteractionMs: number;
}

export function evaluateClientPresenceState(
  params: ClientPresenceParams
): ClientPresenceState {
  if (!params.isOnline) {
    return 'disconnected';
  }
  const idleElapsedMs = params.nowMs - params.lastInteractionMs;
  if (idleElapsedMs >= PRESENCE_ABANDON_TIMEOUT_MS) {
    return 'disconnected';
  }
  if (!params.isVisible || idleElapsedMs >= PRESENCE_IDLE_THRESHOLD_MS) {
    return 'idle';
  }
  return 'active';
}

export interface ShouldSendPresenceParams {
  nowMs: number;
  lastSentMs: number | null;
  lastSentPage: string | null;
  lastSentStatus: 'active' | 'idle' | null;
  nextPage: string;
  nextStatus: 'active' | 'idle';
}

export function shouldSendPresenceUpdate(params: ShouldSendPresenceParams): boolean {
  if (
    params.lastSentMs === null ||
    params.lastSentPage !== params.nextPage ||
    params.lastSentStatus !== params.nextStatus
  ) {
    return true;
  }
  return params.nowMs - params.lastSentMs >= PRESENCE_HEARTBEAT_INTERVAL_MS;
}

function resolveSessionTimestamps(session: PresenceEntry): {
  updatedMs: number;
  lastActivityMs: number;
} {
  const updatedMs = Date.parse(session.updated_at ?? session.page_entered_at);
  const lastActivityMs = Date.parse(session.last_activity_at ?? session.page_entered_at);
  return { updatedMs, lastActivityMs };
}

export function filterFreshPresenceSessions(
  sessions: readonly PresenceEntry[],
  nowMs: number
): PresenceEntry[] {
  return sessions.filter((session) => {
    const { updatedMs, lastActivityMs } = resolveSessionTimestamps(session);
    if (Number.isNaN(updatedMs) || Number.isNaN(lastActivityMs)) {
      return false;
    }
    if (nowMs - updatedMs > PRESENCE_STALE_TTL_MS) {
      return false;
    }
    if (nowMs - lastActivityMs >= PRESENCE_ABANDON_TIMEOUT_MS) {
      return false;
    }
    return true;
  });
}

export type AggregatedUserPresenceState = 'online' | 'idle' | 'offline';

export interface UserPresenceSummary {
  state: AggregatedUserPresenceState;
  pageLabel: string | null;
  sessionCount: number;
  activeSessionCount: number;
}

export function resolveUserPresenceStatus(
  freshSessions: readonly PresenceEntry[],
  userId: string,
  nowMs: number
): UserPresenceSummary {
  const userSessions = freshSessions.filter((s) => s.user_id === userId);
  if (userSessions.length === 0) {
    return {
      state: 'offline',
      pageLabel: null,
      sessionCount: 0,
      activeSessionCount: 0,
    };
  }

  let bestActiveLabel: string | null = null;
  let bestActiveMs = -Infinity;
  let activeCount = 0;

  let bestIdleLabel: string | null = null;
  let bestIdleMs = -Infinity;

  for (const session of userSessions) {
    const { updatedMs, lastActivityMs } = resolveSessionTimestamps(session);
    const isEffectiveActive =
      session.status !== 'idle' && nowMs - lastActivityMs < PRESENCE_IDLE_THRESHOLD_MS;

    if (isEffectiveActive) {
      activeCount += 1;
      if (lastActivityMs > bestActiveMs) {
        bestActiveMs = lastActivityMs;
        bestActiveLabel = session.page_label;
      }
    } else if (updatedMs > bestIdleMs) {
      bestIdleMs = updatedMs;
      bestIdleLabel = session.page_label;
    }
  }

  if (activeCount > 0) {
    return {
      state: 'online',
      pageLabel: bestActiveLabel,
      sessionCount: userSessions.length,
      activeSessionCount: activeCount,
    };
  }

  return {
    state: 'idle',
    pageLabel: bestIdleLabel,
    sessionCount: userSessions.length,
    activeSessionCount: 0,
  };
}
