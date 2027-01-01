import { describe, it, expect } from 'vitest';
import {
  TOP_TOTAL_LOCK,
  TOP_TOTAL_ONLY_ACTION,
  buildSwishPaymentId,
  buildTransferPaymentId,
  getLockedAccountIds,
  getPaymentIdsToUnlock,
  parsePaymentId,
  remapPaymentId
} from './paymentIds';
import {
  createPrivateMonthSnapshot,
  createSharedMonthSnapshot,
  hasActiveSharedLock,
  isLegacyLockedPrivateMonth,
  isLegacyLockedSharedMonth,
  isPrivateMonthLockedForUser,
  resolvePersonSummaryWithSnapshot,
  resolvePrivateBillAmountWithSnapshot,
  resolveSharedBillAmountWithSnapshot,
  resolveSharedMonthCalculation
} from './snapshots';
import { createBaseFixture } from './testFixtures';
import type { AppState } from '../types';

describe('Stage 4 paymentIds.ts — exhaustive boundary coverage', () => {
  const accounts = [
    { id: 'shared_1' },
    { id: 'person_1' },
    { id: 'person_2' },
    { id: 'demo_person_1' },
    { id: 'demo_person_2' },
    { id: 'demo_shared' },
    { id: '11111111-1111-4111-8111-111111111111' },
    { id: '22222222-2222-4222-8222-222222222222' }
  ];
  const knownIds = accounts.map(a => a.id);

  it('builds canonical and legacy-compatible payment IDs', () => {
    expect(TOP_TOTAL_ONLY_ACTION).toBe('top_total_only');
    expect(buildTransferPaymentId('person_1', 'shared_1')).toBe('transfer_person_1_shared_1');
    expect(buildSwishPaymentId('person_1', 'person_2')).toBe('swish_person_1_to_person_2');
    expect(buildSwishPaymentId('andreas', 'helena')).toBe('swish_andreas_helena');
    expect(buildSwishPaymentId('helena', 'andreas')).toBe('swish_helena_andreas');
    expect(buildSwishPaymentId('andreas', 'other')).toBe('swish_andreas_to_other');
    expect(buildSwishPaymentId('helena', 'other')).toBe('swish_helena_to_other');
    expect(buildSwishPaymentId('other', 'helena')).toBe('swish_other_to_helena');
    expect(buildSwishPaymentId('other', 'andreas')).toBe('swish_other_to_andreas');
  });

  it('parses top_total_lock, underscore IDs, UUIDs, legacy swish, unknown/deleted IDs, and malformed inputs', () => {
    expect(parsePaymentId(TOP_TOTAL_LOCK, knownIds)).toEqual({ kind: 'top_total' });
    expect(parsePaymentId('transfer_demo_person_1_demo_shared', knownIds)).toEqual({
      kind: 'transfer',
      personId: 'demo_person_1',
      sharedId: 'demo_shared'
    });
    expect(parsePaymentId('transfer_11111111-1111-4111-8111-111111111111_22222222-2222-4222-8222-222222222222', knownIds)).toEqual({
      kind: 'transfer',
      personId: '11111111-1111-4111-8111-111111111111',
      sharedId: '22222222-2222-4222-8222-222222222222'
    });
    // Fallback transfer without known accounts
    expect(parsePaymentId('transfer_oldA_oldB', [])).toEqual({
      kind: 'transfer',
      personId: 'oldA',
      sharedId: 'oldB'
    });
    // Malformed transfers (leading/trailing/missing underscore)
    expect(parsePaymentId('transfer__bad', [])).toEqual({ kind: 'unknown' });
    expect(parsePaymentId('transfer_bad_', [])).toEqual({ kind: 'unknown' });
    expect(parsePaymentId('transfer_single', [])).toEqual({ kind: 'unknown' });

    // Prefix collision where first='p' matches prefix 'p_' but '1_s_1' is NOT a known account -> skips to 'p_1' + 's_1'
    expect(parsePaymentId('transfer_p_1_s_1', ['p', 'p_1', 's_1'])).toEqual({
      kind: 'transfer',
      personId: 'p_1',
      sharedId: 's_1'
    });
    // Account ID containing '_to_' resolved accurately via matchAccountPair
    expect(parsePaymentId('swish_acc_to_1_to_acc_2', ['acc_to_1', 'acc_2'])).toEqual({
      kind: 'swish',
      fromId: 'acc_to_1',
      toId: 'acc_2'
    });
    // Swish with _to_ (known underscore IDs and unknown fallback)
    expect(parsePaymentId('swish_demo_person_1_to_demo_person_2', knownIds)).toEqual({
      kind: 'swish',
      fromId: 'demo_person_1',
      toId: 'demo_person_2'
    });
    expect(parsePaymentId('swish_ghostA_to_ghostB', [])).toEqual({
      kind: 'swish',
      fromId: 'ghostA',
      toId: 'ghostB'
    });
    // Legacy swish without _to_ (known underscore IDs and unknown fallback)
    expect(parsePaymentId('swish_demo_person_1_demo_person_2', knownIds)).toEqual({
      kind: 'swish',
      fromId: 'demo_person_1',
      toId: 'demo_person_2'
    });
    expect(parsePaymentId('swish_andreas_helena', [])).toEqual({
      kind: 'swish',
      fromId: 'andreas',
      toId: 'helena'
    });
    // Malformed swish & unknown prefix
    expect(parsePaymentId('swish__to_b', [])).toEqual({ kind: 'unknown' });
    expect(parsePaymentId('swish_a_to_', [])).toEqual({ kind: 'swish', fromId: 'a', toId: 'to_' });
    expect(parsePaymentId('swish_single', [])).toEqual({ kind: 'unknown' });
    expect(parsePaymentId('swish__bad', [])).toEqual({ kind: 'unknown' });
    expect(parsePaymentId('swish_bad_', [])).toEqual({ kind: 'unknown' });
    expect(parsePaymentId('random_payment', knownIds)).toEqual({ kind: 'unknown' });
  });

  it('computes locked accounts, unlock payment lists, and remapped payment IDs accurately', () => {
    expect(getLockedAccountIds(undefined, accounts).size).toBe(0);
    expect(getLockedAccountIds({ transfer_person_1_shared_1: false }, accounts).size).toBe(0);

    const lockedTop = getLockedAccountIds({ [TOP_TOTAL_LOCK]: true }, accounts);
    expect(lockedTop.size).toBe(accounts.length);

    const lockedSubset = getLockedAccountIds(
      {
        transfer_person_1_shared_1: true,
        swish_demo_person_1_to_demo_person_2: true,
        bogus_key: true
      },
      accounts
    );
    expect([...lockedSubset].sort()).toEqual(['demo_person_1', 'demo_person_2', 'person_1', 'shared_1']);

    // getPaymentIdsToUnlock
    expect(getPaymentIdsToUnlock(undefined, 'person_1', accounts)).toEqual([]);
    const handled = {
      [TOP_TOTAL_LOCK]: true,
      transfer_person_1_shared_1: true,
      swish_person_1_to_person_2: true,
      swish_demo_person_1_to_demo_person_2: false,
      unknown_id: true
    };
    expect(getPaymentIdsToUnlock(handled, TOP_TOTAL_ONLY_ACTION, accounts)).toEqual([TOP_TOTAL_LOCK]);
    expect(getPaymentIdsToUnlock(handled, 'person_1', accounts)).toEqual([
      TOP_TOTAL_LOCK,
      'transfer_person_1_shared_1',
      'swish_person_1_to_person_2'
    ]);
    expect(getPaymentIdsToUnlock(handled, 'shared_1', accounts)).toEqual([
      TOP_TOTAL_LOCK,
      'transfer_person_1_shared_1'
    ]);
    expect(getPaymentIdsToUnlock(handled, 'person_2', accounts)).toEqual([
      TOP_TOTAL_LOCK,
      'swish_person_1_to_person_2'
    ]);
    // Demo person 1 has only a FALSE swish entry -> MUST NOT be unlocked, only TOP_TOTAL_LOCK
    expect(getPaymentIdsToUnlock(handled, 'demo_person_1', accounts)).toEqual([TOP_TOTAL_LOCK]);

    // remapPaymentId
    const idMap = new Map<string, string>([
      ['person_1', 'uuid-p1'],
      ['shared_1', 'uuid-s1']
    ]);
    expect(remapPaymentId(TOP_TOTAL_LOCK, idMap, knownIds)).toBe(TOP_TOTAL_LOCK);
    expect(remapPaymentId('transfer_person_1_shared_1', idMap, knownIds)).toBe('transfer_uuid-p1_uuid-s1');
    expect(remapPaymentId('transfer_person_2_shared_1', idMap, knownIds)).toBe('transfer_person_2_uuid-s1');
    expect(remapPaymentId('transfer_person_1_demo_shared', idMap, knownIds)).toBe('transfer_uuid-p1_demo_shared');
    expect(remapPaymentId('swish_person_1_to_person_2', idMap, knownIds)).toBe('swish_uuid-p1_to_person_2');
    expect(remapPaymentId('swish_person_2_to_person_1', idMap, knownIds)).toBe('swish_person_2_to_uuid-p1');
    expect(remapPaymentId('unrecognized_key', idMap, knownIds)).toBe('unrecognized_key');
  });
});

describe('Stage 4 snapshots.ts — immutable lock snapshots & lifecycle (SE-107, EM-22)', () => {
  it('evaluates per-user private locks and active shared locks', () => {
    expect(isPrivateMonthLockedForUser(undefined, 'u1')).toBe(false);
    expect(isPrivateMonthLockedForUser({ isLocked: true }, 'u1')).toBe(true);
    expect(isPrivateMonthLockedForUser({ isLocked: false }, 'u1')).toBe(false);
    expect(isPrivateMonthLockedForUser({ isLocked: true, lockedByUser: { u1: false, u2: true } }, 'u1')).toBe(false);
    expect(isPrivateMonthLockedForUser({ isLocked: false, lockedByUser: { u1: true } }, 'u1')).toBe(true);

    expect(hasActiveSharedLock(undefined)).toBe(false);
    expect(hasActiveSharedLock({})).toBe(false);
    expect(hasActiveSharedLock({ top_total_lock: false })).toBe(false);
    expect(hasActiveSharedLock({ top_total_lock: true })).toBe(true);
  });

  it('creates immutable shared & private snapshots and preserves locked historical figures when salaries/bills change later', () => {
    const state = createBaseFixture({
      householdProfiles: [
        { id: 'user_anna', email: 'anna@example.test', role: 'owner', person_account_id: 'acc_anna' },
        { id: 'user_erik', email: 'erik@example.test', role: 'member', person_account_id: 'acc_erik' },
        { id: 'user_unlinked', email: 'unlinked@example.test', role: 'member', person_account_id: undefined }
      ],
      incomes: [
        { id: 'i_a', userId: 'user_anna', name: 'Lön Anna', amount: 30000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_e', userId: 'user_erik', name: 'Lön Erik', amount: 24000, type: 'fixed', includeInProportionalSplit: true }
      ],
      bills: [
        { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false },
        { id: 'b_zero', name: 'Zero', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false },
        { id: 'b_orphan', name: 'Orphan', accountId: 'missing_acc', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false }
      ],
      months: {
        '2026-01': { monthId: '2026-01', billAmounts: { b_el: 1000, b_zero: 0, b_orphan: 500 }, handledPayments: { top_total_lock: true } }
      },
      privateBills: [
        { id: 'pb_gym', name: 'Gym', userId: 'user_anna', defaultAmount: 499, interval: 'all' },
        { id: 'pb_zero', name: 'ZeroPriv', userId: 'user_anna', defaultAmount: 0, interval: 'all' },
        { id: 'pb_golf', name: 'Golf', userId: 'user_erik', defaultAmount: 800, interval: 'all' }
      ],
      privateMonths: {
        '2026-01': {
          monthId: '2026-01',
          billAmounts: { pb_gym: 499, pb_zero: 0, pb_golf: 800 },
          lockedByUser: { user_anna: true, user_erik: false }
        }
      }
    });

    const sharedSnap = createSharedMonthSnapshot(state, '2026-01', '2026-01-28T12:00:00.000Z');
    expect(sharedSnap.version).toBe(1);
    expect(sharedSnap.monthId).toBe('2026-01');
    expect(sharedSnap.capturedAt).toBe('2026-01-28T12:00:00.000Z');
    expect(sharedSnap.totalShared).toBe(1000);
    expect(sharedSnap.billAmounts).toEqual({ b_el: 1000 });
    expect(sharedSnap.calculation.transfersToShared.acc_anna.acc_shared).toBe(555.56);
    expect(sharedSnap.calculation.transfersToShared.acc_erik.acc_shared).toBe(444.44);
    expect(sharedSnap.personSummaries.user_anna).toEqual({ totalIncome: 30000, sharedExpense: 555.56 });
    expect(sharedSnap.personSummaries.user_erik).toEqual({ totalIncome: 24000, sharedExpense: 444.44 });

    const privSnap = createPrivateMonthSnapshot(state, '2026-01', 'user_anna', '2026-01-28T12:00:00.000Z');
    expect(privSnap).toEqual({
      version: 1,
      monthId: '2026-01',
      userId: 'user_anna',
      capturedAt: '2026-01-28T12:00:00.000Z',
      billAmounts: { pb_gym: 499 },
      totalPrivateCost: 499
    });

    // Attach snapshots, then raise Anna's fixed salary to 50 000 & change private Gym default to 999!
    const mutatedState: AppState = {
      ...state,
      incomes: [
        { id: 'i_a', userId: 'user_anna', name: 'Lön Anna', amount: 50000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_e', userId: 'user_erik', name: 'Lön Erik', amount: 24000, type: 'fixed', includeInProportionalSplit: true }
      ],
      months: {
        '2026-01': { ...state.months['2026-01'], lockSnapshot: sharedSnap }
      },
      privateBills: [
        { id: 'pb_gym', name: 'Gym', userId: 'user_anna', defaultAmount: 999, interval: 'all' },
        { id: 'pb_golf', name: 'Golf', userId: 'user_erik', defaultAmount: 800, interval: 'all' }
      ],
      privateMonths: {
        '2026-01': {
          ...state.privateMonths!['2026-01'],
          billAmounts: { pb_gym: 999, pb_golf: 800 },
          lockSnapshotsByUser: { user_anna: privSnap }
        }
      }
    };

    // Locked month with snapshot stays 100% IMMUNE to later salary & bill changes!
    const frozenCalc = resolveSharedMonthCalculation(mutatedState, '2026-01');
    expect(frozenCalc.transfersToShared.acc_anna.acc_shared).toBe(555.56);
    expect(frozenCalc.transfersToShared.acc_erik.acc_shared).toBe(444.44);

    const frozenAnnaSummary = resolvePersonSummaryWithSnapshot(mutatedState, '2026-01', 'user_anna');
    expect(frozenAnnaSummary).toEqual({
      totalIncome: 30000,
      sharedExpense: 555.56,
      privateExpense: 499,
      totalExpense: 1054.56,
      leftover: 28945.44
    });

    // Erik has shared snapshot but NO private snapshot -> frozen shared + live private (800)
    const erikSummary = resolvePersonSummaryWithSnapshot(mutatedState, '2026-01', 'user_erik');
    expect(erikSummary).toEqual({
      totalIncome: 24000,
      sharedExpense: 444.44,
      privateExpense: 800,
      totalExpense: 1244.44,
      leftover: 22755.56
    });

    // When shared month is unlocked (handledPayments = false), live calculation takes over
    const unlockedState: AppState = {
      ...mutatedState,
      months: {
        '2026-01': { ...mutatedState.months['2026-01'], handledPayments: { top_total_lock: false } }
      }
    };
    const liveCalc = resolveSharedMonthCalculation(unlockedState, '2026-01');
    expect(liveCalc.transfersToShared.acc_anna.acc_shared).toBe(675.68);
    // Anna still has private snapshot active, shared live -> uses live income/shared + frozen private (499)!
    expect(resolvePersonSummaryWithSnapshot(unlockedState, '2026-01', 'user_anna')).toEqual({
      totalIncome: 50000,
      sharedExpense: 675.68,
      privateExpense: 499,
      totalExpense: 1174.68,
      leftover: 48825.32
    });

    // When member leaves household later (removed from householdProfiles), frozen shared snapshot still works!
    const departedMemberState: AppState = {
      ...mutatedState,
      householdProfiles: [{ id: 'user_erik', person_account_id: 'acc_erik' }]
    };
    expect(resolvePersonSummaryWithSnapshot(departedMemberState, '2026-01', 'user_anna')).toEqual({
      totalIncome: 30000,
      sharedExpense: 555.56,
      privateExpense: 499,
      totalExpense: 1054.56,
      leftover: 28945.44
    });
    expect(resolvePersonSummaryWithSnapshot(departedMemberState, '2026-01', 'user_ghost')).toBeNull();

    // Missing optional arrays in createSharedMonthSnapshot / createPrivateMonthSnapshot
    const minimalState: AppState = {
      accounts: [{ id: 'acc_shared', name: 'Huskonto', type: 'shared' }],
      bills: [],
      months: {},
      householdProfiles: undefined,
      privateBills: undefined,
      privateMonths: undefined
    };
    expect(createSharedMonthSnapshot(minimalState, '2026-04').personSummaries).toEqual({});
    expect(createPrivateMonthSnapshot(minimalState, '2026-04', 'u1').totalPrivateCost).toBe(0);
    // Neither snapshot active & missing month / missing privateMonths
    expect(resolveSharedMonthCalculation(state, '2026-99').swishes).toEqual([]);
    expect(resolvePersonSummaryWithSnapshot(state, '2026-01', 'user_anna')?.totalExpense).toBe(1054.56);
    expect(resolvePersonSummaryWithSnapshot({ ...state, privateMonths: undefined }, '2026-01', 'user_anna')?.privateExpense).toBe(499);
    // Locked private month with no lockSnapshotsByUser falls back to live private expense
    const lockedNoSnap: AppState = {
      ...state,
      privateMonths: { '2026-01': { monthId: '2026-01', billAmounts: { pb_gym: 499 }, isLocked: true } }
    };
    expect(resolvePersonSummaryWithSnapshot(lockedNoSnap, '2026-01', 'user_anna')?.privateExpense).toBe(499);
    // Unlinked user with active private snapshot only -> returns null (no linked person account)
    const privOnlyUnlinked: AppState = {
      ...unlockedState,
      householdProfiles: []
    };
    expect(resolvePersonSummaryWithSnapshot(privOnlyUnlinked, '2026-01', 'user_anna')).toBeNull();
    // Departed member with shared snapshot ONLY (private unlocked) -> privateExpense = 0
    const sharedOnlyDeparted: AppState = {
      ...departedMemberState,
      privateMonths: { '2026-01': { monthId: '2026-01', billAmounts: {}, lockedByUser: { user_anna: false } } }
    };
    expect(resolvePersonSummaryWithSnapshot(sharedOnlyDeparted, '2026-01', 'user_anna')).toEqual({
      totalIncome: 30000,
      sharedExpense: 555.56,
      privateExpense: 0,
      totalExpense: 555.56,
      leftover: 29444.44
    });

    // resolveSharedBillAmountWithSnapshot & resolvePrivateBillAmountWithSnapshot (Defect #4)
    const billEl = state.bills[0];
    const billMissing = { id: 'b_added_later', defaultAmount: 777, interval: 'all' as const };
    // Locked with snapshot -> frozen 1000, added-later bill -> 0
    expect(resolveSharedBillAmountWithSnapshot({ ...billEl, defaultAmount: 9999 }, '2026-01', mutatedState.months['2026-01'])).toBe(1000);
    expect(resolveSharedBillAmountWithSnapshot(billMissing, '2026-01', mutatedState.months['2026-01'])).toBe(0);
    // Unlocked -> live amount
    expect(resolveSharedBillAmountWithSnapshot(billMissing, '2026-01', unlockedState.months['2026-01'])).toBe(777);
    expect(resolveSharedBillAmountWithSnapshot(billMissing, '2026-01', undefined)).toBe(777);

    // Private snapshot bill amount resolution
    const pGym = mutatedState.privateBills![0]; // defaultAmount raised to 999, snapshot has 499
    const pMissing = { id: 'pb_new', defaultAmount: 333, interval: 'all' as const };
    expect(resolvePrivateBillAmountWithSnapshot(pGym, '2026-01', mutatedState.privateMonths!['2026-01'], 'user_anna')).toBe(499);
    expect(resolvePrivateBillAmountWithSnapshot(pMissing, '2026-01', mutatedState.privateMonths!['2026-01'], 'user_anna')).toBe(0);
    // Locked without snapshot -> live
    expect(resolvePrivateBillAmountWithSnapshot(pMissing, '2026-01', lockedNoSnap.privateMonths!['2026-01'], 'user_anna')).toBe(333);
    // Unlocked (Erik) -> live
    expect(resolvePrivateBillAmountWithSnapshot(pMissing, '2026-01', mutatedState.privateMonths!['2026-01'], 'user_erik')).toBe(333);
    // Unlocked (Anna) even if stale lockSnapshotsByUser entry exists -> MUST use live amount, never stale snapshot!
    const unlockedPrivateWithStaleSnap = {
      ...mutatedState.privateMonths!['2026-01'],
      lockedByUser: { user_anna: false }
    };
    expect(resolvePrivateBillAmountWithSnapshot(pGym, '2026-01', unlockedPrivateWithStaleSnap, 'user_anna')).toBe(999);
  });

  it('SE-107 (Alternativ B): isLegacyLockedSharedMonth & isLegacyLockedPrivateMonth return true ONLY for non-demo locked months without snapshots', () => {
    const state = createBaseFixture();
    const sharedSnap = createSharedMonthSnapshot(state, '2026-01');
    const privSnap = createPrivateMonthSnapshot(state, '2026-01', 'user_anna');

    // Shared month cases
    expect(isLegacyLockedSharedMonth(undefined)).toBe(false);
    expect(isLegacyLockedSharedMonth({ handledPayments: {} })).toBe(false);
    expect(isLegacyLockedSharedMonth({ handledPayments: { top_total_lock: false } })).toBe(false);
    expect(isLegacyLockedSharedMonth({ handledPayments: { top_total_lock: true } })).toBe(true);
    expect(isLegacyLockedSharedMonth({ handledPayments: { top_total_lock: true }, lockSnapshot: undefined })).toBe(true);
    expect(isLegacyLockedSharedMonth({ handledPayments: { top_total_lock: true }, lockSnapshot: sharedSnap })).toBe(false);
    expect(isLegacyLockedSharedMonth({ handledPayments: { top_total_lock: true } }, true)).toBe(false); // demo mode suppressed
    expect(isLegacyLockedSharedMonth({ handledPayments: { top_total_lock: true } }, false)).toBe(true);

    // Private month cases
    expect(isLegacyLockedPrivateMonth(undefined, 'user_anna')).toBe(false);
    expect(isLegacyLockedPrivateMonth({ isLocked: false }, 'user_anna')).toBe(false);
    expect(isLegacyLockedPrivateMonth({ isLocked: true }, 'user_anna')).toBe(true);
    expect(isLegacyLockedPrivateMonth({ lockedByUser: { user_anna: true, user_erik: false } }, 'user_anna')).toBe(true);
    expect(isLegacyLockedPrivateMonth({ lockedByUser: { user_anna: true, user_erik: false } }, 'user_erik')).toBe(false);
    expect(
      isLegacyLockedPrivateMonth(
        { lockedByUser: { user_anna: true }, lockSnapshotsByUser: { user_anna: privSnap } },
        'user_anna'
      )
    ).toBe(false);
    // Partner's snapshot does NOT suppress notice for user_erik if user_erik is locked without own snapshot
    expect(
      isLegacyLockedPrivateMonth(
        { lockedByUser: { user_anna: true, user_erik: true }, lockSnapshotsByUser: { user_anna: privSnap } },
        'user_erik'
      )
    ).toBe(true);
    // Demo mode suppressed
    expect(isLegacyLockedPrivateMonth({ lockedByUser: { user_anna: true } }, 'user_anna', true)).toBe(false);
    expect(isLegacyLockedPrivateMonth({ lockedByUser: { user_anna: true } }, 'user_anna', false)).toBe(true);
  });

  it('SE-022 Locked-Month History: preserves frozen snapshot while locked, then recalculates and re-locks accurately on unlock + re-lock', () => {
    const baseState = createBaseFixture({
      accounts: [
        { id: 'acc_hus', name: 'Hus kontot', type: 'shared', transferMethod: 'transfer' },
        { id: 'acc_andreas', name: 'Andreas konto', type: 'person', transferMethod: 'swish' },
        { id: 'acc_helena', name: 'Helenas konto', type: 'person', transferMethod: 'swish' }
      ],
      bills: [
        { id: 'b_aff', name: 'Affärsverken', accountId: 'acc_hus', splitType: 'equal', interval: 'odd', defaultAmount: 0, warnIfZero: false },
        { id: 'b_bah', name: 'Bahnof', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 419, warnIfZero: false },
        { id: 'b_bok_a', name: 'Bokvar (A)', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 48, warnIfZero: false, isAutoTransfer: 'acc_andreas' },
        { id: 'b_bok_h', name: 'Bokvar (H)', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 48, warnIfZero: false, isAutoTransfer: 'acc_helena' },
        { id: 'b_eon', name: 'Eon', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false },
        { id: 'b_lfh', name: 'LF hem', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 421, warnIfZero: false, isAutoTransfer: 'acc_helena' },
        { id: 'b_lfp', name: 'LF hypotek', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false },
        { id: 'b_th', name: 'Trygghansa', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 570, warnIfZero: false, isAutoTransfer: 'acc_helena' }
      ],
      months: {
        '2027-01': {
          monthId: '2027-01',
          billAmounts: { b_aff: 644, b_bah: 679, b_eon: 6614, b_lfp: 2821 },
          handledPayments: { top_total_lock: true },
          // Simulerar historisk snapshot låst före fixen (får inte skrivas över automatiskt så länge månaden är låst)
          lockSnapshot: {
            version: 1,
            monthId: '2027-01',
            capturedAt: '2026-12-26T16:13:19.291Z',
            billAmounts: { b_aff: 644, b_bah: 679, b_bok_a: 48, b_bok_h: 48, b_eon: 6614, b_lfh: 421, b_lfp: 2821, b_th: 570 },
            calculation: {
              transfersToShared: {
                acc_helena: { acc_hus: 5403 },
                acc_andreas: { acc_hus: 5898.5 }
              },
              swishes: []
            },
            totalShared: 11845,
            personSummaries: {}
          }
        }
      }
    });

    // 1. Medan månaden är låst med snapshot bevaras den frusna historiken oförändrad
    const lockedRes = resolveSharedMonthCalculation(baseState, '2027-01');
    expect(lockedRes.transfersToShared.acc_helena.acc_hus).toBe(5403);
    expect(lockedRes.transfersToShared.acc_andreas.acc_hus).toBe(5898.5);

    // 2. Vid upplåsning (handledPayments rensas & lockSnapshot tas bort) räknar motorn live med korrigerad regel
    const unlockedState: AppState = {
      ...baseState,
      months: {
        '2027-01': {
          ...baseState.months['2027-01'],
          handledPayments: {},
          lockSnapshot: undefined
        }
      }
    };
    const unlockedRes = resolveSharedMonthCalculation(unlockedState, '2027-01');
    expect(unlockedRes.transfersToShared.acc_helena.acc_hus).toBe(4883.5);
    expect(unlockedRes.transfersToShared.acc_andreas.acc_hus).toBe(5874.5);

    // 3. Vid omlåsning skapas ny oföränderlig snapshot med de korrekta beloppen
    const newSnapshot = createSharedMonthSnapshot(unlockedState, '2027-01');
    expect(newSnapshot.calculation.transfersToShared.acc_helena.acc_hus).toBe(4883.5);
    expect(newSnapshot.calculation.transfersToShared.acc_andreas.acc_hus).toBe(5874.5);

    const relockedState: AppState = {
      ...unlockedState,
      months: {
        '2027-01': {
          ...unlockedState.months['2027-01'],
          handledPayments: { top_total_lock: true },
          lockSnapshot: newSnapshot
        }
      }
    };
    const relockedRes = resolveSharedMonthCalculation(relockedState, '2027-01');
    expect(relockedRes.transfersToShared.acc_helena.acc_hus).toBe(4883.5);
    expect(relockedRes.transfersToShared.acc_andreas.acc_hus).toBe(5874.5);
  });
});
