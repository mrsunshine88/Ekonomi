import { describe, it, expect, vi, beforeEach } from 'vitest';
import { calculateMonth } from './calculator';
import { safeParseAmount, safeParseBill, safeParsePrivateBill } from '../validators';
import type { AppState, BillDefinition } from '../types';

vi.mock('../supabase', () => {
  const chain: Record<string, unknown> = {};
  const result = { data: [], error: null };
  const methods = ['select', 'insert', 'update', 'upsert', 'delete', 'eq', 'neq', 'in', 'order', 'limit', 'single', 'maybeSingle'];
  for (const m of methods) {
    chain[m] = vi.fn(() => chain);
  }
  chain.then = (resolve: (v: unknown) => void) => Promise.resolve(result).then(resolve);
  return {
    supabase: {
      from: vi.fn(() => chain),
      rpc: vi.fn(async () => ({ data: null, error: null })),
      channel: vi.fn(() => ({ on: vi.fn().mockReturnThis(), subscribe: vi.fn() })),
      removeChannel: vi.fn()
    }
  };
});

import { createBaseFixture } from './testFixtures';

describe('Financial Test Matrix (EM-01 – EM-26) & Stage 3 Findings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('EM-01: Equal 50/50 split on shared account produces exact transfers and 0 swishes', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_rent', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 10000, warnIfZero: false }
      ],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_rent: 10000 }, handledPayments: {} }
      }
    });

    const res = calculateMonth(state, '2026-04');
    expect(res.transfersToShared.acc_anna.acc_shared).toBe(5000);
    expect(res.transfersToShared.acc_erik.acc_shared).toBe(5000);
    expect(res.swishes).toHaveLength(0);
  });

  it('EM-02 / SE-018: Proportional split (60/40) maps user_incomes via householdProfiles.person_account_id', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false }
      ],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_el: 1000 }, handledPayments: {} }
      }
    });

    const res = calculateMonth(state, '2026-04');
    expect(res.transfersToShared.acc_anna.acc_shared).toBe(600);
    expect(res.transfersToShared.acc_erik.acc_shared).toBe(400);
    expect(res.transfersToShared.acc_anna.acc_shared + res.transfersToShared.acc_erik.acc_shared).toBe(1000);
  });

  it('EM-03: Proportional split falls back to equal 50/50 when total included income is 0', () => {
    const state = createBaseFixture({
      incomes: [
        { id: 'inc_excl', userId: 'user_anna', name: 'Exkluderad', amount: 10000, type: 'fixed', includeInProportionalSplit: false }
      ],
      bills: [
        { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false }
      ],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_el: 1000 }, handledPayments: {} }
      }
    });

    const res = calculateMonth(state, '2026-04');
    expect(res.transfersToShared.acc_anna.acc_shared).toBe(500);
    expect(res.transfersToShared.acc_erik.acc_shared).toBe(500);
  });

  it('EM-04 / SE-019 / SE-039: safeParseBill preserves customSplit and fixedFee, and calculateMonth computes 70/30', () => {
    const rawBill: BillDefinition = {
      id: 'b_car',
      name: 'Bilförsäkring',
      accountId: 'acc_shared',
      splitType: 'custom',
      customSplit: { acc_anna: 70, acc_erik: 30 },
      defaultAmount: 1250,
      interval: 'all',
      warnIfZero: false,
      isLoan: true,
      totalDebt: 50000,
      fixedFee: 45
    };

    const parsed = safeParseBill(rawBill);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    expect(parsed.data.customSplit).toEqual({ acc_anna: 70, acc_erik: 30 });
    expect(parsed.data.fixedFee).toBe(45);

    const privParsed = safeParsePrivateBill({
      id: 'pb_1',
      name: 'Privatlån',
      userId: 'user_anna',
      defaultAmount: 2000,
      interval: 'all',
      isLoan: true,
      totalDebt: 10000,
      fixedFee: 39
    });
    expect(privParsed.success).toBe(true);
    if (privParsed.success) {
      expect(privParsed.data.fixedFee).toBe(39);
    }

    const state = createBaseFixture({
      bills: [parsed.data as BillDefinition],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_car: 1250 }, handledPayments: {} }
      }
    });
    const res = calculateMonth(state, '2026-04');
    expect(res.transfersToShared.acc_anna.acc_shared).toBe(875);
    expect(res.transfersToShared.acc_erik.acc_shared).toBe(375);
  });

  it('EM-05 & EM-19: Deterministic öre rounding (3-way equal 100.00 & 70/30 199.99) independent of account order', () => {
    const accountsOrder1 = [
      { id: 'acc_shared', name: 'Huskonto', type: 'shared' as const },
      { id: 'acc_a', name: 'A', type: 'person' as const },
      { id: 'acc_b', name: 'B', type: 'person' as const },
      { id: 'acc_c', name: 'C', type: 'person' as const }
    ];
    const accountsOrder2 = [accountsOrder1[0], accountsOrder1[3], accountsOrder1[1], accountsOrder1[2]];
    const bill100: BillDefinition = {
      id: 'b_100', name: 'Kaffe', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 100, warnIfZero: false
    };

    const r1 = calculateMonth(createBaseFixture({
      accounts: accountsOrder1,
      bills: [bill100],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b_100: 100 }, handledPayments: {} } }
    }), '2026-04');

    const r2 = calculateMonth(createBaseFixture({
      accounts: accountsOrder2,
      bills: [bill100],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b_100: 100 }, handledPayments: {} } }
    }), '2026-04');

    // Exact same assignment regardless of account array permutation
    expect(r1.transfersToShared.acc_a.acc_shared).toBe(r2.transfersToShared.acc_a.acc_shared);
    expect(r1.transfersToShared.acc_b.acc_shared).toBe(r2.transfersToShared.acc_b.acc_shared);
    expect(r1.transfersToShared.acc_c.acc_shared).toBe(r2.transfersToShared.acc_c.acc_shared);
    expect(r1.transfersToShared.acc_a.acc_shared).toBe(33.33);
    expect(r1.transfersToShared.acc_b.acc_shared).toBe(33.33);
    expect(r1.transfersToShared.acc_c.acc_shared).toBe(33.34);

    // 199.99 split 70/30 -> 139.99 + 60.00 = 199.99
    const r7030 = calculateMonth(createBaseFixture({
      bills: [{
        id: 'b_7030', name: '70/30', accountId: 'acc_shared', splitType: 'custom',
        customSplit: { acc_anna: 70, acc_erik: 30 }, interval: 'all', defaultAmount: 199.99, warnIfZero: false
      }],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b_7030: 199.99 }, handledPayments: {} } }
    }), '2026-04');
    expect(r7030.transfersToShared.acc_anna.acc_shared).toBe(139.99);
    expect(r7030.transfersToShared.acc_erik.acc_shared).toBe(60);
  });

  it('EM-06 / SE-022 (Regression Fix): Personal auto-transfer subtracts FULL bill amount from payer manual transfer', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_auto_all', name: 'Auto All', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 600, warnIfZero: false, isAutoTransfer: 'all' },
        { id: 'b_auto_anna', name: 'Auto Anna', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1000, warnIfZero: false, isAutoTransfer: 'acc_anna' },
        { id: 'b_manual', name: 'Manuell', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 4000, warnIfZero: false }
      ],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_auto_all: 600, b_auto_anna: 1000, b_manual: 4000 }, handledPayments: {} }
      }
    });

    const res = calculateMonth(state, '2026-04');
    // Total on acc_shared = 600 + 1000 + 4000 = 5600 (2800 each).
    // Auto-transfers into acc_shared: 600 (all: 300 each) + 1000 (Anna full bill).
    // Anna manual: (2000 + 500) - 1000 = 1500. Erik manual: 2000 + 500 = 2500.
    // Funding check: 1500 + 2500 + 1000 + 600 = 5600 (exact!).
    // Cost check: Anna = 1500 + 1000 + 300 = 2800; Erik = 2500 + 300 = 2800 (exact!).
    expect(res.transfersToShared.acc_anna.acc_shared).toBe(1500);
    expect(res.transfersToShared.acc_erik.acc_shared).toBe(2500);
    expect(res.swishes).toEqual([]);
  });

  it('SE-022 Regression (Real Jan 2027 scenario): Matches exact manual transfers, household funding, and unchanged Swish', () => {
    const state = createBaseFixture({
      accounts: [
        { id: 'acc_hus', name: 'Hus kontot', type: 'shared', transferMethod: 'transfer' },
        { id: 'acc_andreas', name: 'Andreas konto', type: 'person', transferMethod: 'swish' },
        { id: 'acc_helena', name: 'Helenas konto', type: 'person', transferMethod: 'swish' }
      ],
      bills: [
        // 8 bills on Hus kontot (sum = 11 845 kr, equal 50/50 -> 5 922.50 each)
        { id: 'b_aff', name: 'Affärsverken', accountId: 'acc_hus', splitType: 'equal', interval: 'odd', defaultAmount: 0, warnIfZero: false },
        { id: 'b_bah', name: 'Bahnof', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 419, warnIfZero: false },
        { id: 'b_bok_a', name: 'Bokvar (A)', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 48, warnIfZero: false, isAutoTransfer: 'acc_andreas' },
        { id: 'b_bok_h', name: 'Bokvar (H)', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 48, warnIfZero: false, isAutoTransfer: 'acc_helena' },
        { id: 'b_eon', name: 'Eon', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false },
        { id: 'b_lfh', name: 'LF hem', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 421, warnIfZero: false, isAutoTransfer: 'acc_helena' },
        { id: 'b_lfp', name: 'LF hypotek', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false },
        { id: 'b_th', name: 'Trygghansa', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 570, warnIfZero: false, isAutoTransfer: 'acc_helena' },
        // Person-account bills (unchanged Swish behavior)
        { id: 'b_kk', name: 'Karlskrona kommun', accountId: 'acc_andreas', splitType: 'equal', interval: 'odd', defaultAmount: 0, warnIfZero: false },
        { id: 'b_pl', name: 'Postkodlotteriet', accountId: 'acc_andreas', splitType: 'equal', interval: 'all', defaultAmount: 376, warnIfZero: false },
        { id: 'b_sp', name: 'Spotify', accountId: 'acc_helena', splitType: 'equal', interval: 'all', defaultAmount: 219, warnIfZero: false },
        { id: 'b_tel', name: 'Telenor', accountId: 'acc_helena', splitType: 'acc_andreas', interval: 'all', defaultAmount: 883, warnIfZero: false }
      ],
      months: {
        '2027-01': {
          monthId: '2027-01',
          billAmounts: {
            b_aff: 644,
            b_bah: 679,
            b_eon: 6614,
            b_lfp: 2821,
            b_kk: 1934,
            b_tel: 957
          },
          handledPayments: {}
        }
      }
    });

    const res = calculateMonth(state, '2027-01');
    // Verified real-world bank reconciliation (Jan 2027, 0 kr unexplained):
    //   App bills on Hus kontot = 11 845 kr (5 922.50 kr each); auto-transfers configured = 1 039 kr (Helena) + 48 kr (Andreas) = 1 087 kr.
    //   Correct manual transfers: Helena 5 922.50 - 1 039 = 4 883.50 kr; Andreas 5 922.50 - 48 = 5 874.50 kr.
    //   Total into Hus kontot: 4 883.50 + 5 874.50 + 1 039 + 48 = 11 845.00 kr (exact!).
    //   Root-cause reconciliation of observed 572 kr bank surplus (12 440 kr in vs 11 868 kr actual bills):
    //     - 543.50 kr: SmartEkonomi SE-022 regression (Helena +519.50, Andreas +24.00)
    //     -   0.50 kr: Display rounding (Andreas 5 898.50 -> 5 899 kr) => 544.00 kr total SmartEkonomi impact
    //     -  28.00 kr: Bank standing-order drift (LF hälsa 62 kr transferred vs 48 kr billed x 2 persons = 14 + 14 kr)
    expect(res.transfersToShared.acc_helena.acc_hus).toBe(4883.5);
    expect(res.transfersToShared.acc_andreas.acc_hus).toBe(5874.5);
    // Exact öre funding check: manual + configured auto-transfers === 11 845.00 kr
    expect(
      Math.round((res.transfersToShared.acc_helena.acc_hus + res.transfersToShared.acc_andreas.acc_hus + 1039 + 48) * 100)
    ).toBe(1184500);
    // Swish unchanged: Andreas paid (1934+376=2310, share 1155+109.5+957=2221.5 -> +88.5), Helena owes 88.5
    expect(res.swishes).toEqual([{ fromId: 'acc_helena', toId: 'acc_andreas', amount: 88.5 }]);
  });

  it('SE-022 Combinations: proportional, custom %, 3-person rounding, multi-shared-account isolation, exceeding cost share, and unknown auto-transfer ID', () => {
    // 1. Proportional (60/40) + Custom (70/30) + 2 shared accounts (strict per-account isolation)
    const multiShared = createBaseFixture({
      accounts: [
        { id: 'acc_hus', name: 'Huskonto', type: 'shared', transferMethod: 'transfer' },
        { id: 'acc_mat', name: 'Matkonto', type: 'shared', transferMethod: 'transfer' },
        { id: 'acc_anna', name: 'Annas konto', type: 'person', transferMethod: 'swish' },
        { id: 'acc_erik', name: 'Eriks konto', type: 'person', transferMethod: 'swish' }
      ],
      bills: [
        { id: 'b_prop', name: 'Hyra', accountId: 'acc_hus', splitType: 'proportional', interval: 'all', defaultAmount: 10000, warnIfZero: false, isAutoTransfer: 'acc_anna' },
        { id: 'b_cust', name: 'Mat', accountId: 'acc_mat', splitType: 'custom', customSplit: { acc_anna: 70, acc_erik: 30 }, interval: 'all', defaultAmount: 2000, warnIfZero: false, isAutoTransfer: 'acc_erik' },
        { id: 'b_man_hus', name: 'El', accountId: 'acc_hus', splitType: 'equal', interval: 'all', defaultAmount: 1000, warnIfZero: false },
        { id: 'b_unk', name: 'Okänd auto', accountId: 'acc_mat', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false, isAutoTransfer: 'deleted_person_id' }
      ],
      months: {
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { b_prop: 10000, b_cust: 2000, b_man_hus: 1000, b_unk: 500 },
          handledPayments: {}
        }
      }
    });
    const rMulti = calculateMonth(multiShared, '2026-04');
    // Huskonto (11 000 total; Anna auto 10 000):
    //   Anna: 6000 + 500 - 10000 = -3500 (auto exceeds cost share on Huskonto!)
    //   Erik: 4000 + 500 = 4500
    //   Funding check: (-3500 + 4500) + 10000 = 11000!
    // Matkonto (2 500 total; Erik auto 2 000; deleted_person_id falls back to manual 250 each):
    //   Anna: 1400 + 250 = 1650
    //   Erik: 600 + 250 - 2000 = -1150 (auto exceeds cost share on Matkonto!)
    //   Funding check: (1650 + -1150) + 2000 = 2500!
    // Swish MUST remain empty (no unapproved Swish netting of shared-account negative transfers)
    expect(rMulti.transfersToShared.acc_anna.acc_hus).toBe(-3500);
    expect(rMulti.transfersToShared.acc_erik.acc_hus).toBe(4500);
    expect(rMulti.transfersToShared.acc_anna.acc_mat).toBe(1650);
    expect(rMulti.transfersToShared.acc_erik.acc_mat).toBe(-1150);
    expect(rMulti.swishes).toEqual([]);

    // 2. 3-person öre rounding (100 kr split equally = 33.33 / 33.33 / 33.34, acc_b auto-transfers full 100 kr)
    const threePerson = createBaseFixture({
      accounts: [
        { id: 'acc_shared', name: 'Gemensamt', type: 'shared', transferMethod: 'transfer' },
        { id: 'acc_a', name: 'A', type: 'person', transferMethod: 'swish' },
        { id: 'acc_b', name: 'B', type: 'person', transferMethod: 'swish' },
        { id: 'acc_c', name: 'C', type: 'person', transferMethod: 'swish' }
      ],
      bills: [
        { id: 'b_100', name: 'Auto B', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 100, warnIfZero: false, isAutoTransfer: 'acc_b' },
        { id: 'b_300', name: 'Manuell', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 300, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b_100: 100, b_300: 300 }, handledPayments: {} } }
    });
    const r3 = calculateMonth(threePerson, '2026-04');
    expect(r3.transfersToShared.acc_a.acc_shared).toBe(133.33);
    expect(r3.transfersToShared.acc_b.acc_shared).toBe(33.33); // 33.33 + 100 - 100 = 33.33
    expect(r3.transfersToShared.acc_c.acc_shared).toBe(133.34);
    // Funding: 133.33 + 33.33 + 133.34 + 100 (auto B) = 400.00 exact!
    expect(Math.round((r3.transfersToShared.acc_a.acc_shared + r3.transfersToShared.acc_b.acc_shared + r3.transfersToShared.acc_c.acc_shared + 100) * 100)).toBe(40000);
  });

  it('EM-07: Person account netting in both directions yields single minimal Swish', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b1', name: 'Anna500', accountId: 'acc_anna', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false },
        { id: 'b2', name: 'Anna300ForErik', accountId: 'acc_anna', splitType: 'acc_erik', interval: 'all', defaultAmount: 300, warnIfZero: false },
        { id: 'b3', name: 'Erik200', accountId: 'acc_erik', splitType: 'equal', interval: 'all', defaultAmount: 200, warnIfZero: false }
      ],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b1: 500, b2: 300, b3: 200 }, handledPayments: {} }
      }
    });

    const res = calculateMonth(state, '2026-04');
    expect(res.swishes).toEqual([{ fromId: 'acc_erik', toId: 'acc_anna', amount: 450 }]);
  });

  it('EM-08 / SE-020: Archived bill is excluded from open month without explicit amount but preserved in historical month', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_tv', name: 'Gammal TV', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 400, warnIfZero: true, isArchived: true }
      ],
      months: {
        '2026-01': { monthId: '2026-01', billAmounts: { b_tv: 400 }, handledPayments: { top_total_lock: true } },
        '2026-04': { monthId: '2026-04', billAmounts: {}, handledPayments: {} }
      }
    });

    const openRes = calculateMonth(state, '2026-04');
    expect(openRes.transfersToShared.acc_anna.acc_shared).toBe(0);
    expect(openRes.transfersToShared.acc_erik.acc_shared).toBe(0);

    const histRes = calculateMonth(state, '2026-01');
    expect(histRes.transfersToShared.acc_anna.acc_shared).toBe(200);
    expect(histRes.transfersToShared.acc_erik.acc_shared).toBe(200);
  });

  it('EM-09 & EM-13: startMonth (inclusive) and endMonth (exclusive) boundaries protect historical months', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_bounded', name: 'Säsong', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1000, warnIfZero: false, startMonth: '2026-04', endMonth: '2026-06' }
      ],
      months: {
        '2026-01': { monthId: '2026-01', billAmounts: {}, handledPayments: { top_total_lock: true } },
        '2026-03': { monthId: '2026-03', billAmounts: {}, handledPayments: {} },
        '2026-04': { monthId: '2026-04', billAmounts: {}, handledPayments: {} },
        '2026-05': { monthId: '2026-05', billAmounts: {}, handledPayments: {} },
        '2026-06': { monthId: '2026-06', billAmounts: {}, handledPayments: {} }
      }
    });

    expect(calculateMonth(state, '2026-01').transfersToShared.acc_anna.acc_shared).toBe(0);
    expect(calculateMonth(state, '2026-03').transfersToShared.acc_anna.acc_shared).toBe(0);
    expect(calculateMonth(state, '2026-04').transfersToShared.acc_anna.acc_shared).toBe(500);
    expect(calculateMonth(state, '2026-05').transfersToShared.acc_anna.acc_shared).toBe(500);
    expect(calculateMonth(state, '2026-06').transfersToShared.acc_anna.acc_shared).toBe(0);
  });

  it('EM-10 / SE-029 & EM-20: Payment intervals control defaultAmount fallback while explicit 0 or explicit amount always wins', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_even', name: 'Jämn', accountId: 'acc_shared', splitType: 'equal', interval: 'even', defaultAmount: 1200, warnIfZero: false },
        { id: 'b_custom', name: 'Kvartal', accountId: 'acc_shared', splitType: 'equal', interval: 'custom', customMonths: [3, 6, 9, 12], defaultAmount: 900, warnIfZero: false },
        { id: 'b_all', name: 'Alltid', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false }
      ],
      months: {
        '2026-03': { monthId: '2026-03', billAmounts: {}, handledPayments: {} },
        '2026-04': { monthId: '2026-04', billAmounts: { b_all: 0 }, handledPayments: {} }
      }
    });

    // 2026-03 (odd, month 3): b_even=0, b_custom=900, b_all=500 -> total 1400 -> 700 each
    const mar = calculateMonth(state, '2026-03');
    expect(mar.transfersToShared.acc_anna.acc_shared).toBe(700);

    // 2026-04 (even, month 4): b_even=1200, b_custom=0, b_all=0 (explicit 0 wins over 500!) -> total 1200 -> 600 each
    const apr = calculateMonth(state, '2026-04');
    expect(apr.transfersToShared.acc_anna.acc_shared).toBe(600);

    // Explicit 500 entered on off-interval custom bill in April -> 1200 + 500 + 0 = 1700 -> 850 each
    const aprExplicitState = createBaseFixture({
      bills: state.bills,
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_custom: 500, b_all: 0 }, handledPayments: {} }
      }
    });
    expect(calculateMonth(aprExplicitState, '2026-04').transfersToShared.acc_anna.acc_shared).toBe(850);
  });

  it('EM-14 & EM-25 / SE-034: Variable payDate maps to next budget month identically across UTC-5, year-end, and leap years', () => {
    const state = createBaseFixture({
      incomes: [
        // 2026-03-01 in UTC-5 would shift to Feb 28 if parsed via new Date('2026-03-01')!
        { id: 'v1', userId: 'user_anna', name: 'Mars 1', amount: 36000, type: 'variable', payDate: '2026-03-01', includeInProportionalSplit: true },
        { id: 'v2', userId: 'user_erik', name: 'Fast Erik', amount: 24000, type: 'fixed', includeInProportionalSplit: true },
        // Year rollover: 2025-12-25 -> 2026-01
        { id: 'v3', userId: 'user_anna', name: 'Dec lön', amount: 40000, type: 'variable', payDate: '2025-12-25', includeInProportionalSplit: true },
        // Leap year: 2028-02-29 -> 2028-03
        { id: 'v4', userId: 'user_anna', name: 'Skottår', amount: 24000, type: 'variable', payDate: '2028-02-29', includeInProportionalSplit: true }
      ],
      bills: [
        { id: 'b_prop', name: 'Prop', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false }
      ],
      months: {
        '2026-01': { monthId: '2026-01', billAmounts: { b_prop: 1000 }, handledPayments: {} },
        '2026-04': { monthId: '2026-04', billAmounts: { b_prop: 1000 }, handledPayments: {} },
        '2028-03': { monthId: '2028-03', billAmounts: { b_prop: 1000 }, handledPayments: {} }
      }
    });

    // 2026-04: Anna 36000 / Erik 24000 -> 600 / 400
    expect(calculateMonth(state, '2026-04').transfersToShared.acc_anna.acc_shared).toBe(600);
    // 2026-01: Anna 40000 / Erik 24000 -> 625 / 375
    expect(calculateMonth(state, '2026-01').transfersToShared.acc_anna.acc_shared).toBe(625);
    // 2028-03: Anna 24000 / Erik 24000 -> 500 / 500
    expect(calculateMonth(state, '2028-03').transfersToShared.acc_anna.acc_shared).toBe(500);
  });

  it('EM-15: 1-person and 3-person households compute exact transfers and minimal Swishes', () => {
    // 1 person
    const solo = createBaseFixture({
      accounts: [
        { id: 'acc_shared', name: 'Huskonto', type: 'shared' },
        { id: 'acc_solo', name: 'Solo', type: 'person' }
      ],
      bills: [
        { id: 'b1', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 8000, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b1: 8000 }, handledPayments: {} } }
    });
    const soloRes = calculateMonth(solo, '2026-04');
    expect(soloRes.transfersToShared.acc_solo.acc_shared).toBe(8000);
    expect(soloRes.swishes).toHaveLength(0);

    // 3 persons: A pays 900, B pays 300, all equal -> total 1200 -> 400 each
    // Balances: A +500, B -100, C -400 -> Swishes: C->A 400, B->A 100
    const trio = createBaseFixture({
      accounts: [
        { id: 'acc_a', name: 'A', type: 'person' },
        { id: 'acc_b', name: 'B', type: 'person' },
        { id: 'acc_c', name: 'C', type: 'person' }
      ],
      bills: [
        { id: 'ba', name: 'Mat A', accountId: 'acc_a', splitType: 'equal', interval: 'all', defaultAmount: 900, warnIfZero: false },
        { id: 'bb', name: 'Mat B', accountId: 'acc_b', splitType: 'equal', interval: 'all', defaultAmount: 300, warnIfZero: false }
      ],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { ba: 900, bb: 300 }, handledPayments: {} } }
    });
    const trioRes = calculateMonth(trio, '2026-04');
    expect(trioRes.swishes).toEqual([
      { fromId: 'acc_c', toId: 'acc_a', amount: 400 },
      { fromId: 'acc_b', toId: 'acc_a', amount: 100 }
    ]);
  });

  it('EM-16: Zod rejects invalid customSplit (<100%, >100%, negative, empty) while engine normalizes legacy DB rows safely', () => {
    const base = {
      id: 'b_cust', name: 'Custom', accountId: 'acc_shared', splitType: 'custom', interval: 'all' as const, defaultAmount: 1000, warnIfZero: false
    };

    expect(safeParseBill({ ...base, customSplit: { acc_anna: 40, acc_erik: 40 } }).success).toBe(false);
    expect(safeParseBill({ ...base, customSplit: { acc_anna: 70, acc_erik: 50 } }).success).toBe(false);
    expect(safeParseBill({ ...base, customSplit: { acc_anna: -10, acc_erik: 110 } }).success).toBe(false);
    expect(safeParseBill({ ...base, customSplit: {} }).success).toBe(false);
    expect(safeParseBill({ ...base, customSplit: undefined }).success).toBe(false);
    expect(safeParseBill({ ...base, customSplit: { acc_anna: 60, acc_erik: 40 } }).success).toBe(true);

    // Defensive engine handling for legacy DB rows (sum 80% -> normalized 50/50, empty/deleted -> fallback equal)
    const legacyUnder = calculateMonth(createBaseFixture({
      bills: [{ ...base, customSplit: { acc_anna: 40, acc_erik: 40 } }],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b_cust: 1000 }, handledPayments: {} } }
    }), '2026-04');
    expect(legacyUnder.transfersToShared.acc_anna.acc_shared + legacyUnder.transfersToShared.acc_erik.acc_shared).toBe(1000);
    expect(legacyUnder.transfersToShared.acc_anna.acc_shared).toBe(500);

    const legacyEmpty = calculateMonth(createBaseFixture({
      bills: [{ ...base, customSplit: { acc_deleted: 100 } }],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b_cust: 1000 }, handledPayments: {} } }
    }), '2026-04');
    expect(legacyEmpty.transfersToShared.acc_anna.acc_shared).toBe(500);
    expect(legacyEmpty.transfersToShared.acc_erik.acc_shared).toBe(500);
  });

  it('EM-17 & EM-18: Missing/duplicate/deleted person_account_id, zero income, and negative amounts', () => {
    // Negative amounts rejected by Zod
    expect(safeParseAmount(-100).success).toBe(false);
    expect(safeParseAmount(0).success).toBe(true);

    // (a) Erik unlinked / 0 income -> Anna gets 100% proportionally
    const zeroErik = createBaseFixture({
      householdProfiles: [
        { id: 'user_anna', person_account_id: 'acc_anna' },
        { id: 'user_erik', person_account_id: undefined },
        { id: 'user_ghost', person_account_id: 'acc_deleted_other_household' }
      ],
      incomes: [
        { id: 'i1', userId: 'user_anna', name: 'Lön', amount: 30000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i2', userId: 'user_erik', name: 'Lön', amount: 20000, type: 'fixed', includeInProportionalSplit: true }
      ],
      bills: [{ id: 'b1', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false }],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b1: 1000 }, handledPayments: {} } }
    });
    const rZero = calculateMonth(zeroErik, '2026-04');
    expect(rZero.transfersToShared.acc_anna.acc_shared).toBe(1000);
    expect(rZero.transfersToShared.acc_erik.acc_shared).toBe(0);

    // (b) Two profiles pointing to same person_account_id sum deterministically without double-counting same income.id
    const sharedProfile = createBaseFixture({
      householdProfiles: [
        { id: 'user_anna', person_account_id: 'acc_anna' },
        { id: 'user_anna_alt', person_account_id: 'acc_anna' },
        { id: 'user_erik', person_account_id: 'acc_erik' }
      ],
      incomes: [
        { id: 'i_shared', userId: 'user_anna', name: 'Lön 1', amount: 20000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_shared', userId: 'user_anna', name: 'Dup ID', amount: 20000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_alt', userId: 'user_anna_alt', name: 'Lön 2', amount: 10000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_erik', userId: 'user_erik', name: 'Lön Erik', amount: 30000, type: 'fixed', includeInProportionalSplit: true }
      ],
      bills: [{ id: 'b1', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false }],
      months: { '2026-04': { monthId: '2026-04', billAmounts: { b1: 1000 }, handledPayments: {} } }
    });
    // Anna total = 20000 + 10000 = 30000 (deduped), Erik = 30000 -> 500/500
    const rDup = calculateMonth(sharedProfile, '2026-04');
    expect(rDup.transfersToShared.acc_anna.acc_shared).toBe(500);
    expect(rDup.transfersToShared.acc_erik.acc_shared).toBe(500);
  });

  it('EM-11 & EM-21 / SE-026: Store loan clamping guarantees 0 <= amort <= amount, fee <= amount - amort, amort + interest + fee === amount', async () => {
    const { useStore } = await import('../store');
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });

    const loanBill: BillDefinition = {
      id: 'b_loan', name: 'Bolån', accountId: 'acc_shared', splitType: 'equal', interval: 'all',
      defaultAmount: 3500, warnIfZero: false, isLoan: true, totalDebt: 100000, fixedFee: 50
    };
    useStore.setState({
      isDemoMode: true,
      householdId: 'hh_test',
      userId: 'user_anna',
      state: createBaseFixture({ bills: [loanBill] })
    });

    // (a) amort > total (1200 > 1000) -> clamped to 1000, fee=0, interest=0
    await useStore.getState().updateBillAmount('2026-04', 'b_loan', 1000, 1200);
    let m = useStore.getState().state.months['2026-04'];
    expect(m.billAmortization?.b_loan).toBe(1000);
    expect(m.billFee?.b_loan).toBe(0);
    expect(m.billInterest?.b_loan).toBe(0);

    // (b) amort = 980, fee = 50, total = 1000 -> amort=980, fee=20, interest=0 (sum = 1000)
    await useStore.getState().updateBillAmount('2026-04', 'b_loan', 1000, 980);
    m = useStore.getState().state.months['2026-04'];
    expect(m.billAmortization?.b_loan).toBe(980);
    expect(m.billFee?.b_loan).toBe(20);
    expect(m.billInterest?.b_loan).toBe(0);

    // (c) amort = -100 -> clamped to 0, fee=50, interest=950
    await useStore.getState().updateBillAmount('2026-04', 'b_loan', 1000, -100);
    m = useStore.getState().state.months['2026-04'];
    expect(m.billAmortization?.b_loan).toBe(0);
    expect(m.billFee?.b_loan).toBe(50);
    expect(m.billInterest?.b_loan).toBe(950);

    // (d) lowering total from 1000 (amort 800) to 400 -> amort clamped to 400, fee=0, interest=0
    await useStore.getState().updateBillAmount('2026-04', 'b_loan', 1000, 800);
    await useStore.getState().updateBillAmount('2026-04', 'b_loan', 400, 800);
    m = useStore.getState().state.months['2026-04'];
    expect(m.billAmortization?.b_loan).toBe(400);
    expect(m.billFee?.b_loan).toBe(0);
    expect(m.billInterest?.b_loan).toBe(0);

    // (e) total = 0 -> amort=0, fee=0, interest=0
    await useStore.getState().updateBillAmount('2026-04', 'b_loan', 0, 800);
    m = useStore.getState().state.months['2026-04'];
    expect(m.billAmortization?.b_loan).toBe(0);
    expect(m.billFee?.b_loan).toBe(0);
    expect(m.billInterest?.b_loan).toBe(0);
  });

  it('SE-019: store.addBill persists fixed_fee to Supabase insert payload', async () => {
    const { useStore } = await import('../store');
    const { supabase } = await import('../supabase');
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });

    const insertMock = vi.fn(() => Promise.resolve({ data: null, error: null }));
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as never);

    useStore.setState({
      isDemoMode: false,
      householdId: 'hh_1',
      userId: 'user_anna',
      state: createBaseFixture()
    });

    await useStore.getState().addBill({
      id: 'b_loan_new',
      name: 'Billån',
      accountId: 'acc_shared',
      splitType: 'custom',
      customSplit: { acc_anna: 60, acc_erik: 40 },
      defaultAmount: 2500,
      interval: 'all',
      warnIfZero: false,
      isLoan: true,
      totalDebt: 80000,
      fixedFee: 45
    });

    expect(insertMock).toHaveBeenCalledTimes(1);
    const payload = (insertMock.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(payload.fixed_fee).toBe(45);
    expect(payload.custom_split).toEqual({ acc_anna: 60, acc_erik: 40 });
  });

  it('EM-26: Full combination scenario matches independent hand-calculated transfers and Swish', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_rent', name: 'Hyra', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 10000, warnIfZero: false },
        { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1200, warnIfZero: false, isAutoTransfer: 'acc_anna' },
        { id: 'b_car', name: 'Bil', accountId: 'acc_shared', splitType: 'custom', customSplit: { acc_anna: 70, acc_erik: 30 }, interval: 'all', defaultAmount: 2000, warnIfZero: false, isAutoTransfer: 'all' },
        { id: 'b_net', name: 'Internet', accountId: 'acc_anna', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false },
        { id: 'b_stream', name: 'Streaming', accountId: 'acc_erik', splitType: 'acc_anna', interval: 'all', defaultAmount: 300, warnIfZero: false },
        { id: 'b_loan', name: 'Lån', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 3500, warnIfZero: false, isLoan: true, totalDebt: 100000, fixedFee: 45 }
      ],
      months: {
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { b_rent: 10000, b_el: 1200, b_car: 2000, b_net: 500, b_stream: 300, b_loan: 3500 },
          billAmortization: { b_loan: 2500 },
          billFee: { b_loan: 45 },
          billInterest: { b_loan: 955 },
          handledPayments: { top_total_lock: true }
        }
      }
    });

    const res = calculateMonth(state, '2026-04');
    // Anna manual: 6000 (rent) + (600 - 1200 auto El) + 0 (auto_all Bil) + 1750 (loan) = 7150
    // Erik manual: 4000 (rent) + 600 (El) + 0 (auto_all Bil) + 1750 (loan) = 6350
    // Total into acc_shared: 7150 + 6350 + 1200 (Anna auto) + 2000 (all auto) = 16700 === 10000 + 1200 + 2000 + 3500!
    expect(res.transfersToShared.acc_anna.acc_shared).toBe(7150);
    expect(res.transfersToShared.acc_erik.acc_shared).toBe(6350);
    expect(res.swishes).toEqual([{ fromId: 'acc_anna', toId: 'acc_erik', amount: 50 }]);
  });

  it('EM-22 / SE-107 (Before/After Analysis): Documents impact when fixed salary changes on a locked historical month without snapshot', () => {
    const lockedJan = createBaseFixture({
      incomes: [
        { id: 'i_a', userId: 'user_anna', name: 'Lön Anna', amount: 30000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_e', userId: 'user_erik', name: 'Lön Erik', amount: 24000, type: 'fixed', includeInProportionalSplit: true }
      ],
      bills: [
        { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false }
      ],
      months: {
        '2026-01': { monthId: '2026-01', billAmounts: { b_el: 1000 }, handledPayments: { top_total_lock: true } }
      }
    });

    const beforeRaise = calculateMonth(lockedJan, '2026-01');
    expect(beforeRaise.transfersToShared.acc_anna.acc_shared).toBe(555.56);
    expect(beforeRaise.transfersToShared.acc_erik.acc_shared).toBe(444.44);

    // Without Stage 4 snapshots (SE-107), raising Anna's fixed salary in April alters Jan calculation dynamically:
    const afterRaise: AppState = {
      ...lockedJan,
      incomes: [
        { id: 'i_a', userId: 'user_anna', name: 'Lön Anna', amount: 50000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_e', userId: 'user_erik', name: 'Lön Erik', amount: 24000, type: 'fixed', includeInProportionalSplit: true }
      ]
    };
    const recalculated = calculateMonth(afterRaise, '2026-01');
    // Documented SE-107 drift (resolved by month_lock_snapshots in Stage 4; never auto-fabricates pre-existing locked months)
    expect(recalculated.transfersToShared.acc_anna.acc_shared).toBe(675.68);
    expect(recalculated.transfersToShared.acc_erik.acc_shared).toBe(324.32);
  });
});
