// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { useStore } from '../store';
import { runRelationalMigration } from '../migrateToRelational';
import PrivateView from '../components/PrivateView';
import Statistics from '../components/Statistics';
import { createBaseFixture } from '../engine/testFixtures';
import type { AppState } from '../types';

const upsertCalls: Array<{ table: string; payload: unknown }> = [];
let mockTableResponses: Record<string, { data?: unknown; error?: unknown } | (() => Promise<{ data?: unknown; error?: unknown }>)> = {};

vi.mock('../supabase', () => {
  const makeBuilder = (table: string) => {
    const builder: Record<string, unknown> = {};
    const resolveTable = () => {
      const handler = mockTableResponses[table];
      if (typeof handler === 'function') return handler();
      return Promise.resolve(handler ?? { data: [], error: null });
    };
    builder.select = vi.fn(() => builder);
    builder.eq = vi.fn(() => builder);
    builder.gte = vi.fn(() => builder);
    builder.lte = vi.fn(() => builder);
    builder.limit = vi.fn(() => builder);
    builder.single = vi.fn(() => resolveTable());
    builder.maybeSingle = vi.fn(() => resolveTable());
    builder.insert = vi.fn((payload: unknown) => {
      upsertCalls.push({ table, payload });
      return resolveTable();
    });
    builder.update = vi.fn((payload: unknown) => {
      upsertCalls.push({ table, payload });
      return builder;
    });
    builder.upsert = vi.fn((payload: unknown) => {
      upsertCalls.push({ table, payload });
      return resolveTable();
    });
    builder.delete = vi.fn(() => builder);
    builder.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
      resolveTable().then(resolve, reject);
    return builder;
  };

  return {
    supabase: {
      from: vi.fn((table: string) => makeBuilder(table)),
      rpc: vi.fn(async () => ({ data: null, error: null })),
      channel: vi.fn(() => ({ on: vi.fn().mockReturnThis(), subscribe: vi.fn() })),
      removeChannel: vi.fn()
    }
  };
});

let mockAuthUser: { id: string; email: string } | null = { id: 'user_anna', email: 'anna@example.test' };

vi.mock('../AuthContext', () => ({
  useAuth: () => ({
    user: mockAuthUser,
    role: 'owner',
    householdId: 'hh_test',
    isAdmin: false
  })
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  BarChart: () => <div />,
  Bar: () => null,
  PieChart: () => <div />,
  Pie: () => null,
  Cell: () => null,
  LineChart: () => <div />,
  Line: () => null,
  LabelList: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null
}));

describe('Stage 4 Data Integrity, Locks, Rollbacks & Migration (SE-021, SE-023–SE-026, SE-030–SE-033)', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    upsertCalls.length = 0;
    mockTableResponses = {};
    mockAuthUser = { id: 'user_anna', email: 'anna@example.test' };
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
  });

  it('SE-023: unlockAccount unlocks swish_<from>_to_<to> and underscore account IDs, and copyFromPreviousMonth respects top_total_lock', async () => {
    const state = createBaseFixture({
      accounts: [
        { id: 'shared_1', name: 'Gemensamt', type: 'shared', transferMethod: 'transfer' },
        { id: 'person_1', name: 'Anna', type: 'person', transferMethod: 'swish' },
        { id: 'person_2', name: 'Erik', type: 'person', transferMethod: 'swish' }
      ],
      bills: [
        { id: 'b1', name: 'Hyra', accountId: 'shared_1', splitType: 'equal', interval: 'all', defaultAmount: 1000, warnIfZero: false }
      ],
      months: {
        '2026-03': { monthId: '2026-03', billAmounts: { b1: 9999 }, handledPayments: {} },
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { b1: 1000 },
          handledPayments: {
            top_total_lock: true,
            transfer_person_1_shared_1: true,
            swish_person_1_to_person_2: true
          }
        }
      }
    });

    useStore.setState({ isDemoMode: true, householdId: 'hh_1', userId: 'user_anna', state });

    // copyFromPreviousMonth MUST NOT overwrite b1 when top_total_lock is active!
    await useStore.getState().copyFromPreviousMonth('2026-04');
    expect(useStore.getState().state.months['2026-04'].billAmounts.b1).toBe(1000);

    // unlockAccount on person_2 MUST unlock swish_person_1_to_person_2 (and top_total_lock)!
    await useStore.getState().unlockAccount('2026-04', 'person_2');
    const handledAfter = useStore.getState().state.months['2026-04'].handledPayments!;
    expect(handledAfter['swish_person_1_to_person_2']).toBe(false);
    expect(handledAfter['top_total_lock']).toBe(false);
    // transfer_person_1_shared_1 does not involve person_2, so it remains locked
    expect(handledAfter['transfer_person_1_shared_1']).toBe(true);

    // unlockAccount on shared_1 MUST unlock transfer_person_1_shared_1 even with underscores in both IDs!
    await useStore.getState().unlockAccount('2026-04', 'shared_1');
    expect(useStore.getState().state.months['2026-04'].handledPayments!['transfer_person_1_shared_1']).toBe(false);
  });

  it('SE-024 (EM-12): Private month locks are isolated per userId and copyPrivateFromPreviousMonth only copies current user bills', async () => {
    const state = createBaseFixture({
      privateBills: [
        { id: 'pb_anna', name: 'Gym', userId: 'user_anna', defaultAmount: 499, interval: 'all' },
        { id: 'pb_erik', name: 'Golf', userId: 'user_erik', defaultAmount: 800, interval: 'all' }
      ],
      privateMonths: {
        '2026-03': { monthId: '2026-03', billAmounts: { pb_anna: 499, pb_erik: 800 } },
        '2026-04': { monthId: '2026-04', billAmounts: {} }
      }
    });

    // Anna locks her private month
    useStore.setState({ isDemoMode: false, householdId: 'hh_1', userId: 'user_anna', state });
    await useStore.getState().togglePrivateLock('2026-04');

    // Switch to Erik: Erik's private month MUST still be unlocked!
    useStore.setState({ userId: 'user_erik' });
    mockAuthUser = { id: 'user_erik', email: 'erik@example.test' };
    const { unmount } = render(<PrivateView currentMonth="2026-04" />);
    expect(screen.getByRole('button', { name: /Markera månad som klar/i })).toBeInTheDocument();
    unmount();

    // Erik copies from previous month -> MUST copy ONLY pb_erik, NOT pb_anna!
    await useStore.getState().copyPrivateFromPreviousMonth('2026-04');
    const aprAmounts = useStore.getState().state.privateMonths!['2026-04'].billAmounts;
    expect(aprAmounts.pb_erik).toBe(800);
    expect(aprAmounts.pb_anna).toBeUndefined();
  });

  it('SE-026: copyFromPreviousMonth preserves loan amortization/interest/fee and skips archived or out-of-range bills', async () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_loan', name: 'Bolån', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 3500, warnIfZero: false, isLoan: true, totalDebt: 100000, fixedFee: 45 },
        { id: 'b_stopped', name: 'Stoppad', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false, endMonth: '2026-04' },
        { id: 'b_future', name: 'Framtid', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 600, warnIfZero: false, startMonth: '2026-05' }
      ],
      months: {
        '2026-03': {
          monthId: '2026-03',
          billAmounts: { b_loan: 3500, b_stopped: 500 },
          billAmortization: { b_loan: 2500 },
          billFee: { b_loan: 45 },
          billInterest: { b_loan: 955 },
          handledPayments: {}
        },
        '2026-04': { monthId: '2026-04', billAmounts: {}, handledPayments: {} }
      }
    });

    useStore.setState({ isDemoMode: false, householdId: 'hh_1', userId: 'user_anna', state });
    await useStore.getState().copyFromPreviousMonth('2026-04');

    const apr = useStore.getState().state.months['2026-04'];
    expect(apr.billAmounts.b_loan).toBe(3500);
    expect(apr.billAmortization?.b_loan).toBe(2500);
    expect(apr.billFee?.b_loan).toBe(45);
    expect(apr.billInterest?.b_loan).toBe(955);
    expect(apr.billAmounts.b_stopped).toBeUndefined();
    expect(apr.billAmounts.b_future).toBeUndefined();

    // Verify Supabase upsert payload also persisted loan fields
    const dbCall = upsertCalls.find(c => c.table === 'month_bill_amounts');
    expect(dbCall).toBeDefined();
    const rows = dbCall!.payload as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bill_id: 'b_loan', amount: 3500, amortization: 2500, fee: 45, interest: 955 });
  });

  it('SE-025 & SE-030 (EM-23): Field-specific rollback does not overwrite concurrent successful edits, and loadCloud preserves older years and survives DB errors', async () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false },
        { id: 'b_hyra', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 10000, warnIfZero: false }
      ],
      months: {
        '2024-06': { monthId: '2024-06', billAmounts: { b_el: 400 }, handledPayments: { top_total_lock: true } },
        '2026-04': { monthId: '2026-04', billAmounts: { b_el: 500, b_hyra: 10000 }, handledPayments: {} }
      }
    });

    let rejectFirstEl!: (v: { error: { message: string } }) => void;
    let callCount = 0;
    mockTableResponses['month_bill_amounts'] = () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise(resolve => { rejectFirstEl = resolve; });
      }
      return Promise.resolve({ error: null });
    };

    useStore.setState({ isDemoMode: false, householdId: 'hh_1', userId: 'user_anna', state });

    // Start slow failing request 1 (El -> 800), then succeed request 2 (Hyra -> 11000) & request 3 (El -> 900)
    const p1 = useStore.getState().updateBillAmount('2026-04', 'b_el', 800);
    await useStore.getState().updateBillAmount('2026-04', 'b_hyra', 11000);
    await useStore.getState().updateBillAmount('2026-04', 'b_el', 900);

    // Now request 1 fails -> MUST NOT roll back Hyra (11000) OR newer El (900)!
    rejectFirstEl({ error: { message: 'timeout' } });
    await p1;

    expect(useStore.getState().state.months['2026-04'].billAmounts.b_hyra).toBe(11000);
    expect(useStore.getState().state.months['2026-04'].billAmounts.b_el).toBe(900);

    // Demo mode saveIncome works even when householdId/userId are null (SE-030)
    useStore.setState({ isDemoMode: true, householdId: null, userId: null, state: createBaseFixture({ incomes: [] }) });
    await useStore.getState().saveIncome({ name: 'Demo Lön', amount: 25000, type: 'fixed' });
    expect(useStore.getState().state.incomes).toHaveLength(1);
  });

  it('SE-021: runRelationalMigration remaps split_type & payment_id (preserving lock semantics), attributes private bills to real owners, keeps all fields, and propagates DB errors', async () => {
    const legacyState: AppState = {
      accounts: [
        { id: 'acc_shared', name: 'Huskonto', type: 'shared', transferMethod: 'transfer' },
        { id: 'acc_anna', name: 'Anna', type: 'person', transferMethod: 'swish' },
        { id: 'acc_erik', name: 'Erik', type: 'person', transferMethod: 'swish' }
      ],
      bills: [
        {
          id: 'bill_1', name: 'Billån', accountId: 'acc_shared', splitType: 'acc_anna',
          customSplit: { acc_anna: 60, acc_erik: 40 }, defaultAmount: 3000, interval: 'all',
          warnIfZero: false, isLoan: true, totalDebt: 50000, fixedFee: 45,
          isArchived: false, isAutoTransfer: 'acc_anna', startMonth: '2026-01', endMonth: '2026-12'
        }
      ],
      months: {
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { bill_1: 3000 },
          billAmortization: { bill_1: 2000 },
          billFee: { bill_1: 45 },
          billInterest: { bill_1: 955 },
          handledPayments: {
            top_total_lock: true,
            transfer_acc_anna_acc_shared: true,
            swish_acc_anna_to_acc_erik: true
          }
        }
      },
      privateBills: [
        { id: 'pb_erik', userId: 'user_erik', name: 'Golf', defaultAmount: 800, interval: 'all', fixedFee: 25, startMonth: '2026-01' }
      ],
      privateMonths: {
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { pb_erik: 800 },
          isLocked: true
        }
      },
      settings: { showSummary: true, showSwishSummary: true, showTransferSummary: true, reminderDay: 25 }
    };

    mockTableResponses['households'] = { data: { state_json: legacyState }, error: null };

    await runRelationalMigration('hh_mig', 'user_anna');

    const accPayload = upsertCalls.find(c => c.table === 'accounts')?.payload as Array<Record<string, unknown>>;
    const billPayload = upsertCalls.find(c => c.table === 'bills')?.payload as Array<Record<string, unknown>>;
    const handledPayload = upsertCalls.find(c => c.table === 'month_handled_payments')?.payload as Array<Record<string, unknown>>;
    const privAmtPayload = upsertCalls.find(c => c.table === 'private_month_amounts')?.payload as Array<Record<string, unknown>>;

    const annaUuid = accPayload.find(a => a.name === 'Anna')!.id as string;
    const erikUuid = accPayload.find(a => a.name === 'Erik')!.id as string;
    const sharedUuid = accPayload.find(a => a.name === 'Huskonto')!.id as string;

    // split_type, is_auto_transfer, custom_split, fixed_fee, start_month, end_month remapped & preserved
    expect(billPayload[0].split_type).toBe(annaUuid);
    expect(billPayload[0].is_auto_transfer).toBe(annaUuid);
    expect(billPayload[0].fixed_fee).toBe(45);
    expect(billPayload[0].start_month).toBe('2026-01');
    expect(billPayload[0].end_month).toBe('2026-12');
    expect(billPayload[0].custom_split).toEqual({ [annaUuid]: 60, [erikUuid]: 40 });

    // payment_id remapped semantically (NEVER random UUIDs!)
    const paymentIds = handledPayload.map(p => p.payment_id);
    expect(paymentIds).toContain('top_total_lock');
    expect(paymentIds).toContain(`transfer_${annaUuid}_${sharedUuid}`);
    expect(paymentIds).toContain(`swish_${annaUuid}_to_${erikUuid}`);

    // Private month amount attributed to real bill owner (user_erik), NOT migrating user_anna!
    expect(privAmtPayload[0].user_id).toBe('user_erik');

    // DB error during migration MUST propagate instead of silently succeeding
    mockTableResponses['accounts'] = { data: null, error: { message: 'accounts constraint failed' } };
    await expect(runRelationalMigration('hh_mig', 'user_anna')).rejects.toThrow(/Accounts migration failed/i);
  });

  it('SE-031: PrivateView switches cleanly from demo_user_1 to real user without getting stuck', () => {
    const demoState = createBaseFixture({
      householdProfiles: [{ id: 'demo_user_1', email: 'demo@smartekonomi.se', person_account_id: 'acc_anna' }],
      privateBills: [{ id: 'pb_demo', name: 'Demo Gym', userId: 'demo_user_1', defaultAmount: 300, interval: 'all' }],
      privateMonths: { '2026-04': { monthId: '2026-04', billAmounts: { pb_demo: 300 } } }
    });
    useStore.setState({ isDemoMode: true, householdId: null, userId: null, state: demoState });

    const { rerender } = render(<PrivateView currentMonth="2026-04" />);
    expect(screen.getByText('Demo Gym')).toBeInTheDocument();

    // Now user logs in as user_anna (leaves demo mode)
    const realState = createBaseFixture({
      privateBills: [{ id: 'pb_real', name: 'Annas Riktiga Gym', userId: 'user_anna', defaultAmount: 499, interval: 'all' }],
      privateMonths: { '2026-04': { monthId: '2026-04', billAmounts: { pb_real: 499 } } }
    });
    mockAuthUser = { id: 'user_anna', email: 'anna@example.test' };
    useStore.setState({ isDemoMode: false, householdId: 'hh_real', userId: 'user_anna', state: realState });

    rerender(<PrivateView currentMonth="2026-04" />);
    expect(screen.getByText('Annas Riktiga Gym')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Markera månad som klar/i })).toBeInTheDocument();
  });

  it('SE-033: Statistics "Hämta äldre år" advances past empty gap years (e.g. 2026 -> 2025 empty -> 2024)', async () => {
    const loadYearSpy = vi.fn(async () => true);
    const state = createBaseFixture({
      bills: [{ id: 'b1', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 5000, warnIfZero: false }],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b1: 5000 }, handledPayments: { top_total_lock: true } }
      }
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_1', userId: 'user_anna', state, loadYear: loadYearSpy as unknown as (y: string) => Promise<boolean> });

    render(<Statistics />);
    const btn1 = screen.getByRole('button', { name: /Hämta äldre år \(2025\)/i });
    fireEvent.click(btn1);
    await vi.waitFor(() => expect(loadYearSpy).toHaveBeenCalledWith('2025'));

    // Even though 2025 had 0 locked months, the button MUST now offer 2024 instead of staying stuck at 2025!
    const btn2 = await screen.findByRole('button', { name: /Hämta äldre år \(2024\)/i });
    expect(btn2).toBeInTheDocument();
  });

  it('SE-025: loadCloud preserves already-loaded older years and keeps existing state on DB error', async () => {
    const existingState = createBaseFixture({
      bills: [{ id: 'b_keep', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 9000, warnIfZero: false }],
      months: {
        '2024-06': { monthId: '2024-06', billAmounts: { b_keep: 8500 }, handledPayments: { top_total_lock: true } }
      }
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_1', userId: 'user_anna', state: existingState, isCloudLoaded: true });

    // 1. Simulated DB error on bills -> existing state MUST NOT be wiped!
    mockTableResponses['accounts'] = { data: [{ id: 'acc_shared', name: 'Huskonto', type: 'shared' }], error: null };
    mockTableResponses['bills'] = { data: null, error: { message: 'DB 500' } };
    useStore.getState().initCloud('hh_1', 'user_anna');
    await new Promise(r => setTimeout(r, 30));
    expect(useStore.getState().state.bills).toHaveLength(1);
    expect(useStore.getState().state.months['2024-06'].billAmounts.b_keep).toBe(8500);

    // 2. Successful loadCloud merges new year data while preserving older loaded year 2024-06!
    mockTableResponses['bills'] = {
      data: [{ id: 'b_keep', name: 'Hyra', account_id: 'acc_shared', split_type: 'equal', default_amount: 9000, interval: 'all', warn_if_zero: false }],
      error: null
    };
    mockTableResponses['month_bill_amounts'] = {
      data: [{ month_id: '2026-04', bill_id: 'b_keep', amount: 9200 }],
      error: null
    };
    useStore.getState().initCloud('hh_1', 'user_anna');
    await vi.waitFor(() => {
      expect(useStore.getState().state.months['2026-04']?.billAmounts.b_keep).toBe(9200);
    });
    expect(useStore.getState().state.months['2024-06']?.billAmounts.b_keep).toBe(8500);
  });

  it('SE-107 (Store lifecycle): lock -> snapshot captured -> locked edit blocked -> salary raise keeps locked calculation -> unlock clears snapshot -> edit & re-lock captures updated snapshot', async () => {
    const initialState = createBaseFixture({
      incomes: [
        { id: 'i_a', userId: 'user_anna', name: 'Lön Anna', amount: 30000, type: 'fixed', includeInProportionalSplit: true },
        { id: 'i_e', userId: 'user_erik', name: 'Lön Erik', amount: 24000, type: 'fixed', includeInProportionalSplit: true }
      ],
      bills: [
        { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 1000, warnIfZero: false }
      ],
      months: {
        '2026-01': { monthId: '2026-01', billAmounts: { b_el: 1000 }, handledPayments: {} }
      }
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_1', userId: 'user_anna', state: initialState });

    // 1. Lock 2026-01 via top_total_lock -> captures snapshot
    await useStore.getState().togglePaymentStatus('2026-01', 'top_total_lock');
    expect(useStore.getState().state.months['2026-01'].lockSnapshot?.calculation.transfersToShared.acc_anna.acc_shared).toBe(555.56);
    expect(upsertCalls.some(c => c.table === 'month_lock_snapshots')).toBe(true);

    // 2. Concurrent edit on locked account is blocked
    await useStore.getState().updateBillAmount('2026-01', 'b_el', 9999);
    expect(useStore.getState().state.months['2026-01'].billAmounts.b_el).toBe(1000);

    // 3. Raise Anna's fixed salary -> locked 2026-01 calculation stays 555.56!
    await useStore.getState().saveIncome({ id: 'i_a', name: 'Lön Anna', amount: 50000, type: 'fixed', includeInProportionalSplit: true });
    const { resolveSharedMonthCalculation } = await import('../store');
    expect(resolveSharedMonthCalculation(useStore.getState().state, '2026-01').transfersToShared.acc_anna.acc_shared).toBe(555.56);

    // 4. Unlock -> clears snapshot, allows edit, re-lock captures NEW snapshot!
    await useStore.getState().unlockAccount('2026-01', 'top_total_only');
    expect(useStore.getState().state.months['2026-01'].lockSnapshot).toBeUndefined();

    await useStore.getState().updateBillAmount('2026-01', 'b_el', 1480);
    expect(useStore.getState().state.months['2026-01'].billAmounts.b_el).toBe(1480);

    await useStore.getState().togglePaymentStatus('2026-01', 'top_total_lock');
    // 1480 * (50000 / 74000) = 1000.00!
    expect(useStore.getState().state.months['2026-01'].lockSnapshot?.calculation.transfersToShared.acc_anna.acc_shared).toBe(1000);
  });
});
