import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  AuthAbortedError,
  AuthTimeoutError,
  abortableDelay,
  createAuthGuardState,
  isAuthReadyEvent,
  withTimeout,
} from './authHelpers';

afterEach(() => {
  vi.useRealTimers();
});

describe('isAuthReadyEvent', () => {
  it('returns true only for INITIAL_SESSION and false for all other auth events', () => {
    expect(isAuthReadyEvent('INITIAL_SESSION')).toBe(true);
    expect(isAuthReadyEvent('TOKEN_REFRESHED')).toBe(false);
    expect(isAuthReadyEvent('SIGNED_IN')).toBe(false);
    expect(isAuthReadyEvent('SIGNED_OUT')).toBe(false);
    expect(isAuthReadyEvent('PASSWORD_RECOVERY')).toBe(false);
    expect(isAuthReadyEvent('USER_UPDATED')).toBe(false);
  });
});

describe('withTimeout', () => {
  it('resolves when operation completes before timeout', async () => {
    const result = await withTimeout(async () => 'ok', 1000, 'fastOp');
    expect(result).toBe('ok');
  });

  it('aborts AbortSignal and rejects with AuthTimeoutError when operation hangs', async () => {
    vi.useFakeTimers();
    let aborted = false;

    const promise = withTimeout(
      (signal) =>
        new Promise<string>(() => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
        }),
      500,
      'hangingQuery'
    );

    const rejectionExpectation = expect(promise).rejects.toBeInstanceOf(AuthTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await rejectionExpectation;
    expect(aborted).toBe(true);
  });

  it('aborts cleanly when external AbortSignal triggers (superseding older request)', async () => {
    const external = new AbortController();
    let innerAborted = false;

    const promise = withTimeout(
      (signal) =>
        new Promise<string>(() => {
          signal.addEventListener('abort', () => {
            innerAborted = true;
          });
        }),
      5000,
      'refreshHousehold',
      external.signal
    );

    external.abort();
    await expect(promise).rejects.toBeInstanceOf(AuthAbortedError);
    expect(innerAborted).toBe(true);
  });
});

describe('abortableDelay', () => {
  it('resolves true when not aborted and shouldContinue stays true', async () => {
    vi.useFakeTimers();
    const p = abortableDelay(300, () => true);
    await vi.advanceTimersByTimeAsync(300);
    await expect(p).resolves.toBe(true);
  });

  it('resolves false early when AbortSignal aborts', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const p = abortableDelay(1000, () => true, controller.signal);
    controller.abort();
    await expect(p).resolves.toBe(false);
  });

  it('resolves false if shouldContinue becomes false before timer finishes', async () => {
    vi.useFakeTimers();
    let active = true;
    const p = abortableDelay(300, () => active);
    active = false;
    await vi.advanceTimersByTimeAsync(300);
    await expect(p).resolves.toBe(false);
  });
});

describe('createAuthGuardState', () => {
  it('invalidates in-flight profile request when user signs out mid-flight', () => {
    const guard = createAuthGuardState();
    const { generation: genA } = guard.transitionUser('user-a');
    const { reqSeq } = guard.beginProfileRequest();

    expect(guard.isLatestProfileRequest('user-a', genA, reqSeq)).toBe(true);

    // User logs out while profile fetch is still in-flight
    guard.transitionUser(null);

    expect(guard.isContextValid('user-a', genA)).toBe(false);
    expect(guard.isLatestProfileRequest('user-a', genA, reqSeq)).toBe(false);
  });

  it('invalidates previous user requests and realtime callbacks on direct user switch A -> B', () => {
    const guard = createAuthGuardState();
    const { generation: genA } = guard.transitionUser('user-a');
    const { reqSeq: reqA } = guard.beginProfileRequest();
    const { adminVerAtStart: adminVerA } = guard.beginAdminCheck();

    const { changed, generation: genB } = guard.transitionUser('user-b');
    expect(changed).toBe(true);
    expect(genB).toBeGreaterThan(genA);

    // Every pending response or realtime event for A must be rejected
    expect(guard.isLatestProfileRequest('user-a', genA, reqA)).toBe(false);
    expect(guard.canApplyAdminCheck('user-a', genA, adminVerA)).toBe(false);
    expect(guard.acceptRealtimeAdmin('user-a', genA)).toBe(false);
    expect(guard.acceptRealtimeChatAgent('user-a', genA)).toBe(false);

    // Context for B is valid
    expect(guard.isContextValid('user-b', genB)).toBe(true);
  });

  it('does not reset generation on same-user TOKEN_REFRESHED transition', () => {
    const guard = createAuthGuardState();
    const { generation: genA } = guard.transitionUser('user-a');
    const { changed, generation: genAfterRefresh } = guard.transitionUser('user-a');

    expect(changed).toBe(false);
    expect(genAfterRefresh).toBe(genA);
    expect(guard.isContextValid('user-a', genA)).toBe(true);
  });

  it('prevents an older superseded fetchHousehold from overwriting a newer post-mutation refresh', () => {
    const guard = createAuthGuardState();
    const { generation } = guard.transitionUser('user-a');

    const olderReq = guard.beginProfileRequest();
    const newerPostMutationReq = guard.beginProfileRequest();

    // Older request finishes after newer request started -> must be ignored
    expect(guard.isLatestProfileRequest('user-a', generation, olderReq.reqSeq)).toBe(false);
    expect(guard.isLatestProfileRequest('user-a', generation, newerPostMutationReq.reqSeq)).toBe(true);
  });

  it('prevents older in-flight DB/RPC responses from overwriting newer realtime updates', () => {
    const guard = createAuthGuardState();
    const { generation } = guard.transitionUser('user-a');

    const { reqSeq, chatAgentVerAtStart } = guard.beginProfileRequest();
    const { adminVerAtStart } = guard.beginAdminCheck();

    // Newer realtime events arrive while DB/RPC queries are still in flight
    expect(guard.acceptRealtimeChatAgent('user-a', generation)).toBe(true);
    expect(guard.acceptRealtimeAdmin('user-a', generation)).toBe(true);

    // Profile row itself is still latest, but its older chat_agent snapshot must NOT overwrite realtime
    expect(guard.isLatestProfileRequest('user-a', generation, reqSeq)).toBe(true);
    expect(guard.canApplyProfileChatAgent('user-a', generation, reqSeq, chatAgentVerAtStart)).toBe(false);

    // Older admin RPC response must NOT overwrite newer system_admins realtime event
    expect(guard.canApplyAdminCheck('user-a', generation, adminVerAtStart)).toBe(false);
  });

  it('invalidates all pending callbacks on dispose (React StrictMode / unmount)', () => {
    const guard = createAuthGuardState();
    const { generation } = guard.transitionUser('user-a');
    const { reqSeq } = guard.beginProfileRequest();

    guard.dispose();

    expect(guard.isContextValid('user-a', generation)).toBe(false);
    expect(guard.isLatestProfileRequest('user-a', generation, reqSeq)).toBe(false);
    expect(guard.acceptRealtimeAdmin('user-a', generation)).toBe(false);
    expect(guard.acceptRealtimeChatAgent('user-a', generation)).toBe(false);
  });

  it('models GoTrueClient initializePromise + synchronous TOKEN_REFRESHED without deadlock', async () => {
    // Simulerar Supabase GoTrueClients exakta livscykel där initializePromise await:ar
    // _notifyAllSubscribers('TOKEN_REFRESHED') och getSession() await:ar initializePromise.
    let authStatus: 'initializing' | 'ready' | 'timed_out' = 'initializing';
    const guard = createAuthGuardState();
    const listeners: Array<(event: string, userId: string | null) => unknown> = [];

    let resolveRefreshFetch!: () => void;
    const refreshFetchPromise = new Promise<void>((r) => {
      resolveRefreshFetch = r;
    });

    const initializePromise = (async () => {
      await refreshFetchPromise;
      // Supabase await:ar samtliga listeners innan initializePromise löses
      await Promise.all(listeners.map((cb) => cb('TOKEN_REFRESHED', 'user-a')));
    })();

    const getSession = async () => {
      await initializePromise;
      return { userId: 'user-a' };
    };

    // Registrera strikt SYNKRON callback (som nya AuthContext)
    listeners.push((event, userId) => {
      guard.transitionUser(userId);
      if (isAuthReadyEvent(event)) {
        authStatus = 'ready';
      }
    });

    // _emitInitialSession väntar på initializePromise och skickar sedan INITIAL_SESSION
    const initialSessionEmission = (async () => {
      await initializePromise;
      await Promise.all(listeners.map((cb) => cb('INITIAL_SESSION', 'user-a')));
    })();

    resolveRefreshFetch();
    await initialSessionEmission;

    expect(authStatus).toBe('ready');
    // Nu kan profilhämtning (som anropar getSession()) slutföras direkt utan deadlock
    const session = await withTimeout(() => getSession(), 500, 'getSessionAfterInit');
    const triggeredBootstrap = session.userId === 'user-a';
    expect(triggeredBootstrap).toBe(true);
  });
});
