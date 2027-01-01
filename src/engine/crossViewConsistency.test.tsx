// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import ExcelJS from 'exceljs';
import { useStore } from '../store';
import MonthView from '../components/MonthView';
import Summary from '../components/Summary';
import PrivateView from '../components/PrivateView';
import Statistics from '../components/Statistics';
import { exportToExcel } from '../excel';
import { createBaseFixture } from './testFixtures';
import type { AppState } from '../types';

const capturedBlobs: { blob: Blob; filename: string }[] = [];

vi.mock('file-saver', () => ({
  saveAs: vi.fn((blob: Blob, filename: string) => {
    capturedBlobs.push({ blob, filename });
  })
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div data-testid="chart">{children}</div>,
  BarChart: ({ data }: { data: unknown[] }) => <div data-testid="barchart-data">{JSON.stringify(data)}</div>,
  Bar: () => null,
  PieChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Pie: ({ data }: { data: unknown[] }) => <div data-testid="piechart-data">{JSON.stringify(data)}</div>,
  Cell: () => null,
  LineChart: ({ data }: { data: unknown[] }) => <div data-testid="linechart-data">{JSON.stringify(data)}</div>,
  Line: () => null,
  LabelList: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null
}));

let mockAuthUser: { id: string; email: string } | null = { id: 'user_anna', email: 'anna@example.test' };

vi.mock('../AuthContext', () => ({
  useAuth: () => ({
    user: mockAuthUser,
    role: 'owner',
    householdId: 'hh_test',
    isAdmin: false
  })
}));

vi.mock('../supabase', () => ({
  supabase: {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      upsert: vi.fn(async () => ({ error: null }))
    })),
    rpc: vi.fn(async () => ({ data: null, error: null })),
    channel: vi.fn(() => ({ on: vi.fn().mockReturnThis(), subscribe: vi.fn() })),
    removeChannel: vi.fn()
  }
}));

function buildEm26State(): AppState {
  return createBaseFixture({
    bills: [
      { id: 'b_rent', name: 'Hyra', accountId: 'acc_shared', splitType: 'proportional', interval: 'all', defaultAmount: 10000, warnIfZero: false },
      { id: 'b_el', name: 'El', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1200, warnIfZero: false, isAutoTransfer: 'acc_anna' },
      { id: 'b_car', name: 'Bil', accountId: 'acc_shared', splitType: 'custom', customSplit: { acc_anna: 70, acc_erik: 30 }, interval: 'all', defaultAmount: 2000, warnIfZero: false, isAutoTransfer: 'all' },
      { id: 'b_net', name: 'Internet', accountId: 'acc_anna', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false },
      { id: 'b_stream', name: 'Streaming', accountId: 'acc_erik', splitType: 'acc_anna', interval: 'all', defaultAmount: 300, warnIfZero: false },
      { id: 'b_loan', name: 'Lån', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 3500, warnIfZero: false, isLoan: true, totalDebt: 100000, fixedFee: 45 },
      { id: 'b_archived', name: 'Gammal TV', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 400, warnIfZero: true, isArchived: true }
    ],
    months: {
      '2026-01': {
        monthId: '2026-01',
        billAmounts: { b_archived: 400, b_rent: 0, b_el: 0, b_car: 0, b_net: 0, b_stream: 0, b_loan: 0 },
        handledPayments: { top_total_lock: true }
      },
      '2026-04': {
        monthId: '2026-04',
        billAmounts: { b_rent: 10000, b_el: 1200, b_car: 2000, b_net: 500, b_stream: 300, b_loan: 3500 },
        billAmortization: { b_loan: 2500 },
        billFee: { b_loan: 45 },
        billInterest: { b_loan: 955 },
        handledPayments: { top_total_lock: true }
      }
    },
    privateBills: [
      { id: 'pb_gym', name: 'Gym', userId: 'user_anna', defaultAmount: 499, interval: 'all', warnIfZero: false },
      { id: 'pb_golf', name: 'Golf', userId: 'user_erik', defaultAmount: 800, interval: 'all', warnIfZero: false }
    ],
    privateMonths: {
      '2026-04': {
        monthId: '2026-04',
        billAmounts: { pb_gym: 499, pb_golf: 800 },
        isLocked: true
      }
    }
  });
}

async function loadExportedWorkbook(state: AppState, userId: string): Promise<ExcelJS.Workbook> {
  capturedBlobs.length = 0;
  await exportToExcel(state, userId);
  expect(capturedBlobs).toHaveLength(1);
  const arrBuf = await capturedBlobs[0].blob.arrayBuffer();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(arrBuf);
  return wb;
}

describe('Cross-View & Excel Independent Consistency (EM-26, SE-020, SE-027, SE-028, SE-032)', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    capturedBlobs.length = 0;
    mockAuthUser = { id: 'user_anna', email: 'anna@example.test' };
  });

  it('EM-26: MonthView, Summary, PrivateView, Statistics (Inkomst/Utgift + Loans) and parsed ExcelJS workbook all match hand-calculated truth', async () => {
    const state = buildEm26State();
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    // 1. MonthView -> 17 500 kr total, Gammal TV NOT shown in 2026-04, proportional banner shows 60% / 40%
    const mv = render(<MonthView currentMonth="2026-04" />);
    expect(screen.getByText(/17\s?500 kr/)).toBeInTheDocument();
    expect(screen.queryByText('Gammal TV')).not.toBeInTheDocument();
    expect(screen.getByText(/Annas konto \(60%\)/)).toBeInTheDocument();
    expect(screen.getByText(/Eriks konto \(40%\)/)).toBeInTheDocument();
    mv.unmount();

    // 2. Summary -> Anna 7 150 kr (6000 + 600 - 1200 auto + 1750), Erik 6 350 kr, Swish Anna -> Erik 50 kr, archived Gammal TV does NOT block completion
    const sm = render(<Summary currentMonth="2026-04" />);
    expect(screen.getByText(/7\s?150 kr/)).toBeInTheDocument();
    expect(screen.getByText(/6\s?350 kr/)).toBeInTheDocument();
    expect(screen.getByText(/Anna för över till Erik/i)).toBeInTheDocument();
    expect(screen.getByText(/^50 kr$/)).toBeInTheDocument();
    sm.unmount();

    // 3. PrivateView -> Anna 499 kr, Erik 800 kr
    const pvAnna = render(<PrivateView currentMonth="2026-04" />);
    expect(screen.getByText(/499 kr/)).toBeInTheDocument();
    pvAnna.unmount();

    mockAuthUser = { id: 'user_erik', email: 'erik@example.test' };
    const pvErik = render(<PrivateView currentMonth="2026-04" />);
    expect(screen.getByText(/800 kr/)).toBeInTheDocument();
    pvErik.unmount();

    // 4. Statistics (Shared Loans + Inkomst/Utgift for Anna & Erik)
    mockAuthUser = { id: 'user_anna', email: 'anna@example.test' };
    const stAnna = render(<Statistics />);
    // Loan progress: 2 500 kr betalt av 100 000 kr -> 97 500 kr kvar
    expect(screen.getByText(/2\s?500 kr betalt av 100\s?000 kr/)).toBeInTheDocument();
    expect(screen.getByText(/97\s?500 kr kvar/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Inkomst \/ Utgift/i }));
    const annaTableRows = screen.getAllByRole('row');
    const annaAprRow = annaTableRows.find(r => r.textContent?.includes('2026-04'));
    expect(annaAprRow).toBeTruthy();
    expect(annaAprRow?.textContent).toMatch(/41\s?000 kr/);
    expect(annaAprRow?.textContent).toMatch(/10\s?799 kr/);
    expect(annaAprRow?.textContent).toMatch(/\+30\s?201 kr/);
    stAnna.unmount();

    mockAuthUser = { id: 'user_erik', email: 'erik@example.test' };
    const stErik = render(<Statistics />);
    fireEvent.click(screen.getByRole('button', { name: /Inkomst \/ Utgift/i }));
    const erikAprRow = screen.getAllByRole('row').find(r => r.textContent?.includes('2026-04'));
    expect(erikAprRow).toBeTruthy();
    expect(erikAprRow?.textContent).toMatch(/24\s?000 kr/);
    expect(erikAprRow?.textContent).toMatch(/8\s?000 kr/);
    expect(erikAprRow?.textContent).toMatch(/\+16\s?000 kr/);
    stErik.unmount();

    // 5. Real exported ExcelJS workbook parsed back -> verify all 4 sheets!
    const wbAnna = await loadExportedWorkbook(state, 'user_anna');
    const ws1 = wbAnna.getWorksheet('Gemensamma Räkningar')!;
    // Find TOTALT row
    let totalRow1: ExcelJS.Row | undefined;
    let archivedRow1: ExcelJS.Row | undefined;
    ws1.eachRow((row) => {
      if (row.getCell(1).value === 'TOTALT') totalRow1 = row;
      if (row.getCell(1).value === 'Gammal TV') archivedRow1 = row;
    });
    expect(totalRow1).toBeDefined();
    // Col 3 = 2026-01 (400), Col 4 = 2026-04 (17500)
    expect(totalRow1!.getCell(3).value).toBe(400);
    expect(totalRow1!.getCell(4).value).toBe(17500);
    // Archived bill preserved in 2026-01 (400), 0 in 2026-04
    expect(archivedRow1!.getCell(3).value).toBe(400);
    expect(archivedRow1!.getCell(4).value).toBe(0);

    // Sheet 2: Transfers & Swish for 2026-04
    const ws2 = wbAnna.getWorksheet('Överföringar & Swish')!;
    const s2Rows: Array<[unknown, unknown, unknown, unknown]> = [];
    ws2.eachRow((row, idx) => {
      if (idx > 1 && row.getCell(1).value === '2026-04') {
        s2Rows.push([row.getCell(1).value, row.getCell(2).value, row.getCell(3).value, row.getCell(4).value]);
      }
    });
    expect(s2Rows).toContainEqual(['2026-04', 'Annas konto', 'Huskonto', 7150]);
    expect(s2Rows).toContainEqual(['2026-04', 'Eriks konto', 'Huskonto', 6350]);
    expect(s2Rows).toContainEqual(['2026-04', 'Annas konto', 'Eriks konto', 50]);

    // Sheet 3: Anna Private Bills -> 499 in 2026-04
    const ws3 = wbAnna.getWorksheet('Mina Privata Räkningar')!;
    let totalRow3: ExcelJS.Row | undefined;
    ws3.eachRow((row) => {
      if (row.getCell(1).value === 'TOTALT') totalRow3 = row;
    });
    expect(totalRow3!.getCell(2).value).toBe(499);

    // Sheet 4: Anna Inkomst vs Utgift -> 2026-04: 41000 / 10799 / 30201
    const ws4Anna = wbAnna.getWorksheet('Min Lön & Kvar')!;
    let aprRow4Anna: ExcelJS.Row | undefined;
    ws4Anna.eachRow((row) => {
      if (row.getCell(1).value === '2026-04') aprRow4Anna = row;
    });
    expect(aprRow4Anna!.getCell(2).value).toBe(41000);
    expect(aprRow4Anna!.getCell(3).value).toBe(10799);
    expect(aprRow4Anna!.getCell(4).value).toBe(30201);

    // Sheet 4 for Erik -> 2026-04: 24000 / 8000 / 16000
    const wbErik = await loadExportedWorkbook(state, 'user_erik');
    const ws4Erik = wbErik.getWorksheet('Min Lön & Kvar')!;
    let aprRow4Erik: ExcelJS.Row | undefined;
    ws4Erik.eachRow((row) => {
      if (row.getCell(1).value === '2026-04') aprRow4Erik = row;
    });
    expect(aprRow4Erik!.getCell(2).value).toBe(24000);
    expect(aprRow4Erik!.getCell(3).value).toBe(8000);
    expect(aprRow4Erik!.getCell(4).value).toBe(16000);
  });

  it('SE-020: Archived bill with warnIfZero does NOT block marking payment done in Summary', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_active', name: 'Hyra', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 5000, warnIfZero: true },
        { id: 'b_arch', name: 'Arkiverad El', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: true, isArchived: true }
      ],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_active: 5000 }, handledPayments: {} }
      }
    });
    useStore.setState({ isDemoMode: true, householdId: 'hh_test', userId: 'user_anna', state });

    render(<Summary currentMonth="2026-04" />);
    const buttons = screen.getAllByRole('button', { name: /Markera som klar/i });
    fireEvent.click(buttons[0]);
    expect(screen.queryByText(/Räkningar saknas/i)).not.toBeInTheDocument();
  });

  it('SE-027 & SE-028: Statistics does not corrupt Total when a bill is named "Total" and handles totalDebt=0 without NaN', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_tot', name: 'Total', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 500, warnIfZero: false },
        { id: 'b_other', name: 'Huskonto', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1500, warnIfZero: false },
        { id: 'b_zero_debt', name: 'Nollskuld', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 100, warnIfZero: false, isLoan: true, totalDebt: 0 }
      ],
      months: {
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { b_tot: 500, b_other: 1500, b_zero_debt: 100 },
          handledPayments: { top_total_lock: true }
        }
      }
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    const { container } = render(<Statistics />);
    // Total across 3 bills = 2100 kr (must NOT be overwritten by bill named "Total" = 500!)
    const chartData = JSON.parse(screen.getByTestId('barchart-data').textContent || '[]');
    expect(chartData).toHaveLength(1);
    expect(chartData[0].Total).toBe(2100);
    expect(chartData[0].acc_acc_shared).toBe(2100);
    expect(screen.getAllByText(/2\s?100 kr/).length).toBeGreaterThanOrEqual(2);
    // No NaN% in rendered DOM for totalDebt = 0
    expect(container.innerHTML).not.toContain('NaN');
  });

  it('SE-032: New bill with startMonth does NOT trigger false anomaly from older household months', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_new', name: 'Ny prenumeration', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 100, warnIfZero: false, startMonth: '2026-04' }
      ],
      months: {
        '2026-01': { monthId: '2026-01', billAmounts: {}, handledPayments: { top_total_lock: true } },
        '2026-02': { monthId: '2026-02', billAmounts: {}, handledPayments: { top_total_lock: true } },
        '2026-03': { monthId: '2026-03', billAmounts: {}, handledPayments: { top_total_lock: true } },
        '2026-04': { monthId: '2026-04', billAmounts: { b_new: 500 }, handledPayments: {} }
      }
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    render(<MonthView currentMonth="2026-04" />);
    expect(screen.queryByText(/🚨/)).not.toBeInTheDocument();
  });

  it('Excel Sheet 1/2/3/4 edge cases: includes private-only months in Sheet 4, preserves exact öre in Sheet 2, excludes all-zero archived bills, and skips Sheet 4 when linked account is non-person', async () => {
    const state = createBaseFixture({
      accounts: [
        { id: 'acc_shared', name: 'Huskonto', type: 'shared', transferMethod: 'transfer' },
        { id: 'acc_a', name: 'A', type: 'person', transferMethod: 'swish' },
        { id: 'acc_b', name: 'B', type: 'person', transferMethod: 'swish' },
        { id: 'acc_c', name: 'C', type: 'person', transferMethod: 'swish' }
      ],
      householdProfiles: [
        { id: 'user_a', email: 'a@example.test', person_account_id: 'acc_a' },
        { id: 'user_bad', email: 'bad@example.test', person_account_id: 'acc_shared' }
      ],
      incomes: [
        { id: 'inc_a', userId: 'user_a', name: 'Lön A', amount: 20000, type: 'fixed', includeInProportionalSplit: true }
      ],
      bills: [
        { id: 'b_100', name: 'Kaffe', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 100, warnIfZero: false },
        { id: 'b_dead_arch', name: 'Död Arkiverad', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 400, warnIfZero: false, isArchived: true }
      ],
      months: {
        '2026-04': { monthId: '2026-04', billAmounts: { b_100: 100 }, handledPayments: { top_total_lock: true } }
      },
      privateBills: [
        { id: 'pb_live', name: 'Gym', userId: 'user_a', defaultAmount: 499, interval: 'all' },
        { id: 'pb_dead_arch', name: 'Död Privat', userId: 'user_a', defaultAmount: 199, interval: 'all', isArchived: true }
      ],
      privateMonths: {
        '2026-04': { monthId: '2026-04', billAmounts: { pb_live: 499 }, isLocked: true },
        '2026-05': { monthId: '2026-05', billAmounts: { pb_live: 499 }, isLocked: true }
      }
    });

    const wb = await loadExportedWorkbook(state, 'user_a');

    // Sheet 1 excludes dead all-zero archived bill
    const ws1 = wb.getWorksheet('Gemensamma Räkningar')!;
    const ws1Names: unknown[] = [];
    ws1.eachRow((r, idx) => { if (idx > 1) ws1Names.push(r.getCell(1).value); });
    expect(ws1Names).toContain('Kaffe');
    expect(ws1Names).not.toContain('Död Arkiverad');

    // Sheet 2 preserves exact öre so 33.33 + 33.33 + 33.34 === 100.00 (no Math.round loss!)
    const ws2 = wb.getWorksheet('Överföringar & Swish')!;
    const amounts2: number[] = [];
    ws2.eachRow((r, idx) => { if (idx > 1) amounts2.push(Number(r.getCell(4).value)); });
    expect(amounts2).toEqual([33.33, 33.33, 33.34]);
    expect(Math.round(amounts2.reduce((a, b) => a + b, 0) * 100)).toBe(10000);

    // Sheet 3 excludes dead all-zero archived private bill
    const ws3 = wb.getWorksheet('Mina Privata Räkningar')!;
    const ws3Names: unknown[] = [];
    ws3.eachRow((r, idx) => { if (idx > 1) ws3Names.push(r.getCell(1).value); });
    expect(ws3Names).toContain('Gym');
    expect(ws3Names).not.toContain('Död Privat');

    // Sheet 4 includes private-only month '2026-05' (not in state.months!)
    const ws4 = wb.getWorksheet('Min Lön & Kvar')!;
    const sheet4Months: Array<[unknown, unknown, unknown, unknown]> = [];
    ws4.eachRow((r, idx) => {
      if (idx > 1) sheet4Months.push([r.getCell(1).value, r.getCell(2).value, r.getCell(3).value, r.getCell(4).value]);
    });
    expect(sheet4Months.map(r => r[0])).toEqual(['2026-04', '2026-05']);
    // 2026-05: 20000 income, 33.33 shared (defaultAmount 100/3) + 499 private = 532.33 expense, 19467.67 leftover
    expect(sheet4Months[1]).toEqual(['2026-05', 20000, 532.33, 19467.67]);

    // Non-person linked account does NOT generate a fake all-zero Sheet 4
    const wbBad = await loadExportedWorkbook(state, 'user_bad');
    expect(wbBad.getWorksheet('Min Lön & Kvar')).toBeUndefined();
  });

  it('SE-026: MonthView and PrivateView clamp legacy unnormalized billAmortization (> amount or stale when amount=0)', () => {
    const state = createBaseFixture({
      bills: [
        { id: 'b_loan1', name: 'Lån Över', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 1000, warnIfZero: false, isLoan: true, totalDebt: 50000, fixedFee: 45 },
        { id: 'b_loan0', name: 'Lån Noll', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 0, warnIfZero: false, isLoan: true, totalDebt: 50000, fixedFee: 45 }
      ],
      months: {
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { b_loan1: 1000, b_loan0: 0 },
          billAmortization: { b_loan1: 1500, b_loan0: 500 },
          handledPayments: {}
        },
        '2026-03': {
          monthId: '2026-03',
          billAmounts: { b_loan1: 1000, b_loan0: 0 },
          billAmortization: { b_loan1: 1500, b_loan0: 500 },
          handledPayments: { top_total_lock: true }
        }
      },
      privateBills: [
        { id: 'pb_loan1', name: 'Privatlån Över', userId: 'user_anna', defaultAmount: 1000, interval: 'all', isLoan: true, totalDebt: 20000, fixedFee: 30 },
        { id: 'pb_loan0', name: 'Privatlån Noll', userId: 'user_anna', defaultAmount: 0, interval: 'all', isLoan: true, totalDebt: 20000, fixedFee: 30 }
      ],
      privateMonths: {
        '2026-04': {
          monthId: '2026-04',
          billAmounts: { pb_loan1: 1000, pb_loan0: 0 },
          billAmortization: { pb_loan1: 1500, pb_loan0: 500 },
          isLocked: false
        },
        '2026-03': {
          monthId: '2026-03',
          billAmounts: { pb_loan1: 1000, pb_loan0: 0 },
          billAmortization: { pb_loan1: 1500, pb_loan0: 500 },
          isLocked: true
        }
      }
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    // Unlocked MonthView inputs clamp 1500 -> 1000 and 500 (at amount=0) -> ''
    const mvOpen = render(<MonthView currentMonth="2026-04" />);
    const amortInputs = screen.getAllByTitle('Varav amortering') as HTMLInputElement[];
    expect(amortInputs.map(i => i.value)).toEqual(['', '1000']); // sorted by name: "Lån Noll", "Lån Över"
    mvOpen.unmount();

    // Locked MonthView display clamps 1500 -> "1000 kr" and 500 (at amount=0) -> "- kr"
    const mvLocked = render(<MonthView currentMonth="2026-03" />);
    expect(screen.getByText('1000 kr')).toBeInTheDocument();
    expect(screen.getByText('- kr')).toBeInTheDocument();
    expect(screen.queryByText('1500 kr')).not.toBeInTheDocument();
    expect(screen.queryByText('500 kr')).not.toBeInTheDocument();
    mvLocked.unmount();

    // Unlocked PrivateView inputs clamp 1500 -> 1000 and 500 (at amount=0) -> ''
    const pvOpen = render(<PrivateView currentMonth="2026-04" />);
    const pAmortInputs = screen.getAllByTitle('Varav amortering') as HTMLInputElement[];
    expect(pAmortInputs.map(i => i.value)).toEqual(['', '1000']); // "Privatlån Noll", "Privatlån Över"
    pvOpen.unmount();

    // Locked PrivateView display clamps 1500 -> "1000 kr" and 500 (at amount=0) -> "- kr"
    const pvLocked = render(<PrivateView currentMonth="2026-03" />);
    expect(screen.getByText('1000 kr')).toBeInTheDocument();
    expect(screen.getByText('- kr')).toBeInTheDocument();
    expect(screen.queryByText('1500 kr')).not.toBeInTheDocument();
    expect(screen.queryByText('500 kr')).not.toBeInTheDocument();
    pvLocked.unmount();
  });
});
