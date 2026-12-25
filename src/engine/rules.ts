import type { Account, AppState, BillDefinition, PrivateBill } from '../types';

export interface LoanBreakdown {
  amount: number;
  amortization: number;
  fee: number;
  interest: number;
}

export interface LoanProgress {
  paidSoFar: number;
  remaining: number;
  progress: number;
}

export interface PersonIncomeSummary {
  personIncomes: Record<string, number>;
  totalHouseholdIncome: number;
}

export function toOre(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 100);
}

export function fromOre(ore: number): number {
  return ore === 0 ? 0 : ore / 100;
}

/**
 * SE-111: Normaliserar bills.is_auto_transfer från DB/UI så att historiska
 * strängvärden som 'false', 'none' eller blanksteg aldrig tolkas som aktivt autogiro.
 */
export function normalizeAutoTransfer(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === 'none') return undefined;
  return trimmed;
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1];
}

export function getBudgetMonthForPayDate(payDate?: string): string | null {
  if (!payDate) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(payDate.trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;

  if (month === 12) {
    return `${year + 1}-01`;
  }
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

export function isBillScheduledInMonth(
  bill: Pick<BillDefinition | PrivateBill, 'interval' | 'customMonths'>,
  monthId: string
): boolean {
  if (bill.interval === 'all') return true;
  const monthNumber = Number(monthId.split('-')[1]);
  if (bill.interval === 'odd') return monthNumber % 2 !== 0;
  if (bill.interval === 'even') return monthNumber % 2 === 0;
  return Array.isArray(bill.customMonths) && bill.customMonths.includes(monthNumber);
}

export function hasExplicitBillAmount(
  monthData: { billAmounts?: Record<string, number> } | undefined,
  billId: string
): boolean {
  return (
    monthData?.billAmounts !== undefined &&
    Object.prototype.hasOwnProperty.call(monthData.billAmounts, billId) &&
    monthData.billAmounts[billId] !== undefined
  );
}

export function isBillActiveInMonth(
  bill: Pick<BillDefinition | PrivateBill, 'id' | 'startMonth' | 'endMonth' | 'isArchived'>,
  monthId: string,
  monthData?: { billAmounts?: Record<string, number> }
): boolean {
  if (hasExplicitBillAmount(monthData, bill.id) && monthData!.billAmounts![bill.id] > 0) {
    return true;
  }
  if (bill.isArchived) return false;
  if (bill.startMonth && bill.startMonth > monthId) return false;
  if (bill.endMonth && bill.endMonth <= monthId) return false;
  return true;
}

export function resolveBillAmount(
  bill: Pick<BillDefinition | PrivateBill, 'id' | 'defaultAmount' | 'interval' | 'customMonths' | 'startMonth' | 'endMonth' | 'isArchived'>,
  monthId: string,
  monthData?: { billAmounts?: Record<string, number> }
): number {
  if (!isBillActiveInMonth(bill, monthId, monthData)) return 0;
  if (hasExplicitBillAmount(monthData, bill.id)) {
    return fromOre(toOre(monthData!.billAmounts![bill.id]));
  }
  return isBillScheduledInMonth(bill, monthId) ? fromOre(toOre(bill.defaultAmount)) : 0;
}

export function isBillMissingInMonth(
  bill: Pick<BillDefinition | PrivateBill, 'id' | 'defaultAmount' | 'interval' | 'customMonths' | 'startMonth' | 'endMonth' | 'isArchived' | 'warnIfZero'>,
  monthId: string,
  monthData?: { billAmounts?: Record<string, number> }
): boolean {
  if (!bill.warnIfZero || bill.isArchived) return false;
  if (bill.startMonth && bill.startMonth > monthId) return false;
  if (bill.endMonth && bill.endMonth <= monthId) return false;
  if (!isBillScheduledInMonth(bill, monthId)) return false;
  return resolveBillAmount(bill, monthId, monthData) === 0;
}

export function getBillPaidHistory(
  bill: Pick<BillDefinition | PrivateBill, 'id' | 'defaultAmount' | 'interval' | 'customMonths' | 'startMonth' | 'endMonth' | 'isArchived'>,
  currentMonth: string,
  monthsMap: Record<string, { billAmounts?: Record<string, number> }>
): number[] {
  const previousMonths = Object.keys(monthsMap)
    .filter(m => m < currentMonth)
    .sort();
  const history: number[] = [];
  for (const m of previousMonths) {
    const amt = resolveBillAmount(bill, m, monthsMap[m]);
    if (amt > 0) history.push(amt);
  }
  return history;
}

export function normalizeLoanBreakdown(
  amount: number,
  inputAmortization?: number | null,
  fixedFee?: number | null
): LoanBreakdown {
  const totalOre = toOre(amount);
  const rawAmortOre =
    inputAmortization === undefined || inputAmortization === null || Number.isNaN(inputAmortization)
      ? totalOre
      : toOre(inputAmortization);
  const amortOre = Math.min(totalOre, rawAmortOre);
  const rawFeeOre = toOre(fixedFee ?? 0);
  const feeOre = Math.min(rawFeeOre, totalOre - amortOre);
  const interestOre = totalOre - amortOre - feeOre;

  return {
    amount: fromOre(totalOre),
    amortization: fromOre(amortOre),
    fee: fromOre(feeOre),
    interest: fromOre(interestOre)
  };
}

export function calculateLoanProgress(paidSoFar: number, totalDebt: number): LoanProgress {
  const paidOre = toOre(paidSoFar);
  const debtOre = toOre(totalDebt);
  const remaining = fromOre(Math.max(0, debtOre - paidOre));
  const progress = debtOre === 0 ? 0 : Math.min(100, (paidOre / debtOre) * 100);
  return {
    paidSoFar: fromOre(paidOre),
    remaining,
    progress
  };
}

export function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function sortByIdAsc<T extends { id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => compareIds(a.id, b.id));
}

export function resolveUserMonthlyIncome(
  state: AppState,
  userId: string,
  monthId: string,
  proportionalOnly: boolean
): number {
  if (!state.incomes) return 0;
  const seenIds = new Set<string>();
  let totalOre = 0;

  for (const inc of state.incomes) {
    if (inc.userId !== userId) continue;
    if (seenIds.has(inc.id)) continue;
    seenIds.add(inc.id);

    if (proportionalOnly && inc.includeInProportionalSplit === false) continue;

    if (inc.type === 'fixed') {
      totalOre += toOre(inc.amount);
    } else if (getBudgetMonthForPayDate(inc.payDate) === monthId) {
      totalOre += toOre(inc.amount);
    }
  }

  return fromOre(totalOre);
}

export function resolvePersonIncomes(
  state: AppState,
  monthId: string,
  proportionalOnly = true
): PersonIncomeSummary {
  const personAccounts = sortByIdAsc(state.accounts.filter(a => a.type === 'person'));
  const personIncomes: Record<string, number> = {};
  let totalHouseholdOre = 0;

  for (const person of personAccounts) {
    const matchedUserIds = new Set<string>([person.id]);
    if (state.householdProfiles) {
      for (const profile of state.householdProfiles) {
        if (profile.person_account_id === person.id) {
          matchedUserIds.add(profile.id);
        }
      }
    }

    const seenIncomeIds = new Set<string>();
    let personOre = 0;

    if (state.incomes) {
      for (const inc of state.incomes) {
        if (!matchedUserIds.has(inc.userId)) continue;
        if (seenIncomeIds.has(inc.id)) continue;
        seenIncomeIds.add(inc.id);

        if (proportionalOnly && inc.includeInProportionalSplit === false) continue;

        if (inc.type === 'fixed') {
          personOre += toOre(inc.amount);
        } else if (getBudgetMonthForPayDate(inc.payDate) === monthId) {
          personOre += toOre(inc.amount);
        }
      }
    }

    personIncomes[person.id] = fromOre(personOre);
    totalHouseholdOre += personOre;
  }

  return {
    personIncomes,
    totalHouseholdIncome: fromOre(totalHouseholdOre)
  };
}

export function allocateOreByWeights(
  totalOre: number,
  entries: Array<{ id: string; weight: number }>
): Record<string, number> {
  const sorted = sortByIdAsc(entries);
  const result: Record<string, number> = {};
  for (const entry of sorted) {
    result[entry.id] = 0;
  }
  const safeOre = Math.max(0, totalOre);
  const totalWeight = sorted.reduce((sum, e) => sum + e.weight, 0);
  if (totalWeight <= 0) return result;

  const parts = sorted.map(e => {
    const exact = (safeOre * e.weight) / totalWeight;
    const floor = Math.floor(exact);
    return { id: e.id, floor, rem: exact - floor };
  });

  let allocated = 0;
  for (const part of parts) {
    result[part.id] = part.floor;
    allocated += part.floor;
  }

  const leftover = safeOre - allocated;
  const ranked = [...parts].reverse().sort((a, b) => b.rem - a.rem);
  for (let i = 0; i < leftover; i++) {
    result[ranked[i].id] += 1;
  }

  return result;
}

export function allocateBillSharesOre(
  totalOre: number,
  bill: Pick<BillDefinition, 'splitType' | 'customSplit'>,
  sortedPersonAccounts: Account[],
  personIncomes: Record<string, number>,
  totalHouseholdIncome: number
): Record<string, number> {
  const zeros: Record<string, number> = {};
  for (const p of sortedPersonAccounts) {
    zeros[p.id] = 0;
  }
  const safeOre = Math.max(0, totalOre);

  const equalFallback = () =>
    allocateOreByWeights(
      safeOre,
      sortedPersonAccounts.map(p => ({ id: p.id, weight: 1 }))
    );

  if (bill.splitType === 'custom') {
    const validEntries = sortedPersonAccounts
      .map(p => ({ id: p.id, weight: bill.customSplit?.[p.id] ?? 0 }))
      .filter(e => Number.isFinite(e.weight) && e.weight > 0);
    if (validEntries.length === 0) return equalFallback();
    return { ...zeros, ...allocateOreByWeights(safeOre, validEntries) };
  }

  if (bill.splitType === 'proportional') {
    if (totalHouseholdIncome <= 0) return equalFallback();
    return allocateOreByWeights(
      safeOre,
      sortedPersonAccounts.map(p => ({ id: p.id, weight: personIncomes[p.id] }))
    );
  }

  if (sortedPersonAccounts.some(p => p.id === bill.splitType)) {
    return { ...zeros, [bill.splitType]: safeOre };
  }

  // 'equal' and unknown/deleted splitType fall through to deterministic equal split
  return equalFallback();
}
