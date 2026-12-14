const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { migrate } = require('../../revenue/database');
const { hashPassword } = require('../../src/utils/passwords');

const prefix = '/api/super-admin/revenue-os';
const adminId = '5282d491-5b48-4662-8b6d-1a260ac60001';
const dealId = '5282d491-5b48-4662-8b6d-1a260ac60002';
const password = 'Local-fixture-only-26';

async function socket() {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 8 });
  await server.start();
  return {
    db,
    url: 'postgres://postgres:postgres@127.0.0.1:' + server.server.address().port + '/postgres',
    stop: async () => {
      await server.stop();
      await db.close();
    },
  };
}

async function fixture() {
  const school = await socket(),
    crm = await socket();
  await school.db.exec(`CREATE TYPE complaint_priority_enum AS ENUM ('low');
    CREATE TYPE complaint_status_enum AS ENUM ('open');
    CREATE TABLE complaints (id int);
    CREATE TABLE audit_logs (user_id uuid, action text, entity text, entity_id text, details jsonb,
      ip_address text, user_agent text, school_id int, created_at timestamptz);`);
  await school.db.exec(
    fs.readFileSync(path.join(__dirname, '../../src/db/migrations/001_create_rbac_tables.sql'), 'utf8')
  );
  const hash = hashPassword(password);
  const roles = ['SUPER_ADMIN', 'FOUNDER', 'SALES_MANAGER'];
  for (const [index, role] of roles.entries()) {
    await school.db.query(
      'INSERT INTO internal_users(id,full_name,role,employee_id,email,password_hash) VALUES($1,$2,$3,$4,$5,$6)',
      [
        index === 0 ? adminId : randomUUID(),
        'Fixture ' + role,
        role,
        'FIX-' + index,
        'test' + index + '@example.invalid',
        hash,
      ]
    );
  }
  await migrate(crm.db);
  await crm.db.query(
    "INSERT INTO enquiries(id,name,organization,email,category) VALUES($1,'School office','Fixture Central School','office@example.invalid','SCHOOLIMS')",
    [dealId]
  );
  Object.assign(process.env, {
    SCHOOL_DATABASE_URL: school.url,
    CRM_DATABASE_URL: crm.url,
    SCHOOL_SUPABASE_URL: 'http://127.0.0.1:9',
    SCHOOL_SUPABASE_ANON_KEY: 'fixture-anon',
    SCHOOL_SUPABASE_SERVICE_ROLE_KEY: 'fixture-service',
    SUPERADMIN_JWT_SECRET: 'isolated-superadmin-revenue-fixture-secret',
  });
  // PGlite's socket shares one PostgreSQL engine. Give each fixture database
  // a single client so connection-specific unnamed statements cannot collide.
  const postgres = require('postgres');
  const directorySql = postgres(school.url, { max: 1, prepare: false });
  const crmSql = postgres(crm.url, { max: 1, prepare: false });
  require.cache[require.resolve('../../src/config/db')] = { exports: directorySql };
  require.cache[require.resolve('../../src/config/crmDb')] = { exports: crmSql };
  const app = require('../../src/app').createApp();
  const { context, startRevenueWorker } = require('../../src/services/crm/revenueWorkspace');
  return {
    app,
    school,
    crm,
    context,
    startRevenueWorker,
    async stop() {
      await directorySql.end({ timeout: 2 });
      await crmSql.end({ timeout: 2 });
      await school.stop();
      await crm.stop();
    },
  };
}

if (require.main === module)
  test('existing SuperAdmin login opens central Revenue OS and rechecks authorization', async (t) => {
    const env = await fixture();
    t.after(() => env.stop());
    const http = request(env.app);
    const login = async (n) => {
      const { body } = await http
        .post('/api/super-admin/auth/login')
        .send({ identifier: 'FIX-' + n, password })
        .expect(200);
      return body.session.access_token;
    };

    await http.get(prefix + '/view/index.html').expect(200)
      .expect('Content-Security-Policy', /(?:^|; )frame-ancestors https:\/\/founderconsole\.nexsyrus\.com(?: |$)/);
    await http.get(prefix + '/view/bridge.js').expect(200);
    await http.get(prefix + '/view/lead.html').expect(404);
    await http
      .post(prefix + '/command')
      .send({ op: 'state' })
      .expect(401);
    const send = (token, b) =>
      http
        .post(prefix + '/command')
        .set('Authorization', 'Bearer ' + token)
        .send(b);
    await send(await login(2), { op: 'state', role: 'admin' }).expect(403);
    const token = await login(0);
    const [first, second] = await Promise.all([
      send(token, { op: 'state' }).expect(200),
      send(token, { op: 'state' }).expect(200),
    ]);
    assert.equal(first.body.user.id, second.body.user.id);
    assert.equal(first.body.workspace.mode, 'crm');
    assert.equal(first.body.deals[0].id, dealId);
    assert.equal(first.body.deals[0].school, 'Fixture Central School');
    const [binding] = await env.context.tx((q) =>
      q('SELECT * FROM rev_users WHERE superadmin_user_id=$1', adminId)
    );
    assert.equal(binding.token_hash, null);
    const founder = await send(await login(1), { op: 'state' }).expect(200);
    assert.notEqual(founder.body.user.id, first.body.user.id);
    await send(token, { op: 'login', key: 'fixture' }).expect(400);
    await send(token, { op: 'lead', event: randomUUID() }).expect(400);
    await send(token, { op: 'contacted', id: dealId, event: randomUUID() }).expect(403);
    const file = await send(token, { op: 'export', format: 'csv' }).expect(200);
    assert.match(Buffer.from(file.body.data, 'base64').toString(), /Fixture Central School/);

    const brief = await send(token, { op: 'run', kind: 'Founder brief', event: randomUUID() }).expect(200);
    await require('../../revenue/jobs').work(env.context);
    const report = await send(token, { op: 'state' }).expect(200);
    assert.equal(report.body.jobs.find((job) => job.id === brief.body.id).state, 'succeeded');

    const pending = await send(token, { op: 'run', kind: 'Founder brief', event: randomUUID() }).expect(200);
    await env.school.db.query("UPDATE internal_users SET role='SALES_MANAGER' WHERE id=$1", [adminId]);
    await send(token, { op: 'state' }).expect(403);
    await require('../../revenue/jobs').work(env.context);
    const [blocked] = await env.context.tx((q) =>
      q('SELECT state,receipt,error FROM rev_jobs WHERE id=$1', pending.body.id)
    );
    assert.equal(blocked.receipt, null);
    assert.match(blocked.error, /no longer has SuperAdmin/);
    await http
      .post('/api/super-admin/auth/logout')
      .set('Authorization', 'Bearer ' + token)
      .expect(200);
    await send(token, { op: 'state' }).expect(401);
  });

module.exports = { fixture };
