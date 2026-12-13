const { randomUUID } = require('node:crypto');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const QRCode = require('qrcode');
const { useDbAuthState } = require('./useDbAuthState');
const { createAutomation } = require('./automation');
const { allowed, phoneFor } = require('./policy');

async function bounded(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('WhatsApp timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function createWhatsappManager({
  sql,
  config,
  load = () => import('@whiskeysockets/baileys'),
  log = pino(),
  now,
  wait,
  fetchPdf,
}) {
  const owner = randomUUID();
  const botIds = new Set();
  let socket, auth, baileys, heartbeat, watchdog, reconnect, batch;
  let leaseEnd = 0,
    failures = 0,
    stopped = false;
  let state = { status: 'disconnected', qrDataUrl: null, connectedPhone: null, lastConnectedAt: null };
  let queue = Promise.resolve();
  const report = (error) =>
    log.error({ code: error.code || 'WHATSAPP_ERROR' }, 'WhatsApp session operation failed');
  function serialize(task) {
    const work = queue.then(task);
    queue = work.catch(report);
    return work;
  }
  const active = () => !stopped && Date.now() < leaseEnd;
  const ready = () => active() && !!socket && state.status === 'connected';

  async function status() {
    const [row] = await sql`SELECT status,lease_until>now() AS valid,qr_data_url,connected_phone,last_connected_at
      FROM whatsapp_runtime WHERE singleton`;
    const status = row.valid || row.status === 'logged_out' ? row.status : 'disconnected';
    return {
      status,
      qrDataUrl: status === 'qr_ready' ? row.qr_data_url : null,
      connectedPhone: status === 'connected' ? row.connected_phone : null,
      lastConnectedAt: row.last_connected_at,
    };
  }

  async function publish(status, qr = null) {
    const phone = status === 'connected' ? phoneFor(socket.user?.id) : null;
    const [row] =
      await sql`UPDATE whatsapp_runtime SET status=${status},qr_data_url=${qr},connected_phone=${phone},
      last_connected_at=CASE WHEN ${status}='connected' THEN now() ELSE last_connected_at END
      WHERE owner_id=${owner} AND lease_until>now() RETURNING last_connected_at`;
    if (!row) throw new Error('Lost WhatsApp lease');
    state = { status, qrDataUrl: qr, connectedPhone: phone, lastConnectedAt: row.last_connected_at };
  }

  async function detach(logout = false) {
    const prior = socket,
      priorAuth = auth;
    socket = auth = undefined;
    if (prior && logout) await bounded(prior.logout(), 4000).catch(report);
    try {
      await prior?.end(undefined);
    } catch (error) {
      report(error);
    }
    await priorAuth?.close();
  }

  async function release(logout = false) {
    clearTimeout(reconnect);
    reconnect = null;
    clearInterval(heartbeat);
    clearTimeout(watchdog);
    heartbeat = null;
    leaseEnd = 0;
    await detach(logout);
    await sql.begin(async (tx) => {
      const [row] = await tx`UPDATE whatsapp_runtime SET status=${logout ? 'logged_out' : 'disconnected'},
        owner_id=NULL,lease_until=NULL,qr_data_url=NULL,connected_phone=NULL,
        logout_requested=CASE WHEN ${logout} THEN false ELSE logout_requested END,followups_requested_at=NULL
        WHERE owner_id=${owner} RETURNING singleton`;
      if (row && logout) await tx`DELETE FROM whatsapp_auth_state WHERE session_id='default'`;
    });
    state = { ...state, status: logout ? 'logged_out' : 'disconnected', connectedPhone: null, qrDataUrl: null };
  }

  function schedule(code) {
    if (reconnect || stopped || !active()) return;
    const replaced = code === baileys?.DisconnectReason.connectionReplaced;
    if (replaced) log.warn('Another linked session replaced this connection. Retrying in 30 seconds.');
    const delay = replaced ? 30000 : Math.min(60000, 1000 * 2 ** Math.min(failures++, 6));
    reconnect = setTimeout(() => {
      reconnect = null;
      void serialize(connect);
    }, delay);
    reconnect.unref?.();
  }

  async function update(current, event) {
    if (socket !== current || !active()) return;
    if (event.connection === 'close') {
      const error = event.lastDisconnect?.error;
      const code = error?.output?.statusCode || (error && new Boom(error).output.statusCode);
      if (code === baileys.DisconnectReason.loggedOut) return release(true);
      await detach();
      schedule(code);
      await publish('disconnected');
    } else if (event.connection === 'open') {
      failures = 0;
      await auth.saveCreds();
      await publish('connected');
      void automation.recoverWelcomes().catch(report);
    } else if (event.qr) {
      await publish('qr_ready', await QRCode.toDataURL(event.qr, { width: 320, margin: 4 }));
    }
  }

  async function connect() {
    if (socket || reconnect || !active()) return;
    try {
      await publish('connecting');
      baileys ||= await load();
      auth = await useDbAuthState(sql, { owner, baileys });
      if (!active()) return;
      const current = (socket = baileys.makeWASocket({
        auth: auth.state,
        logger: pino({ level: 'silent' }),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        emitOwnEvents: false,
        defaultQueryTimeoutMs: 15000,
      }));
      current.ev.on('creds.update', (patch) => {
        if (current === socket && active()) void auth.saveCreds(patch).catch(report);
      });
      current.ev.on('connection.update', (event) => {
        void serialize(() => update(current, event));
      });
      current.ev.on('messages.upsert', (event) => {
        if (!ready() || current !== socket || event.type !== 'notify') return;
        const messages = event.messages.map((msg) => ({
          ...msg,
          message: baileys.normalizeMessageContent(msg.message),
        }));
        void automation.onMessages({ type: 'notify', messages }).catch(report);
      });
    } catch (error) {
      report(error);
      await detach();
      schedule();
      await publish('disconnected');
    }
  }

  async function drainBatch() {
    if (!ready() || batch) return;
    const [job] =
      await sql`UPDATE whatsapp_runtime SET followups_requested_at=NULL,batch_until=now()+interval '3 minutes'
      WHERE owner_id=${owner} AND lease_until>now() AND NOT logout_requested
      AND followups_requested_at>now()-interval '2 minutes' AND (batch_until IS NULL OR batch_until<=now())
      RETURNING singleton`;
    if (!job) return;
    batch = automation
      .runFollowups()
      .catch(report)
      .finally(async () => {
        batch = null;
        await sql`UPDATE whatsapp_runtime SET batch_until=NULL WHERE owner_id=${owner}`;
      });
    void batch.catch(report);
  }

  // Database time decides ownership. Stop the socket locally before a lease
  // can expire, even if a database call stalls during a network partition.
  function renewLocal(started) {
    clearTimeout(watchdog);
    leaseEnd = started + 35000;
    watchdog = setTimeout(() => {
      leaseEnd = 0;
      void detach().catch(report);
      void serialize(() => release());
    }, Math.max(0, leaseEnd - Date.now()));
    watchdog.unref?.();
  }

  async function renew() {
    if (!active()) return;
    const started = Date.now();
    const [row] = await sql`UPDATE whatsapp_runtime SET lease_until=now()+interval '45 seconds'
      WHERE owner_id=${owner} AND lease_until>now() RETURNING logout_requested,followups_requested_at`;
    if (!row || !active()) return release();
    renewLocal(started);
    if (row.logout_requested) return release(true);
    if (row.followups_requested_at) await drainBatch();
  }

  async function acquire(manual = false) {
    if (stopped || !config.secret || active()) return;
    const started = Date.now();
    const [row] = await sql`UPDATE whatsapp_runtime SET owner_id=${owner},lease_until=now()+interval '45 seconds',
      qr_data_url=NULL,connected_phone=NULL,status='connecting'
      WHERE singleton AND (lease_until IS NULL OR lease_until<=now())
        AND (${manual} OR logout_requested OR EXISTS
        (SELECT 1 FROM whatsapp_auth_state WHERE session_id='default' AND key_id='creds'))
      RETURNING logout_requested`;
    if (!row) return;
    renewLocal(started);
    if (row.logout_requested) return release(true);
    heartbeat = setInterval(() => {
      void serialize(renew);
    }, 8000);
    heartbeat.unref?.();
    await connect();
  }

  function startSession() {
    return serialize(() => acquire(true));
  }
  function restore() {
    return serialize(async () => {
      if (!active()) return acquire();
      if (!socket && !reconnect) await connect();
      else if (ready()) void automation.recoverWelcomes().catch(report);
    });
  }
  function logoutSession() {
    return serialize(async () => {
      await sql`UPDATE whatsapp_runtime SET logout_requested=true,qr_data_url=NULL WHERE singleton`;
      if (active()) return release(true);
      await acquire();
    });
  }

  async function triggerFollowups() {
    if (!config.enabled) return false;
    const [job] = await sql`UPDATE whatsapp_runtime SET followups_requested_at=now()
      WHERE singleton AND status='connected' AND lease_until>now() AND NOT logout_requested
        AND (batch_until IS NULL OR batch_until<=now())
        AND (followups_requested_at IS NULL OR followups_requested_at<=now()-interval '2 minutes')
      RETURNING singleton`;
    if (job && ready()) await drainBatch();
    return !!job;
  }

  async function send(jid, content, id) {
    if (!ready()) throw new Error('WhatsApp disconnected');
    const current = socket;
    const [row] = await sql`SELECT l.phone FROM whatsapp_leads l JOIN whatsapp_messages m ON m.lead_id=l.id
      JOIN whatsapp_runtime r ON r.singleton JOIN whatsapp_automation_settings s ON s.singleton
      WHERE l.chat_id=${jid} AND l.status='new' AND NOT l.automation_paused
      AND m.wa_message_id=${id} AND m.sender_type='bot' AND m.delivery_state='pending'
      AND r.owner_id=${owner} AND r.lease_until>now() AND NOT r.logout_requested AND s.enabled`;
    if (!row || !config.enabled || !allowed(config, row.phone, jid) || !ready() || current !== socket) {
      throw new Error('WhatsApp send cancelled');
    }
    botIds.add(id);
    setTimeout(() => botIds.delete(id), 120000).unref?.();
    const result = await bounded(current.sendMessage(jid, content, { messageId: id }), 20000);
    if (result?.key?.id !== id) throw new Error('Unexpected WhatsApp message acknowledgement');
    return id;
  }

  const client = {
    ready,
    isBotId: (id) => botIds.has(id),
    newMessageId: () => baileys.generateMessageIDV2(socket.user?.id),
    sendText: (jid, text, id) => send(jid, { text, linkPreview: null }, id),
    sendDocument(jid, document, filename, caption, id) {
      return send(jid, { document, mimetype: 'application/pdf', fileName: filename, caption }, id);
    },
  };
  const automation = createAutomation({ sql, client, config, now, wait, fetchPdf, log });
  return {
    ready,
    sendText: (jid, text) => automation.sendOne(jid, text),
    sendPdf: (jid, url, filename, caption = '') => automation.sendOne(jid, caption, { url, filename }),
    snapshot: () => ({ ...state }),
    status,
    startSession,
    logoutSession,
    restore,
    triggerFollowups,
    shutdown() {
      stopped = true;
      return serialize(async () => {
        if (heartbeat || socket) await release();
      });
    },
  };
}

const whatsappManager = createWhatsappManager({
  sql: require('../../config/crmDb'),
  config: require('../../config/env').whatsapp,
});
module.exports = { createWhatsappManager, whatsappManager, bounded };
