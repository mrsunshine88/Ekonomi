import { describe, it, expect } from 'vitest';
import {
  allocateBillSharesOre,
  allocateOreByWeights,
  calculateLoanProgress,
  compareIds,
  daysInMonth,
  fromOre,
  getBillPaidHistory,
  getBudgetMonthForPayDate,
  hasExplicitBillAmount,
  isBillActiveInMonth,
  isBillMissingInMonth,
  isBillScheduledInMonth,
  isLeapYear,
  normalizeLoanBreakdown,
  resolveBillAmount,
  resolvePersonIncomes,
  resolveUserMonthlyIncome,
  sortByIdAsc,
  toOre
} from './rules';
import { calculateMonth, calculatePersonMonthlySummary } from './calculator';
import { safeParseAccount, safeParseAmount, safeParseBill, safeParsePrivateBill } from '../validators';
import { createBaseFixture } from './testFixtures';
import type { Account, AppState, BillDefinition } from '../types';

describe('Engine rules, calculator & validators boundary coverage', () => {
  it('toOre & fromOre handle non-finite, zero, negative, and positive values without -0', () => {
    expect(toOre(NaN)).toBe(0);
    expect(toOre(Infinity)).toBe(0);
    expect(toOre(-Infinity)).toBe(0);
    expect(toOre(-10)).toBe(0);
    expect(toOre(0)).toBe(0);
    expect(Object.is(toOre(-0), 0)).toBe(true);
    expect(toOre(12.345)).toBe(1235);
    expect(Object.is(fromOre(0), 0)).toBe(true);
    expect(Object.is(fromOre(-0), 0)).toBe(true);
    expect(fromOre(1235)).toBe(12.35);
    expect(fromOre(-500)).toBe(-5);
  });

  it('isLeapYear, daysInMonth & getBudgetMonthForPayDate cover leap centuries, invalid dates, and ISO strings', () => {
    expect(isLeapYear(2024)).toBe(true);
    expect(isLeapYear(2025)).toBe(false);
    expect(isLeapYear(1900)).toBe(false);
    expect(isLeapYear(2000)).toBe(true);

    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2025, 2)).toBe(28);
    expect(daysInMonth(2025, 4)).toBe(30);
    expect(daysInMonth(2025, 1)).toBe(31);

    expect(getBudgetMonthForPayDate(undefined)).toBeNull();
    expect(getBudgetMonthForPayDate('')).toBeNull();
    expect(getBudgetMonthForPayDate('not-a-date')).toBeNull();
    expect(getBudgetMonthForPayDate('2026-00-15')).toBeNull();
    expect(getBudgetMonthForPayDate('2026-13-15')).toBeNull();
    expect(getBudgetMonthForPayDate('2026-02-29')).toBeNull();
    expect(getBudgetMonthForPayDate('2026-03-00')).toBeNull();
    expect(getBudgetMonthForPayDate('2026-03-32')).toBeNull();
    expect(getBudgetMonthForPayDate('2026-03-01extra')).toBeNull();
    expect(getBudgetMonthForPayDate('prefix2026-03-01')).toBeNull();

    expect(getBudgetMonthForPayDate(' 2026-03-01 ')).toBe('2026-04');
    expect(getBudgetMonthForPayDate('2026-03-31T23:59:59Z')).toBe('2026-04');
    expect(getBudgetMonthForPayDate('2025-12-31')).toBe('2026-01');
    expect(getBudgetMonthForPayDate('2028-02-29')).toBe('2028-03');
    expect(getBudgetMonthForPayDate('2026-01-01')).toBe('2026-02');
    expect(getBudgetMonthForPayDate('2026-09-15')).toBe('2026-10');
  });

  it('isBillScheduledInMonth, hasExplicitBillAmount, isBillActiveInMonth, resolveBillAmount, isBillMissingInMonth, getBillPaidHistory', () => {
    expect(isBillScheduledInMonth({ interval: 'all' }, '2026-04')).toBe(true);
    expect(isBillScheduledInMonth({ interval: 'odd' }, '2026-03')).toBe(true);
    expect(isBillScheduledInMonth({ interval: 'odd' }, '2026-04')).toBe(false);
    expect(isBillScheduledInMonth({ interval: 'even' }, '2026-04')).toBe(true);
    expect(isBillScheduledInMonth({ interval: 'even' }, '2026-03')).toBe(false);
    expect(isBillScheduledInMonth({ interval: 'custom', customMonths: [4, 10] }, '2026-04')).toBe(true);
    expect(isBillScheduledInMonth({ interval: 'custom', customMonths: [4, 10] }, '2026-05')).toBe(false);
    expect(isBillScheduledInMonth({ interval: 'custom' }, '2026-04')).toBe(false);

    expect(hasExplicitBillAmount(undefined, 'b1')).toBe(false);
    expect(hasExplicitBillAmount({}, 'b1')).toBe(false);
    expect(hasExplicitBillAmount({ billAmounts: {} }, 'b1')).toBe(false);
    expect(hasExplicitBillAmount({ billAmounts: { b1: undefined as unknown as number } }, 'b1')).toBe(false);
    expect(hasExplicitBillAmount({ billAmounts: { b1: 0 } }, 'b1')).toBe(true);

    const activeBill: BillDefinition = {
      id: 'b1', name: 'El', accountId: 'acc_shared', splitType: 'equal', interval: 'even',
      defaultAmount: 500, warnIfZero: true, startMonth: '2026-02', endMonth: '2026-06'
    };

    expect(isBillActiveInMonth(activeBill, '2026-01', undefined)).toBe(false);
    expect(isBillActiveInMonth(activeBill, '2026-02', undefined)).toBe(true);
    expect(isBillActiveInMonth(activeBill, '2026-05', undefined)).toBe(true);
    expect(isBillActiveInMonth(activeBill, '2026-06', undefined)).toBe(false);
    expect(isBillActiveInMonth({ ...activeBill, isArchived: true }, '2026-04', { billAmounts: { b1: 0 } })).toBe(false);
    expect(isBillActiveInMonth({ ...activeBill, isArchived: true }, '2026-04', { billAmounts: { b1: 100 } })).toBe(true);

    expect(resolveBillAmount(activeBill, '2026-01', undefined)).toBe(0);
    expect(resolveBillAmount(activeBill, '2026-02', undefined)).toBe(500);
    expect(resolveBillAmount(activeBill, '2026-03', undefined)).toBe(0);
    expect(resolveBillAmount(activeBill, '2026-04', { billAmounts: { b1: 0 } })).toBe(0);
    expect(resolveBillAmount(activeBill, '2026-03', { billAmounts: { b1: 250 } })).toBe(250);

    // isBillMissingInMonth boundaries
    expect(isBillMissingInMonth({ ...activeBill, warnIfZero: false }, '2026-04', { billAmounts: { b1: 0 } })).toBe(false);
    expect(isBillMissingInMonth({ ...activeBill, isArchived: true }, '2026-04', { billAmounts: { b1: 0 } })).toBe(false);
    expect(isBillMissingInMonth(activeBill, '2026-01', { billAmounts: { b1: 0 } })).toBe(false);
    expect(isBillMissingInMonth(activeBill, '2026-06', { billAmounts: { b1: 0 } })).toBe(false);
    expect(isBillMissingInMonth(activeBill, '2026-03', { billAmounts: { b1: 0 } })).toBe(false);
    expect(isBillMissingInMonth(activeBill, '2026-04', { billAmounts: { b1: 0 } })).toBe(true);
    expect(isBillMissingInMonth(activeBill, '2026-04', { billAmounts: { b1: 10 } })).toBe(false);
    // startMonth boundary on an 'all'-interval bill (kills startMonth > monthId -> >= / false mutants)
    const allBoundedBill: BillDefinition = { ...activeBill, interval: 'all', defaultAmount: 0 };
    expect(isBillMissingInMonth(allBoundedBill, '2026-01', undefined)).toBe(false);
    expect(isBillMissingInMonth(allBoundedBill, '2026-02', undefined)).toBe(true);

    // getBillPaidHistory excludes months >= currentMonth, before startMonth, and 0 amounts, sorted chronologically
    const hist = getBillPaidHistory(activeBill, '2026-05', {
      '2026-04': { billAmounts: { b1: 420 } },
      '2026-01': { billAmounts: {} },
      '2026-02': { billAmounts: { b1: 310 } },
      '2026-03': { billAmounts: { b1: 0 } },
      '2026-05': { billAmounts: { b1: 999 } }
    });
    expect(hist).toEqual([310, 420]);
  });

  it('normalizeLoanBreakdown & calculateLoanProgress cover all clamping and null/NaN edge cases', () => {
    expect(normalizeLoanBreakdown(0, 500, 45)).toEqual({ amount: 0, amortization: 0, fee: 0, interest: 0 });
    expect(normalizeLoanBreakdown(-50, 10, 5)).toEqual({ amount: 0, amortization: 0, fee: 0, interest: 0 });
    expect(normalizeLoanBreakdown(1000, undefined, undefined)).toEqual({ amount: 1000, amortization: 1000, fee: 0, interest: 0 });
    expect(normalizeLoanBreakdown(1000, null, null)).toEqual({ amount: 1000, amortization: 1000, fee: 0, interest: 0 });
    expect(normalizeLoanBreakdown(1000, Number.NaN, Number.NaN)).toEqual({ amount: 1000, amortization: 1000, fee: 0, interest: 0 });
    expect(normalizeLoanBreakdown(3500, 2500, 45)).toEqual({ amount: 3500, amortization: 2500, fee: 45, interest: 955 });
    expect(normalizeLoanBreakdown(1000, 980, 50)).toEqual({ amount: 1000, amortization: 980, fee: 20, interest: 0 });

    expect(calculateLoanProgress(500, 0)).toEqual({ paidSoFar: 500, remaining: 0, progress: 0 });
    expect(calculateLoanProgress(2500, 100000)).toEqual({ paidSoFar: 2500, remaining: 97500, progress: 2.5 });
    expect(calculateLoanProgress(120000, 100000)).toEqual({ paidSoFar: 120000, remaining: 0, progress: 100 });
  });

  it('sortByIdAsc, allocateOreByWeights, allocateBillSharesOre, resolveUserMonthlyIncome & resolvePersonIncomes edge cases', () => {
    expect(compareIds('a', 'b')).toBe(-1);
    expect(compareIds('b', 'a')).toBe(1);
    expect(compareIds('a', 'a')).toBe(0);
    expect(sortByIdAsc([{ id: 'b' }, { id: 'a' }, { id: 'a' }]).map(x => x.id)).toEqual(['a', 'a', 'b']);

    expect(allocateOreByWeights(-50, [{ id: 'a', weight: 1 }])).toEqual({ a: 0 });
    expect(allocateOreByWeights(0, [{ id: 'a', weight: 1 }])).toEqual({ a: 0 });
    expect(allocateOreByWeights(100, [])).toEqual({});
    expect(allocateOreByWeights(100, [{ id: 'a', weight: 0 }, { id: 'b', weight: 0 }])).toEqual({ a: 0, b: 0 });
    expect(allocateOreByWeights(100, [{ id: 'a', weight: 1 }, { id: 'b', weight: 1 }])).toEqual({ a: 50, b: 50 });

    const persons: Account[] = [
      { id: 'p1', name: 'P1', type: 'person' },
      { id: 'p2', name: 'P2', type: 'person' }
    ];
    expect(allocateBillSharesOre(-50, { splitType: 'p1' }, persons, {}, 0)).toEqual({ p1: 0, p2: 0 });
    expect(allocateBillSharesOre(0, { splitType: 'equal' }, persons, {}, 0)).toEqual({ p1: 0, p2: 0 });
    expect(allocateBillSharesOre(100, { splitType: 'equal' }, [], {}, 0)).toEqual({});
    expect(allocateBillSharesOre(100, { splitType: 'custom', customSplit: undefined }, persons, {}, 0)).toEqual({ p1: 50, p2: 50 });
    expect(allocateBillSharesOre(100, { splitType: 'custom', customSplit: { p1: 100, p2: 0 } }, persons, {}, 0)).toEqual({ p1: 100, p2: 0 });
    expect(allocateBillSharesOre(100, { splitType: 'custom', customSplit: { p1: Infinity, p2: 0 } }, persons, {}, 0)).toEqual({ p1: 50, p2: 50 });
    expect(allocateBillSharesOre(100, { splitType: 'p1' }, persons, {}, 0)).toEqual({ p1: 100, p2: 0 });
    expect(allocateBillSharesOre(100, { splitType: 'deleted_person' }, persons, {}, 0)).toEqual({ p1: 50, p2: 50 });

    // Default proportionalOnly=true excludes includeInProportionalSplit: false
    expect(resolvePersonIncomes(createBaseFixture(), '2026-04')).toEqual({
      personIncomes: { acc_anna: 36000, acc_erik: 24000 },
      totalHouseholdIncome: 60000
    });
    expect(resolvePersonIncomes(createBaseFixture({ accounts: [], incomes: undefined }), '2026-04')).toEqual({
      personIncomes: {},
      totalHouseholdIncome: 0
    });

    // Backwards-compatible fallback: income.userId === personAccount.id directly without householdProfiles
    const directState = createBaseFixture({
      householdProfiles: undefined,
      incomes: [
        { id: 'd1', userId: 'acc_anna', name: 'Direkt', amount: 30000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'd2', userId: 'acc_erik', name: 'Direkt', amount: 10000, type: 'variable', payDate: '2026-03-15', includeInProportionalSplit: true },
        { id: 'd3', userId: 'acc_erik', name: 'Fel månad', amount: 99999, type: 'variable', payDate: '2026-02-15', includeInProportionalSplit: true }
      ]
    });
    expect(resolvePersonIncomes(directState, '2026-04', true)).toEqual({
      personIncomes: { acc_anna: 30000, acc_erik: 10000 },
      totalHouseholdIncome: 40000
    });

    // resolveUserMonthlyIncome deduplicates income IDs and separates proportionalOnly true vs false
    const incState = createBaseFixture({
      incomes: [
        { id: 'dup', userId: 'user_anna', name: 'Fast', amount: 10000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'dup', userId: 'user_anna', name: 'Fast dup', amount: 10000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'ex', userId: 'user_anna', name: 'Exkl', amount: 2000, type: 'fixed', includeInProportionalSplit: false },
        { id: 'var_hit', userId: 'user_anna', name: 'Var hit', amount: 3000, type: 'variable', payDate: '2026-03-10', includeInProportionalSplit: true },
        { id: 'var_miss', userId: 'user_anna', name: 'Var miss', amount: 9000, type: 'variable', payDate: '2026-02-10', includeInProportionalSplit: true },
        { id: 'other', userId: 'user_erik', name: 'Erik', amount: 50000, type: 'fixed', includeInProportionalSplit: true }
      ]
    });
    expect(resolveUserMonthlyIncome(incState, 'user_anna', '2026-04', true)).toBe(13000);
    expect(resolveUserMonthlyIncome(incState, 'user_anna', '2026-04', false)).toBe(15000);
    expect(resolveUserMonthlyIncome(createBaseFixture({ incomes: undefined }), 'user_anna', '2026-04', false)).toBe(0);
  });

  it('calculateMonth & calculatePersonMonthlySummary handle legacy auto-transfer strings, unknown accounts, tie-breaking, and missing profiles', () => {
    // Legacy isAutoTransfer: 'true' (all) & 'false' (manual), plus bill pointing to missing account
    const state = createBaseFixture({
      bills: [
        { id: 'b_true', name: 'Legacy All', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1000, warnIfZero: false, isAutoTransfer: 'true' },
        { id: 'b_false', name: 'Legacy Manual', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 800, warnIfZero: false, isAutoTransfer: 'false' },
        { id: 'b_ghost', name: 'Missing Acc', accountId: 'acc_deleted', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false },
        { id: 'b_zero', name: 'Zero Bill', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b_true: 1000, b_false: 800, b_ghost: 500, b_zero: 0 }, handledPayments: {} } }
    });
    const res = calculateMonth(state, '2026-04');
    expect(Object.keys(res.transfersToShared.acc_anna)).toEqual(['acc_shared']);
    expect(res.transfersToShared.acc_anna.acc_shared).toBe(400);
    expect(res.transfersToShared.acc_erik.acc_shared).toBe(400);

    // 3-person with neutral 0-balance person (A: +200, B: 0, C: -200) -> only C -> A 200
    const neutralState = createBaseFixture({
      accounts: [
        { id: 'p_a', name: 'A', type: 'person' },
        { id: 'p_b', name: 'B', type: 'person' },
        { id: 'p_c', name: 'C', type: 'person' }
      ],
      bills: [
        { id: 'ba', name: 'A pays', accountId: 'p_a', splitType: 'equal', interval: 'all', defaultAmount: 600, warnIfZero: false },
        { id: 'bb', name: 'B pays', accountId: 'p_b', splitType: 'equal', interval: 'all', defaultAmount: 300, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { ba: 600, bb: 300 }, handledPayments: {} } }
    });
    // Total 900 -> 300 each; balances: A +300, B 0, C -300
    expect(calculateMonth(neutralState, '2026-04').swishes).toEqual([
      { fromId: 'p_c', toId: 'p_a', amount: 300 }
    ]);

    // 4-person with unequal creditors (A +100, B +300) and debtors (C -200, D -200) -> greedy largest creditor B first!
    const unequalCredState = createBaseFixture({
      accounts: [
        { id: 'p_a', name: 'A', type: 'person' },
        { id: 'p_b', name: 'B', type: 'person' },
        { id: 'p_c', name: 'C', type: 'person' },
        { id: 'p_d', name: 'D', type: 'person' }
      ],
      bills: [
        { id: 'ba', name: 'A pays', accountId: 'p_a', splitType: 'equal', interval: 'all', defaultAmount: 300, warnIfZero: false },
        { id: 'bb', name: 'B pays', accountId: 'p_b', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { ba: 300, bb: 500 }, handledPayments: {} } }
    });
    // Total 800 -> 200 each; balances: A +100, B +300, C -200, D -200
    expect(calculateMonth(unequalCredState, '2026-04').swishes).toEqual([
      { fromId: 'p_c', toId: 'p_b', amount: 200 },
      { fromId: 'p_d', toId: 'p_b', amount: 100 },
      { fromId: 'p_d', toId: 'p_a', amount: 100 }
    ]);

    // 4-person Swish tie-breaking (2 equal debtors, 2 equal creditors) -> deterministic id order
    const tieState = createBaseFixture({
      accounts: [
        { id: 'p_a', name: 'A', type: 'person' },
        { id: 'p_b', name: 'B', type: 'person' },
        { id: 'p_c', name: 'C', type: 'person' },
        { id: 'p_d', name: 'D', type: 'person' }
      ],
      bills: [
        { id: 'ba', name: 'A pays', accountId: 'p_a', splitType: 'equal', interval: 'all', defaultAmount: 400, warnIfZero: false },
        { id: 'bb', name: 'B pays', accountId: 'p_b', splitType: 'equal', interval: 'all', defaultAmount: 400, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { ba: 400, bb: 400 }, handledPayments: {} } }
    });
    // Balances: p_a +200, p_b +200, p_c -200, p_d -200
    expect(calculateMonth(tieState, '2026-04').swishes).toEqual([
      { fromId: 'p_c', toId: 'p_a', amount: 200 },
      { fromId: 'p_d', toId: 'p_b', amount: 200 }
    ]);

    // Empty arrays in state
    const emptyState: AppState = { accounts: [], bills: [], months: {} };
    expect(calculateMonth(emptyState, '2026-04')).toEqual({ transfersToShared: {}, swishes: [] });
    expect(calculatePersonMonthlySummary(emptyState, '2026-04', 'user_anna')).toBeNull();

    // Unlinked profile or non-person account returns null
    const unlinked = createBaseFixture({
      householdProfiles: [{ id: 'user_x', person_account_id: 'acc_shared' }]
    });
    expect(calculatePersonMonthlySummary(unlinked, '2026-04', 'user_x')).toBeNull();
    expect(calculatePersonMonthlySummary(unlinked, '2026-04', 'unknown')).toBeNull();

    // Missing privateBills / privateMonths works cleanly
    const noPrivState = createBaseFixture({
      bills: [{ id: 'b1', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1000, warnIfZero: false }],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b1: 1000 }, handledPayments: {} } },
      privateBills: undefined,
      privateMonths: undefined
    });
    expect(calculatePersonMonthlySummary(noPrivState, '2026-04', 'user_anna')).toEqual({
      totalIncome: 41000,
      sharedExpense: 500,
      privateExpense: 0,
      totalExpense: 500,
      leftover: 40500
    });

    // calculatePersonMonthlySummary ignores missing-account bills, zero bills, and other users' private bills
    const summaryState = createBaseFixture({
      bills: [
        { id: 'b1', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 2000, warnIfZero: false },
        { id: 'b0', name: 'Zero', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false },
        { id: 'bg', name: 'Ghost', accountId: 'acc_missing', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b1: 2000, b0: 0, bg: 500 }, handledPayments: {} } },
      privateBills: [
        { id: 'pa', name: 'Anna Priv', userId: 'user_anna', defaultAmount: 300, interval: 'all' },
        { id: 'pe', name: 'Erik Priv', userId: 'user_erik', defaultAmount: 700, interval: 'all' }
      ],
      privateMonths: { '2026-04': { monthId: '2026-04', billAmounts: { pa: 300, pe: 700 } } }
    });
    expect(calculatePersonMonthlySummary(summaryState, '2026-04', 'user_anna')).toEqual({
      totalIncome: 41000,
      sharedExpense: 1000,
      privateExpense: 300,
      totalExpense: 1300,
      leftover: 39700
    });
  });

  it('validators enforce all bounds, Swedish error messages, month range, and account/private bill rules', () => {
    const negAmt = safeParseAmount(-1);
    expect(negAmt.success).toBe(false);
    if (!negAmt.success) expect(negAmt.error.issues[0].message).toBe('Beloppet kan inte vara negativt');

    const hugeAmt = safeParseAmount(1000000001);
    expect(hugeAmt.success).toBe(false);
    if (!hugeAmt.success) expect(hugeAmt.error.issues[0].message).toBe('Beloppet är orimligt stort');
    expect(safeParseAmount(1000000000).success).toBe(true);

    const emptyAcc = safeParseAccount({ id: 'a1', name: '', type: 'person' });
    expect(emptyAcc.success).toBe(false);
    if (!emptyAcc.success) expect(emptyAcc.error.issues[0].message).toBe('Kontonamn kan inte vara tomt');

    const longAcc = safeParseAccount({ id: 'a1', name: 'x'.repeat(101), type: 'shared' });
    expect(longAcc.success).toBe(false);
    if (!longAcc.success) expect(longAcc.error.issues[0].message).toBe('Kontonamn för långt');
    expect(safeParseAccount({ id: 'a1', name: 'x'.repeat(100), type: 'shared', transferMethod: 'none' }).success).toBe(true);
    expect(safeParseAccount({ id: 'a2', name: 'Anna', type: 'person', transferMethod: 'swish' }).success).toBe(true);
    expect(safeParseAccount({ id: 'a3', name: 'Hus', type: 'shared', transferMethod: 'transfer' }).success).toBe(true);
    expect(safeParseAccount({ id: 'a4', name: 'Bad', type: '' }).success).toBe(false);

    const baseBill = {
      id: 'b1', name: 'Hyra', accountId: 'acc_1', splitType: 'equal', interval: 'all' as const, defaultAmount: 1000
    };
    expect(safeParseBill({ ...baseBill, interval: 'odd' }).success).toBe(true);
    expect(safeParseBill({ ...baseBill, interval: 'even' }).success).toBe(true);
    expect(safeParseBill({ ...baseBill, interval: 'custom', customMonths: [1, 12] }).success).toBe(true);
    expect(safeParseBill({ ...baseBill, startMonth: '2026-04', endMonth: '' }).success).toBe(true);
    const emptyBillName = safeParseBill({ ...baseBill, name: '' });
    expect(emptyBillName.success).toBe(false);
    if (!emptyBillName.success) expect(emptyBillName.error.issues[0].message).toBe('Räkningsnamn kan inte vara tomt');

    const longBillName = safeParseBill({ ...baseBill, name: 'a'.repeat(101) });
    expect(longBillName.success).toBe(false);
    if (!longBillName.success) expect(longBillName.error.issues[0].message).toBe('Räkningsnamn för långt');

    const noAccount = safeParseBill({ ...baseBill, accountId: '' });
    expect(noAccount.success).toBe(false);
    if (!noAccount.success) expect(noAccount.error.issues[0].message).toBe('Ett konto måste väljas');

    expect(safeParseBill({ ...baseBill, customMonths: [0] }).success).toBe(false);
    expect(safeParseBill({ ...baseBill, customMonths: [13] }).success).toBe(false);
    expect(safeParseBill({ ...baseBill, customMonths: [1, 12] }).success).toBe(true);

    // Month range validation on shared & private bills
    const badRange = safeParseBill({ ...baseBill, startMonth: '2026-06', endMonth: '2026-04' });
    expect(badRange.success).toBe(false);
    if (!badRange.success) {
      expect(badRange.error.issues[0].code).toBe('custom');
      expect(badRange.error.issues[0].message).toBe('Startmånad kan inte vara efter stoppmånad');
      expect(badRange.error.issues[0].path).toEqual(['endMonth']);
    }
    expect(safeParseBill({ ...baseBill, startMonth: '2026-04', endMonth: '2026-04' }).success).toBe(true);

    const badPrivRange = safeParsePrivateBill({
      id: 'pb1', name: 'Gym', userId: 'u1', defaultAmount: 300, interval: 'all', startMonth: '2026-08', endMonth: '2026-05'
    });
    expect(badPrivRange.success).toBe(false);
    expect(safeParsePrivateBill({ id: 'pb1', name: 'Gym', userId: '', defaultAmount: 300, interval: 'all' }).success).toBe(false);
    expect(safeParsePrivateBill({ id: 'pb1', name: 'Gym', userId: 'u1', isShared: 'invalid', defaultAmount: 300, interval: 'all' }).success).toBe(false);

    // Custom split validation messages & boundaries
    const missingCustom = safeParseBill({ ...baseBill, splitType: 'custom' });
    expect(missingCustom.success).toBe(false);
    if (!missingCustom.success) {
      expect(missingCustom.error.issues[0].code).toBe('custom');
      expect(missingCustom.error.issues[0].message).toBe('Anpassad fördelning måste anges');
      expect(missingCustom.error.issues[0].path).toEqual(['customSplit']);
    }

    const wrongSum = safeParseBill({ ...baseBill, splitType: 'custom', customSplit: { p1: 50, p2: 49.99 } });
    expect(wrongSum.success).toBe(false);
    if (!wrongSum.success) {
      expect(wrongSum.error.issues[0].code).toBe('custom');
      expect(wrongSum.error.issues[0].message).toBe('Anpassad fördelning måste summera till exakt 100%');
      expect(wrongSum.error.issues[0].path).toEqual(['customSplit']);
    }

    const negShare = safeParseBill({ ...baseBill, splitType: 'custom', customSplit: { p1: -1, p2: 100 } });
    expect(negShare.success).toBe(false);
    if (!negShare.success) expect(negShare.error.issues[0].message).toBe('Andel kan inte vara negativ');

    const overShare = safeParseBill({ ...baseBill, splitType: 'custom', customSplit: { p1: 101 } });
    expect(overShare.success).toBe(false);
    if (!overShare.success) expect(overShare.error.issues[0].message).toBe('Andel kan inte överstiga 100%');

    expect(safeParseBill({ ...baseBill, splitType: 'custom', customSplit: { p1: 33.33, p2: 33.33, p3: 33.34 } }).success).toBe(true);
    expect(safeParseBill({ ...baseBill, splitType: 'custom', customSplit: { '': 100 } }).success).toBe(false);
  });
});
