// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { useStore } from '../store';
import ManageBills from '../components/ManageBills';
import { normalizeAutoTransfer } from '../engine/rules';

vi.mock('../AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u1', email: 'owner@test.se' },
    role: 'owner',
    householdId: 'hh1',
    isAdmin: false,
    isChatAgent: false,
  }),
}));

const mockFrom = vi.fn();
vi.mock('../supabase', () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    channel: vi.fn(() => ({
      on: vi.fn().mockReturnThis(),
      subscribe: vi.fn(),
    })),
    removeChannel: vi.fn(),
  },
}));

describe('SE-111 Red-Before-Green: Live DB string "false" in bills.is_auto_transfer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('normalizeAutoTransfer handles non-strings, blank, false/none case-insensitively and trims valid values', () => {
    expect(normalizeAutoTransfer(undefined)).toBeUndefined();
    expect(normalizeAutoTransfer(null)).toBeUndefined();
    expect(normalizeAutoTransfer(false)).toBeUndefined();
    expect(normalizeAutoTransfer(123)).toBeUndefined();
    expect(normalizeAutoTransfer('')).toBeUndefined();
    expect(normalizeAutoTransfer('   ')).toBeUndefined();
    expect(normalizeAutoTransfer('false')).toBeUndefined();
    expect(normalizeAutoTransfer(' FALSE ')).toBeUndefined();
    expect(normalizeAutoTransfer('none')).toBeUndefined();
    expect(normalizeAutoTransfer(' NoNe ')).toBeUndefined();
    expect(normalizeAutoTransfer('all')).toBe('all');
    expect(normalizeAutoTransfer('true')).toBe('true');
    expect(normalizeAutoTransfer('  acc-uuid-123  ')).toBe('acc-uuid-123');
  });

  it('loadCloud normalizes is_auto_transfer="false" to undefined and ManageBills does not render false Auto-överföring badge', async () => {
    const BILL_ID = '11111111-1111-4111-8111-111111111111';
    const ACC_ID = '22222222-2222-4222-8222-222222222222';
    const PERSON_ID = '33333333-3333-4333-8333-333333333333';

    mockFrom.mockImplementation((table: string) => {
      const makeRes = (data: unknown) => Promise.resolve({ data, error: null });
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        gte: () => chain,
        lte: () => chain,
        order: () => chain,
        limit: () => chain,
        single: () => {
          if (table === 'households') return makeRes({ stripe_status: 'vip' });
          if (table === 'household_settings') return makeRes({ reminder_day: 25, enable_management_buttons: true, show_top_total: true });
          if (table === 'global_settings') return makeRes({ value: 'false' });
          return makeRes(null);
        },
        maybeSingle: () => {
          if (table === 'households') return makeRes({ stripe_status: 'vip' });
          if (table === 'household_settings') return makeRes({ reminder_day: 25, enable_management_buttons: true, show_top_total: true });
          if (table === 'global_settings') return makeRes({ value: 'false' });
          return makeRes(null);
        },
        then: (resolve: (v: unknown) => void) => {
          if (table === 'accounts') {
            return makeRes([
              { id: ACC_ID, name: 'Gemensamt', type: 'shared' },
              { id: PERSON_ID, name: 'Ägare', type: 'person' },
            ]).then(resolve);
          }
          if (table === 'bills') {
            return makeRes([
              {
                id: BILL_ID,
                name: 'Hyra utan autogiro',
                account_id: ACC_ID,
                split_type: 'equal',
                default_amount: 10000,
                interval: 'all',
                custom_months: [],
                warn_if_zero: false,
                is_loan: false,
                total_debt: null,
                fixed_fee: 0,
                is_archived: false,
                is_auto_transfer: 'false',
                start_month: null,
                end_month: null,
                custom_split: null,
              },
            ]).then(resolve);
          }
          return makeRes([]).then(resolve);
        },
      };
      return chain;
    });

    useStore.setState({ householdId: null, activeUserId: null, isDemoMode: false });
    useStore.getState().initCloud('hh1', 'u1');

    await vi.waitFor(() => {
      expect(useStore.getState().state.bills.find((b) => b.id === BILL_ID)).toBeDefined();
    });
    const loadedBill = useStore.getState().state.bills.find((b) => b.id === BILL_ID);
    expect(loadedBill?.isAutoTransfer).toBeUndefined();

    render(<ManageBills />);
    expect(screen.getByText(/Hyra utan autogiro/)).toBeInTheDocument();
    expect(screen.queryByText(/Auto-överföring/)).not.toBeInTheDocument();
  });

  it('SE-022 UI clarity: ManageBills explains that personal auto-transfer moves the ENTIRE bill amount from that person account', () => {
    useStore.setState({
      isDemoMode: true,
      householdId: 'hh1',
      activeUserId: 'u1',
      state: {
        accounts: [
          { id: 'acc_shared', name: 'Hus kontot', type: 'shared', transferMethod: 'transfer' },
          { id: 'acc_helena', name: 'Helenas konto', type: 'person', transferMethod: 'swish' },
          { id: 'acc_andreas', name: 'Andreas konto', type: 'person', transferMethod: 'swish' }
        ],
        bills: [],
        months: {},
        privateBills: [],
        privateMonths: {},
        incomes: [],
        householdProfiles: []
      }
    });

    render(<ManageBills />);
    const checkbox = screen.getByRole('checkbox', { name: /Dras via Autogiro/i });
    fireEvent.click(checkbox);

    const select = screen.getByDisplayValue(/Alla \(Pengarna dras direkt/i);
    fireEvent.change(select, { target: { value: 'acc_helena' } });

    expect(screen.getByText(/Hela beloppet förs över automatiskt från Helenas konto till det gemensamma kontot och räknas bort från personens manuella överföring/i)).toBeInTheDocument();
    expect(screen.queryByText(/slipper föra över sin andel manuellt/i)).not.toBeInTheDocument();
  });
});
