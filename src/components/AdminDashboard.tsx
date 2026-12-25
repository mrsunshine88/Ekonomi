import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from '../store';
import type { PresenceEntry } from '../store';
import { supabase } from '../supabase';
import {
  AUTHENTICATED_STUCK_THRESHOLDS,
  formatQueueWaitTime,
  getStuckSessions,
  normalizeAdminUserRow,
  resolveLastActivity,
  validateStripeSecretInputs,
} from '../adminHelpers';
import type { AdminUserRow, RawAdminUserRow } from '../adminHelpers';
import {
  filterFreshPresenceSessions,
  resolveUserPresenceStatus,
} from '../utils/presenceHelpers';

function getErrorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'object' && e !== null && 'message' in e) {
    return String((e as { message: unknown }).message);
  }
  return JSON.stringify(e);
}

// ─── Funnel config ──────────────────────────────────────────────────────────
const FUNNEL_STEPS = [
  { event: 'page_view',           label: 'Besök',              icon: '🌐', color: '#6366f1' },
  { event: 'demo_start',          label: 'Startade Demo',      icon: '🛠️', color: '#8b5cf6' },
  { event: 'register_start',      label: 'Öppnade Registrering', icon: '📝', color: '#a855f7' },
  { event: 'register_complete',   label: 'Konto skapat',       icon: '✅', color: '#10b981' },
  { event: 'bank_upload_complete',label: 'Laddade upp bankfil', icon: '🏦', color: '#3b82f6' },
  { event: 'onboarding_complete', label: 'Slutförde Onboarding',icon: '🎉', color: '#f59e0b' },
  { event: 'premium_complete',    label: 'Blev betalande',     icon: '💎', color: '#f43f5e' },
] as const;


// ─── Support Queue Widget ────────────────────────────────────────────────────
function SupportQueueWidget() {
  const [waitingChat, setWaitingChat] = useState(0);
  const [waitingSupport, setWaitingSupport] = useState(0);
  const [waitingInfo, setWaitingInfo] = useState(0);
  const [chatOldestMs, setChatOldestMs] = useState<number | null>(null);
  const [supportOldestMs, setSupportOldestMs] = useState<number | null>(null);
  const [infoOldestMs, setInfoOldestMs] = useState<number | null>(null);
  const [agentCount, setAgentCount] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fetchQueueStats = useCallback(async () => {
    const { data } = await supabase
      .from('chat_sessions')
      .select('created_at, ticket_type, inbound_address')
      .eq('status', 'waiting');

    if (data) {
      let chat = 0;
      let support = 0;
      let info = 0;
      let chatOldest: number | null = null;
      let supportOldest: number | null = null;
      let infoOldest: number | null = null;

      for (const d of data) {
        const dMs = Date.parse(d.created_at);
        if (Number.isNaN(dMs)) continue;
        if (d.ticket_type === 'email') {
          if (d.inbound_address?.includes('info@')) {
            info++;
            if (infoOldest === null || dMs < infoOldest) infoOldest = dMs;
          } else {
            support++;
            if (supportOldest === null || dMs < supportOldest) supportOldest = dMs;
          }
        } else {
          chat++;
          if (chatOldest === null || dMs < chatOldest) chatOldest = dMs;
        }
      }

      setWaitingChat(chat);
      setWaitingSupport(support);
      setWaitingInfo(info);
      setChatOldestMs(chatOldest);
      setSupportOldestMs(supportOldest);
      setInfoOldestMs(infoOldest);
    }

    try {
      const { data: agents } = await supabase
        .from('agent_sessions')
        .select('status')
        .neq('status', 'offline');
      setAgentCount(agents?.length ?? 0);
    } catch {
      // agent_sessions kanske inte finns än (SQL ej kört)
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void fetchQueueStats();
    });
    const pollInterval = setInterval(() => void fetchQueueStats(), 15000);
    const tickInterval = setInterval(() => setNowMs(Date.now()), 1000);

    const channel = supabase.channel('admin_queue_stats')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_sessions' }, fetchQueueStats)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'agent_sessions' }, fetchQueueStats)
      .subscribe();

    return () => {
      cancelled = true;
      clearInterval(pollInterval);
      clearInterval(tickInterval);
      supabase.removeChannel(channel);
    };
  }, [fetchQueueStats]);

  const longestWaitChat = chatOldestMs !== null ? formatQueueWaitTime(nowMs - chatOldestMs) : null;
  const longestWaitSupport = supportOldestMs !== null ? formatQueueWaitTime(nowMs - supportOldestMs) : null;
  const longestWaitInfo = infoOldestMs !== null ? formatQueueWaitTime(nowMs - infoOldestMs) : null;

  const renderQueueCard = (title: string, icon: string, count: number, longestWait: string | null, themeColor: string) => (
    <div style={{ marginBottom: '1.5rem', padding: '1.5rem', background: `rgba(${themeColor},0.05)`, borderRadius: '12px', border: `1px solid rgba(${themeColor},0.2)` }}>
      <h3 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <span>{icon}</span> {title}
      </h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '1rem' }}>
        <div style={{ background: count > 0 ? 'rgba(245,158,11,0.12)' : 'rgba(16,185,129,0.08)', padding: '1rem', borderRadius: '8px', border: `1px solid ${count > 0 ? 'rgba(245,158,11,0.4)' : 'rgba(16,185,129,0.2)'}`, textAlign: 'center' }}>
          <div style={{ fontSize: '2rem', fontWeight: 'bold', color: count > 0 ? '#f59e0b' : '#10b981' }}>{count}</div>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>I kö just nu</div>
        </div>
        <div style={{ background: 'rgba(255,255,255,0.05)', padding: '1rem', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.1)', textAlign: 'center' }}>
          <div style={{ fontSize: '1.5rem', fontWeight: 'bold', color: longestWait ? '#f43f5e' : '#10b981' }}>
            {longestWait ?? '—'}
          </div>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Längsta väntan</div>
        </div>
        <div style={{ background: agentCount > 0 ? 'rgba(16,185,129,0.08)' : 'rgba(255,255,255,0.03)', padding: '1rem', borderRadius: '8px', border: `1px solid ${agentCount > 0 ? 'rgba(16,185,129,0.3)' : 'rgba(255,255,255,0.08)'}`, textAlign: 'center' }}>
          <div style={{ fontSize: '2rem', fontWeight: 'bold', color: agentCount > 0 ? '#10b981' : '#6b7280' }}>{agentCount}</div>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Agenter online</div>
        </div>
      </div>
      {count > 0 && longestWait && (
        <div style={{ marginTop: '0.75rem', fontSize: '0.85rem', color: '#f59e0b', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          ⚠️ {count} kund{count > 1 ? 'er' : ''} väntar – längst {longestWait}
        </div>
      )}
    </div>
  );

  return (
    <div style={{ marginBottom: '2.5rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
      {renderQueueCard('Chatt – Live', '💬', waitingChat, longestWaitChat, '99,102,241')}
      {renderQueueCard('Support-kö – Live', '📧', waitingSupport, longestWaitSupport, '139,92,246')}
      {renderQueueCard('Info-kö – Live', '📧', waitingInfo, longestWaitInfo, '236,72,153')}
    </div>
  );
}

// ─── Agent Live Monitor Widget ───────────────────────────────────────────────
function AgentLiveMonitor() {
  type AgentStatusType = 'offline' | 'available' | 'busy' | 'post_work' | 'break' | 'lunch' | 'other_absence';
  interface AgentInfo { agent_id: string; status: AgentStatusType; updated_at: string; agent_email?: string; }

  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const statusColor: Record<AgentStatusType, string> = { offline: '#6b7280', available: '#10b981', busy: '#f59e0b', post_work: '#f97316', break: '#8b5cf6', lunch: '#ec4899', other_absence: '#ef4444' };
  const statusLabel: Record<AgentStatusType, string> = { offline: 'Frånkopplad', available: 'Ledig', busy: 'I ärende', post_work: 'Efterarbete', break: 'Rast', lunch: 'Lunch', other_absence: 'Övrig frånvaro' };
  const statusIcon: Record<AgentStatusType, string> = { offline: '⚫', available: '🟢', busy: '🟡', post_work: '📝', break: '☕', lunch: '🍔', other_absence: '⛔' };

  const fetchAgents = useCallback(async () => {
    const { data } = await supabase
      .from('agent_sessions')
      .select('agent_id, status, updated_at')
      .neq('status', 'offline');

    if (data && data.length > 0) {
      const emailMap: Record<string, string> = {};

      // SE-097: Slå upp agenters e-post via admin_get_all_users() (undviker profiles-RLS), fallback till profiles
      const { data: allUsers } = await supabase.rpc('admin_get_all_users');
      if (Array.isArray(allUsers)) {
        for (const u of allUsers as { id: string; email?: string }[]) {
          if (u.id && u.email) emailMap[u.id] = u.email;
        }
      }

      const missingIds = data
        .map((a: { agent_id: string }) => a.agent_id)
        .filter((id: string) => !emailMap[id]);
      if (missingIds.length > 0) {
        const { data: profiles } = await supabase
          .from('profiles')
          .select('id, email')
          .in('id', missingIds);
        if (profiles) {
          for (const p of profiles as { id: string; email?: string }[]) {
            if (p.id && p.email) emailMap[p.id] = p.email;
          }
        }
      }

      setAgents(
        (data as { agent_id: string; status: AgentStatusType; updated_at: string }[]).map((a) => ({
          ...a,
          agent_email: emailMap[a.agent_id] || 'Okänd',
        }))
      );
    } else {
      setAgents([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void fetchAgents();
    });
    const channel = supabase.channel('admin_agent_monitor')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'agent_sessions' }, fetchAgents)
      .subscribe();
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => { cancelled = true; supabase.removeChannel(channel); clearInterval(timer); };
  }, [fetchAgents]);

  const formatDuration = (iso: string) => {
    return formatQueueWaitTime(nowMs - Date.parse(iso));
  };

  return (
    <div style={{ marginBottom: '2.5rem', padding: '1.5rem', background: 'rgba(255,255,255,0.03)', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.08)' }}>
      <h3 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <span>👥</span> Agenter Live
      </h3>
      {agents.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
          Inga agenter online just nu.
        </div>
      ) : (
        <div style={{ display: 'grid', gap: '0.75rem' }}>
          {agents.map(a => (
            <div key={a.agent_id} style={{
              display: 'flex', justifyContent: 'space-between', alignItems: 'center',
              padding: '0.85rem 1.25rem', background: 'rgba(0,0,0,0.2)',
              borderRadius: '10px', border: `1px solid ${statusColor[a.status]}30`,
              flexWrap: 'wrap', gap: '0.5rem'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                <div style={{
                  width: 10, height: 10, borderRadius: '50%',
                  background: statusColor[a.status],
                  boxShadow: `0 0 8px ${statusColor[a.status]}`
                }} />
                <div>
                  <div style={{ fontWeight: 'bold', fontSize: '0.9rem', color: '#fff' }}>
                    {a.agent_email}
                  </div>
                  <div style={{ fontSize: '0.8rem', color: statusColor[a.status], fontWeight: 600 }}>
                    {statusIcon[a.status]} {statusLabel[a.status]}
                  </div>
                </div>
              </div>
              <div style={{
                fontSize: '1.1rem', fontWeight: 'bold',
                fontVariantNumeric: 'tabular-nums',
                color: 'var(--text-secondary)',
                background: 'rgba(0,0,0,0.3)',
                padding: '0.3rem 0.7rem',
                borderRadius: '6px',
                minWidth: '4rem',
                textAlign: 'center'
              }}>
                {formatDuration(a.updated_at)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
// ✨ Support Agent Stats Widget ✨
function SupportAgentStatsWidget() {
  const [timeRange, setTimeRange] = useState<'today' | 'yesterday' | 'week' | 'month'>('today');
  const [stats, setStats] = useState<{ email: string, count: number, avgTime: number }[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const fetchStats = async () => {
      setLoading(true);
      const startDate = new Date();
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date();
      endDate.setHours(23, 59, 59, 999);

      if (timeRange === 'yesterday') {
        startDate.setDate(startDate.getDate() - 1);
        endDate.setDate(endDate.getDate() - 1);
      } else if (timeRange === 'week') {
        startDate.setDate(startDate.getDate() - 7);
      } else if (timeRange === 'month') {
        startDate.setMonth(startDate.getMonth() - 1);
      }

      const { data: users } = await supabase.rpc('admin_get_all_users');
      if (cancelled) return;
      const userMap = new Map<string, string>();
      if (Array.isArray(users)) {
        for (const u of users as { id: string; email: string }[]) {
          userMap.set(u.id, u.email);
        }
      }

      const { data } = await supabase
        .from('chat_sessions')
        .select('assigned_to, created_at, updated_at')
        .eq('status', 'closed')
        .not('assigned_to', 'is', null)
        .gte('updated_at', startDate.toISOString())
        .lte('updated_at', endDate.toISOString());

      if (cancelled) return;

      if (data) {
        const agentMap = new Map<string, { count: number; totalTime: number }>();
        for (const s of data) {
          const agentId = s.assigned_to;
          const email = userMap.get(agentId) || 'Okänd Agent';
          const start = new Date(s.created_at).getTime();
          const end = new Date(s.updated_at).getTime();
          const durationMin = Math.max(0, (end - start) / 60000);

          if (!agentMap.has(email)) {
            agentMap.set(email, { count: 0, totalTime: 0 });
          }
          const st = agentMap.get(email)!;
          st.count++;
          st.totalTime += durationMin;
        }

        const result = Array.from(agentMap.entries())
          .map(([email, st]) => ({
            email,
            count: st.count,
            avgTime: Math.round(st.totalTime / st.count),
          }))
          .sort((a, b) => b.count - a.count);

        setStats(result);
      }
      setLoading(false);
    };

    fetchStats();
    return () => {
      cancelled = true;
    };
  }, [timeRange]);

  return (
    <div style={{ marginBottom: '2.5rem', padding: '1.5rem', background: 'rgba(255,255,255,0.03)', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.1)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '1rem' }}>
        <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <span>📈</span> Agentprestationer
        </h3>
        <select 
          value={timeRange} 
          onChange={(e) => setTimeRange(e.target.value as 'today' | 'yesterday' | 'week' | 'month')}
          style={{ background: '#1e293b', color: '#fff', border: '1px solid rgba(255,255,255,0.2)', padding: '0.5rem', borderRadius: '6px' }}
        >
          <option value="today">Idag</option>
          <option value="yesterday">Igår</option>
          <option value="week">Senaste veckan</option>
          <option value="month">Senaste månaden</option>
        </select>
      </div>

      {loading ? (
        <div style={{ color: 'var(--text-secondary)' }}>Laddar statistik...</div>
      ) : stats.length === 0 ? (
        <div style={{ color: 'var(--text-secondary)' }}>Inga stängda ärenden denna period.</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
                <th style={{ padding: '0.75rem', color: 'var(--text-secondary)', fontWeight: 'normal' }}>Agent</th>
                <th style={{ padding: '0.75rem', color: 'var(--text-secondary)', fontWeight: 'normal', textAlign: 'center' }}>Lösta ärenden</th>
                <th style={{ padding: '0.75rem', color: 'var(--text-secondary)', fontWeight: 'normal', textAlign: 'right' }}>Snittid (inkl. kö)</th>
              </tr>
            </thead>
            <tbody>
              {stats.map(s => (
                <tr key={s.email} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                  <td style={{ padding: '0.75rem', fontWeight: 'bold' }}>{s.email}</td>
                  <td style={{ padding: '0.75rem', textAlign: 'center', color: '#10b981', fontWeight: 'bold' }}>{s.count}</td>
                  <td style={{ padding: '0.75rem', textAlign: 'right', color: '#f59e0b' }}>{s.avgTime} min</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function AdminDashboard() {

  const [adminTab, setAdminTab] = useState<'overview' | 'support' | 'traffic' | 'settings' | 'users' | 'unconfirmed_users'>('overview');

  const paywallActive = useStore(s => s.state.paywallActive);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [confirmDialog, setConfirmDialog] = useState<{message: string, onConfirm: () => void} | null>(null);
  
  const [stripeSecret, setStripeSecret] = useState('');
  const [stripeWebhook, setStripeWebhook] = useState('');
  const [stripePriceId, setStripePriceId] = useState('');
  const [membersList, setMembersList] = useState<AdminUserRow[]>([]);
  const [memberSearch, setMemberSearch] = useState('');
  const [stats, setStats] = useState<{ 
    total_members: number, 
    active_households: number, 
    unique_visitors_today?: number, 
    total_page_views_today?: number,
    demo_unique_today?: number,
    demo_views_today?: number,
    unique_visitors_yesterday?: number,
    total_page_views_yesterday?: number,
    demo_unique_yesterday?: number,
    demo_views_yesterday?: number,
    unique_visitors_this_week?: number,
    total_page_views_this_week?: number,
    demo_unique_this_week?: number,
    demo_views_this_week?: number,
    unique_visitors_this_month?: number,
    total_page_views_this_month?: number,
    demo_unique_this_month?: number,
    demo_views_this_month?: number,
    unconfirmed_users?: number
  } | null>(null);
  const [stripeConfigured, setStripeConfigured] = useState<boolean | null>(null);
  const [stripeReason, setStripeReason] = useState<string | null>(null);

  

  const [contactCompany, setContactCompany] = useState('');
  const [contactOrgnr, setContactOrgnr] = useState('');
  const [contactVat, setContactVat] = useState('');
  const [contactAddress, setContactAddress] = useState('');

  const [showCompany, setShowCompany] = useState(true);
  const [showOrgnr, setShowOrgnr] = useState(true);
  const [showVat, setShowVat] = useState(true);
  const [showAddress, setShowAddress] = useState(true);
  
  const [loginDemoEnabled, setLoginDemoEnabled] = useState(false);
  
  // Funnel state
  type FunnelPeriod = '7d' | '30d' | 'all';
  const [funnelPeriod, setFunnelPeriod] = useState<FunnelPeriod>('30d');
  const [funnelData, setFunnelData] = useState<Record<string, number>>({});
  const [funnelLoading, setFunnelLoading] = useState(false);
  const [funnelError, setFunnelError] = useState<string | null>(null);
  const funnelRequestIdRef = useRef(0);
  const isMountedRef = useRef(true);
  const statsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      funnelRequestIdRef.current += 1;
    };
  }, []);

  // Presence – läses från Zustand (hanteras centralt i App.tsx, endast för admins)
  const presenceSessions = useStore(s => s.presenceSessions) as PresenceEntry[];
  const [now, setNow] = useState(() => Date.now());

  const freshPresenceSessions = useMemo(
    () => filterFreshPresenceSessions(presenceSessions, now),
    [presenceSessions, now]
  );

  const stuckSessions = useMemo(
    () => getStuckSessions(freshPresenceSessions, now, AUTHENTICATED_STUCK_THRESHOLDS),
    [freshPresenceSessions, now]
  );

  const uniqueUsers = useMemo(() =>
    new Set(freshPresenceSessions.map(s => s.user_id)).size
  , [freshPresenceSessions]);

  const pageGroups = useMemo(() =>
    freshPresenceSessions.reduce<Record<string, number>>((acc, s) => {
      acc[s.page_label] = (acc[s.page_label] || 0) + 1;
      return acc;
    }, {})
  , [freshPresenceSessions]);


  // Dölj meddelanden automatiskt efter 5 sekunder
  useEffect(() => {
    if (msg) {
      const timer = setTimeout(() => setMsg(''), 5000);
      return () => clearTimeout(timer);
    }
  }, [msg]);

  const fetchMembersList = async () => {
    try {
      const { data, error } = await supabase.rpc('admin_get_all_users');
      if (error) throw error;
      const rows = Array.isArray(data) ? (data as RawAdminUserRow[]) : [];
      setMembersList(rows.map(normalizeAdminUserRow));
    } catch (e: unknown) {
      console.error("Kunde inte hämta medlemmar", e);
      setMsg('❌ Fel vid hämtning av användare: ' + (e instanceof Error ? e.message : JSON.stringify(e)));
    }
  };

  const fetchFunnel = useCallback(async (period: '7d' | '30d' | 'all') => {
    const requestId = ++funnelRequestIdRef.current;
    setFunnelLoading(true);
    setFunnelError(null);
    try {
      const p_days = period === '7d' ? 7 : period === '30d' ? 30 : null;
      const { data, error } = await supabase.rpc('get_admin_funnel_stats', { p_days });
      if (!isMountedRef.current || funnelRequestIdRef.current !== requestId) return;
      if (error) throw error;

      const result: Record<string, number> = {};
      if (Array.isArray(data)) {
        for (const row of data as { event: string; unique_sessions: number | string }[]) {
          result[row.event] = Number(row.unique_sessions) || 0;
        }
      }
      setFunnelData(result);
    } catch (e: unknown) {
      if (!isMountedRef.current || funnelRequestIdRef.current !== requestId) return;
      console.error('Kunde inte hämta funnel-data', e);
      setFunnelError(getErrorMessage(e));
    } finally {
      if (isMountedRef.current && funnelRequestIdRef.current === requestId) {
        setFunnelLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void fetchFunnel(funnelPeriod);
    });
    return () => {
      cancelled = true;
      funnelRequestIdRef.current += 1;
    };
  }, [funnelPeriod, fetchFunnel]);

  // Tick var 10:e sekund för stuck-beräkning (ingen nätverkstrafik)
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(tick);
  }, []);

  const fetchStats = async () => {
    try {
      const { data, error } = await supabase.rpc('get_admin_stats');
      if (error) throw error;
      if (data && data.length > 0) {
        setStats({ 
          total_members: data[0].total_members, 
          active_households: data[0].active_households,
          unique_visitors_today: data[0].unique_visitors_today,
          total_page_views_today: data[0].total_page_views_today,
          demo_unique_today: data[0].demo_unique_today,
          demo_views_today: data[0].demo_views_today,
          unique_visitors_yesterday: data[0].unique_visitors_yesterday,
          total_page_views_yesterday: data[0].total_page_views_yesterday,
          demo_unique_yesterday: data[0].demo_unique_yesterday,
          demo_views_yesterday: data[0].demo_views_yesterday,
          unique_visitors_this_week: data[0].unique_visitors_this_week,
          total_page_views_this_week: data[0].total_page_views_this_week,
          demo_unique_this_week: data[0].demo_unique_this_week,
          demo_views_this_week: data[0].demo_views_this_week,
          unique_visitors_this_month: data[0].unique_visitors_this_month,
          total_page_views_this_month: data[0].total_page_views_this_month,
          demo_unique_this_month: data[0].demo_unique_this_month,
          demo_views_this_month: data[0].demo_views_this_month,
          unconfirmed_users: data[0].unconfirmed_users
        });
      }
    } catch (e: unknown) {
      console.error("Kunde inte hämta admin-statistik", e);
      setMsg('❌ Fel vid hämtning av statistik: ' + (e instanceof Error ? e.message : JSON.stringify(e)));
    }
  };

  const fetchContactSettings = async () => {
    try {
      const { data } = await supabase.from('global_settings').select('key, value');
      if (data) {
        setContactCompany(data.find(d => d.key === 'contact_company')?.value || '');
        setContactOrgnr(data.find(d => d.key === 'contact_orgnr')?.value || '');
        setContactVat(data.find(d => d.key === 'contact_vat')?.value || '');
        setContactAddress(data.find(d => d.key === 'contact_address')?.value || '');
        
        setShowCompany(data.find(d => d.key === 'show_contact_company')?.value !== 'false');
        setShowOrgnr(data.find(d => d.key === 'show_contact_orgnr')?.value !== 'false');
        setShowVat(data.find(d => d.key === 'show_contact_vat')?.value !== 'false');
        setShowAddress(data.find(d => d.key === 'show_contact_address')?.value !== 'false');
        
        setLoginDemoEnabled(data.find(d => d.key === 'login_demo_enabled')?.value === 'true');
      }
    } catch (e: unknown) {
      console.error("Kunde inte hämta kontaktuppgifter", e);
    }
  };

  const fetchStripeStatus = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        setStripeConfigured(false);
        setStripeReason('Ej inloggad');
        return;
      }
      const res = await fetch('/api/check-stripe', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
        },
      });
      const json = await res.json();
      setStripeConfigured(Boolean(res.ok && json.active));
      if (!res.ok || !json.active) {
        setStripeReason(json.reason || json.error || 'Okänt fel');
      } else {
        setStripeReason(null);
      }
    } catch (e) {
      console.error("Kunde inte hämta stripe-status via Vercel", e);
      setStripeConfigured(false);
      setStripeReason('Network error');
    }
  };

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      void fetchMembersList();
      void fetchStats();
      void fetchContactSettings();
      void fetchStripeStatus();
    });

    const scheduleFetchStats = () => {
      if (statsDebounceRef.current) {
        clearTimeout(statsDebounceRef.current);
      }
      statsDebounceRef.current = setTimeout(() => {
        statsDebounceRef.current = null;
        fetchStats();
      }, 1000);
    };

    const channel = supabase.channel('admin_global_realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'page_visits' }, scheduleFetchStats)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'demo_visits' }, scheduleFetchStats)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, () => {
        scheduleFetchStats();
        fetchMembersList();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'households' }, scheduleFetchStats)
      .subscribe();

    return () => {
      cancelled = true;
      if (statsDebounceRef.current) {
        clearTimeout(statsDebounceRef.current);
        statsDebounceRef.current = null;
      }
      supabase.removeChannel(channel);
    };
  }, []);



  const handleTogglePaywall = async () => {
    setLoading(true);
    try {
      const { error } = await supabase.rpc('toggle_paywall', { is_active: !paywallActive });
      if (error) throw error;
      useStore.setState(s => ({ state: { ...s.state, paywallActive: !paywallActive } }));
      setMsg(paywallActive ? '✅ Betalväggen är nu AV.' : '🚨 Betalväggen är nu PÅ! Alla nya (och icke-VIP) kommer att tvingas betala.');
    } catch (e: unknown) {
      setMsg('❌ Admin Fel: ' + getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleToggleLoginDemo = async () => {
    setLoading(true);
    try {
      const newValue = !loginDemoEnabled;
      const { error } = await supabase.rpc('set_global_setting', { setting_key: 'login_demo_enabled', setting_value: newValue.toString() });
      if (error) throw error;
      setLoginDemoEnabled(newValue);
      setMsg(newValue ? '✅ Demoläge på inloggningssidan är PÅ.' : '❌ Demoläge på inloggningssidan är AV.');
    } catch (e: unknown) {
      setMsg('❌ Admin Fel: ' + getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleToggleVip = async (email: string, isVip: boolean) => {
    setLoading(true);
    try {
      const rpcName = isVip ? 'revoke_household_vip_by_email' : 'set_household_vip_by_email';
      const { error } = await supabase.rpc(rpcName, { target_email: email });
      if (error) throw error;
      setMsg(isVip ? `📉 VIP-status borttagen för ${email}.` : `👑 ${email} har nu VIP-status!`);
      await fetchMembersList();
    } catch (e: unknown) {
      setMsg('❌ Admin Fel: ' + getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleToggleAdmin = async (email: string, isAdmin: boolean) => {
    if (email === 'apersson508@gmail.com') return;
    setLoading(true);
    try {
      const rpcName = isAdmin ? 'remove_system_admin' : 'add_system_admin';
      const { data, error } = await supabase.rpc(rpcName, { target_email: email });
      if (error) throw error;
      if (data && data !== 'Success') setMsg(`ℹ️ ${data}`);
      else setMsg(isAdmin ? `📉 Administratörsrättigheter borttagna för ${email}.` : `👑 ${email} är nu admin!`);
      await fetchMembersList();
    } catch (e: unknown) {
      setMsg('❌ Admin Fel: ' + getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleToggleBan = async (id: string, isBanned: boolean) => {
    setConfirmDialog({
      message: `Är du säker på att du vill ${isBanned ? 'låsa upp' : 'blockera'} denna användare?`,
      onConfirm: async () => {
        setConfirmDialog(null);
        setLoading(true);
        try {
          const { error } = await supabase.rpc('admin_ban_user', { target_user_id: id, ban: !isBanned });
          if (error) throw error;
          setMsg(`🔒 Användaren har ${isBanned ? 'låsts upp' : 'blockerats'}.`);
          await fetchMembersList();
        } catch (e: unknown) {
          setMsg('❌ Admin Fel: ' + getErrorMessage(e));
        } finally {
          setLoading(false);
        }
      }
    });
  };


  const handleToggleChatAgent = async (email: string, isChatAgent: boolean, handlesChat: boolean = true, handlesEmail: boolean = false, handlesInfo: boolean = false, prioChat: number = 1, prioEmail: number = 1, prioInfo: number = 1) => {
    setLoading(true);
    try {
      const { error } = await supabase.rpc('toggle_chat_agent', { 
        target_email: email, 
        enable: !isChatAgent,
        p_handles_chat: handlesChat,
        p_handles_email: handlesEmail,
        p_handles_info: handlesInfo,
        p_prio_chat: prioChat,
        p_prio_email: prioEmail,
        p_prio_info: prioInfo
      });
      if (error) throw error;
      setMsg(isChatAgent ? `💬 Kundservice avaktiverad för ${email}.` : `💬 ${email} kan nu jobba i kundservice!`);
      await fetchMembersList();
    } catch (e: unknown) {
      setMsg('❌ Admin Fel: ' + getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateAgentQueues = async (email: string, handlesChat: boolean, handlesEmail: boolean, handlesInfo: boolean, prioChat: number, prioEmail: number, prioInfo: number) => {
    setLoading(true);
    try {
      const { error } = await supabase.rpc('toggle_chat_agent', { 
        target_email: email, 
        enable: true,
        p_handles_chat: handlesChat,
        p_handles_email: handlesEmail,
        p_handles_info: handlesInfo,
        p_prio_chat: prioChat,
        p_prio_email: prioEmail,
        p_prio_info: prioInfo
      });
      if (error) throw error;
      setMsg(`💬 Kö-behörigheter uppdaterade för ${email}.`);
      await fetchMembersList();
    } catch (e: unknown) {
      setMsg('❌ Admin Fel: ' + getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteUser = async (id: string, email: string) => {

    setConfirmDialog({
      message: `Varning! Är du HELT SÄKER på att du vill radera ${email} permanent från databasen?`,
      onConfirm: async () => {
        setConfirmDialog(null);
        setLoading(true);
        try {
          const { error } = await supabase.rpc('admin_delete_user', { target_user_id: id });
          if (error) throw error;
          setMsg(`🗑️ Användaren ${email} är raderad.`);
          await fetchMembersList();
          await fetchStats();
        } catch (e: unknown) {
          setMsg('❌ Admin Fel: ' + getErrorMessage(e));
        } finally {
          setLoading(false);
        }
      }
    });
  };

  const handleSaveSecrets = async () => {
    const validation = validateStripeSecretInputs({
      secretKey: stripeSecret,
      webhookSecret: stripeWebhook,
      priceId: stripePriceId,
    });
    if (!validation.ok) {
      setMsg('❌ ' + validation.error);
      return;
    }

    setLoading(true);
    try {
      const { error } = await supabase.rpc('set_stripe_secrets', validation.payload);
      if (error) throw error;

      setMsg('🔒 Hemligheterna har nu sparats djupt ner i kassavalvet!');
      setStripeSecret('');
      setStripeWebhook('');
      setStripePriceId('');
      await fetchStripeStatus();
    } catch (e: unknown) {
      const errMessage =
        e instanceof Error
          ? e.message
          : (typeof e === 'object' && e !== null && 'message' in e
              ? String((e as { message: unknown }).message)
              : String(e));
      setMsg('❌ Kunde inte spara nycklar: ' + errMessage);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveContactInfo = async () => {
    setLoading(true);
    try {
      const calls = [
        supabase.rpc('set_global_setting', { setting_key: 'contact_company', setting_value: contactCompany }),
        supabase.rpc('set_global_setting', { setting_key: 'contact_orgnr', setting_value: contactOrgnr }),
        supabase.rpc('set_global_setting', { setting_key: 'contact_vat', setting_value: contactVat }),
        supabase.rpc('set_global_setting', { setting_key: 'contact_address', setting_value: contactAddress }),
        supabase.rpc('set_global_setting', { setting_key: 'show_contact_company', setting_value: showCompany.toString() }),
        supabase.rpc('set_global_setting', { setting_key: 'show_contact_orgnr', setting_value: showOrgnr.toString() }),
        supabase.rpc('set_global_setting', { setting_key: 'show_contact_vat', setting_value: showVat.toString() }),
        supabase.rpc('set_global_setting', { setting_key: 'show_contact_address', setting_value: showAddress.toString() })
      ];
      
      const results = await Promise.all(calls);
      for (const res of results) {
        if (res.error) throw res.error;
      }
      
      setMsg('📞 Kontaktuppgifter sparades!');
    } catch (e: unknown) {
      setMsg('❌ Kunde inte spara kontaktuppgifter: ' + getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="card" style={{ maxWidth: '900px', margin: '0 auto' }}>
      <h2 style={{ color: '#f43f5e', marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>👑 System Admin</h2>

      {/* ─── FLIKMENY ─── */}
      <div style={{ marginBottom: '2rem' }}>
        <div className="settings-tabs-desktop" style={{
          display: 'flex', gap: '0.5rem',
          borderBottom: '1px solid rgba(255,255,255,0.1)'
        }}>
          {([
            { id: 'overview',  icon: '📊', label: 'Översikt' },
            { id: 'users',     icon: '👤', label: 'Användare' },
            { id: 'unconfirmed_users', icon: '📧', label: 'Obekräftade' },
            { id: 'support',   icon: '💬', label: 'Kundservice' },
            { id: 'traffic',   icon: '📈', label: 'Trafik' },
            { id: 'settings',  icon: '⚙️', label: 'Inställningar' },
          ] as const).map(tab => (
            <button
              key={tab.id}
              onClick={() => setAdminTab(tab.id)}
              style={{
                padding: '0.6rem 1.2rem',
                fontWeight: 700,
                fontSize: '0.9rem',
                cursor: 'pointer',
                border: 'none',
                borderRadius: '8px 8px 0 0',
                background: adminTab === tab.id ? 'rgba(99,102,241,0.2)' : 'transparent',
                color: adminTab === tab.id ? '#a5b4fc' : 'var(--text-secondary)',
                borderBottom: adminTab === tab.id ? '2px solid #6366f1' : '2px solid transparent',
                transition: 'all 0.2s',
                display: 'flex', alignItems: 'center', gap: '0.4rem'
              }}
            >
              <span>{tab.icon}</span> {tab.label}
            </button>
          ))}
        </div>
        <div className="settings-tabs-mobile">
          <select 
            value={adminTab} 
            onChange={(e) => setAdminTab(e.target.value as 'overview' | 'users' | 'unconfirmed_users' | 'support' | 'traffic' | 'settings')}
            style={{ width: '100%', padding: '0.8rem', fontSize: '1.05rem', background: 'rgba(0,0,0,0.4)', color: 'var(--text-primary)', border: '1px solid #6366f1', borderRadius: '8px', cursor: 'pointer', appearance: 'auto' }}
          >
            <option value="overview">📊 Översikt</option>
            <option value="users">👤 Hantera Användare</option>
            <option value="unconfirmed_users">📧 Obekräftade E-post</option>
            <option value="support">💬 Kundservice (Live)</option>
            <option value="traffic">📈 Trafik & Konvertering</option>
            <option value="settings">⚙️ Systeminställningar</option>
          </select>
        </div>
      </div>

      {/* ─── ÖVERSIKT ─── */}
      {adminTab === 'overview' && (
        <>
      {stats && (<>
          {/* General Stats */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '1rem', marginBottom: '1.5rem' }}>
            <div 
              onClick={() => setAdminTab('users')}
              style={{ background: 'rgba(255,255,255,0.05)', padding: '1rem', borderRadius: '8px', textAlign: 'center', border: '1px solid rgba(255,255,255,0.1)', cursor: 'pointer', transition: 'background 0.2s' }}
              onMouseOver={e => e.currentTarget.style.background = 'rgba(255,255,255,0.1)'}
              onMouseOut={e => e.currentTarget.style.background = 'rgba(255,255,255,0.05)'}
            >
              <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>👥</div>
              <div style={{ fontSize: '1.5rem', fontWeight: 'bold', color: '#fff' }}>{stats.total_members}</div>
              <div style={{ fontSize: '0.9rem', color: '#a5b4fc' }}>Totala Medlemmar →</div>
            </div>
            <div style={{ background: 'rgba(16, 185, 129, 0.05)', padding: '1rem', borderRadius: '8px', textAlign: 'center', border: '1px solid rgba(16, 185, 129, 0.2)' }}>
              <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>💎</div>
              <div style={{ fontSize: '1.5rem', fontWeight: 'bold', color: '#10b981' }}>{stats.active_households}</div>
              <div style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>Betalande Hushåll</div>
            </div>
            <div 
              onClick={() => setAdminTab('unconfirmed_users')}
              style={{ background: 'rgba(244, 63, 94, 0.05)', padding: '1rem', borderRadius: '8px', textAlign: 'center', border: '1px solid rgba(244, 63, 94, 0.2)', cursor: 'pointer', transition: 'background 0.2s' }}
              onMouseOver={e => e.currentTarget.style.background = 'rgba(244, 63, 94, 0.1)'}
              onMouseOut={e => e.currentTarget.style.background = 'rgba(244, 63, 94, 0.05)'}
            >
              <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>📧</div>
              <div style={{ fontSize: '1.5rem', fontWeight: 'bold', color: '#f43f5e' }}>{stats.unconfirmed_users || 0}</div>
              <div style={{ fontSize: '0.9rem', color: '#fca5a5' }}>Obekräftade E-post →</div>
            </div>
          </div>

          {/* Visitor Stats */}
          <div style={{ marginBottom: '2.5rem', padding: '1.5rem', background: 'rgba(255,255,255,0.05)', borderRadius: '12px' }}>
            <h3 style={{ marginBottom: '1rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span>📊</span> Besöksstatistik
            </h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem' }}>
              
              {/* Idag */}
              <div style={{ background: 'rgba(59, 130, 246, 0.1)', padding: '1rem', borderRadius: '8px', border: '1px solid rgba(59, 130, 246, 0.3)' }}>
                <div style={{ fontSize: '0.9rem', color: '#3b82f6', fontWeight: 'bold', marginBottom: '0.5rem', textTransform: 'uppercase' }}>Idag</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>👁️ Unika</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.unique_visitors_today || 0}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>📈 Visningar</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.total_page_views_today || 0}</span>
                </div>
                <div style={{ marginTop: '0.5rem', paddingTop: '0.5rem', borderTop: '1px solid rgba(59, 130, 246, 0.2)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Unika</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_unique_today || 0}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Visn.</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_views_today || 0}</span>
                  </div>
                </div>
              </div>

              {/* Igår */}
              <div style={{ background: 'rgba(255, 255, 255, 0.05)', padding: '1rem', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.1)' }}>
                <div style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', fontWeight: 'bold', marginBottom: '0.5rem', textTransform: 'uppercase' }}>Igår</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>👁️ Unika</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.unique_visitors_yesterday || 0}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>📈 Visningar</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.total_page_views_yesterday || 0}</span>
                </div>
                <div style={{ marginTop: '0.5rem', paddingTop: '0.5rem', borderTop: '1px solid rgba(255, 255, 255, 0.1)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Unika</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_unique_yesterday || 0}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Visn.</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_views_yesterday || 0}</span>
                  </div>
                </div>
              </div>

              {/* Vecka */}
              <div style={{ background: 'rgba(168, 85, 247, 0.1)', padding: '1rem', borderRadius: '8px', border: '1px solid rgba(168, 85, 247, 0.3)' }}>
                <div style={{ fontSize: '0.9rem', color: '#a855f7', fontWeight: 'bold', marginBottom: '0.5rem', textTransform: 'uppercase' }}>Denna Veckan</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>👁️ Unika</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.unique_visitors_this_week || 0}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>📈 Visningar</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.total_page_views_this_week || 0}</span>
                </div>
                <div style={{ marginTop: '0.5rem', paddingTop: '0.5rem', borderTop: '1px solid rgba(168, 85, 247, 0.2)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Unika</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_unique_this_week || 0}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Visn.</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_views_this_week || 0}</span>
                  </div>
                </div>
              </div>

              {/* Månad */}
              <div style={{ background: 'rgba(244, 63, 94, 0.1)', padding: '1rem', borderRadius: '8px', border: '1px solid rgba(244, 63, 94, 0.3)' }}>
                <div style={{ fontSize: '0.9rem', color: '#f43f5e', fontWeight: 'bold', marginBottom: '0.5rem', textTransform: 'uppercase' }}>Denna Månaden</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>👁️ Unika</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.unique_visitors_this_month || 0}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>📈 Visningar</span>
                  <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.total_page_views_this_month || 0}</span>
                </div>
                <div style={{ marginTop: '0.5rem', paddingTop: '0.5rem', borderTop: '1px solid rgba(244, 63, 94, 0.2)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Unika</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_unique_this_month || 0}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.9rem', color: 'var(--text-secondary)' }}>🛠️ Demo Visn.</span>
                    <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#fff' }}>{stats.demo_views_this_month || 0}</span>
                  </div>
                </div>
              </div>

            </div>
          </div>
        </>
      )}

      </> /* end adminTab overview */
      )}

      {/* ─── TRAFIK ─── */}
      {adminTab === 'traffic' && (
        <>
      {/* ─── FUNNEL DASHBOARD ─── */}
      <div style={{ marginBottom: '2.5rem', padding: '1.5rem', background: 'rgba(99,102,241,0.05)', borderRadius: '12px', border: '1px solid rgba(99,102,241,0.2)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.75rem' }}>
          <h3 style={{ margin: 0, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <span>📈</span> Konverteringsfunnel
          </h3>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {(['7d', '30d', 'all'] as const).map(p => (
              <button
                key={p}
                onClick={() => setFunnelPeriod(p)}
                style={{
                  padding: '0.35rem 0.75rem', fontSize: '0.8rem', fontWeight: 600,
                  borderRadius: '0.5rem', cursor: 'pointer', border: 'none',
                  background: funnelPeriod === p ? '#6366f1' : 'rgba(255,255,255,0.08)',
                  color: funnelPeriod === p ? '#fff' : 'var(--text-secondary)',
                  transition: 'all 0.2s'
                }}
              >
                {p === '7d' ? '7 dagar' : p === '30d' ? '30 dagar' : 'Totalt'}
              </button>
            ))}
            <button
              onClick={() => fetchFunnel(funnelPeriod)}
              style={{ padding: '0.35rem 0.75rem', fontSize: '0.8rem', borderRadius: '0.5rem', cursor: 'pointer', border: '1px solid rgba(255,255,255,0.1)', background: 'transparent', color: 'var(--text-secondary)' }}
            >
              🔄
            </button>
          </div>
        </div>

        {funnelLoading ? (
          <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>Laddar funnel-data...</div>
        ) : funnelError ? (
          <div style={{ padding: '1rem', background: 'rgba(244,63,94,0.1)', border: '1px solid rgba(244,63,94,0.3)', borderRadius: '0.75rem', color: '#fca5a5', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
            <span>❌ Kunde inte ladda funnel-data: {funnelError}</span>
            <button onClick={() => fetchFunnel(funnelPeriod)} style={{ padding: '0.35rem 0.75rem', borderRadius: '0.5rem', border: 'none', background: '#f43f5e', color: '#fff', cursor: 'pointer', fontWeight: 600 }}>Försök igen</button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            {FUNNEL_STEPS.map((step, i) => {
              const count = funnelData[step.event] || 0;
              const topCount = funnelData[FUNNEL_STEPS[0].event] || 1;
              const prevCount = i > 0 ? (funnelData[FUNNEL_STEPS[i - 1].event] || 0) : count;
              const pctOfTop = topCount > 0 ? Math.round((count / topCount) * 100) : 0;
              const pctOfPrev = prevCount > 0 && i > 0 ? Math.round((count / prevCount) * 100) : null;
              const barWidth = topCount > 0 ? (count / topCount) * 100 : 0;
              const isWorstDropoff = i > 0 && pctOfPrev !== null && pctOfPrev < 40;

              return (
                <div key={step.event}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.3rem' }}>
                    <span style={{ fontSize: '1rem', width: '1.5rem', textAlign: 'center' }}>{step.icon}</span>
                    <span style={{ flex: 1, fontSize: '0.88rem', color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {step.label}
                    </span>
                    <span style={{ fontWeight: 700, color: '#fff', fontSize: '1rem', minWidth: '2.5rem', textAlign: 'right' }}>{count}</span>
                    <span style={{ fontSize: '0.78rem', minWidth: '3.5rem', textAlign: 'right', color: count === 0 ? 'rgba(255,255,255,0.2)' : 'var(--text-secondary)' }}>
                      ({pctOfTop}%)
                    </span>
                    {pctOfPrev !== null && (
                      <span style={{
                        fontSize: '0.75rem', fontWeight: 700, minWidth: '4rem', textAlign: 'right',
                        color: isWorstDropoff ? '#f43f5e' : pctOfPrev >= 70 ? '#10b981' : '#f59e0b'
                      }}>
                        {isWorstDropoff ? '⚠️ ' : ''}{pctOfPrev}% av föreg.
                      </span>
                    )}
                  </div>
                  <div style={{ height: '8px', background: 'rgba(255,255,255,0.06)', borderRadius: '4px', overflow: 'hidden', marginLeft: '2.25rem' }}>
                    <div style={{
                      height: '100%',
                      width: `${barWidth}%`,
                      background: step.color,
                      borderRadius: '4px',
                      transition: 'width 0.6s ease',
                      boxShadow: `0 0 8px ${step.color}66`
                    }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Störst drop-off */}
        {!funnelLoading && !funnelError && (() => {
          let worst = { label: '', drop: 100, prev: 0, curr: 0 };
          FUNNEL_STEPS.forEach((step, i) => {
            if (i === 0) return;
            const curr = funnelData[step.event] || 0;
            const prev = funnelData[FUNNEL_STEPS[i - 1].event] || 0;
            if (prev === 0) return;
            const pct = Math.round((curr / prev) * 100);
            if (pct < worst.drop) worst = { label: `${FUNNEL_STEPS[i-1].label} → ${step.label}`, drop: pct, prev, curr };
          });
          if (worst.drop === 100 || worst.prev === 0) return null;
          return (
            <div style={{ marginTop: '1.25rem', padding: '0.875rem 1rem', background: 'rgba(244,63,94,0.08)', borderRadius: '0.75rem', border: '1px solid rgba(244,63,94,0.25)', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <span style={{ fontSize: '1.25rem' }}>⚠️</span>
              <div>
                <div style={{ fontWeight: 700, color: '#f43f5e', fontSize: '0.9rem' }}>Störst drop-off</div>
                <div style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                  {worst.label} — {worst.prev} → {worst.curr} ({worst.drop}% fortsatte)
                </div>
              </div>
            </div>
          );
        })()}
      </div>
      {/* ───────────────────────────────────────────────────────────── */}

      {/* ─── LIVE PRESENCE PANEL ────────────────────────────────────── */}
      <div style={{ marginBottom: '2.5rem', padding: '1.5rem', background: 'rgba(16,185,129,0.04)', borderRadius: '12px', border: '1px solid rgba(16,185,129,0.2)' }}>
        <h3 style={{ margin: '0 0 0.5rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: '#10b981', boxShadow: '0 0 8px #10b981', animation: 'pulse 2s infinite' }} />
          Live just nu
        </h3>
        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '1rem' }}>
          Uppskattad närvaro via hjärtslag (upp till ~2 min fördröjning vid abrupt avbrott; övergivna flikar rensas automatiskt).
        </div>

        {/* Sammanfattning */}
        <div style={{ display: 'flex', gap: '1rem', marginBottom: '1.25rem', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 120, background: 'rgba(16,185,129,0.1)', borderRadius: '0.75rem', padding: '0.875rem 1rem', textAlign: 'center' }}>
            <div style={{ fontSize: '1.75rem', fontWeight: 800, color: '#10b981' }}>{freshPresenceSessions.length}</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>aktiva sessioner</div>
          </div>
          <div style={{ flex: 1, minWidth: 120, background: 'rgba(99,102,241,0.1)', borderRadius: '0.75rem', padding: '0.875rem 1rem', textAlign: 'center' }}>
            <div style={{ fontSize: '1.75rem', fontWeight: 800, color: '#6366f1' }}>{uniqueUsers}</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>unika användare</div>
          </div>
        </div>

        {/* Per sida */}
        {Object.keys(pageGroups).length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginBottom: '1.25rem' }}>
            {Object.entries(pageGroups)
              .sort((a, b) => b[1] - a[1])
              .map(([label, count]) => (
                <div key={label} style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', flex: 1 }}>{label}</span>
                  <div style={{ flex: 2, height: 6, background: 'rgba(255,255,255,0.06)', borderRadius: 3, overflow: 'hidden' }}>
                    <div style={{
                      height: '100%',
                      width: `${(count / freshPresenceSessions.length) * 100}%`,
                      background: '#10b981',
                      borderRadius: 3,
                      transition: 'width 0.4s ease'
                    }} />
                  </div>
                  <span style={{ fontSize: '0.85rem', fontWeight: 700, color: '#fff', minWidth: 20, textAlign: 'right' }}>{count}</span>
                </div>
              ))}
          </div>
        ) : (
          <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '1.25rem', fontStyle: 'italic' }}>
            Inga aktiva sessioner just nu.
          </div>
        )}

        {/* Stuck-lista */}
        {stuckSessions.length > 0 && (
          <div>
            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#f59e0b', marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              🔥 Fastnade besökare
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {stuckSessions.map(s => {
                const mins = Math.floor((now - new Date(s.page_entered_at).getTime()) / 60_000);
                return (
                  <div key={s.session_id} style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.625rem 0.875rem', background: 'rgba(245,158,11,0.08)', borderRadius: '0.625rem', border: '1px solid rgba(245,158,11,0.2)' }}>
                    <span style={{ fontSize: '0.85rem', color: '#f59e0b', flex: 1 }}>{s.page_label}</span>
                    <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{mins} min</span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', padding: '0.25rem 0.5rem', background: 'rgba(255,255,255,0.06)', borderRadius: 4 }}>
                      {s.role}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      </> /* end traffic */
      )}

      {msg && (
        <div style={{ position: 'fixed', top: '20px', left: '50%', transform: 'translateX(-50%)', zIndex: 1000000, padding: '1rem 2rem', background: 'rgba(0,0,0,0.9)', borderRadius: '8px', borderBottom: '4px solid #f43f5e', color: '#fff', boxShadow: '0 10px 30px rgba(0,0,0,0.8)', fontWeight: 'bold', textAlign: 'center', minWidth: '300px' }}>
          {msg}
        </div>
      )}

      {/* ─── KUNDSERVICE ─── */}
      {adminTab === 'support' && (
        <>
      {/* 💬 KUNDSERVICE-KÖ & STATISTIK 💬 */}
      <SupportQueueWidget />
      <AgentLiveMonitor />
      <SupportAgentStatsWidget />
      </> /* end support */
      )}

      {/* ─── INSTÄLLNINGAR ─── */}
      {adminTab === 'settings' && (
        <>

      <div style={{ marginBottom: '2.5rem', padding: '1.5rem', background: 'rgba(255,255,255,0.05)', borderRadius: '12px' }}>
        <h3 style={{ marginBottom: '1rem' }}>Global Master Switch</h3>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <div style={{ fontWeight: 'bold' }}>Betalvägg (Stripe)</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
              {paywallActive ? 'PÅ! Nya användare slussas till Stripe.' : 'AV! Appen är helt gratis.'}
            </div>
          </div>
          <button 
            onClick={handleTogglePaywall}
            disabled={loading}
            style={{ 
              background: paywallActive ? 'var(--success-color)' : '#f43f5e', 
              color: '#fff', border: 'none', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold'
            }}
          >
            {loading ? '...' : (paywallActive ? 'Avaktivera Betalvägg' : 'Aktivera Betalvägg')}
          </button>
        </div>
        
        <div style={{ height: '1px', background: 'var(--border-color)', margin: '1.5rem 0' }}></div>
        
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <div style={{ fontWeight: 'bold' }}>Testkörningsknapp (Demoläge på Inloggningsskärm)</div>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
              {loginDemoEnabled ? 'PÅ! Besökare kan testa appen direkt.' : 'AV! Endast inloggade kan använda appen.'}
            </div>
          </div>
          <button 
            onClick={handleToggleLoginDemo}
            disabled={loading}
            style={{ 
              background: loginDemoEnabled ? 'var(--success-color)' : 'var(--surface-color)', 
              color: '#fff', border: '1px solid var(--border-color)', padding: '0.75rem 1.5rem', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold'
            }}
          >
            {loading ? '...' : (loginDemoEnabled ? 'Dölj Demo-knapp' : 'Visa Demo-knapp')}
          </button>
        </div>
      </div>

      {/* VIP & Admin UI replaced by MembersModal */}
      
      <div style={{ marginBottom: '2.5rem', padding: '1.5rem', background: 'rgba(255,255,255,0.05)', borderRadius: '12px' }}>
        <h3 style={{ marginBottom: '0.5rem' }}>Kontaktuppgifter (Sidfot)</h3>
        <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: '1.5rem' }}>Dessa uppgifter visas när användare klickar på "Kontakt" längst ner på sidan.</p>
        
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginBottom: '1.5rem' }}>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>Företagsnamn</label>
            <input 
              type="text" 
              value={contactCompany}
              onChange={e => setContactCompany(e.target.value)}
              placeholder="Ex: SmartEkonomi AB"
              style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
            <div style={{ marginTop: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <input type="checkbox" checked={showCompany} onChange={e => setShowCompany(e.target.checked)} id="show_comp" />
              <label htmlFor="show_comp" style={{ fontSize: '0.85rem' }}>Visa på hemsidan</label>
            </div>
          </div>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>Organisationsnummer</label>
            <input 
              type="text" 
              value={contactOrgnr}
              onChange={e => setContactOrgnr(e.target.value)}
              placeholder="Ex: 556123-4567"
              style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
            <div style={{ marginTop: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <input type="checkbox" checked={showOrgnr} onChange={e => setShowOrgnr(e.target.checked)} id="show_orgnr" />
              <label htmlFor="show_orgnr" style={{ fontSize: '0.85rem' }}>Visa på hemsidan</label>
            </div>
          </div>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>Momsregistreringsnummer (VAT)</label>
            <input 
              type="text" 
              value={contactVat}
              onChange={e => setContactVat(e.target.value)}
              placeholder="Ex: SE556123456701"
              style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
            <div style={{ marginTop: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <input type="checkbox" checked={showVat} onChange={e => setShowVat(e.target.checked)} id="show_vat" />
              <label htmlFor="show_vat" style={{ fontSize: '0.85rem' }}>Visa på hemsidan</label>
            </div>
          </div>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>Säte/Adress</label>
            <input 
              type="text" 
              value={contactAddress}
              onChange={e => setContactAddress(e.target.value)}
              placeholder="Ex: Storgatan 1, Stockholm"
              style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
            <div style={{ marginTop: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <input type="checkbox" checked={showAddress} onChange={e => setShowAddress(e.target.checked)} id="show_address" />
              <label htmlFor="show_address" style={{ fontSize: '0.85rem' }}>Visa på hemsidan</label>
            </div>
          </div>
        </div>
        
        <button 
          onClick={handleSaveContactInfo}
          disabled={loading}
          style={{ padding: '0.75rem 1.5rem', background: 'var(--accent-gradient)', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
        >
          {loading ? 'Sparar...' : 'Spara Kontaktuppgifter'}
        </button>
      </div>

      <div style={{ padding: '1.5rem', background: 'rgba(0,0,0,0.3)', borderRadius: '12px', border: '1px solid rgba(244, 63, 94, 0.3)' }}>
        <h3 style={{ color: '#f43f5e', marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          Stripe Kassavalv (Hemliga Nycklar)
        </h3>
        
        <div style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '1rem', background: 'rgba(0,0,0,0.4)', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.1)' }}>
          <span style={{ fontWeight: 'bold', color: '#fff' }}>Status på integration:</span>
          {stripeConfigured === null ? (
            <span style={{ color: 'var(--text-secondary)' }}>Laddar...</span>
          ) : stripeConfigured ? (
            <span style={{ background: 'var(--success-color)', color: 'white', fontWeight: 'bold', padding: '0.4rem 0.8rem', borderRadius: '4px', fontSize: '0.9rem' }}>
              🟢 AKTIVT & INKOPPLAT
            </span>
          ) : (
            <span style={{ background: '#f43f5e', color: 'white', fontWeight: 'bold', padding: '0.4rem 0.8rem', borderRadius: '4px', fontSize: '0.9rem' }}>
              🔴 INTE AKTIVT {stripeReason ? `(Fel: ${stripeReason})` : '(Inga nycklar hittades)'}
            </span>
          )}
        </div>

        <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: '1.5rem' }}>
          Nycklarna sparas i en dold databastabell. När de väl är sparade visas de aldrig igen i klartext för säkerhets skull.
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginBottom: '1.5rem' }}>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>Stripe Secret Key (sk_live_...)</label>
            <input 
              type="password" 
              value={stripeSecret}
              onChange={e => setStripeSecret(e.target.value)}
              placeholder="Skriv över befintlig nyckel..."
              style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
          </div>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>Stripe Webhook Secret (whsec_...)</label>
            <input 
              type="password" 
              value={stripeWebhook}
              onChange={e => setStripeWebhook(e.target.value)}
              placeholder="Skriv över befintlig nyckel..."
              style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
          </div>
          <div>
            <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>Stripe Price ID (price_...)</label>
            <input 
              type="text" 
              value={stripePriceId}
              onChange={e => setStripePriceId(e.target.value)}
              placeholder="Ex: price_1xyz..."
              style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff' }}
            />
          </div>
        </div>

        <button 
          onClick={handleSaveSecrets}
          disabled={loading || (!stripeSecret && !stripeWebhook && !stripePriceId)}
          style={{ width: '100%', padding: '1rem', background: '#f43f5e', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
        >
          {loading ? 'Sparar nycklar...' : '🔒 Spara Stripe-nycklar'}
        </button>
      </div>

      </> /* end settings */
      )}
      
      {/* ─── ANVÄNDARE ─── */}
      {(adminTab === 'users' || adminTab === 'unconfirmed_users') && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '1rem' }}>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <span>{adminTab === 'unconfirmed_users' ? '📧' : '👤'}</span> {adminTab === 'unconfirmed_users' ? 'Obekräftade E-post' : 'Användarhantering'}
            </h3>
            <button onClick={fetchMembersList} style={{ background: 'rgba(255,255,255,0.08)', color: '#fff', border: 'none', padding: '0.5rem 1rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.85rem' }}>🔄 Uppdatera</button>
          </div>
          <input 
            type="text" 
            placeholder="🔍 Filtrera på e-post..." 
            value={memberSearch}
            onChange={e => setMemberSearch(e.target.value)}
            style={{ width: '100%', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: '#fff', marginBottom: '0.75rem', boxSizing: 'border-box' }}
          />
          {adminTab === 'users' && (
            <div
              data-testid="presence-disclaimer"
              style={{
                fontSize: '0.78rem',
                color: 'var(--text-secondary)',
                marginBottom: '1rem',
                padding: '0.55rem 0.75rem',
                background: 'rgba(255,255,255,0.03)',
                borderRadius: '6px',
                border: '1px solid rgba(255,255,255,0.07)',
              }}
            >
              ℹ️ Närvarostatus är uppskattad via hjärtslag (upp till ~2 min fördröjning vid abrupt avbrott; inaktiv efter 3 min eller i bakgrunden; kopplas bort efter 15 min inaktivitet).
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            {(() => {
              const tabMembers = membersList.filter(m =>
                adminTab === 'unconfirmed_users' ? m.is_unconfirmed : !m.is_unconfirmed
              );
              const filteredMembers = tabMembers.filter(m =>
                m.email.toLowerCase().includes(memberSearch.trim().toLowerCase())
              );

              if (filteredMembers.length === 0) {
                return (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>
                    {memberSearch.trim()
                      ? 'Inga användare matchade din sökning.'
                      : 'Inga medlemmar hittades.'}
                  </div>
                );
              }

              return filteredMembers.map(m => {
                const { lastActiveAt, lastSignInAt } = resolveLastActivity(m.last_seen_at, m.last_sign_in_at);
                const presence = resolveUserPresenceStatus(freshPresenceSessions, m.id, now);
                const presenceBadgeStyle =
                  presence.state === 'online'
                    ? { background: 'rgba(16,185,129,0.16)', color: '#34d399', border: '1px solid rgba(16,185,129,0.45)' }
                    : presence.state === 'idle'
                      ? { background: 'rgba(245,158,11,0.15)', color: '#fbbf24', border: '1px solid rgba(245,158,11,0.4)' }
                      : { background: 'rgba(148,163,184,0.12)', color: '#94a3b8', border: '1px solid rgba(148,163,184,0.25)' };
                const presenceText =
                  presence.state === 'online'
                    ? `🟢 Online${presence.pageLabel ? ` · ${presence.pageLabel}` : ''}${presence.sessionCount > 1 ? ` (${presence.sessionCount})` : ''}`
                    : presence.state === 'idle'
                      ? `🟡 Inaktiv${presence.pageLabel ? ` · ${presence.pageLabel}` : ''}`
                      : '⚫ Offline';
                return (
              <div key={m.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', background: 'rgba(255,255,255,0.05)', padding: '1rem', borderRadius: '8px', borderLeft: m.is_banned ? '4px solid #f43f5e' : '4px solid rgba(99,102,241,0.4)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'flex-start' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <span style={{ fontWeight: 'bold', fontSize: '1rem', color: m.is_banned ? '#f43f5e' : '#fff' }}>
                        {m.email} {m.is_banned && '(BLOCKERAD)'}
                      </span>
                      {adminTab === 'users' && (
                        <span
                          data-testid={`presence-badge-${m.id}`}
                          style={{
                            ...presenceBadgeStyle,
                            padding: '0.15rem 0.5rem',
                            borderRadius: '999px',
                            fontSize: '0.73rem',
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {presenceText}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.25rem' }}>
                      Senast aktiv: {lastActiveAt ? new Date(lastActiveAt).toLocaleString('sv-SE') : 'Aldrig'}
                    </div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', opacity: 0.8 }}>
                      Senast inloggad: {lastSignInAt ? new Date(lastSignInAt).toLocaleString('sv-SE') : 'Aldrig'}
                    </div>
                  </div>
                  {(m.is_vip || m.is_admin || m.chat_agent) && (
                    <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', alignItems: 'center' }}>
                      {m.is_vip && <span style={{ background: 'rgba(16,185,129,0.2)', color: '#10b981', border: '1px solid #10b981', padding: '0.2rem 0.5rem', borderRadius: '4px', fontSize: '0.75rem', fontWeight: 'bold' }}>💎 VIP</span>}
                      {m.is_admin && <span style={{ background: 'rgba(168,85,247,0.2)', color: '#a855f7', border: '1px solid #a855f7', padding: '0.2rem 0.5rem', borderRadius: '4px', fontSize: '0.75rem', fontWeight: 'bold' }}>👑 Admin</span>}
                      {m.chat_agent && <span style={{ background: 'rgba(16,185,129,0.15)', color: '#10b981', border: '1px solid rgba(16,185,129,0.4)', padding: '0.2rem 0.5rem', borderRadius: '4px', fontSize: '0.75rem', fontWeight: 'bold' }}>💬 KS</span>}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.5rem' }}>
                  {m.email !== 'apersson508@gmail.com' && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.5rem' }}>
                      <button onClick={() => handleToggleVip(m.email, m.is_vip)} disabled={loading} style={{ flex: '1 1 auto', background: m.is_vip ? 'rgba(16,185,129,0.2)' : 'rgba(255,255,255,0.08)', color: m.is_vip ? '#10b981' : '#fff', border: `1px solid ${m.is_vip ? '#10b981' : 'transparent'}`, padding: '0.45rem 0.75rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600 }}>
                        {m.is_vip ? '💎 VIP' : 'Gör VIP'}
                      </button>
                      <button onClick={() => handleToggleAdmin(m.email, m.is_admin)} disabled={loading} style={{ flex: '1 1 auto', background: m.is_admin ? 'rgba(168,85,247,0.2)' : 'rgba(255,255,255,0.08)', color: m.is_admin ? '#a855f7' : '#fff', border: `1px solid ${m.is_admin ? '#a855f7' : 'transparent'}`, padding: '0.45rem 0.75rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600 }}>
                        {m.is_admin ? '👑 Admin' : 'Gör Admin'}
                      </button>
                      <button onClick={() => handleToggleChatAgent(m.email, m.chat_agent, m.handles_chat, m.handles_email, m.handles_info, m.prio_chat, m.prio_email, m.prio_info)} disabled={loading} style={{ flex: '1 1 auto', background: m.chat_agent ? 'rgba(16,185,129,0.15)' : 'rgba(255,255,255,0.08)', color: m.chat_agent ? '#10b981' : '#fff', border: `1px solid ${m.chat_agent ? 'rgba(16,185,129,0.5)' : 'transparent'}`, padding: '0.45rem 0.75rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600 }}>
                        {m.chat_agent ? '💬 KS PÅ' : '💬 KS AV'}
                      </button>
                      <button onClick={() => handleToggleBan(m.id, m.is_banned)} disabled={loading} style={{ flex: '1 1 auto', background: m.is_banned ? 'rgba(244,63,94,0.2)' : 'rgba(255,255,255,0.08)', color: m.is_banned ? '#f43f5e' : '#fff', border: `1px solid ${m.is_banned ? '#f43f5e' : 'transparent'}`, padding: '0.45rem 0.75rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600 }}>
                        {m.is_banned ? '🔓 Lås upp' : '🚫 Blockera'}
                      </button>
                      <button onClick={() => handleDeleteUser(m.id, m.email)} disabled={loading} style={{ flex: '1 1 auto', background: 'transparent', color: '#f43f5e', border: '1px solid #f43f5e', padding: '0.45rem 0.75rem', borderRadius: '6px', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600 }}>
                        🗑️ Radera
                      </button>
                    </div>
                  )}
                  {m.chat_agent && (
                    <div style={{ display: 'flex', gap: '1rem', background: 'rgba(0,0,0,0.2)', padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.05)', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8rem', cursor: 'pointer', color: 'var(--text-primary)' }}>
                          <input type="checkbox" checked={m.handles_chat} onChange={(e) => handleUpdateAgentQueues(m.email, e.target.checked, m.handles_email, m.handles_info, m.prio_chat, m.prio_email, m.prio_info)} style={{ accentColor: '#10b981' }} />
                          Chatt-kö
                        </label>
                        {m.handles_chat && (
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '0.25rem', marginLeft: '0.5rem' }}>
                            Prio: <input type="number" min="1" max="10" defaultValue={m.prio_chat || 1} onBlur={(e) => { const val = parseInt(e.target.value) || 1; if (val !== m.prio_chat) handleUpdateAgentQueues(m.email, m.handles_chat, m.handles_email, m.handles_info, val, m.prio_email, m.prio_info); }} style={{ width: '40px', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)', color: '#fff', borderRadius: '4px', padding: '0.1rem 0.25rem', fontSize: '0.75rem', textAlign: 'center' }} />
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8rem', cursor: 'pointer', color: 'var(--text-primary)' }}>
                          <input type="checkbox" checked={m.handles_email} onChange={(e) => handleUpdateAgentQueues(m.email, m.handles_chat, e.target.checked, m.handles_info, m.prio_chat, m.prio_email, m.prio_info)} style={{ accentColor: '#10b981' }} />
                          Support-kö
                        </label>
                        {m.handles_email && (
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '0.25rem', marginLeft: '0.5rem' }}>
                            Prio: <input type="number" min="1" max="10" defaultValue={m.prio_email || 1} onBlur={(e) => { const val = parseInt(e.target.value) || 1; if (val !== m.prio_email) handleUpdateAgentQueues(m.email, m.handles_chat, m.handles_email, m.handles_info, m.prio_chat, val, m.prio_info); }} style={{ width: '40px', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)', color: '#fff', borderRadius: '4px', padding: '0.1rem 0.25rem', fontSize: '0.75rem', textAlign: 'center' }} />
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8rem', cursor: 'pointer', color: 'var(--text-primary)' }}>
                          <input type="checkbox" checked={m.handles_info} onChange={(e) => handleUpdateAgentQueues(m.email, m.handles_chat, m.handles_email, e.target.checked, m.prio_chat, m.prio_email, m.prio_info)} style={{ accentColor: '#10b981' }} />
                          Info-kö
                        </label>
                        {m.handles_info && (
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '0.25rem', marginLeft: '0.5rem' }}>
                            Prio: <input type="number" min="1" max="10" defaultValue={m.prio_info || 1} onBlur={(e) => { const val = parseInt(e.target.value) || 1; if (val !== m.prio_info) handleUpdateAgentQueues(m.email, m.handles_chat, m.handles_email, m.handles_info, m.prio_chat, m.prio_email, val); }} style={{ width: '40px', background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)', color: '#fff', borderRadius: '4px', padding: '0.1rem 0.25rem', fontSize: '0.75rem', textAlign: 'center' }} />
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
                );
              });
            })()}
          </div>
        </div>
      )}

      {confirmDialog && createPortal(
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh', background: 'rgba(0,0,0,0.8)', zIndex: 1000000, display: 'flex', justifyContent: 'center', alignItems: 'center', padding: '1rem' }}>
          <div style={{ background: '#1e293b', padding: '2rem', borderRadius: '12px', maxWidth: '400px', width: '100%', textAlign: 'center', boxShadow: '0 10px 25px rgba(0,0,0,0.5)' }}>
            <h3 style={{ marginTop: 0, marginBottom: '1rem', color: '#fff' }}>Bekräfta</h3>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '2rem' }}>{confirmDialog.message}</p>
            <div style={{ display: 'flex', gap: '1rem', justifyContent: 'center' }}>
              <button 
                onClick={() => setConfirmDialog(null)}
                style={{ padding: '0.75rem 1.5rem', background: 'transparent', color: '#fff', border: '1px solid var(--border-color)', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Avbryt
              </button>
              <button 
                onClick={confirmDialog.onConfirm}
                style={{ padding: '0.75rem 1.5rem', background: '#f43f5e', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Jag är säker
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

    </div>
  );
}
