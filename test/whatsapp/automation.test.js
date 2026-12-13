const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const postgres = require('postgres');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { useDbAuthState } = require('../../src/services/whatsapp/useDbAuthState');
const { matchKeyword, allowed, businessHours, parseSettings } = require('../../src/services/whatsapp/policy');

async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail('Timed out: ' + check.toString());
}

test('boundary matching, IST cutoff, allowlist and URL validation', () => {
  const keywords = ['ERP', 'School ERP', 'A+B'];
  assert.equal(matchKeyword('SUPERPOWER', keywords), undefined);
  assert.equal(matchKeyword('Need school erp?', keywords), 'School ERP');
  assert.equal(matchKeyword('A+B!', keywords), 'A+B');
  assert.equal(allowed({ testMode: true, allowlist: [] }, '9191', '9191@s.whatsapp.net'), false);
  assert.equal(allowed({ testMode: true, allowlist: ['4567'] }, null, '4567@lid'), false);
  const hours = { business_hours_start: '09:00', business_hours_end: '20:30' };
  assert.ok(businessHours(hours, 'Asia/Kolkata', new Date('2026-12-01T03:30Z')));
  assert.ok(!businessHours(hours, 'Asia/Kolkata', new Date('2026-12-01T15:00Z')));
  const input = {
    ...hours,
    enabled: true,
    keywords,
    welcome_message: 'hi',
    followup_1_message: 'a',
    followup_2_message: 'b',
    followup_1_delay_hours: 3,
    followup_2_delay_hours: 21,
  };
  for (const url of ['http://pdf.example', 'https://127.0.0.1/x', 'https://[::1]', 'https://me:pw@example.org']) {
    assert.throws(() => parseSettings({ ...input, brochure_file_url: url }));
  }
});

test('Baileys, CRM and authenticated HTTP routes (no network to WhatsApp)', async (t) => {
  const db = new PGlite();
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 15 });
  await server.start();
  const url = 'postgres://postgres:postgres@127.0.0.1:' + server.server.address().port + '/postgres';
  const sql = postgres(url, { ssl: false, max: 1, onnotice: () => {} });
  const secret = randomUUID();
  Object.assign(process.env, {
    SCHOOL_DATABASE_URL: url,
    CRM_DATABASE_URL: url,
    SCHOOL_SUPABASE_URL: 'http://127.0.0.1:9',
    SCHOOL_SUPABASE_ANON_KEY: 'test',
    SCHOOL_SUPABASE_SERVICE_ROLE_KEY: 'test',
    SUPERADMIN_JWT_SECRET: secret,
    WHATSAPP_INTERNAL_SECRET: secret,
    WHATSAPP_AUTOMATION_ENABLED: 'true',
    WHATSAPP_TEST_MODE: 'true',
    WHATSAPP_TEST_ALLOWLIST:
      '919000000001,919000000002,919000000003,919000000004,919000000005,919000000006,919000000007',
  });
  const config = require('../../src/config/env').whatsapp;
  const baileys = await import('@whiskeysockets/baileys');
  const { createWhatsappManager } = require('../../src/services/whatsapp/whatsappManager');
  const { createAdminRouter } = require('../../src/routes/superadmin/whatsapp');
  const { createCronRouter } = require('../../src/routes/superadmin/whatsappCron');
  const sockets = [],
    sent = [],
    pauses = [],
    errors = [];
  let instant = new Date('2026-12-13T05:15Z');
  const managerOptions = {
    sql,
    config,
    now: () => instant,
    fetchPdf: async () => Buffer.from('%PDF-test'),
    wait: async (ms) => {
      pauses.push(ms);
      await sql`UPDATE whatsapp_leads SET welcome_due_at=now()-interval '1 second' WHERE welcome_due_at IS NOT NULL`;
    },
    log: {
      error: (...args) => {
        errors.push(args);
        console.error(...args);
      },
      warn() {},
    },
    load: async () => ({
      ...baileys,
      makeWASocket() {
        const socket = {
          ev: new EventEmitter(),
          user: { id: '919000000000:3@s.whatsapp.net' },
          end() {},
          async logout() {},
          async sendMessage(jid, content, { messageId: id }) {
            sent.push({ jid, content, id });
            const key = { remoteJid: jid, fromMe: true, id };
            socket.ev.emit('messages.upsert', {
              type: 'notify',
              messages: [{ key, message: { conversation: 'bot echo' } }],
            });
            return { key };
          },
        };
        sockets.push(socket);
        return socket;
      },
    }),
  };
  const manager = createWhatsappManager(managerOptions);
  const other = createWhatsappManager(managerOptions);
  t.after(async () => {
    await manager.shutdown();
    await other.shutdown();
    await require('../../src/config/db').end({ timeout: 1 });
    await sql.end({ timeout: 1 });
    await server.stop();
    await db.close();
  });
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
  await require('../../src/db/applyCrmMigrations').applyCrmMigrations(url, {
    through: '16_school_prospect_import',
  });
  const { migrateWhatsapp } = require('../../src/db/migrateWhatsapp');
  assert.equal((await migrateWhatsapp(sql)).applied, true);
  assert.equal((await migrateWhatsapp(sql)).applied, false);
  await t.test('BufferJSON credentials, Signal keys, protobuf rehydration and deletion', async () => {
    const auth = await useDbAuthState(sql);
    await auth.saveCreds({ registered: true });
    await auth.state.keys.set({
      session: { abc: Buffer.from([1, 2, 3]) },
      'app-state-sync-key': { xyz: { keyData: Buffer.from([4, 5]) } },
    });
    const restored = await useDbAuthState(sql);
    assert.deepEqual(restored.state.creds.noiseKey.private, auth.state.creds.noiseKey.private);
    assert.deepEqual((await restored.state.keys.get('session', ['abc'])).abc, Buffer.from([1, 2, 3]));
    assert.deepEqual(
      Buffer.from((await restored.state.keys.get('app-state-sync-key', ['xyz'])).xyz.keyData),
      Buffer.from([4, 5])
    );
    await restored.state.keys.set({ session: { abc: null } });
    assert.equal((await restored.state.keys.get('session', ['abc'])).abc, undefined);
  });
  const app = express();
  app.use(express.json());
  app.use('/internal', createCronRouter({ manager, config }));
  const root = '/api/super-admin/whatsapp';
  app.use(root, createAdminRouter({ manager, sql, config }));
  const http = app.listen(0, '127.0.0.1');
  await require('node:events').once(http, 'listening');
  t.after(() => new Promise((resolve) => http.close(resolve)));
  const api = request(http);
  const founder = randomUUID(),
    staff = randomUUID();
  await sql.unsafe(`CREATE TABLE internal_users (id uuid, auth_user_id uuid, employee_id text, full_name text,
    email text, phone text, role text, status text DEFAULT 'ACTIVE', manager_id uuid, territory text, token_version int);
    CREATE TABLE internal_user_permission_overrides(user_id uuid,permission text,effect text);
    CREATE TABLE internal_user_schools(user_id uuid,school_id int)`);
  await sql`INSERT INTO internal_users(id,role) VALUES (${founder},'SUPER_ADMIN'),(${staff},'SALES_EXECUTIVE')`;
  const token = (id) => 'Bearer ' + jwt.sign({ sub: id }, secret);
  const admin = (method, path) => api[method](root + path).set('Authorization', token(founder));
  const run = () => api.post('/internal/run-followups').set('x-internal-secret', secret).expect(200);
  const lead = async (jid) => (await sql`SELECT * FROM whatsapp_leads WHERE chat_id=${jid}`)[0];
  const timeline = async () => sql`SELECT * FROM whatsapp_messages ORDER BY created_at`;
  await t.test('internal secret, founder-only access, shared session, QR and reconnect on health', async () => {
    await api.get('/internal/health').expect(401);
    await api.post('/internal/run-followups').set('x-internal-secret', 'wrong').expect(401);
    await api.get(root + '/session').expect(401);
    await api
      .get(root + '/settings')
      .set('Authorization', token(staff))
      .expect(403);
    const health = await api.get('/internal/health').set('x-internal-secret', secret).expect(200);
    assert.deepEqual(Object.keys(health.body).sort(), ['connectedPhone', 'status', 'uptimeSeconds']);
    await until(() => sockets.length === 1);
    await other.startSession();
    assert.equal(sockets.length, 1);
    sockets[0].ev.emit('connection.update', { qr: 'local-test-only' });
    await until(async () => (await other.status()).status === 'qr_ready');
    assert.match((await admin('get', '/session').expect(200)).body.qrDataUrl, /^data:image\/png;base64,/);
    sockets[0].ev.emit('connection.update', { connection: 'open' });
    await until(manager.ready);
    assert.equal((await other.status()).connectedPhone, '919000000000');
    const settings = (await admin('get', '/settings').expect(200)).body;
    assert.deepEqual(settings.keywords, ['SchoolIMS', 'School ERP', 'ERP']);
    await admin('put', '/settings')
      .send({ ...settings, business_hours_start: '26:10' })
      .expect(400);
    const saved = await admin('put', '/settings')
      .send({ ...settings, brochure_file_url: 'https://example.org/file.pdf' })
      .expect(200);
    assert.deepEqual(saved.body.keywords, settings.keywords);
  });
  const jid = '12345@lid',
    alt = '919000000001@s.whatsapp.net';
  const send = (id, remoteJid, message, fromMe = false, type = 'notify') =>
    sockets[0].ev.emit('messages.upsert', {
      type,
      messages: [
        {
          key: { id, remoteJid, remoteJidAlt: remoteJid === jid ? alt : undefined, fromMe },
          pushName: 'Asha',
          message,
        },
      ],
    });
  const hello = { conversation: 'Need details about SchoolIMS' };
  await t.test('inbound LID, deduplication, PDF, bot echo, client reply and team takeover', async () => {
    for (const bad of ['12@g.us', '99@newsletter', 'status@broadcast', '1888@s.whatsapp.net'])
      send(bad, bad, hello);
    send('history', alt, hello, false, 'append');
    send('in-1', jid, hello);
    await until(async () => (await timeline()).filter((m) => m.delivery_state === 'recorded').length === 3);
    const row = await lead(jid);
    assert.equal(row.phone, '919000000001');
    assert.equal(row.status, 'new');
    assert.equal(row.keyword_matched, 'SchoolIMS');
    assert.equal(row.next_followup_at - row.last_inbound_at, 3 * 3600000);
    assert.equal(row.automation_paused, false);
    assert.deepEqual(
      (await timeline()).map((m) => m.sender_type),
      ['client', 'bot', 'bot']
    );
    assert.equal(sent[1].content.mimetype, 'application/pdf');
    assert.ok(pauses[0] >= 4000 && pauses[0] <= 8000);
    send('in-1', jid, hello);
    await delay(80);
    assert.equal((await timeline()).length, 3);
    assert.equal((await lead(jid)).status, 'new');
    send('reply', alt, { extendedTextMessage: { text: 'Can we talk?' } });
    await until(async () => (await lead(jid)).status === 'replied');
    assert.equal((await lead(jid)).next_followup_at, null);
    send('human', jid, { documentMessage: { caption: 'Team document' } }, true);
    await until(async () => (await lead(jid)).automation_paused);
    assert.equal((await timeline()).at(-1).sender_type, 'human');
    const page = await admin('get', '/leads?keyword=SchoolIMS&status=replied').expect(200);
    assert.equal(page.body.leads.length, 1);
    assert.equal((await admin('get', '/leads/' + row.id + '/messages').expect(200)).body.messages.length, 5);
  });
  const next = '919000000002@s.whatsapp.net';
  async function done() {
    await until(async () => !(await sql`SELECT batch_until FROM whatsapp_runtime`)[0].batch_until);
  }
  await t.test('pause, resume, off-hours skip and two cron follow-ups', async () => {
    const settings = (await admin('get', '/settings')).body;
    await admin('put', '/settings')
      .send({ ...settings, brochure_file_url: null })
      .expect(200);
    send('in-2', next, { imageMessage: { caption: 'school ERP?' } });
    await until(async () => !!(await lead(next))?.last_outbound_at);
    const row = await lead(next);
    assert.equal(row.keyword_matched, 'School ERP');
    const act = (action) =>
      admin('patch', '/leads/' + row.id)
        .send({ action })
        .expect(200);
    assert.equal((await act('pause')).body.next_followup_at, null);
    assert.ok((await act('resume')).body.next_followup_at);
    const due = () => sql`UPDATE whatsapp_leads SET next_followup_at=now()-interval '1 minute' WHERE id=${row.id}`;
    await due();
    instant = new Date('2026-12-13T15:10Z');
    await run();
    await done();
    assert.equal((await lead(next)).followup_step, 0);
    instant = new Date('2026-12-14T04:00Z');
    await run();
    await done();
    const first = await lead(next);
    assert.equal(first.followup_step, 1);
    assert.equal(first.next_followup_at - first.last_outbound_at, 21 * 3600000);
    await due();
    await run();
    await done();
    const second = await lead(next);
    assert.equal(second.followup_step, 2);
    assert.equal(second.next_followup_at, null);
    assert.equal(second.status, 'completed');
    assert.equal(sent.length, 5);
  });
  await t.test('at most five leads, test allowlist and overlap protection', async () => {
    for (let n = 3; n <= 8; n++) {
      const phone = '91900000000' + n;
      await sql`INSERT INTO whatsapp_leads(chat_id,phone,client_name,keyword_matched,next_followup_at)
        VALUES (${phone + '@s.whatsapp.net'},${phone},'School','ERP',now())`;
    }
    await Promise.all([run(), run()]);
    await done();
    assert.equal(sent.length, 10);
    assert.ok(pauses.slice(-4).every((ms) => ms >= 3000 && ms <= 5000));
    assert.equal((await lead('919000000008@s.whatsapp.net')).followup_step, 0);
    assert.deepEqual(errors, []);
  });
  await t.test('direct sends are logged and enforce the same allowlist', async () => {
    const jid = '919000000003@s.whatsapp.net';
    const textId = await manager.sendText(jid, 'SchoolIMS information');
    const fileId = await manager.sendPdf(jid, 'https://example.org/info.pdf', 'info.pdf', 'Your information');
    assert.equal(typeof textId, 'string');
    assert.equal(typeof fileId, 'string');
    assert.equal((await timeline()).filter((m) => [textId, fileId].includes(m.wa_message_id)).length, 2);
    assert.equal(await manager.sendText('919000000008@s.whatsapp.net', 'Must not send'), false);
    assert.equal(sent.length, 12);
  });
  await t.test('a team reply in the same batch cancels the delayed welcome', async () => {
    const chat = '919000000009@s.whatsapp.net';
    config.allowlist.push('919000000009');
    sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        { key: { remoteJid: chat, fromMe: false, id: 'batch-in' }, message: hello },
        { key: { remoteJid: chat, fromMe: true, id: 'batch-team' }, message: { conversation: 'I can help' } },
      ],
    });
    await until(async () => (await lead(chat))?.automation_paused);
    await delay(40);
    const row = await lead(chat);
    assert.equal(row.next_followup_at, null);
    assert.equal(row.welcome_due_at, null);
    assert.equal(sent.length, 12);
    assert.deepEqual(errors, []);
  });
  await t.test('disabled automation blocks scheduled and direct sends', async () => {
    await sql`UPDATE whatsapp_automation_settings SET enabled=false`;
    await sql`UPDATE whatsapp_leads SET next_followup_at=now() WHERE status='new' AND NOT automation_paused`;
    await run();
    await done();
    assert.equal(await manager.sendText('919000000003@s.whatsapp.net', 'Must not send'), false);
    assert.equal(sent.length, 12);
    await sql`UPDATE whatsapp_automation_settings SET enabled=true`;
  });
  await t.test('logout deletes all credentials and does not restore until requested', async () => {
    await admin('post', '/session/logout').expect(200);
    await manager.restore();
    assert.equal((await manager.status()).status, 'logged_out');
    assert.equal((await sql`SELECT count(*)::int AS n FROM whatsapp_auth_state`)[0].n, 0);
    assert.equal(sockets.length, 1);
  });
});
