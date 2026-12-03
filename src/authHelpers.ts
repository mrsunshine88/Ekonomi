export type AuthStatus = 'initializing' | 'ready' | 'timed_out';

export class AuthTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'AuthTimeoutError';
  }
}

export class AuthAbortedError extends Error {
  constructor(label = 'Operation') {
    super(`${label} was aborted`);
    this.name = 'AuthAbortedError';
  }
}

/**
 * Endast INITIAL_SESSION garanterar i @supabase/auth-js att initializePromise
 * faktiskt har lösts upp. Inget annat auth-event får sätta authStatus = 'ready'.
 */
export function isAuthReadyEvent(event: string): boolean {
  return event === 'INITIAL_SESSION';
}

/**
 * Kör en asynkron operation med strikt tidsgräns och AbortSignal-stöd.
 * Städar alltid bort sin timer och kastar inga ohanterade rejections om operationen
 * avslutas sent efter timeout eller abort.
 */
export async function withTimeout<T>(
  operation: (signal: AbortSignal) => PromiseLike<T>,
  timeoutMs: number,
  label = 'Auth operation',
  externalSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new AuthAbortedError(label);
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let settled = false;

  let opPromise: Promise<T>;
  try {
    opPromise = Promise.resolve(operation(controller.signal));
  } catch (syncErr) {
    opPromise = Promise.reject(syncErr);
  }
  // Förhindra ohanterad rejection om opPromise fallerar efter att timeout/abort vunnit
  opPromise.catch(() => {});

  try {
    return await new Promise<T>((resolve, reject) => {
      timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        controller.abort();
        reject(new AuthTimeoutError(label, timeoutMs));
      }, timeoutMs);

      const handleAbortReject = () => {
        if (settled) return;
        settled = true;
        reject(new AuthAbortedError(label));
      };

      if (externalSignal) {
        externalSignal.addEventListener('abort', handleAbortReject, { once: true });
      }

      opPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    });
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Väntar angiven tid men avbryts omedelbart om extern signal aborteras eller
 * om shouldContinue() blir false när timern löser ut.
 */
export function abortableDelay(
  ms: number,
  shouldContinue: () => boolean,
  signal?: AbortSignal
): Promise<boolean> {
  if (!shouldContinue() || signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timerId);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const timerId = setTimeout(() => {
      finish(shouldContinue() && !signal?.aborted);
    }, ms);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export interface AuthGuardState {
  mounted: boolean;
  activeUserId: string | null;
  authGeneration: number;
  profileReqSeq: number;
  adminVersion: number;
  chatAgentVersion: number;
  isContextValid: (expectedUserId: string, expectedGeneration: number) => boolean;
  transitionUser: (nextUserId: string | null) => { changed: boolean; generation: number };
  bumpGeneration: () => number;
  beginProfileRequest: () => { reqSeq: number; chatAgentVerAtStart: number };
  isLatestProfileRequest: (expectedUserId: string, expectedGeneration: number, reqSeq: number) => boolean;
  canApplyProfileChatAgent: (
    expectedUserId: string,
    expectedGeneration: number,
    reqSeq: number,
    chatAgentVerAtStart: number
  ) => boolean;
  beginAdminCheck: () => { adminVerAtStart: number };
  canApplyAdminCheck: (
    expectedUserId: string,
    expectedGeneration: number,
    adminVerAtStart: number
  ) => boolean;
  acceptRealtimeAdmin: (expectedUserId: string, expectedGeneration: number) => boolean;
  acceptRealtimeChatAgent: (expectedUserId: string, expectedGeneration: number) => boolean;
  dispose: () => void;
}

/**
 * Central tillstånds- och generationsvakt för AuthContext.
 * Säkerställer att inga försenade databassvar, retries eller gamla realtime-callbacks
 * någonsin kan skriva över nyare tillstånd eller läcka mellan användare.
 */
export function createAuthGuardState(): AuthGuardState {
  const state: AuthGuardState = {
    mounted: true,
    activeUserId: null,
    authGeneration: 0,
    profileReqSeq: 0,
    adminVersion: 0,
    chatAgentVersion: 0,

    isContextValid(expectedUserId: string, expectedGeneration: number): boolean {
      return (
        state.mounted &&
        state.activeUserId === expectedUserId &&
        state.authGeneration === expectedGeneration
      );
    },

    transitionUser(nextUserId: string | null): { changed: boolean; generation: number } {
      if (state.activeUserId === nextUserId) {
        return { changed: false, generation: state.authGeneration };
      }
      state.activeUserId = nextUserId;
      state.authGeneration += 1;
      state.profileReqSeq += 1;
      state.adminVersion += 1;
      state.chatAgentVersion += 1;
      return { changed: true, generation: state.authGeneration };
    },

    bumpGeneration(): number {
      state.authGeneration += 1;
      state.profileReqSeq += 1;
      state.adminVersion += 1;
      state.chatAgentVersion += 1;
      return state.authGeneration;
    },

    beginProfileRequest(): { reqSeq: number; chatAgentVerAtStart: number } {
      state.profileReqSeq += 1;
      return {
        reqSeq: state.profileReqSeq,
        chatAgentVerAtStart: state.chatAgentVersion,
      };
    },

    isLatestProfileRequest(
      expectedUserId: string,
      expectedGeneration: number,
      reqSeq: number
    ): boolean {
      return (
        state.isContextValid(expectedUserId, expectedGeneration) &&
        state.profileReqSeq === reqSeq
      );
    },

    canApplyProfileChatAgent(
      expectedUserId: string,
      expectedGeneration: number,
      reqSeq: number,
      chatAgentVerAtStart: number
    ): boolean {
      return (
        state.isLatestProfileRequest(expectedUserId, expectedGeneration, reqSeq) &&
        state.chatAgentVersion === chatAgentVerAtStart
      );
    },

    beginAdminCheck(): { adminVerAtStart: number } {
      return { adminVerAtStart: state.adminVersion };
    },

    canApplyAdminCheck(
      expectedUserId: string,
      expectedGeneration: number,
      adminVerAtStart: number
    ): boolean {
      return (
        state.isContextValid(expectedUserId, expectedGeneration) &&
        state.adminVersion === adminVerAtStart
      );
    },

    acceptRealtimeAdmin(expectedUserId: string, expectedGeneration: number): boolean {
      if (!state.isContextValid(expectedUserId, expectedGeneration)) {
        return false;
      }
      state.adminVersion += 1;
      return true;
    },

    acceptRealtimeChatAgent(expectedUserId: string, expectedGeneration: number): boolean {
      if (!state.isContextValid(expectedUserId, expectedGeneration)) {
        return false;
      }
      state.chatAgentVersion += 1;
      return true;
    },

    dispose(): void {
      state.mounted = false;
      state.authGeneration += 1;
    },
  };

  return state;
}
