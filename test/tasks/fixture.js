const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const { createAuthSchema } = require('../helpers/authSchema');
const { migrate } = require('../../src/db/run-work-migration');
const { hashPassword } = require('../../src/utils/passwords');
const { createRouter } = require('../../src/services/tasks/router');
const { products } = require('../../src/services/tasks/model');
const request = require('supertest');
const assert = require('node:assert/strict');
const base = '/api/super-admin/tasks';
async function setup(port = 9138) {
  const db = new PGlite(),
    socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
  await socket.start();
  const url = 'postgres://postgres:postgres@127.0.0.1:' + socket.server.address().port + '/postgres';
  Object.assign(process.env, {
    NODE_ENV: 'test',
    SCHOOL_DATABASE_URL: url,
    CRM_DATABASE_URL: url,
    SCHOOL_SUPABASE_URL: 'http://127.0.0.1:9',
    SCHOOL_SUPABASE_ANON_KEY: 'test',
    SCHOOL_SUPABASE_SERVICE_ROLE_KEY: 'test',
    SUPERADMIN_JWT_SECRET: randomUUID(),
    SCHOOL_SUPABASE_JWT_SECRET: randomUUID(),
  });
  const bootstrap = require('postgres')(url, { max: 1, onnotice: () => {} });
  await createAuthSchema(bootstrap);
  await bootstrap.end();
  const sql = require('../../src/config/db');
  const schema = (name) => fs.readFileSync(__dirname + '/../../src/db/migrations/' + name + '.sql', 'utf8');
  await sql.unsafe(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE authenticator NOLOGIN;
 ALTER TABLE internal_users ADD COLUMN must_change_password boolean DEFAULT false;
 CREATE TABLE schools(id integer PRIMARY KEY,name text);`);
  const rbac = schema('001_create_rbac_tables');
  await sql.unsafe(
    rbac.slice(rbac.indexOf('-- 6. School Onboarding Checklists'), rbac.indexOf('-- 7. Support Ticket Notes'))
  );
  for (const name of ['23_operational_delegation', '12_employee_payroll', '38_account_profile_photos'])
    await sql.unsafe(schema(name));
  await require('../../src/db/run-connect-migration').migrate(sql);
  await require('../../src/db/run-notification-migration').migrate(sql);
  assert.equal(await migrate(sql), true);
  assert.equal(await migrate(sql), false);
  assert.equal(await migrate(sql, true), true);
  await migrate(sql);
  const [{ org }] = await sql`SELECT org FROM work_settings`;
  const pass = randomUUID(),
    hash = hashPassword(pass),
    users = {},
    tokens = {};
  for (const [name, role, grants] of [
    ['admin', 'FOUNDER', []],
    ['lead', 'OPERATIONS_MANAGER', ['read', 'manage', 'review', 'export']],
    ['employee', 'TASK_CONTRIBUTOR', []],
    ['intern', 'TASK_CONTRIBUTOR', []],
    ['reviewer', 'QA', ['read', 'review']],
    ['second', 'QA', ['read', 'review']],
    ['outside', 'TASK_CONTRIBUTOR', []],
    ['unrelated', 'TASK_CONTRIBUTOR', []],
  ]) {
    const id = randomUUID();
    users[name] = id;
    await sql`INSERT INTO internal_users(id,auth_user_id,employee_id,full_name,email,role,password_hash)
 VALUES(${id},${id},${'TEST-' + name.toUpperCase()},${'Test ' + name},${
      name + '@example.invalid'
    },${role},${hash})`;
    for (const grant of grants)
      await sql`INSERT INTO internal_user_permission_overrides(user_id,permission,effect) VALUES(${id},${
        'tasks.' + grant
      },'GRANT')`;
    await sql`INSERT INTO work_access(org,user_id,workforce,products,team) VALUES(${org},${id},${
      name === 'intern' ? 'intern' : 'employee'
    },${sql.array(name === 'lead' ? ['Medical POS'] : products)},'Engineering')`;
  }
  await sql`DELETE FROM collaboration_organization_members WHERE user_id=${users.outside}`;
  const app = express(),
    files = new Map();
  app.use(require('cors')({ origin: /^http:\/\/(localhost|127\.0\.0\.1):\d+$/ }));
  app.use(express.json({ limit: '2mb' }));
  // Local test accounts sign in through the real internal directory. Never provision external users.
  require('../../src/config/supabase').schoolSupabaseAdmin.auth.admin.createUser = async () => ({
    data: { user: { id: randomUUID() } }, error: null,
  });
  app.use('/api/super-admin/users', require('../../src/routes/superadmin/users'));
  app.use('/api/super-admin/auth', require('../../src/routes/superadmin/founderAuth'));
  app.use('/api/super-admin/notifications', require('../../src/routes/superadmin/notifications'));
  app.get('/api/super-admin/clusters', (_, res) =>
    res.json([
      {
        cluster_id: 'cluster_a',
        label: 'Local QA',
        status: 'active',
        school_db: { backend_url: 'http://127.0.0.1:' + port },
        medical_db: { backend_url: 'http://127.0.0.1:' + port },
      },
    ])
  );
  app.use(
    base,
    createRouter({
      db: sql,
      authenticate: require('../../src/middleware/rbac').authenticateUser,
      storage: {
        put: async (k, b) => files.set(k, b),
        get: async (k) => files.get(k),
        remove: async (k) => files.delete(k),
      },
    })
  );
  // Reuse one loopback port for the whole suite, including concurrent requests.
  const listener = app.listen(0, '127.0.0.1');
  await require('node:events').once(listener, 'listening');
  async function login(name) {
    const { body } = await request(listener)
      .post('/api/super-admin/auth/login')
      .send({ identifier: 'TEST-' + name, password: pass })
      .expect(200);
    tokens[name] = body.session.access_token;
    return body;
  }
  async function call(name, path = '', body, expected = 200, method = body ? 'post' : 'get') {
    if (!tokens[name]) await login(name);
    const req = request(listener)[method](base + path);
    const res = await req.set('Authorization', 'Bearer ' + tokens[name]).send(body);
    assert.equal(res.status, expected, name + ' ' + path + ' ' + JSON.stringify(res.body).slice(0, 320));
    return res.body;
  }
  async function seed() {
    const preview = await call('admin', '/import/preview', {});
    return call('admin', '/import/confirm', { token: preview.token });
  }
  return {
    sql,
    listener,
    app,
    org,
    users,
    pass,
    call,
    seed,
    login,
    tokens,
    files,
    async close() {
      await new Promise((resolve) => listener.close(resolve));
      await sql.end();
      await require('../../src/config/crmDb').end();
      await socket.stop();
      await db.close();
    },
  };
}
module.exports = { setup, base };
