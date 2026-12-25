import { useState, useEffect } from 'react';
import { useAuth } from '../AuthContext';
import { useStore } from '../store';
import { supabase } from '../supabase';
import { exportGDPRDataToExcel } from '../excel';
import { sanitizeLocalStorageForGdpr } from '../utils/gdprSanitizer';
import { isValidStripeRedirectUrl } from '../utils/stripeUrl';

export default function MyPages() {
  const { user, householdId, role, refreshHousehold } = useAuth();
  const toggleSharePrivateEconomy = useStore(s => s.toggleSharePrivateEconomy);
  const settings = useStore(s => s.state.settings);
  const updateSettings = useStore(s => s.updateSettings);
  const householdProfiles = useStore(s => s.state.householdProfiles) || [];
  const paywallActive = useStore(s => s.state.paywallActive);
  const stripeStatus = useStore(s => s.state.stripeStatus);
  const myProfile = householdProfiles.find(p => p.id === user?.id);
  const isSharingPrivate = myProfile?.share_private_economy || false;
  const [membersState, setMembersState] = useState<{ hhId: string | null; list: {id: string, email: string, role: string, created_at?: string}[]; createdBy: string | null }>({
    hhId: null,
    list: [],
    createdBy: null
  });
  const members = membersState.hhId === householdId ? membersState.list : [];
  const householdCreatedBy = membersState.hhId === householdId ? membersState.createdBy : null;
  const setMembers = (updater: (prev: {id: string, email: string, role: string, created_at?: string}[]) => {id: string, email: string, role: string, created_at?: string}[]) => {
    setMembersState(prev => ({
      ...prev,
      hhId: householdId,
      list: updater(prev.hhId === householdId ? prev.list : [])
    }));
  };
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [isPushEnabled, setIsPushEnabled] = useState(false);
  const [pushLoading, setPushLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<'profile' | 'household' | 'settings'>(() => {
    const saved = localStorage.getItem('myPagesActiveTab');
    return (saved === 'profile' || saved === 'household' || saved === 'settings') ? saved : 'profile';
  });

  useEffect(() => {
    localStorage.setItem('myPagesActiveTab', activeTab);
  }, [activeTab]);

  const [confirmModal, setConfirmModal] = useState<{ visible: boolean; title: string; message: string; onConfirm: () => Promise<void> | void }>({ visible: false, title: '', message: '', onConfirm: () => {} });

  const founderId = householdCreatedBy ?? (members.length > 0 ? members[0].id : null);
  const isMeFounder = Boolean(user?.id && founderId === user.id);

  useEffect(() => {
    let active = true;
    if ('serviceWorker' in navigator && 'PushManager' in window) {
      navigator.serviceWorker.ready
        .then(reg => reg.pushManager.getSubscription())
        .then(sub => {
          if (active && sub) setIsPushEnabled(true);
        })
        .catch(() => {});
    }
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    if (!householdId) return;
    Promise.all([
      supabase.from('profiles').select('id, email, role, created_at').eq('household_id', householdId).order('created_at', { ascending: true }),
      supabase.from('households').select('created_by').eq('id', householdId).maybeSingle()
    ]).then(([profilesRes, hhRes]) => {
      if (!active) return;
      setMembersState({
        hhId: householdId,
        list: profilesRes.data || [],
        createdBy: (hhRes.data as { created_by?: string | null } | null)?.created_by ?? null
      });
    }).catch(() => {});
    return () => { active = false; };
  }, [householdId]);

  const handleKickMember = (memberId: string, memberEmail: string) => {
    setConfirmModal({
      visible: true,
      title: 'Kicka ut medlem',
      message: `Är du säker på att du vill ta bort ${memberEmail} från hushållet?`,
      onConfirm: async () => {
        setLoading(true);
        try {
          const { error } = await supabase.rpc('kick_household_member', { target_user_id: memberId });
          if (error) throw error;
          
          setMembers(prev => prev.filter(m => m.id !== memberId));
          setMsg(`✅ ${memberEmail} har tagits bort från hushållet.`);
        } catch (e: unknown) {
          setMsg('❌ Kunde inte ta bort medlem: ' + (e instanceof Error ? e.message : (e as { message?: string })?.message || String(e)));
        } finally {
          setLoading(false);
          setConfirmModal({ visible: false, title: '', message: '', onConfirm: () => {} });
        }
      }
    });
  };
  const [inviteCode, setInviteCode] = useState('');
  
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  const handleJoinHousehold = async () => {
    if (!inviteCode.trim()) return;
    setLoading(true);
    setMsg('');
    try {
      const code = inviteCode.trim();
      
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(code)) {
         throw new Error('Ogiltigt format på koden.');
      }

      const { error } = await supabase.rpc('join_household_by_code', { p_invite_code: code });
      
      if (error) {
        if (error.code === '23503') {
          throw new Error('Kunde inte hitta koden. Är den rättstavad?');
        }
        throw error;
      }

      await refreshHousehold();
      setMsg('✅ Du har gått med i hushållet!');
    } catch (e: unknown) {
      setMsg('❌ ' + (e instanceof Error ? e.message : (e as { message?: string })?.message || String(e)));
    } finally {
      setLoading(false);
    }
  };

  const handleCreateHousehold = async () => {
    if (!user) return;
    setLoading(true);
    try {
      const newHouseholdId = crypto.randomUUID();
      const { error: hhErr } = await supabase.from('households').insert([{ id: newHouseholdId, created_by: user.id }]);
      if (hhErr) throw hhErr;

      // 1. Link profile to the new household FIRST (and clear stale person_account_id) so accounts RLS passes (SE-066)
      const { error: profErr } = await supabase.from('profiles').upsert([{
        id: user.id,
        email: user.email,
        household_id: newHouseholdId,
        role: 'owner',
        person_account_id: null
      }]);
      if (profErr) throw profErr;

      // 2. Insert default accounts now that user_in_household(newHouseholdId) is true
      const newSharedAccId = crypto.randomUUID();
      const newPersonAccId = crypto.randomUUID();
      const defaultPersonName = (user.email || '').split('@')[0] || 'Mitt konto';
      const { error: accErr } = await supabase.from('accounts').insert([
        { id: newSharedAccId, household_id: newHouseholdId, name: 'Gemensamt konto', type: 'shared', transfer_method: 'transfer' },
        { id: newPersonAccId, household_id: newHouseholdId, name: defaultPersonName, type: 'person', transfer_method: 'swish' }
      ]);
      if (accErr) throw accErr;

      // 3. Link profile to the newly created person account
      const { error: linkErr } = await supabase.from('profiles')
        .update({ person_account_id: newPersonAccId })
        .eq('id', user.id);
      if (linkErr) throw linkErr;
      
      await refreshHousehold();
      setMsg('✅ Molnsynk och delning aktiverat!');
    } catch (err: unknown) {
      console.error(err);
      setMsg('❌ Kunde inte skapa hushåll. Försök igen.');
    } finally {
      setLoading(false);
    }
  };

  const handleToggleRole = async (memberId: string, currentRole: string) => {
    const newRole = currentRole === 'owner' ? 'member' : 'owner';
    setLoading(true);
    try {
      const { error } = await supabase.rpc('set_user_role', { target_user_id: memberId, new_role: newRole });
      if (error) throw error;
      
      setMembers(prev => prev.map(m => m.id === memberId ? { ...m, role: newRole } : m));
      setMsg(`✅ Behörighet ändrad! Personen är nu ${newRole === 'owner' ? 'Medägare (full tillgång till gemensamma räkningar)' : 'Medlem (Låst läge)'}.`);
    } catch (e: unknown) {
      const errMessage = e instanceof Error ? e.message : (e as { message?: string })?.message || JSON.stringify(e);
      setMsg('❌ ' + errMessage + '. (Tips: Kör SQL-skriptet för behörigheter om databasen blockerar)');
    } finally {
      setLoading(false);
    }
  };

  const [currentPassword, setCurrentPassword] = useState('');
  
  const verifyCurrentPassword = async () => {
    if (!user?.email || !currentPassword) {
      throw new Error("Du måste ange ditt nuvarande lösenord för att göra ändringar.");
    }
    const { error } = await supabase.auth.signInWithPassword({ email: user.email, password: currentPassword });
    if (error) throw new Error("Nuvarande lösenord är felaktigt.");
  };

  const handleUpdateEmail = async () => {
    const trimmedEmail = newEmail.trim();
    if (!trimmedEmail) return;
    setLoading(true);
    try {
      await verifyCurrentPassword();
      const { data, error } = await supabase.auth.updateUser({ email: trimmedEmail });
      if (error) throw error;
      if (user?.id && data?.user?.email && data.user.email.toLowerCase() === trimmedEmail.toLowerCase()) {
        await supabase.from('profiles').update({ email: trimmedEmail }).eq('id', user.id);
      }
      setMsg('✅ Bekräftelselänk har skickats till både gamla och nya mejlen!');
      setNewEmail('');
      setCurrentPassword('');
    } catch (e: unknown) {
      setMsg('❌ ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  };

  const handleUpdatePassword = async () => {
    if (!newPassword) return;
    if (newPassword.length < 6) {
      setMsg('❌ Det nya lösenordet måste vara minst 6 tecken långt.');
      return;
    }
    if (confirmNewPassword !== newPassword) {
      setMsg('❌ Lösenorden matchar inte.');
      return;
    }
    setLoading(true);
    try {
      await verifyCurrentPassword();
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      setMsg('✅ Lösenordet har ändrats!');
      setNewPassword('');
      setConfirmNewPassword('');
      setCurrentPassword('');
    } catch (e: unknown) {
      setMsg('❌ ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  };


  const handleDeleteAccount = () => {
    const hasActiveSub = stripeStatus === 'active' || stripeStatus === 'past_due';
    const subWarning = hasActiveSub
      ? ' OBS: Ditt hushåll har en aktiv prenumeration – avsluta den först via "Hantera Prenumeration" så att inga fler betalningar dras.'
      : '';
    setConfirmModal({
      visible: true,
      title: 'Radera konto',
      message: `Är du HELT säker? Detta kommer radera ditt inlogg, din profil och alla dina privata räkningar för alltid. Detta går inte att ångra.${subWarning}`,
      onConfirm: async () => {
        setLoading(true);
        try {
          const { error } = await supabase.rpc('delete_user');
          if (error) throw error;
          
          try {
            await supabase.auth.signOut({ scope: 'local' });
          } catch {
            // Användaren är redan raderad på servern; ignorera ev. 401/403 från signOut
          }
          setConfirmModal({ visible: false, title: '', message: '', onConfirm: () => {} });
        } catch (e: unknown) {
          setMsg('❌ ' + (e instanceof Error ? e.message : (e as { message?: string })?.message || String(e)));
          setLoading(false);
          setConfirmModal({ visible: false, title: '', message: '', onConfirm: () => {} });
        }
      }
    });
  };

  const handleExportData = async () => {
    setLoading(true);
    try {
      setMsg('Laddar ner all din data... ⏳');
      
      const userId = user?.id;
      if (!userId) throw new Error("Kunde inte identifiera användaren.");

      // 1. Profil
      const { data: profileData } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
      
      // 2. Push-prenumerationer
      const { data: pushData } = await supabase.from('push_subscriptions').select('*').eq('user_id', userId);
      
      // 3. Agent Sessions
      const { data: agentData } = await supabase.from('agent_sessions').select('*').eq('agent_id', userId);
      
      // 4. Chat Sessions (ärenden man varit tilldelad)
      const { data: chatData } = await supabase.from('chat_sessions').select('*').eq('assigned_to', userId);

      // 5. LocalStorage – enbart strikt allowlistade UI-inställningar (aldrig auth-tokens, SE-038)
      const rawLocalStorage: Record<string, string> = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key) {
          rawLocalStorage[key] = localStorage.getItem(key) || '';
        }
      }
      const localStorageData = sanitizeLocalStorageForGdpr(rawLocalStorage);

      const gdprData = {
        state: useStore.getState().state,
        userId: userId,
        profile: profileData,
        pushSubscriptions: pushData || [],
        chatSessions: chatData || [],
        agentSessions: agentData || [],
        localStorageData: localStorageData
      };

      await exportGDPRDataToExcel(gdprData);
      setMsg('✅ All din data har laddats ner som en Excel-fil!');
    } catch (e: unknown) {
      setMsg('❌ Kunde inte exportera data: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  };

  const handleToggleShare = async () => {
    const newState = !isSharingPrivate;
    try {
      await toggleSharePrivateEconomy(newState);
      setMsg(newState ? '✅ Din privata ekonomi delas nu med hushållet.' : '✅ Din privata ekonomi är nu privat igen.');
    } catch (e: unknown) {
      setMsg('❌ Fel: ' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const waitForServiceWorkerReady = async (timeoutMs = 8000): Promise<ServiceWorkerRegistration> => {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Push-tjänsten (Service Worker) svarade inte i tid. Ladda om sidan och försök igen.')), timeoutMs)
      )
    ]);
  };

  const handleTogglePush = async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setMsg('❌ Din webbläsare stödjer inte push-notiser här. På iPhone/iPad måste appen först läggas till på hemskärmen.');
      return;
    }

    setPushLoading(true);
    setMsg('');
    try {
      if (isPushEnabled) {
        const reg = await waitForServiceWorkerReady();
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await sub.unsubscribe();
          const { error: delErr } = await supabase
            .from('push_subscriptions')
            .delete()
            .eq('user_id', user?.id)
            .contains('subscription', { endpoint: sub.endpoint });
          if (delErr) throw delErr;
        }
        setIsPushEnabled(false);
        setMsg('✅ Push-notiser avaktiverade.');
      } else {
        const result = await Notification.requestPermission();
        if (result === 'granted') {
          const reg = await waitForServiceWorkerReady();
          const vapidKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;
          if (!vapidKey) throw new Error("VAPID-nyckel saknas i .env filen (VITE_VAPID_PUBLIC_KEY).");
          
          const urlBase64ToUint8Array = (base64String: string) => {
            const padding = '='.repeat((4 - base64String.length % 4) % 4);
            const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
            const rawData = window.atob(base64);
            const outputArray = new Uint8Array(rawData.length);
            for (let i = 0; i < rawData.length; ++i) {
              outputArray[i] = rawData.charCodeAt(i);
            }
            return outputArray;
          };

          const existingSub = await reg.pushManager.getSubscription();
          const sub = existingSub || await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(vapidKey)
          });

          const subJson = JSON.parse(JSON.stringify(sub));
          // Deduplicera per (user_id, endpoint) före ny insättning (SE-053)
          if (subJson?.endpoint && user?.id) {
            const { error: cleanErr } = await supabase
              .from('push_subscriptions')
              .delete()
              .eq('user_id', user.id)
              .contains('subscription', { endpoint: subJson.endpoint });
            if (cleanErr) throw cleanErr;
          }
          
          const { error: insErr } = await supabase.from('push_subscriptions').insert([{
            user_id: user?.id,
            subscription: subJson
          }]);
          if (insErr) throw insErr;
          
          setIsPushEnabled(true);
          setMsg('✅ Push-notiser är nu aktiverade på denna enhet!');
        } else {
          setMsg('❌ Du nekade tillåtelse för notiser i webbläsaren.');
        }
      }
    } catch (e: unknown) {
      setMsg('❌ Fel: ' + (e instanceof Error ? e.message : (e as { message?: string })?.message || String(e)));
    } finally {
      setPushLoading(false);
    }
  };

  const handleTestPush = async () => {
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification('Testnotis från SmartEkonomi 💸', {
        body: 'Det fungerar! Denna enhet kan nu ta emot påminnelser.',
        icon: '/icon-192x192.png',
        badge: '/icon-192x192.png'
      });
      setMsg('✅ Skickade en testnotis!');
    } catch (e: unknown) {
      setMsg('❌ Fel vid test av notis: ' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleManageSubscription = async () => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        throw new Error('Din session har gått ut. Ladda om sidan och logga in igen.');
      }
      const res = await fetch('/api/create-portal', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ householdId }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Kunde inte öppna prenumerationsportalen.');
      }
      if (!isValidStripeRedirectUrl(data.url)) {
        throw new Error('Ogiltig portallänk från servern.');
      }
      window.location.href = data.url;
    } catch (e: unknown) {
      setMsg('❌ Kunde inte öppna prenumeration: ' + (e instanceof Error ? e.message : String(e)));
      setLoading(false);
    }
  };

  return (
    <>
      {confirmModal.visible && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(11, 15, 25, 0.95)', backdropFilter: 'blur(8px)',
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          zIndex: 9999, padding: '2rem', textAlign: 'center'
        }}>
          <div style={{ background: 'rgba(30, 41, 59, 0.9)', border: '1px solid rgba(244, 63, 94, 0.3)', borderRadius: '16px', padding: '2rem', maxWidth: '400px', width: '100%', boxShadow: '0 10px 25px rgba(0,0,0,0.5)' }}>
            <h3 style={{ color: '#f43f5e', fontSize: '1.5rem', marginBottom: '1rem' }}>{confirmModal.title}</h3>
            <p style={{ color: '#f1f5f9', marginBottom: '2rem', fontSize: '1rem', lineHeight: '1.5' }}>{confirmModal.message}</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <button 
                onClick={() => confirmModal.onConfirm()}
                disabled={loading}
                style={{ background: '#f43f5e', color: 'white', padding: '0.75rem 2.5rem', border: 'none', borderRadius: '8px', cursor: loading ? 'not-allowed' : 'pointer', opacity: loading ? 0.6 : 1, fontWeight: 'bold', fontSize: '1.1rem', boxShadow: '0 4px 15px rgba(244, 63, 94, 0.4)' }}
              >
                {loading ? 'Arbetar...' : 'Ja, jag är säker'}
              </button>
              <button 
                onClick={() => setConfirmModal({ visible: false, title: '', message: '', onConfirm: () => {} })}
                disabled={loading}
                style={{ background: 'transparent', color: 'var(--text-secondary)', padding: '0.75rem', border: '1px solid var(--text-secondary)', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold', fontSize: '1rem' }}
              >
                Avbryt
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="card" style={{ maxWidth: '600px', margin: '0 auto', marginTop: '2rem' }}>

      <h2 style={{ marginBottom: '1.5rem' }}>Mina Sidor</h2>
      
      <div style={{ marginBottom: '2rem', padding: '1rem', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
        <strong>Inloggad som:</strong> <span style={{ color: 'var(--accent-color)' }}>{user?.email}</span>
      </div>

      {msg && <div style={{ marginBottom: '1.5rem', padding: '1rem', background: 'rgba(0,0,0,0.3)', borderRadius: '8px', borderLeft: '4px solid var(--accent-color)' }}>{msg}</div>}

      <div style={{ display: 'flex', gap: '0.5rem', borderBottom: '1px solid var(--border-color)', marginBottom: '1.5rem', paddingBottom: '0.5rem', overflowX: 'auto' }}>
        <button 
          onClick={() => setActiveTab('profile')}
          style={{ background: activeTab === 'profile' ? 'rgba(99,102,241,0.15)' : 'transparent', border: activeTab === 'profile' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: activeTab === 'profile' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: activeTab === 'profile' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
        >
          👤 Profil
        </button>
        <button 
          onClick={() => setActiveTab('household')}
          style={{ background: activeTab === 'household' ? 'rgba(99,102,241,0.15)' : 'transparent', border: activeTab === 'household' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: activeTab === 'household' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: activeTab === 'household' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
        >
          🏠 Hushåll
        </button>
        <button 
          onClick={() => setActiveTab('settings')}
          style={{ background: activeTab === 'settings' ? 'rgba(99,102,241,0.15)' : 'transparent', border: activeTab === 'settings' ? '1px solid rgba(99,102,241,0.4)' : '1px solid transparent', borderRadius: '8px', color: activeTab === 'settings' ? 'var(--accent-color)' : 'var(--text-secondary)', fontWeight: activeTab === 'settings' ? 'bold' : 'normal', fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap', padding: '0.4rem 0.8rem', flexShrink: 0 }}
        >
          ⚙️ Premium
        </button>
      </div>

      {activeTab === 'household' && householdId && (
        <div style={{ marginBottom: '2.5rem', paddingBottom: '2.5rem', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
          <h3 style={{ color: 'var(--text-primary)', marginBottom: '1rem' }}>🔒 Integritet och Delning</h3>

          <div style={{ background: 'rgba(255,255,255,0.05)', padding: '1rem', borderRadius: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1rem' }}>
            <div>
              <div style={{ fontWeight: 'bold' }}>Delning av privat ekonomi</div>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                {isSharingPrivate 
                  ? 'Din privata ekonomi är just nu synlig för andra i hushållet.' 
                  : 'Gör så att andra i hushållet kan välja att se dina privata räkningar.'}
              </div>
            </div>
            <button 
              onClick={handleToggleShare}
              style={{ 
                background: isSharingPrivate ? 'transparent' : 'var(--success-color)', 
                color: isSharingPrivate ? '#f43f5e' : '#fff',
                border: isSharingPrivate ? '1px solid #f43f5e' : 'none',
                padding: '0.75rem 1rem', 
                borderRadius: '8px', 
                cursor: 'pointer',
                fontWeight: 'bold',
                whiteSpace: 'nowrap'
              }}
            >
              {isSharingPrivate ? 'Sluta dela privat ekonomi' : 'Dela min privata ekonomi'}
            </button>
          </div>
        </div>
      )}

      {activeTab === 'settings' && householdId && (
        <div style={{ marginBottom: '2.5rem', paddingBottom: '2.5rem', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
          <h3 style={{ color: 'var(--text-primary)', marginBottom: '1rem', marginTop: '1.5rem' }}>🔔 Påminnelser (Push-notiser)</h3>
          <div style={{ background: 'rgba(255,255,255,0.05)', padding: '1rem', borderRadius: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
            <div>
              <div style={{ fontWeight: 'bold' }}>Få en notis på denna enhet</div>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                {isPushEnabled 
                  ? 'Du får notiser till denna enhet när hushållet har obetalda räkningar (Gäller det datum du valt nedan).' 
                  : 'Slå på detta för att telefonen/datorn ska plinga om ni glömt låsa månaden.'}
              </div>
            </div>
            
            <div style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '1rem', marginTop: '0.5rem', marginBottom: '0.5rem' }}>
              <label style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>Vilket datum ska vi påminna?</label>
              <select 
                value={settings?.reminderDay || 25}
                onChange={async (e) => {
                  setLoading(true);
                  try {
                    const ok = await updateSettings({ reminderDay: parseInt(e.target.value, 10) });
                    if (ok) {
                      setMsg('✅ Påminnelsedatum har uppdaterats!');
                    } else {
                      setMsg('❌ Kunde inte spara påminnelsedatum. Kontrollera din anslutning.');
                    }
                  } catch (err: unknown) {
                    setMsg('❌ Fel: ' + (err instanceof Error ? err.message : String(err)));
                  } finally {
                    setLoading(false);
                  }
                }}
                style={{ 
                  padding: '0.5rem', 
                  borderRadius: '4px', 
                  border: '1px solid var(--border-color)', 
                  background: 'rgba(0,0,0,0.2)', 
                  color: '#fff',
                  cursor: 'pointer'
                }}
              >
                {Array.from({length: 31}, (_, i) => i + 1).map(day => (
                  <option key={day} value={day}>Den {day}:e varje månad</option>
                ))}
              </select>
            </div>

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {isPushEnabled && (
                <button 
                  onClick={handleTestPush}
                  style={{ 
                    background: 'rgba(255,255,255,0.1)', 
                    color: '#fff',
                    border: '1px solid var(--border-color)',
                    padding: '0.75rem 1rem', 
                    borderRadius: '8px', 
                    cursor: 'pointer',
                    fontWeight: 'bold',
                    whiteSpace: 'nowrap'
                  }}
                >
                  🔔 Testa Notis
                </button>
              )}
              <button 
                onClick={handleTogglePush}
                disabled={pushLoading}
                style={{ 
                  background: isPushEnabled ? 'transparent' : 'var(--accent-gradient)', 
                  color: isPushEnabled ? '#f43f5e' : '#fff',
                  border: isPushEnabled ? '1px solid #f43f5e' : 'none',
                  padding: '0.75rem 1rem', 
                  borderRadius: '8px', 
                  cursor: 'pointer',
                  fontWeight: 'bold',
                  whiteSpace: 'nowrap'
                }}
              >
                {pushLoading ? 'Laddar...' : (isPushEnabled ? 'Stäng av notiser' : 'Aktivera Push-notiser')}
              </button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'settings' && householdId && paywallActive && (
        <div style={{ marginBottom: '2.5rem', paddingBottom: '2.5rem', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
          <h3 style={{ color: 'var(--text-primary)', marginBottom: '1rem' }}>💎 Prenumeration</h3>
          <div style={{ background: 'rgba(255,255,255,0.05)', padding: '1rem', borderRadius: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
            <div>
              <div style={{ fontWeight: 'bold' }}>Hantera Premium</div>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                Byt betalkort, ladda ner kvitton eller avsluta din prenumeration.
              </div>
            </div>
            <button 
              onClick={handleManageSubscription}
              disabled={loading}
              style={{ 
                background: 'var(--accent-gradient)', 
                color: '#fff',
                border: 'none',
                padding: '0.75rem 1.5rem', 
                borderRadius: '8px', 
                cursor: 'pointer',
                fontWeight: 'bold',
                whiteSpace: 'nowrap'
              }}
            >
              Hantera Prenumeration
            </button>
          </div>
        </div>
      )}

      {activeTab === 'profile' && (
      <div style={{ marginBottom: '2.5rem', paddingBottom: '2.5rem', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
        <h3 style={{ color: 'var(--text-primary)', marginBottom: '1rem' }}>⚙️ Hantera inloggning</h3>
        
        <p style={{ color: 'var(--text-secondary)', marginBottom: '1rem', fontSize: '0.9rem' }}>
          För din säkerhet måste du ange ditt nuvarande lösenord för att byta e-post eller lösenord.
        </p>
        
        <div style={{ marginBottom: '1rem' }}>
          <input 
            type="password" 
            placeholder="Ditt nuvarande lösenord..." 
            value={currentPassword} 
            onChange={e => setCurrentPassword(e.target.value)}
            style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
          />
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
          <input 
            type="email" 
            placeholder="Ny e-postadress..." 
            value={newEmail} 
            onChange={e => setNewEmail(e.target.value)}
            style={{ flex: 1, padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
          />
          <button onClick={handleUpdateEmail} disabled={loading} style={{ padding: '0.75rem 1rem', background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer' }}>Byt Mejladress</button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          <input 
            type="password" 
            placeholder="Nytt lösenord (minst 6 tecken)..." 
            value={newPassword} 
            onChange={e => setNewPassword(e.target.value)}
            style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
          />
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <input 
              type="password" 
              placeholder="Bekräfta nytt lösenord..." 
              value={confirmNewPassword} 
              onChange={e => setConfirmNewPassword(e.target.value)}
              style={{ flex: 1, padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
            <button onClick={handleUpdatePassword} disabled={loading} style={{ padding: '0.75rem 1rem', background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer' }}>Byt Lösenord</button>
          </div>
        </div>
      </div>
      )}

      {activeTab === 'household' && !householdId && (
        <div style={{ marginBottom: '2rem' }}>
          <h3 style={{ color: 'var(--text-primary)', marginBottom: '0.5rem' }}>☁️ Säkra din data i molnet</h3>
          <p style={{ color: 'var(--text-secondary)', marginBottom: '1.5rem' }}>
            Din data sparas just nu bara på den här enheten. Klicka på knappen nedan för att ladda upp din ekonomi till ditt säkra moln. Du får då även en inbjudningskod om du vill bjuda in fler till hushållet.
          </p>
          
          <div style={{ display: 'flex', gap: '1rem', flexDirection: 'column' }}>
            <button onClick={handleCreateHousehold} disabled={loading} style={{ padding: '1rem', background: 'var(--success-color)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 'bold', cursor: 'pointer' }}>
              Aktivera molnsynk & Skapa inbjudningskod
            </button>
            
            <div style={{ textAlign: 'center', margin: '0.5rem 0', color: 'var(--text-secondary)' }}>eller</div>
            
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <input 
                type="text" 
                placeholder="Klistra in inbjudningskod..." 
                value={inviteCode} 
                onChange={e => setInviteCode(e.target.value)}
                style={{ flex: 1, padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
              />
              <button onClick={handleJoinHousehold} disabled={loading} style={{ padding: '0.75rem 1.5rem', background: 'var(--accent-color)', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 'bold', cursor: 'pointer' }}>
                Gå med
              </button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'household' && householdId && (
        <div style={{ marginBottom: '2rem' }}>
          {role === 'owner' && (
            <>
              <h3 style={{ color: 'var(--success-color)', marginBottom: '0.5rem' }}>✅ Hushållet är sparat i molnet</h3>
              <p style={{ color: 'var(--text-secondary)', marginBottom: '1rem' }}>
                För att bjuda in en medlem, be personen registrera ett eget konto och sedan ange koden nedan:
              </p>
              <div style={{ padding: '1rem', background: 'rgba(0,0,0,0.5)', borderRadius: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2rem' }}>
                <code style={{ color: '#fff', fontSize: '1.1rem', wordBreak: 'break-all', marginRight: '1rem' }}>{householdId}</code>
                <button 
                  onClick={() => {
                    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                      void navigator.clipboard.writeText(householdId)
                        .then(() => setMsg('Kopierat till urklipp!'))
                        .catch(() => setMsg('Kunde inte kopiera automatiskt — markera och kopiera koden manuellt.'));
                    }
                  }}
                  style={{ background: 'var(--accent-color)', color: '#fff', border: 'none', padding: '0.5rem 1rem', borderRadius: '4px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                >
                  Kopiera
                </button>
              </div>
            </>
          )}

          <h3 style={{ color: 'var(--text-primary)', marginBottom: '0.5rem', marginTop: '1.5rem' }}>👥 Hushållets medlemmar</h3>
          
          <div style={{ padding: '1rem', background: isMeFounder ? 'rgba(16, 185, 129, 0.1)' : 'rgba(255, 255, 255, 0.05)', borderRadius: '8px', borderLeft: isMeFounder ? '4px solid var(--success-color)' : '4px solid var(--text-secondary)', marginBottom: '1rem' }}>
            {isMeFounder ? (
              <>
                <strong style={{ color: 'var(--success-color)', fontSize: '1.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>👑 Detta är ditt hushåll</strong>
                <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginTop: '0.25rem' }}>Du är grundaren och äger därmed datan. Du har full kontroll över vilka som får vara med.</p>
              </>
            ) : (
              <>
                <strong style={{ color: '#fff', fontSize: '1.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>🏠 Inbjuden medlem</strong>
                <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginTop: '0.25rem' }}>Du är en inbjuden medlem i detta hushåll.</p>
              </>
            )}
          </div>
          <div style={{ background: 'rgba(255,255,255,0.05)', borderRadius: '8px', overflow: 'hidden' }}>
            {members.map((m) => {
              const isFounder = m.id === founderId;
              return (
              <div key={m.id} style={{ display: 'flex', flexDirection: 'column', gap: '1rem', padding: '1rem', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                <div>
                  <div style={{ color: '#fff', wordBreak: 'break-all' }}>{m.email} {m.id === user?.id && '(Du)'} {isFounder && '👑 (Grundare)'}</div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{m.role === 'owner' ? 'Medägare' : 'Medlem'}</div>
                </div>
                
                <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
                  {role === 'owner' && m.id !== user?.id && !isFounder && (
                    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', flex: '1 1 auto', justifyContent: 'flex-start' }}>
                    <button 
                      onClick={() => handleToggleRole(m.id, m.role)}
                      disabled={loading}
                      style={{ flex: '1 1 auto', background: 'rgba(255,255,255,0.1)', color: '#fff', border: 'none', padding: '0.5rem 0.8rem', borderRadius: '4px', cursor: 'pointer', fontSize: '0.85rem' }}
                    >
                      {m.role === 'owner' ? 'Gör till Medlem' : 'Gör till Medägare'}
                    </button>
                    <button 
                      onClick={() => handleKickMember(m.id, m.email)}
                      disabled={loading}
                      style={{ flex: '1 1 auto', background: '#f43f5e', color: '#fff', border: 'none', padding: '0.5rem 0.8rem', borderRadius: '4px', cursor: 'pointer', fontSize: '0.85rem' }}
                    >
                      Kicka ut
                    </button>
                  </div>
                  )}
                </div>
              </div>
            )})}
          </div>
        </div>
      )}

      {activeTab === 'profile' && (
      <div style={{ marginTop: '2rem', paddingTop: '2rem', borderTop: '1px solid var(--border-color)' }}>
        <h3 style={{ color: '#f43f5e', marginBottom: '0.5rem' }}>Farlig zon</h3>
        <p style={{ color: 'var(--text-secondary)', marginBottom: '1rem', fontSize: '0.9rem' }}>
          Dessa åtgärder kan inte ångras.
        </p>
        
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {householdId && (
            isMeFounder ? (
              <div style={{ background: 'rgba(255,255,255,0.05)', padding: '1rem', borderRadius: '8px', borderLeft: '4px solid var(--accent-color)' }}>
                <strong style={{ color: '#fff', fontSize: '1.1rem' }}>👑 Ditt hushåll</strong>
                <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginTop: '0.5rem', lineHeight: 1.5 }}>
                  Du har full kontroll över vilka som får vara med.
                </p>
              </div>
            ) : (
              <button 
                onClick={() => {
                  setConfirmModal({
                    visible: true,
                    title: 'Lämna hushåll',
                    message: 'Är du säker på att du vill lämna hushållet? Du får då en helt tom app för dig själv.',
                    onConfirm: async () => {
                      await handleCreateHousehold();
                      setConfirmModal({ visible: false, title: '', message: '', onConfirm: () => {} });
                    }
                  });
                }} 
                disabled={loading} 
                style={{ padding: '0.75rem 1rem', background: 'transparent', color: '#f43f5e', border: '1px solid #f43f5e', borderRadius: '8px', cursor: 'pointer' }}
              >
                🚪 Lämna och skapa eget hushåll
              </button>
            )
          )}

          <div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '1.25rem', marginTop: '1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <h4 style={{ margin: 0, color: '#fff', fontSize: '1.05rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span>🛡️</span> Din data, dina rättigheter (GDPR)
            </h4>
            <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              Vi värnar om din integritet. Här har du full kontroll över den information vi har sparat om dig.
            </p>
            <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              <li><strong>Exportera:</strong> Laddar ner en fullständig, maskinläsbar kopia (Excel) av precis all din personliga data (profil, ekonomi, inställningar och historik).</li>
              <li><strong>Radera:</strong> Innebär en oåterkallelig borttagning. Tack vare vår strikta databas-arkitektur utplånas din användare och all relaterad data omedelbart från samtliga servrar, utan att lämna några spår.</li>
            </ul>
          </div>

          <button 
            onClick={handleExportData} 
            disabled={loading} 
            style={{ padding: '0.75rem 1rem', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
          >
            📊 Exportera all min data (Excel)
          </button>

          <button 
            onClick={handleDeleteAccount} 
            disabled={loading} 
            style={{ padding: '0.75rem 1rem', background: '#f43f5e', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
          >
            🗑️ Radera mitt konto för alltid
          </button>
        </div>
      </div>
      )}

    </div>
    </>
  );
}
