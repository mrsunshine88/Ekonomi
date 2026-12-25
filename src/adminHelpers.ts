import type { PresenceEntry } from './store';

export const LAST_SEEN_PING_INTERVAL_MS = 15 * 60 * 1000;

export const AUTHENTICATED_STUCK_THRESHOLDS: Record<string, number> = {
  '/': 5,
  '/month': 10,
  '/manage': 10,
  '/privat': 10,
  '/stats': 8,
};

const DEFAULT_STUCK_MINUTES = 10;

export interface RawAdminUserRow {
  id: string;
  email: string;
  is_blocked?: boolean | null;
  is_banned?: boolean | null;
  is_vip?: boolean | null;
  is_admin?: boolean | null;
  chat_agent?: boolean | null;
  handles_chat?: boolean | null;
  handles_email?: boolean | null;
  handles_info?: boolean | null;
  prio_chat?: number | null;
  prio_email?: number | null;
  prio_info?: number | null;
  created_at: string;
  last_sign_in_at?: string | null;
  last_seen_at?: string | null;
  is_unconfirmed?: boolean | null;
}

export interface AdminUserRow {
  id: string;
  email: string;
  is_banned: boolean;
  is_vip: boolean;
  is_admin: boolean;
  chat_agent: boolean;
  handles_chat: boolean;
  handles_email: boolean;
  handles_info: boolean;
  prio_chat: number;
  prio_email: number;
  prio_info: number;
  created_at: string;
  last_sign_in_at: string | null;
  last_seen_at: string | null;
  is_unconfirmed: boolean;
}

export function normalizeAdminUserRow(row: RawAdminUserRow): AdminUserRow {
  return {
    id: row.id,
    email: row.email,
    is_banned: Boolean(row.is_blocked ?? row.is_banned),
    is_vip: Boolean(row.is_vip),
    is_admin: Boolean(row.is_admin),
    chat_agent: Boolean(row.chat_agent),
    handles_chat: row.handles_chat ?? true,
    handles_email: Boolean(row.handles_email),
    handles_info: Boolean(row.handles_info),
    prio_chat: row.prio_chat ?? 1,
    prio_email: row.prio_email ?? 1,
    prio_info: row.prio_info ?? 1,
    created_at: row.created_at,
    last_sign_in_at: row.last_sign_in_at ?? null,
    last_seen_at: row.last_seen_at ?? null,
    is_unconfirmed: Boolean(row.is_unconfirmed),
  };
}

export interface ResolvedUserActivity {
  lastActiveAt: string | null;
  lastSignInAt: string | null;
}

export function resolveLastActivity(
  lastSeenAt: string | null | undefined,
  lastSignInAt: string | null | undefined
): ResolvedUserActivity {
  const seenMs = Date.parse(String(lastSeenAt));
  const signInMs = Date.parse(String(lastSignInAt));
  const hasSeen = !Number.isNaN(seenMs);
  const hasSignIn = !Number.isNaN(signInMs);
  const validSignIn = hasSignIn ? (lastSignInAt as string) : null;

  if (!hasSeen) {
    return { lastActiveAt: validSignIn, lastSignInAt: validSignIn };
  }
  if (!hasSignIn || seenMs >= signInMs) {
    return { lastActiveAt: lastSeenAt as string, lastSignInAt: validSignIn };
  }
  return { lastActiveAt: validSignIn, lastSignInAt: validSignIn };
}

export function formatQueueWaitTime(elapsedMs: number): string {
  const totalSeconds = Number.isFinite(elapsedMs)
    ? Math.max(0, Math.floor(elapsedMs / 1000))
    : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const paddedSec = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${paddedSec}`;
  }
  return `${minutes}:${paddedSec}`;
}

export interface StripeSecretInputs {
  secretKey: string;
  webhookSecret: string;
  priceId: string;
}

export type StripeSecretValidationResult =
  | {
      ok: true;
      payload: {
        p_secret_key: string | null;
        p_webhook_secret: string | null;
        p_price_id: string | null;
      };
    }
  | {
      ok: false;
      error: string;
    };

export function validateStripeSecretInputs(
  input: StripeSecretInputs
): StripeSecretValidationResult {
  const secretKey = input.secretKey.trim();
  const webhookSecret = input.webhookSecret.trim();
  const priceId = input.priceId.trim();

  if (!secretKey && !webhookSecret && !priceId) {
    return { ok: false, error: 'Fyll i minst en Stripe-nyckel att spara.' };
  }

  if (
    secretKey &&
    ((!secretKey.startsWith('sk_live_') && !secretKey.startsWith('sk_test_')) ||
      /\s/.test(secretKey))
  ) {
    return {
      ok: false,
      error: 'Stripe Secret Key måste börja med sk_live_ eller sk_test_ och får inte innehålla mellanslag.',
    };
  }

  if (webhookSecret && (!webhookSecret.startsWith('whsec_') || /\s/.test(webhookSecret))) {
    return {
      ok: false,
      error: 'Stripe Webhook Secret måste börja med whsec_ och får inte innehålla mellanslag.',
    };
  }

  if (priceId && (!priceId.startsWith('price_') || /\s/.test(priceId))) {
    return {
      ok: false,
      error: 'Stripe Price ID måste börja med price_ och får inte innehålla mellanslag.',
    };
  }

  return {
    ok: true,
    payload: {
      p_secret_key: secretKey || null,
      p_webhook_secret: webhookSecret || null,
      p_price_id: priceId || null,
    },
  };
}

export interface LastSeenPingParams {
  nowMs: number;
  lastPingMs: number | null;
  minIntervalMs: number;
  isVisible: boolean;
  isOnline: boolean;
  hasInteraction: boolean;
  isInitialMount: boolean;
}

export function shouldPingLastSeen(params: LastSeenPingParams): boolean {
  if (!params.isVisible || !params.isOnline) {
    return false;
  }
  if (!params.isInitialMount && !params.hasInteraction) {
    return false;
  }
  if (
    Number.isFinite(params.lastPingMs) &&
    params.nowMs - (params.lastPingMs as number) < params.minIntervalMs
  ) {
    return false;
  }
  return true;
}

export function getStuckSessions(
  sessions: readonly PresenceEntry[],
  nowMs: number,
  thresholds: Record<string, number> = AUTHENTICATED_STUCK_THRESHOLDS
): PresenceEntry[] {
  return sessions.filter((session) => {
    const enteredMs = Date.parse(session.page_entered_at);
    const thresholdMinutes = thresholds[session.page] ?? DEFAULT_STUCK_MINUTES;
    return nowMs - enteredMs > thresholdMinutes * 60_000;
  });
}
