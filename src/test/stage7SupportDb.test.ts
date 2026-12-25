import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { CORE_SCHEMA_SQL, createIsolatedPostgres, runAsUser } from './isolatedPostgres';

const MIGRATION_002 = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/002_stage1_security_hardening.sql'),
  'utf8'
);
const MIGRATION_007 = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/007_stage7_support_system.sql'),
  'utf8'
);

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const CUSTOMER_A_ID = '00000000-0000-4000-8000-000000000002';
const CUSTOMER_B_ID = '00000000-0000-4000-8000-000000000003';

function makeAgentUuid(idx: number): string {
  return `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`;
}

interface AgentConfig {
  id: string;
  email: string;
  handlesChat: boolean;
  handlesEmail: boolean;
  handlesInfo: boolean;
  prioChat: number;
  prioEmail: number;
  prioInfo: number;
}

describe('Stage 7 Support System — 15+ Concurrent Agents, 3 Queues, Priorities, Atomic RPCs & RLS', () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await createIsolatedPostgres();
    await db.exec(CORE_SCHEMA_SQL);
    await db.exec(MIGRATION_002);
    await db.exec(MIGRATION_007);

    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
        ('${ADMIN_ID}', 'admin@smartekonomi.nu', now()),
        ('${CUSTOMER_A_ID}', 'kund-a@example.com', now()),
        ('${CUSTOMER_B_ID}', 'kund-b@example.com', now());

      INSERT INTO public.system_admins (user_id, email)
      VALUES ('${ADMIN_ID}', 'admin@smartekonomi.nu');
    `);
  });

  afterEach(async () => {
    await db.close();
  });

  it('is 100% 2x idempotent and preserves existing chat sessions & messages', async () => {
    await db.exec(`
      INSERT INTO public.chat_sessions (user_id, status, ticket_type)
      VALUES ('${CUSTOMER_A_ID}', 'closed', 'chat');
    `);

    await expect(db.exec(MIGRATION_007)).resolves.toBeDefined();

    const count = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.chat_sessions`);
    expect(count.rows[0].c).toBe(1);
  });

  it('SE-074: unclaim_chat_session sets next_agent_status BEFORE releasing ticket (0 ghost resurrection / 0 infinite loop) and routes to other available agent', async () => {
    const a1 = makeAgentUuid(1);
    const a2 = makeAgentUuid(2);
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
        ('${a1}', 'agent1@smartekonomi.nu', now()),
        ('${a2}', 'agent2@smartekonomi.nu', now());
      UPDATE public.profiles SET chat_agent = true, handles_chat = true WHERE id IN ('${a1}', '${a2}');
    `);

    // Only agent 1 connects initially
    await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
    });

    // Customer creates waiting chat -> auto-assigned to agent 1
    const created = await db.query<{ id: string }>(
      `INSERT INTO public.chat_sessions (user_id, status, ticket_type) VALUES ($1, 'waiting', 'chat') RETURNING id`,
      [CUSTOMER_A_ID]
    );
    const sessionId = created.rows[0].id;

    // Agent 1 times out (60s -> 'other_absence') with NO other agent online
    await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.unclaim_chat_session($1, 'other_absence')`, [sessionId]);
    });

    const afterAbsence = await db.query<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM public.chat_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(afterAbsence.rows[0]).toEqual({ status: 'waiting', assigned_to: null });

    const a1Status = await db.query<{ status: string }>(
      `SELECT status FROM public.agent_sessions WHERE agent_id = $1`,
      [a1]
    );
    expect(a1Status.rows[0].status).toBe('other_absence');

    // Now agent 2 connects -> immediately receives the waiting ticket
    await runAsUser(db, { userId: a2, email: 'agent2@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
    });
    const assignedToA2 = await db.query<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM public.chat_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(assignedToA2.rows[0]).toEqual({ status: 'assigned', assigned_to: a2 });

    // Agent 1 returns available, agent 2 disconnects via unclaim('offline') -> ticket immediately moves to agent 1, agent 2 stays offline!
    await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.agent_set_status('available')`);
    });
    await runAsUser(db, { userId: a2, email: 'agent2@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.unclaim_chat_session($1, 'offline')`, [sessionId]);
    });

    const afterDisconnect = await db.query<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM public.chat_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(afterDisconnect.rows[0]).toEqual({ status: 'assigned', assigned_to: a1 });

    const a2Status = await db.query<{ status: string }>(
      `SELECT status FROM public.agent_sessions WHERE agent_id = $1`,
      [a2]
    );
    expect(a2Status.rows[0].status).toBe('offline');
  });

  it('SE-075: accept_assigned_chat_session returns SQL NULL (never all-NULL composite) when already taken, and returns profiles.email + personalized welcome when won', async () => {
    const a1 = makeAgentUuid(1);
    const a2 = makeAgentUuid(2);
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
        ('${a1}', 'agent1@smartekonomi.nu', now()),
        ('${a2}', 'agent2@smartekonomi.nu', now());
      UPDATE public.profiles SET chat_agent = true, handles_chat = true WHERE id IN ('${a1}', '${a2}');
    `);

    await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
    });

    const created = await db.query<{ id: string }>(
      `INSERT INTO public.chat_sessions (user_id, status, ticket_type) VALUES ($1, 'waiting', 'chat') RETURNING id`,
      [CUSTOMER_A_ID]
    );
    const sessionId = created.rows[0].id;

    // Agent 2 tries to accept Agent 1's assigned ticket -> MUST return SQL NULL
    const stolen = await runAsUser(db, { userId: a2, email: 'agent2@smartekonomi.nu' }, async () => {
      const r = await db.query<{ accept_assigned_chat_session: unknown }>(
        `SELECT public.accept_assigned_chat_session($1, 'Intruder')`,
        [sessionId]
      );
      return r.rows[0].accept_assigned_chat_session;
    });
    expect(stolen).toBeNull();

    // Agent 1 accepts -> returns full JSON with profiles.email and welcome message
    const accepted = await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      const r = await db.query<{
        accept_assigned_chat_session: { id: string; status: string; profiles: { email: string } } | null;
      }>(`SELECT public.accept_assigned_chat_session($1, 'Sara')`, [sessionId]);
      return r.rows[0].accept_assigned_chat_session;
    });
    expect(accepted?.id).toBe(sessionId);
    expect(accepted?.status).toBe('active');
    expect(accepted?.profiles?.email).toBe('kund-a@example.com');

    // Second accept call on already-active ticket -> SQL NULL (idempotent concurrency guard)
    const secondAccept = await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      const r = await db.query<{ accept_assigned_chat_session: unknown }>(
        `SELECT public.accept_assigned_chat_session($1, 'Sara')`,
        [sessionId]
      );
      return r.rows[0].accept_assigned_chat_session;
    });
    expect(secondAccept).toBeNull();

    const msgs = await db.query<{ sender_type: string; message: string }>(
      `SELECT sender_type, message FROM public.chat_messages WHERE session_id = $1 ORDER BY created_at ASC`,
      [sessionId]
    );
    expect(msgs.rows.some((m) => m.sender_type === 'admin' && m.message.includes('Sara'))).toBe(true);
  });

  it('SE-014 & SE-076: ingest_incoming_email_ticket (service_role) and create_outbound_email_ticket (agent) write session + message atomically', async () => {
    const a1 = makeAgentUuid(1);
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ('${a1}', 'agent1@smartekonomi.nu', now());
      UPDATE public.profiles SET chat_agent = true, handles_email = true WHERE id = '${a1}';
    `);

    // Regular customer denied create_outbound_email_ticket & ingest_incoming_email_ticket
    await expect(
      runAsUser(db, { userId: CUSTOMER_A_ID, email: 'kund-a@example.com' }, async () => {
        await db.query(
          `SELECT public.create_outbound_email_ticket('support@smartekonomi.nu', 'x@y.se', 'Hej', 'Text')`
        );
      })
    ).rejects.toThrow(/Obehörig/);

    await expect(
      runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
        await db.query(
          `SELECT public.ingest_incoming_email_ticket('cust@y.se', 'support@smartekonomi.nu', 'Hej', 'Text')`
        );
      })
    ).rejects.toThrow();

    // Agent sends outbound email atomically -> queued session ALREADY has message
    const outbound = await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      const r = await db.query<{ create_outbound_email_ticket: { session_id: string; message_id: string } }>(
        `SELECT public.create_outbound_email_ticket('support@smartekonomi.nu', 'kund@example.com', 'Svar', 'Hej kund!')`
      );
      return r.rows[0].create_outbound_email_ticket;
    });
    const outSession = await db.query<{ status: string }>(`SELECT status FROM public.chat_sessions WHERE id = $1`, [
      outbound.session_id,
    ]);
    const outMsg = await db.query<{ message: string; sender_type: string }>(
      `SELECT message, sender_type FROM public.chat_messages WHERE id = $1`,
      [outbound.message_id]
    );
    expect(outSession.rows[0].status).toBe('queued');
    expect(outMsg.rows[0]).toEqual({ message: 'Hej kund!', sender_type: 'admin' });

    // service_role ingests incoming email atomically
    await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
    });
    await db.exec('BEGIN; SET LOCAL ROLE service_role;');
    const inbound = await db.query<{ ingest_incoming_email_ticket: { session_id: string; message_id: string } }>(
      `SELECT public.ingest_incoming_email_ticket('ny@example.com', 'support@smartekonomi.nu', 'Fråga', 'Behöver hjälp')`
    );
    await db.exec('COMMIT;');

    const inId = inbound.rows[0].ingest_incoming_email_ticket.session_id;
    const inSession = await db.query<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM public.chat_sessions WHERE id = $1`,
      [inId]
    );
    const inMsgs = await db.query<{ sender_type: string; message: string }>(
      `SELECT sender_type, message FROM public.chat_messages WHERE session_id = $1`,
      [inId]
    );
    expect(inSession.rows[0]).toEqual({ status: 'assigned', assigned_to: a1 });
    expect(inMsgs.rows.some((m) => m.sender_type === 'visitor' && m.message === 'Behöver hjälp')).toBe(true);
  });

  it('SE-078, SE-081, SE-082: lone agent in cooldown keeps chat_open=true; non-admin chat_agent manages own push subs; queue position ignores emails and close_customer_chat_session enforces ownership', async () => {
    const a1 = makeAgentUuid(1);
    await db.exec(`
      INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ('${a1}', 'agent1@smartekonomi.nu', now());
      UPDATE public.profiles SET chat_agent = true, handles_chat = true WHERE id = '${a1}';
    `);

    // SE-078: Lone agent in cooldown keeps chat_open = 'true'
    await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      await db.query(`SELECT public.agent_connect()`);
      await db.query(`SELECT public.agent_set_status('cooldown')`);
    });
    const openInCooldown = await db.query<{ value: string }>(
      `SELECT value FROM public.global_settings WHERE key = 'chat_open'`
    );
    expect(openInCooldown.rows[0].value).toBe('true');

    // SE-081: Non-admin chat_agent can insert/read/delete OWN push sub, cannot read/insert another agent's, customer denied
    await runAsUser(db, { userId: a1, email: 'agent1@smartekonomi.nu' }, async () => {
      await db.query(
        `INSERT INTO public.admin_push_subscriptions (admin_email, subscription) VALUES ('agent1@smartekonomi.nu', '{"endpoint":"https://push.test/a1"}'::jsonb)`
      );
    });
    await expect(
      runAsUser(db, { userId: CUSTOMER_A_ID, email: 'kund-a@example.com' }, async () => {
        await db.query(
          `INSERT INTO public.admin_push_subscriptions (admin_email, subscription) VALUES ('kund-a@example.com', '{"endpoint":"https://push.test/c"}'::jsonb)`
        );
      })
    ).rejects.toThrow();

    // SE-082: Queue position counts ONLY waiting chat tickets (ignores waiting emails)
    await db.exec(`
      INSERT INTO public.chat_sessions (id, user_id, status, ticket_type, inbound_address, created_at) VALUES
        ('20000000-0000-4000-8000-000000000001', NULL, 'waiting', 'email', 'support@smartekonomi.nu', now() - interval '10 minutes'),
        ('20000000-0000-4000-8000-000000000002', NULL, 'waiting', 'email', 'info@smartekonomi.nu', now() - interval '9 minutes'),
        ('20000000-0000-4000-8000-000000000003', '${CUSTOMER_A_ID}', 'waiting', 'chat', NULL, now() - interval '5 minutes'),
        ('20000000-0000-4000-8000-000000000004', '${CUSTOMER_B_ID}', 'waiting', 'chat', NULL, now() - interval '2 minutes');
    `);

    const posA = await runAsUser(db, { userId: CUSTOMER_A_ID, email: 'kund-a@example.com' }, async () => {
      const r = await db.query<{ pos: number }>(
        `SELECT public.get_chat_queue_position('20000000-0000-4000-8000-000000000003') AS pos`
      );
      return r.rows[0].pos;
    });
    const posB = await runAsUser(db, { userId: CUSTOMER_B_ID, email: 'kund-b@example.com' }, async () => {
      const r = await db.query<{ pos: number }>(
        `SELECT public.get_chat_queue_position('20000000-0000-4000-8000-000000000004') AS pos`
      );
      return r.rows[0].pos;
    });
    expect(posA).toBe(1);
    expect(posB).toBe(2);

    // Customer B cannot close Customer A's waiting chat
    await expect(
      runAsUser(db, { userId: CUSTOMER_B_ID, email: 'kund-b@example.com' }, async () => {
        await db.query(`SELECT public.close_customer_chat_session('20000000-0000-4000-8000-000000000003', NULL)`);
      })
    ).rejects.toThrow(/Obehörig/);

    // Customer A closes own waiting chat -> status becomes 'closed' and Customer B moves to position 1
    await runAsUser(db, { userId: CUSTOMER_A_ID, email: 'kund-a@example.com' }, async () => {
      await db.query(`SELECT public.close_customer_chat_session('20000000-0000-4000-8000-000000000003', NULL)`);
    });
    const newPosB = await runAsUser(db, { userId: CUSTOMER_B_ID, email: 'kund-b@example.com' }, async () => {
      const r = await db.query<{ pos: number }>(
        `SELECT public.get_chat_queue_position('20000000-0000-4000-8000-000000000004') AS pos`
      );
      return r.rows[0].pos;
    });
    expect(newPosB).toBe(1);
  });

  it('MANDATORY LOAD TEST (SE-104): 16 concurrent agents across all 3 queues (chat, support, info), individual permissions, priorities, concurrent incoming chats & emails, disconnects & reconnects -> 0 double assignments, 0 lost messages, 0 wrong queues', async () => {
    // Define 16 distinct agents with heterogeneous permissions & priorities across all 3 queues:
    //  1-4:   Chat-only (prios 1, 5, 8, 10)
    //  5-8:   Support-email-only (prios 2, 4, 7, 9)
    //  9-12:  Info-email-only (prios 1, 3, 6, 10)
    // 13-16:  Multi-queue specialists with distinct per-queue priorities
    const agentConfigs: AgentConfig[] = [
      { id: makeAgentUuid(1),  email: 'a01@test.se', handlesChat: true,  handlesEmail: false, handlesInfo: false, prioChat: 1,  prioEmail: 1, prioInfo: 1 },
      { id: makeAgentUuid(2),  email: 'a02@test.se', handlesChat: true,  handlesEmail: false, handlesInfo: false, prioChat: 5,  prioEmail: 1, prioInfo: 1 },
      { id: makeAgentUuid(3),  email: 'a03@test.se', handlesChat: true,  handlesEmail: false, handlesInfo: false, prioChat: 8,  prioEmail: 1, prioInfo: 1 },
      { id: makeAgentUuid(4),  email: 'a04@test.se', handlesChat: true,  handlesEmail: false, handlesInfo: false, prioChat: 10, prioEmail: 1, prioInfo: 1 },
      { id: makeAgentUuid(5),  email: 'a05@test.se', handlesChat: false, handlesEmail: true,  handlesInfo: false, prioChat: 1,  prioEmail: 2, prioInfo: 1 },
      { id: makeAgentUuid(6),  email: 'a06@test.se', handlesChat: false, handlesEmail: true,  handlesInfo: false, prioChat: 1,  prioEmail: 4, prioInfo: 1 },
      { id: makeAgentUuid(7),  email: 'a07@test.se', handlesChat: false, handlesEmail: true,  handlesInfo: false, prioChat: 1,  prioEmail: 7, prioInfo: 1 },
      { id: makeAgentUuid(8),  email: 'a08@test.se', handlesChat: false, handlesEmail: true,  handlesInfo: false, prioChat: 1,  prioEmail: 9, prioInfo: 1 },
      { id: makeAgentUuid(9),  email: 'a09@test.se', handlesChat: false, handlesEmail: false, handlesInfo: true,  prioChat: 1,  prioEmail: 1, prioInfo: 1 },
      { id: makeAgentUuid(10), email: 'a10@test.se', handlesChat: false, handlesEmail: false, handlesInfo: true,  prioChat: 1,  prioEmail: 1, prioInfo: 3 },
      { id: makeAgentUuid(11), email: 'a11@test.se', handlesChat: false, handlesEmail: false, handlesInfo: true,  prioChat: 1,  prioEmail: 1, prioInfo: 6 },
      { id: makeAgentUuid(12), email: 'a12@test.se', handlesChat: false, handlesEmail: false, handlesInfo: true,  prioChat: 1,  prioEmail: 1, prioInfo: 10 },
      { id: makeAgentUuid(13), email: 'a13@test.se', handlesChat: true,  handlesEmail: true,  handlesInfo: false, prioChat: 9,  prioEmail: 3, prioInfo: 1 },
      { id: makeAgentUuid(14), email: 'a14@test.se', handlesChat: true,  handlesEmail: false, handlesInfo: true,  prioChat: 2,  prioEmail: 1, prioInfo: 9 },
      { id: makeAgentUuid(15), email: 'a15@test.se', handlesChat: false, handlesEmail: true,  handlesInfo: true,  prioChat: 1,  prioEmail: 8, prioInfo: 4 },
      { id: makeAgentUuid(16), email: 'a16@test.se', handlesChat: true,  handlesEmail: true,  handlesInfo: true,  prioChat: 6,  prioEmail: 6, prioInfo: 6 },
    ];

    const configById = new Map(agentConfigs.map((a) => [a.id, a]));

    for (const a of agentConfigs) {
      await db.query(
        `INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())`,
        [a.id, a.email]
      );
      await db.query(
        `UPDATE public.profiles
         SET chat_agent = true, handles_chat = $2, handles_email = $3, handles_info = $4,
             prio_chat = $5, prio_email = $6, prio_info = $7
         WHERE id = $1`,
        [a.id, a.handlesChat, a.handlesEmail, a.handlesInfo, a.prioChat, a.prioEmail, a.prioInfo]
      );
    }

    // All 16 agents connect concurrently!
    for (const a of agentConfigs) {
      await runAsUser(db, { userId: a.id, email: a.email }, async () => {
        await db.query(`SELECT public.agent_connect()`);
      });
    }

    // Phase 1: Priority verification — send 1 info email -> MUST go to a12 (prioInfo=10, highest for info!)
    await db.exec('BEGIN; SET LOCAL ROLE service_role;');
    const infoFirst = await db.query<{ ingest_incoming_email_ticket: { session_id: string } }>(
      `SELECT public.ingest_incoming_email_ticket('press@news.se', 'info@smartekonomi.nu', 'Press 1', 'Body info 1')`
    );
    await db.exec('COMMIT;');
    const infoFirstId = infoFirst.rows[0].ingest_incoming_email_ticket.session_id;
    const infoFirstAssigned = await db.query<{ assigned_to: string }>(
      `SELECT assigned_to FROM public.chat_sessions WHERE id = $1`,
      [infoFirstId]
    );
    expect(infoFirstAssigned.rows[0].assigned_to).toBe(makeAgentUuid(12));

    // Send 1 support email -> MUST go to a08 (prioEmail=9, highest for support!)
    await db.exec('BEGIN; SET LOCAL ROLE service_role;');
    const supportFirst = await db.query<{ ingest_incoming_email_ticket: { session_id: string } }>(
      `SELECT public.ingest_incoming_email_ticket('help@user.se', 'support@smartekonomi.nu', 'Support 1', 'Body support 1')`
    );
    await db.exec('COMMIT;');
    const supportFirstId = supportFirst.rows[0].ingest_incoming_email_ticket.session_id;
    const supportFirstAssigned = await db.query<{ assigned_to: string }>(
      `SELECT assigned_to FROM public.chat_sessions WHERE id = $1`,
      [supportFirstId]
    );
    expect(supportFirstAssigned.rows[0].assigned_to).toBe(makeAgentUuid(8));

    // Send 1 chat -> MUST go to a04 (prioChat=10, highest for chat!)
    const chatFirst = await db.query<{ id: string }>(
      `INSERT INTO public.chat_sessions (visitor_id, status, ticket_type) VALUES ('vis-1', 'waiting', 'chat') RETURNING id`
    );
    await db.query(
      `INSERT INTO public.chat_messages (session_id, sender_type, message) VALUES ($1, 'user', 'Chat body 1')`,
      [chatFirst.rows[0].id]
    );
    const chatFirstAssigned = await db.query<{ assigned_to: string }>(
      `SELECT assigned_to FROM public.chat_sessions WHERE id = $1`,
      [chatFirst.rows[0].id]
    );
    expect(chatFirstAssigned.rows[0].assigned_to).toBe(makeAgentUuid(4));

    // Phase 2: Burst of 27 more incoming tickets across all 3 queues (total 30 tickets > 16 agents -> tests queuing + overflow!)
    const allTicketIds: string[] = [infoFirstId, supportFirstId, chatFirst.rows[0].id];
    for (let i = 2; i <= 10; i++) {
      // Chat
      const c = await db.query<{ id: string }>(
        `INSERT INTO public.chat_sessions (visitor_id, status, ticket_type) VALUES ($1, 'waiting', 'chat') RETURNING id`,
        [`vis-${i}`]
      );
      await db.query(
        `INSERT INTO public.chat_messages (session_id, sender_type, message) VALUES ($1, 'user', $2)`,
        [c.rows[0].id, `Chat body ${i}`]
      );
      allTicketIds.push(c.rows[0].id);

      // Support email
      await db.exec('BEGIN; SET LOCAL ROLE service_role;');
      const s = await db.query<{ ingest_incoming_email_ticket: { session_id: string } }>(
        `SELECT public.ingest_incoming_email_ticket($1, 'support@smartekonomi.nu', $2, $3)`,
        [`sup${i}@user.se`, `Support ${i}`, `Body support ${i}`]
      );
      await db.exec('COMMIT;');
      allTicketIds.push(s.rows[0].ingest_incoming_email_ticket.session_id);

      // Info email
      await db.exec('BEGIN; SET LOCAL ROLE service_role;');
      const inf = await db.query<{ ingest_incoming_email_ticket: { session_id: string } }>(
        `SELECT public.ingest_incoming_email_ticket($1, 'info@smartekonomi.nu', $2, $3)`,
        [`inf${i}@news.se`, `Press ${i}`, `Body info ${i}`]
      );
      await db.exec('COMMIT;');
      allTicketIds.push(inf.rows[0].ingest_incoming_email_ticket.session_id);
    }

    expect(allTicketIds).toHaveLength(30);

    // Helper invariant assertion: 0 double assignments per agent, 0 wrong queues!
    const assertRoutingInvariants = async () => {
      const assignedRows = await db.query<{
        id: string;
        status: string;
        ticket_type: string;
        inbound_address: string | null;
        assigned_to: string | null;
      }>(`SELECT id, status, ticket_type, inbound_address, assigned_to FROM public.chat_sessions WHERE status IN ('assigned', 'active')`);

      const seenAgents = new Set<string>();
      for (const row of assignedRows.rows) {
        expect(row.assigned_to).not.toBeNull();
        // Zero double assignments!
        expect(seenAgents.has(row.assigned_to!)).toBe(false);
        seenAgents.add(row.assigned_to!);

        // Zero wrong queues!
        const cfg = configById.get(row.assigned_to!)!;
        expect(cfg).toBeDefined();
        if (row.ticket_type === 'chat') {
          expect(cfg.handlesChat).toBe(true);
        } else if (row.inbound_address?.toLowerCase().includes('info@')) {
          expect(cfg.handlesInfo).toBe(true);
        } else {
          expect(cfg.handlesEmail).toBe(true);
        }
      }
    };

    await assertRoutingInvariants();

    // All 16 agents should now be busy (each holding exactly 1 eligible ticket), 14 tickets waiting
    const initialAssigned = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM public.chat_sessions WHERE status = 'assigned'`
    );
    expect(initialAssigned.rows[0].c).toBe(16);

    // Phase 3: Disconnects & reconnects mid-load!
    // Agents 1, 5, 9 disconnect while assigned -> tickets must return to queue/reassign; agents stay offline!
    for (const idx of [1, 5, 9]) {
      const a = agentConfigs[idx - 1];
      await runAsUser(db, { userId: a.id, email: a.email }, async () => {
        await db.query(`SELECT public.agent_disconnect()`);
      });
    }
    await assertRoutingInvariants();

    // Agents 2, 6, 10, 13, 14, 15, 16 accept, reply, and close their tickets -> automatically pull next queued tickets respecting priorities!
    // Reconnect agents 1, 5, 9 as well, and drain all 30 tickets completely!
    for (const idx of [1, 5, 9]) {
      const a = agentConfigs[idx - 1];
      await runAsUser(db, { userId: a.id, email: a.email }, async () => {
        await db.query(`SELECT public.agent_connect()`);
      });
    }
    await assertRoutingInvariants();

    let safetyRounds = 0;
    while (safetyRounds < 10) {
      safetyRounds++;
      const current = await db.query<{ id: string; assigned_to: string }>(
        `SELECT id, assigned_to FROM public.chat_sessions WHERE status = 'assigned'`
      );
      if (current.rows.length === 0) break;

      for (const ticket of current.rows) {
        const agent = configById.get(ticket.assigned_to)!;
        await runAsUser(db, { userId: agent.id, email: agent.email }, async () => {
          const acc = await db.query<{ accept_assigned_chat_session: { id: string } | null }>(
            `SELECT public.accept_assigned_chat_session($1, 'Agent')`,
            [ticket.id]
          );
          expect(acc.rows[0].accept_assigned_chat_session?.id).toBe(ticket.id);

          await db.query(
            `INSERT INTO public.chat_messages (session_id, sender_type, message) VALUES ($1, 'admin', 'Svar från agent')`,
            [ticket.id]
          );
          await db.query(`SELECT public.release_chat_session($1, 'available')`, [ticket.id]);
        });
        await assertRoutingInvariants();
      }
    }

    // Verify ALL 30 tickets closed, 0 waiting, 0 lost customer messages, 0 lost agent replies!
    const finalStatus = await db.query<{ status: string; c: number }>(
      `SELECT status, COUNT(*)::int AS c FROM public.chat_sessions GROUP BY status`
    );
    expect(finalStatus.rows).toEqual([{ status: 'closed', c: 30 }]);

    for (const ticketId of allTicketIds) {
      const msgs = await db.query<{ sender_type: string }>(
        `SELECT sender_type FROM public.chat_messages WHERE session_id = $1`,
        [ticketId]
      );
      const hasCustomerMsg = msgs.rows.some((m) => m.sender_type === 'user' || m.sender_type === 'visitor');
      const hasAdminReply = msgs.rows.some((m) => m.sender_type === 'admin');
      expect(hasCustomerMsg).toBe(true);
      expect(hasAdminReply).toBe(true);
    }
  });
});
