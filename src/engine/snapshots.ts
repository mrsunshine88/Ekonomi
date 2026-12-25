import type {
  AppState,
  BillDefinition,
  CalculationResult,
  MonthData,
  PrivateBill,
  PrivateMonthData,
  PrivateMonthLockSnapshot,
  SharedMonthLockSnapshot
} from '../types';
import { calculateMonth, calculatePersonMonthlySummary, type PersonMonthlySummary } from './calculator';
import { fromOre, resolveBillAmount, toOre } from './rules';

export function isPrivateMonthLockedForUser(
  monthData: Pick<PrivateMonthData, 'isLocked' | 'lockedByUser'> | undefined,
  userId: string
): boolean {
  if (!monthData) return false;
  if (monthData.lockedByUser) {
    return Boolean(monthData.lockedByUser[userId]);
  }
  return Boolean(monthData.isLocked);
}

export function hasActiveSharedLock(handledPayments: Record<string, boolean> | undefined): boolean {
  if (!handledPayments) return false;
  return Object.values(handledPayments).some(v => v === true);
}

export function isLegacyLockedSharedMonth(
  monthData: Pick<MonthData, 'handledPayments' | 'lockSnapshot'> | undefined,
  isDemoMode = false
): boolean {
  if (isDemoMode || !monthData) return false;
  return hasActiveSharedLock(monthData.handledPayments) && !monthData.lockSnapshot;
}

export function isLegacyLockedPrivateMonth(
  monthData: Pick<PrivateMonthData, 'isLocked' | 'lockedByUser' | 'lockSnapshotsByUser'> | undefined,
  userId: string,
  isDemoMode = false
): boolean {
  if (isDemoMode || !monthData) return false;
  return isPrivateMonthLockedForUser(monthData, userId) && !monthData.lockSnapshotsByUser?.[userId];
}

export function createSharedMonthSnapshot(
  state: AppState,
  monthId: string,
  capturedAt = new Date().toISOString()
): SharedMonthLockSnapshot {
  const monthData = state.months[monthId];
  const validAccountIds = new Set(state.accounts.map(a => a.id));
  const billAmounts: Record<string, number> = {};
  let totalSharedOre = 0;

  for (const bill of state.bills) {
    if (!validAccountIds.has(bill.accountId)) continue;
    const amount = resolveBillAmount(bill, monthId, monthData);
    if (amount > 0) {
      billAmounts[bill.id] = amount;
      totalSharedOre += toOre(amount);
    }
  }

  const calculation = calculateMonth(state, monthId);
  const personSummaries: SharedMonthLockSnapshot['personSummaries'] = {};

  if (state.householdProfiles) {
    for (const profile of state.householdProfiles) {
      const summary = calculatePersonMonthlySummary(state, monthId, profile.id);
      if (summary) {
        personSummaries[profile.id] = {
          totalIncome: summary.totalIncome,
          sharedExpense: summary.sharedExpense
        };
      }
    }
  }

  return {
    version: 1,
    monthId,
    capturedAt,
    totalShared: fromOre(totalSharedOre),
    billAmounts,
    calculation,
    personSummaries
  };
}

export function createPrivateMonthSnapshot(
  state: AppState,
  monthId: string,
  userId: string,
  capturedAt = new Date().toISOString()
): PrivateMonthLockSnapshot {
  const monthData = state.privateMonths?.[monthId];
  const billAmounts: Record<string, number> = {};
  let totalOre = 0;

  if (state.privateBills) {
    for (const bill of state.privateBills) {
      if (bill.userId !== userId) continue;
      const amount = resolveBillAmount(bill, monthId, monthData);
      if (amount > 0) {
        billAmounts[bill.id] = amount;
        totalOre += toOre(amount);
      }
    }
  }

  return {
    version: 1,
    monthId,
    userId,
    capturedAt,
    billAmounts,
    totalPrivateCost: fromOre(totalOre)
  };
}

export function resolveSharedBillAmountWithSnapshot(
  bill: Pick<BillDefinition, 'id' | 'defaultAmount' | 'interval' | 'customMonths' | 'startMonth' | 'endMonth' | 'isArchived'>,
  monthId: string,
  monthData?: MonthData
): number {
  if (monthData?.lockSnapshot && hasActiveSharedLock(monthData.handledPayments)) {
    return monthData.lockSnapshot.billAmounts[bill.id] ?? 0;
  }
  return resolveBillAmount(bill, monthId, monthData);
}

export function resolvePrivateBillAmountWithSnapshot(
  bill: Pick<PrivateBill, 'id' | 'defaultAmount' | 'interval' | 'customMonths' | 'startMonth' | 'endMonth' | 'isArchived'>,
  monthId: string,
  monthData: PrivateMonthData | undefined,
  userId: string
): number {
  if (isPrivateMonthLockedForUser(monthData, userId)) {
    const snap = monthData!.lockSnapshotsByUser?.[userId];
    if (snap) {
      return snap.billAmounts[bill.id] ?? 0;
    }
  }
  return resolveBillAmount(bill, monthId, monthData);
}

export function resolveSharedMonthCalculation(
  state: AppState,
  monthId: string
): CalculationResult {
  const monthData = state.months[monthId];
  if (monthData?.lockSnapshot && hasActiveSharedLock(monthData.handledPayments)) {
    return monthData.lockSnapshot.calculation;
  }
  return calculateMonth(state, monthId);
}

export function resolvePersonSummaryWithSnapshot(
  state: AppState,
  monthId: string,
  userId: string
): PersonMonthlySummary | null {
  const monthData = state.months[monthId];
  const privateMonthData = state.privateMonths?.[monthId];

  const activeSharedSnapshot =
    monthData?.lockSnapshot && hasActiveSharedLock(monthData.handledPayments)
      ? monthData.lockSnapshot
      : undefined;
  const activePrivateSnapshot =
    isPrivateMonthLockedForUser(privateMonthData, userId)
      ? privateMonthData!.lockSnapshotsByUser?.[userId]
      : undefined;

  const live = calculatePersonMonthlySummary(state, monthId, userId);
  const frozenShared = activeSharedSnapshot?.personSummaries[userId];

  if (!live && !frozenShared) {
    return null;
  }

  const totalIncomeOre = toOre(frozenShared ? frozenShared.totalIncome : live!.totalIncome);
  const sharedExpenseOre = toOre(frozenShared ? frozenShared.sharedExpense : live!.sharedExpense);
  const privateExpenseOre = activePrivateSnapshot
    ? toOre(activePrivateSnapshot.totalPrivateCost)
    : toOre(live ? live.privateExpense : 0);

  const totalExpenseOre = sharedExpenseOre + privateExpenseOre;

  return {
    totalIncome: fromOre(totalIncomeOre),
    sharedExpense: fromOre(sharedExpenseOre),
    privateExpense: fromOre(privateExpenseOre),
    totalExpense: fromOre(totalExpenseOre),
    leftover: fromOre(totalIncomeOre - totalExpenseOre)
  };
}
