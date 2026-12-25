import { create } from 'zustand';
import { supabase } from './supabase';
import type { RealtimeChannel } from '@supabase/supabase-js';
import type { AppState, BillDefinition, Account, PrivateBill, Income } from './types';
import toast from 'react-hot-toast';
import * as Sentry from '@sentry/react';
import { runRelationalMigration } from './migrateToRelational';
import { safeParseAmount, safeParseBill, safeParseAccount, safeParsePrivateBill } from './validators';
import { normalizeLoanBreakdown } from './engine/rules';

const DEFAULT_ACCOUNTS: Account[] = [
  { id: 'shared_1', name: 'Gemensamt konto', type: 'shared', transferMethod: 'transfer' },
  { id: 'person_1', name: 'Person 1', type: 'person', transferMethod: 'swish' },
  { id: 'person_2', name: 'Person 2', type: 'person', transferMethod: 'swish' }
];

const DEFAULT_STATE: AppState = {
  accounts: DEFAULT_ACCOUNTS,
  bills: [],
  months: {},
  privateBills: [],
  privateMonths: {},
  settings: { showSummary: true }
};

// Hjälpfunktion som kategoriserar nätverksfel och ger användarvänliga meddelanden
const getNetworkErrorMessage = (err: unknown): string => {
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  if (msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('network request failed')) {
    return 'Ingen internetuppkoppling. Kontrollera din anslutning och försök igen.';
  }
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return 'Servern svarar inte just nu. Försök igen om en stund.';
  }
  return 'Något gick fel. Försök igen.';
};

export const safeDb = async (promise: PromiseLike<{ error: { message?: string, details?: string } | null }>, rollbackFn?: () => void) => {
  try {
    const { error } = await promise;
    if (error) {
      console.error('Supabase error:', error);
      Sentry.captureException(new Error(error.message || error.details || 'Supabase DB error'));
      toast.error(`Databasfel: ${error.message || error.details || 'Okänt fel'}`);
      if (rollbackFn) rollbackFn();
      return { error };
    }
    return { error: null };
  } catch (err) {
    console.error('Unexpected error:', err);
    const userMessage = getNetworkErrorMessage(err);
    Sentry.captureException(err);
    toast.error(userMessage);
    if (rollbackFn) rollbackFn();
    return { error: err };
  }
};

export type PresenceEntry = {
  session_id: string;
  user_id: string;
  role: string;
  page: string;
  page_label: string;
  page_entered_at: string;
};

interface StoreState {
  state: AppState;
  isCloudLoaded: boolean;
  householdId: string | null;
  userId: string | null;
  channel: RealtimeChannel | null;
  isDemoMode: boolean;
  hasLoggedDemoVisit: boolean;
  realState: AppState | null;
  presenceSessions: PresenceEntry[];

  startDemo: () => void;
  stopDemo: () => void;
  logDemoVisit: (view: string) => void;

  saveIncome: (income: Omit<Income, 'id' | 'userId'> & { id?: string }) => Promise<void>;
  removeIncome: (id: string) => Promise<void>;

  initCloud: (householdId: string | null, userId: string | null) => void;
  loadYear: (year: string) => Promise<void>;
  cleanup: () => void;
  
  updateBillAmount: (monthId: string, billId: string, amount: number, amortization?: number) => Promise<void>;
  addBill: (bill: BillDefinition) => Promise<void>;
  createOnboardingPayments: (payments: Omit<BillDefinition, 'id' | 'startMonth'>[]) => Promise<void>;
  removeBill: (billId: string) => Promise<void>;
  updateBill: (bill: BillDefinition) => Promise<void>;
  addAccount: (account: Account) => Promise<void>;
  removeAccount: (accountId: string) => Promise<void>;
  updateAccount: (account: Account) => Promise<void>;
  updateProfileAccount: (userId: string, accountId: string | null) => Promise<void>;
  copyFromPreviousMonth: (monthId: string) => Promise<void>;
  togglePaymentStatus: (monthId: string, paymentId: string) => Promise<void>;
  confirmAnomaly: (monthId: string, billId: string) => Promise<void>;
  unlockAccount: (monthId: string, accountId: string) => Promise<void>;
  updateSettings: (settingsUpdates: Partial<AppState['settings']> | undefined) => Promise<void>;
  toggleSharePrivateEconomy: (share: boolean) => Promise<void>;
  
  updatePrivateBillAmount: (monthId: string, billId: string, amount: number, amortization?: number) => Promise<void>;
  addPrivateBill: (bill: PrivateBill) => Promise<void>;
  removePrivateBill: (billId: string) => Promise<void>;
  updatePrivateBill: (bill: PrivateBill) => Promise<void>;
  copyPrivateFromPreviousMonth: (monthId: string) => Promise<void>;
  confirmPrivateAnomaly: (monthId: string, billId: string) => Promise<void>;
  togglePrivateLock: (monthId: string) => Promise<void>;
  isAuthModalOpen: boolean;
  openAuthModal: () => void;
  closeAuthModal: () => void;
}

// Generations- och timervakt så att pågående initCloud/loadYear/realtime-anrop för en
// tidigare användare aldrig kan skriva över lokal data efter utloggning eller användarbyte.
let cloudSessionGeneration = 0;
let cloudRealtimeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

export const useStore = create<StoreState>((set, get) => ({
  state: DEFAULT_STATE,
  isCloudLoaded: false,
  householdId: null,
  userId: null,
  channel: null,
  isDemoMode: false,
  hasLoggedDemoVisit: false,
  realState: null,
  presenceSessions: [],
  isAuthModalOpen: false,

  openAuthModal: () => set({ isAuthModalOpen: true }),
  closeAuthModal: () => set({ isAuthModalOpen: false }),

  cleanup: () => {
    cloudSessionGeneration += 1;
    if (cloudRealtimeDebounceTimer !== null) {
      clearTimeout(cloudRealtimeDebounceTimer);
      cloudRealtimeDebounceTimer = null;
    }
    const { channel } = get();
    if (channel) {
      supabase.removeChannel(channel);
    }
    set({ state: DEFAULT_STATE, channel: null, isCloudLoaded: false, householdId: null, userId: null, isDemoMode: false, hasLoggedDemoVisit: false, realState: null });
  },

  initCloud: async (householdId, userId) => {
    if (get().isDemoMode && (householdId && userId)) {
      // If we were in demo mode and now got credentials, we should clear it
      get().stopDemo();
    }

    if (!householdId || !userId) {
      get().cleanup();
      return;
    }

    cloudSessionGeneration += 1;
    const myGeneration = cloudSessionGeneration;
    if (cloudRealtimeDebounceTimer !== null) {
      clearTimeout(cloudRealtimeDebounceTimer);
      cloudRealtimeDebounceTimer = null;
    }

    const isCurrentCloudSession = () =>
      cloudSessionGeneration === myGeneration &&
      get().householdId === householdId &&
      get().userId === userId &&
      !get().isDemoMode;

    set({ householdId, userId });

    const loadCloud = async () => {
      if (!isCurrentCloudSession()) return;

      const { data: accCheck } = await supabase.from('accounts').select('id').eq('household_id', householdId).limit(1);
      if (!isCurrentCloudSession()) return;

      if (!accCheck || accCheck.length === 0) {
        const { data: hh } = await supabase.from('households').select('state_json').eq('id', householdId).single();
        if (!isCurrentCloudSession()) return;
        if (hh && hh.state_json && Object.keys(hh.state_json).length > 0) {
          await runRelationalMigration(householdId, userId);
          if (!isCurrentCloudSession()) return;
        }
      }

      // 2. Fetch all relational data
      const currentYear = new Date().getFullYear();
      const lastYearDec = `${currentYear - 1}-12`;

      const [
        { data: accounts },
        { data: bills },
        { data: monthBillAmounts },
        { data: monthHandledPayments },
        { data: monthConfirmedAnomalies },
        { data: privateBills },
        { data: privateMonthAmounts },
        { data: privateMonthLocks },
        { data: privateMonthAnomalies },
        { data: settings },
        { data: profiles },
        { data: householdData, error: householdError },
        { data: globalSettings, error: globalSettingsError },
        { data: incomesData }
      ] = await Promise.all([
        supabase.from('accounts').select('*').eq('household_id', householdId),
        supabase.from('bills').select('*').eq('household_id', householdId),
        supabase.from('month_bill_amounts').select('*').eq('household_id', householdId).gte('month_id', lastYearDec),
        supabase.from('month_handled_payments').select('*').eq('household_id', householdId).gte('month_id', lastYearDec),
        supabase.from('month_confirmed_anomalies').select('*').eq('household_id', householdId).gte('month_id', lastYearDec),
        supabase.from('private_bills').select('*').eq('household_id', householdId),
        supabase.from('private_month_amounts').select('*').eq('household_id', householdId).gte('month_id', lastYearDec),
        supabase.from('private_month_locks').select('*').eq('household_id', householdId).gte('month_id', lastYearDec),
        supabase.from('private_month_anomalies').select('*').eq('household_id', householdId).gte('month_id', lastYearDec),
        supabase.from('household_settings').select('*').eq('household_id', householdId).maybeSingle(),
        supabase.from('profiles').select('id, email, role, share_private_economy, household_id, person_account_id').eq('household_id', householdId),
        supabase.from('households').select('stripe_status').eq('id', householdId).maybeSingle(),
        supabase.from('global_settings').select('value').eq('key', 'paywall_active').maybeSingle(),
        supabase.from('user_incomes').select('*').eq('household_id', householdId)
      ]);

      // 3. Reconstruct AppState
      // SE-086: Skriv aldrig över stripeStatus till 'free' om households-frågan misslyckas (skyddar VIP/betalande)
      const prevState = get().state;
      const resolvedStripeStatus = householdError
        ? prevState.stripeStatus
        : (householdData?.stripe_status || 'free');
      const resolvedPaywallActive = globalSettingsError
        ? prevState.paywallActive
        : (globalSettings?.value === 'true');

      const newState: AppState = {
        stripeStatus: resolvedStripeStatus,
        paywallActive: resolvedPaywallActive,
        accounts: accounts ? accounts.map(a => ({ id: a.id, name: a.name, type: a.type, transferMethod: a.transfer_method })) : DEFAULT_ACCOUNTS,
        bills: bills ? bills.map(b => ({
          id: b.id, name: b.name, accountId: b.account_id, splitType: b.split_type, customSplit: b.custom_split,
          defaultAmount: Number(b.default_amount), interval: b.interval, customMonths: b.custom_months,
          warnIfZero: b.warn_if_zero, isLoan: b.is_loan, totalDebt: b.total_debt ? Number(b.total_debt) : undefined,
          fixedFee: b.fixed_fee ? Number(b.fixed_fee) : 0,
          isArchived: b.is_archived, isAutoTransfer: b.is_auto_transfer || undefined, startMonth: b.start_month, endMonth: b.end_month
        })) : [],
        months: {},
        privateBills: privateBills ? privateBills.map(b => ({
          id: b.id, userId: b.user_id, name: b.name, defaultAmount: Number(b.default_amount),
          interval: b.interval, customMonths: b.custom_months, warnIfZero: b.warn_if_zero,
          isShared: b.is_shared, isLoan: b.is_loan, totalDebt: b.total_debt ? Number(b.total_debt) : undefined,
          fixedFee: b.fixed_fee ? Number(b.fixed_fee) : 0,
          isArchived: b.is_archived, startMonth: b.start_month, endMonth: b.end_month
        })) : [],
        privateMonths: {},
        householdProfiles: profiles ? profiles.map(p => ({
          id: p.id, email: p.email, role: p.role, share_private_economy: p.share_private_economy, person_account_id: p.person_account_id
        })) : [],
        settings: settings ? { 
          showSummary: settings.show_summary, 
          showSwishSummary: settings.show_swish_summary,
          showTransferSummary: settings.show_transfer_summary,
          enableManagementButtons: settings.enable_management_buttons,
          reminderDay: settings.reminder_day, 
          showTopTotal: settings.show_top_total,
          showPrivateTopTotal: settings.show_private_top_total
        } : { showSummary: true },
        incomes: incomesData ? incomesData.map((i: { id: string, user_id: string, name: string, amount: string | number, type: 'fixed' | 'variable', pay_date?: string, include_in_proportional_split?: boolean }) => ({ id: i.id, userId: i.user_id, name: i.name, amount: Number(i.amount), type: i.type, payDate: i.pay_date, includeInProportionalSplit: i.include_in_proportional_split !== false })) : []
      };

      if (monthBillAmounts) {
        monthBillAmounts.forEach(mba => {
          if (!newState.months[mba.month_id]) newState.months[mba.month_id] = { monthId: mba.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
          newState.months[mba.month_id].billAmounts[mba.bill_id] = Number(mba.amount);
          
          if (mba.amortization !== undefined && mba.amortization !== null) {
            if (!newState.months[mba.month_id].billAmortization) newState.months[mba.month_id].billAmortization = {};
            newState.months[mba.month_id].billAmortization![mba.bill_id] = Number(mba.amortization);
          }
          if (mba.interest !== undefined && mba.interest !== null) {
            if (!newState.months[mba.month_id].billInterest) newState.months[mba.month_id].billInterest = {};
            newState.months[mba.month_id].billInterest![mba.bill_id] = Number(mba.interest);
          }
          if (mba.fee !== undefined && mba.fee !== null) {
            if (!newState.months[mba.month_id].billFee) newState.months[mba.month_id].billFee = {};
            newState.months[mba.month_id].billFee![mba.bill_id] = Number(mba.fee);
          }
        });
      }
      if (monthHandledPayments) {
        monthHandledPayments.forEach(mhp => {
          if (!newState.months[mhp.month_id]) newState.months[mhp.month_id] = { monthId: mhp.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
          newState.months[mhp.month_id].handledPayments![mhp.payment_id] = mhp.is_handled;
        });
      }
      if (monthConfirmedAnomalies) {
        monthConfirmedAnomalies.forEach(mca => {
          if (!newState.months[mca.month_id]) newState.months[mca.month_id] = { monthId: mca.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
          newState.months[mca.month_id].confirmedAnomalies![mca.bill_id] = mca.is_confirmed;
        });
      }

      if (privateMonthAmounts) {
        privateMonthAmounts.forEach(pma => {
          if (!newState.privateMonths![pma.month_id]) newState.privateMonths![pma.month_id] = { monthId: pma.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
          newState.privateMonths![pma.month_id].billAmounts[pma.bill_id] = Number(pma.amount);
          
          if (pma.amortization !== undefined && pma.amortization !== null) {
            if (!newState.privateMonths![pma.month_id].billAmortization) newState.privateMonths![pma.month_id].billAmortization = {};
            newState.privateMonths![pma.month_id].billAmortization![pma.bill_id] = Number(pma.amortization);
          }
          if (pma.interest !== undefined && pma.interest !== null) {
            if (!newState.privateMonths![pma.month_id].billInterest) newState.privateMonths![pma.month_id].billInterest = {};
            newState.privateMonths![pma.month_id].billInterest![pma.bill_id] = Number(pma.interest);
          }
          if (pma.fee !== undefined && pma.fee !== null) {
            if (!newState.privateMonths![pma.month_id].billFee) newState.privateMonths![pma.month_id].billFee = {};
            newState.privateMonths![pma.month_id].billFee![pma.bill_id] = Number(pma.fee);
          }
        });
      }
      if (privateMonthLocks) {
        privateMonthLocks.forEach(pml => {
          if (!newState.privateMonths![pml.month_id]) newState.privateMonths![pml.month_id] = { monthId: pml.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
          newState.privateMonths![pml.month_id].isLocked = pml.is_locked;
        });
      }
      if (privateMonthAnomalies) {
        privateMonthAnomalies.forEach(pma => {
          if (!newState.privateMonths![pma.month_id]) newState.privateMonths![pma.month_id] = { monthId: pma.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
          newState.privateMonths![pma.month_id].confirmedAnomalies![pma.bill_id] = pma.is_confirmed;
        });
      }

      if (!isCurrentCloudSession()) return;
      set({ state: newState, isCloudLoaded: true });
    };

    loadCloud();

    const handleRealtimeUpdate = () => {
      if (!isCurrentCloudSession()) return;
      if (cloudRealtimeDebounceTimer !== null) {
        clearTimeout(cloudRealtimeDebounceTimer);
      }
      cloudRealtimeDebounceTimer = setTimeout(() => {
        cloudRealtimeDebounceTimer = null;
        if (!isCurrentCloudSession()) return;
        loadCloud();
      }, 500);
    };

    const oldChannel = get().channel;
    if (oldChannel) supabase.removeChannel(oldChannel);

    const channel = supabase.channel(`household_${householdId}_${myGeneration}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'accounts', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'bills', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'month_bill_amounts', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'month_handled_payments', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'month_confirmed_anomalies', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_bills', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_month_amounts', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_month_locks', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_month_anomalies', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'household_settings', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'user_incomes', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .subscribe();

    set({ channel });
  },

  loadYear: async (year: string) => {
    if (get().isDemoMode) return;
    const { householdId, userId } = get();
    if (!householdId || !userId) return;
    const myGeneration = cloudSessionGeneration;

    const start = `${year}-01`;
    const end = `${year}-12`;

    const [
      { data: monthBillAmounts },
      { data: monthHandledPayments },
      { data: monthConfirmedAnomalies },
      { data: privateMonthAmounts },
      { data: privateMonthLocks },
      { data: privateMonthAnomalies }
    ] = await Promise.all([
      supabase.from('month_bill_amounts').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('month_handled_payments').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('month_confirmed_anomalies').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('private_month_amounts').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('private_month_locks').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('private_month_anomalies').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end)
    ]);

    if (
      cloudSessionGeneration !== myGeneration ||
      get().householdId !== householdId ||
      get().userId !== userId ||
      get().isDemoMode
    ) {
      return;
    }

    const latestState = get().state;
    const newState = { ...latestState, months: { ...latestState.months }, privateMonths: { ...latestState.privateMonths } };

    if (monthBillAmounts) {
      monthBillAmounts.forEach(mba => {
        if (!newState.months[mba.month_id]) newState.months[mba.month_id] = { monthId: mba.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
        newState.months[mba.month_id].billAmounts[mba.bill_id] = Number(mba.amount);
        
        if (mba.amortization !== undefined && mba.amortization !== null) {
          if (!newState.months[mba.month_id].billAmortization) newState.months[mba.month_id].billAmortization = {};
          newState.months[mba.month_id].billAmortization![mba.bill_id] = Number(mba.amortization);
        }
        if (mba.interest !== undefined && mba.interest !== null) {
          if (!newState.months[mba.month_id].billInterest) newState.months[mba.month_id].billInterest = {};
          newState.months[mba.month_id].billInterest![mba.bill_id] = Number(mba.interest);
        }
        if (mba.fee !== undefined && mba.fee !== null) {
          if (!newState.months[mba.month_id].billFee) newState.months[mba.month_id].billFee = {};
          newState.months[mba.month_id].billFee![mba.bill_id] = Number(mba.fee);
        }
      });
    }
    if (monthHandledPayments) {
      monthHandledPayments.forEach(mhp => {
        if (!newState.months[mhp.month_id]) newState.months[mhp.month_id] = { monthId: mhp.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
        if (!newState.months[mhp.month_id].handledPayments) newState.months[mhp.month_id].handledPayments = {};
        newState.months[mhp.month_id].handledPayments![mhp.payment_id] = mhp.is_handled;
      });
    }
    if (monthConfirmedAnomalies) {
      monthConfirmedAnomalies.forEach(mca => {
        if (!newState.months[mca.month_id]) newState.months[mca.month_id] = { monthId: mca.month_id, billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} };
        if (!newState.months[mca.month_id].confirmedAnomalies) newState.months[mca.month_id].confirmedAnomalies = {};
        newState.months[mca.month_id].confirmedAnomalies![mca.bill_id] = true;
      });
    }

    if (privateMonthAmounts) {
      privateMonthAmounts.forEach(pma => {
        if (!newState.privateMonths[pma.month_id]) newState.privateMonths[pma.month_id] = { monthId: pma.month_id, billAmounts: {}, isLocked: false, confirmedAnomalies: {} };
        newState.privateMonths[pma.month_id].billAmounts[pma.bill_id] = Number(pma.amount);
        
        if (pma.amortization !== undefined && pma.amortization !== null) {
          if (!newState.privateMonths[pma.month_id].billAmortization) newState.privateMonths[pma.month_id].billAmortization = {};
          newState.privateMonths[pma.month_id].billAmortization![pma.bill_id] = Number(pma.amortization);
        }
        if (pma.interest !== undefined && pma.interest !== null) {
          if (!newState.privateMonths[pma.month_id].billInterest) newState.privateMonths[pma.month_id].billInterest = {};
          newState.privateMonths[pma.month_id].billInterest![pma.bill_id] = Number(pma.interest);
        }
        if (pma.fee !== undefined && pma.fee !== null) {
          if (!newState.privateMonths[pma.month_id].billFee) newState.privateMonths[pma.month_id].billFee = {};
          newState.privateMonths[pma.month_id].billFee![pma.bill_id] = Number(pma.fee);
        }
      });
    }
    if (privateMonthLocks) {
      privateMonthLocks.forEach(pml => {
        if (!newState.privateMonths[pml.month_id]) newState.privateMonths[pml.month_id] = { monthId: pml.month_id, billAmounts: {}, isLocked: false, confirmedAnomalies: {} };
        newState.privateMonths[pml.month_id].isLocked = pml.is_locked;
      });
    }
    if (privateMonthAnomalies) {
      privateMonthAnomalies.forEach(pma => {
        if (!newState.privateMonths[pma.month_id]) newState.privateMonths[pma.month_id] = { monthId: pma.month_id, billAmounts: {}, isLocked: false, confirmedAnomalies: {} };
        if (!newState.privateMonths[pma.month_id].confirmedAnomalies) newState.privateMonths[pma.month_id].confirmedAnomalies = {};
        newState.privateMonths[pma.month_id].confirmedAnomalies![pma.bill_id] = true;
      });
    }

    set({ state: newState });
  },

  updateBillAmount: async (monthId, billId, amount, inputAmortization) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParseAmount(amount);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validatedAmount = parseRes.data;

    const prevState = get().state;
    const { householdId, state } = get();
    
    const bill = state.bills.find(b => b.id === billId);
    const loan = bill?.isLoan
      ? normalizeLoanBreakdown(validatedAmount, inputAmortization, bill.fixedFee)
      : { amount: validatedAmount, amortization: validatedAmount, fee: 0, interest: 0 };
    const amort = loan.amortization;
    const fee = loan.fee;
    const interest = loan.interest;

    const monthData = state.months[monthId] || { monthId, billAmounts: {}, handledPayments: {} };
    set({ state: { ...state, months: { ...state.months, [monthId]: { ...monthData, 
      billAmounts: { ...monthData.billAmounts, [billId]: validatedAmount },
      billAmortization: { ...(monthData.billAmortization||{}), [billId]: amort },
      billInterest: { ...(monthData.billInterest||{}), [billId]: interest },
      billFee: { ...(monthData.billFee||{}), [billId]: fee }
    } } } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(
        supabase.from('month_bill_amounts').upsert({ household_id: householdId, month_id: monthId, bill_id: billId, amount: validatedAmount, amortization: amort, interest: interest, fee: fee }, { onConflict: 'household_id,month_id,bill_id' }),
        () => set({ state: prevState })
      );
    }
  },

  createOnboardingPayments: async (payments) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    
    const currentMonth = new Date().toISOString().slice(0, 7);
    const { householdId, state } = get();
    if (!householdId) return;

    const newBills = payments.map(p => ({
      id: crypto.randomUUID(),
      ...p,
      startMonth: currentMonth
    }));

    set({ state: { ...state, bills: [...state.bills, ...newBills] } });

    if (get().isDemoMode) return;

    await safeDb(
      supabase.from('bills').insert(newBills.map(b => ({
        household_id: householdId,
        id: b.id,
        name: b.name,
        account_id: b.accountId,
        default_amount: b.defaultAmount,
        start_month: b.startMonth,
        end_month: b.endMonth,
        interval: b.interval,
        warn_if_zero: b.warnIfZero,
        split_type: b.splitType,
        is_loan: b.isLoan,
        custom_months: b.customMonths
      }))),
      () => set({ state })
    );

    await get().updateSettings({ 
      showTopTotal: true, 
      showSwishSummary: false, 
      showTransferSummary: false 
    });
  },

  addBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParseBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validBill = parseRes.data as BillDefinition;

    // Sätt start_month för att undvika att räkningen syns bakåt i tiden
    const currentMonth = new Date().toISOString().slice(0, 7);
    if (!validBill.startMonth) {
      validBill.startMonth = currentMonth;
    }

    const { householdId, state } = get();
    set({ state: { ...state, bills: [...state.bills, validBill] } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(supabase.from('bills').insert({ id: validBill.id, household_id: householdId, name: validBill.name, account_id: validBill.accountId, split_type: validBill.splitType, custom_split: validBill.customSplit, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_loan: validBill.isLoan, total_debt: validBill.totalDebt, fixed_fee: validBill.fixedFee, is_auto_transfer: validBill.isAutoTransfer, start_month: validBill.startMonth, end_month: validBill.endMonth }));
    }
  },

  removeBill: async (billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, state } = get();
    set({ state: { ...state, bills: state.bills.map(b => b.id === billId ? { ...b, isArchived: true } : b) } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(supabase.from('bills').update({ is_archived: true }).eq('id', billId).eq('household_id', householdId));
    }
  },

  updateBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParseBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validBill = parseRes.data as BillDefinition;

    const { householdId, state } = get();
    set({ state: { ...state, bills: state.bills.map(b => b.id === validBill.id ? validBill : b) } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(supabase.from('bills').update({ name: validBill.name, account_id: validBill.accountId, split_type: validBill.splitType, custom_split: validBill.customSplit, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_loan: validBill.isLoan, total_debt: validBill.totalDebt, fixed_fee: validBill.fixedFee, is_auto_transfer: validBill.isAutoTransfer || null, start_month: validBill.startMonth, end_month: validBill.endMonth }).eq('id', validBill.id).eq('household_id', householdId));
    }
  },

  addAccount: async (account) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParseAccount(account);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validAcc = parseRes.data as Account;

    const { householdId, state } = get();
    set({ state: { ...state, accounts: [...state.accounts, validAcc] } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(supabase.from('accounts').insert({ id: validAcc.id, household_id: householdId, name: validAcc.name, type: validAcc.type, transfer_method: validAcc.transferMethod }));
    }
  },

  removeAccount: async (accountId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, state } = get();
    set({ state: { ...state, accounts: state.accounts.filter(a => a.id !== accountId) } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(supabase.from('accounts').delete().eq('id', accountId).eq('household_id', householdId));
    }
  },

  updateAccount: async (account) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParseAccount(account);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validAcc = parseRes.data as Account;

    const { householdId, state } = get();
    set({ state: { ...state, accounts: state.accounts.map(a => a.id === validAcc.id ? validAcc : a) } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(supabase.from('accounts').update({ name: validAcc.name, type: validAcc.type, transfer_method: validAcc.transferMethod }).eq('id', validAcc.id).eq('household_id', householdId));
    }
  },

  copyFromPreviousMonth: async (monthId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, state } = get();
    
    const [yStr, mStr] = monthId.split('-');
    let y = parseInt(yStr, 10);
    let m = parseInt(mStr, 10);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
    const prevMonthId = `${y}-${m.toString().padStart(2, '0')}`;
    const prevMonth = state.months[prevMonthId];
    if (!prevMonth) return;

    const currentMonthData = state.months[monthId] || { monthId, billAmounts: {}, handledPayments: {} };
    const handled = currentMonthData.handledPayments || {};
    const lockedAccounts = new Set<string>();
    Object.keys(handled).forEach(paymentId => {
      if (handled[paymentId]) {
        if (paymentId.startsWith('transfer_')) {
          const parts = paymentId.split('_');
          if (parts.length >= 3) {
            lockedAccounts.add(parts[1]); lockedAccounts.add(parts[2]);
          }
        } else if (paymentId.startsWith('swish_')) {
          const [, fromId, toId] = paymentId.split('_');
          lockedAccounts.add(fromId); lockedAccounts.add(toId);
        }
      }
    });

    const newAmounts: Record<string, number> = {};
    state.bills.forEach(bill => {
       if (!bill.isArchived && !lockedAccounts.has(bill.accountId)) {
         newAmounts[bill.id] = prevMonth.billAmounts[bill.id] !== undefined ? prevMonth.billAmounts[bill.id] : bill.defaultAmount;
       }
    });

    set({ state: { ...state, months: { ...state.months, [monthId]: { ...currentMonthData, billAmounts: { ...currentMonthData.billAmounts, ...newAmounts } } } } });

    if (get().isDemoMode) return;
    if (householdId) {
      const inserts = Object.entries(newAmounts).map(([billId, amt]) => ({ household_id: householdId, month_id: monthId, bill_id: billId, amount: amt }));
      if (inserts.length > 0) {
        await safeDb(supabase.from('month_bill_amounts').upsert(inserts, { onConflict: 'household_id,month_id,bill_id' }));
      }
    }
  },

  togglePaymentStatus: async (monthId, paymentId) => {
    const prevState = get().state;
    const { householdId, state } = get();
    const monthData = state.months[monthId] || { monthId, billAmounts: {}, handledPayments: {} };
    const handled = monthData.handledPayments || {};
    const newStatus = !handled[paymentId];
    
    set({ state: { ...state, months: { ...state.months, [monthId]: { ...monthData, handledPayments: { ...handled, [paymentId]: newStatus } } } } });
    
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(
        supabase.from('month_handled_payments').upsert({ household_id: householdId, month_id: monthId, payment_id: paymentId, is_handled: newStatus }, { onConflict: 'household_id,month_id,payment_id' }),
        () => set({ state: prevState })
      );
    }
  },

  confirmAnomaly: async (monthId, billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, state } = get();
    const monthData = state.months[monthId] || { monthId, billAmounts: {}, handledPayments: {} };
    set({ state: { ...state, months: { ...state.months, [monthId]: { ...monthData, confirmedAnomalies: { ...(monthData.confirmedAnomalies||{}), [billId]: true } } } } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(supabase.from('month_confirmed_anomalies').upsert({ household_id: householdId, month_id: monthId, bill_id: billId, is_confirmed: true }, { onConflict: 'household_id,month_id,bill_id' }));
    }
  },

  unlockAccount: async (monthId, accountId) => {
    const { householdId, state } = get();
    const unhandledPayments: string[] = [];
    const monthData = state.months[monthId];
    if (!monthData || !monthData.handledPayments) return;
    
    const newHandled = { ...monthData.handledPayments };
    
    Object.keys(newHandled).forEach(paymentId => {
      if (newHandled[paymentId]) {
        if (paymentId === 'top_total_lock') {
          newHandled[paymentId] = false;
          unhandledPayments.push(paymentId);
        } else if (paymentId.startsWith('transfer_')) {
          const parts = paymentId.split('_');
          if (parts.length >= 3) {
            const personId = parts[1];
            const sharedId = parts[2];
            if (accountId === sharedId || accountId === personId) {
              newHandled[paymentId] = false;
              unhandledPayments.push(paymentId);
            }
          }
        } else if (paymentId.startsWith('swish_')) {
          const [, fromId, toId] = paymentId.split('_');
          if (accountId === fromId || accountId === toId) {
            newHandled[paymentId] = false;
            unhandledPayments.push(paymentId);
          }
        }
      }
    });

    set({ state: { ...state, months: { ...state.months, [monthId]: { ...monthData, handledPayments: newHandled } } } });

    if (get().isDemoMode) return;
    if (householdId && unhandledPayments.length > 0) {
      const updates = unhandledPayments.map(pid => ({ household_id: householdId, month_id: monthId, payment_id: pid, is_handled: false }));
      await safeDb(supabase.from('month_handled_payments').upsert(updates, { onConflict: 'household_id,month_id,payment_id' }));
    }
  },

  updateSettings: async (settingsUpdates) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    if (!settingsUpdates) return;
    const { householdId, state } = get();
    set({ state: { ...state, settings: { ...state.settings, ...settingsUpdates } } });
    if (get().isDemoMode) return;
    if (householdId) {
      const payload: Record<string, unknown> = { household_id: householdId };
      if (settingsUpdates.showSummary !== undefined) payload.show_summary = settingsUpdates.showSummary;
      if (settingsUpdates.showSwishSummary !== undefined) payload.show_swish_summary = settingsUpdates.showSwishSummary;
      if (settingsUpdates.showTransferSummary !== undefined) payload.show_transfer_summary = settingsUpdates.showTransferSummary;
      if (settingsUpdates.enableManagementButtons !== undefined) payload.enable_management_buttons = settingsUpdates.enableManagementButtons;
      if (settingsUpdates.reminderDay !== undefined) payload.reminder_day = settingsUpdates.reminderDay;
      if (settingsUpdates.showTopTotal !== undefined) payload.show_top_total = settingsUpdates.showTopTotal;
      if (settingsUpdates.showPrivateTopTotal !== undefined) payload.show_private_top_total = settingsUpdates.showPrivateTopTotal;
      
      try {
        await safeDb(supabase.from('household_settings').upsert(payload, { onConflict: 'household_id' }));
      } catch {
        // Fallback if SQL migration not yet run
        console.warn("Could not save new settings to DB. Run db_updates.sql.");
      }
    }
  },



  toggleSharePrivateEconomy: async (share: boolean) => {
    const { userId, state } = get();
    if (!userId) return;
    
    // Save previous state for rollback
    const prevState = state;

    // Update local state
    const profiles = state.householdProfiles || [];
    const updatedProfiles = profiles.map(p => p.id === userId ? { ...p, share_private_economy: share } : p);
    set({ state: { ...state, householdProfiles: updatedProfiles } });
    
    if (get().isDemoMode) return;
    // Update DB
    const { error } = await supabase.rpc('toggle_share_private_economy', { share_status: share });
    if (error) {
      const fallback = await supabase.from('profiles').update({ share_private_economy: share }).eq('id', userId);
      if (fallback.error) {
        set({ state: prevState });
        throw fallback.error;
      }
    }
  },

  removeIncome: async (incomeId: string) => {
    if (!navigator.onLine) { toast.error('Du är offline.', { id: 'offline' }); return; }
    const { householdId, userId, state } = get();
    if (!householdId || !userId) return;
    const prevState = state;
    
    // Update local state
    const newIncomes = (state.incomes || []).filter(i => i.id !== incomeId);
    set({ state: { ...state, incomes: newIncomes } });
    
    if (get().isDemoMode) return;
    
    // Update DB
    await safeDb(
      supabase.from('user_incomes').delete().eq('id', incomeId).eq('household_id', householdId).eq('user_id', userId),
      () => set({ state: prevState })
    );
  },

  updateProfileAccount: async (targetUserId: string, accountId: string | null) => {
    if (!navigator.onLine) { toast.error('Du är offline.', { id: 'offline' }); return; }
    const { state } = get();

    // Local update
    const profiles = state.householdProfiles || [];
    const updatedProfiles = profiles.map(p => p.id === targetUserId ? { ...p, person_account_id: accountId || undefined } : p);
    set({ state: { ...state, householdProfiles: updatedProfiles } });

    if (get().isDemoMode) return;

    // DB update
    await safeDb(
      supabase.from('profiles').update({ person_account_id: accountId }).eq('id', targetUserId)
    );
  },

  updatePrivateBillAmount: async (monthId, billId, amount, inputAmortization) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParseAmount(amount);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validatedAmount = parseRes.data;

    const prevState = get().state;
    const { householdId, userId, state } = get();
    
    const bill = state.privateBills?.find(b => b.id === billId);
    const loan = bill?.isLoan
      ? normalizeLoanBreakdown(validatedAmount, inputAmortization, bill.fixedFee)
      : { amount: validatedAmount, amortization: validatedAmount, fee: 0, interest: 0 };
    const amort = loan.amortization;
    const fee = loan.fee;
    const interest = loan.interest;

    const pMonths = state.privateMonths || {};
    const mData = pMonths[monthId] || { monthId, billAmounts: {} };
    set({ state: { ...state, privateMonths: { ...pMonths, [monthId]: { ...mData, 
      billAmounts: { ...mData.billAmounts, [billId]: validatedAmount },
      billAmortization: { ...(mData.billAmortization||{}), [billId]: amort },
      billInterest: { ...(mData.billInterest||{}), [billId]: interest },
      billFee: { ...(mData.billFee||{}), [billId]: fee }
    } } } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(
        supabase.from('private_month_amounts').upsert({ household_id: householdId, user_id: userId, month_id: monthId, bill_id: billId, amount: validatedAmount, amortization: amort, interest: interest, fee: fee }, { onConflict: 'household_id,user_id,month_id,bill_id' }),
        () => set({ state: prevState })
      );
    }
  },

  addPrivateBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParsePrivateBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validBill = parseRes.data as PrivateBill;

    // Sätt start_month för att undvika att räkningen syns bakåt i tiden
    const currentMonth = new Date().toISOString().slice(0, 7);
    if (!validBill.startMonth) {
      validBill.startMonth = currentMonth;
    }

    const { householdId, userId, state } = get();
    set({ state: { ...state, privateBills: [...(state.privateBills||[]), validBill] } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(supabase.from('private_bills').insert({ id: validBill.id, household_id: householdId, user_id: userId, name: validBill.name, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_shared: validBill.isShared, is_loan: validBill.isLoan, total_debt: validBill.totalDebt, fixed_fee: validBill.fixedFee, start_month: validBill.startMonth, end_month: validBill.endMonth }));
    }
  },

  removePrivateBill: async (billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state } = get();
    set({ state: { ...state, privateBills: (state.privateBills||[]).map(b => b.id === billId ? { ...b, isArchived: true } : b) } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(supabase.from('private_bills').update({ is_archived: true }).eq('id', billId).eq('household_id', householdId).eq('user_id', userId));
    }
  },

  updatePrivateBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParsePrivateBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validBill = parseRes.data as PrivateBill;

    const { householdId, userId, state } = get();
    set({ state: { ...state, privateBills: (state.privateBills||[]).map(b => b.id === validBill.id ? validBill : b) } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(supabase.from('private_bills').update({ name: validBill.name, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_shared: validBill.isShared, is_loan: validBill.isLoan, total_debt: validBill.totalDebt, fixed_fee: validBill.fixedFee, start_month: validBill.startMonth, end_month: validBill.endMonth }).eq('id', validBill.id).eq('household_id', householdId).eq('user_id', userId));
    }
  },

  copyPrivateFromPreviousMonth: async (monthId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state } = get();
    
    const [yStr, mStr] = monthId.split('-');
    let y = parseInt(yStr, 10);
    let m = parseInt(mStr, 10);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
    const prevMonthId = `${y}-${m.toString().padStart(2, '0')}`;
    const prevMonth = (state.privateMonths || {})[prevMonthId];
    if (!prevMonth) return;

    const currentMonthData = (state.privateMonths && state.privateMonths[monthId]) || { monthId, billAmounts: {}, handledPayments: {} };
    if (currentMonthData.isLocked) return;
    const newAmounts: Record<string, number> = {};

    (state.privateBills || []).forEach(bill => {
      if (!bill.isArchived) {
        newAmounts[bill.id] = prevMonth.billAmounts[bill.id] !== undefined ? prevMonth.billAmounts[bill.id] : bill.defaultAmount;
      }
    });

    set({ state: { ...state, privateMonths: { ...(state.privateMonths || {}), [monthId]: { ...currentMonthData, billAmounts: { ...currentMonthData.billAmounts, ...newAmounts } } } } });

    if (get().isDemoMode) return;
    if (householdId && userId) {
      const inserts = Object.entries(newAmounts).map(([billId, amt]) => ({ household_id: householdId, user_id: userId, month_id: monthId, bill_id: billId, amount: amt }));
      if (inserts.length > 0) {
        await safeDb(supabase.from('private_month_amounts').upsert(inserts, { onConflict: 'household_id,user_id,month_id,bill_id' }));
      }
    }
  },

  confirmPrivateAnomaly: async (monthId, billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state } = get();
    const pMonths = state.privateMonths || {};
    const mData = pMonths[monthId] || { monthId, billAmounts: {} };
    set({ state: { ...state, privateMonths: { ...pMonths, [monthId]: { ...mData, confirmedAnomalies: { ...(mData.confirmedAnomalies||{}), [billId]: true } } } } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(supabase.from('private_month_anomalies').upsert({ household_id: householdId, user_id: userId, month_id: monthId, bill_id: billId, is_confirmed: true }, { onConflict: 'household_id,user_id,month_id,bill_id' }));
    }
  },

  togglePrivateLock: async (monthId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const prevState = get().state;
    const { householdId, userId, state } = get();
    const pMonths = state.privateMonths || {};
    const mData = pMonths[monthId] || { monthId, billAmounts: {} };
    const newStatus = !mData.isLocked;
    
    set({ state: { ...state, privateMonths: { ...pMonths, [monthId]: { ...mData, isLocked: newStatus } } } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(
        supabase.from('private_month_locks').upsert({ household_id: householdId, user_id: userId, month_id: monthId, is_locked: newStatus }, { onConflict: 'household_id,user_id,month_id' }),
        () => set({ state: prevState })
      );
    }
  },

  logDemoVisit: (view: string) => {
    // 1. Måste vara i demoläge
    if (!get().isDemoMode) return;
    
    // 2. Dubbel säkerhet: Får absolut inte finnas någon inloggad användare
    if (get().userId) return;

    // 3. Vitlista över vilka sidor som får räknas
    const validDemoViews = ['month', 'stats', 'privat', 'manage', 'mypages'];
    if (!validDemoViews.includes(view)) return;

    // 4. Se till att vi bara loggar en gång per session
    if (get().hasLoggedDemoVisit) return;
    if (sessionStorage.getItem('has_logged_demo_visit')) return;
    
    set({ hasLoggedDemoVisit: true });
    sessionStorage.setItem('has_logged_demo_visit', 'true');
    
    const sessionId = localStorage.getItem('visitor_session_id') || crypto.randomUUID();
    supabase.from('demo_visits').insert([{ session_id: sessionId }]).then(() => {});
  },

  startDemo: () => {
    const currentState = get().state;
    if (get().isDemoMode) return;
    

    const now = new Date();
    const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevPrevDate = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    const prevPrevPrevDate = new Date(now.getFullYear(), now.getMonth() - 3, 1);
    
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const prevMonth = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
    const prevPrevMonth = `${prevPrevDate.getFullYear()}-${String(prevPrevDate.getMonth() + 1).padStart(2, '0')}`;
    const prevPrevPrevMonth = `${prevPrevPrevDate.getFullYear()}-${String(prevPrevPrevDate.getMonth() + 1).padStart(2, '0')}`;
    
    const mockAccounts: Account[] = [
      { id: 'demo_person_1', name: 'Johan', type: 'person', transferMethod: 'swish' },
      { id: 'demo_person_2', name: 'Maria', type: 'person', transferMethod: 'swish' },
      { id: 'demo_shared', name: 'Gemensamt Konto', type: 'shared', transferMethod: 'transfer' }
    ];

    const mockBills: BillDefinition[] = [
      { id: 'demo_bill_1', name: 'Hyra', accountId: 'demo_shared', defaultAmount: 12000, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_2', name: 'El', accountId: 'demo_shared', defaultAmount: 850, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_3', name: 'Bredband', accountId: 'demo_shared', defaultAmount: 499, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_4', name: 'Netflix', accountId: 'demo_person_1', defaultAmount: 159, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_5', name: 'Spotify', accountId: 'demo_person_2', defaultAmount: 119, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_6', name: 'Hemförsäkring', accountId: 'demo_shared', defaultAmount: 450, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_7', name: 'CSN Johan', accountId: 'demo_person_1', defaultAmount: 1500, splitType: 'demo_person_1', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_8', name: 'CSN Maria', accountId: 'demo_person_2', defaultAmount: 1350, splitType: 'demo_person_2', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_9', name: 'Bilförsäkring', accountId: 'demo_shared', defaultAmount: 650, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_10', name: 'Drivmedel', accountId: 'demo_shared', defaultAmount: 1200, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_11', name: 'Matkonto ICA', accountId: 'demo_person_1', defaultAmount: 4500, splitType: 'equal', interval: 'all', isArchived: false, warnIfZero: false },
      { id: 'demo_bill_12', name: 'Gymkort', accountId: 'demo_person_1', defaultAmount: 399, splitType: 'demo_person_1', interval: 'all', isArchived: false, warnIfZero: false },
    ];

    const mockState: AppState = {
      ...currentState,
      settings: {
        showSummary: true,
        showSwishSummary: true,
        showTransferSummary: true,
        enableManagementButtons: true,
        showTopTotal: true,
        showPrivateTopTotal: true
      },
      accounts: mockAccounts,
      bills: mockBills,
      months: {
        [prevPrevMonth]: {
          monthId: prevPrevMonth,
          billAmounts: {
            demo_bill_1: 12000, demo_bill_2: 1100, demo_bill_3: 499, demo_bill_4: 159,
            demo_bill_5: 119, demo_bill_6: 450, demo_bill_7: 1500, demo_bill_8: 1350,
            demo_bill_9: 650, demo_bill_10: 1500, demo_bill_11: 4200, demo_bill_12: 399
          },
          handledPayments: {
            'top_total_lock': true,
            'transfer_demo_person_1_demo_shared': true,
            'transfer_demo_person_2_demo_shared': true,
            'swish_demo_person_1_demo_person_2': true,
            'swish_demo_person_2_demo_person_1': true
          }
        },
        [prevMonth]: {
          monthId: prevMonth,
          billAmounts: {
            demo_bill_1: 12000, demo_bill_2: 920, demo_bill_3: 499, demo_bill_4: 159,
            demo_bill_5: 119, demo_bill_6: 450, demo_bill_7: 1500, demo_bill_8: 1350,
            demo_bill_9: 650, demo_bill_10: 1400, demo_bill_11: 4500, demo_bill_12: 399
          },
          handledPayments: {
            'top_total_lock': true,
            'transfer_demo_person_1_demo_shared': true,
            'transfer_demo_person_2_demo_shared': true,
            'swish_demo_person_1_demo_person_2': true,
            'swish_demo_person_2_demo_person_1': true
          }
        },
        [currentMonth]: {
          monthId: currentMonth,
          billAmounts: {
            demo_bill_1: 12000, demo_bill_2: 850, demo_bill_3: 499, demo_bill_4: 159,
            demo_bill_5: 119, demo_bill_6: 450, demo_bill_7: 1500, demo_bill_8: 1350,
            demo_bill_9: 650, demo_bill_10: 1200, demo_bill_11: 4500, demo_bill_12: 399
          },
          handledPayments: {}
        }
      },
      privateBills: [
        { id: 'demo_priv_1', userId: 'demo_user_1', name: 'Spotify', defaultAmount: 119, interval: 'all', isShared: false, warnIfZero: false },
        { id: 'demo_priv_2', userId: 'demo_user_1', name: 'Gymkort', defaultAmount: 399, interval: 'all', isShared: false, warnIfZero: false },
        { id: 'demo_priv_3', userId: 'demo_user_1', name: 'CSN', defaultAmount: 1500, interval: 'all', isShared: false, warnIfZero: false },
        { id: 'demo_priv_4', userId: 'demo_user_1', name: 'Sparande', defaultAmount: 3000, interval: 'all', isShared: false, warnIfZero: false }
      ],
      privateMonths: {
        [prevPrevMonth]: { monthId: prevPrevMonth, billAmounts: { demo_priv_1: 119, demo_priv_2: 399, demo_priv_3: 1500, demo_priv_4: 3000 }, handledPayments: { 'top_total_lock': true }, isLocked: true },
        [prevMonth]: { monthId: prevMonth, billAmounts: { demo_priv_1: 119, demo_priv_2: 399, demo_priv_3: 1500, demo_priv_4: 3000 }, handledPayments: { 'top_total_lock': true }, isLocked: true },
        [currentMonth]: { monthId: currentMonth, billAmounts: { demo_priv_1: 119, demo_priv_2: 399, demo_priv_3: 1500, demo_priv_4: 3000 }, handledPayments: {}, isLocked: false }
      },
      incomes: [
        { id: 'inc1', userId: 'demo_user_1', name: 'Lön', amount: 28500, type: 'variable', payDate: `${prevPrevPrevMonth}-25` },
        { id: 'inc2', userId: 'demo_user_1', name: 'Lön', amount: 30770, type: 'variable', payDate: `${prevPrevMonth}-25` },
        { id: 'inc3', userId: 'demo_user_1', name: 'Lön', amount: 28500, type: 'variable', payDate: `${prevMonth}-25` },
        { id: 'inc4', userId: 'demo_user_1', name: 'Lön', amount: 28500, type: 'variable', payDate: `${currentMonth}-25` },
        { id: 'inc5', userId: 'demo_user_1', name: 'Barnbidrag', amount: 1250, type: 'fixed' }
      ],
      householdProfiles: [
        { id: 'demo_user_1', email: 'demo@smartekonomi.se', role: 'owner', share_private_economy: false, person_account_id: 'demo_person_1' }
      ]
    };

    set({ realState: currentState, state: mockState, isDemoMode: true });
  },

  stopDemo: () => {
    const real = get().realState;
    if (real) {
      set({ state: real, isDemoMode: false, realState: null });
    }
  },

  saveIncome: async (income: { id?: string, name: string, amount: number, type: 'fixed' | 'variable', payDate?: string, includeInProportionalSplit?: boolean }) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state } = get();
    if (!householdId || !userId) return;

    const incomeId = income.id || crypto.randomUUID();
    const newIncome: Income = {
      id: incomeId,
      userId,
      name: income.name,
      amount: income.amount,
      type: income.type,
      payDate: income.payDate,
      includeInProportionalSplit: income.includeInProportionalSplit !== false
    };

    // Local update
    const existing = state.incomes || [];
    const idx = existing.findIndex(i => i.id === incomeId);
    const newList = [...existing];
    if (idx >= 0) {
      newList[idx] = newIncome;
    } else {
      newList.push(newIncome);
    }
    set({ state: { ...state, incomes: newList } });

    if (get().isDemoMode) return;

    // DB update
    await safeDb(
      supabase.from('user_incomes').upsert({
        id: incomeId,
        household_id: householdId,
        user_id: userId,
        name: income.name,
        amount: income.amount,
        type: income.type,
        pay_date: income.payDate || null,
        include_in_proportional_split: income.includeInProportionalSplit !== false
      }, { onConflict: 'id' })
    );
  },


}));

export { calculateMonth, calculatePersonMonthlySummary } from './engine/calculator';

