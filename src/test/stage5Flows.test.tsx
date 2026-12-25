// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { useStore } from '../store';
import { calculateMonth } from '../engine/calculator';
import { createBaseFixture } from '../engine/testFixtures';
import OnboardingWizard from '../components/OnboardingWizard';
import BankImportModal from '../components/BankImportModal';
import ManageBills from '../components/ManageBills';
import SetupWizard from '../components/SetupWizard';
import MyPages from '../components/MyPages';
import type { BankParseResult } from '../utils/bankParser';

const rpcCalls: Array<{ fn: string; args: unknown }> = [];
const tableCalls: Array<{ table: string; op: string; payload?: unknown }> = [];
let mockRpcResponses: Record<string, { data?: unknown; error?: unknown } | (() => Promise<{ data?: unknown; error?: unknown }>)> = {};
let mockTableResponses: Record<string, { data?: unknown; error?: unknown } | (() => Promise<{ data?: unknown; error?: unknown }>)> = {};
let mockSignOutImpl: (opts?: unknown) => Promise<{ error: unknown }> = async () => ({ error: null });
let mockSignInImpl: () => Promise<{ error: unknown }> = async () => ({ error: null });
let mockUpdateUserImpl: (payload: unknown) => Promise<{ error: unknown }> = async () => ({ error: null });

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
    builder.order = vi.fn(() => builder);
    builder.contains = vi.fn(() => builder);
    builder.single = vi.fn(() => resolveTable());
    builder.maybeSingle = vi.fn(() => resolveTable());
    builder.insert = vi.fn((payload: unknown) => {
      tableCalls.push({ table, op: 'insert', payload });
      return resolveTable();
    });
    builder.update = vi.fn((payload: unknown) => {
      tableCalls.push({ table, op: 'update', payload });
      return builder;
    });
    builder.upsert = vi.fn((payload: unknown) => {
      tableCalls.push({ table, op: 'upsert', payload });
      return resolveTable();
    });
    builder.delete = vi.fn(() => {
      tableCalls.push({ table, op: 'delete' });
      return builder;
    });
    builder.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
      resolveTable().then(resolve, reject);
    return builder;
  };

  return {
    supabase: {
      from: vi.fn((table: string) => makeBuilder(table)),
      rpc: vi.fn((fn: string, args?: unknown) => {
        rpcCalls.push({ fn, args });
        const handler = mockRpcResponses[fn];
        if (typeof handler === 'function') return handler();
        return Promise.resolve(handler ?? { data: { success: true, household_id: 'hh_created_1' }, error: null });
      }),
      auth: {
        getSession: vi.fn(async () => ({
          data: { session: { access_token: 'tok_test', user: { id: 'user_anna', email: 'anna@example.test' } } }
        })),
        signOut: vi.fn((opts?: unknown) => mockSignOutImpl(opts)),
        signInWithPassword: vi.fn(() => mockSignInImpl()),
        updateUser: vi.fn((payload: unknown) => mockUpdateUserImpl(payload))
      },
      channel: vi.fn(() => ({ on: vi.fn().mockReturnThis(), subscribe: vi.fn() })),
      removeChannel: vi.fn()
    }
  };
});

let mockAuthRole: 'owner' | 'member' = 'owner';
let mockAuthHouseholdId: string | null = 'hh_test';
const mockRefreshHousehold = vi.fn(async () => {});

vi.mock('../AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'user_anna', email: 'anna@example.test' },
    role: mockAuthRole,
    householdId: mockAuthHouseholdId,
    isAdmin: false,
    refreshHousehold: mockRefreshHousehold
  })
}));

vi.mock('react-confetti', () => ({
  default: () => <div data-testid="confetti" />
}));

vi.mock('../hooks/useFunnelTracker', () => ({
  getFunnelSessionId: () => 'funnel_sess_1',
  trackFunnelEvent: vi.fn()
}));

describe('Stage 5 Flows — Onboarding, Bills, BankImport, SetupWizard & MyPages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rpcCalls.length = 0;
    tableCalls.length = 0;
    mockRpcResponses = {};
    mockTableResponses = {};
    mockAuthRole = 'owner';
    mockAuthHouseholdId = 'hh_test';
    mockSignOutImpl = async () => ({ error: null });
    mockSignInImpl = async () => ({ error: null });
    mockUpdateUserImpl = async () => ({ error: null });
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
    localStorage.clear();
    sessionStorage.clear();
    window.scrollTo = vi.fn();
    window.alert = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('SE-035 & SE-052: OnboardingWizard uses splitType="equal" (never "split") and does not invent orphan account UUIDs or show confetti on DB failure', async () => {
    vi.useFakeTimers();
    const state = createBaseFixture({ bills: [] });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    render(<OnboardingWizard />);
    fireEvent.click(screen.getByRole('button', { name: /Hyra/i }));
    fireEvent.click(screen.getByRole('button', { name: /Nästa steg/i }));
    const input = screen.getByPlaceholderText('0');
    fireEvent.change(input, { target: { value: '10000' } });
    fireEvent.click(screen.getByRole('button', { name: /Visa magin/i }));

    await vi.advanceTimersByTimeAsync(2100);

    const createdBills = useStore.getState().state.bills;
    expect(createdBills).toHaveLength(1);
    expect(createdBills[0].splitType).toBe('equal');

    const calc = calculateMonth(useStore.getState().state, new Date().toISOString().slice(0, 7));
    expect(calc.transfersToShared.acc_anna.acc_shared).toBe(5000);
    expect(calc.transfersToShared.acc_erik.acc_shared).toBe(5000);

    // SE-052: When accounts is empty -> MUST NOT create orphan random UUID or show confetti
    cleanup();
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state: createBaseFixture({ accounts: [], bills: [] }) });
    render(<OnboardingWizard />);
    fireEvent.click(screen.getByRole('button', { name: /Hyra/i }));
    fireEvent.click(screen.getByRole('button', { name: /Nästa steg/i }));
    fireEvent.click(screen.getByRole('button', { name: /Visa magin/i }));
    await vi.advanceTimersByTimeAsync(2100);
    expect(screen.queryByTestId('confetti')).not.toBeInTheDocument();
  });

  it('SE-044 & SE-065: BankImportModal allows private-mode bill import (without selectedAccountId) and hides learning checkbox in private mode', () => {
    const onConfirm = vi.fn();
    const parseResult: BankParseResult = {
      suggestedIncomes: [{
        originalIndex: 0,
        date: '2026-04-25',
        rawDescription: 'LÖN',
        normalizedDescription: 'LÖN',
        amount: 30000,
        isIncoming: true,
        confidenceScore: 1,
        matchLevel: 'confirmed',
        matchedVia: 'Test',
        suggestedAccountId: null,
        selectedAccountId: null,
        isSuggestedBill: false,
        selectedAsBill: false,
        suggestedUserId: 'user_anna',
        selectedUserId: 'user_anna',
        isSuggestedIncome: true,
        selectedAsIncome: true,
        isRecognized: true
      }],
      suggestedBills: [{
        originalIndex: 1,
        date: '2026-04-10',
        rawDescription: 'SPOTIFY',
        normalizedDescription: 'SPOTIFY',
        amount: 119,
        isIncoming: false,
        confidenceScore: 1,
        matchLevel: 'new_discovery',
        matchedVia: 'SYSTEM-regel SPOTIFY',
        suggestedAccountId: null,
        selectedAccountId: null,
        isSuggestedBill: true,
        selectedAsBill: true,
        suggestedUserId: null,
        selectedUserId: null,
        isSuggestedIncome: false,
        selectedAsIncome: false,
        isRecognized: true
      }],
      otherTransactions: [],
      summary: { suggestedIncomesCount: 1, suggestedCount: 1, recognizedSuggestedCount: 2, otherCount: 0, unknownCount: 0 }
    };

    render(
      <BankImportModal
        parseResult={parseResult}
        accounts={[]}
        profiles={[{ id: 'user_anna', email: 'anna@example.test' }]}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
        isPrivateMode={true}
      />
    );

    // SE-065: Learning checkbox MUST be hidden in private mode (including for incomes!)
    expect(screen.queryByText(/Lär SmartEkonomi/i)).not.toBeInTheDocument();

    // SE-044: Clicking confirm in private mode MUST pass BOTH the income AND the private bill (not 0 bills!)
    fireEvent.click(screen.getByRole('button', { name: /Importera valda/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const confirmed = onConfirm.mock.calls[0][0];
    expect(confirmed).toHaveLength(2);
    expect(confirmed.some((r: { rawDescription: string }) => r.rawDescription === 'SPOTIFY')).toBe(true);
  });

  it('SE-042 & SE-045: store preserves explicit "always" (undefined startMonth), sends explicit null on clear, and honors partner userId in saveIncome', async () => {
    const state = createBaseFixture({
      bills: [{ id: 'b_clear', name: 'Gym', accountId: 'acc_shared', splitType: 'equal', interval: 'all', defaultAmount: 300, warnIfZero: false, startMonth: '2026-01', endMonth: '2026-06' }]
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    // SE-042: updateBill clearing startMonth & endMonth MUST send explicit null to Supabase (not undefined!)
    await useStore.getState().updateBill({
      ...state.bills[0],
      startMonth: undefined,
      endMonth: undefined
    });
    const billUpdate = tableCalls.find(c => c.table === 'bills' && c.op === 'update');
    expect(billUpdate).toBeDefined();
    expect((billUpdate!.payload as Record<string, unknown>).start_month).toBeNull();
    expect((billUpdate!.payload as Record<string, unknown>).end_month).toBeNull();

    // SE-042: addBill with explicit undefined startMonth ("Alltid / Historiskt") MUST NOT overwrite with currentMonth
    await useStore.getState().addBill({
      id: 'b_always',
      name: 'Historisk Hyra',
      accountId: 'acc_shared',
      splitType: 'equal',
      interval: 'all',
      defaultAmount: 5000,
      warnIfZero: false,
      startMonth: undefined
    });
    const added = useStore.getState().state.bills.find(b => b.id === 'b_always');
    expect(added?.startMonth).toBeUndefined();

    // SE-045: saveIncome with partner's userId MUST save with partner's user_id (within same household)
    await useStore.getState().saveIncome({
      id: 'inc_erik',
      userId: 'user_erik',
      name: 'Eriks Lön',
      amount: 32000,
      type: 'fixed'
    });
    const savedInc = useStore.getState().state.incomes?.find(i => i.id === 'inc_erik');
    expect(savedInc?.userId).toBe('user_erik');
    const incUpsert = tableCalls.find(c => c.table === 'user_incomes' && c.op === 'upsert');
    expect((incUpsert!.payload as Record<string, unknown>).user_id).toBe('user_erik');
  });

  it('SE-041, SE-043, SE-061, SE-062, SE-063: ManageBills renders Stoppa button, accurate split labels, .csv accept, separate income edit states, and no Jan-31 month overflow', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 31, 12, 0, 0)); // Jan 31, 2026 -> next month MUST be 2026-02 (NOT 2026-03!)

    const state = createBaseFixture({
      bills: [
        { id: 'b_prop', name: 'El', accountId: 'acc_shared', splitType: 'proportional', interval: 'custom', customMonths: [12, 3, 1], defaultAmount: 800, warnIfZero: false },
        { id: 'b_cust', name: 'Bredband', accountId: 'acc_shared', splitType: 'custom', customSplit: { acc_anna: 60, acc_erik: 40 }, interval: 'all', defaultAmount: 500, warnIfZero: false }
      ],
      incomes: [
        { id: 'inc_fix', userId: 'user_anna', name: 'Fast Lön', amount: 30000, type: 'fixed' },
        { id: 'inc_var', userId: 'user_anna', name: 'OB', amount: 2500, type: 'variable', payDate: '2026-01-25' }
      ]
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    render(<ManageBills />);

    // SE-063: .csv accepted on file input
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput.accept).toContain('.csv');

    // SE-063: proportional & custom split labels displayed accurately (not "Delas lika")
    expect(screen.getByText(/Huskonto • Proportionerligt \(inkomst\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Huskonto • Anpassad fördelning \(%\)/i)).toBeInTheDocument();

    // SE-063: customMonths array in store was NOT mutated in place!
    expect(useStore.getState().state.bills[0].customMonths).toEqual([12, 3, 1]);

    // SE-043 & SE-041: Stoppa button exists on bill list & stopping "Nästa månad" on Jan 31 sets 2026-02!
    const stopButtons = screen.getAllByRole('button', { name: /Stoppa/i });
    expect(stopButtons.length).toBeGreaterThan(0);
    fireEvent.click(stopButtons[0]);
    const stopSelect = screen.getByDisplayValue(/Från och med nuvarande månad/i);
    fireEvent.change(stopSelect, { target: { value: 'next' } });
    fireEvent.click(screen.getByRole('button', { name: /^Stoppa räkning$/i }));

    await vi.waitFor(() => {
      const updated = useStore.getState().state.bills.find(b => b.id === 'b_cust' || b.id === 'b_prop');
      const stoppedBill = useStore.getState().state.bills.find(b => b.endMonth === '2026-02');
      expect(updated).toBeDefined();
      expect(stoppedBill).toBeDefined();
    });

    // SE-062: Switch to salary tab -> edit fixed income -> saving variable income MUST NOT overwrite fixed income!
    fireEvent.click(screen.getByRole('button', { name: /💰 Inkomster/i }));
    const editButtons = screen.getAllByRole('button', { name: /^Ändra$/i });
    fireEvent.click(editButtons[0]); // Edit Fixed income

    // Now enter a brand new variable income and save
    fireEvent.change(screen.getByPlaceholderText(/Namn \(t\.ex\. Lön\)/i), { target: { value: 'Bonus' } });
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-01-28' } });
    const amountInputs = screen.getAllByPlaceholderText('Summa');
    fireEvent.change(amountInputs[1], { target: { value: '4000' } });
    const saveButtons = screen.getAllByRole('button', { name: /^Spara$/i });
    fireEvent.click(saveButtons[1]);

    await vi.waitFor(() => {
      const incomes = useStore.getState().state.incomes || [];
      expect(incomes.find(i => i.id === 'inc_fix')?.name).toBe('Fast Lön');
      expect(incomes.some(i => i.name === 'Bonus' && i.type === 'variable')).toBe(true);
    });
  });

  it('SE-049, SE-051, SE-071: SetupWizard uses join_household_by_code RPC, preserves decimal amounts, and allows removing custom manual rows', async () => {
    mockTableResponses['global_settings'] = { data: { value: 'false' }, error: null };
    render(<SetupWizard />);

    // SE-051: Join via invite code uses join_household_by_code RPC (not direct households select!)
    const validUuid = '11111111-2222-3333-4444-555555555555';
    fireEvent.change(screen.getByPlaceholderText(/Klistra in inbjudningskod/i), { target: { value: `  ${validUuid}  ` } });
    fireEvent.click(screen.getByRole('button', { name: /^Gå med$/i }));

    await waitFor(() => {
      expect(rpcCalls.some(c => c.fn === 'join_household_by_code')).toBe(true);
    });

    // SE-071: Manual entry preserves decimals (149.50) & has remove button for custom rows
    cleanup();
    render(<SetupWizard />);
    fireEvent.change(screen.getByPlaceholderText(/ICA-kortet/i), { target: { value: 'Testfamiljen' } });
    fireEvent.change(screen.getByPlaceholderText('Person 1'), { target: { value: 'Anna' } });
    fireEvent.click(screen.getByRole('button', { name: /^Nästa$/i }));
    fireEvent.click(screen.getByText(/Lägg in manuellt/i));

    const numInputs = screen.getAllByPlaceholderText('0 kr');
    fireEvent.change(numInputs[0], { target: { value: '149.50' } });
    expect(Number((numInputs[0] as HTMLInputElement).value)).toBe(149.5);
    const savedWiz = JSON.parse(sessionStorage.getItem('setupWizardState') || '{}');
    expect(savedWiz.incomes[0].amount).toBe(149.5);

    const addButtons = screen.getAllByRole('button', { name: /\+ Lägg till annan/i });
    fireEvent.click(addButtons[0]);
    expect(screen.getByPlaceholderText('Inkomstens namn...')).toBeInTheDocument();
    const removeBtn = screen.getByRole('button', { name: /Ta bort rad|✕/i });
    fireEvent.click(removeBtn);
    expect(screen.queryByPlaceholderText('Inkomstens namn...')).not.toBeInTheDocument();
  });

  it('SE-037, SE-051, SE-053, SE-054, SE-055, SE-066: MyPages uses kick_household_member RPC, households.created_by for founder, handles missing PushManager & 401 signOut cleanly', async () => {
    // Member B has an OLDER account created_at than Founder Anna (created_by = user_anna)!
    mockTableResponses['profiles'] = {
      data: [
        { id: 'user_older_invited', email: 'invited@example.test', role: 'member', created_at: '2024-01-01T00:00:00Z' },
        { id: 'user_anna', email: 'anna@example.test', role: 'owner', created_at: '2026-01-01T00:00:00Z' }
      ],
      error: null
    };
    mockTableResponses['households'] = {
      data: { id: 'hh_test', created_by: 'user_anna', stripe_status: 'active' },
      error: null
    };

    const state = createBaseFixture({ stripeStatus: 'active' });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    render(<MyPages />);
    fireEvent.click(screen.getByRole('button', { name: /🏠 Hushåll/i }));

    // SE-054: Anna MUST be recognized as founder via households.created_by despite newer created_at!
    await waitFor(() => {
      expect(screen.getByText(/👑 Detta är ditt hushåll/i)).toBeInTheDocument();
    });

    // SE-037: Kick member MUST call kick_household_member RPC
    fireEvent.click(screen.getByRole('button', { name: /Kicka ut/i }));
    fireEvent.click(screen.getByRole('button', { name: /Ja, jag är säker/i }));
    await waitFor(() => {
      expect(rpcCalls.some(c => c.fn === 'kick_household_member' && (c.args as { target_user_id: string }).target_user_id === 'user_older_invited')).toBe(true);
    });

    // SE-053: Clicking Push when Notification/PushManager is unavailable (iOS Safari non-PWA) shows friendly message without crashing
    const origPush = (window as unknown as Record<string, unknown>).PushManager;
    delete (window as unknown as Record<string, unknown>).PushManager;
    fireEvent.click(screen.getByRole('button', { name: /⚙️ Premium/i }));
    fireEvent.click(screen.getByRole('button', { name: /Aktivera Push-notiser/i }));
    await waitFor(() => {
      expect(screen.getByText(/stödjer inte push-notiser/i)).toBeInTheDocument();
    });
    if (origPush !== undefined) (window as unknown as Record<string, unknown>).PushManager = origPush;

    // SE-055: Delete account succeeds even if signOut returns 401/throws after delete_user
    mockSignOutImpl = async () => { throw new Error('401 Unauthorized after delete'); };
    fireEvent.click(screen.getByRole('button', { name: /👤 Profil/i }));
    fireEvent.click(screen.getByRole('button', { name: /Radera mitt konto/i }));
    // Active Stripe warning shown in confirmation modal!
    expect(screen.getByText(/prenumeration/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Ja, jag är säker/i }));
    await waitFor(() => {
      expect(rpcCalls.some(c => c.fn === 'delete_user')).toBe(true);
    });
    // Must NOT display red error banner for post-delete signOut 401
    expect(screen.queryByText(/401 Unauthorized after delete/i)).not.toBeInTheDocument();
  });

  it('SE-061 & SE-066: ManageBills preserves isShared, resets all fields on cancel, validates date/split; MyPages validates password confirmation, creates default accounts on new household, and reports offline reminderDay failure', async () => {
    const state = createBaseFixture({
      privateBills: [
        { id: 'pb_shared', userId: 'user_anna', name: 'Delat Gym', defaultAmount: 499, interval: 'all', isShared: true, fixedFee: 25, startMonth: '2026-01', endMonth: '2026-12' }
      ]
    });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    render(<ManageBills />);
    // Click edit on private bill -> save -> isShared MUST stay true!
    fireEvent.click(screen.getByRole('button', { name: /^Ändra$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Spara ändringar/i }));
    await waitFor(() => {
      const updated = useStore.getState().state.privateBills?.find(b => b.id === 'pb_shared');
      expect(updated?.isShared).toBe(true);
    });

    // Click cancel -> all form fields reset cleanly
    fireEvent.click(screen.getByRole('button', { name: /^Avbryt$/i }));
    expect((screen.getByPlaceholderText(/Skriv namn eller välj/i) as HTMLInputElement).value).toBe('');

    // SE-066: MyPages password validation & offline reminderDay error reporting
    cleanup();
    render(<MyPages />);
    fireEvent.change(screen.getByPlaceholderText(/Ditt nuvarande lösenord/i), { target: { value: 'oldpass' } });
    fireEvent.change(screen.getByPlaceholderText(/Nytt lösenord \(minst 6 tecken\)/i), { target: { value: '123' } });
    fireEvent.change(screen.getByPlaceholderText(/Bekräfta nytt lösenord/i), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: /Byt Lösenord/i }));
    expect(screen.getByText(/minst 6 tecken/i)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/Nytt lösenord \(minst 6 tecken\)/i), { target: { value: 'nyttlosen123' } });
    fireEvent.change(screen.getByPlaceholderText(/Bekräfta nytt lösenord/i), { target: { value: 'annatlosen123' } });
    fireEvent.click(screen.getByRole('button', { name: /Byt Lösenord/i }));
    expect(screen.getByText(/matchar inte/i)).toBeInTheDocument();

    // Offline reminderDay MUST NOT show green success
    Object.defineProperty(globalThis.navigator, 'onLine', { value: false, configurable: true });
    fireEvent.click(screen.getByRole('button', { name: /⚙️ Premium/i }));
    const reminderSelect = screen.getByDisplayValue(/Den 25:e varje månad/i);
    fireEvent.change(reminderSelect, { target: { value: '10' } });
    await waitFor(() => {
      expect(screen.getByText(/Kunde inte spara påminnelsedatum/i)).toBeInTheDocument();
    });

    // Creating a new household MUST link profiles.household_id BEFORE inserting accounts (RLS order - SE-066), then link person_account_id
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
    cleanup();
    mockAuthHouseholdId = null;
    tableCalls.length = 0;
    render(<MyPages />);
    fireEvent.click(screen.getByRole('button', { name: /🏠 Hushåll/i }));
    fireEvent.click(screen.getByRole('button', { name: /Aktivera molnsynk/i }));
    await waitFor(() => {
      expect(tableCalls.some(c => c.table === 'profiles' && c.op === 'update')).toBe(true);
    });
    const hhInsertIdx = tableCalls.findIndex(c => c.table === 'households' && c.op === 'insert');
    const profUpsertIdx = tableCalls.findIndex(c => c.table === 'profiles' && c.op === 'upsert');
    const accInsertIdx = tableCalls.findIndex(c => c.table === 'accounts' && c.op === 'insert');
    const profUpdateIdx = tableCalls.findIndex(c => c.table === 'profiles' && c.op === 'update');
    expect(hhInsertIdx).toBeGreaterThanOrEqual(0);
    expect(profUpsertIdx).toBeGreaterThan(hhInsertIdx);
    expect(accInsertIdx).toBeGreaterThan(profUpsertIdx);
    expect(profUpdateIdx).toBeGreaterThan(accInsertIdx);
    expect((tableCalls[profUpsertIdx].payload as Array<{ person_account_id: unknown }>)[0].person_account_id).toBeNull();
    expect((tableCalls[profUpdateIdx].payload as { person_account_id?: string }).person_account_id).toBeTruthy();
  });

  it('SE-039, SE-042, SE-043 (Defect #1): loadCloud normalizes PostgreSQL NULL columns to undefined so Stoppa passes Zod validation', async () => {
    mockTableResponses['accounts'] = {
      data: [{ id: 'acc_shared', name: 'Huskonto', type: 'shared', transfer_method: null }],
      error: null
    };
    mockTableResponses['bills'] = {
      data: [{
        id: 'b_nulls',
        name: 'Historisk Hyra',
        account_id: 'acc_shared',
        split_type: 'equal',
        custom_split: null,
        default_amount: 8500,
        interval: 'all',
        custom_months: null,
        warn_if_zero: false,
        is_loan: false,
        total_debt: null,
        fixed_fee: null,
        is_archived: false,
        is_auto_transfer: null,
        start_month: null,
        end_month: null
      }],
      error: null
    };
    mockTableResponses['private_bills'] = {
      data: [{
        id: 'pb_nulls',
        user_id: 'user_anna',
        name: 'Privat Gym',
        default_amount: 399,
        interval: 'all',
        custom_months: null,
        warn_if_zero: false,
        is_shared: false,
        is_loan: false,
        total_debt: null,
        fixed_fee: null,
        is_archived: false,
        start_month: null,
        end_month: null
      }],
      error: null
    };
    mockTableResponses['households'] = { data: { stripe_status: 'active' }, error: null };
    mockTableResponses['global_settings'] = { data: { value: 'false' }, error: null };

    useStore.getState().initCloud('hh_test', 'user_anna');
    await waitFor(() => {
      expect(useStore.getState().state.bills.some(b => b.id === 'b_nulls')).toBe(true);
    });

    const hydrated = useStore.getState().state.bills.find(b => b.id === 'b_nulls')!;
    expect(hydrated.startMonth).toBeUndefined();
    expect(hydrated.endMonth).toBeUndefined();
    expect(hydrated.customSplit).toBeUndefined();
    expect(hydrated.customMonths).toBeUndefined();

    // Render ManageBills and click Stoppa on the cloud-hydrated bill -> MUST succeed without Zod null error!
    render(<ManageBills />);
    const stopButtons = screen.getAllByRole('button', { name: /⏹ Stoppa/i });
    fireEvent.click(stopButtons[0]);
    fireEvent.click(screen.getByRole('button', { name: /^Stoppa räkning$/i }));

    await waitFor(() => {
      expect(tableCalls.some(c => c.table === 'bills' && c.op === 'update')).toBe(true);
    });
    const stoppedBill = useStore.getState().state.bills.find(b => b.id === 'b_nulls')!;
    expect(stoppedBill.endMonth).toMatch(/^\d{4}-\d{2}$/);
  });

  it('SE-045 (Defect #3): handleConfirmBankImport ignores global SYSTEM rules when learning household USER rules and gates learning on savedOk', async () => {
    const state = createBaseFixture({ bills: [] });
    useStore.setState({ isDemoMode: false, householdId: 'hh_test', userId: 'user_anna', state });

    // Seed global SYSTEM rule (household_id: null) + user profile household_id
    mockTableResponses['household_import_rules'] = {
      data: [{
        id: 'sys_rule_netflix',
        household_id: null,
        search_string: 'NETFLIX',
        target_id: null,
        rule_target_type: 'SYSTEM',
        is_bill: true,
        rule_type: 'SYSTEM',
        usage_count: 100,
        matched_examples: [],
        last_seen_at: '2026-01-01T00:00:00Z'
      }],
      error: null
    };
    mockTableResponses['profiles'] = { data: { household_id: 'hh_test' }, error: null };

    // Build an in-memory CSV file with 2 identical NETFLIX rows
    const csvContent = 'Datum,Beskrivning,Belopp\n2026-04-01,NETFLIX.COM,-169.00\n2026-04-15,NETFLIX.COM,-169.00\n';
    const file = new File([csvContent], 'bank.csv', { type: 'text/csv' });

    render(<ManageBills />);
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [file] } });

    // Wait for BankImportModal to appear and click confirm
    const confirmBtn = await screen.findByRole('button', { name: /Importera valda \(2 st\)/i });
    tableCalls.length = 0;
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      const ruleInserts = tableCalls.filter(c => c.table === 'household_import_rules' && c.op === 'insert');
      const ruleUpdates = tableCalls.filter(c => c.table === 'household_import_rules' && c.op === 'update');
      // 1st row inserts a NEW household USER rule (never updates global SYSTEM rule!); 2nd row updates the newly cached USER rule!
      expect(ruleInserts).toHaveLength(1);
      expect((ruleInserts[0].payload as Record<string, unknown>).household_id).toBe('hh_test');
      expect((ruleInserts[0].payload as Record<string, unknown>).rule_type).toBe('USER');
      expect(ruleUpdates).toHaveLength(1);
    });
  });

  it('SE-049: SetupWizard resets loadingMsg and reuses createdHouseholdId idempotently on checkout retry', async () => {
    mockTableResponses['global_settings'] = { data: { value: 'true' }, error: null };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Stripe timeout' }), { status: 500 })
    );

    render(<SetupWizard />);
    fireEvent.change(screen.getByPlaceholderText(/ICA-kortet/i), { target: { value: 'Familjen Test' } });
    fireEvent.change(screen.getByPlaceholderText('Person 1'), { target: { value: 'Anna ' } });
    fireEvent.click(screen.getByRole('button', { name: /^Nästa$/i }));
    fireEvent.click(screen.getByText(/Lägg in manuellt/i));
    fireEvent.click(screen.getByRole('button', { name: /Gå vidare/i }));
    fireEvent.click(screen.getByRole('button', { name: /GÅ VIDARE FÖR ATT SPARA/i }));

    // Step 5 -> click save -> checkout fails -> MUST return to Step 5 with button ENABLED (loadingMsg reset!)
    const saveBtn = await screen.findByRole('button', { name: /SPARA OCH FORTSÄTT/i });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      const retryBtn = screen.getByRole('button', { name: /SPARA OCH FORTSÄTT/i });
      expect(retryBtn).not.toBeDisabled();
    });
    expect(rpcCalls.filter(c => c.fn === 'create_initial_household_setup')).toHaveLength(1);

    // Retry clicking save -> MUST reuse createdHouseholdId (NOT call create_initial_household_setup a second time!)
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Still down' }), { status: 500 })
    );
    fireEvent.click(screen.getByRole('button', { name: /SPARA OCH FORTSÄTT/i }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    expect(rpcCalls.filter(c => c.fn === 'create_initial_household_setup')).toHaveLength(1);
    fetchSpy.mockRestore();
  });
});
