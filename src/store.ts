import { create } from 'zustand';
import { supabase } from './supabase';
import type { RealtimeChannel } from '@supabase/supabase-js';
import type { AppState, BillDefinition, Account, PrivateBill, Income } from './types';
import toast from 'react-hot-toast';
import * as Sentry from '@sentry/react';
import { runRelationalMigration } from './migrateToRelational';
import { safeParseAmount, safeParseBill, safeParseAccount, safeParsePrivateBill } from './validators';
import { hasExplicitBillAmount, isBillActiveInMonth, isBillScheduledInMonth, normalizeAutoTransfer, normalizeLoanBreakdown, resolveBillAmount } from './engine/rules';
import { getLockedAccountIds, getPaymentIdsToUnlock } from './engine/paymentIds';
import {
  createPrivateMonthSnapshot,
  createSharedMonthSnapshot,
  hasActiveSharedLock,
  isPrivateMonthLockedForUser
} from './engine/snapshots';
import type { MonthData, PrivateMonthData, PrivateMonthLockSnapshot, SharedMonthLockSnapshot } from './types';

const isOptionalTableMissingError = (error: { code?: string; message?: string } | null | undefined): boolean => {
  if (!error) return false;
  if (error.code === '42P01' || error.code === 'PGRST205') return true;
  const msg = (error.message || '').toLowerCase();
  return msg.includes('does not exist') || msg.includes('could not find the table');
};

const cloneMonthData = (monthId: string, existing?: MonthData): MonthData => ({
  monthId,
  billAmounts: { ...(existing?.billAmounts || {}) },
  billAmortization: existing?.billAmortization ? { ...existing.billAmortization } : undefined,
  billInterest: existing?.billInterest ? { ...existing.billInterest } : undefined,
  billFee: existing?.billFee ? { ...existing.billFee } : undefined,
  handledPayments: { ...(existing?.handledPayments || {}) },
  confirmedAnomalies: { ...(existing?.confirmedAnomalies || {}) },
  lockSnapshot: existing?.lockSnapshot
});

const clonePrivateMonthData = (monthId: string, existing?: PrivateMonthData): PrivateMonthData => ({
  monthId,
  billAmounts: { ...(existing?.billAmounts || {}) },
  billAmortization: existing?.billAmortization ? { ...existing.billAmortization } : undefined,
  billInterest: existing?.billInterest ? { ...existing.billInterest } : undefined,
  billFee: existing?.billFee ? { ...existing.billFee } : undefined,
  handledPayments: existing?.handledPayments ? { ...existing.handledPayments } : undefined,
  confirmedAnomalies: { ...(existing?.confirmedAnomalies || {}) },
  isLocked: existing?.isLocked,
  lockedByUser: existing?.lockedByUser ? { ...existing.lockedByUser } : undefined,
  lockSnapshotsByUser: existing?.lockSnapshotsByUser ? { ...existing.lockSnapshotsByUser } : undefined
});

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
  status?: 'active' | 'idle';
  page_entered_at: string;
  last_activity_at?: string;
  updated_at?: string;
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

  saveIncome: (income: Omit<Income, 'id' | 'userId'> & { id?: string; userId?: string }) => Promise<boolean>;
  removeIncome: (id: string) => Promise<void>;

  initCloud: (householdId: string | null, userId: string | null) => void;
  loadYear: (year: string) => Promise<boolean>;
  cleanup: () => void;
  
  updateBillAmount: (monthId: string, billId: string, amount: number, amortization?: number) => Promise<void>;
  addBill: (bill: BillDefinition) => Promise<boolean>;
  createOnboardingPayments: (payments: Omit<BillDefinition, 'id' | 'startMonth'>[]) => Promise<boolean>;
  removeBill: (billId: string) => Promise<void>;
  updateBill: (bill: BillDefinition) => Promise<boolean>;
  addAccount: (account: Account) => Promise<void>;
  removeAccount: (accountId: string) => Promise<void>;
  updateAccount: (account: Account) => Promise<void>;
  updateProfileAccount: (userId: string, accountId: string | null) => Promise<void>;
  copyFromPreviousMonth: (monthId: string) => Promise<void>;
  togglePaymentStatus: (monthId: string, paymentId: string) => Promise<void>;
  confirmAnomaly: (monthId: string, billId: string) => Promise<void>;
  unlockAccount: (monthId: string, accountId: string) => Promise<void>;
  updateSettings: (settingsUpdates: Partial<AppState['settings']> | undefined) => Promise<boolean>;
  toggleSharePrivateEconomy: (share: boolean) => Promise<void>;
  
  updatePrivateBillAmount: (monthId: string, billId: string, amount: number, amortization?: number) => Promise<void>;
  addPrivateBill: (bill: PrivateBill) => Promise<boolean>;
  removePrivateBill: (billId: string) => Promise<void>;
  updatePrivateBill: (bill: PrivateBill) => Promise<boolean>;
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

      const { data: accCheck, error: accCheckError } = await supabase.from('accounts').select('id').eq('household_id', householdId).limit(1);
      if (!isCurrentCloudSession()) return;

      if (!accCheckError && (!accCheck || accCheck.length === 0)) {
        const { data: hh } = await supabase.from('households').select('state_json').eq('id', householdId).single();
        if (!isCurrentCloudSession()) return;
        if (hh && hh.state_json && Object.keys(hh.state_json).length > 0) {
          try {
            await runRelationalMigration(householdId, userId);
          } catch (migErr) {
            console.error('Relational migration error:', migErr);
            Sentry.captureException(migErr);
          }
          if (!isCurrentCloudSession()) return;
        }
      }

      // 2. Fetch all relational data (incl. optional Stage 4 lock snapshots)
      const currentYear = new Date().getFullYear();
      const lastYearDec = `${currentYear - 1}-12`;

      const [
        { data: accounts, error: accountsError },
        { data: bills, error: billsError },
        { data: monthBillAmounts, error: monthBillAmountsError },
        { data: monthHandledPayments, error: monthHandledPaymentsError },
        { data: monthConfirmedAnomalies, error: monthConfirmedAnomaliesError },
        { data: privateBills, error: privateBillsError },
        { data: privateMonthAmounts, error: privateMonthAmountsError },
        { data: privateMonthLocks, error: privateMonthLocksError },
        { data: privateMonthAnomalies, error: privateMonthAnomaliesError },
        { data: settings, error: settingsError },
        { data: profiles, error: profilesError },
        { data: householdData, error: householdError },
        { data: globalSettings, error: globalSettingsError },
        { data: incomesData, error: incomesError },
        { data: sharedSnapshots, error: sharedSnapshotsError },
        { data: privateSnapshots, error: privateSnapshotsError }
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
        supabase.from('user_incomes').select('*').eq('household_id', householdId),
        supabase.from('month_lock_snapshots').select('*').eq('household_id', householdId).gte('month_id', lastYearDec),
        supabase.from('private_month_lock_snapshots').select('*').eq('household_id', householdId).gte('month_id', lastYearDec)
      ]);

      if (!isCurrentCloudSession()) return;

      // SE-025 & SE-107: Avbryt och behåll befintligt state om kärn- eller snapshot-frågor ger verkligt DB-fel
      // (tillåt enbart saknad tabell 42P01/PGRST205 för stegvis utrullning av migrering 004)
      const fatalSharedSnapErr =
        sharedSnapshotsError && !isOptionalTableMissingError(sharedSnapshotsError) ? sharedSnapshotsError : null;
      const fatalPrivateSnapErr =
        privateSnapshotsError && !isOptionalTableMissingError(privateSnapshotsError) ? privateSnapshotsError : null;

      const coreError =
        accountsError ||
        billsError ||
        monthBillAmountsError ||
        monthHandledPaymentsError ||
        monthConfirmedAnomaliesError ||
        privateBillsError ||
        privateMonthAmountsError ||
        privateMonthLocksError ||
        privateMonthAnomaliesError ||
        incomesError ||
        fatalSharedSnapErr ||
        fatalPrivateSnapErr;

      if (coreError) {
        console.error('loadCloud core query error:', coreError);
        Sentry.captureException(new Error(coreError.message || 'loadCloud failed'));
        toast.error('Kunde inte hämta senaste hushållsdata. Försök igen om en stund.', { id: 'load-cloud-error' });
        return;
      }

      // 3. Reconstruct AppState while preserving older loaded years (< lastYearDec) (SE-025)
      // SE-086: Skriv aldrig över stripeStatus till 'free' om households-frågan misslyckas (skyddar VIP/betalande)
      const prevState = get().state;
      const resolvedStripeStatus = householdError
        ? prevState.stripeStatus
        : (householdData?.stripe_status || 'free');
      const resolvedPaywallActive = globalSettingsError
        ? prevState.paywallActive
        : (globalSettings?.value === 'true');

      const preservedMonths: Record<string, MonthData> = {};
      for (const [mId, mData] of Object.entries(prevState.months || {})) {
        if (mId < lastYearDec) {
          preservedMonths[mId] = cloneMonthData(mId, mData);
        }
      }

      const preservedPrivateMonths: Record<string, PrivateMonthData> = {};
      for (const [mId, mData] of Object.entries(prevState.privateMonths || {})) {
        if (mId < lastYearDec) {
          preservedPrivateMonths[mId] = clonePrivateMonthData(mId, mData);
        }
      }

      const newState: AppState = {
        stripeStatus: resolvedStripeStatus,
        paywallActive: resolvedPaywallActive,
        accounts: Array.isArray(accounts)
          ? accounts.map(a => ({ id: a.id, name: a.name, type: a.type, transferMethod: a.transfer_method ?? undefined }))
          : DEFAULT_ACCOUNTS,
        bills: Array.isArray(bills) ? bills.map(b => ({
          id: b.id, name: b.name, accountId: b.account_id, splitType: b.split_type, customSplit: b.custom_split ?? undefined,
          defaultAmount: Number(b.default_amount), interval: b.interval, customMonths: b.custom_months ?? undefined,
          warnIfZero: b.warn_if_zero, isLoan: b.is_loan, totalDebt: b.total_debt != null ? Number(b.total_debt) : undefined,
          fixedFee: b.fixed_fee != null ? Number(b.fixed_fee) : 0,
          isArchived: b.is_archived, isAutoTransfer: normalizeAutoTransfer(b.is_auto_transfer),
          startMonth: b.start_month ?? undefined, endMonth: b.end_month ?? undefined
        })) : [],
        months: preservedMonths,
        privateBills: Array.isArray(privateBills) ? privateBills.map(b => ({
          id: b.id, userId: b.user_id, name: b.name, defaultAmount: Number(b.default_amount),
          interval: b.interval, customMonths: b.custom_months ?? undefined, warnIfZero: b.warn_if_zero,
          isShared: b.is_shared, isLoan: b.is_loan, totalDebt: b.total_debt != null ? Number(b.total_debt) : undefined,
          fixedFee: b.fixed_fee != null ? Number(b.fixed_fee) : 0,
          isArchived: b.is_archived, startMonth: b.start_month ?? undefined, endMonth: b.end_month ?? undefined
        })) : [],
        privateMonths: preservedPrivateMonths,
        householdProfiles: !profilesError && Array.isArray(profiles) ? profiles.map(p => ({
          id: p.id, email: p.email, role: p.role, share_private_economy: p.share_private_economy, person_account_id: p.person_account_id ?? undefined
        })) : (prevState.householdProfiles || []),
        settings: settingsError
          ? prevState.settings
          : settings ? { 
              showSummary: settings.show_summary, 
              showSwishSummary: settings.show_swish_summary,
              showTransferSummary: settings.show_transfer_summary,
              enableManagementButtons: settings.enable_management_buttons,
              reminderDay: settings.reminder_day, 
              showTopTotal: settings.show_top_total,
              showPrivateTopTotal: settings.show_private_top_total
            } : { showSummary: true },
        incomes: Array.isArray(incomesData) ? incomesData.map((i: { id: string, user_id: string, name: string, amount: string | number, type: 'fixed' | 'variable', pay_date?: string | null, include_in_proportional_split?: boolean }) => ({ id: i.id, userId: i.user_id, name: i.name, amount: Number(i.amount), type: i.type, payDate: i.pay_date ?? undefined, includeInProportionalSplit: i.include_in_proportional_split !== false })) : []
      };

      if (Array.isArray(monthBillAmounts)) {
        monthBillAmounts.forEach(mba => {
          if (!newState.months[mba.month_id]) newState.months[mba.month_id] = cloneMonthData(mba.month_id);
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
      if (Array.isArray(monthHandledPayments)) {
        monthHandledPayments.forEach(mhp => {
          if (!newState.months[mhp.month_id]) newState.months[mhp.month_id] = cloneMonthData(mhp.month_id);
          newState.months[mhp.month_id].handledPayments![mhp.payment_id] = Boolean(mhp.is_handled);
        });
      }
      if (Array.isArray(monthConfirmedAnomalies)) {
        monthConfirmedAnomalies.forEach(mca => {
          if (!newState.months[mca.month_id]) newState.months[mca.month_id] = cloneMonthData(mca.month_id);
          newState.months[mca.month_id].confirmedAnomalies![mca.bill_id] = Boolean(mca.is_confirmed);
        });
      }
      if (!sharedSnapshotsError && Array.isArray(sharedSnapshots)) {
        sharedSnapshots.forEach((snap: { month_id: string; snapshot_data: SharedMonthLockSnapshot }) => {
          if (!newState.months[snap.month_id]) newState.months[snap.month_id] = cloneMonthData(snap.month_id);
          if (snap.snapshot_data) {
            newState.months[snap.month_id].lockSnapshot = snap.snapshot_data;
          }
        });
      }

      if (Array.isArray(privateMonthAmounts)) {
        privateMonthAmounts.forEach(pma => {
          if (!newState.privateMonths![pma.month_id]) newState.privateMonths![pma.month_id] = clonePrivateMonthData(pma.month_id);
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
      if (Array.isArray(privateMonthLocks)) {
        privateMonthLocks.forEach(pml => {
          if (!newState.privateMonths![pml.month_id]) newState.privateMonths![pml.month_id] = clonePrivateMonthData(pml.month_id);
          if (!newState.privateMonths![pml.month_id].lockedByUser) {
            newState.privateMonths![pml.month_id].lockedByUser = {};
          }
          newState.privateMonths![pml.month_id].lockedByUser![pml.user_id] = Boolean(pml.is_locked);
          if (pml.user_id === userId) {
            newState.privateMonths![pml.month_id].isLocked = Boolean(pml.is_locked);
          }
        });
      }
      if (Array.isArray(privateMonthAnomalies)) {
        privateMonthAnomalies.forEach(pma => {
          if (!newState.privateMonths![pma.month_id]) newState.privateMonths![pma.month_id] = clonePrivateMonthData(pma.month_id);
          newState.privateMonths![pma.month_id].confirmedAnomalies![pma.bill_id] = Boolean(pma.is_confirmed);
        });
      }
      if (!privateSnapshotsError && Array.isArray(privateSnapshots)) {
        privateSnapshots.forEach((snap: { month_id: string; user_id: string; snapshot_data: PrivateMonthLockSnapshot }) => {
          if (!newState.privateMonths![snap.month_id]) newState.privateMonths![snap.month_id] = clonePrivateMonthData(snap.month_id);
          if (!newState.privateMonths![snap.month_id].lockSnapshotsByUser) {
            newState.privateMonths![snap.month_id].lockSnapshotsByUser = {};
          }
          if (snap.snapshot_data) {
            newState.privateMonths![snap.month_id].lockSnapshotsByUser![snap.user_id] = snap.snapshot_data;
          }
        });
      }

      if (!isCurrentCloudSession()) return;
      set({ state: newState, isCloudLoaded: true });
    };

    loadCloud().catch(err => {
      console.error('Unhandled loadCloud error:', err);
      Sentry.captureException(err);
    });

    const handleRealtimeUpdate = () => {
      if (!isCurrentCloudSession()) return;
      if (cloudRealtimeDebounceTimer !== null) {
        clearTimeout(cloudRealtimeDebounceTimer);
      }
      cloudRealtimeDebounceTimer = setTimeout(() => {
        cloudRealtimeDebounceTimer = null;
        if (!isCurrentCloudSession()) return;
        loadCloud().catch(err => {
          console.error('Unhandled realtime loadCloud error:', err);
          Sentry.captureException(err);
        });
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
      .on('postgres_changes', { event: '*', schema: 'public', table: 'month_lock_snapshots', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_bills', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_month_amounts', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_month_locks', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_month_anomalies', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'private_month_lock_snapshots', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'household_settings', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'user_incomes', filter: `household_id=eq.${householdId}` }, handleRealtimeUpdate)
      .subscribe();

    set({ channel });
  },

  loadYear: async (year: string) => {
    if (get().isDemoMode) return false;
    const { householdId, userId } = get();
    if (!householdId || !userId) return false;
    const myGeneration = cloudSessionGeneration;

    const start = `${year}-01`;
    const end = `${year}-12`;

    const [
      { data: monthBillAmounts, error: mbaErr },
      { data: monthHandledPayments, error: mhpErr },
      { data: monthConfirmedAnomalies, error: mcaErr },
      { data: privateMonthAmounts, error: pmaErr },
      { data: privateMonthLocks, error: pmlErr },
      { data: privateMonthAnomalies, error: pmAnomErr },
      { data: sharedSnapshots, error: sharedSnapErr },
      { data: privateSnapshots, error: privSnapErr }
    ] = await Promise.all([
      supabase.from('month_bill_amounts').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('month_handled_payments').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('month_confirmed_anomalies').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('private_month_amounts').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('private_month_locks').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('private_month_anomalies').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('month_lock_snapshots').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end),
      supabase.from('private_month_lock_snapshots').select('*').eq('household_id', householdId).gte('month_id', start).lte('month_id', end)
    ]);

    if (
      cloudSessionGeneration !== myGeneration ||
      get().householdId !== householdId ||
      get().userId !== userId ||
      get().isDemoMode
    ) {
      return false;
    }

    const fatalSharedSnapErr = sharedSnapErr && !isOptionalTableMissingError(sharedSnapErr) ? sharedSnapErr : null;
    const fatalPrivSnapErr = privSnapErr && !isOptionalTableMissingError(privSnapErr) ? privSnapErr : null;
    const coreErr = mbaErr || mhpErr || mcaErr || pmaErr || pmlErr || pmAnomErr || fatalSharedSnapErr || fatalPrivSnapErr;
    if (coreErr) {
      console.error('loadYear error:', coreErr);
      toast.error(`Kunde inte hämta data för ${year}.`, { id: `load-year-err-${year}` });
      return false;
    }

    const latestState = get().state;
    const nextMonths: Record<string, MonthData> = { ...latestState.months };
    const nextPrivateMonths: Record<string, PrivateMonthData> = { ...(latestState.privateMonths || {}) };
    const ensureMonth = (mId: string): MonthData => {
      if (!nextMonths[mId] || nextMonths[mId] === latestState.months[mId]) {
        nextMonths[mId] = cloneMonthData(mId, latestState.months[mId]);
      }
      return nextMonths[mId];
    };
    const ensurePrivateMonth = (mId: string): PrivateMonthData => {
      if (!nextPrivateMonths[mId] || nextPrivateMonths[mId] === latestState.privateMonths?.[mId]) {
        nextPrivateMonths[mId] = clonePrivateMonthData(mId, latestState.privateMonths?.[mId]);
      }
      return nextPrivateMonths[mId];
    };

    if (Array.isArray(monthBillAmounts)) {
      monthBillAmounts.forEach(mba => {
        const m = ensureMonth(mba.month_id);
        m.billAmounts[mba.bill_id] = Number(mba.amount);
        if (mba.amortization !== undefined && mba.amortization !== null) {
          if (!m.billAmortization) m.billAmortization = {};
          m.billAmortization[mba.bill_id] = Number(mba.amortization);
        }
        if (mba.interest !== undefined && mba.interest !== null) {
          if (!m.billInterest) m.billInterest = {};
          m.billInterest[mba.bill_id] = Number(mba.interest);
        }
        if (mba.fee !== undefined && mba.fee !== null) {
          if (!m.billFee) m.billFee = {};
          m.billFee[mba.bill_id] = Number(mba.fee);
        }
      });
    }
    if (Array.isArray(monthHandledPayments)) {
      monthHandledPayments.forEach(mhp => {
        const m = ensureMonth(mhp.month_id);
        m.handledPayments![mhp.payment_id] = Boolean(mhp.is_handled);
      });
    }
    if (Array.isArray(monthConfirmedAnomalies)) {
      monthConfirmedAnomalies.forEach(mca => {
        const m = ensureMonth(mca.month_id);
        m.confirmedAnomalies![mca.bill_id] = Boolean(mca.is_confirmed);
      });
    }
    if (!sharedSnapErr && Array.isArray(sharedSnapshots)) {
      sharedSnapshots.forEach((snap: { month_id: string; snapshot_data: SharedMonthLockSnapshot }) => {
        const m = ensureMonth(snap.month_id);
        if (snap.snapshot_data) m.lockSnapshot = snap.snapshot_data;
      });
    }

    if (Array.isArray(privateMonthAmounts)) {
      privateMonthAmounts.forEach(pma => {
        const pm = ensurePrivateMonth(pma.month_id);
        pm.billAmounts[pma.bill_id] = Number(pma.amount);
        if (pma.amortization !== undefined && pma.amortization !== null) {
          if (!pm.billAmortization) pm.billAmortization = {};
          pm.billAmortization[pma.bill_id] = Number(pma.amortization);
        }
        if (pma.interest !== undefined && pma.interest !== null) {
          if (!pm.billInterest) pm.billInterest = {};
          pm.billInterest[pma.bill_id] = Number(pma.interest);
        }
        if (pma.fee !== undefined && pma.fee !== null) {
          if (!pm.billFee) pm.billFee = {};
          pm.billFee[pma.bill_id] = Number(pma.fee);
        }
      });
    }
    if (Array.isArray(privateMonthLocks)) {
      privateMonthLocks.forEach(pml => {
        const pm = ensurePrivateMonth(pml.month_id);
        if (!pm.lockedByUser) pm.lockedByUser = {};
        pm.lockedByUser[pml.user_id] = Boolean(pml.is_locked);
        if (pml.user_id === userId) {
          pm.isLocked = Boolean(pml.is_locked);
        }
      });
    }
    if (Array.isArray(privateMonthAnomalies)) {
      privateMonthAnomalies.forEach(pma => {
        const pm = ensurePrivateMonth(pma.month_id);
        pm.confirmedAnomalies![pma.bill_id] = Boolean(pma.is_confirmed);
      });
    }
    if (!privSnapErr && Array.isArray(privateSnapshots)) {
      privateSnapshots.forEach((snap: { month_id: string; user_id: string; snapshot_data: PrivateMonthLockSnapshot }) => {
        const pm = ensurePrivateMonth(snap.month_id);
        if (!pm.lockSnapshotsByUser) pm.lockSnapshotsByUser = {};
        if (snap.snapshot_data) pm.lockSnapshotsByUser[snap.user_id] = snap.snapshot_data;
      });
    }

    set({ state: { ...latestState, months: nextMonths, privateMonths: nextPrivateMonths } });
    return true;
  },

  updateBillAmount: async (monthId, billId, amount, inputAmortization) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const parseRes = safeParseAmount(amount);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return;
    }
    const validatedAmount = parseRes.data;

    const { householdId, state } = get();
    const monthData = state.months[monthId] || { monthId, billAmounts: {}, handledPayments: {} };
    const bill = state.bills.find(b => b.id === billId);

    // SE-107: Skydda låsta konton/månader mot samtidiga skrivningar
    const lockedAccounts = getLockedAccountIds(monthData.handledPayments, state.accounts);
    if (bill && lockedAccounts.has(bill.accountId)) {
      toast.error('Kontot är låst för denna månad. Lås upp kontot först.', { id: 'locked-account' });
      return;
    }

    const loan = bill?.isLoan
      ? normalizeLoanBreakdown(validatedAmount, inputAmortization, bill.fixedFee)
      : { amount: validatedAmount, amortization: validatedAmount, fee: 0, interest: 0 };
    const amort = loan.amortization;
    const fee = loan.fee;
    const interest = loan.interest;

    // Fältspecifik rollback-snapshot för just detta billId (EM-23 / SE-030)
    const hadPrevAmount = Object.prototype.hasOwnProperty.call(monthData.billAmounts, billId);
    const prevAmount = monthData.billAmounts[billId];
    const prevAmort = monthData.billAmortization?.[billId];
    const prevInterest = monthData.billInterest?.[billId];
    const prevFee = monthData.billFee?.[billId];
    const prevSnapshot = monthData.lockSnapshot;
    const hasPartialLock = hasActiveSharedLock(monthData.handledPayments);

    const updatedMonthBase: MonthData = {
      ...monthData,
      billAmounts: { ...monthData.billAmounts, [billId]: validatedAmount },
      billAmortization: { ...(monthData.billAmortization || {}), [billId]: amort },
      billInterest: { ...(monthData.billInterest || {}), [billId]: interest },
      billFee: { ...(monthData.billFee || {}), [billId]: fee }
    };
    const nextStateBase: AppState = {
      ...state,
      months: { ...state.months, [monthId]: updatedMonthBase }
    };
    // SE-107 (partiell låsning): Om en annan delbetalning i månaden redan är låst, uppdatera snapshoten så olåsta kontons ändringar aldrig döljs av en inaktuell snapshot
    const refreshedSnapshot = hasPartialLock ? createSharedMonthSnapshot(nextStateBase, monthId) : prevSnapshot;
    const nextState: AppState = {
      ...nextStateBase,
      months: {
        ...nextStateBase.months,
        [monthId]: { ...updatedMonthBase, lockSnapshot: refreshedSnapshot }
      }
    };

    set({ state: nextState });
    if (get().isDemoMode) return;
    if (householdId) {
      const { error } = await safeDb(
        supabase.from('month_bill_amounts').upsert({ household_id: householdId, month_id: monthId, bill_id: billId, amount: validatedAmount, amortization: amort, interest: interest, fee: fee }, { onConflict: 'household_id,month_id,bill_id' }),
        () => {
          const latest = get().state;
          const latestMonth = latest.months[monthId];
          if (!latestMonth) return;
          // Rulla bara tillbaka om fältet inte redan skrivits över av en senare lyckad uppdatering
          if (latestMonth.billAmounts[billId] !== validatedAmount || latestMonth.billAmortization?.[billId] !== amort) {
            return;
          }
          const nextBillAmounts = { ...latestMonth.billAmounts };
          if (hadPrevAmount) nextBillAmounts[billId] = prevAmount;
          else delete nextBillAmounts[billId];
          const nextAmort = { ...(latestMonth.billAmortization || {}) };
          if (prevAmort !== undefined) nextAmort[billId] = prevAmort;
          else delete nextAmort[billId];
          const nextInterest = { ...(latestMonth.billInterest || {}) };
          if (prevInterest !== undefined) nextInterest[billId] = prevInterest;
          else delete nextInterest[billId];
          const nextFee = { ...(latestMonth.billFee || {}) };
          if (prevFee !== undefined) nextFee[billId] = prevFee;
          else delete nextFee[billId];

          const rolledMonth: MonthData = {
            ...latestMonth,
            billAmounts: nextBillAmounts,
            billAmortization: nextAmort,
            billInterest: nextInterest,
            billFee: nextFee
          };
          const rolledState: AppState = {
            ...latest,
            months: { ...latest.months, [monthId]: rolledMonth }
          };
          rolledMonth.lockSnapshot = hasActiveSharedLock(rolledMonth.handledPayments)
            ? createSharedMonthSnapshot(rolledState, monthId)
            : prevSnapshot;

          set({ state: rolledState });
        }
      );
      if (error) return;

      if (hasPartialLock && refreshedSnapshot) {
        const { error: snapErr } = await supabase.from('month_lock_snapshots').upsert(
          {
            household_id: householdId,
            month_id: monthId,
            snapshot_version: refreshedSnapshot.version,
            snapshot_data: refreshedSnapshot,
            locked_by: get().userId
          },
          { onConflict: 'household_id,month_id' }
        );
        if (snapErr && !isOptionalTableMissingError(snapErr)) {
          Sentry.captureException(new Error(snapErr.message || 'Failed to update partial lock snapshot'));
          toast.error('Månadsunderlaget kunde inte synkas till lås-snapshot. Försök igen.');
        }
      }
    }
  },

  createOnboardingPayments: async (payments) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return false; }
    
    const currentMonth = new Date().toISOString().slice(0, 7);
    const { householdId, state, isDemoMode } = get();
    if (!isDemoMode && !householdId) return false;

    const newBills = payments.map(p => ({
      id: crypto.randomUUID(),
      ...p,
      startMonth: currentMonth
    }));
    const insertedIds = new Set<string>(newBills.map(b => b.id));

    set({ state: { ...state, bills: [...state.bills, ...newBills] } });

    if (isDemoMode) {
      await get().updateSettings({
        showTopTotal: true,
        showSwishSummary: false,
        showTransferSummary: false
      });
      return true;
    }

    const { error } = await safeDb(
      supabase.from('bills').insert(newBills.map(b => ({
        household_id: householdId,
        id: b.id,
        name: b.name,
        account_id: b.accountId,
        default_amount: b.defaultAmount,
        start_month: b.startMonth ?? null,
        end_month: b.endMonth ?? null,
        interval: b.interval,
        warn_if_zero: b.warnIfZero,
        split_type: b.splitType,
        is_loan: b.isLoan,
        custom_months: b.customMonths
      }))),
      () => {
        const latest = get().state;
        set({ state: { ...latest, bills: latest.bills.filter(b => !insertedIds.has(b.id)) } });
      }
    );

    if (error) return false;

    await get().updateSettings({ 
      showTopTotal: true, 
      showSwishSummary: false, 
      showTransferSummary: false 
    });
    return true;
  },

  addBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return false; }
    const parseRes = safeParseBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return false;
    }
    const validBill = parseRes.data as BillDefinition;

    const { householdId, state } = get();
    set({ state: { ...state, bills: [...state.bills, validBill] } });
    if (get().isDemoMode) return true;
    if (householdId) {
      const { error } = await safeDb(
        supabase.from('bills').insert({ id: validBill.id, household_id: householdId, name: validBill.name, account_id: validBill.accountId, split_type: validBill.splitType, custom_split: validBill.customSplit ?? null, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_loan: validBill.isLoan, total_debt: validBill.totalDebt ?? null, fixed_fee: validBill.fixedFee, is_auto_transfer: validBill.isAutoTransfer || null, start_month: validBill.startMonth ?? null, end_month: validBill.endMonth ?? null }),
        () => {
          const latest = get().state;
          set({ state: { ...latest, bills: latest.bills.filter(b => b.id !== validBill.id) } });
        }
      );
      return !error;
    }
    return true;
  },

  removeBill: async (billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, state } = get();
    const prevBill = state.bills.find(b => b.id === billId);
    set({ state: { ...state, bills: state.bills.map(b => b.id === billId ? { ...b, isArchived: true } : b) } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(
        supabase.from('bills').update({ is_archived: true }).eq('id', billId).eq('household_id', householdId),
        () => {
          if (!prevBill) return;
          const latest = get().state;
          set({ state: { ...latest, bills: latest.bills.map(b => b.id === billId ? prevBill : b) } });
        }
      );
    }
  },

  updateBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return false; }
    const parseRes = safeParseBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return false;
    }
    const validBill = parseRes.data as BillDefinition;

    const { householdId, state } = get();
    const prevBill = state.bills.find(b => b.id === validBill.id);
    set({ state: { ...state, bills: state.bills.map(b => b.id === validBill.id ? validBill : b) } });
    if (get().isDemoMode) return true;
    if (householdId) {
      const { error } = await safeDb(
        supabase.from('bills').update({ name: validBill.name, account_id: validBill.accountId, split_type: validBill.splitType, custom_split: validBill.customSplit ?? null, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_loan: validBill.isLoan, total_debt: validBill.totalDebt ?? null, fixed_fee: validBill.fixedFee, is_auto_transfer: validBill.isAutoTransfer || null, start_month: validBill.startMonth ?? null, end_month: validBill.endMonth ?? null }).eq('id', validBill.id).eq('household_id', householdId),
        () => {
          if (!prevBill) return;
          const latest = get().state;
          set({ state: { ...latest, bills: latest.bills.map(b => b.id === validBill.id ? prevBill : b) } });
        }
      );
      return !error;
    }
    return true;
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
      await safeDb(
        supabase.from('accounts').insert({ id: validAcc.id, household_id: householdId, name: validAcc.name, type: validAcc.type, transfer_method: validAcc.transferMethod }),
        () => {
          const latest = get().state;
          set({ state: { ...latest, accounts: latest.accounts.filter(a => a.id !== validAcc.id) } });
        }
      );
    }
  },

  removeAccount: async (accountId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, state } = get();
    const prevAcc = state.accounts.find(a => a.id === accountId);
    set({ state: { ...state, accounts: state.accounts.filter(a => a.id !== accountId) } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(
        supabase.from('accounts').delete().eq('id', accountId).eq('household_id', householdId),
        () => {
          if (!prevAcc) return;
          const latest = get().state;
          if (!latest.accounts.some(a => a.id === accountId)) {
            set({ state: { ...latest, accounts: [...latest.accounts, prevAcc] } });
          }
        }
      );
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
    const prevAcc = state.accounts.find(a => a.id === validAcc.id);
    set({ state: { ...state, accounts: state.accounts.map(a => a.id === validAcc.id ? validAcc : a) } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(
        supabase.from('accounts').update({ name: validAcc.name, type: validAcc.type, transfer_method: validAcc.transferMethod }).eq('id', validAcc.id).eq('household_id', householdId),
        () => {
          if (!prevAcc) return;
          const latest = get().state;
          set({ state: { ...latest, accounts: latest.accounts.map(a => a.id === validAcc.id ? prevAcc : a) } });
        }
      );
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

    const currentMonthData = cloneMonthData(monthId, state.months[monthId]);
    const lockedAccounts = getLockedAccountIds(currentMonthData.handledPayments, state.accounts);

    const newAmounts: Record<string, number> = {};
    const newAmort: Record<string, number> = {};
    const newInterest: Record<string, number> = {};
    const newFee: Record<string, number> = {};

    state.bills.forEach(bill => {
      if (bill.isArchived || lockedAccounts.has(bill.accountId)) return;
      if (!isBillActiveInMonth(bill, monthId) || !isBillScheduledInMonth(bill, monthId)) return;
      // Kopiera inte 0 kr från föregående månad om räkningen varken var aktiv/schemalagd eller hade ett explicit belopp där
      if (
        !hasExplicitBillAmount(prevMonth, bill.id) &&
        (!isBillActiveInMonth(bill, prevMonthId, prevMonth) || !isBillScheduledInMonth(bill, prevMonthId))
      ) {
        return;
      }

      const amt = resolveBillAmount(bill, prevMonthId, prevMonth);
      const loan = bill.isLoan
        ? normalizeLoanBreakdown(amt, prevMonth.billAmortization?.[bill.id], bill.fixedFee)
        : { amount: amt, amortization: amt, fee: 0, interest: 0 };

      newAmounts[bill.id] = loan.amount;
      newAmort[bill.id] = loan.amortization;
      newInterest[bill.id] = loan.interest;
      newFee[bill.id] = loan.fee;
    });

    if (Object.keys(newAmounts).length === 0) return;

    const prevMonthBeforeCopy = state.months[monthId];
    set({
      state: {
        ...state,
        months: {
          ...state.months,
          [monthId]: {
            ...currentMonthData,
            billAmounts: { ...currentMonthData.billAmounts, ...newAmounts },
            billAmortization: { ...(currentMonthData.billAmortization || {}), ...newAmort },
            billInterest: { ...(currentMonthData.billInterest || {}), ...newInterest },
            billFee: { ...(currentMonthData.billFee || {}), ...newFee }
          }
        }
      }
    });

    if (get().isDemoMode) return;
    if (householdId) {
      const inserts = Object.keys(newAmounts).map(billId => ({
        household_id: householdId,
        month_id: monthId,
        bill_id: billId,
        amount: newAmounts[billId],
        amortization: newAmort[billId],
        interest: newInterest[billId],
        fee: newFee[billId]
      }));
      await safeDb(
        supabase.from('month_bill_amounts').upsert(inserts, { onConflict: 'household_id,month_id,bill_id' }),
        () => {
          const latest = get().state;
          const nextMonths = { ...latest.months };
          if (prevMonthBeforeCopy) nextMonths[monthId] = prevMonthBeforeCopy;
          else delete nextMonths[monthId];
          set({ state: { ...latest, months: nextMonths } });
        }
      );
    }
  },

  togglePaymentStatus: async (monthId, paymentId) => {
    const { householdId, userId, state } = get();
    const monthData = cloneMonthData(monthId, state.months[monthId]);
    const handled = monthData.handledPayments || {};
    const prevStatus = Boolean(handled[paymentId]);
    const newStatus = !prevStatus;
    const prevSnapshot = monthData.lockSnapshot;

    const nextHandled = { ...handled, [paymentId]: newStatus };
    const stillLocked = hasActiveSharedLock(nextHandled);
    // SE-107: Vid varje ny låsning (inkl. steg 2 efter partiell låsning) fångas en färsk månadssnapshot
    const nextSnapshot = stillLocked
      ? (newStatus || !prevSnapshot ? createSharedMonthSnapshot(state, monthId) : prevSnapshot)
      : undefined;

    const rollbackLockState = () => {
      const latest = get().state;
      const latestMonth = latest.months[monthId];
      if (!latestMonth) return;
      set({
        state: {
          ...latest,
          months: {
            ...latest.months,
            [monthId]: {
              ...latestMonth,
              handledPayments: { ...(latestMonth.handledPayments || {}), [paymentId]: prevStatus },
              lockSnapshot: prevSnapshot
            }
          }
        }
      });
    };

    set({
      state: {
        ...state,
        months: {
          ...state.months,
          [monthId]: {
            ...monthData,
            handledPayments: nextHandled,
            lockSnapshot: nextSnapshot
          }
        }
      }
    });
    
    if (get().isDemoMode) return;
    if (householdId) {
      const { error } = await safeDb(
        supabase.from('month_handled_payments').upsert({ household_id: householdId, month_id: monthId, payment_id: paymentId, is_handled: newStatus }, { onConflict: 'household_id,month_id,payment_id' }),
        rollbackLockState
      );
      if (error) return;

      // SE-107: Spara eller ta bort månadssnapshots vid låsning / fullständig upplåsning
      if (stillLocked && nextSnapshot && (newStatus || !prevSnapshot)) {
        const { error: snapErr } = await supabase.from('month_lock_snapshots').upsert(
          {
            household_id: householdId,
            month_id: monthId,
            snapshot_version: nextSnapshot.version,
            snapshot_data: nextSnapshot,
            locked_by: userId
          },
          { onConflict: 'household_id,month_id' }
        );
        if (snapErr && !isOptionalTableMissingError(snapErr)) {
          Sentry.captureException(new Error(snapErr.message || 'Failed to persist month_lock_snapshots'));
          toast.error('Kunde inte spara månadssnapshot. Låsningen rullades tillbaka.');
          rollbackLockState();
          await supabase.from('month_handled_payments').upsert({ household_id: householdId, month_id: monthId, payment_id: paymentId, is_handled: prevStatus }, { onConflict: 'household_id,month_id,payment_id' });
        }
      } else if (!stillLocked && prevSnapshot) {
        const { error: delErr } = await supabase
          .from('month_lock_snapshots')
          .delete()
          .eq('household_id', householdId)
          .eq('month_id', monthId);
        if (delErr && !isOptionalTableMissingError(delErr)) {
          Sentry.captureException(new Error(delErr.message || 'Failed to clear month_lock_snapshots'));
          toast.error('Kunde inte rensa månadssnapshot vid upplåsning. Försök igen.');
          rollbackLockState();
          await supabase.from('month_handled_payments').upsert({ household_id: householdId, month_id: monthId, payment_id: paymentId, is_handled: prevStatus }, { onConflict: 'household_id,month_id,payment_id' });
        }
      }
    }
  },

  confirmAnomaly: async (monthId, billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, state } = get();
    const monthData = cloneMonthData(monthId, state.months[monthId]);
    const prevConfirmed = monthData.confirmedAnomalies?.[billId];
    set({ state: { ...state, months: { ...state.months, [monthId]: { ...monthData, confirmedAnomalies: { ...(monthData.confirmedAnomalies||{}), [billId]: true } } } } });
    if (get().isDemoMode) return;
    if (householdId) {
      await safeDb(
        supabase.from('month_confirmed_anomalies').upsert({ household_id: householdId, month_id: monthId, bill_id: billId, is_confirmed: true }, { onConflict: 'household_id,month_id,bill_id' }),
        () => {
          const latest = get().state;
          const latestMonth = latest.months[monthId];
          if (!latestMonth) return;
          const nextAnoms = { ...(latestMonth.confirmedAnomalies || {}) };
          if (prevConfirmed !== undefined) nextAnoms[billId] = prevConfirmed;
          else delete nextAnoms[billId];
          set({ state: { ...latest, months: { ...latest.months, [monthId]: { ...latestMonth, confirmedAnomalies: nextAnoms } } } });
        }
      );
    }
  },

  unlockAccount: async (monthId, accountId) => {
    const { householdId, state } = get();
    const monthData = state.months[monthId];
    if (!monthData || !monthData.handledPayments) return;

    const unhandledPayments = getPaymentIdsToUnlock(monthData.handledPayments, accountId, state.accounts);
    if (unhandledPayments.length === 0) return;

    const prevHandled = { ...monthData.handledPayments };
    const prevSnapshot = monthData.lockSnapshot;
    const newHandled = { ...monthData.handledPayments };
    for (const paymentId of unhandledPayments) {
      newHandled[paymentId] = false;
    }

    const stillLocked = hasActiveSharedLock(newHandled);
    const nextSnapshot = stillLocked ? prevSnapshot : undefined;

    set({
      state: {
        ...state,
        months: {
          ...state.months,
          [monthId]: { ...monthData, handledPayments: newHandled, lockSnapshot: nextSnapshot }
        }
      }
    });

    if (get().isDemoMode) return;
    if (householdId) {
      const updates = unhandledPayments.map(pid => ({ household_id: householdId, month_id: monthId, payment_id: pid, is_handled: false }));
      const { error } = await safeDb(
        supabase.from('month_handled_payments').upsert(updates, { onConflict: 'household_id,month_id,payment_id' }),
        () => {
          const latest = get().state;
          const latestMonth = latest.months[monthId];
          if (!latestMonth) return;
          set({
            state: {
              ...latest,
              months: {
                ...latest.months,
                [monthId]: { ...latestMonth, handledPayments: prevHandled, lockSnapshot: prevSnapshot }
              }
            }
          });
        }
      );
      if (error) return;

      if (!stillLocked && prevSnapshot) {
        const { error: delErr } = await supabase
          .from('month_lock_snapshots')
          .delete()
          .eq('household_id', householdId)
          .eq('month_id', monthId);
        if (delErr && !isOptionalTableMissingError(delErr)) {
          Sentry.captureException(new Error(delErr.message || 'Failed to clear month_lock_snapshots on unlock'));
          toast.error('Kunde inte rensa månadssnapshot vid upplåsning. Försök igen.');
          const latest = get().state;
          const latestMonth = latest.months[monthId];
          if (latestMonth) {
            set({
              state: {
                ...latest,
                months: {
                  ...latest.months,
                  [monthId]: { ...latestMonth, handledPayments: prevHandled, lockSnapshot: prevSnapshot }
                }
              }
            });
          }
          const revertUpdates = unhandledPayments.map(pid => ({ household_id: householdId, month_id: monthId, payment_id: pid, is_handled: true }));
          await supabase.from('month_handled_payments').upsert(revertUpdates, { onConflict: 'household_id,month_id,payment_id' });
        }
      }
    }
  },

  updateSettings: async (settingsUpdates) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return false; }
    if (!settingsUpdates) return false;
    const { householdId, state } = get();
    const prevSettings = state.settings;
    set({ state: { ...state, settings: { ...state.settings, ...settingsUpdates } } });
    if (get().isDemoMode) return true;
    if (householdId) {
      const payload: Record<string, unknown> = { household_id: householdId };
      if (settingsUpdates.showSummary !== undefined) payload.show_summary = settingsUpdates.showSummary;
      if (settingsUpdates.showSwishSummary !== undefined) payload.show_swish_summary = settingsUpdates.showSwishSummary;
      if (settingsUpdates.showTransferSummary !== undefined) payload.show_transfer_summary = settingsUpdates.showTransferSummary;
      if (settingsUpdates.enableManagementButtons !== undefined) payload.enable_management_buttons = settingsUpdates.enableManagementButtons;
      if (settingsUpdates.reminderDay !== undefined) payload.reminder_day = settingsUpdates.reminderDay;
      if (settingsUpdates.showTopTotal !== undefined) payload.show_top_total = settingsUpdates.showTopTotal;
      if (settingsUpdates.showPrivateTopTotal !== undefined) payload.show_private_top_total = settingsUpdates.showPrivateTopTotal;
      
      const { error } = await safeDb(
        supabase.from('household_settings').upsert(payload, { onConflict: 'household_id' }),
        () => {
          const latest = get().state;
          set({ state: { ...latest, settings: prevSettings } });
        }
      );
      return !error;
    }
    return true;
  },

  toggleSharePrivateEconomy: async (share: boolean) => {
    const { userId, state, isDemoMode } = get();
    const activeUserId = isDemoMode ? (userId || 'demo_user_1') : userId;
    if (!activeUserId) return;
    
    const prevProfiles = state.householdProfiles;
    const profiles = state.householdProfiles || [];
    const updatedProfiles = profiles.map(p => p.id === activeUserId ? { ...p, share_private_economy: share } : p);
    set({ state: { ...state, householdProfiles: updatedProfiles } });
    
    if (isDemoMode) return;
    const rollback = () => {
      const latest = get().state;
      set({ state: { ...latest, householdProfiles: prevProfiles } });
    };
    const { error } = await supabase.rpc('toggle_share_private_economy', { share_status: share });
    if (error) {
      await safeDb(
        supabase.from('profiles').update({ share_private_economy: share }).eq('id', activeUserId),
        rollback
      );
    }
  },

  removeIncome: async (incomeId: string) => {
    if (!navigator.onLine) { toast.error('Du är offline.', { id: 'offline' }); return; }
    const { householdId, userId, state, isDemoMode } = get();
    if (!isDemoMode && (!householdId || !userId)) return;
    const removed = (state.incomes || []).find(i => i.id === incomeId);
    
    const newIncomes = (state.incomes || []).filter(i => i.id !== incomeId);
    set({ state: { ...state, incomes: newIncomes } });
    
    if (isDemoMode) return;
    
    await safeDb(
      supabase.from('user_incomes').delete().eq('id', incomeId).eq('household_id', householdId!).eq('user_id', userId!),
      () => {
        if (!removed) return;
        const latest = get().state;
        set({ state: { ...latest, incomes: [...(latest.incomes || []), removed] } });
      }
    );
  },

  updateProfileAccount: async (targetUserId: string, accountId: string | null) => {
    if (!navigator.onLine) { toast.error('Du är offline.', { id: 'offline' }); return; }
    const { state } = get();
    const prevProfiles = state.householdProfiles;

    const profiles = state.householdProfiles || [];
    const updatedProfiles = profiles.map(p => p.id === targetUserId ? { ...p, person_account_id: accountId || undefined } : p);
    set({ state: { ...state, householdProfiles: updatedProfiles } });

    if (get().isDemoMode) return;

    await safeDb(
      supabase.from('profiles').update({ person_account_id: accountId }).eq('id', targetUserId),
      () => {
        const latest = get().state;
        set({ state: { ...latest, householdProfiles: prevProfiles } });
      }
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

    const { householdId, userId, state, isDemoMode } = get();
    const activeUserId = isDemoMode ? (userId || 'demo_user_1') : userId;
    const pMonths = state.privateMonths || {};
    const mData = clonePrivateMonthData(monthId, pMonths[monthId]);

    if (activeUserId && isPrivateMonthLockedForUser(mData, activeUserId)) {
      toast.error('Din privata månad är låst. Lås upp månaden först.', { id: 'locked-private-month' });
      return;
    }
    
    const bill = state.privateBills?.find(b => b.id === billId);
    const loan = bill?.isLoan
      ? normalizeLoanBreakdown(validatedAmount, inputAmortization, bill.fixedFee)
      : { amount: validatedAmount, amortization: validatedAmount, fee: 0, interest: 0 };
    const amort = loan.amortization;
    const fee = loan.fee;
    const interest = loan.interest;

    const hadPrevAmount = Object.prototype.hasOwnProperty.call(mData.billAmounts, billId);
    const prevAmount = mData.billAmounts[billId];
    const prevAmort = mData.billAmortization?.[billId];
    const prevInterest = mData.billInterest?.[billId];
    const prevFee = mData.billFee?.[billId];

    set({ state: { ...state, privateMonths: { ...pMonths, [monthId]: { ...mData, 
      billAmounts: { ...mData.billAmounts, [billId]: validatedAmount },
      billAmortization: { ...(mData.billAmortization||{}), [billId]: amort },
      billInterest: { ...(mData.billInterest||{}), [billId]: interest },
      billFee: { ...(mData.billFee||{}), [billId]: fee }
    } } } });
    if (isDemoMode) return;
    if (householdId && userId) {
      await safeDb(
        supabase.from('private_month_amounts').upsert({ household_id: householdId, user_id: userId, month_id: monthId, bill_id: billId, amount: validatedAmount, amortization: amort, interest: interest, fee: fee }, { onConflict: 'household_id,user_id,month_id,bill_id' }),
        () => {
          const latest = get().state;
          const latestMonth = latest.privateMonths?.[monthId];
          if (!latestMonth) return;
          if (latestMonth.billAmounts[billId] !== validatedAmount || latestMonth.billAmortization?.[billId] !== amort) {
            return;
          }
          const nextBillAmounts = { ...latestMonth.billAmounts };
          if (hadPrevAmount) nextBillAmounts[billId] = prevAmount;
          else delete nextBillAmounts[billId];
          const nextAmort = { ...(latestMonth.billAmortization || {}) };
          if (prevAmort !== undefined) nextAmort[billId] = prevAmort;
          else delete nextAmort[billId];
          const nextInterest = { ...(latestMonth.billInterest || {}) };
          if (prevInterest !== undefined) nextInterest[billId] = prevInterest;
          else delete nextInterest[billId];
          const nextFee = { ...(latestMonth.billFee || {}) };
          if (prevFee !== undefined) nextFee[billId] = prevFee;
          else delete nextFee[billId];

          set({
            state: {
              ...latest,
              privateMonths: {
                ...(latest.privateMonths || {}),
                [monthId]: {
                  ...latestMonth,
                  billAmounts: nextBillAmounts,
                  billAmortization: nextAmort,
                  billInterest: nextInterest,
                  billFee: nextFee
                }
              }
            }
          });
        }
      );
    }
  },

  addPrivateBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return false; }
    const parseRes = safeParsePrivateBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return false;
    }
    const validBill = parseRes.data as PrivateBill;

    const { householdId, userId, state } = get();
    set({ state: { ...state, privateBills: [...(state.privateBills||[]), validBill] } });
    if (get().isDemoMode) return true;
    if (householdId && userId) {
      const { error } = await safeDb(
        supabase.from('private_bills').insert({ id: validBill.id, household_id: householdId, user_id: userId, name: validBill.name, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_shared: validBill.isShared, is_loan: validBill.isLoan, total_debt: validBill.totalDebt ?? null, fixed_fee: validBill.fixedFee, start_month: validBill.startMonth ?? null, end_month: validBill.endMonth ?? null }),
        () => {
          const latest = get().state;
          set({ state: { ...latest, privateBills: (latest.privateBills || []).filter(b => b.id !== validBill.id) } });
        }
      );
      return !error;
    }
    return true;
  },

  removePrivateBill: async (billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state } = get();
    const prevBill = (state.privateBills || []).find(b => b.id === billId);
    set({ state: { ...state, privateBills: (state.privateBills||[]).map(b => b.id === billId ? { ...b, isArchived: true } : b) } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(
        supabase.from('private_bills').update({ is_archived: true }).eq('id', billId).eq('household_id', householdId).eq('user_id', userId),
        () => {
          if (!prevBill) return;
          const latest = get().state;
          set({ state: { ...latest, privateBills: (latest.privateBills || []).map(b => b.id === billId ? prevBill : b) } });
        }
      );
    }
  },

  updatePrivateBill: async (bill) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return false; }
    const parseRes = safeParsePrivateBill(bill);
    if (!parseRes.success) {
      toast.error(parseRes.error.issues[0].message);
      return false;
    }
    const validBill = parseRes.data as PrivateBill;

    const { householdId, userId, state } = get();
    const prevBill = (state.privateBills || []).find(b => b.id === validBill.id);
    set({ state: { ...state, privateBills: (state.privateBills||[]).map(b => b.id === validBill.id ? validBill : b) } });
    if (get().isDemoMode) return true;
    if (householdId && userId) {
      const { error } = await safeDb(
        supabase.from('private_bills').update({ name: validBill.name, default_amount: validBill.defaultAmount, interval: validBill.interval, custom_months: validBill.customMonths || [], warn_if_zero: validBill.warnIfZero, is_shared: validBill.isShared, is_loan: validBill.isLoan, total_debt: validBill.totalDebt ?? null, fixed_fee: validBill.fixedFee, start_month: validBill.startMonth ?? null, end_month: validBill.endMonth ?? null }).eq('id', validBill.id).eq('household_id', householdId).eq('user_id', userId),
        () => {
          if (!prevBill) return;
          const latest = get().state;
          set({ state: { ...latest, privateBills: (latest.privateBills || []).map(b => b.id === validBill.id ? prevBill : b) } });
        }
      );
      return !error;
    }
    return true;
  },

  copyPrivateFromPreviousMonth: async (monthId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state, isDemoMode } = get();
    const activeUserId = isDemoMode ? (userId || 'demo_user_1') : userId;
    if (!activeUserId) return;
    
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

    const currentMonthData = clonePrivateMonthData(monthId, state.privateMonths?.[monthId]);
    if (isPrivateMonthLockedForUser(currentMonthData, activeUserId)) return;

    const newAmounts: Record<string, number> = {};
    const newAmort: Record<string, number> = {};
    const newInterest: Record<string, number> = {};
    const newFee: Record<string, number> = {};

    (state.privateBills || []).forEach(bill => {
      if (bill.userId !== activeUserId || bill.isArchived) return;
      if (!isBillActiveInMonth(bill, monthId) || !isBillScheduledInMonth(bill, monthId)) return;
      if (
        !hasExplicitBillAmount(prevMonth, bill.id) &&
        (!isBillActiveInMonth(bill, prevMonthId, prevMonth) || !isBillScheduledInMonth(bill, prevMonthId))
      ) {
        return;
      }

      const amt = resolveBillAmount(bill, prevMonthId, prevMonth);
      const loan = bill.isLoan
        ? normalizeLoanBreakdown(amt, prevMonth.billAmortization?.[bill.id], bill.fixedFee)
        : { amount: amt, amortization: amt, fee: 0, interest: 0 };

      newAmounts[bill.id] = loan.amount;
      newAmort[bill.id] = loan.amortization;
      newInterest[bill.id] = loan.interest;
      newFee[bill.id] = loan.fee;
    });

    if (Object.keys(newAmounts).length === 0) return;

    const prevPrivateMonthBeforeCopy = state.privateMonths?.[monthId];
    set({
      state: {
        ...state,
        privateMonths: {
          ...(state.privateMonths || {}),
          [monthId]: {
            ...currentMonthData,
            billAmounts: { ...currentMonthData.billAmounts, ...newAmounts },
            billAmortization: { ...(currentMonthData.billAmortization || {}), ...newAmort },
            billInterest: { ...(currentMonthData.billInterest || {}), ...newInterest },
            billFee: { ...(currentMonthData.billFee || {}), ...newFee }
          }
        }
      }
    });

    if (isDemoMode) return;
    if (householdId && userId) {
      const inserts = Object.keys(newAmounts).map(billId => ({
        household_id: householdId,
        user_id: userId,
        month_id: monthId,
        bill_id: billId,
        amount: newAmounts[billId],
        amortization: newAmort[billId],
        interest: newInterest[billId],
        fee: newFee[billId]
      }));
      await safeDb(
        supabase.from('private_month_amounts').upsert(inserts, { onConflict: 'household_id,user_id,month_id,bill_id' }),
        () => {
          const latest = get().state;
          const nextPM = { ...(latest.privateMonths || {}) };
          if (prevPrivateMonthBeforeCopy) nextPM[monthId] = prevPrivateMonthBeforeCopy;
          else delete nextPM[monthId];
          set({ state: { ...latest, privateMonths: nextPM } });
        }
      );
    }
  },

  confirmPrivateAnomaly: async (monthId, billId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state } = get();
    const pMonths = state.privateMonths || {};
    const mData = clonePrivateMonthData(monthId, pMonths[monthId]);
    const prevConfirmed = mData.confirmedAnomalies?.[billId];
    set({ state: { ...state, privateMonths: { ...pMonths, [monthId]: { ...mData, confirmedAnomalies: { ...(mData.confirmedAnomalies||{}), [billId]: true } } } } });
    if (get().isDemoMode) return;
    if (householdId && userId) {
      await safeDb(
        supabase.from('private_month_anomalies').upsert({ household_id: householdId, user_id: userId, month_id: monthId, bill_id: billId, is_confirmed: true }, { onConflict: 'household_id,user_id,month_id,bill_id' }),
        () => {
          const latest = get().state;
          const latestPM = latest.privateMonths?.[monthId];
          if (!latestPM) return;
          const nextAnoms = { ...(latestPM.confirmedAnomalies || {}) };
          if (prevConfirmed !== undefined) nextAnoms[billId] = prevConfirmed;
          else delete nextAnoms[billId];
          set({ state: { ...latest, privateMonths: { ...(latest.privateMonths || {}), [monthId]: { ...latestPM, confirmedAnomalies: nextAnoms } } } });
        }
      );
    }
  },

  togglePrivateLock: async (monthId) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return; }
    const { householdId, userId, state, isDemoMode } = get();
    const activeUserId = isDemoMode ? (userId || 'demo_user_1') : userId;
    if (!activeUserId) return;

    const pMonths = state.privateMonths || {};
    const mData = clonePrivateMonthData(monthId, pMonths[monthId]);
    const prevStatus = isPrivateMonthLockedForUser(mData, activeUserId);
    const newStatus = !prevStatus;
    const prevLockedByUser = mData.lockedByUser ? { ...mData.lockedByUser } : undefined;
    const prevSnapshotsByUser = mData.lockSnapshotsByUser ? { ...mData.lockSnapshotsByUser } : undefined;
    const prevIsLocked = mData.isLocked;

    const nextLockedByUser = { ...(mData.lockedByUser || {}), [activeUserId]: newStatus };
    const nextSnapshotsByUser = { ...(mData.lockSnapshotsByUser || {}) };
    const createdSnapshot = newStatus ? createPrivateMonthSnapshot(state, monthId, activeUserId) : undefined;
    if (newStatus && createdSnapshot) {
      nextSnapshotsByUser[activeUserId] = createdSnapshot;
    } else {
      delete nextSnapshotsByUser[activeUserId];
    }

    set({
      state: {
        ...state,
        privateMonths: {
          ...pMonths,
          [monthId]: {
            ...mData,
            isLocked: newStatus,
            lockedByUser: nextLockedByUser,
            lockSnapshotsByUser: nextSnapshotsByUser
          }
        }
      }
    });
    if (isDemoMode) return;
    if (householdId && userId) {
      const rollbackPrivateLock = () => {
        const latest = get().state;
        const latestPM = latest.privateMonths?.[monthId];
        if (!latestPM) return;
        set({
          state: {
            ...latest,
            privateMonths: {
              ...(latest.privateMonths || {}),
              [monthId]: {
                ...latestPM,
                isLocked: prevIsLocked,
                lockedByUser: prevLockedByUser,
                lockSnapshotsByUser: prevSnapshotsByUser
              }
            }
          }
        });
      };

      const { error } = await safeDb(
        supabase.from('private_month_locks').upsert({ household_id: householdId, user_id: userId, month_id: monthId, is_locked: newStatus }, { onConflict: 'household_id,user_id,month_id' }),
        rollbackPrivateLock
      );
      if (error) return;

      // SE-107: Spara eller rensa privat månadssnapshot vid låsning / upplåsning
      if (newStatus && createdSnapshot) {
        const { error: snapErr } = await supabase.from('private_month_lock_snapshots').upsert(
          {
            household_id: householdId,
            user_id: userId,
            month_id: monthId,
            snapshot_version: createdSnapshot.version,
            snapshot_data: createdSnapshot
          },
          { onConflict: 'household_id,user_id,month_id' }
        );
        if (snapErr && !isOptionalTableMissingError(snapErr)) {
          Sentry.captureException(new Error(snapErr.message || 'Failed to persist private_month_lock_snapshots'));
          toast.error('Kunde inte spara privat månadssnapshot. Låsningen rullades tillbaka.');
          rollbackPrivateLock();
          await supabase.from('private_month_locks').upsert({ household_id: householdId, user_id: userId, month_id: monthId, is_locked: prevStatus }, { onConflict: 'household_id,user_id,month_id' });
        }
      } else if (!newStatus) {
        const { error: delErr } = await supabase
          .from('private_month_lock_snapshots')
          .delete()
          .eq('household_id', householdId)
          .eq('user_id', userId)
          .eq('month_id', monthId);
        if (delErr && !isOptionalTableMissingError(delErr)) {
          Sentry.captureException(new Error(delErr.message || 'Failed to clear private_month_lock_snapshots'));
          toast.error('Kunde inte rensa privat månadssnapshot vid upplåsning. Försök igen.');
          rollbackPrivateLock();
          await supabase.from('private_month_locks').upsert({ household_id: householdId, user_id: userId, month_id: monthId, is_locked: prevStatus }, { onConflict: 'household_id,user_id,month_id' });
        }
      }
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
      set({ state: real, isDemoMode: false, realState: null, isAuthModalOpen: false });
    } else {
      set({ isDemoMode: false, isAuthModalOpen: false });
    }
  },

  saveIncome: async (income: { id?: string; userId?: string; name: string; amount: number; type: 'fixed' | 'variable'; payDate?: string; includeInProportionalSplit?: boolean }) => {
    if (!navigator.onLine) { toast.error('Du är offline. Ändringen sparades inte.', { id: 'offline' }); return false; }
    const { householdId, userId, state, isDemoMode } = get();
    const activeUserId = isDemoMode ? (userId || 'demo_user_1') : userId;
    if (!isDemoMode && (!householdId || !activeUserId)) return false;
    if (!activeUserId) return false;

    const householdMemberIds = new Set((state.householdProfiles || []).map(p => p.id));
    const targetUserId = income.userId && (income.userId === activeUserId || householdMemberIds.has(income.userId))
      ? income.userId
      : activeUserId;

    const incomeId = income.id || crypto.randomUUID();
    const newIncome: Income = {
      id: incomeId,
      userId: targetUserId,
      name: income.name,
      amount: income.amount,
      type: income.type,
      payDate: income.payDate,
      includeInProportionalSplit: income.includeInProportionalSplit !== false
    };

    const existing = state.incomes || [];
    const idx = existing.findIndex(i => i.id === incomeId);
    const prevIncome = idx >= 0 ? existing[idx] : undefined;
    const newList = [...existing];
    if (idx >= 0) {
      newList[idx] = newIncome;
    } else {
      newList.push(newIncome);
    }
    set({ state: { ...state, incomes: newList } });

    if (isDemoMode) return true;

    const { error } = await safeDb(
      supabase.from('user_incomes').upsert({
        id: incomeId,
        household_id: householdId,
        user_id: targetUserId,
        name: income.name,
        amount: income.amount,
        type: income.type,
        pay_date: income.payDate || null,
        include_in_proportional_split: income.includeInProportionalSplit !== false
      }, { onConflict: 'id' }),
      () => {
        const latest = get().state;
        const curr = latest.incomes || [];
        if (prevIncome) {
          set({ state: { ...latest, incomes: curr.map(i => i.id === incomeId ? prevIncome : i) } });
        } else {
          set({ state: { ...latest, incomes: curr.filter(i => i.id !== incomeId) } });
        }
      }
    );
    return !error;
  },


}));

export { calculateMonth, calculatePersonMonthlySummary } from './engine/calculator';
export { resolveSharedMonthCalculation, resolvePersonSummaryWithSnapshot } from './engine/snapshots';

