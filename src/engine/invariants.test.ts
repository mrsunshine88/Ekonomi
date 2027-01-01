import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { calculateMonth, calculatePersonMonthlySummary } from './calculator';
import { allocateBillSharesOre, normalizeLoanBreakdown, resolvePersonIncomes, sortByIdAsc, toOre } from './rules';
import type { Account, AppState, BillDefinition, Income, Profile } from '../types';

const householdArb = fc.integer({ min: 1, max: 5 }).chain(numPersons => {
  const personIds = Array.from({ length: numPersons }, (_, i) => `p_${i + 1}`);
  const userIds = Array.from({ length: numPersons }, (_, i) => `u_${i + 1}`);
  const accounts: Account[] = [
    { id: 's_1', name: 'Huskonto', type: 'shared', transferMethod: 'transfer' },
    { id: 's_2', name: 'Matkonto', type: 'shared', transferMethod: 'transfer' },
    ...personIds.map((id, i) => ({ id, name: `Person ${i + 1}`, type: 'person' as const, transferMethod: 'swish' as const }))
  ];
  const profiles: Profile[] = userIds.map((uid, i) => ({
    id: uid,
    email: `${uid}@example.test`,
    person_account_id: personIds[i]
  }));

  const incomeArb = fc.array(
    fc.record({
      id: fc.uuid(),
      userId: fc.constantFrom(...userIds),
      name: fc.constant('Lön'),
      amount: fc.integer({ min: 0, max: 15000000 }).map(ore => ore / 100),
      type: fc.constantFrom<'fixed' | 'variable'>('fixed', 'variable'),
      payDate: fc.constantFrom('2026-03-01', '2026-03-25', '2026-02-28'),
      includeInProportionalSplit: fc.boolean()
    }),
    { minLength: 0, maxLength: 6 }
  );

  const allAccountIds = accounts.map(a => a.id);
  const splitChoices = ['equal', 'proportional', 'custom', ...personIds];
  const autoChoices = [undefined, '', 'all', ...personIds];

  const billArb = fc.array(
    fc.record({
      id: fc.uuid(),
      name: fc.constant('Räkning'),
      accountId: fc.constantFrom(...allAccountIds),
      splitType: fc.constantFrom(...splitChoices),
      customWeights: fc.array(fc.integer({ min: 0, max: 100 }), { minLength: numPersons, maxLength: numPersons }),
      amountOre: fc.integer({ min: 0, max: 5000000 }),
      isAutoTransfer: fc.constantFrom(...autoChoices)
    }),
    { minLength: 1, maxLength: 10 }
  );

  return fc.record({
    incomes: incomeArb,
    rawBills: billArb,
    shuffleSeed: fc.integer({ min: 0, max: 1000 })
  }).map(({ incomes, rawBills, shuffleSeed }) => {
    const bills: BillDefinition[] = [];
    const billAmounts: Record<string, number> = {};

    rawBills.forEach((rb, idx) => {
      const id = `b_${idx}_${rb.id.slice(0, 6)}`;
      const customSplit: Record<string, number> = {};
      personIds.forEach((pid, pi) => {
        customSplit[pid] = rb.customWeights[pi];
      });
      bills.push({
        id,
        name: `${rb.name} ${idx}`,
        accountId: rb.accountId,
        splitType: rb.splitType,
        customSplit: rb.splitType === 'custom' ? customSplit : undefined,
        defaultAmount: rb.amountOre / 100,
        interval: 'all',
        warnIfZero: false,
        isAutoTransfer: rb.isAutoTransfer
      });
      billAmounts[id] = rb.amountOre / 100;
    });

    const state: AppState = {
      accounts,
      householdProfiles: profiles,
      incomes: incomes as Income[],
      bills,
      months: {
        '2026-04': { monthId: '2026-04', billAmounts, handledPayments: {} }
      },
      privateBills: [],
      privateMonths: {}
    };

    return { state, personIds, userIds, shuffleSeed };
  });
});

function isCleanNumber(n: number): boolean {
  return Number.isFinite(n) && !Number.isNaN(n) && !Object.is(n, -0);
}

describe('Property-Based Financial Invariants (fast-check, 500+ households)', () => {
  it('Invariant 1–3 & 6–7: Exact öre conservation, zero-sum minimized Swish graph, cashflow funding & cost share conservation, and zero NaN/Infinity/-0', async () => {
    await fc.assert(
      fc.property(householdArb, ({ state, personIds }) => {
        const res = calculateMonth(state, '2026-04');
        const sortedPersons = sortByIdAsc(state.accounts.filter(a => a.type === 'person'));
        const { personIncomes, totalHouseholdIncome } = resolvePersonIncomes(state, '2026-04', true);

        // 1. Exact integer öre conservation on every active bill
        for (const bill of state.bills) {
          const amountOre = toOre(state.months['2026-04'].billAmounts[bill.id]);
          const sharesOre = allocateBillSharesOre(amountOre, bill, sortedPersons, personIncomes, totalHouseholdIncome);
          const sumOre = Object.values(sharesOre).reduce((a, b) => a + b, 0);
          expect(sumOre).toBe(amountOre);
          for (const val of Object.values(sharesOre)) {
            expect(val).toBeGreaterThanOrEqual(0);
          }
        }

        // 2 & 3. Swish invariants: positive amounts, no self-swish, minimized graph (disjoint senders/receivers),
        // AND independent per-person balance settlement verification (not a tautology!)
        const expectedBalanceOre: Record<string, number> = {};
        const swishNetOre: Record<string, number> = {};
        for (const pid of personIds) {
          expectedBalanceOre[pid] = 0;
          swishNetOre[pid] = 0;
        }
        const accountsById = new Map(state.accounts.map(a => [a.id, a]));
        for (const bill of state.bills) {
          const acc = accountsById.get(bill.accountId);
          if (!acc || acc.type !== 'person') continue;
          const amountOre = toOre(state.months['2026-04'].billAmounts[bill.id]);
          const sharesOre = allocateBillSharesOre(amountOre, bill, sortedPersons, personIncomes, totalHouseholdIncome);
          expectedBalanceOre[acc.id] += amountOre;
          for (const pid of personIds) {
            expectedBalanceOre[pid] -= sharesOre[pid];
          }
        }
        const totalExpectedBalance = Object.values(expectedBalanceOre).reduce((a, b) => a + b, 0);
        expect(totalExpectedBalance).toBe(0);

        const senders = new Set<string>();
        const receivers = new Set<string>();
        for (const sw of res.swishes) {
          expect(isCleanNumber(sw.amount)).toBe(true);
          expect(sw.amount).toBeGreaterThan(0);
          expect(sw.fromId).not.toBe(sw.toId);
          senders.add(sw.fromId);
          receivers.add(sw.toId);
          const ore = toOre(sw.amount);
          swishNetOre[sw.toId] += ore;
          swishNetOre[sw.fromId] -= ore;
        }
        for (const s of senders) {
          expect(receivers.has(s)).toBe(false);
        }
        for (const pid of personIds) {
          expect(swishNetOre[pid]).toBe(expectedBalanceOre[pid]);
        }

        // 6. All transfers are clean finite numbers (no NaN, Infinity, -0; negative credit is valid when auto-transfer exceeds cost share)
        for (const pid of personIds) {
          for (const amt of Object.values(res.transfersToShared[pid])) {
            expect(isCleanNumber(amt)).toBe(true);
          }
        }

        // 7. Independent Cashflow Conservation Invariants (exact öre):
        //    (a) Household shared-account funding: manual transfers + auto-transfers === sum of bills on each shared account
        //    (b) Per-person total net cost: manual transfers + auto-transfers + direct person bills + swish out - swish in === person's total allocated liabilities
        const sharedAccountIds = state.accounts.filter(a => a.type === 'shared').map(a => a.id);
        const personIdSet = new Set(personIds);
        const sharedBillsTotalOre: Record<string, number> = {};
        const sharedAutoTotalOre: Record<string, number> = {};
        for (const sid of sharedAccountIds) {
          sharedBillsTotalOre[sid] = 0;
          sharedAutoTotalOre[sid] = 0;
        }

        const personTotalLiabilityOre: Record<string, number> = {};
        const personAutoOutflowOre: Record<string, number> = {};
        const personDirectBillsOre: Record<string, number> = {};
        for (const pid of personIds) {
          personTotalLiabilityOre[pid] = 0;
          personAutoOutflowOre[pid] = 0;
          personDirectBillsOre[pid] = 0;
        }

        for (const bill of state.bills) {
          const acc = accountsById.get(bill.accountId);
          if (!acc) continue;
          const amountOre = toOre(state.months['2026-04'].billAmounts[bill.id]);
          const sharesOre = allocateBillSharesOre(amountOre, bill, sortedPersons, personIncomes, totalHouseholdIncome);

          for (const pid of personIds) {
            personTotalLiabilityOre[pid] += sharesOre[pid];
          }

          if (acc.type === 'shared') {
            sharedBillsTotalOre[acc.id] += amountOre;
            if (bill.isAutoTransfer === 'all' || bill.isAutoTransfer === 'true') {
              sharedAutoTotalOre[acc.id] += amountOre;
              for (const pid of personIds) {
                personAutoOutflowOre[pid] += sharesOre[pid];
              }
            } else if (bill.isAutoTransfer && personIdSet.has(bill.isAutoTransfer)) {
              sharedAutoTotalOre[acc.id] += amountOre;
              personAutoOutflowOre[bill.isAutoTransfer] += amountOre;
            }
          } else {
            personDirectBillsOre[acc.id] += amountOre;
          }
        }

        // (a) Each shared account receives the exact sum of its bills to the öre
        for (const sid of sharedAccountIds) {
          const manualIntoSharedOre = personIds.reduce(
            (sum, pid) => sum + Math.round(res.transfersToShared[pid][sid] * 100),
            0
          );
          expect(manualIntoSharedOre + sharedAutoTotalOre[sid]).toBe(sharedBillsTotalOre[sid]);
        }

        // (b) Each person's net cash outflow across all channels equals their exact allocated bill share to the öre
        for (const pid of personIds) {
          const manualOutOre = sharedAccountIds.reduce(
            (sum, sid) => sum + Math.round(res.transfersToShared[pid][sid] * 100),
            0
          );
          // swishNetOre[pid] is (in - out), so (out - in) is -swishNetOre[pid]
          const totalNetOutflowOre =
            manualOutOre +
            personAutoOutflowOre[pid] +
            personDirectBillsOre[pid] -
            swishNetOre[pid];
          expect(totalNetOutflowOre).toBe(personTotalLiabilityOre[pid]);
        }
      }),
      { numRuns: 500 }
    );
  });

  it('Invariant 4: Autogiro mode never alters total personal expense — only manual transfers change', async () => {
    await fc.assert(
      fc.property(householdArb, ({ state, userIds }) => {
        const manualState: AppState = {
          ...state,
          bills: state.bills.map(b => ({ ...b, isAutoTransfer: undefined }))
        };
        const allAutoState: AppState = {
          ...state,
          bills: state.bills.map(b => ({ ...b, isAutoTransfer: 'all' }))
        };

        for (const uid of userIds) {
          const orig = calculatePersonMonthlySummary(state, '2026-04', uid)!;
          const manual = calculatePersonMonthlySummary(manualState, '2026-04', uid)!;
          const allAuto = calculatePersonMonthlySummary(allAutoState, '2026-04', uid)!;

          expect(isCleanNumber(orig.totalExpense)).toBe(true);
          expect(isCleanNumber(orig.leftover)).toBe(true);
          expect(orig.totalExpense).toBe(manual.totalExpense);
          expect(orig.totalExpense).toBe(allAuto.totalExpense);
          expect(orig.leftover).toBe(manual.leftover);
          expect(orig.leftover).toBe(allAuto.leftover);
        }
      }),
      { numRuns: 300 }
    );
  });

  it('Invariant 5: Loan breakdown always satisfies amort >= 0, interest >= 0, fee >= 0 and amort + interest + fee === amount', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10000000 }).map(o => o / 100),
        fc.option(fc.integer({ min: -500000, max: 12000000 }).map(o => o / 100), { nil: undefined }),
        fc.option(fc.integer({ min: -50000, max: 500000 }).map(o => o / 100), { nil: undefined }),
        (amount, amort, fee) => {
          const res = normalizeLoanBreakdown(amount, amort, fee);
          expect(isCleanNumber(res.amount)).toBe(true);
          expect(isCleanNumber(res.amortization)).toBe(true);
          expect(isCleanNumber(res.fee)).toBe(true);
          expect(isCleanNumber(res.interest)).toBe(true);
          expect(res.amortization).toBeGreaterThanOrEqual(0);
          expect(res.fee).toBeGreaterThanOrEqual(0);
          expect(res.interest).toBeGreaterThanOrEqual(0);
          expect(toOre(res.amortization) + toOre(res.fee) + toOre(res.interest)).toBe(toOre(res.amount));
        }
      ),
      { numRuns: 500 }
    );
  });

  it('EM-19 Invariant: Output is strictly invariant under any permutation of accounts array', async () => {
    await fc.assert(
      fc.property(householdArb, ({ state, shuffleSeed }) => {
        const rotated = [
          ...state.accounts.slice(shuffleSeed % state.accounts.length),
          ...state.accounts.slice(0, shuffleSeed % state.accounts.length)
        ];
        const reversed = [...state.accounts].reverse();

        const rOrig = calculateMonth(state, '2026-04');
        const rRot = calculateMonth({ ...state, accounts: rotated }, '2026-04');
        const rRev = calculateMonth({ ...state, accounts: reversed }, '2026-04');

        expect(rRot).toEqual(rOrig);
        expect(rRev).toEqual(rOrig);
      }),
      { numRuns: 300 }
    );
  });
});
