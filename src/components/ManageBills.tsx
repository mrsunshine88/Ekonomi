import { useState, useEffect } from 'react';
import type { Account, BillDefinition, PaymentInterval, PrivateBill, HouseholdImportRule } from '../types';
import { useStore } from '../store';
import { createPortal } from 'react-dom';
import { useAuth } from '../AuthContext';
import toast from 'react-hot-toast';
import * as xlsx from 'xlsx';
import BankImportModal from './BankImportModal';
import { parseBankAmount, parseBankData } from '../utils/bankParser';
import type { BankParseResult, ParsedBankRow } from '../utils/bankParser';
import { supabase } from '../supabase';
import PaywallModal from './PaywallModal';
import { normalizeLearningString } from '../utils/normalization';
import { trackFunnelEvent } from '../hooks/useFunnelTracker';
import { getLockedAccountIds, parsePaymentId, TOP_TOTAL_LOCK, TOP_TOTAL_ONLY_ACTION } from '../engine/paymentIds';
import { isPrivateMonthLockedForUser } from '../engine/snapshots';
import { normalizeAutoTransfer } from '../engine/rules';

type ManageTab = 'bills' | 'accounts' | 'locks' | 'general' | 'salary';

const getCurrentMonthStr = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

// SE-041: Always anchor to day 1 before advancing month to prevent Jan 31 -> Mar overflow
const getNextMonthStr = (): string => {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;
};

interface Props {
  readOnly?: boolean;
}

export default function ManageBills({ readOnly }: Props) {
  const { user: realUser, role } = useAuth();
  const isDemoMode = useStore(s => s.isDemoMode);
  const user = isDemoMode ? { id: 'demo_user_1', email: 'demo@smartekonomi.se' } : realUser;
  
  const state = useStore(s => s.state);
  const onAddBill = useStore(s => s.addBill);
  const onRemoveBill = useStore(s => s.removeBill);
  const onUpdateBill = useStore(s => s.updateBill);
  const onAddPrivateBill = useStore(s => s.addPrivateBill);
  const onRemovePrivateBill = useStore(s => s.removePrivateBill);
  const onUpdatePrivateBill = useStore(s => s.updatePrivateBill);
  const onAddAccount = useStore(s => s.addAccount);
  const onRemoveAccount = useStore(s => s.removeAccount);
  const onUnlockAccount = useStore(s => s.unlockAccount);
  const openAuthModal = useStore(s => s.openAuthModal);
  const onUpdateSettings = useStore(s => s.updateSettings);
  const onUnlockPrivateMonth = useStore(s => s.togglePrivateLock);
  const saveIncome = useStore(s => s.saveIncome);
  const removeIncome = useStore(s => s.removeIncome);
  const householdProfiles = useStore(s => s.state.householdProfiles) || [];
  const updateProfileAccount = useStore(s => s.updateProfileAccount);
  const personAccounts = state.accounts.filter(a => a.type === 'person');
  const [activeTab, setActiveTab] = useState<ManageTab>(() => {
    const saved = localStorage.getItem('settingsActiveTab');
    if (saved === 'bills' || saved === 'accounts' || saved === 'locks' || saved === 'general' || saved === 'salary') {
      return saved;
    }
    return 'bills';
  });

  const effectiveTab: ManageTab =
    role !== 'owner' && (activeTab === 'accounts' || activeTab === 'general')
      ? 'bills'
      : activeTab;

  useEffect(() => {
    localStorage.setItem('settingsActiveTab', effectiveTab);
  }, [effectiveTab]);
  
  // New/Edit Bill State
  const [editingBillId, setEditingBillId] = useState<string | null>(null);
  const [newBillScope, setNewBillScope] = useState<'shared' | 'private'>('shared');
  const [newBillName, setNewBillName] = useState('');
  const [newBillAccount, setNewBillAccount] = useState(state.accounts[0]?.id || '');
  const [newBillSplit, setNewBillSplit] = useState('equal');
  const [newBillDefault, setNewBillDefault] = useState('');
  const [newBillInterval, setNewBillInterval] = useState<PaymentInterval>('all');
  const [newBillCustomMonths, setNewBillCustomMonths] = useState<number[]>([]);
  const [newBillWarn, setNewBillWarn] = useState(false);
  const [startMonthOption, setStartMonthOption] = useState<'always' | 'current' | 'next' | 'custom'>('always');
  const [startMonthCustom, setStartMonthCustom] = useState('');
  const [endMonthOption, setEndMonthOption] = useState<'never' | 'current' | 'next' | 'custom'>('never');
  const [endMonthCustom, setEndMonthCustom] = useState('');
  const [billToStop, setBillToStop] = useState<{ id: string, type: 'shared' | 'private', name: string } | null>(null);
  const [stopMonthOption, setStopMonthOption] = useState<'current' | 'next' | 'custom'>('current');
  const [stopCustomMonth, setStopCustomMonth] = useState('');
  const [newBillCustomSplit, setNewBillCustomSplit] = useState<Record<string, number>>({});
  const [newBillIsLoan, setNewBillIsLoan] = useState(false);
  const [newBillTotalDebt, setNewBillTotalDebt] = useState('');
  const [newBillFixedFee, setNewBillFixedFee] = useState('');
  const [newBillAutoTransfer, setNewBillAutoTransfer] = useState<string>('');

  // Raderingsbekräftelse
  const [billToDelete, setBillToDelete] = useState<{ id: string, type: 'shared' | 'private' } | null>(null);

  // New Account State
  const [newAccName, setNewAccName] = useState('');
  const [newAccType, setNewAccType] = useState<'shared' | 'person'>('person');
  const [newAccTransferMethod, setNewAccTransferMethod] = useState<'transfer' | 'swish'>('swish');
  
  const [variableIncomeDate, setVariableIncomeDate] = useState('');
  const [variableIncomeAmount, setVariableIncomeAmount] = useState('');
  const [variableIncomeName, setVariableIncomeName] = useState('');

  const [fixedIncomeName, setFixedIncomeName] = useState('');
  const [fixedIncomeAmount, setFixedIncomeAmount] = useState('');
  const [fixedIncludeProportional, setFixedIncludeProportional] = useState(true);
  const [variableIncludeProportional, setVariableIncludeProportional] = useState(true);

  const [editingFixedIncomeId, setEditingFixedIncomeId] = useState<string | null>(null);
  const [editingVariableIncomeId, setEditingVariableIncomeId] = useState<string | null>(null);
  const [showPaywall, setShowPaywall] = useState(false);
  const [successModalMsg, setSuccessModalMsg] = useState('');

  // SE-061: Derive valid account ID whenever accounts finish loading or change
  const effectiveBillAccount =
    newBillAccount && state.accounts.some(a => a.id === newBillAccount)
      ? newBillAccount
      : (state.accounts[0]?.id || '');

  const handleSaveBill = async () => {
    if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
    if (!newBillName.trim()) return;
    if (newBillScope === 'shared' && !effectiveBillAccount) return;
    
    let finalStartMonth: string | undefined = undefined;
    if (startMonthOption === 'current') finalStartMonth = getCurrentMonthStr();
    else if (startMonthOption === 'next') finalStartMonth = getNextMonthStr();
    else if (startMonthOption === 'custom' && startMonthCustom) finalStartMonth = startMonthCustom;

    let finalEndMonth: string | undefined = undefined;
    if (endMonthOption === 'current') finalEndMonth = getCurrentMonthStr();
    else if (endMonthOption === 'next') finalEndMonth = getNextMonthStr();
    else if (endMonthOption === 'custom' && endMonthCustom) finalEndMonth = endMonthCustom;

    if (finalStartMonth && finalEndMonth && finalStartMonth > finalEndMonth) {
      toast.error('Startmånad kan inte vara senare än stoppmånad.');
      return;
    }

    if (newBillScope === 'shared' && newBillSplit === 'custom') {
      const splitValues = Object.values(newBillCustomSplit);
      const splitSum = splitValues.reduce((acc, v) => acc + (Number(v) || 0), 0);
      if (splitValues.length === 0 || Math.abs(splitSum - 100) > 0.01) {
        toast.error('Anpassad fördelning måste summera till exakt 100%.');
        return;
      }
    }

    let ok: boolean;
    if (newBillScope === 'private') {
      if (!user) return;
      const existingPrivate = editingBillId
        ? (state.privateBills || []).find(b => b.id === editingBillId)
        : undefined;
      const billData: PrivateBill = {
        id: editingBillId || crypto.randomUUID(),
        name: newBillName,
        defaultAmount: newBillDefault === '' ? 0 : parseFloat(newBillDefault),
        interval: newBillInterval,
        customMonths: newBillInterval === 'custom' ? newBillCustomMonths : undefined,
        warnIfZero: newBillWarn, startMonth: finalStartMonth, endMonth: finalEndMonth,
        userId: user.id,
        isShared: existingPrivate ? existingPrivate.isShared : false,
        isLoan: newBillIsLoan,
        totalDebt: newBillTotalDebt === '' ? undefined : parseFloat(newBillTotalDebt),
        fixedFee: newBillFixedFee === '' ? 0 : parseFloat(newBillFixedFee)
      };
      ok = editingBillId ? await onUpdatePrivateBill(billData) : await onAddPrivateBill(billData);
    } else {
      const billData: BillDefinition = {
        id: editingBillId || crypto.randomUUID(),
        name: newBillName,
        accountId: effectiveBillAccount,
        splitType: newBillSplit,
        defaultAmount: newBillDefault === '' ? 0 : parseFloat(newBillDefault),
        interval: newBillInterval,
        customMonths: newBillInterval === 'custom' ? newBillCustomMonths : undefined,
        warnIfZero: newBillWarn, startMonth: finalStartMonth, endMonth: finalEndMonth,
        isLoan: newBillIsLoan,
        totalDebt: newBillTotalDebt === '' ? undefined : parseFloat(newBillTotalDebt),
        fixedFee: newBillFixedFee === '' ? 0 : parseFloat(newBillFixedFee),
        isAutoTransfer: newBillAutoTransfer || undefined,
        customSplit: newBillSplit === 'custom' ? newBillCustomSplit : undefined
      };
      ok = editingBillId ? await onUpdateBill(billData) : await onAddBill(billData);
    }

    if (!ok) return;
    
    const wasEditing = !!editingBillId;
    
    if (!wasEditing) {
      setEditingBillId(null);
      setNewBillName('');
      setNewBillDefault('');
      setNewBillWarn(false);
      setNewBillIsLoan(false);
      setNewBillTotalDebt('');
      setNewBillFixedFee('');
      setNewBillAutoTransfer('');
      setNewBillInterval('all');
      setNewBillCustomMonths([]);
      setStartMonthOption('always');
      setStartMonthCustom('');
      setEndMonthOption('never');
      setEndMonthCustom('');
      setNewBillCustomSplit({});
    }

    setSuccessModalMsg(wasEditing ? 'Räkningen har uppdaterats.' : 'Räkningen har lagts till i listan.');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleEditBill = (bill: BillDefinition) => {
    setEditingBillId(bill.id);
    setNewBillScope('shared');
    setNewBillName(bill.name);
    setNewBillAccount(bill.accountId);
    setNewBillSplit(bill.splitType);
    setNewBillCustomSplit(bill.customSplit || {});
    setNewBillDefault(bill.defaultAmount ? bill.defaultAmount.toString() : '');
    setNewBillInterval(bill.interval || 'all');
    
    if (bill.startMonth) { 
      if (bill.startMonth === getCurrentMonthStr()) { setStartMonthOption('current'); setStartMonthCustom(''); }
      else if (bill.startMonth === getNextMonthStr()) { setStartMonthOption('next'); setStartMonthCustom(''); }
      else { setStartMonthOption('custom'); setStartMonthCustom(bill.startMonth); }
    } else { setStartMonthOption('always'); setStartMonthCustom(''); }
    
    if (bill.endMonth) { 
      if (bill.endMonth === getCurrentMonthStr()) { setEndMonthOption('current'); setEndMonthCustom(''); }
      else if (bill.endMonth === getNextMonthStr()) { setEndMonthOption('next'); setEndMonthCustom(''); }
      else { setEndMonthOption('custom'); setEndMonthCustom(bill.endMonth); }
    } else { setEndMonthOption('never'); setEndMonthCustom(''); }
    setNewBillCustomMonths(bill.customMonths || []);
    setNewBillWarn(bill.warnIfZero || false);
    setNewBillIsLoan(bill.isLoan || false);
    setNewBillTotalDebt(bill.totalDebt !== undefined ? bill.totalDebt.toString() : '');
    setNewBillFixedFee(bill.fixedFee !== undefined ? bill.fixedFee.toString() : '');
    const autoT: unknown = bill.isAutoTransfer;
    const initAuto = (autoT === true || autoT === 'true')
      ? 'all'
      : (autoT === false || autoT === 'false' || !autoT)
        ? ''
        : String(autoT);
    setNewBillAutoTransfer(initAuto);
    
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleEditPrivateBill = (bill: PrivateBill) => {
    setEditingBillId(bill.id);
    setNewBillScope('private');
    setNewBillName(bill.name);
    setNewBillDefault(bill.defaultAmount ? bill.defaultAmount.toString() : '');
    setNewBillInterval(bill.interval || 'all');
    if (bill.startMonth) { setStartMonthOption('custom'); setStartMonthCustom(bill.startMonth); } else { setStartMonthOption('always'); setStartMonthCustom(''); }
    if (bill.endMonth) { setEndMonthOption('custom'); setEndMonthCustom(bill.endMonth); } else { setEndMonthOption('never'); setEndMonthCustom(''); }
    setNewBillCustomMonths(bill.customMonths || []);
    setNewBillWarn(bill.warnIfZero || false);
    setNewBillIsLoan(bill.isLoan || false);
    setNewBillTotalDebt(bill.totalDebt !== undefined ? bill.totalDebt.toString() : '');
    setNewBillFixedFee(bill.fixedFee !== undefined ? bill.fixedFee.toString() : '');
    
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  
  const handleConfirmStop = async () => {
    if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
    if (!billToStop) return;

    let finalEndMonth: string | undefined = undefined;
    if (stopMonthOption === 'current') finalEndMonth = getCurrentMonthStr();
    else if (stopMonthOption === 'next') finalEndMonth = getNextMonthStr();
    else if (stopMonthOption === 'custom' && stopCustomMonth) finalEndMonth = stopCustomMonth;

    if (!finalEndMonth) {
      toast.error('Du måste välja en månad.');
      return;
    }

    let ok = false;
    if (billToStop.type === 'shared') {
      const bill = state.bills.find(b => b.id === billToStop.id);
      if (bill) ok = await onUpdateBill({ ...bill, endMonth: finalEndMonth });
    } else {
      const bill = (state.privateBills || []).find(b => b.id === billToStop.id);
      if (bill) ok = await onUpdatePrivateBill({ ...bill, endMonth: finalEndMonth });
    }

    if (ok) {
      setBillToStop(null);
      toast.success('✅ Räkning stoppad!');
    }
  };

  const handleConfirmDelete = async () => {
    if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
    if (!billToDelete) return;
    if (billToDelete.type === 'shared') {
      await onRemoveBill(billToDelete.id);
    } else {
      await onRemovePrivateBill(billToDelete.id);
    }
    setBillToDelete(null);
    toast.success('✅ Räkning borttagen!');
  };

  const handleCancelEdit = () => {
    setEditingBillId(null);
    setNewBillScope('shared');
    setNewBillName('');
    setNewBillAccount(state.accounts[0]?.id || '');
    setNewBillSplit('equal');
    setNewBillCustomSplit({});
    setNewBillDefault('');
    setNewBillWarn(false);
    setNewBillIsLoan(false);
    setNewBillTotalDebt('');
    setNewBillFixedFee('');
    setNewBillAutoTransfer('');
    setNewBillInterval('all');
    setNewBillCustomMonths([]);
    setStartMonthOption('always');
    setStartMonthCustom('');
    setEndMonthOption('never');
    setEndMonthCustom('');
  };

  const handleAddAccount = () => {
    if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
    if (!newAccName.trim()) return;
    onAddAccount({
      id: crypto.randomUUID(),
      name: newAccName,
      type: newAccType,
      transferMethod: newAccTransferMethod
    });
    setNewAccName('');
  };

  // Bank Import State
  const [bankParseResult, setBankParseResult] = useState<BankParseResult | null>(null);
  const [showBankModal, setShowBankModal] = useState(false);
  const [householdRules, setHouseholdRules] = useState<HouseholdImportRule[]>([]);

  const handleConfirmBankImport = async (selectedRows: (ParsedBankRow & { shouldLearnRule?: boolean })[]) => {
    if (readOnly) { setShowPaywall(true); return; }
    let addedCount = 0;
    let learnedCount = 0;
    
    // Fetch household_id
    const { data: profile } = isDemoMode
      ? { data: null }
      : await supabase.from('profiles').select('household_id').eq('id', user?.id).single();
    const householdId = profile?.household_id;

    // SE-045: Keep local working cache of household rules during import loop to prevent duplicate inserts
    const workingRules: HouseholdImportRule[] = householdRules.map(r => ({ ...r }));

    for (const row of selectedRows) {
      if (row.isIncoming) {
        if (!row.selectedUserId) continue;
        
        const incomeData = {
          id: crypto.randomUUID(),
          userId: row.selectedUserId,
          name: row.rawDescription.trim(),
          amount: row.amount,
          type: 'variable' as const,
          payDate: /^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : undefined
        };
        const savedOk = await saveIncome(incomeData);
        if (savedOk) addedCount++;
        
        if (savedOk && householdId && !isDemoMode && row.shouldLearnRule !== false) {
          const existingRule = workingRules.find(
            r => r.household_id === householdId && r.rule_type === 'USER' && r.search_string === row.normalizedDescription && !r.is_bill
          );
          if (existingRule) {
            const nextCount = existingRule.usage_count + 1;
            const { error: ruleErr } = await supabase.from('household_import_rules')
              .update({ 
                usage_count: nextCount, 
                last_seen_at: new Date().toISOString() 
              })
              .eq('id', existingRule.id);
            if (!ruleErr) {
              existingRule.usage_count = nextCount;
              learnedCount++;
            } else {
              console.error('Failed to update income import rule:', ruleErr);
            }
          } else {
            const newRuleId = crypto.randomUUID();
            const { error: ruleErr } = await supabase.from('household_import_rules').insert({
              id: newRuleId,
              household_id: householdId,
              search_string: row.normalizedDescription,
              target_id: row.selectedUserId,
              rule_target_type: 'USER',
              is_bill: false,
              rule_type: 'USER',
              usage_count: 1,
              matched_examples: [row.rawDescription]
            });
            if (!ruleErr) {
              workingRules.push({
                id: newRuleId,
                household_id: householdId,
                search_string: row.normalizedDescription,
                target_id: row.selectedUserId,
                rule_target_type: 'USER',
                is_bill: false,
                rule_type: 'USER',
                usage_count: 1,
                matched_examples: [row.rawDescription],
                last_seen_at: new Date().toISOString()
              });
              learnedCount++;
            } else {
              console.error('Failed to insert income import rule:', ruleErr);
            }
            
            const globalName = normalizeLearningString(row.rawDescription);
            if (globalName) {
              const { error: voteErr } = await supabase.from('global_learning_votes').upsert({
                household_id: householdId,
                normalized_name: globalName,
                transaction_direction: 'IN',
                category: 'VARIABLE_INCOME',
                source: 'BANK_IMPORT',
                normalization_version: 1,
                is_active: true,
                updated_at: new Date().toISOString()
              }, {
                onConflict: 'household_id, normalized_name, transaction_direction, category'
              });
              if (voteErr) console.error('Failed to log global income vote:', voteErr);
            }
          }
        }
      } else {
        if (newBillScope === 'private') {
          const privateBillData: PrivateBill = {
            id: crypto.randomUUID(),
            userId: user!.id,
            name: row.rawDescription.trim(),
            defaultAmount: row.amount,
            interval: 'all',
            isLoan: false,
            totalDebt: 0,
            warnIfZero: true,
            isArchived: false,
            isShared: false,
            startMonth: getCurrentMonthStr()
          };
          const savedOk = await onAddPrivateBill(privateBillData);
          if (savedOk) addedCount++;
        } else {
          if (!row.selectedAccountId) continue;
          
          const account = state.accounts.find(a => a.id === row.selectedAccountId);
          if (!account) continue;

          const billData: BillDefinition = {
            id: crypto.randomUUID(),
            name: row.rawDescription.trim(),
            accountId: account.id,
            splitType: 'equal',
            defaultAmount: row.amount,
            interval: 'all',
            warnIfZero: true,
            startMonth: getCurrentMonthStr()
          };
          const savedOk = await onAddBill(billData);
          if (savedOk) addedCount++;
          
          if (savedOk && householdId && !isDemoMode && row.shouldLearnRule !== false) {
            const existingRule = workingRules.find(
              r => r.household_id === householdId && r.rule_type === 'USER' && r.search_string === row.normalizedDescription && r.is_bill
            );
            if (existingRule) {
              const nextCount = existingRule.usage_count + 1;
              const { error: ruleErr } = await supabase.from('household_import_rules')
                .update({ 
                  usage_count: nextCount, 
                  last_seen_at: new Date().toISOString() 
                })
                .eq('id', existingRule.id);
              if (!ruleErr) {
                existingRule.usage_count = nextCount;
                learnedCount++;
              } else {
                console.error('Failed to update bill import rule:', ruleErr);
              }
            } else {
              const newRuleId = crypto.randomUUID();
              const { error: ruleErr } = await supabase.from('household_import_rules').insert({
                id: newRuleId,
                household_id: householdId,
                search_string: row.normalizedDescription,
                target_id: account.id,
                rule_target_type: 'ACCOUNT',
                is_bill: true,
                rule_type: 'USER',
                usage_count: 1,
                matched_examples: [row.rawDescription]
              });
              if (!ruleErr) {
                workingRules.push({
                  id: newRuleId,
                  household_id: householdId,
                  search_string: row.normalizedDescription,
                  target_id: account.id,
                  rule_target_type: 'ACCOUNT',
                  is_bill: true,
                  rule_type: 'USER',
                  usage_count: 1,
                  matched_examples: [row.rawDescription],
                  last_seen_at: new Date().toISOString()
                });
                learnedCount++;
              } else {
                console.error('Failed to insert bill import rule:', ruleErr);
              }
              
              const globalName = normalizeLearningString(row.rawDescription);
              if (globalName) {
                const { error: voteErr } = await supabase.from('global_learning_votes').upsert({
                  household_id: householdId,
                  normalized_name: globalName,
                  transaction_direction: 'OUT',
                  category: 'BILL',
                  source: 'BANK_IMPORT',
                  normalization_version: 1,
                  is_active: true,
                  updated_at: new Date().toISOString()
                }, {
                  onConflict: 'household_id, normalized_name, transaction_direction, category'
                });
                if (voteErr) console.error('Failed to log global bill vote:', voteErr);
              }
            }
          }
        }
      }
    }

    setHouseholdRules(workingRules);
    
    if (learnedCount > 0) {
      toast.success(`✅ Importerade ${addedCount} transaktioner!\n🧠 SmartEkonomi lärde sig ${learnedCount} mönster.`);
    } else {
      toast.success(`✅ Importerade ${addedCount} transaktioner!`);
    }
    // Funnel: bankimport slutförd
    if (!isDemoMode) {
      trackFunnelEvent('bank_upload_complete', { added: addedCount, learned: learnedCount });
    }
    setShowBankModal(false);
  };

  const handleDemoImport = () => {
    const defaultAccId = state.accounts.find(a => a.type === 'shared')?.id || state.accounts[0]?.id || null;
    const defaultUserId = householdProfiles[0]?.id || user?.id || null;
    // 1 lön, 7 föreslagna, 15 övriga
    const demoIncomes = [
      {
        originalIndex: 0,
        date: '2026-05-25',
        rawDescription: 'LÖN FÖRETAG AB',
        normalizedDescription: 'LÖN FÖRETAG',
        amount: 23771,
        isIncoming: true,
        confidenceScore: 0.9,
        matchLevel: 'needs_review' as const,
        matchedVia: 'Textanalys (Lön/Utbetalning/Bidrag)',
        suggestedAccountId: null,
        selectedAccountId: null,
        isSuggestedBill: false,
        selectedAsBill: false,
        suggestedUserId: defaultUserId,
        selectedUserId: defaultUserId,
        isSuggestedIncome: true,
        selectedAsIncome: true,
        isRecognized: true
      }
    ];

    const demoBills = Array.from({ length: 7 }).map((_, i) => ({
      originalIndex: i + 1,
      date: `2026-05-${String(10 + i).padStart(2, '0')}`,
      rawDescription: `RÄKNING FÖRETAG ${i + 1} AB`,
      normalizedDescription: `RAKNING FORETAG ${i + 1}`,
      amount: 150 + i * 50,
      isIncoming: false,
      confidenceScore: 0.8,
      matchLevel: 'needs_review' as const,
      matchedVia: 'SYSTEM-regel',
      suggestedAccountId: defaultAccId,
      selectedAccountId: defaultAccId,
      isSuggestedBill: true,
      selectedAsBill: true,
      suggestedUserId: null,
      selectedUserId: null,
      isSuggestedIncome: false,
      selectedAsIncome: false,
      isRecognized: true
    }));

    const demoOthers = Array.from({ length: 15 }).map((_, i) => ({
      originalIndex: i + 8,
      date: `2026-05-${String((15 + i) % 30 + 1).padStart(2, '0')}`,
      rawDescription: `KORTKÖP ICA ${i + 1}`,
      normalizedDescription: `KORTKOP ICA ${i + 1}`,
      amount: 200 + i * 20,
      isIncoming: false,
      confidenceScore: 0,
      matchLevel: 'no_match' as const,
      matchedVia: 'Ingen regel hittades',
      suggestedAccountId: null,
      selectedAccountId: null,
      isSuggestedBill: false,
      selectedAsBill: false,
      suggestedUserId: null,
      selectedUserId: null,
      isSuggestedIncome: false,
      selectedAsIncome: false,
      isRecognized: false
    }));

    setBankParseResult({
      suggestedIncomes: demoIncomes,
      suggestedBills: demoBills,
      otherTransactions: demoOthers,
      summary: {
        suggestedIncomesCount: 1,
        suggestedCount: 7,
        recognizedSuggestedCount: 7,
        otherCount: 15,
        unknownCount: 15
      }
    });
    setShowBankModal(true);
  };

  const handleImportExcel = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const data = event.target?.result;
        const workbook = xlsx.read(data, { type: 'array' });
        
        let json: (string | number | boolean | null)[][] = [];
        for (const sheetName of workbook.SheetNames) {
          const sheet = workbook.Sheets[sheetName];
          const sheetJson = xlsx.utils.sheet_to_json(sheet, { header: 1 }) as (string | number | boolean | null)[][];
          
          let hasKategori = false;
          for (let i = 0; i < Math.min(15, sheetJson.length); i++) {
            if (sheetJson[i] && sheetJson[i].some(cell => typeof cell === 'string' && cell.toLowerCase().includes('kategori'))) {
              hasKategori = true;
              break;
            }
          }
          if (hasKategori) {
            json = sheetJson;
            break;
          }
        }

        // Om ingen flik hade 'Kategori', ta första fliken som fallback
        if (json.length === 0 && workbook.SheetNames.length > 0) {
          json = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1 }) as (string | number | boolean | null)[][];
        }
        
        if (json.length < 2) {
          toast.error("Excel-filen är för kort eller tom.");
          return;
        }

        // Hitta header raden. Vi antar rad 3 baserat på bilden (index 2), eller letar efter "Kategori"
        let headerRowIdx = -1;
        for (let i = 0; i < Math.min(10, json.length); i++) {
          if (json[i].some(cell => typeof cell === 'string' && cell.toLowerCase().includes('kategori'))) {
            headerRowIdx = i;
            break;
          }
        }

        if (headerRowIdx === -1) {
          // Detta är inte SmartEkonomi-mallen. Kör standard bank-import!
          const { data: rules } = await supabase.from('household_import_rules').select('*');
          const safeRules = rules || [];
          
          const knownBills = newBillScope === 'private'
            ? (state.privateBills || []).filter(b => b.userId === user?.id && !b.isArchived).map(b => ({ accountId: '', defaultAmount: b.defaultAmount, name: b.name }))
            : state.bills.map(b => ({ accountId: b.accountId, defaultAmount: b.defaultAmount, name: b.name }));
            
          const knownIncomes = state.incomes ? state.incomes.map(i => ({ userId: i.userId, amount: i.amount, name: i.name, payDate: i.payDate })) : [];
          
          // Pass empty accounts if private so bankParser won't try to assign default account
          const accountsToPass = newBillScope === 'private' ? [] : state.accounts;
          const result = parseBankData(json, safeRules, accountsToPass, householdProfiles, knownBills, knownIncomes);
          
          setHouseholdRules(safeRules);
          setBankParseResult(result);
          setShowBankModal(true);
          
          if (e.target) e.target.value = ''; // Nollställ
          return;
        }

        const headers = json[headerRowIdx].map(h => typeof h === 'string' ? h.toLowerCase() : '');
        const kategoriIdx = headers.findIndex(h => h.includes('kategori'));
        const rakningIdx = headers.findIndex(h => h.includes('räkning'));
        
        // Hitta första månaden (första kolumnen med "belopp" under en månad). I bilden är belopp under Januari och Februari.
        // Så vi letar efter en kolumn som har nummer värden
        let firstAmountIdx = -1;
        for(let i = Math.max(kategoriIdx, rakningIdx) + 1; i < headers.length; i++) {
            if (headers[i].includes('belopp')) {
                firstAmountIdx = i;
                break;
            }
        }
        
        if (firstAmountIdx === -1) {
            // Fallback: Ta kolumnen efter "räkning" om belopp inte finns
            firstAmountIdx = rakningIdx + 1;
        }

        if (kategoriIdx === -1 || rakningIdx === -1) {
          // Detta är inte SmartEkonomi-mallen. Kör standard bank-import!
          const { data: rules } = await supabase.from('household_import_rules').select('*');
          const safeRules = rules || [];
          
          const knownBills = newBillScope === 'private'
            ? (state.privateBills || []).filter(b => b.userId === user?.id && !b.isArchived).map(b => ({ accountId: '', defaultAmount: b.defaultAmount, name: b.name }))
            : state.bills.map(b => ({ accountId: b.accountId, defaultAmount: b.defaultAmount, name: b.name }));
            
          const knownIncomes = state.incomes ? state.incomes.map(i => ({ userId: i.userId, amount: i.amount, name: i.name, payDate: i.payDate })) : [];
          
          const accountsToPass = newBillScope === 'private' ? [] : state.accounts;
          const result = parseBankData(json, safeRules, accountsToPass, householdProfiles, knownBills, knownIncomes);
          
          setHouseholdRules(safeRules);
          setBankParseResult(result);
          setShowBankModal(true);
          
          if (e.target) e.target.value = ''; // Nollställ
          return;
        }

        let addedCount = 0;
        let currentCategory = "";
        const newAccountsCache: Record<string, Account> = {};

        for (let i = headerRowIdx + 1; i < json.length; i++) {
          const row = json[i];
          if (!row || row.length === 0) continue;

          const category = row[kategoriIdx];
          if (category && typeof category === 'string' && category.trim() !== '') {
            currentCategory = category.trim();
          }

          const rakning = row[rakningIdx];
          if (!rakning || typeof rakning !== 'string' || rakning.trim() === '' || rakning.trim().toLowerCase() === 'totalt') {
            continue; // Skippa summeringar och tomma rader
          }

          const amountStr = row[firstAmountIdx];
          const parsedAmt = parseBankAmount(amountStr);
          const amount = Number.isFinite(parsedAmt) ? Math.abs(parsedAmt) : 0;

          // Kontrollera om kontot finns (både i state och nyss skapade under loopen)
          let account = state.accounts.find(a => a.name.toLowerCase() === currentCategory.toLowerCase()) || 
                        Object.values(newAccountsCache).find((a: Account) => a.name.toLowerCase() === currentCategory.toLowerCase());
                        
          if (!account) {
            // Avgör typ: Innehåller "konto" -> oftast person eller gemensamt. Vi kan defaulta till 'shared'.
            account = {
              id: crypto.randomUUID(),
              name: currentCategory,
              type: 'shared',
              transferMethod: 'transfer'
            };
            newAccountsCache[account.id] = account;
            await onAddAccount(account);
          }

          const billData: BillDefinition = {
            id: crypto.randomUUID(),
            name: rakning.trim(),
            accountId: account.id,
            splitType: 'equal', // Default
            defaultAmount: amount,
            interval: 'all',
            warnIfZero: true
          };
          await onAddBill(billData);
          addedCount++;
        }

        toast.success(`✅ Importerade ${addedCount} räkningar från Excel!`);
        if (e.target) e.target.value = ''; // Nollställ
      } catch (err) {
        console.error(err);
        toast.error("Kunde inte läsa in Excel-filen.");
      }
    };
    reader.readAsArrayBuffer(file);
  };

  return (
    <div className="card" style={{ marginBottom: '2rem', border: '1px solid var(--accent-color)' }}>
      {showPaywall && <PaywallModal onClose={() => setShowPaywall(false)} />}
      <div style={{ marginBottom: '1.5rem' }}>
        <div className="settings-tabs-desktop" style={{ display: 'flex', gap: '0.5rem', borderBottom: '1px solid var(--border-color)', marginBottom: '1.5rem', paddingBottom: '0.5rem' }}>
          <button 
            onClick={() => setActiveTab('bills')}
            style={{ background: effectiveTab === 'bills' ? 'rgba(99,102,241,0.15)' : 'transparent', border: effectiveTab === 'bills' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: effectiveTab === 'bills' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: effectiveTab === 'bills' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
          >
            📋 Räkningar
          </button>
          <button 
            onClick={() => setActiveTab('locks')}
            style={{ background: effectiveTab === 'locks' ? 'rgba(99,102,241,0.15)' : 'transparent', border: effectiveTab === 'locks' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: effectiveTab === 'locks' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: effectiveTab === 'locks' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
          >
            🔓 Lås upp
          </button>
          {role === 'owner' && (
            <>
              <button 
                onClick={() => setActiveTab('accounts')}
                style={{ background: effectiveTab === 'accounts' ? 'rgba(99,102,241,0.15)' : 'transparent', border: effectiveTab === 'accounts' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: effectiveTab === 'accounts' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: effectiveTab === 'accounts' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
              >
                🏦 Konton
              </button>
              <button 
                onClick={() => setActiveTab('general')}
                style={{ background: effectiveTab === 'general' ? 'rgba(99,102,241,0.15)' : 'transparent', border: effectiveTab === 'general' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: effectiveTab === 'general' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: effectiveTab === 'general' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
              >
                ⚙️ Allmänt
              </button>
            </>
          )}
          <button 
            onClick={() => setActiveTab('salary')}
            style={{ background: effectiveTab === 'salary' ? 'rgba(99,102,241,0.15)' : 'transparent', border: effectiveTab === 'salary' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: effectiveTab === 'salary' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: effectiveTab === 'salary' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
          >
            💰 Inkomster
          </button>
        </div>
        <div className="settings-tabs-mobile" style={{ marginBottom: '1.5rem' }}>
          <select 
            value={effectiveTab} 
            onChange={(e) => setActiveTab(e.target.value as 'bills' | 'accounts' | 'locks' | 'general' | 'salary')}
            style={{ width: '100%', padding: '0.8rem', fontSize: '1.05rem', background: 'rgba(0,0,0,0.4)', color: 'var(--text-primary)', border: '1px solid var(--accent-color)', borderRadius: '8px', cursor: 'pointer', appearance: 'auto' }}
          >
            <option value="bills">📋 Hantera Räkningar</option>
            <option value="locks">🔒 Lås upp månader</option>
            {role === 'owner' && <option value="accounts">🏦 Hantera Konton</option>}
            {role === 'owner' && <option value="general">⚙️ Allmänna inställningar</option>}
            <option value="salary">💰 Mina Inkomster</option>
          </select>
        </div>
      </div>

      {effectiveTab === 'salary' && (
        <div>
          <h3 className="card-title">Mina Inkomster</h3>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginBottom: '1.5rem', fontWeight: 'bold' }}>OBS: Alla belopp anges EFTER SKATT (netto).</p>
          
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1.5rem', marginBottom: '1.5rem' }}>
            {/* Fasta Inkomster */}
            <div style={{ background: 'rgba(0,0,0,0.2)', padding: '1.5rem', borderRadius: '8px', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column' }}>
              <h4 style={{ color: 'var(--text-primary)', marginBottom: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>Fast Inkomst (Varje månad)</h4>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '1rem' }}>
                Exempel: Fast månadslön (efter skatt) utan tillägg, Barnbidrag, Underhåll.<br/><br/>Läggs automatiskt på <strong>varje månad</strong> i kalkylen. Skriv in det en gång, så rullar det vidare automatiskt tills du ändrar det.
              </p>
              <div style={{ display: 'flex', gap: '0.5rem', flexDirection: 'column' }}>
                <input 
                  type="text" 
                  value={fixedIncomeName}
                  onChange={e => setFixedIncomeName(e.target.value)}
                  placeholder="Namn (t.ex. Barnbidrag)"
                  style={{ width: '100%' }}
                />
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <input 
                    type="number" 
                    value={fixedIncomeAmount}
                    onChange={e => setFixedIncomeAmount(e.target.value)}
                    placeholder="Summa"
                    style={{ flex: 1 }}
                  />
                  <button 
                    onClick={async () => {
                       if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
                       const amt = parseFloat(fixedIncomeAmount);
                       if (fixedIncomeName.trim() && !isNaN(amt)) {
                         const ok = await saveIncome({ id: editingFixedIncomeId || undefined, name: fixedIncomeName, amount: amt, type: 'fixed', includeInProportionalSplit: fixedIncludeProportional });
                         if (ok) {
                           toast.success('Fast inkomst sparad!');
                           setFixedIncomeName('');
                           setFixedIncomeAmount('');
                           setFixedIncludeProportional(true);
                           setEditingFixedIncomeId(null);
                         }
                       }
                    }}
                    className="btn-primary"
                    style={{ minWidth: '100px' }}
                  >
                    Spara
                  </button>
                  {editingFixedIncomeId && (
                    <button
                      onClick={() => {
                        setEditingFixedIncomeId(null);
                        setFixedIncomeName('');
                        setFixedIncomeAmount('');
                        setFixedIncludeProportional(true);
                      }}
                      style={{ background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', padding: '0.5rem 0.75rem', borderRadius: '6px', cursor: 'pointer' }}
                    >
                      Avbryt
                    </button>
                  )}
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', color: 'var(--text-secondary)', cursor: 'pointer', marginTop: '0.25rem' }}>
                  <input type="checkbox" checked={fixedIncludeProportional} onChange={e => setFixedIncludeProportional(e.target.checked)} />
                  Använd som grund för proportionerlig fördelning
                </label>
              </div>
              
              <div style={{ marginTop: '1rem' }}>
                {state.incomes?.filter(i => i.userId === user?.id && i.type === 'fixed').map(inc => (
                  <div key={inc.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', fontSize: '0.85rem', padding: '0.5rem 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <div>
                      <div style={{ fontWeight: 'bold' }}>{inc.name}</div>
                      {inc.includeInProportionalSplit !== false && <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>✓ Proportionerlig bas</div>}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                      <span style={{ color: '#10b981', fontWeight: 'bold' }}>{inc.amount.toLocaleString('sv-SE')} kr</span>
                      <button 
                        onClick={() => {
                          setFixedIncomeName(inc.name);
                          setFixedIncomeAmount(inc.amount.toString());
                          setFixedIncludeProportional(inc.includeInProportionalSplit !== false);
                          setEditingFixedIncomeId(inc.id);
                        }}
                        style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#3b82f6', border: 'none', padding: '0.3rem 0.6rem', borderRadius: '4px', cursor: 'pointer' }}
                      >
                        Ändra
                      </button>
                      <button 
                        onClick={async () => {
                          if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
                          if (confirm('Är du säker på att du vill ta bort inkomsten?')) {
                            await removeIncome(inc.id);
                            if (editingFixedIncomeId === inc.id) {
                              setEditingFixedIncomeId(null);
                              setFixedIncomeName('');
                              setFixedIncomeAmount('');
                            }
                            toast.success('Inkomst borttagen');
                          }
                        }}
                        style={{ background: 'rgba(244, 63, 94, 0.2)', color: '#f43f5e', border: 'none', padding: '0.3rem 0.6rem', borderRadius: '4px', cursor: 'pointer' }}
                      >
                        Ta bort
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Rörliga Inkomster */}
            <div style={{ background: 'rgba(0,0,0,0.2)', padding: '1.5rem', borderRadius: '8px', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column' }}>
              <h4 style={{ color: 'var(--text-primary)', marginBottom: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>Rörlig Inkomst (Specifikt datum)</h4>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '1rem' }}>
                Exempel: Lön med provision/OB (efter skatt), Försäkringskassan, VAB.<br/><br/>Kopplas automatiskt till <strong>månaden efter</strong> datumet du väljer.
              </p>
              <div style={{ display: 'flex', gap: '0.5rem', flexDirection: 'column' }}>
                <input 
                  type="text" 
                  value={variableIncomeName}
                  onChange={e => setVariableIncomeName(e.target.value)}
                  placeholder="Namn (t.ex. Lön)"
                  style={{ width: '100%' }}
                />
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <input 
                    type="date" 
                    value={variableIncomeDate}
                    onChange={e => setVariableIncomeDate(e.target.value)}
                    style={{ flex: 1, minWidth: '130px' }}
                  />
                  <input 
                    type="number" 
                    value={variableIncomeAmount}
                    onChange={e => setVariableIncomeAmount(e.target.value)}
                    placeholder="Summa"
                    style={{ flex: 1, minWidth: '100px' }}
                  />
                  <button 
                    onClick={async () => {
                       if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
                       const amt = parseFloat(variableIncomeAmount);
                       if (variableIncomeName.trim() && variableIncomeDate && !isNaN(amt)) {
                         const ok = await saveIncome({ id: editingVariableIncomeId || undefined, name: variableIncomeName, amount: amt, type: 'variable', payDate: variableIncomeDate, includeInProportionalSplit: variableIncludeProportional });
                         if (ok) {
                           toast.success('Rörlig inkomst sparad!');
                           setVariableIncomeName('');
                           setVariableIncomeAmount('');
                           setVariableIncomeDate('');
                           setVariableIncludeProportional(true);
                           setEditingVariableIncomeId(null);
                         }
                       }
                    }}
                    className="btn-primary"
                    style={{ minWidth: '80px' }}
                  >
                    Spara
                  </button>
                  {editingVariableIncomeId && (
                    <button
                      onClick={() => {
                        setEditingVariableIncomeId(null);
                        setVariableIncomeName('');
                        setVariableIncomeAmount('');
                        setVariableIncomeDate('');
                        setVariableIncludeProportional(true);
                      }}
                      style={{ background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', padding: '0.5rem 0.75rem', borderRadius: '6px', cursor: 'pointer' }}
                    >
                      Avbryt
                    </button>
                  )}
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', color: 'var(--text-secondary)', cursor: 'pointer', marginTop: '0.25rem' }}>
                  <input type="checkbox" checked={variableIncludeProportional} onChange={e => setVariableIncludeProportional(e.target.checked)} />
                  Använd som grund för proportionerlig fördelning
                </label>
              </div>
              
              <div style={{ marginTop: '1rem' }}>
                {state.incomes?.filter(i => i.userId === user?.id && i.type === 'variable').sort((a,b) => (b.payDate||'').localeCompare(a.payDate||'')).map(inc => {
                   const d = new Date(inc.payDate!);
                   const nextMonthDate = new Date(d.getFullYear(), d.getMonth() + 1, 1);
                   const nextMonthStr = `${nextMonthDate.getFullYear()}-${String(nextMonthDate.getMonth() + 1).padStart(2, '0')}`;
                   return (
                     <div key={inc.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', fontSize: '0.85rem', padding: '0.5rem 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                       <div>
                         <div style={{ fontWeight: 'bold' }}>{inc.name} ({inc.payDate})</div>
                         <div style={{ color: 'var(--text-secondary)', fontSize: '0.75rem' }}>Används för {nextMonthStr}</div>
                         {inc.includeInProportionalSplit !== false && <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>✓ Proportionerlig bas</div>}
                       </div>
                       <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                         <span style={{ color: '#10b981', fontWeight: 'bold' }}>{inc.amount.toLocaleString('sv-SE')} kr</span>
                         <button 
                           onClick={() => {
                             setVariableIncomeName(inc.name);
                             setVariableIncomeDate(inc.payDate!);
                             setVariableIncomeAmount(inc.amount.toString());
                             setVariableIncludeProportional(inc.includeInProportionalSplit !== false);
                             setEditingVariableIncomeId(inc.id);
                           }}
                           style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#3b82f6', border: 'none', padding: '0.3rem 0.6rem', borderRadius: '4px', cursor: 'pointer' }}
                         >
                           Ändra
                         </button>
                         <button 
                           onClick={async () => {
                             if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; }
                             if (confirm('Är du säker på att du vill ta bort inkomsten?')) {
                               await removeIncome(inc.id);
                               if (editingVariableIncomeId === inc.id) {
                                 setEditingVariableIncomeId(null);
                                 setVariableIncomeName('');
                                 setVariableIncomeDate('');
                                 setVariableIncomeAmount('');
                               }
                               toast.success('Inkomst borttagen');
                             }
                           }}
                           style={{ background: 'rgba(244, 63, 94, 0.2)', color: '#f43f5e', border: 'none', padding: '0.3rem 0.6rem', borderRadius: '4px', cursor: 'pointer' }}
                         >
                           Ta bort
                         </button>
                       </div>
                     </div>
                   );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {effectiveTab === 'general' && role === 'owner' && (
        <div>
          <h3 className="card-title">Allmänna inställningar</h3>
          <div style={{ background: 'rgba(0,0,0,0.2)', padding: '1.5rem', borderRadius: '8px', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '1rem', cursor: 'pointer', fontSize: '1rem', color: 'var(--text-primary)' }}>
                <input 
                  type="checkbox" 
                  checked={state.settings?.showTransferSummary === true} 
                  onChange={(e) => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onUpdateSettings({ showTransferSummary: e.target.checked }) }}
                  style={{ width: '1.5rem', height: '1.5rem', cursor: 'pointer' }}
                />
                Visa sammanställning för Överföringar högst upp i månadsvyn
              </label>
              <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem', marginLeft: '2.5rem', fontSize: '0.9rem' }}>
                Visar en ruta med vem som ska föra över pengar till gemensamma konton.
              </p>
            </div>

            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '1rem', cursor: 'pointer', fontSize: '1rem', color: 'var(--text-primary)' }}>
                <input 
                  type="checkbox" 
                  checked={state.settings?.showSwishSummary === true} 
                  onChange={(e) => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onUpdateSettings({ showSwishSummary: e.target.checked }) }}
                  style={{ width: '1.5rem', height: '1.5rem', cursor: 'pointer' }}
                />
                Visa sammanställning för personliga överföringar högst upp i månadsvyn
              </label>
              <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem', marginLeft: '2.5rem', fontSize: '0.9rem' }}>
                Visar en ruta med vem som är skyldig vem pengar (överföringar personer emellan).
              </p>
            </div>

            <div style={{ borderTop: '1px solid rgba(255,255,255,0.1)', paddingTop: '1.5rem' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '1rem', cursor: 'pointer', fontSize: '1rem', color: 'var(--text-primary)' }}>
                <input 
                  type="checkbox" 
                  checked={state.settings?.enableManagementButtons !== false} 
                  onChange={(e) => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onUpdateSettings({ enableManagementButtons: e.target.checked }) }}
                  style={{ width: '1.5rem', height: '1.5rem', cursor: 'pointer' }}
                />
                Visa hanteringsknappar (Lås & Hanterat)
              </label>
              <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem', marginLeft: '2.5rem', fontSize: '0.9rem' }}>
                Om du bockar ur detta döljs alla knappar för att markera överföringar och totalbelopp som klara. Push-notiser stängs då också av. Appen fungerar då mer som en klassisk utgiftskoll.
              </p>
            </div>

            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '1rem', cursor: 'pointer', fontSize: '1rem', color: 'var(--text-primary)' }}>
                <input 
                  type="checkbox" 
                  checked={state.settings?.showTopTotal !== false} 
                  onChange={(e) => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onUpdateSettings({ showTopTotal: e.target.checked }) }}
                  style={{ width: '1.5rem', height: '1.5rem', cursor: 'pointer' }}
                />
                Visa totala summan på alla räkningar högst upp i gemensam vy
              </label>
              <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem', marginLeft: '2.5rem', fontSize: '0.9rem' }}>
                Visar en stor ruta längst upp med månadens sammanlagda kostnader i Gemensam vy.
              </p>
            </div>

            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '1rem', cursor: 'pointer', fontSize: '1rem', color: 'var(--text-primary)' }}>
                <input 
                  type="checkbox" 
                  checked={state.settings?.showPrivateTopTotal === true} 
                  onChange={(e) => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onUpdateSettings({ showPrivateTopTotal: e.target.checked }) }}
                  style={{ width: '1.5rem', height: '1.5rem', cursor: 'pointer' }}
                />
                Visa totala summan på alla räkningar högst upp i privat vy
              </label>
              <p style={{ color: 'var(--text-secondary)', marginTop: '0.5rem', marginLeft: '2.5rem', fontSize: '0.9rem' }}>
                Visar en stor ruta längst upp med månadens sammanlagda kostnader i Privat vy.
              </p>
            </div>


          </div>
        </div>
      )}

      {effectiveTab === 'accounts' && role === 'owner' && (
        <div>
          <h3 className="card-title">Lägg till nytt konto</h3>
          <div style={{ display: 'grid', gap: '1rem', background: 'rgba(0,0,0,0.2)', padding: '1.5rem', borderRadius: '8px', marginBottom: '2rem' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <label style={{ color: 'var(--text-secondary)', fontSize: '0.95rem', fontWeight: 'bold' }}>1. Vad vill du lägga till?</label>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1rem' }}>
                <button
                  onClick={() => {
                    setNewAccType('person');
                    setNewAccTransferMethod('swish');
                  }}
                  style={{
                    background: newAccType === 'person' ? 'var(--accent-gradient)' : 'rgba(255,255,255,0.05)',
                    border: newAccType === 'person' ? '1px solid var(--accent-color)' : '1px solid var(--border-color)',
                    color: newAccType === 'person' ? '#fff' : 'var(--text-primary)',
                    padding: '1rem', borderRadius: '8px', cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column', gap: '0.5rem'
                  }}
                >
                  <strong style={{ fontSize: '1.05rem' }}>👤 Lägg till en Person (Hushållsmedlem)</strong>
                  <span style={{ fontSize: '0.85rem', color: newAccType === 'person' ? 'rgba(255,255,255,0.9)' : 'var(--text-secondary)', lineHeight: '1.4', fontWeight: 'normal' }}>
                    Lägg till dig själv och de andra i hushållet.<br/>
                    <em style={{ opacity: 0.8, fontSize: '0.8rem', marginTop: '0.4rem', display: 'block' }}>👉 Detta krävs för att appen ska räkna ut om ni är skyldiga varandra pengar (t.ex. "Andreas för över till Helena").</em>
                  </span>
                </button>

                <button
                  onClick={() => {
                    setNewAccType('shared');
                    setNewAccTransferMethod('transfer');
                  }}
                  style={{
                    background: newAccType === 'shared' ? 'var(--accent-gradient)' : 'rgba(255,255,255,0.05)',
                    border: newAccType === 'shared' ? '1px solid var(--accent-color)' : '1px solid var(--border-color)',
                    color: newAccType === 'shared' ? '#fff' : 'var(--text-primary)',
                    padding: '1rem', borderRadius: '8px', cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column', gap: '0.5rem'
                  }}
                >
                  <strong style={{ fontSize: '1.05rem' }}>🏦 Lägg till ett Gemensamt Bankkonto / Kort</strong>
                  <span style={{ fontSize: '0.85rem', color: newAccType === 'shared' ? 'rgba(255,255,255,0.9)' : 'var(--text-secondary)', lineHeight: '1.4', fontWeight: 'normal' }}>
                    Ett gemensamt konto där ni sätter in pengar för räkningar och mat.<br/>
                    <em style={{ opacity: 0.8, fontSize: '0.8rem', marginTop: '0.4rem', display: 'block' }}>👉 Detta krävs för att se hur mycket ni ska sätta in (t.ex. "Andreas för över till Hus kontot").</em>
                  </span>
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.5rem' }}>
              <label style={{ color: 'var(--text-secondary)', fontSize: '0.95rem', fontWeight: 'bold' }}>2. Vad heter personen / kontot?</label>
              <input 
                type="text" 
                placeholder={newAccType === 'person' ? "T.ex. Johan eller Maria" : "T.ex. Hus kontot eller Ica-kortet"} 
                value={newAccName} 
                onChange={e => setNewAccName(e.target.value)} 
                style={{ padding: '0.8rem', fontSize: '1.05rem', marginBottom: 0 }}
              />
            </div>

            <button onClick={handleAddAccount} style={{ background: 'var(--success-color)', color: '#fff', border: 'none', padding: '0.8rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold', fontSize: '1.05rem', marginTop: '1rem' }}>
              + Skapa Kontot
            </button>
          </div>

          <h3 className="card-title">Befintliga Konton</h3>
          <div className="bill-list" style={{ marginBottom: '2rem' }}>
            {[...state.accounts].sort((a, b) => a.name.localeCompare(b.name, 'sv')).map(acc => (
              <div key={acc.id} className="bill-row" style={{ display: 'flex', justifyContent: 'space-between' }}>
                <div>
                  <div className="bill-name">{acc.name}</div>
                  <div className="bill-meta">{acc.type === 'shared' ? 'Gemensamt konto' : 'Personligt konto'}</div>
                </div>
                <button 
                  onClick={() => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onRemoveAccount(acc.id) }}
                  style={{ background: 'rgba(244, 63, 94, 0.2)', color: '#f43f5e', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer' }}
                >
                  Ta bort
                </button>
              </div>
            ))}
          </div>
          
          {role === 'owner' && (
            <>
              <h3 className="card-title" style={{ marginTop: '2.5rem', paddingTop: '2.5rem', borderTop: '1px solid rgba(255,255,255,0.1)' }}>Koppla Inlogg till Person</h3>
              <p style={{ color: 'var(--text-secondary)', marginBottom: '1.5rem', fontSize: '0.9rem' }}>
                Här väljer du vilken person i appen som tillhör vilken inloggad e-postadress. Detta krävs för att medlemmar ska se sina egna uträkningar.
              </p>
              <div className="bill-list" style={{ marginBottom: '2rem' }}>
                {householdProfiles.map(profile => (
                  <div key={profile.id} className="bill-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
                    <div className="bill-name">{profile.email} {profile.id === user?.id && '(Du)'}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: 'rgba(0,0,0,0.2)', padding: '0.5rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.05)', flex: '1 1 auto' }}>
                      <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>Kopplat konto:</span>
                      <select
                        value={profile.person_account_id || ''}
                        onChange={(e) => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } updateProfileAccount(profile.id, e.target.value || null) }}
                        style={{ flex: 1, padding: '0.4rem', borderRadius: '4px', background: 'rgba(0,0,0,0.5)', color: '#fff', border: '1px solid var(--border-color)', cursor: 'pointer', fontSize: '0.9rem', minWidth: '150px' }}
                      >
                        <option value="">-- Inget valt --</option>
                        {personAccounts.map(a => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {effectiveTab === 'locks' && (
        <div>
          <h3 className="card-title">Lås upp stängda månader/konton</h3>
          <p style={{ color: 'var(--text-secondary)', marginBottom: '2rem' }}>
            När du trycker på "Markera som överfört" eller "Markera som klar" så låses siffrorna för den månaden. Här kan du låsa upp konton och månader om du behöver rätta till något.
          </p>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '2rem' }}>
            <div>
              <h4 style={{ color: 'var(--text-primary)', marginBottom: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>Gemensam Månadsvy</h4>
              <div className="bill-list">
                {Object.keys(state.months).sort().reverse().map(monthId => {
                  const monthData = state.months[monthId];
                  const handled = monthData.handledPayments || {};
                  
                  const knownAccountIds = state.accounts.map(a => a.id);
                  const lockedAccounts = getLockedAccountIds(handled, state.accounts);

                  if (lockedAccounts.size === 0 && !handled[TOP_TOTAL_LOCK]) return null;

                  return (
                    <div key={monthId} className="card" style={{ marginBottom: '1rem', background: 'rgba(0,0,0,0.2)', border: '1px solid var(--border-color)', padding: '1rem' }}>
                      <h4 style={{ margin: '0 0 1rem 0', color: 'var(--accent-color)' }}>{monthId}</h4>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        {handled[TOP_TOTAL_LOCK] && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--surface-color)', padding: '0.75rem', borderRadius: '8px' }}>
                            <span>Total kostnad (Hela månaden) 🔒</span>
                            <button 
                              onClick={() => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onUnlockAccount(monthId, TOP_TOTAL_ONLY_ACTION) }}
                              style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#60a5fa', border: '1px solid #3b82f6', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem' }}
                            >
                              🔓 Lås upp
                            </button>
                          </div>
                        )}
                        {Object.keys(handled).map(paymentId => {
                          if (!handled[paymentId] || paymentId === TOP_TOTAL_LOCK) return null;
                          
                          let label = '';
                          const parsed = parsePaymentId(paymentId, knownAccountIds);
                          if (parsed.kind === 'transfer') {
                            const person = state.accounts.find(a => a.id === parsed.personId);
                            const shared = state.accounts.find(a => a.id === parsed.sharedId);
                            if (person && shared) label = `${person.name} för över till ${shared.name}`;
                          } else if (parsed.kind === 'swish') {
                            const fromPerson = state.accounts.find(a => a.id === parsed.fromId);
                            const toPerson = state.accounts.find(a => a.id === parsed.toId);
                            if (fromPerson && toPerson) label = `${fromPerson.name} för över till ${toPerson.name}`;
                          }
                          
                          if (!label) return null;

                          return (
                            <div key={paymentId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--surface-color)', padding: '0.75rem', borderRadius: '8px' }}>
                              <span>{label} 🔒</span>
                              <button 
                                onClick={() => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } useStore.getState().togglePaymentStatus(monthId, paymentId) }}
                                style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#60a5fa', border: '1px solid #3b82f6', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem' }}
                              >
                                🔓 Lås upp
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                
                {Object.keys(state.months).length === 0 || !Object.values(state.months).some(m => Object.values(m.handledPayments || {}).some(v => v)) ? (
                  <div style={{ textAlign: 'center', padding: '1rem', color: 'var(--text-secondary)', background: 'rgba(0,0,0,0.2)', borderRadius: '8px' }}>Inga låsta konton hittades i månadsvyn.</div>
                ) : null}
              </div>
            </div>

            <div>
              <h4 style={{ color: 'var(--text-primary)', marginBottom: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>Mina Privata Lås</h4>
              <div className="bill-list">
                {Object.keys(state.privateMonths || {}).sort().reverse().map(monthId => {
                  const mData = state.privateMonths![monthId];
                  if (!user || !isPrivateMonthLockedForUser(mData, user.id)) return null;

                  return (
                    <div key={monthId} className="card" style={{ marginBottom: '1rem', background: 'rgba(0,0,0,0.2)', border: '1px solid var(--border-color)', padding: '1rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <h4 style={{ margin: 0, color: 'var(--accent-color)' }}>{monthId} 🔒</h4>
                        <button 
                          onClick={() => { if (readOnly) { setShowPaywall(true); return; } if (!realUser) { openAuthModal(); return; } onUnlockPrivateMonth(monthId) }}
                          style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#60a5fa', border: '1px solid #3b82f6', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem' }}
                        >
                          🔓 Lås upp
                        </button>
                      </div>
                    </div>
                  );
                })}

                {Object.keys(state.privateMonths || {}).length === 0 || !user || !Object.values(state.privateMonths || {}).some(m => isPrivateMonthLockedForUser(m, user.id)) ? (
                  <div style={{ textAlign: 'center', padding: '1rem', color: 'var(--text-secondary)', background: 'rgba(0,0,0,0.2)', borderRadius: '8px' }}>Inga låsta privata månader hittades.</div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      )}

      {effectiveTab === 'bills' && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 className="card-title" style={{ margin: 0 }}>{editingBillId ? 'Ändra Räkning' : 'Lägg till ny räkning'}</h3>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
                {isDemoMode && (
                  <button 
                    onClick={handleDemoImport}
                    style={{ background: 'var(--accent-color)', color: '#fff', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', fontSize: '0.9rem', fontWeight: 'bold', cursor: 'pointer' }}
                  >
                    🧪 Testa Bank-import
                  </button>
                )}
                {!isDemoMode && (
                  <label style={{ cursor: 'pointer', background: 'rgba(16, 185, 129, 0.2)', color: '#10b981', border: '1px solid #10b981', padding: '0.4rem 0.8rem', borderRadius: '4px', fontSize: '0.9rem', fontWeight: 'bold' }}>
                      📥 Importera Bankfil / Excel
                      <input type="file" accept=".csv, .xlsx, .xls, .xlsm" onChange={handleImportExcel} style={{ display: 'none' }} />
                  </label>
                )}
            </div>
          </div>
          <div style={{ display: 'grid', gap: '1rem', background: 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', marginBottom: '2rem', border: editingBillId ? '2px solid var(--accent-color)' : 'none' }}>
            
            {!editingBillId && (
              <div style={{ display: 'flex', gap: '1rem', marginBottom: '0.5rem' }}>
                <button 
                  onClick={() => setNewBillScope('shared')}
                  style={{ flex: 1, padding: '0.75rem', background: newBillScope === 'shared' ? 'var(--accent-gradient)' : 'rgba(255,255,255,0.05)', color: newBillScope === 'shared' ? '#fff' : 'var(--text-secondary)', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: newBillScope === 'shared' ? 'bold' : 'normal' }}
                >
                  Gemensam Räkning
                </button>
                <button 
                  onClick={() => setNewBillScope('private')}
                  style={{ flex: 1, padding: '0.75rem', background: newBillScope === 'private' ? 'var(--accent-gradient)' : 'rgba(255,255,255,0.05)', color: newBillScope === 'private' ? '#fff' : 'var(--text-secondary)', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: newBillScope === 'private' ? 'bold' : 'normal' }}
                >
                  🔒 Privat Räkning
                </button>
              </div>
            )}

            <div style={{ display: 'flex', gap: '0.5rem', flexDirection: 'column' }}>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <input 
                  type="text" 
                  placeholder="Skriv namn eller välj i listan 👉" 
                  value={newBillName} 
                  onChange={e => setNewBillName(e.target.value)} 
                  style={{ flex: 1, marginBottom: 0 }}
                />
                <select 
                  value="" 
                  onChange={e => {
                    if (e.target.value) {
                      setNewBillName(e.target.value);
                    }
                  }}
                  style={{ flex: 1, marginBottom: 0 }}
                >
                  <option value="">Vanliga räkningar...</option>
                  <option value="Hyra">🏠 Hyra</option>
                  <option value="Lån">🏦 Lån</option>
                  <option value="Bolån">🏠 Bolån</option>
                  <option value="El">⚡ El</option>
                  <option value="Vatten">💧 Vatten</option>
                  <option value="Bredband">🌐 Bredband</option>
                  <option value="Hemförsäkring">🛡️ Hemförsäkring</option>
                  <option value="Bilförsäkring">🚗 Bilförsäkring</option>
                  <option value="Netflix">🎬 Netflix</option>
                  <option value="Spotify">🎵 Spotify</option>
                  <option value="Fjärrvärme">🔥 Fjärrvärme</option>
                  <option value="Sophämtning">🗑️ Sophämtning</option>
                  <option value="CSN">🎓 CSN</option>
                  <option value="Mobilabonnemang">📱 Mobilabonnemang</option>
                  <option value="A-kassa">💼 A-kassa</option>
                  <option value="Fackförening">🤝 Fackförening</option>
                  <option value="Gymkort">🏋️ Gymkort</option>
                </select>
              </div>
            </div>
            
            {/* 1. Account & Split */}
            {newBillScope === 'shared' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginTop: '0.5rem' }}>
                <div>
                  <label style={{ display: 'block', color: 'var(--text-secondary)', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '0.25rem' }}>Betalas från konto</label>
                  <select value={effectiveBillAccount} onChange={e => setNewBillAccount(e.target.value)} style={{ width: '100%', marginBottom: 0 }}>
                    <option value="" disabled>-- Välj vilket konto räkningen dras ifrån --</option>
                    {[...state.accounts].sort((a, b) => a.name.localeCompare(b.name, 'sv')).map(acc => (
                      <option key={acc.id} value={acc.id}>{acc.name}</option>
                    ))}
                  </select>
                </div>
                
                {state.accounts.filter(a => a.type === 'person').length > 1 && (
                  <div>
                    <label style={{ display: 'block', color: 'var(--text-secondary)', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '0.25rem' }}>Hur ska räkningen delas?</label>
                    <select value={newBillSplit} onChange={e => setNewBillSplit(e.target.value)} style={{ width: '100%', marginBottom: 0 }}>
                      <option value="equal">Delas lika på alla personer (Gemensam)</option>
                      <option value="proportional">Proportionerligt utifrån inkomst</option>
                      <option value="custom">Anpassad fördelning (%)</option>
                      {state.accounts.filter(a => a.type === 'person').sort((a, b) => a.name.localeCompare(b.name, 'sv')).map(acc => (
                        <option key={acc.id} value={acc.id}>{acc.name} betalar 100%</option>
                      ))}
                    </select>
                    {newBillSplit === 'custom' && (
                      <div style={{ marginTop: '0.75rem', background: 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color)' }}>
                        <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '0.75rem' }}>Fyll i procentsats per person (bör bli 100% totalt):</div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                          {state.accounts.filter(a => a.type === 'person').map(acc => (
                            <div key={acc.id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                              <span style={{ flex: 1, fontSize: '0.9rem' }}>{acc.name}:</span>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem', width: '100px' }}>
                                <input
                                  type="number"
                                  min="0"
                                  max="100"
                                  value={newBillCustomSplit[acc.id] !== undefined ? newBillCustomSplit[acc.id] : ''}
                                  onChange={e => {
                                    const val = e.target.value === '' ? undefined : Number(e.target.value);
                                    if (val === undefined) {
                                      const copy = { ...newBillCustomSplit };
                                      delete copy[acc.id];
                                      setNewBillCustomSplit(copy);
                                    } else {
                                      const newSplit = { ...newBillCustomSplit, [acc.id]: val };
                                      if (personAccounts.length === 2) {
                                        const otherPerson = personAccounts.find(p => p.id !== acc.id);
                                        if (otherPerson) {
                                          newSplit[otherPerson.id] = 100 - val;
                                        }
                                      }
                                      setNewBillCustomSplit(newSplit);
                                    }
                                  }}
                                  style={{ width: '100%', marginBottom: 0, paddingRight: '0.5rem' }}
                                />
                                <span style={{ color: 'var(--text-secondary)', fontWeight: 'bold' }}>%</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 2. Default Amount */}
            <div style={{ marginTop: '1rem' }}>
              <label style={{ display: 'block', color: 'var(--text-secondary)', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '0.25rem' }}>Standardbelopp (Frivilligt)</label>
              <input 
                type="number" 
                placeholder="0" 
                value={newBillDefault} 
                onChange={e => setNewBillDefault(e.target.value)} 
                style={{ width: '100%' }}
              />
            </div>

            {/* 3. Smarta Inställningar */}
            <div style={{ marginTop: '1.5rem', borderTop: '1px solid rgba(255,255,255,0.1)', paddingTop: '1rem' }}>
              <h4 style={{ color: 'var(--text-primary)', marginBottom: '1rem', fontSize: '1rem' }}>Smarta inställningar</h4>

              
              {/* Start & Stopp */}
              <div style={{ marginBottom: '1rem', background: 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px' }}>
                 <label style={{ display: 'block', color: 'var(--text-primary)', fontWeight: 'bold', marginBottom: '0.5rem' }}>Börjar gälla från och med</label>
                 <select 
                   value={startMonthOption}
                   onChange={e => setStartMonthOption(e.target.value as 'always' | 'current' | 'next' | 'custom')}
                   style={{ width: '100%', marginBottom: startMonthOption === 'custom' ? '0.5rem' : 0 }}
                 >
                   <option value="always">Alltid / Historiskt</option>
                   <option value="current">Nuvarande månad</option>
                   <option value="next">Nästa månad</option>
                   <option value="custom">Specifik månad</option>
                 </select>
                 {startMonthOption === 'custom' && (
                   <input type="month" value={startMonthCustom} onChange={e => setStartMonthCustom(e.target.value)} style={{ width: '100%' }} />
                 )}
                 
                 <label style={{ display: 'block', color: 'var(--text-primary)', fontWeight: 'bold', marginTop: '1rem', marginBottom: '0.5rem' }}>Slutar gälla efter (Stoppas)</label>
                 <select 
                   value={endMonthOption}
                   onChange={e => setEndMonthOption(e.target.value as 'never' | 'current' | 'next' | 'custom')}
                   style={{ width: '100%', marginBottom: endMonthOption === 'custom' ? '0.5rem' : 0 }}
                 >
                   <option value="never">Tillsvidare (Löpande)</option>
                   <option value="current">Nuvarande månad</option>
                   <option value="next">Nästa månad</option>
                   <option value="custom">Specifik månad</option>
                 </select>
                 {endMonthOption === 'custom' && (
                   <input type="month" value={endMonthCustom} onChange={e => setEndMonthCustom(e.target.value)} style={{ width: '100%' }} />
                 )}
              </div>

              {/* Varning */}
              <div style={{ marginBottom: '1rem', background: newBillWarn ? 'rgba(16, 185, 129, 0.1)' : 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', border: newBillWarn ? '1px solid #10b981' : '1px solid transparent', transition: 'all 0.2s' }}>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem', cursor: 'pointer' }}>
                  <input 
                    type="checkbox" 
                    checked={newBillWarn} 
                    onChange={e => setNewBillWarn(e.target.checked)} 
                    style={{ width: '1.2rem', height: '1.2rem', marginTop: '0.1rem', cursor: 'pointer' }}
                  />
                  <div>
                    <div style={{ color: newBillWarn ? '#10b981' : 'var(--text-primary)', fontWeight: 'bold', marginBottom: '0.2rem' }}>Påminn mig om denna saknas</div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>Varnar med röd färg i månadsvyn om du glömmer fylla i den.</div>
                  </div>
                </label>

                {newBillWarn && (
                  <div style={{ marginTop: '1rem', paddingTop: '1rem', borderTop: '1px solid rgba(16, 185, 129, 0.2)' }}>
                    <select value={newBillInterval} onChange={e => setNewBillInterval(e.target.value as PaymentInterval)} style={{ width: '100%', marginBottom: newBillInterval === 'custom' ? '0.5rem' : 0 }}>
                      <option value="all">Betalas: Varje månad</option>
                      <option value="odd">Betalas: Udda månader (Jan, Mar, Maj...)</option>
                      <option value="even">Betalas: Jämna månader (Feb, Apr, Jun...)</option>
                      <option value="custom">Betalas: Välj specifika månader</option>
                    </select>

                    {newBillInterval === 'custom' && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', background: 'rgba(0,0,0,0.3)', padding: '1rem', borderRadius: '8px' }}>
                        <div style={{ width: '100%', marginBottom: '0.5rem', color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                          Välj vilka månader räkningen kommer:
                        </div>
                        {['Jan', 'Feb', 'Mar', 'Apr', 'Maj', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dec'].map((m, index) => {
                          const monthNum = index + 1;
                          const isSelected = newBillCustomMonths.includes(monthNum);
                          return (
                            <button
                              key={m}
                              onClick={() => {
                                if (isSelected) {
                                  setNewBillCustomMonths(prev => prev.filter(num => num !== monthNum));
                                } else {
                                  setNewBillCustomMonths(prev => [...prev, monthNum]);
                                }
                              }}
                              style={{
                                background: isSelected ? 'var(--accent-gradient)' : 'rgba(255,255,255,0.05)',
                                color: isSelected ? '#fff' : 'var(--text-secondary)',
                                border: isSelected ? 'none' : '1px solid var(--border-color)',
                                padding: '0.5rem',
                                borderRadius: '6px',
                                cursor: 'pointer',
                                flex: '1 0 calc(25% - 0.5rem)',
                                minWidth: '60px',
                                fontWeight: isSelected ? 'bold' : 'normal'
                              }}
                            >
                              {m}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Lån */}
              <div style={{ marginBottom: '1rem', background: newBillIsLoan ? 'rgba(59, 130, 246, 0.1)' : 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', border: newBillIsLoan ? '1px solid #3b82f6' : '1px solid transparent', transition: 'all 0.2s' }}>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem', cursor: 'pointer' }}>
                  <input 
                    type="checkbox" 
                    checked={newBillIsLoan} 
                    onChange={e => {
                      setNewBillIsLoan(e.target.checked);
                      if (!e.target.checked) {
                        setNewBillTotalDebt('');
                        setNewBillFixedFee('');
                      }
                    }} 
                    style={{ width: '1.2rem', height: '1.2rem', marginTop: '0.1rem', cursor: 'pointer' }}
                  />
                  <div>
                    <div style={{ color: newBillIsLoan ? '#3b82f6' : 'var(--text-primary)', fontWeight: 'bold', marginBottom: '0.2rem' }}>Detta är ett lån / en skuld</div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>Hanteras separat för att betalas av över tid.</div>
                  </div>
                </label>

                {newBillIsLoan && (
                  <div style={{ marginTop: '1rem', paddingTop: '1rem', borderTop: '1px solid rgba(59, 130, 246, 0.2)' }}>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '1rem' }}>
                      Ange den <strong>ursprungliga totala skulden</strong> här. Appen räknar automatiskt ihop vad du betalat.
                    </p>
                    <div style={{ display: 'flex', gap: '1rem', flexDirection: 'column' }}>
                      <div>
                        <label style={{ display: 'block', color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '0.25rem' }}>Total startskuld (kr)</label>
                        <input 
                          type="number" 
                          placeholder="T.ex. 10000" 
                          value={newBillTotalDebt} 
                          onChange={e => setNewBillTotalDebt(e.target.value)} 
                          style={{ width: '100%', marginBottom: 0 }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '0.25rem' }}>Fast avgift / månad (kr)</label>
                        <input 
                          type="number" 
                          placeholder="T.ex. 50" 
                          value={newBillFixedFee} 
                          onChange={e => setNewBillFixedFee(e.target.value)} 
                          style={{ width: '100%', marginBottom: 0 }}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Autogiro */}
              {newBillScope === 'shared' && (
                <div style={{ marginBottom: '1rem', background: newBillAutoTransfer !== '' ? 'rgba(245, 158, 11, 0.1)' : 'rgba(0,0,0,0.2)', padding: '1rem', borderRadius: '8px', border: newBillAutoTransfer !== '' ? '1px solid #f59e0b' : '1px solid transparent', transition: 'all 0.2s' }}>
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem', cursor: 'pointer' }}>
                    <input 
                      type="checkbox" 
                      checked={newBillAutoTransfer !== ''} 
                      onChange={e => setNewBillAutoTransfer(e.target.checked ? 'all' : '')} 
                      style={{ width: '1.2rem', height: '1.2rem', marginTop: '0.1rem', cursor: 'pointer' }}
                    />
                    <div>
                      <div style={{ color: newBillAutoTransfer !== '' ? '#f59e0b' : 'var(--text-primary)', fontWeight: 'bold', marginBottom: '0.2rem' }}>Dras via Autogiro</div>
                      <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>Räknas bort från summan som du måste föra över manuellt.</div>
                    </div>
                  </label>
                  
                  {newBillAutoTransfer !== '' && (
                    <div style={{ marginTop: '1rem', paddingTop: '1rem', borderTop: '1px solid rgba(245, 158, 11, 0.2)' }}>
                      <label style={{ display: 'block', marginBottom: '0.4rem', color: 'var(--text-secondary)', fontSize: '0.9rem' }}>Vem har autogirot?</label>
                      <select 
                        value={newBillAutoTransfer} 
                        onChange={e => setNewBillAutoTransfer(e.target.value)}
                        style={{ marginBottom: '0.5rem', width: '100%' }}
                      >
                        <option value="all">Alla (Pengarna dras direkt från gemensamt konto)</option>
                        {state.accounts.filter(a => a.type === 'person').sort((a, b) => a.name.localeCompare(b.name, 'sv')).map(acc => (
                          <option key={acc.id} value={acc.id}>
                            Bara {acc.name} (Hela beloppet förs över automatiskt från {acc.name})
                          </option>
                        ))}
                      </select>
                      <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                        {newBillAutoTransfer === 'all' && 'Ingen behöver föra över denna summa manuellt.'}
                        {newBillAutoTransfer !== 'all' && `Hela beloppet förs över automatiskt från ${state.accounts.find(a => a.id === newBillAutoTransfer)?.name || '?'} till det gemensamma kontot och räknas bort från personens manuella överföring.`}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
            
            <div style={{ display: 'flex', gap: '1rem' }}>
              <button onClick={handleSaveBill} style={{ flex: 1, background: 'var(--success-color)', color: '#fff', border: 'none', padding: '0.75rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}>
                {editingBillId ? 'Spara ändringar' : '+ Lägg till räkning'}
              </button>
              {editingBillId && (
                <button onClick={handleCancelEdit} style={{ background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}>
                  Avbryt
                </button>
              )}
            </div>
          </div>
          <h3 className="card-title">Gemensamma Räkningar (Månadsvyn)</h3>
          <div className="bill-list" style={{ marginBottom: '2rem' }}>
            {state.bills.filter(b => !b.isArchived).sort((a, b) => a.name.localeCompare(b.name, 'sv')).map(bill => {
              const account = state.accounts.find(a => a.id === bill.accountId);
              let splitText = 'Delas lika';
              if (bill.splitType === 'proportional') {
                splitText = 'Proportionerligt (inkomst)';
              } else if (bill.splitType === 'custom') {
                splitText = 'Anpassad fördelning (%)';
              } else if (bill.splitType !== 'equal') {
                const p = state.accounts.find(a => a.id === bill.splitType);
                if (p) splitText = `${p.name} betalar 100%`;
              }
              let intervalText = 'Varje månad';
              if (bill.interval === 'odd') intervalText = 'Udda månader';
              if (bill.interval === 'even') intervalText = 'Jämna månader';
              if (bill.interval === 'custom') {
                const monthNamesShort = ['Jan', 'Feb', 'Mar', 'Apr', 'Maj', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dec'];
                intervalText = bill.customMonths && bill.customMonths.length > 0 
                  ? `Specifika månader: ${[...bill.customMonths].sort((a,b)=>a-b).map(m => monthNamesShort[m-1]).join(', ')}`
                  : 'Specifika månader (Inga valda)';
              }
              
              return (
                <div key={bill.id} className="bill-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div className="bill-name">
                      {bill.name} {bill.isLoan && '💳 Lån'} {bill.warnIfZero && '⚠️ Varning'} {normalizeAutoTransfer(bill.isAutoTransfer) && <span style={{ color: '#34d399', fontSize: '0.8rem' }}>↩️ Auto-överföring</span>}
                    </div>
                    <div className="bill-meta">{account?.name} • {splitText} • {intervalText}</div>
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    {role === 'owner' && (
                      <>
                        <button 
                          onClick={() => handleEditBill(bill)}
                          style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#3b82f6', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          Ändra
                        </button>
                        <button 
                          onClick={() => { setStopMonthOption('current'); setStopCustomMonth(''); setBillToStop({ id: bill.id, type: 'shared', name: bill.name }); }}
                          style={{ background: 'rgba(245, 158, 11, 0.2)', color: '#f59e0b', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          ⏹ Stoppa
                        </button>
                        <button 
                          onClick={() => setBillToDelete({ id: bill.id, type: 'shared' })}
                          style={{ background: 'rgba(244, 63, 94, 0.2)', color: '#f43f5e', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          Ta bort
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {(state.privateBills || []).filter(b => b.userId === user?.id && !b.isArchived).length > 0 && (
            <>
              <h3 className="card-title">Privata Räkningar</h3>
              <div className="bill-list" style={{ marginBottom: '2rem' }}>
                {(state.privateBills || []).filter(b => b.userId === user?.id && !b.isArchived).sort((a, b) => a.name.localeCompare(b.name, 'sv')).map(bill => {
                  let intervalText = 'Varje månad';
                  if (bill.interval === 'odd') intervalText = 'Udda månader';
                  if (bill.interval === 'even') intervalText = 'Jämna månader';
                  if (bill.interval === 'custom') {
                    const monthNamesShort = ['Jan', 'Feb', 'Mar', 'Apr', 'Maj', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dec'];
                    intervalText = bill.customMonths && bill.customMonths.length > 0 
                      ? `Specifika månader: ${[...bill.customMonths].sort((a,b)=>a-b).map(m => monthNamesShort[m-1]).join(', ')}`
                      : 'Specifika månader (Inga valda)';
                  }

                  return (
                    <div key={bill.id} className="bill-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <div className="bill-name">
                          {bill.name} {bill.isLoan && '💳 Lån'} {bill.warnIfZero && '⚠️ Varning'}
                        </div>
                        <div className="bill-meta">Privat • {intervalText}</div>
                      </div>
                      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <button 
                          onClick={() => handleEditPrivateBill(bill)}
                          style={{ background: 'rgba(59, 130, 246, 0.2)', color: '#3b82f6', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          Ändra
                        </button>
                        <button 
                          onClick={() => { setStopMonthOption('current'); setStopCustomMonth(''); setBillToStop({ id: bill.id, type: 'private', name: bill.name }); }}
                          style={{ background: 'rgba(245, 158, 11, 0.2)', color: '#f59e0b', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          ⏹ Stoppa
                        </button>
                        <button 
                          onClick={() => setBillToDelete({ id: bill.id, type: 'private' })}
                          style={{ background: 'rgba(244, 63, 94, 0.2)', color: '#f43f5e', border: 'none', padding: '0.4rem 0.8rem', borderRadius: '4px', cursor: 'pointer' }}
                        >
                          Ta bort
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      
      {/* Stoppa Modal */}
      {billToStop && createPortal(
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh', background: 'rgba(0,0,0,0.85)', zIndex: 99999 }}>
          <div className="card" style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', maxWidth: '400px', width: '90%', border: '1px solid #f59e0b', background: '#111', boxShadow: '0 10px 25px rgba(0,0,0,0.5)', margin: 0, padding: '1.5rem' }}>
            <h3 style={{ color: '#f59e0b', margin: '0 0 1rem 0', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span>🛑</span> Stoppa räkning
            </h3>
            <p style={{ color: 'var(--text-secondary)', margin: '0 0 1rem 0', lineHeight: '1.5' }}>
              När vill du att <strong>{billToStop.name}</strong> ska sluta gälla? Historiken bevaras för tidigare månader.
            </p>
            
            <select 
              value={stopMonthOption}
              onChange={e => setStopMonthOption(e.target.value as 'current' | 'next' | 'custom')}
              style={{ width: '100%', marginBottom: stopMonthOption === 'custom' ? '0.5rem' : '1.5rem', padding: '0.8rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.5)', color: '#fff', fontSize: '1rem' }}
            >
              <option value="current">Från och med nuvarande månad</option>
              <option value="next">Från och med nästa månad</option>
              <option value="custom">Välj anpassad månad...</option>
            </select>
            
            {stopMonthOption === 'custom' && (
              <input type="month" value={stopCustomMonth} onChange={e => setStopCustomMonth(e.target.value)} style={{ width: '100%', marginBottom: '1.5rem', padding: '0.8rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.5)', color: '#fff', fontSize: '1rem' }} />
            )}

            <div style={{ display: 'flex', gap: '1rem' }}>
              <button 
                onClick={() => setBillToStop(null)}
                style={{ flex: 1, background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', padding: '0.75rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Avbryt
              </button>
              <button 
                onClick={handleConfirmStop}
                style={{ flex: 1, background: '#f59e0b', color: '#fff', border: 'none', padding: '0.75rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Stoppa räkning
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      
      {/* Success Modal */}
      {successModalMsg && createPortal(
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh', background: 'rgba(0,0,0,0.85)', zIndex: 99999, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div className="card" style={{ maxWidth: '400px', width: '90%', border: '1px solid #10b981', background: '#111', boxShadow: '0 10px 25px rgba(0,0,0,0.5)', margin: 0, padding: '2rem', textAlign: 'center' }}>
            <div style={{ fontSize: '3rem', marginBottom: '1rem' }}>✅</div>
            <h3 style={{ color: '#10b981', margin: '0 0 1rem 0' }}>Klart!</h3>
            <p style={{ color: 'var(--text-secondary)', margin: '0 0 1.5rem 0', lineHeight: '1.5' }}>
              {successModalMsg}
            </p>
            <button 
              onClick={() => setSuccessModalMsg('')}
              style={{ width: '100%', background: '#10b981', color: '#fff', border: 'none', padding: '1rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold', fontSize: '1.1rem' }}
            >
              Stäng
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* Raderingsmodal */}
      {billToDelete && createPortal(
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh', background: 'rgba(0,0,0,0.85)', zIndex: 99999 }}>
          <div className="card" style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', maxWidth: '400px', width: '90%', border: '1px solid #f43f5e', background: '#111', boxShadow: '0 10px 25px rgba(0,0,0,0.5)', margin: 0, padding: '1.5rem' }}>
            <h3 style={{ color: '#f43f5e', margin: '0 0 1rem 0', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span>⚠️</span> Är du säker?
            </h3>
            <p style={{ color: 'var(--text-secondary)', margin: '0 0 1.5rem 0', lineHeight: '1.5' }}>
              VARNING: Om du raderar denna räkning försvinner även all gammal historik och statistik för den! Använd bara 'Ta bort' om räkningen lades till av misstag. Vill du istället sluta betala den men behålla all gammal historik? Klicka då på 'Stoppa' istället!
            </p>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button 
                onClick={() => setBillToDelete(null)}
                style={{ flex: 1, background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', padding: '0.75rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Avbryt
              </button>
              <button 
                onClick={() => {
                  const target = billToDelete.type === 'shared'
                    ? state.bills.find(b => b.id === billToDelete.id)
                    : (state.privateBills || []).find(b => b.id === billToDelete.id);
                  const type = billToDelete.type;
                  setBillToDelete(null);
                  if (target) {
                    setStopMonthOption('current');
                    setStopCustomMonth('');
                    setBillToStop({ id: target.id, type, name: target.name });
                  }
                }}
                style={{ flex: 1, background: '#f59e0b', color: '#fff', border: 'none', padding: '0.75rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                ⏹ Stoppa istället
              </button>
              <button 
                onClick={handleConfirmDelete}
                style={{ flex: 1, background: '#f43f5e', color: '#fff', border: 'none', padding: '0.75rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Ja, radera den
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {showBankModal && bankParseResult && (
        <BankImportModal
          parseResult={bankParseResult}
          accounts={state.accounts}
          profiles={householdProfiles}
          onConfirm={handleConfirmBankImport}
          onCancel={() => setShowBankModal(false)}
          isPrivateMode={newBillScope === 'private'}
        />
      )}
    </div>
  );
}










