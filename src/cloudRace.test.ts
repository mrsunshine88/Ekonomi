import { describe, it, expect, vi, beforeEach } from 'vitest';

type Deferred<T> = { promise: Promise<T>; resolve: (val: T) => void };
function createDeferred<T>(): Deferred<T> {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const accountsDeferreds: Array<{ householdId: string; deferred: Deferred<{ data: unknown[] }> }> = [];
const removedChannels: string[] = [];

vi.mock('./supabase', () => {
  const makeQuery = (table: string) => {
    let eqHousehold = '';
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: string) => {
        if (col === 'household_id' || col === 'id') eqHousehold = val;
        return builder;
      },
      gte: () => builder,
      lte: () => builder,
      limit: () => {
        if (table === 'accounts') {
          const d = createDeferred<{ data: unknown[] }>();
          accountsDeferreds.push({ householdId: eqHousehold, deferred: d });
          return d.promise;
        }
        return Promise.resolve({ data: [] });
      },
      single: () => Promise.resolve({ data: null }),
      maybeSingle: () => Promise.resolve({ data: null }),
      then: (onFulfilled: (v: { data: unknown[] }) => unknown) => {
        if (table === 'accounts') {
          return Promise.resolve({
            data: [{ id: `acc_${eqHousehold}`, name: `Konto ${eqHousehold}`, type: 'shared', transfer_method: 'transfer' }],
          }).then(onFulfilled);
        }
        return Promise.resolve({ data: [] }).then(onFulfilled);
      },
    };
    return builder;
  };

  return {
    supabase: {
      from: (table: string) => makeQuery(table),
      channel: (name: string) => {
        const ch = {
          topic: name,
          on: () => ch,
          subscribe: () => ch,
        };
        return ch;
      },
      removeChannel: (ch: { topic?: string }) => {
        if (ch?.topic) removedChannels.push(ch.topic);
      },
    },
  };
});

import { useStore } from './store';

beforeEach(() => {
  accountsDeferreds.length = 0;
  removedChannels.length = 0;
  useStore.getState().cleanup();
});

describe('useStore initCloud race condition protection', () => {
  it('ignores in-flight loadCloud response if user logs out before queries settle', async () => {
    useStore.getState().initCloud('hh-user-a', 'user-a');
    expect(accountsDeferreds).toHaveLength(1);
    expect(accountsDeferreds[0].householdId).toBe('hh-user-a');

    // Användaren loggar ut medan initCloud pågår
    useStore.getState().cleanup();

    // Försenat svar för user-a anländer efter utloggning
    accountsDeferreds[0].deferred.resolve({ data: [{ id: 'acc_a' }] });
    await new Promise((r) => setTimeout(r, 20));

    const snap = useStore.getState();
    expect(snap.userId).toBeNull();
    expect(snap.householdId).toBeNull();
    expect(snap.isCloudLoaded).toBe(false);
    expect(snap.state.accounts.some((a) => a.id === 'acc_hh-user-a')).toBe(false);
  });

  it('ignores stale User A cloud response after switching directly to User B', async () => {
    useStore.getState().initCloud('hh-user-a', 'user-a');
    expect(accountsDeferreds).toHaveLength(1);

    // Direkt byte till User B innan User A:s anrop hunnit svara
    useStore.getState().initCloud('hh-user-b', 'user-b');
    expect(accountsDeferreds).toHaveLength(2);

    // User B svarar först
    accountsDeferreds[1].deferred.resolve({ data: [{ id: 'acc_b' }] });
    await new Promise((r) => setTimeout(r, 20));

    expect(useStore.getState().userId).toBe('user-b');
    expect(useStore.getState().householdId).toBe('hh-user-b');
    expect(useStore.getState().state.accounts[0].id).toBe('acc_hh-user-b');

    // Nu anländer User A:s försenade svar -> får INTE skriva över User B:s data!
    accountsDeferreds[0].deferred.resolve({ data: [{ id: 'acc_a' }] });
    await new Promise((r) => setTimeout(r, 20));

    const snap = useStore.getState();
    expect(snap.userId).toBe('user-b');
    expect(snap.householdId).toBe('hh-user-b');
    expect(snap.state.accounts[0].id).toBe('acc_hh-user-b');
    expect(snap.state.accounts.some((a) => a.id === 'acc_hh-user-a')).toBe(false);
  });
});
