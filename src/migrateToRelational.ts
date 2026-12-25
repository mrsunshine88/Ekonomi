import { supabase } from './supabase';
import type { AppState } from './types';
import { remapPaymentId } from './engine/paymentIds';
import { normalizeLoanBreakdown } from './engine/rules';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function runRelationalMigration(householdId: string, userId: string): Promise<void> {
  // 1. Läs gammal state
  const { data: household, error: fetchErr } = await supabase
    .from('households')
    .select('state_json')
    .eq('id', householdId)
    .single();

  if (fetchErr) {
    throw new Error(`Migration fetch failed: ${fetchErr.message}`);
  }
  if (!household || !household.state_json) return;

  const state = household.state_json as AppState;
  const idMap = new Map<string, string>();

  const getUuid = (oldId: string): string => {
    if (!oldId) return crypto.randomUUID();
    if (UUID_REGEX.test(oldId)) {
      return oldId;
    }
    if (!idMap.has(oldId)) {
      idMap.set(oldId, crypto.randomUUID());
    }
    return idMap.get(oldId)!;
  };

  const knownAccountIds = (state.accounts || []).map(a => a.id);
  const knownAccountIdSet = new Set(knownAccountIds);

  // Förregistrera alla konto-ID:n så att split_type, custom_split, is_auto_transfer och payment_id remappas deterministiskt
  for (const accId of knownAccountIds) {
    getUuid(accId);
  }

  // 2. Mappa och infoga Konton
  if (state.accounts && state.accounts.length > 0) {
    const accountsToInsert = state.accounts.map(a => ({
      id: getUuid(a.id),
      household_id: householdId,
      name: a.name,
      type: a.type,
      transfer_method: a.transferMethod || null
    }));
    const { error } = await supabase.from('accounts').upsert(accountsToInsert, { onConflict: 'id' });
    if (error) throw new Error(`Accounts migration failed: ${error.message}`);
  }

  // 3. Mappa och infoga Gemensamma Räkningar (bevara ALLA fält + remappa konto-referenser)
  const billById = new Map((state.bills || []).map(b => [b.id, b]));
  if (state.bills && state.bills.length > 0) {
    const billsToInsert = state.bills.map(b => {
      const remappedSplitType = knownAccountIdSet.has(b.splitType) ? getUuid(b.splitType) : b.splitType;
      let remappedCustomSplit: Record<string, number> | undefined;
      if (b.customSplit) {
        remappedCustomSplit = {};
        for (const [accId, pct] of Object.entries(b.customSplit)) {
          const targetKey = knownAccountIdSet.has(accId) ? getUuid(accId) : accId;
          remappedCustomSplit[targetKey] = pct;
        }
      }
      const remappedAutoTransfer =
        b.isAutoTransfer && knownAccountIdSet.has(b.isAutoTransfer)
          ? getUuid(b.isAutoTransfer)
          : b.isAutoTransfer || null;

      return {
        id: getUuid(b.id),
        household_id: householdId,
        name: b.name,
        account_id: getUuid(b.accountId),
        split_type: remappedSplitType,
        custom_split: remappedCustomSplit ?? null,
        default_amount: b.defaultAmount || 0,
        interval: b.interval || 'all',
        custom_months: b.customMonths || [],
        warn_if_zero: b.warnIfZero || false,
        is_loan: b.isLoan || false,
        total_debt: b.totalDebt ?? null,
        fixed_fee: b.fixedFee ?? 0,
        is_archived: b.isArchived || false,
        is_auto_transfer: remappedAutoTransfer,
        start_month: b.startMonth || null,
        end_month: b.endMonth || null
      };
    });
    const { error } = await supabase.from('bills').upsert(billsToInsert, { onConflict: 'id' });
    if (error) throw new Error(`Bills migration failed: ${error.message}`);
  }

  // 4. Mappa Månadsdata (Gemensam)
  if (state.months) {
    for (const [monthId, mData] of Object.entries(state.months)) {
      if (mData.billAmounts) {
        const amounts = Object.entries(mData.billAmounts)
          .filter(([billId]) => billById.has(billId))
          .map(([billId, amt]) => {
            const bill = billById.get(billId)!;
            const loan = bill.isLoan
              ? normalizeLoanBreakdown(Number(amt), mData.billAmortization?.[billId], bill.fixedFee)
              : { amount: Number(amt), amortization: Number(amt), fee: 0, interest: 0 };
            return {
              household_id: householdId,
              month_id: monthId,
              bill_id: getUuid(billId),
              amount: loan.amount,
              amortization: loan.amortization,
              interest: loan.interest,
              fee: loan.fee
            };
          });
        if (amounts.length > 0) {
          const { error } = await supabase
            .from('month_bill_amounts')
            .upsert(amounts, { onConflict: 'household_id,month_id,bill_id' });
          if (error) throw new Error(`month_bill_amounts migration failed: ${error.message}`);
        }
      }
      if (mData.handledPayments) {
        const payments = Object.entries(mData.handledPayments).map(([paymentId, handled]) => ({
          household_id: householdId,
          month_id: monthId,
          payment_id: remapPaymentId(paymentId, idMap, knownAccountIds),
          is_handled: Boolean(handled)
        }));
        if (payments.length > 0) {
          const { error } = await supabase
            .from('month_handled_payments')
            .upsert(payments, { onConflict: 'household_id,month_id,payment_id' });
          if (error) throw new Error(`month_handled_payments migration failed: ${error.message}`);
        }
      }
      if (mData.confirmedAnomalies) {
        const anoms = Object.entries(mData.confirmedAnomalies)
          .filter(([billId]) => billById.has(billId))
          .map(([billId, conf]) => ({
            household_id: householdId,
            month_id: monthId,
            bill_id: getUuid(billId),
            is_confirmed: Boolean(conf)
          }));
        if (anoms.length > 0) {
          const { error } = await supabase
            .from('month_confirmed_anomalies')
            .upsert(anoms, { onConflict: 'household_id,month_id,bill_id' });
          if (error) throw new Error(`month_confirmed_anomalies migration failed: ${error.message}`);
        }
      }
    }
  }

  // 5. Privata Räkningar (bevara ALLA fält och verklig ägare)
  const privateBillById = new Map((state.privateBills || []).map(b => [b.id, b]));
  if (state.privateBills && state.privateBills.length > 0) {
    const pBills = state.privateBills.map(b => ({
      id: getUuid(b.id),
      household_id: householdId,
      user_id: b.userId,
      name: b.name,
      default_amount: b.defaultAmount || 0,
      interval: b.interval || 'all',
      custom_months: b.customMonths || [],
      warn_if_zero: b.warnIfZero || false,
      is_shared: b.isShared || false,
      is_loan: b.isLoan || false,
      total_debt: b.totalDebt ?? null,
      fixed_fee: b.fixedFee ?? 0,
      is_archived: b.isArchived || false,
      start_month: b.startMonth || null,
      end_month: b.endMonth || null
    }));
    const { error } = await supabase.from('private_bills').upsert(pBills, { onConflict: 'id' });
    if (error) throw new Error(`Private bills migration failed: ${error.message}`);
  }

  // 6. Privat Månadsdata (tillskriv varje rad räkningens verkliga ägare!)
  if (state.privateMonths) {
    for (const [monthId, mData] of Object.entries(state.privateMonths)) {
      if (mData.billAmounts) {
        const amounts = Object.entries(mData.billAmounts)
          .filter(([billId]) => privateBillById.has(billId))
          .map(([billId, amt]) => {
            const pBill = privateBillById.get(billId)!;
            const loan = pBill.isLoan
              ? normalizeLoanBreakdown(Number(amt), mData.billAmortization?.[billId], pBill.fixedFee)
              : { amount: Number(amt), amortization: Number(amt), fee: 0, interest: 0 };
            return {
              household_id: householdId,
              user_id: pBill.userId,
              month_id: monthId,
              bill_id: getUuid(billId),
              amount: loan.amount,
              amortization: loan.amortization,
              interest: loan.interest,
              fee: loan.fee
            };
          });
        if (amounts.length > 0) {
          const { error } = await supabase
            .from('private_month_amounts')
            .upsert(amounts, { onConflict: 'household_id,user_id,month_id,bill_id' });
          if (error) throw new Error(`private_month_amounts migration failed: ${error.message}`);
        }
      }

      if (mData.lockedByUser && Object.keys(mData.lockedByUser).length > 0) {
        const locks = Object.entries(mData.lockedByUser).map(([uid, locked]) => ({
          household_id: householdId,
          user_id: uid,
          month_id: monthId,
          is_locked: Boolean(locked)
        }));
        const { error } = await supabase
          .from('private_month_locks')
          .upsert(locks, { onConflict: 'household_id,user_id,month_id' });
        if (error) throw new Error(`private_month_locks migration failed: ${error.message}`);
      } else if (mData.isLocked) {
        const { error } = await supabase
          .from('private_month_locks')
          .upsert(
            {
              household_id: householdId,
              user_id: userId,
              month_id: monthId,
              is_locked: true
            },
            { onConflict: 'household_id,user_id,month_id' }
          );
        if (error) throw new Error(`private_month_locks migration failed: ${error.message}`);
      }

      if (mData.confirmedAnomalies) {
        const anoms = Object.entries(mData.confirmedAnomalies)
          .filter(([billId]) => privateBillById.has(billId))
          .map(([billId, conf]) => ({
            household_id: householdId,
            user_id: privateBillById.get(billId)!.userId,
            month_id: monthId,
            bill_id: getUuid(billId),
            is_confirmed: Boolean(conf)
          }));
        if (anoms.length > 0) {
          const { error } = await supabase
            .from('private_month_anomalies')
            .upsert(anoms, { onConflict: 'household_id,user_id,month_id,bill_id' });
          if (error) throw new Error(`private_month_anomalies migration failed: ${error.message}`);
        }
      }
    }
  }

  // 7. Inställningar (bevara samtliga fält)
  if (state.settings) {
    const { error } = await supabase.from('household_settings').upsert(
      {
        household_id: householdId,
        show_summary: state.settings.showSummary !== false,
        show_swish_summary: state.settings.showSwishSummary ?? true,
        show_transfer_summary: state.settings.showTransferSummary ?? true,
        enable_management_buttons: state.settings.enableManagementButtons !== false,
        reminder_day: state.settings.reminderDay ?? null,
        show_top_total: state.settings.showTopTotal ?? true,
        show_private_top_total: state.settings.showPrivateTopTotal ?? true
      },
      { onConflict: 'household_id' }
    );
    if (error) throw new Error(`household_settings migration failed: ${error.message}`);
  }
}
