import React, { useState, useEffect, useRef } from 'react';
import { supabase } from '../supabase';
import { useAuth } from '../AuthContext';

export default function ChatBubble() {
  const { user } = useAuth();
  const [chatGlobalOpen, setChatGlobalOpen] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [visitorId, setVisitorId] = useState<string | null>(() => localStorage.getItem('visitor_session_id'));
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionStatus, setSessionStatus] = useState<'waiting' | 'assigned' | 'active' | 'closed' | null>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [inputText, setInputText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [queuePosition, setQueuePosition] = useState<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isOpenRef = useRef(isOpen);
  const chatGenerationRef = useRef(0);
  const sessionOwnerRef = useRef<{ sessionId: string | null; userId: string | null }>({
    sessionId: null,
    userId: null,
  });
  const verifyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userId = user?.id ?? null;

  // SE-073: Nollställ all chattdata och invalidera pågående asynkrona svar omedelbart vid kontobyte/utloggning
  useEffect(() => {
    chatGenerationRef.current += 1;
    sessionOwnerRef.current = { sessionId: null, userId: null };
    if (verifyTimerRef.current !== null) {
      clearTimeout(verifyTimerRef.current);
      verifyTimerRef.current = null;
    }
    setSessionId(null);
    setSessionStatus(null);
    setMessages([]);
    setInputText('');
    setUnreadCount(0);
    setQueuePosition(null);
    setIsOpen(false);
    setIsSending(false);
  }, [userId]);

  useEffect(() => {
    return () => {
      chatGenerationRef.current += 1;
      if (verifyTimerRef.current !== null) {
        clearTimeout(verifyTimerRef.current);
        verifyTimerRef.current = null;
      }
    };
  }, []);

  // Keep ref in sync and reset unread when opening
  useEffect(() => {
    isOpenRef.current = isOpen;
    if (isOpen) setUnreadCount(0);
  }, [isOpen]);

  // SE-089: Polla bara tills visitor_session_id hittats (stoppa intervallet direkt!)
  useEffect(() => {
    if (userId || visitorId) return;

    const interval = setInterval(() => {
      const currentId = localStorage.getItem('visitor_session_id');
      if (currentId) {
        setVisitorId(currentId);
        clearInterval(interval);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [userId, visitorId]);

  // Scroll to bottom when messages change
  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    }
  }, [messages, isOpen]);

  // Fetch initial chat status and listen to changes
  useEffect(() => {
    const fetchChatStatus = async () => {
      const { data } = await supabase.from('global_settings').select('value').eq('key', 'chat_open').single();
      if (data) {
        setChatGlobalOpen(data.value === 'true');
      }
    };
    
    fetchChatStatus();
    
    // Lyssna i realtid på när admin öppnar/stänger chatten
    const settingsChannel = supabase.channel('global_settings_chat')
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'global_settings', filter: `key=eq.chat_open` }, (payload: any) => {
        if (payload.new && payload.new.value) {
          setChatGlobalOpen(payload.new.value === 'true');
        }
      })
      .subscribe();

    return () => {
      supabase.removeChannel(settingsChannel);
    };
  }, []);

  // Fetch existing session and messages if user is logged in or visitor
  useEffect(() => {
    if ((!chatGlobalOpen && !sessionId) || (!userId && !visitorId)) return;

    const generationAtStart = chatGenerationRef.current;

    const initChat = async () => {
      // Find active, assigned or waiting session
      let query = supabase
        .from('chat_sessions')
        .select('id, status')
        .in('status', ['waiting', 'assigned', 'active'])
        .order('created_at', { ascending: false })
        .limit(1);

      if (userId) {
        query = query.eq('user_id', userId);
      } else if (visitorId) {
        query = query.eq('visitor_id', visitorId);
      } else {
        return;
      }

      const { data: sessionData } = await query.maybeSingle();
      if (chatGenerationRef.current !== generationAtStart) return;

      if (sessionData) {
        sessionOwnerRef.current = { sessionId: sessionData.id, userId };
        setSessionId(sessionData.id);
        setSessionStatus(sessionData.status as any);
        // Fetch messages
        const { data: msgs } = await supabase
          .from('chat_messages')
          .select('*')
          .eq('session_id', sessionData.id)
          .order('created_at', { ascending: true });

        if (chatGenerationRef.current !== generationAtStart) return;
        if (msgs) setMessages(msgs);
      } else {
        sessionOwnerRef.current = { sessionId: null, userId: null };
        setSessionId(null);
        setSessionStatus(null);
        setMessages([]);
      }
    };

    initChat();
  }, [userId, visitorId, chatGlobalOpen]);

  // Listen to new messages and session status changes if we have a session belonging to current user
  useEffect(() => {
    if (
      !sessionId ||
      sessionOwnerRef.current.sessionId !== sessionId ||
      sessionOwnerRef.current.userId !== userId
    ) {
      return;
    }

    const generationAtStart = chatGenerationRef.current;
    const channel = supabase.channel(`chat_${sessionId}_${generationAtStart}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages', filter: `session_id=eq.${sessionId}` }, (payload: { new: { [key: string]: any } }) => {
        if (chatGenerationRef.current !== generationAtStart) return;
        setMessages(prev => {
          if (prev.some(m => m.id === payload.new.id)) return prev;
          return [...prev, payload.new];
        });
        
        if (payload.new.sender_type === 'admin' && !isOpenRef.current) {
          setUnreadCount(prev => prev + 1);
        }
      })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'chat_sessions', filter: `id=eq.${sessionId}` }, (payload: { new: { [key: string]: string } }) => {
        if (chatGenerationRef.current !== generationAtStart) return;
        if (payload.new.status) {
          setSessionStatus(payload.new.status as 'active' | 'waiting' | 'closed');
        }
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [sessionId, userId]);

  // Prenumerera på kö-förändringar i realtid + en långsam fallback-poll
  useEffect(() => {
    if (
      sessionStatus !== 'waiting' ||
      !sessionId ||
      sessionOwnerRef.current.sessionId !== sessionId ||
      sessionOwnerRef.current.userId !== userId
    ) {
      setQueuePosition(null);
      return;
    }

    let cancelled = false;
    const generationAtStart = chatGenerationRef.current;

    const fetchQueue = async () => {
      // SE-082: Använd SECURITY DEFINER-RPC för exakt chatt-köplats (exkluderar mejlärenden och RLS-luckor)
      const { data, error } = await supabase.rpc('get_chat_queue_position', {
        p_session_id: sessionId,
      });
      if (cancelled || chatGenerationRef.current !== generationAtStart) return;
      if (!error && typeof data === 'number' && Number.isFinite(data)) {
        setQueuePosition(data);
      } else {
        setQueuePosition(null);
      }
    };

    // Kör direkt en gång
    fetchQueue();
    
    // Säkerhets-poll var 30:e sekund
    const interval = setInterval(fetchQueue, 30000);

    // Realtidsprenumeration på databasen (tvingar en uppdatering så fort någon chatt ändras)
    const queueChannel = supabase.channel(`global_queue_updates_for_visitor_${generationAtStart}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'chat_sessions' }, () => {
        if (cancelled || chatGenerationRef.current !== generationAtStart) return;
        fetchQueue();
      })
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'chat_sessions' }, () => {
        if (cancelled || chatGenerationRef.current !== generationAtStart) return;
        fetchQueue();
      })
      .subscribe();

    return () => {
      cancelled = true;
      clearInterval(interval);
      supabase.removeChannel(queueChannel);
    };
  }, [sessionStatus, sessionId, userId]);

  const sendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim() || (!user && !visitorId) || isSending) return;
    
    const generationAtSend = chatGenerationRef.current;
    setIsSending(true);
    let currentSessionId = sessionId;

    try {
      // Create session if it doesn't exist
      if (!currentSessionId) {
        const insertData: any = {};
        if (user) insertData.user_id = user.id;
        else if (visitorId) insertData.visitor_id = visitorId;

        const { data: newSession, error: sessionErr } = await supabase
          .from('chat_sessions')
          .insert(insertData)
          .select('id')
          .single();
          
        if (chatGenerationRef.current !== generationAtSend) return;
        if (sessionErr) throw sessionErr;
        currentSessionId = newSession.id;
        sessionOwnerRef.current = { sessionId: newSession.id, userId };
        setSessionId(newSession.id);
        
        // Fix: Läs av status igen efter en halv sekund eftersom backend-triggern 
        // kan tilldela ärendet omedelbart (innan vår websocket hinner prenumerera)
        if (verifyTimerRef.current !== null) {
          clearTimeout(verifyTimerRef.current);
        }
        verifyTimerRef.current = setTimeout(async () => {
          if (chatGenerationRef.current !== generationAtSend) return;
          const { data: verifySession } = await supabase
            .from('chat_sessions')
            .select('status, assigned_name, ticket_type')
            .eq('id', newSession.id)
            .single();
          if (chatGenerationRef.current !== generationAtSend) return;
          if (verifySession) {
            setSessionStatus(verifySession.status as any);

            // Om backend-triggern precis tilldelade ärendet till en agent,
            // väcker vi agentens telefon via verifierat API-anrop (SE-004).
            if (verifySession.status === 'assigned' && verifySession.assigned_name) {
              const { data: { session } } = await supabase.auth.getSession();
              if (chatGenerationRef.current !== generationAtSend) return;
              const headers: Record<string, string> = { 'Content-Type': 'application/json' };
              if (session?.access_token) {
                headers.Authorization = `Bearer ${session.access_token}`;
              }
              fetch('/api/send-push', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  action: 'assigned',
                  session_id: newSession.id,
                  visitor_id: !userId ? visitorId : undefined,
                }),
              }).catch(err => console.error('Kunde inte skicka push från kund-vy:', err));
            }
          }
        }, 800);
      }

      // Insert message
      const { data: insertedMsg, error: msgErr } = await supabase
        .from('chat_messages')
        .insert({
          session_id: currentSessionId,
          sender_type: 'user',
          message: inputText.trim()
        })
        .select()
        .single();
        
      if (chatGenerationRef.current !== generationAtSend) return;
      if (msgErr) throw msgErr;

      setMessages(prev => {
        if (prev.some(m => m.id === insertedMsg.id)) return prev;
        return [...prev, insertedMsg];
      });

      setInputText('');
    } catch (err: any) {
      if (chatGenerationRef.current !== generationAtSend) return;
      console.error("Kunde inte skicka meddelande", err);
      alert("Något gick fel: " + (err.message || err.details || JSON.stringify(err)));
    } finally {
      if (chatGenerationRef.current === generationAtSend) {
        setIsSending(false);
      }
    }
  };

  if ((!chatGlobalOpen && !sessionId) || (!user && !visitorId)) return null;

  return (
    <div style={{ position: 'fixed', bottom: '20px', right: '20px', zIndex: 9999, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
      {isOpen && (
          <div style={{ 
            width: '320px', 
            height: '400px', 
            background: '#0b0f19', 
          borderRadius: '12px', 
          boxShadow: '0 10px 25px rgba(0,0,0,0.5)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          marginBottom: '10px',
          border: '1px solid var(--border-color)'
        }}>
          {/* Header */}
          <div style={{ background: 'var(--accent-gradient)', padding: '15px', color: 'white', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.1rem' }}>Kundservice</h3>
            </div>
            <div style={{ display: 'flex', gap: '15px', alignItems: 'center' }}>
              <button onClick={() => setIsOpen(false)} title="Minimera" style={{ background: 'none', border: 'none', color: 'white', cursor: 'pointer', fontSize: '1.5rem', lineHeight: '10px', paddingBottom: '8px' }}>_</button>
              <button onClick={async () => {
                if (verifyTimerRef.current !== null) {
                  clearTimeout(verifyTimerRef.current);
                  verifyTimerRef.current = null;
                }
                if (sessionId && sessionStatus !== 'closed') {
                  // SE-082: Stänger väntande/tilldelad session i DB (undviker dubbla köärenden) eller loggar avslut i aktiv chatt
                  await supabase.rpc('close_customer_chat_session', {
                    p_session_id: sessionId,
                    p_visitor_id: !userId ? visitorId : null,
                  });
                }
                sessionOwnerRef.current = { sessionId: null, userId: null };
                setSessionId(null);
                setSessionStatus(null);
                setMessages([]);
                setQueuePosition(null);
                setIsOpen(false);
              }} title="Avsluta chatt" style={{ background: 'none', border: 'none', color: 'white', cursor: 'pointer', fontSize: '1.2rem' }}>✕</button>
            </div>
          </div>

          {/* Messages Area */}
          <div ref={scrollContainerRef} style={{ flex: 1, padding: '15px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {messages.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)', marginTop: '50px' }}>
                <p>👋 Hej! Hur kan vi hjälpa dig idag?</p>
              </div>
            ) : (
              messages.map(msg => {
                const isSystem = msg.sender_type === 'system' || msg.message.startsWith('🤖');
                return (
                  <div key={msg.id} data-sender-type={isSystem ? 'system' : msg.sender_type} style={{ 
                    alignSelf: msg.sender_type === 'user' ? 'flex-end' : 'flex-start',
                    background: msg.sender_type === 'user' ? 'var(--accent-color)' : (isSystem ? 'rgba(99, 102, 241, 0.15)' : 'rgba(255,255,255,0.1)'),
                    color: msg.sender_type === 'user' ? 'white' : 'var(--text-primary)',
                    padding: isSystem ? '10px 14px' : '8px 12px',
                    borderRadius: '12px',
                    maxWidth: isSystem ? '85%' : '80%',
                    border: isSystem ? '1px solid rgba(99, 102, 241, 0.3)' : 'none',
                    display: isSystem ? 'flex' : 'block',
                    alignItems: isSystem ? 'flex-start' : 'initial',
                    gap: isSystem ? '10px' : '0',
                    boxShadow: isSystem ? '0 4px 12px rgba(0,0,0,0.1)' : 'none',
                    wordBreak: 'break-word'
                  }}>
                    {isSystem ? (
                      <>
                        <span style={{ fontSize: '1.2rem', flexShrink: 0, lineHeight: 1 }}>🤖</span>
                        <span style={{ lineHeight: 1.4 }}>{msg.message.replace(/^🤖\s*/, '')}</span>
                      </>
                    ) : (
                      msg.message
                    )}
                  </div>
                );
              })
            )}
            
            {/* Virtual System Messages */}
            {sessionStatus === 'waiting' && queuePosition !== null && (
              <div style={{ 
                alignSelf: 'flex-start',
                background: 'rgba(99, 102, 241, 0.15)',
                color: 'var(--text-primary)',
                padding: '10px 14px',
                borderRadius: '12px',
                maxWidth: '85%',
                border: '1px solid rgba(99, 102, 241, 0.3)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '10px',
                boxShadow: '0 4px 12px rgba(0,0,0,0.1)'
              }}>
                <span style={{ fontSize: '1.2rem', flexShrink: 0, lineHeight: 1 }}>🤖</span>
                <span style={{ lineHeight: 1.4, wordBreak: 'break-word' }}>Din köplats är {queuePosition}.</span>
              </div>
            )}
            {sessionStatus === 'assigned' && (
              <div style={{ 
                alignSelf: 'flex-start',
                background: 'rgba(99, 102, 241, 0.15)',
                color: 'var(--text-primary)',
                padding: '10px 14px',
                borderRadius: '12px',
                maxWidth: '85%',
                border: '1px solid rgba(99, 102, 241, 0.3)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '10px',
                boxShadow: '0 4px 12px rgba(0,0,0,0.1)'
              }}>
                <span style={{ fontSize: '1.2rem', flexShrink: 0, lineHeight: 1 }}>🤖</span>
                <span style={{ lineHeight: 1.4, wordBreak: 'break-word' }}>Du kopplas nu fram till en kundservicemedarbetare...</span>
              </div>
            )}
          </div>

          {/* Input Area */}
          {(sessionStatus as string) === 'closed' ? (
            <div style={{ padding: '15px', borderTop: '1px solid var(--border-color)', textAlign: 'center', color: '#f43f5e', background: 'rgba(255,255,255,0.02)' }}>
              Chatten är avslutad av kundtjänst.<br/>
              <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Kryssa ner fönstret för att starta en ny.</span>
            </div>
          ) : (
            <form onSubmit={sendMessage} style={{ padding: '10px', borderTop: '1px solid var(--border-color)', display: 'flex', gap: '10px' }}>
              <input 
                type="text" 
                value={inputText}
                onChange={e => setInputText(e.target.value)}
                placeholder="Skriv ett meddelande..." 
                style={{ flex: 1, padding: '10px', borderRadius: '20px', border: '1px solid var(--border-color)', background: 'rgba(0,0,0,0.2)', color: 'white' }}
                disabled={isSending || (sessionStatus as string) === 'closed'}
              />
              <button 
                type="submit" 
                disabled={isSending || !inputText.trim() || (sessionStatus as string) === 'closed'}
                style={{ background: (sessionStatus as string) === 'closed' ? 'var(--border-color)' : 'var(--accent-color)', color: 'white', border: 'none', borderRadius: '50%', width: '40px', height: '40px', cursor: (sessionStatus as string) === 'closed' ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                ➤
              </button>
            </form>
          )}
        </div>
      )}

      {/* The Bubble Button */}
      {!isOpen && (
        <div style={{ position: 'relative' }}>
          {unreadCount > 0 && (
            <div style={{ 
              position: 'absolute', top: '-5px', right: '-5px', 
              background: '#f43f5e', color: 'white', borderRadius: '50%', 
              width: '24px', height: '24px', display: 'flex', 
              alignItems: 'center', justifyContent: 'center', 
              fontSize: '0.8rem', fontWeight: 'bold', zIndex: 10,
              boxShadow: '0 2px 5px rgba(0,0,0,0.5)'
            }}>
              {unreadCount}
            </div>
          )}
          <button 
            onClick={() => setIsOpen(true)}
            style={{ 
              width: '60px', 
              height: '60px', 
              borderRadius: '50%', 
              background: 'var(--accent-gradient)', 
              color: 'white', 
              border: 'none',
              boxShadow: '0 4px 15px rgba(0,0,0,0.3)',
              cursor: 'pointer',
              fontSize: '1.5rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              transition: 'transform 0.2s'
            }}
          >
            💬
          </button>
        </div>
      )}
    </div>
  );
}
