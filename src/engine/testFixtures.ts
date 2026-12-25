import type { AppState } from '../types';

/**
 * Standard 2-person fixture from test_strategy_and_financial_matrix.md:
 * - Anna (user_anna -> acc_anna): 30 000 fixed + 6 000 variable (payDate 2026-03-25) + 5 000 excluded
 *   -> proportional income = 36 000 (60%), total income = 41 000
 * - Erik (user_erik -> acc_erik): 24 000 fixed
 *   -> proportional income = 24 000 (40%), total income = 24 000
 */
export function createBaseFixture(overrides?: Partial<AppState>): AppState {
  return {
    accounts: [
      { id: 'acc_shared', name: 'Huskonto', type: 'shared', transferMethod: 'transfer' },
      { id: 'acc_anna', name: 'Annas konto', type: 'person', transferMethod: 'swish' },
      { id: 'acc_erik', name: 'Eriks konto', type: 'person', transferMethod: 'swish' }
    ],
    householdProfiles: [
      { id: 'user_anna', email: 'anna@example.test', role: 'owner', person_account_id: 'acc_anna', share_private_economy: false },
      { id: 'user_erik', email: 'erik@example.test', role: 'member', person_account_id: 'acc_erik', share_private_economy: false }
    ],
    incomes: [
      { id: 'inc_anna_fixed', userId: 'user_anna', name: 'Lön Anna', amount: 30000, type: 'fixed', includeInProportionalSplit: true },
      { id: 'inc_anna_var', userId: 'user_anna', name: 'Bonus Anna', amount: 6000, type: 'variable', payDate: '2026-03-25', includeInProportionalSplit: true },
      { id: 'inc_anna_excl', userId: 'user_anna', name: 'Barnbidrag', amount: 5000, type: 'fixed', includeInProportionalSplit: false },
      { id: 'inc_erik_fixed', userId: 'user_erik', name: 'Lön Erik', amount: 24000, type: 'fixed', includeInProportionalSplit: true }
    ],
    bills: [],
    months: {
      '2026-04': { monthId: '2026-04', billAmounts: {}, handledPayments: {}, confirmedAnomalies: {} }
    },
    privateBills: [],
    privateMonths: {
      '2026-04': { monthId: '2026-04', billAmounts: {}, isLocked: false, confirmedAnomalies: {} }
    },
    settings: {
      showSummary: true,
      showSwishSummary: true,
      showTransferSummary: true,
      enableManagementButtons: true,
      showTopTotal: true,
      showPrivateTopTotal: true
    },
    ...overrides
  };
}
