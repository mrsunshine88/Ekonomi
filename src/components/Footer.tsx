import { useState, useEffect } from 'react';
import InfoModal from './InfoModal';
import SubscriptionFeaturesModal from './SubscriptionFeaturesModal';
import AboutModal from './AboutModal';
import { useStore } from '../store';
import { supabase } from '../supabase';

export default function Footer() {
  const [modalType, setModalType] = useState<'tos' | 'privacy' | 'contact' | 'features' | 'faq' | 'about' | null>(null);
  const storePaywallActive = useStore(s => s.state.paywallActive);
  const [localPaywallActive, setLocalPaywallActive] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const fetchPaywall = async () => {
      try {
        const { data } = await supabase.from('global_settings').select('value').eq('key', 'paywall_active').maybeSingle();
        if (!cancelled) {
          setLocalPaywallActive(data?.value === 'true');
        }
      } catch {
        // Ignorera nätverksfel i sidfoten
      }
    };
    void fetchPaywall();
    return () => { cancelled = true; };
  }, []);

  const paywallActive = storePaywallActive || localPaywallActive;

  return (
    <>
      <footer style={{
        marginTop: 'auto',
        padding: '3rem 1rem 2rem 1rem',
        background: 'transparent',
        textAlign: 'center',
      }}>
        <div style={{
          display: 'flex',
          justifyContent: 'center',
          flexWrap: 'wrap',
          gap: '1.5rem',
          marginBottom: '1rem',
        }}>

          <button 
            onClick={() => setModalType('tos')}
            style={{ fontSize: '0.85rem', padding: '0.5rem 1rem' }}
          >
            Användarvillkor
          </button>
          <button 
            onClick={() => setModalType('privacy')}
            style={{ fontSize: '0.85rem', padding: '0.5rem 1rem' }}
          >
            Integritetspolicy
          </button>
          <button 
            onClick={() => setModalType('contact')}
            style={{ fontSize: '0.85rem', padding: '0.5rem 1rem' }}
          >
            Kontakt
          </button>
          <button 
            onClick={() => setModalType('faq')}
            style={{ fontSize: '0.85rem', padding: '0.5rem 1rem' }}
          >
            Frågor & Svar (FAQ)
          </button>
          <button 
            onClick={() => setModalType('features')}
            style={{ fontSize: '0.85rem', padding: '0.5rem 1rem', color: paywallActive ? '#10b981' : 'inherit', fontWeight: paywallActive ? 'bold' : 'normal' }}
          >
            {paywallActive ? 'Prenumerera (14 dagar gratis)' : 'Appens Fördelar (Gratis)'}
          </button>
          <button 
            onClick={() => setModalType('about')}
            style={{ 
              fontSize: '0.85rem', 
              padding: '0.5rem 1rem', 
              color: 'var(--text-primary)', 
              background: 'rgba(255, 255, 255, 0.05)', 
              border: '1px solid rgba(255, 255, 255, 0.1)', 
              borderRadius: '8px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontFamily: 'inherit',
              cursor: 'pointer'
            }}
          >
            Om Oss
          </button>
        </div>
        <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
          &copy; {new Date().getFullYear()} SmartEkonomi. Alla rättigheter förbehållna.
        </div>
      </footer>

      {modalType && modalType !== 'features' && modalType !== 'about' && (
        <InfoModal type={modalType} onClose={() => setModalType(null)} />
      )}
      
      {modalType === 'features' && (
        <SubscriptionFeaturesModal paywallActive={paywallActive} onClose={() => setModalType(null)} />
      )}

      {modalType === 'about' && (
        <AboutModal onClose={() => setModalType(null)} />
      )}
    </>
  );
}
