import type { Account } from '../types';
import { useStore } from '../store';
import {
  getBillPaidHistory,
  isBillActiveInMonth,
  isBillMissingInMonth,
  normalizeLoanBreakdown,
  resolvePersonIncomes
} from '../engine/rules';
import { getLockedAccountIds, TOP_TOTAL_LOCK } from '../engine/paymentIds';
import { isLegacyLockedSharedMonth, resolveSharedBillAmountWithSnapshot } from '../engine/snapshots';
import OnboardingWizard from './OnboardingWizard';
import PaywallModal from './PaywallModal';
import { useState } from 'react';

interface Props {
  currentMonth: string;
  readOnly?: boolean;
}

export default function MonthView({ currentMonth, readOnly }: Props) {
  const [showPaywall, setShowPaywall] = useState(false);
  const state = useStore(s => s.state);
  const isDemoMode = useStore(s => s.isDemoMode);
  const updateBillAmount = useStore(s => s.updateBillAmount);
  const confirmAnomalyStore = useStore(s => s.confirmAnomaly);
  const togglePaymentStatus = useStore(s => s.togglePaymentStatus);

  const handleUpdateAmount = (month: string, billId: string, amount: number, amort?: number) => {
    if (readOnly) { setShowPaywall(true); return; }
    updateBillAmount(month, billId, amount, amort);
  };

  const handleTogglePayment = (month: string, lockId: string) => {
    if (readOnly) { setShowPaywall(true); return; }
    togglePaymentStatus(month, lockId);
  };

  const handleConfirmAnomaly = (month: string, billId: string) => {
    if (readOnly) { setShowPaywall(true); return; }
    confirmAnomalyStore(month, billId);
  };

  const handleCopyPrev = (month: string) => {
    if (readOnly) { setShowPaywall(true); return; }
    useStore.getState().copyFromPreviousMonth(month);
  };

  const monthData = state.months[currentMonth] || { monthId: currentMonth, billAmounts: {}, handledPayments: {} };
  const showLegacyLockNotice = isLegacyLockedSharedMonth(monthData, isDemoMode);
  
  // Calculate locked accounts (SE-023: central paymentId parser)
  const handled = monthData.handledPayments || {};
  const lockedAccounts = getLockedAccountIds(handled, state.accounts);

  const validAccountIds = new Set(state.accounts.map(a => a.id));
  const totalSum = state.bills.reduce((acc, bill) => {
    if (!validAccountIds.has(bill.accountId)) return acc;
    return acc + resolveSharedBillAmountWithSnapshot(bill, currentMonth, monthData);
  }, 0);

  const hasProportionalBill = state.bills.some(
    b =>
      b.splitType === 'proportional' &&
      (isBillActiveInMonth(b, currentMonth, monthData) || resolveSharedBillAmountWithSnapshot(b, currentMonth, monthData) > 0)
  );

  let proportionalInfo = '';
  if (hasProportionalBill) {
      const personAccounts = state.accounts.filter(a => a.type === 'person');
      const { personIncomes, totalHouseholdIncome } = resolvePersonIncomes(state, currentMonth, true);

      if (totalHouseholdIncome > 0 && personAccounts.length > 0) {
          const parts = personAccounts.map(p => {
             const percentage = Math.round(((personIncomes[p.id] || 0) / totalHouseholdIncome) * 100);
             return `${p.name} (${percentage}%)`;
          });
          const incomeParts = personAccounts.map(p => `${(personIncomes[p.id] || 0).toLocaleString('sv-SE')} kr`);
          proportionalInfo = `Proportionerlig fördelning denna månad: ${parts.join(' och ')} baserat på inkomster efter skatt (${incomeParts.join(' / ')}).`;
      } else {
          proportionalInfo = "Proportionerlig fördelning aktiv, men inga inkomster inmatade. Faller tillbaka på 50/50-fördelning.";
      }
  }

  const renderCategory = (account: Account) => {
    const categoryBills = state.bills
      .filter(
        b =>
          b.accountId === account.id &&
          (isBillActiveInMonth(b, currentMonth, monthData) || resolveSharedBillAmountWithSnapshot(b, currentMonth, monthData) > 0)
      )
      .sort((a, b) => a.name.localeCompare(b.name, 'sv'));
    if (categoryBills.length === 0) return null;

    return (
      <div className="card" key={account.id}>
        <h3 className="card-title">
          {account.name} {lockedAccounts.has(account.id) && <span title="Kontot är låst eftersom betalning är markerad som utförd" style={{ fontSize: '0.9rem', marginLeft: '0.5rem' }}>🔒</span>}
        </h3>
        <div className="bill-list">
          {categoryBills.map(bill => {
            const amount = resolveSharedBillAmountWithSnapshot(bill, currentMonth, monthData);
            const normalizedAmort = bill.isLoan
              ? normalizeLoanBreakdown(amount, monthData.billAmortization?.[bill.id], bill.fixedFee).amortization
              : amount;
            
            // Anomaly detection (endast månader där räkningen faktiskt var aktiv, SE-032)
            const isConfirmed = monthData.confirmedAnomalies?.[bill.id];
            const paidHistory = getBillPaidHistory(bill, currentMonth, state.months);
            const latestPaid = paidHistory.length > 0 ? paidHistory[paidHistory.length - 1] : bill.defaultAmount;

            let isAnomaly = false;
            let anomalyText = '';
            if (amount > 0 && !isConfirmed) {
              if (paidHistory.length >= 3) {
                const min = Math.min(...paidHistory);
                const max = Math.max(...paidHistory);
                if (amount < min * 0.5) {
                  isAnomaly = true;
                  anomalyText = `Min: ${min} kr`;
                } else if (amount > max * 1.5) {
                  isAnomaly = true;
                  anomalyText = `Max: ${max} kr`;
                }
              }
            }

            const showWarning = isBillMissingInMonth(bill, currentMonth, monthData);

            let splitText = 'Delas lika';
            if (bill.splitType === 'proportional') {
               splitText = 'Proportionerligt (Inkomst)';
            } else if (bill.splitType === 'custom' && bill.customSplit) {
               const parts = Object.entries(bill.customSplit).map(([pid, perc]) => {
                  const p = state.accounts.find(a => a.id === pid);
                  return p ? `${p.name} ${perc}%` : '';
               }).filter(Boolean);
               splitText = `Anpassad (${parts.join(', ')})`;
            } else if (bill.splitType !== 'equal') {
               const p = state.accounts.find(a => a.id === bill.splitType);
               if (p) splitText = `${p.name} betalar 100%`;
            }


            return (
              <div key={bill.id} className="bill-row" style={{ alignItems: isAnomaly ? 'flex-start' : 'center' }}>
                <div className="bill-info" style={{ paddingTop: isAnomaly ? '0.5rem' : '0' }}>
                  <div className="bill-name" style={{ color: (showWarning || isAnomaly) ? '#f43f5e' : 'inherit' }}>
                    {bill.name}
                  </div>
                  <div className="bill-meta">
                    {splitText}
                    {showWarning && <span style={{ color: '#f43f5e', display: 'block', marginTop: '4px', fontWeight: 500 }}>⚠️ Saknas</span>}
                    {isAnomaly && <span style={{ color: '#f43f5e', display: 'block', marginTop: '4px', fontWeight: 500 }}>🚨 {anomalyText}</span>}
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.4rem', flexShrink: 0, paddingTop: isAnomaly ? '0.5rem' : '0' }}>
                  {lockedAccounts.has(account?.id || '') ? (
                    <>
                      <div className="bill-amount-wrapper">
                        <div style={{ textAlign: 'right', padding: '0.75rem 1rem', paddingRight: '2.5rem', color: 'var(--text-secondary)', background: 'rgba(255,255,255,0.02)', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.05)' }}>
                          {amount === 0 ? '-' : amount}
                        </div>
                      </div>
                      {bill.isLoan && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                          <span>Amortering:</span>
                          <span style={{ background: 'rgba(0,0,0,0.2)', padding: '0.2rem 0.5rem', borderRadius: '4px' }}>
                            {amount === 0 ? '-' : normalizedAmort} kr
                          </span>
                        </div>
                      )}
                    </>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', alignItems: 'flex-end' }}>
                      <div className="bill-amount-wrapper">
                        <input 
                          type="number" 
                          value={amount === 0 ? '' : amount} 
                          placeholder="Totalt"
                          onChange={(e) => {
                            const val = e.target.value;
                            const currentAmort = monthData.billAmortization?.[bill.id];
                            handleUpdateAmount(currentMonth, bill.id, val === '' ? 0 : parseFloat(val), currentAmort);
                          }}
                          min="0"
                          style={{ 
                            color: isAnomaly ? '#f43f5e' : 'inherit',
                            borderColor: isAnomaly ? '#f43f5e' : (showWarning ? '#f43f5e' : 'var(--border-color)'),
                            boxShadow: isAnomaly ? '0 0 10px rgba(244, 63, 94, 0.4)' : (showWarning ? '0 0 0 1px #f43f5e' : 'none')
                          }}
                        />
                      </div>
                      {bill.isLoan && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>Varav amortering:</span>
                          <div className="bill-amount-wrapper" style={{ width: '100px' }}>
                            <input 
                              type="number" 
                              value={normalizedAmort === 0 ? '' : normalizedAmort}
                              onChange={(e) => {
                                const amortVal = e.target.value;
                                handleUpdateAmount(currentMonth, bill.id, amount, amortVal === '' ? 0 : parseFloat(amortVal));
                              }}
                              min="0"
                              max={amount}
                              style={{ 
                                fontSize: '0.9rem', padding: '0.4rem 2.5rem 0.4rem 0.5rem', background: 'rgba(0,0,0,0.2)', border: '1px solid var(--border-color)', color: 'var(--text-primary)'
                              }}
                              title="Varav amortering"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {isAnomaly && (
                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                      <button 
                        onClick={() => handleUpdateAmount(currentMonth, bill.id, latestPaid)}
                        style={{ background: 'rgba(59, 130, 246, 0.1)', color: '#60a5fa', border: '1px solid rgba(59, 130, 246, 0.3)', borderRadius: '6px', padding: '0.2rem 0.5rem', cursor: 'pointer', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.25rem' }}
                        title={`Återställ till ${latestPaid} kr`}
                      >
                        ↩️ Ångra
                      </button>
                      <button 
                        onClick={() => handleConfirmAnomaly(currentMonth, bill.id)}
                        style={{ background: 'rgba(16, 185, 129, 0.1)', color: '#34d399', border: '1px solid rgba(16, 185, 129, 0.3)', borderRadius: '6px', padding: '0.2rem 0.5rem', cursor: 'pointer', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.25rem' }}
                        title="Godkänn beloppet"
                      >
                        ✅ OK
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div>
      {showPaywall && <PaywallModal onClose={() => setShowPaywall(false)} />}
      
      {readOnly && (
        <div style={{ 
          background: 'rgba(99, 102, 241, 0.15)', 
          border: '1px solid var(--accent-color)', 
          color: '#fff', 
          padding: '1rem', 
          borderRadius: '12px', 
          marginBottom: '2rem', 
          display: 'flex', 
          alignItems: 'center', 
          gap: '1rem',
          boxShadow: '0 4px 15px rgba(99, 102, 241, 0.2)' 
        }}>
          <div style={{ fontSize: '1.5rem' }}>👀</div>
          <div>
            <h3 style={{ margin: 0, marginBottom: '0.25rem', fontSize: '1.1rem' }}>Demoläge</h3>
            <p style={{ margin: 0, fontSize: '0.9rem', opacity: 0.9 }}>Du tittar just nu på hur SmartEkonomi fungerar. Skapa ett eget konto gratis för att spara din egen data.</p>
          </div>
        </div>
      )}

      {hasProportionalBill && (
        <div style={{ 
          background: 'rgba(59, 130, 246, 0.15)', 
          border: '1px solid rgba(59, 130, 246, 0.3)', 
          color: 'var(--text-primary)', 
          padding: '1rem', 
          borderRadius: '12px', 
          marginBottom: '2rem', 
          display: 'flex', 
          alignItems: 'center', 
          gap: '1rem',
        }}>
          <span style={{ fontSize: '1.5rem' }}>⚖️</span>
          <div style={{ flex: 1 }}>
            <h3 style={{ margin: 0, marginBottom: '0.25rem', fontSize: '1rem' }}>{proportionalInfo}</h3>
            <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
              Du kan uppdatera och kontrollera månadens inkomster under Inställningar {'>'} Inkomster.
            </p>
          </div>
        </div>
      )}



      {showLegacyLockNotice && (
        <div
          role="status"
          data-testid="legacy-lock-notice"
          style={{
            background: 'rgba(59, 130, 246, 0.10)',
            border: '1px solid rgba(59, 130, 246, 0.25)',
            color: 'var(--text-secondary)',
            padding: '0.8rem 1rem',
            borderRadius: '10px',
            marginBottom: '1.5rem',
            display: 'flex',
            alignItems: 'flex-start',
            gap: '0.75rem',
            fontSize: '0.85rem',
            lineHeight: 1.45,
          }}
        >
          <span aria-hidden="true" style={{ fontSize: '1.1rem', lineHeight: 1.2 }}>ℹ️</span>
          <div>
            <div style={{ color: 'var(--text-primary)', fontWeight: 600, marginBottom: '0.2rem' }}>
              Äldre låst månad (före snapshot-stöd)
            </div>
            <div>
              Denna månad låstes innan automatiska månadssnapshots infördes. Beräkningen använder nu den uppdaterade beräkningsmotorn, så vissa summor kan skilja sig från vad som tidigare visades. Inga av dina sparade belopp har ändrats. Låser du upp och låser igen sparas en fast ögonblicksbild.
            </div>
          </div>
        </div>
      )}

      {state.bills.length === 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', alignItems: 'center', width: '100%' }}>
          <OnboardingWizard />
          {!useStore.getState().isDemoMode && (
            <div style={{ marginTop: '2rem', textAlign: 'center', background: 'rgba(0,0,0,0.2)', padding: '2rem', borderRadius: '12px', border: '1px solid var(--border-color)', width: '100%', maxWidth: '600px' }}>
              <h3 style={{ color: 'var(--text-primary)', marginBottom: '0.5rem' }}>Osäker på hur det funkar?</h3>
              <p style={{ color: 'var(--text-secondary)', marginBottom: '1.5rem' }}>Fyll appen med påhittad testdata så du kan utforska Statistik-fliken och se hur en månad ser ut när allt är klart.</p>
              <button 
                onClick={() => useStore.getState().startDemo()}
                style={{ background: 'var(--accent-gradient)', color: '#fff', border: 'none', padding: '1rem 2rem', borderRadius: '8px', fontSize: '1.1rem', fontWeight: 'bold', cursor: 'pointer', boxShadow: '0 4px 15px rgba(99, 102, 241, 0.4)' }}
              >
                🛠️ Starta Demo-läge
              </button>
            </div>
          )}
        </div>
      )}
      {state.bills.length > 0 && state.settings?.showTopTotal !== false && (
        <div style={{ 
          marginBottom: '2rem', 
          padding: '1.5rem', 
          background: 'linear-gradient(145deg, rgba(99, 102, 241, 0.1), rgba(168, 85, 247, 0.1))',
          border: '1px solid rgba(168, 85, 247, 0.2)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
          borderRadius: '16px', 
          textAlign: 'center', 
          boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)'
        }}>
          <div style={{ fontSize: '1.1rem', color: 'var(--text-secondary)', marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '1px' }}>
            Hushållets gemensamma utgifter
          </div>
          <div style={{ fontSize: '2.5rem', fontWeight: 'bold' }}>
            <span className="highlight-value">{totalSum.toLocaleString('sv-SE')} kr</span>
          </div>
          {state.settings?.enableManagementButtons !== false && (
            <button
              onClick={() => handleTogglePayment(currentMonth, TOP_TOTAL_LOCK)}
              style={{
                 marginTop: '1rem',
                 background: handled[TOP_TOTAL_LOCK] ? 'var(--success-color)' : 'transparent',
                 color: handled[TOP_TOTAL_LOCK] ? '#fff' : 'var(--text-secondary)',
                 border: handled[TOP_TOTAL_LOCK] ? '2px solid var(--success-color)' : '2px solid var(--text-secondary)',
                 padding: '0.5rem 1.5rem',
                 borderRadius: '20px',
                 cursor: handled[TOP_TOTAL_LOCK] ? 'default' : 'pointer',
                 fontWeight: 600,
                 fontSize: '0.9rem',
                 display: 'inline-flex',
                 alignItems: 'center',
                 justifyContent: 'center',
                 gap: '0.5rem'
              }}
              disabled={handled[TOP_TOTAL_LOCK]}
            >
              {handled[TOP_TOTAL_LOCK] ? '🔒 Låst' : '✅ Markera som klar'}
            </button>
          )}
        </div>
      )}
      {state.bills.length > 0 && (
          <div style={{ textAlign: 'center', marginBottom: '1.5rem', marginTop: state.settings?.showTopTotal !== false ? '0' : '1.5rem' }}>
            {Object.values(state.months[currentMonth]?.handledPayments || {}).some(v => v) ? (
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', padding: '0.5rem', background: 'rgba(255,255,255,0.05)', borderRadius: '8px', display: 'inline-block' }}>
                🔒 Vissa betalningar är låsta. Lås upp för att kunna hämta historik.
              </div>
            ) : (
              <button 
                onClick={() => handleCopyPrev(currentMonth)}
                style={{ padding: '0.5rem 1rem', fontSize: '0.9rem', background: 'var(--surface-color)' }}
              >
                📄 Hämta siffror från förra månaden
              </button>
            )}
          </div>
      )}
      {state.bills.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '2rem' }}>
          {[...state.accounts].sort((a, b) => a.name.localeCompare(b.name, 'sv')).map(account => renderCategory(account))}
        </div>
      )}
    </div>
  );
}
