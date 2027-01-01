import type { AppState, CalculationResult, SwishTransfer } from '../types';
import {
  allocateBillSharesOre,
  fromOre,
  resolveBillAmount,
  resolvePersonIncomes,
  resolveUserMonthlyIncome,
  sortByIdAsc,
  toOre
} from './rules';

export interface PersonMonthlySummary {
  totalIncome: number;
  sharedExpense: number;
  privateExpense: number;
  totalExpense: number;
  leftover: number;
}

export function calculateMonth(state: AppState, monthId: string): CalculationResult {
  const monthData = state.months[monthId];
  const accounts = state.accounts;
  const sharedAccounts = accounts.filter(a => a.type === 'shared');
  const personAccounts = sortByIdAsc(accounts.filter(a => a.type === 'person'));
  const accountsById = new Map(accounts.map(a => [a.id, a]));

  const balancesOre: Record<string, number> = {};
  const transfersToSharedOre: Record<string, Record<string, number>> = {};

  for (const p of personAccounts) {
    balancesOre[p.id] = 0;
    transfersToSharedOre[p.id] = {};
    for (const s of sharedAccounts) {
      transfersToSharedOre[p.id][s.id] = 0;
    }
  }

  const { personIncomes, totalHouseholdIncome } = resolvePersonIncomes(state, monthId, true);

  for (const bill of state.bills) {
    const billAccount = accountsById.get(bill.accountId);
    if (!billAccount) continue;

    const amountOre = toOre(resolveBillAmount(bill, monthId, monthData));
    const liabilitiesOre = allocateBillSharesOre(
      amountOre,
      bill,
      personAccounts,
      personIncomes,
      totalHouseholdIncome
    );

    if (billAccount.type === 'shared') {
      if (bill.isAutoTransfer === 'all' || bill.isAutoTransfer === 'true') {
        continue;
      }

      for (const p of personAccounts) {
        transfersToSharedOre[p.id][billAccount.id] += liabilitiesOre[p.id];
        if (bill.isAutoTransfer === p.id) {
          transfersToSharedOre[p.id][billAccount.id] -= amountOre;
        }
      }
    } else {
      balancesOre[billAccount.id] += amountOre;
      for (const p of personAccounts) {
        balancesOre[p.id] -= liabilitiesOre[p.id];
      }
    }
  }

  const transfersToShared: Record<string, Record<string, number>> = {};
  for (const p of personAccounts) {
    transfersToShared[p.id] = {};
    for (const s of sharedAccounts) {
      transfersToShared[p.id][s.id] = fromOre(transfersToSharedOre[p.id][s.id]);
    }
  }

  const debtors = personAccounts
    .map(p => ({ id: p.id, amountOre: -balancesOre[p.id] }))
    .sort((a, b) => b.amountOre - a.amountOre);

  const creditors = personAccounts
    .map(p => ({ id: p.id, amountOre: balancesOre[p.id] }))
    .sort((a, b) => b.amountOre - a.amountOre);

  const swishes: SwishTransfer[] = [];
  for (const creditor of creditors) {
    let needed = creditor.amountOre;
    if (needed <= 0) break;
    for (const debtor of debtors) {
      if (debtor.amountOre === 0) continue;
      const transferOre = Math.min(debtor.amountOre, needed);
      swishes.push({
        fromId: debtor.id,
        toId: creditor.id,
        amount: fromOre(transferOre)
      });
      debtor.amountOre -= transferOre;
      needed -= transferOre;
      if (needed === 0) break;
    }
  }

  return { transfersToShared, swishes };
}

export function calculatePersonMonthlySummary(
  state: AppState,
  monthId: string,
  userId: string
): PersonMonthlySummary | null {
  const myProfile = state.householdProfiles?.find(p => p.id === userId);
  const selectedAccountId = myProfile?.person_account_id;
  const accounts = state.accounts;
  const personAccounts = sortByIdAsc(accounts.filter(a => a.type === 'person'));

  if (!selectedAccountId || !personAccounts.some(a => a.id === selectedAccountId)) {
    return null;
  }

  const accountsById = new Map(accounts.map(a => [a.id, a]));
  const totalIncomeOre = toOre(resolveUserMonthlyIncome(state, userId, monthId, false));
  const { personIncomes, totalHouseholdIncome } = resolvePersonIncomes(state, monthId, true);

  const monthData = state.months[monthId];
  let sharedExpenseOre = 0;
  for (const bill of state.bills) {
    if (!accountsById.has(bill.accountId)) continue;
    const amountOre = toOre(resolveBillAmount(bill, monthId, monthData));
    const sharesOre = allocateBillSharesOre(
      amountOre,
      bill,
      personAccounts,
      personIncomes,
      totalHouseholdIncome
    );
    sharedExpenseOre += sharesOre[selectedAccountId];
  }

  const privateMonthData = state.privateMonths?.[monthId];
  let privateExpenseOre = 0;
  if (state.privateBills) {
    for (const pBill of state.privateBills) {
      if (pBill.userId !== userId) continue;
      privateExpenseOre += toOre(resolveBillAmount(pBill, monthId, privateMonthData));
    }
  }

  const totalExpenseOre = sharedExpenseOre + privateExpenseOre;
  const leftoverOre = totalIncomeOre - totalExpenseOre;

  return {
    totalIncome: fromOre(totalIncomeOre),
    sharedExpense: fromOre(sharedExpenseOre),
    privateExpense: fromOre(privateExpenseOre),
    totalExpense: fromOre(totalExpenseOre),
    leftover: fromOre(leftoverOre)
  };
}
