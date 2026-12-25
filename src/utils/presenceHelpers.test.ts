import { describe, it, expect } from 'vitest';
import {
  PRESENCE_ABANDON_TIMEOUT_MS,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  PRESENCE_IDLE_THRESHOLD_MS,
  PRESENCE_STALE_TTL_MS,
  evaluateClientPresenceState,
  filterFreshPresenceSessions,
  resolveUserPresenceStatus,
  sanitizePresencePage,
  shouldSendPresenceUpdate,
} from './presenceHelpers';
import type { PresenceEntry } from '../store';

describe('RC5 presenceHelpers — deterministic presence state machine & status aggregation', () => {
  it('sanitizes pages strictly against allowlist (strips query params, hashes, unknown paths)', () => {
    expect(sanitizePresencePage('/month')).toEqual({ page: '/month', page_label: 'Månadsvy' });
    expect(sanitizePresencePage('  /month  ')).toEqual({ page: '/month', page_label: 'Månadsvy' });
    expect(sanitizePresencePage('/month?bill=123#secret')).toEqual({ page: '/month', page_label: 'Månadsvy' });
    expect(sanitizePresencePage('/stats')).toEqual({ page: '/stats', page_label: 'Statistik' });
    expect(sanitizePresencePage('/manage')).toEqual({ page: '/manage', page_label: 'Hantera Räkningar' });
    expect(sanitizePresencePage('/mypages')).toEqual({ page: '/mypages', page_label: 'Mina Sidor' });
    expect(sanitizePresencePage('/privat')).toEqual({ page: '/privat', page_label: 'Privat' });
    expect(sanitizePresencePage('/support')).toEqual({ page: '/support', page_label: 'Kundservice' });
    expect(sanitizePresencePage('/admin')).toEqual({ page: '/admin', page_label: 'Admin' });
    expect(sanitizePresencePage('/admin/learning')).toEqual({ page: '/admin/learning', page_label: 'Admin Inlärning' });
    expect(sanitizePresencePage('/om')).toEqual({ page: '/om', page_label: 'Om SmartEkonomi' });
    expect(sanitizePresencePage('/')).toEqual({ page: '/', page_label: 'Startsidan' });
    // Unknown / sensitive paths fall back cleanly to Startsidan without leaking anything
    expect(sanitizePresencePage('/private-token-12345')).toEqual({ page: '/', page_label: 'Startsidan' });
    expect(sanitizePresencePage('')).toEqual({ page: '/', page_label: 'Startsidan' });
    expect(sanitizePresencePage('   ')).toEqual({ page: '/', page_label: 'Startsidan' });
  });

  it('evaluates client presence state accurately for active, idle, hidden background, abandoned and offline', () => {
    const t0 = 1_000_000;

    // Offline always disconnects
    expect(
      evaluateClientPresenceState({ isVisible: true, isOnline: false, nowMs: t0, lastInteractionMs: t0 })
    ).toBe('disconnected');

    // Hidden tab / backgrounded mobile PWA immediately becomes idle (even if just interacted)
    expect(
      evaluateClientPresenceState({ isVisible: false, isOnline: true, nowMs: t0, lastInteractionMs: t0 })
    ).toBe('idle');

    // Hidden tab abandoned for >= 15 min becomes disconnected
    expect(
      evaluateClientPresenceState({
        isVisible: false,
        isOnline: true,
        nowMs: t0 + PRESENCE_ABANDON_TIMEOUT_MS,
        lastInteractionMs: t0,
      })
    ).toBe('disconnected');

    // Visible tab right below idle threshold (< 3 min) is active
    expect(
      evaluateClientPresenceState({
        isVisible: true,
        isOnline: true,
        nowMs: t0 + PRESENCE_IDLE_THRESHOLD_MS - 1,
        lastInteractionMs: t0,
      })
    ).toBe('active');

    // Visible tab at idle threshold (>= 3 min, < 15 min) is idle
    expect(
      evaluateClientPresenceState({
        isVisible: true,
        isOnline: true,
        nowMs: t0 + PRESENCE_IDLE_THRESHOLD_MS,
        lastInteractionMs: t0,
      })
    ).toBe('idle');

    expect(
      evaluateClientPresenceState({
        isVisible: true,
        isOnline: true,
        nowMs: t0 + PRESENCE_ABANDON_TIMEOUT_MS - 1,
        lastInteractionMs: t0,
      })
    ).toBe('idle');

    // Visible abandoned tab (>= 15 min without interaction) disconnects so it never stays online indefinitely
    expect(
      evaluateClientPresenceState({
        isVisible: true,
        isOnline: true,
        nowMs: t0 + PRESENCE_ABANDON_TIMEOUT_MS,
        lastInteractionMs: t0,
      })
    ).toBe('disconnected');
  });

  it('throttles client presence writes while allowing immediate page, status, or heartbeat updates', () => {
    const t0 = 2_000_000;
    // First send always fires (even when nowMs < heartbeat interval and page/status match cached values)
    expect(
      shouldSendPresenceUpdate({
        nowMs: 1_000,
        lastSentMs: null,
        lastSentPage: '/month',
        lastSentStatus: 'active',
        nextPage: '/month',
        nextStatus: 'active',
      })
    ).toBe(true);

    // Same page & same status within heartbeat window -> throttled
    expect(
      shouldSendPresenceUpdate({
        nowMs: t0 + PRESENCE_HEARTBEAT_INTERVAL_MS - 1,
        lastSentMs: t0,
        lastSentPage: '/month',
        lastSentStatus: 'active',
        nextPage: '/month',
        nextStatus: 'active',
      })
    ).toBe(false);

    // Heartbeat boundary reached -> fires
    expect(
      shouldSendPresenceUpdate({
        nowMs: t0 + PRESENCE_HEARTBEAT_INTERVAL_MS,
        lastSentMs: t0,
        lastSentPage: '/month',
        lastSentStatus: 'active',
        nextPage: '/month',
        nextStatus: 'active',
      })
    ).toBe(true);

    // Page changed -> fires immediately
    expect(
      shouldSendPresenceUpdate({
        nowMs: t0 + 500,
        lastSentMs: t0,
        lastSentPage: '/month',
        lastSentStatus: 'active',
        nextPage: '/stats',
        nextStatus: 'active',
      })
    ).toBe(true);

    // Status changed (active -> idle or idle -> active) -> fires immediately
    expect(
      shouldSendPresenceUpdate({
        nowMs: t0 + 500,
        lastSentMs: t0,
        lastSentPage: '/month',
        lastSentStatus: 'active',
        nextPage: '/month',
        nextStatus: 'idle',
      })
    ).toBe(true);
  });

  it('filters stale/expired sessions (> 2 min TTL or >= 15 min abandoned) and aggregates multi-tab / multi-device status per user', () => {
    const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
    const isoOffset = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();

    const sessions: PresenceEntry[] = [
      // User A Tab 1: idle in background (updated 30s ago, last activity 5m ago)
      {
        session_id: 's-a1',
        user_id: 'user-a',
        role: 'user',
        page: '/stats',
        page_label: 'Statistik',
        status: 'idle',
        page_entered_at: isoOffset(-6 * 60_000),
        last_activity_at: isoOffset(-5 * 60_000),
        updated_at: isoOffset(-30_000),
      },
      // User A Tab 2 (phone): active right now on /month (updated 10s ago, last activity 10s ago)
      {
        session_id: 's-a2',
        user_id: 'user-a',
        role: 'user',
        page: '/month',
        page_label: 'Månadsvy',
        status: 'active',
        page_entered_at: isoOffset(-60_000),
        last_activity_at: isoOffset(-10_000),
        updated_at: isoOffset(-10_000),
      },
      // User A Tab 3 (second active tab, older activity 40s ago on /privat)
      {
        session_id: 's-a3',
        user_id: 'user-a',
        role: 'user',
        page: '/privat',
        page_label: 'Privat',
        status: 'active',
        page_entered_at: isoOffset(-90_000),
        last_activity_at: isoOffset(-40_000),
        updated_at: isoOffset(-20_000),
      },
      // User B: only idle session (fresh updated_at at exact TTL boundary, last_activity 4 min ago)
      {
        session_id: 's-b1',
        user_id: 'user-b',
        role: 'user',
        page: '/manage',
        page_label: 'Hantera Räkningar',
        status: 'active', // even if flag says active, last_activity >= 3 min -> idle!
        page_entered_at: isoOffset(-4 * 60_000),
        last_activity_at: isoOffset(-PRESENCE_IDLE_THRESHOLD_MS),
        updated_at: isoOffset(-PRESENCE_STALE_TTL_MS),
      },
      // User C: stale session (updated 2 min + 1 ms ago -> expired -> offline!)
      {
        session_id: 's-c1',
        user_id: 'user-c',
        role: 'user',
        page: '/',
        page_label: 'Startsidan',
        status: 'active',
        page_entered_at: isoOffset(-3 * 60_000),
        last_activity_at: isoOffset(-30_000),
        updated_at: isoOffset(-(PRESENCE_STALE_TTL_MS + 1)),
      },
      // User D: abandoned session (updated recently, but last_activity >= 15 min -> filtered out!)
      {
        session_id: 's-d1',
        user_id: 'user-d',
        role: 'user',
        page: '/',
        page_label: 'Startsidan',
        status: 'idle',
        page_entered_at: isoOffset(-20 * 60_000),
        last_activity_at: isoOffset(-PRESENCE_ABANDON_TIMEOUT_MS),
        updated_at: isoOffset(-10_000),
      },
      // User E: malformed timestamps (both invalid, only updated_at invalid, only last_activity_at invalid) -> all filtered out safely
      {
        session_id: 's-e1',
        user_id: 'user-e',
        role: 'user',
        page: '/',
        page_label: 'Startsidan',
        status: 'active',
        page_entered_at: 'invalid-date',
        last_activity_at: 'invalid-date',
        updated_at: 'invalid-date',
      },
      {
        session_id: 's-e2',
        user_id: 'user-e',
        role: 'user',
        page: '/',
        page_label: 'Startsidan',
        status: 'active',
        page_entered_at: isoOffset(-10_000),
        last_activity_at: 'invalid-date',
        updated_at: isoOffset(-10_000),
      },
      {
        session_id: 's-e3',
        user_id: 'user-e',
        role: 'user',
        page: '/',
        page_label: 'Startsidan',
        status: 'active',
        page_entered_at: isoOffset(-10_000),
        last_activity_at: isoOffset(-10_000),
        updated_at: 'invalid-date',
      },
      // User F: legacy PresenceEntry shape (only page_entered_at, no updated_at/last_activity_at/status)
      {
        session_id: 's-f1',
        user_id: 'user-f',
        role: 'user',
        page: '/mypages',
        page_label: 'Mina Sidor',
        page_entered_at: isoOffset(-30_000),
      },
    ];

    const fresh = filterFreshPresenceSessions(sessions, nowMs);
    expect(fresh.map((s) => s.session_id)).toEqual(['s-a1', 's-a2', 's-a3', 's-b1', 's-f1']);

    // User A: active tab wins over idle tab, most recent active tab's pageLabel wins ('Månadsvy'), counts accurate
    expect(resolveUserPresenceStatus(fresh, 'user-a', nowMs)).toEqual({
      state: 'online',
      pageLabel: 'Månadsvy',
      sessionCount: 3,
      activeSessionCount: 2,
    });

    // If User A closes Tab 2 (phone), Tab 3 is still active -> User A stays online on 'Privat'!
    const afterClosingTab2 = fresh.filter((s) => s.session_id !== 's-a2');
    expect(resolveUserPresenceStatus(afterClosingTab2, 'user-a', nowMs)).toEqual({
      state: 'online',
      pageLabel: 'Privat',
      sessionCount: 2,
      activeSessionCount: 1,
    });

    // If User A closes Tab 3 too, only idle Tab 1 remains -> 'idle' on 'Statistik'
    const onlyIdleTab1 = afterClosingTab2.filter((s) => s.session_id !== 's-a3');
    expect(resolveUserPresenceStatus(onlyIdleTab1, 'user-a', nowMs)).toEqual({
      state: 'idle',
      pageLabel: 'Statistik',
      sessionCount: 1,
      activeSessionCount: 0,
    });

    // User B: fresh but last_activity_at >= 3 min -> 'idle'
    expect(resolveUserPresenceStatus(fresh, 'user-b', nowMs)).toEqual({
      state: 'idle',
      pageLabel: 'Hantera Räkningar',
      sessionCount: 1,
      activeSessionCount: 0,
    });

    // User B with two idle tabs -> picks most recently updated idle tab's pageLabel regardless of array order, and preserves first on tie
    const twoIdleForB: PresenceEntry[] = [
      { ...sessions[3], session_id: 's-b1', status: 'idle', page_label: 'Statistik', last_activity_at: isoOffset(-10_000), updated_at: isoOffset(-15_000) },
      { ...sessions[3], session_id: 's-b2', status: 'idle', page_label: 'Hantera Räkningar', last_activity_at: isoOffset(-10_000), updated_at: isoOffset(-90_000) },
    ];
    expect(resolveUserPresenceStatus(twoIdleForB, 'user-b', nowMs)).toEqual({
      state: 'idle',
      pageLabel: 'Statistik',
      sessionCount: 2,
      activeSessionCount: 0,
    });

    // Tie-breaking stability: identical timestamps preserve the first matching entry for both active and idle
    const tiedIdle: PresenceEntry[] = [
      { ...sessions[3], session_id: 's-b1', status: 'idle', page_label: 'Statistik', last_activity_at: isoOffset(-10_000), updated_at: isoOffset(-20_000) },
      { ...sessions[3], session_id: 's-b2', status: 'idle', page_label: 'Privat', last_activity_at: isoOffset(-10_000), updated_at: isoOffset(-20_000) },
    ];
    expect(resolveUserPresenceStatus(tiedIdle, 'user-b', nowMs).pageLabel).toBe('Statistik');

    const tiedActive: PresenceEntry[] = [
      { ...sessions[1], session_id: 's-a10', status: 'active', page_label: 'Månadsvy', last_activity_at: isoOffset(-10_000), updated_at: isoOffset(-10_000) },
      { ...sessions[1], session_id: 's-a11', status: 'active', page_label: 'Privat', last_activity_at: isoOffset(-10_000), updated_at: isoOffset(-10_000) },
    ];
    expect(resolveUserPresenceStatus(tiedActive, 'user-a', nowMs).pageLabel).toBe('Månadsvy');

    // User C / D / E / unknown -> offline
    expect(resolveUserPresenceStatus(fresh, 'user-c', nowMs)).toEqual({
      state: 'offline',
      pageLabel: null,
      sessionCount: 0,
      activeSessionCount: 0,
    });
    expect(resolveUserPresenceStatus(fresh, 'user-d', nowMs).state).toBe('offline');
    expect(resolveUserPresenceStatus(fresh, 'user-e', nowMs).state).toBe('offline');
    expect(resolveUserPresenceStatus(fresh, 'user-unknown', nowMs).state).toBe('offline');

    // User F (legacy shape with recent page_entered_at) -> online
    expect(resolveUserPresenceStatus(fresh, 'user-f', nowMs)).toEqual({
      state: 'online',
      pageLabel: 'Mina Sidor',
      sessionCount: 1,
      activeSessionCount: 1,
    });
  });
});
