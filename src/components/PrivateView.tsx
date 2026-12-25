
import { useState } from 'react';
import { useAuth } from '../AuthContext';
import { useStore } from '../store';
import {
  getBillPaidHistory,
  isBillActiveInMonth,
  isBillMissingInMonth,
  normalizeLoanBreakdown
} from '../engine/rules';
import {
  isLegacyLockedPrivateMonth,
  isPrivateMonthLockedForUser,
  resolvePrivateBillAmountWithSnapshot
} from '../engine/snapshots';

interface Props {
  currentMonth: string;
}

export default function PrivateView({ currentMonth }: Props) {
  const { user: realUser } = useAuth();
  const isDemoMode = useStore(s => s.isDemoMode);
  const user = isDemoMode ? { id: 'demo_user_1', email: 'demo@smartekonomi.se' } : realUser;

  const state = useStore(s => s.state);
  const updatePrivateBillAmount = useStore(s => s.updatePrivateBillAmount);
  const confirmPrivateAnomaly = useStore(s => s.confirmPrivateAnomaly);
  const togglePrivateLock = useStore(s => s.togglePrivateLock);
  
  const [selectedUserId, setSelectedUserId] = useState<string>(user?.id || '');

  if (!user) return <div style={{ color: '#fff', textAlign: 'center', marginTop: '2rem' }}>Logga in för att se dina privata utgifter.</div>;

  const householdProfiles = state.householdProfiles || [];
  const visibleProfiles = householdProfiles.filter(p => p.id === user.id || p.share_private_economy);

  // SE-031: Derivera giltigt activeUserId så kontobyte eller utgång ur demo aldrig fastnar på gammalt ID
  const activeUserId =
    selectedUserId && visibleProfiles.some(p => p.id === selectedUserId)
      ? selectedUserId
      : user.id;
  const isViewingOther = activeUserId !== user.id;

  const monthData = state.privateMonths?.[currentMonth] || { monthId: currentMonth, billAmounts: {}, handledPayments: {} };
  
  const myBills = (state.privateBills || [])
    .filter(
      b =>
        b.userId === activeUserId &&
        (isBillActiveInMonth(b, currentMonth, monthData) || resolvePrivateBillAmountWithSnapshot(b, currentMonth, monthData, activeUserId) > 0)
    )
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'));
  
  const isLocked = isViewingOther || isPrivateMonthLockedForUser(monthData, activeUserId);
  const showLegacyPrivateLockNotice = isLegacyLockedPrivateMonth(monthData, activeUserId, isDemoMode);

  const totalPrivateCost = myBills.reduce((acc, bill) => {
    return acc + resolvePrivateBillAmountWithSnapshot(bill, currentMonth, monthData, activeUserId);
  }, 0);

  return (
    <div style={{ maxWidth: '600px', margin: '0 auto', paddingBottom: '2rem' }}>
      <div style={{ marginBottom: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <div>
          <h2 style={{ color: 'var(--text-primary)', margin: 0, marginBottom: '0.25rem' }}>
            🔒 Privat Ekonomi {!isViewingOther && isLocked && <span title="Månaden är låst" style={{ fontSize: '1rem', marginLeft: '0.5rem' }}>🔒</span>}
          </h2>
          <div style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
            Dessa utgifter delas inte automatiskt med hushållet.
          </div>
        </div>
        
        {visibleProfiles.length > 1 && (
          <select 
            value={activeUserId} 
            onChange={e => setSelectedUserId(e.target.value)}
            style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff', width: '100%', cursor: 'pointer' }}
          >
            {visibleProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id === user.id ? 'Min privata ekonomi' : `${p.email ? p.email.split('@')[0] : 'Hushållsmedlem'}s privata ekonomi`}
              </option>
            ))}
          </select>
        )}
      </div>

      {showLegacyPrivateLockNotice && (
        <div
          role="status"
          data-testid="legacy-private-lock-notice"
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
              Denna privata månad låstes innan automatiska månadssnapshots infördes. Summorna använder den uppdaterade beräkningsmotorn utan att ändra några sparade belopp.{!isViewingOther && ' Låser du upp och låser igen sparas en fast ögonblicksbild.'}
            </div>
          </div>
        </div>
      )}

      {state.settings?.showPrivateTopTotal && myBills.length > 0 && (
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
          <div style={{ fontSize: '1rem', color: 'var(--text-secondary)', marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '1px' }}>
            Total Summa (Privat)
          </div>
          <div style={{ fontSize: '2.5rem', fontWeight: 'bold' }}>
            <span className="highlight-value">{totalPrivateCost.toLocaleString('sv-SE')} kr</span>
          </div>
        </div>
      )}

      {myBills.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: '3rem 2rem' }}>
          <div style={{ fontSize: '3rem', marginBottom: '1rem' }}>🤫</div>
          <h3 style={{ color: 'var(--text-primary)', marginBottom: '0.5rem' }}>Inga privata utgifter</h3>
          <p style={{ color: 'var(--text-secondary)' }}>Gå till Inställningar -&gt; Räkningar för att skapa dina första privata räkningar.</p>
        </div>
      ) : (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', paddingBottom: '0.5rem', borderBottom: '1px solid var(--border-color)' }}>
            <h3 className="card-title" style={{ margin: 0, border: 'none', padding: 0 }}>
              {isViewingOther ? 'Derars privata kostnader' : 'Mina privata kostnader'}
            </h3>
          </div>
          
          <div className="bill-list">
            {myBills.map(bill => {
              const amount = resolvePrivateBillAmountWithSnapshot(bill, currentMonth, monthData, activeUserId);
              const normalizedAmort = bill.isLoan
                ? normalizeLoanBreakdown(amount, monthData.billAmortization?.[bill.id], bill.fixedFee).amortization
                : amount;
              
              // Anomaly detection (SE-032)
              const isConfirmed = monthData.confirmedAnomalies?.[bill.id];
              const paidHistory = getBillPaidHistory(bill, currentMonth, state.privateMonths || {});
              const latestPaid = paidHistory.length > 0 ? paidHistory[paidHistory.length - 1] : bill.defaultAmount;

              let isAnomaly = false;
              let anomalyText = '';
              if (amount > 0 && !isConfirmed && !isLocked) {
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

              const showWarning = !isLocked && isBillMissingInMonth(bill, currentMonth, monthData);

              return (
                <div key={bill.id} className="bill-row" style={{ alignItems: isAnomaly ? 'flex-start' : 'center' }}>
                  <div className="bill-info" style={{ paddingTop: isAnomaly ? '0.5rem' : '0' }}>
                    <div className="bill-name" style={{ color: (showWarning || isAnomaly) ? '#f43f5e' : 'inherit' }}>
                      {bill.name}
                    </div>
                    {!isViewingOther && (
                      <>
                        <div className="bill-meta" style={{ display: 'flex', gap: '1rem', alignItems: 'center', marginTop: '0.25rem' }}>
                          {/* isShared är borttaget eftersom det nu styrs globalt på profilen, men vi behåller koden ifall de gamla ligger kvar */}
                        </div>
                        <div className="bill-meta">
                          {showWarning && <span style={{ color: '#f43f5e', display: 'block', marginTop: '4px', fontWeight: 500 }}>⚠️ Saknas</span>}
                          {isAnomaly && <span style={{ color: '#f43f5e', display: 'block', marginTop: '4px', fontWeight: 500 }}>🚨 {anomalyText}</span>}
                        </div>
                      </>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.4rem', flexShrink: 0, paddingTop: isAnomaly ? '0.5rem' : '0' }}>
                    {isLocked ? (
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
                              updatePrivateBillAmount(currentMonth, bill.id, val === '' ? 0 : parseFloat(val), currentAmort);
                            }}
                            min="0"
                            style={{ 
                              color: isAnomaly ? '#f43f5e' : 'inherit',
                              borderColor: isAnomaly ? '#f43f5e' : (showWarning ? '#f43f5e' : 'var(--border-color)'),
                              boxShadow: isAnomaly ? '0 0 10px rgba(244, 63, 94, 0.4)' : (showWarning ? '0 0 0 1px #f43f5e' : 'none'),
                              width: '100px', 
                              textAlign: 'right' 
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
                                  updatePrivateBillAmount(currentMonth, bill.id, amount, amortVal === '' ? 0 : parseFloat(amortVal));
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
                        onClick={() => updatePrivateBillAmount(currentMonth, bill.id, latestPaid)}
                        style={{ background: 'rgba(59, 130, 246, 0.1)', color: '#60a5fa', border: '1px solid rgba(59, 130, 246, 0.3)', borderRadius: '6px', padding: '0.2rem 0.5rem', cursor: 'pointer', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.25rem' }}
                        title={`Återställ till ${latestPaid} kr`}
                      >
                        ↩️ Ångra
                      </button>
                      <button 
                        onClick={() => confirmPrivateAnomaly(currentMonth, bill.id)}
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

          <div style={{ marginTop: '2rem', paddingTop: '1.5rem', borderTop: '1px solid var(--border-color)', textAlign: 'center' }}>
            {!isViewingOther && isLocked ? (
              <div style={{ padding: '1rem', background: 'rgba(255,255,255,0.05)', borderRadius: '8px', color: 'var(--text-secondary)' }}>
                🔒 Denna månad är låst. Gå till <strong>Inställningar -&gt; 🔒 Lås upp</strong> för att ändra siffrorna.
              </div>
            ) : !isViewingOther && !isLocked ? (
              <>
                <button 
                  onClick={() => togglePrivateLock(currentMonth)}
                  style={{
                    background: 'rgba(16, 185, 129, 0.15)',
                    color: '#34d399',
                    border: '1px solid rgba(16, 185, 129, 0.3)',
                    padding: '0.75rem 1.5rem',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontWeight: 'bold',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                    margin: '0 auto',
                    transition: 'all 0.2s ease'
                  }}
                >
                  ✅ Markera månad som klar
                </button>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.5rem' }}>
                  Låser siffrorna så att du inte råkar ändra dem.
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
