const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const postgres = require('postgres');
const request = require('supertest');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { hashPassword, verifyPassword } = require('../../src/utils/passwords');

const secret = 'shared-boundaries-test-only';
const rootId = randomUUID();
const agentId = randomUUID();
const managerId = randomUUID();
const schoolAccountId = randomUUID();
const schoolB = randomUUID();
const schoolA = randomUUID();
const otherAssignee = randomUUID();
const schoolUserEmail = 'school-user@example.invalid';
const platformEmail = 'platform-user@example.invalid';
const platformPassword = 'Local platform test password';
const prefix = '/api/super-admin';
let sql, db, socket, app, sessions, providerCalls;

test.before(async () => {
  db = new PGlite();
  socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
  await socket.start();
  const url = `postgres://postgres:postgres@127.0.0.1:${socket.server.address().port}/postgres`;
  Object.assign(process.env, {
    SCHOOL_DATABASE_URL: url, CRM_DATABASE_URL: url, SCHOOL_SUPABASE_URL: 'http://127.0.0.1:9',
    SCHOOL_SUPABASE_ANON_KEY: 'test-only', SCHOOL_SUPABASE_SERVICE_ROLE_KEY: 'test-only',
    SUPERADMIN_JWT_SECRET: secret, SCHOOL_SUPABASE_JWT_SECRET: secret,
  });
  const prep = postgres(url, { ssl: false, max: 1, onnotice() {} });
  try {
    await require('../helpers/authSchema').createAuthSchema(prep);
    await prep.unsafe(`
      ALTER TABLE internal_users ADD COLUMN job_title text;
      CREATE SCHEMA auth;
      CREATE TABLE auth.users (id uuid PRIMARY KEY, email text UNIQUE, password text);
      CREATE TABLE super_admins (id uuid PRIMARY KEY REFERENCES auth.users(id), email text NOT NULL, full_name text NOT NULL,
        is_active boolean NOT NULL DEFAULT true, created_at timestamptz DEFAULT now(), last_login timestamptz, created_by uuid);
      CREATE TABLE founders (id uuid PRIMARY KEY, user_id uuid, email text, full_name text, is_active boolean, role text, created_at timestamptz DEFAULT now());
      CREATE TABLE schools (id int PRIMARY KEY, name text, code text);
      CREATE TABLE persons (id uuid PRIMARY KEY, school_id int, display_name text);
      CREATE TABLE users (id uuid PRIMARY KEY, school_id int, person_id uuid);
      CREATE TABLE notifications (id uuid PRIMARY KEY, school_id int, user_id uuid, title text, body text, created_at timestamptz DEFAULT now(),
        read_at timestamptz, deleted_at timestamptz);
      CREATE TYPE complaint_status AS ENUM ('open','in_progress','waiting_on_client','escalated','reopened','resolved','closed');
      CREATE TYPE complaint_priority AS ENUM ('low','medium','high','critical');
      CREATE TABLE complaints (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id int REFERENCES schools(id),
        title text, description text, ticket_no text, category text,
        status complaint_status DEFAULT 'open', priority complaint_priority DEFAULT 'medium',
        raised_by uuid, assigned_to uuid, resolution text,
        resolved_by uuid, resolved_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), deleted_at timestamptz);
      CREATE TABLE support_ticket_notes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid REFERENCES complaints(id),
        author_id uuid, author_name text, note text, is_internal boolean, created_at timestamptz DEFAULT now());
    `);
  } finally {
    await prep.end();
  }
  sql = require('../../src/config/db');
  providerCalls = [];
  const providerPath = require.resolve('../../src/config/supabase');
  require.cache[providerPath] = { id: providerPath, filename: providerPath, loaded: true, exports: {
    schoolSupabase: { auth: { signInWithPassword: async () => { providerCalls.push('signIn'); return { error: { status: 401 } }; } } },
    schoolSupabaseAdmin: { auth: {
      getUser: async (token) => token === 'school-session'
        ? { data: { user: { id: schoolAccountId, email: schoolUserEmail } } }
        : { error: { status: 401 } },
      admin: {
        createUser: async () => { providerCalls.push('create'); },
        updateUserById: async () => { providerCalls.push('update'); },
        deleteUser: async () => { providerCalls.push('delete'); },
      },
    } },
  } };
  await sql`INSERT INTO schools VALUES (101,'School A','A'),(202,'School B','B')`;
  await sql`INSERT INTO auth.users VALUES (${schoolAccountId},${schoolUserEmail},'school credential sentinel')`;
  await sql`INSERT INTO users (id, school_id) VALUES (${schoolAccountId}, 202)`;
  await sql`
    INSERT INTO internal_users (id,auth_user_id,employee_id,full_name,email,password_hash,role,manager_id)
    VALUES (${rootId},NULL,'ROOT-1','Founder','root@example.invalid',NULL,'FOUNDER',NULL),
           (${managerId},NULL,'SUP-1','Manager','manager@example.invalid',NULL,'SUPPORT_MANAGER',${rootId}),
           (${agentId},NULL,'SUP-2','Agent','agent@example.invalid',NULL,'SUPPORT_EXECUTIVE',${managerId}),
           (${otherAssignee},${schoolAccountId},'SUP-3','Other Desk','other@example.invalid',${hashPassword(platformPassword)},'SUPPORT_EXECUTIVE',${rootId})
  `;
  await sql`INSERT INTO internal_user_schools(user_id,school_id) VALUES (${agentId},101),(${otherAssignee},202)`;
  await sql`INSERT INTO internal_user_permission_overrides (user_id,permission,effect) VALUES
    (${agentId},'schools.read.all','GRANT'),(${managerId},'schools.read.all','GRANT')`;
  await sql`INSERT INTO complaints (id,school_id,title,raised_by,assigned_to) VALUES
    (${schoolA},101,'First issue',${schoolAccountId},${agentId}),
    (${schoolB},202,'Second issue',${schoolAccountId},${otherAssignee})`;
  const { createSession } = require('../../src/services/sessionService');
  sessions = {};
  for (const id of [rootId, agentId, managerId, otherAssignee]) {
    const [user] = await sql`SELECT * FROM internal_users WHERE id = ${id}`;
    sessions[id] = (await createSession(user)).access_token;
  }
  app = express();
  app.use(express.json());
  app.use(prefix + '/support', require('../../src/routes/superadmin/support'));
  app.use(prefix + '/founder', require('../../src/routes/superadmin/founderCrm'));
  app.use(prefix + '/admins', require('../../src/routes/superadmin/admins'));
  app.use(prefix + '/users', require('../../src/routes/superadmin/users'));
  app.use(prefix + '/auth', require('../../src/routes/superadmin/founderAuth'));
});

test.after(async () => {
  if (sql) await sql.end();
  if (socket) await socket.stop();
  if (db) await db.close();
});

function call(actor, method, path) {
  return request(app)[method](prefix + path).set('Authorization', `Bearer ${sessions[actor]}`);
}

test('complaints default to the personal queue and global school reading requires explicit authorization', async () => {
  const table = '/support/tickets';
  const mine = await call(agentId, 'get', table).expect(200);
  assert.deepEqual(mine.body.data.map((row) => row.id), [schoolA]);
  assert.equal(mine.body.data[0].can_update, true);
  const rootDefault = await call(rootId, 'get', table).expect(200);
  assert.deepEqual(rootDefault.body.data, []);
  const company = await call(rootId, 'get', table + '?scope=all').expect(200);
  assert.equal(company.body.data.length, 2);
  await call(agentId, 'get', table + '?scope=all').expect(403);
  await call(rootId, 'get', table + '?scope=all&school_id=101').expect(400);
  await call(agentId, 'get', table + '?school_id=NaN').expect(400);
  const team = await call(managerId, 'get', table + '?scope=assigned').expect(200);
  assert.deepEqual(team.body.data.map((row) => row.id), [schoolA]);
  const visibleOnly = await call(agentId, 'get', table + '?school_id=202').expect(200);
  assert.deepEqual(visibleOnly.body.data.map((row) => [row.id, row.can_update]), [[schoolB, false]]);
});

test('a global read grant never authorizes writes, while assigned complaint changes reach the shared record', async () => {
  const table = '/support/tickets';
  const detail = await call(agentId, 'get', table + '/' + schoolB).expect(200);
  assert.equal(detail.body.data.can_note, false);
  await call(agentId, 'patch', table + '/' + schoolB).send({ status: 'closed' }).expect(403);
  await call(managerId, 'patch', table + '/' + schoolB).send({ status: 'closed' }).expect(403);
  await call(agentId, 'post', table + '/' + schoolB + '/notes').send({ note: 'Test note' }).expect(403);
  await call(agentId, 'post', table).send({ school_id: 202, title: 'Other school', description: 'Denied' }).expect(403);
  await call(managerId, 'patch', table + '/' + schoolA).send({ assigned_to: otherAssignee }).expect(400);
  await call(agentId, 'patch', table + '/' + schoolA).send({ priority: 'critical' }).expect(403);
  const edited = await call(agentId, 'patch', table + '/' + schoolA).send({ status: 'resolved', resolution: 'Confirmed' }).expect(200);
  assert.equal(edited.body.data.resolution, 'Confirmed');
  await call(agentId, 'post', table + '/' + schoolA + '/notes').send({ note: 'Shared queue test' }).expect(201);
  const records = await sql`SELECT id, status, resolved_by FROM complaints ORDER BY school_id`;
  assert.deepEqual(records.map(({id,status,resolved_by})=>[id,status,resolved_by]), [[schoolA,'resolved',agentId],[schoolB,'open',null]]);
});

test('the legacy founder inbox derives its recipient and excludes SchoolIMS rows even for founders', async () => {
  const own = randomUUID();
  const school = randomUUID();
  const foreign = randomUUID();
  await sql`INSERT INTO notifications (id,school_id,user_id,title) VALUES
    (${own},NULL,${rootId},'Own company'),(${school},101,${rootId},'School inbox'),(${foreign},NULL,${agentId},'Other company')`;
  const base = '/founder/notifications';
  const response = await call(rootId, 'get', base + '?user_id=' + agentId).expect(200);
  assert.deepEqual(response.body.map(row => row.id), [own]);
  assert.deepEqual((await call(rootId,'get',base+'/unread-count').expect(200)).body, { count: 1 });
  for (const id of [foreign,school]) {
    await call(rootId, 'patch', base + '/' + id + '/read').expect(404);
    await call(rootId, 'patch', base + '/' + id + '/unread').expect(404);
    await call(rootId, 'delete', base + '/' + id).expect(404);
  }
  await call(rootId, 'patch', base + '/' + own + '/read').expect(200);
  assert.equal((await call(rootId,'get',base+'/unread-count').expect(200)).body.count, 0);
  await call(rootId, 'delete', base + '/' + own).expect(200);
  assert.deepEqual((await call(rootId,'get',base).expect(200)).body, []);
  const [row] = await sql`SELECT read_at,deleted_at FROM notifications WHERE id=${school}`;
  assert.deepEqual(row, { read_at: null, deleted_at: null });
});

test('platform admins are provisioned without adopting a school credential, and removing access leaves Auth alone', async () => {
  const payload = { email: schoolUserEmail, full_name: 'Reported Shared Identity', password: platformPassword };
  await call(rootId, 'post', '/admins').send(payload).expect(409);
  const created = await call(rootId, 'post', '/admins').send({ ...payload, email: platformEmail }).expect(201);
  const id = created.body.id;
  const [local] = await sql`SELECT role, auth_user_id, password_hash FROM internal_users WHERE id=${id}`;
  assert.equal(local.role,'SUPER_ADMIN');
  assert.equal(local.auth_user_id,null);
  assert.equal(verifyPassword(platformPassword, local.password_hash), true);
  assert.ok(!(await sql`SELECT id FROM auth.users WHERE email=${platformEmail}`).length);
  const login = () => request(app).post(prefix + '/auth/login').send({ identifier: platformEmail, password: platformPassword });
  const active = await login().expect(200);
  assert.ok((await call(rootId, 'get', '/admins').expect(200)).body.some((admin) => admin.id === id));
  await call(rootId, 'patch', '/admins/' + id).send({ is_active: false }).expect(200);
  await login().expect(403);
  await call(rootId, 'patch', '/admins/' + id).send({ is_active: true }).expect(200);
  await login().expect(200);
  await call(rootId, 'delete', '/admins/' + id).expect(200);
  assert.ok(!(await call(rootId, 'get', '/admins').expect(200)).body.some((admin) => admin.id === id));
  await login().expect(403);
  await request(app).get(prefix + '/auth/me').set('Authorization', `Bearer ${active.body.session.access_token}`).expect(401);
  await request(app).get(prefix + '/auth/me').set('Authorization', 'Bearer school-session').expect(403);
  await sql`INSERT INTO super_admins(id,email,full_name) VALUES (${schoolAccountId},${schoolUserEmail},'Historical link')`;
  await call(rootId, 'delete', '/admins/' + schoolAccountId).expect(200);
  const [auth] = await sql`SELECT password FROM auth.users WHERE id=${schoolAccountId}`;
  assert.equal(auth.password, 'school credential sentinel');
  assert.deepEqual(providerCalls, []);
});

test('team account provisioning also keeps passwords and identities in the platform directory', async () => {
  const email = 'new-support@example.invalid';
  const payload = { full_name: 'New Support', employee_id: 'SUP-4', email, password: platformPassword };
  await call(rootId, 'post', '/users').send({ ...payload, email: schoolUserEmail, role: 'SUPER_ADMIN' }).expect(409);

  await sql`INSERT INTO internal_user_permission_overrides (user_id,permission,effect)
    VALUES (${managerId},'users.create','GRANT')`;
  await call(managerId, 'post', '/users').send({ ...payload, role: 'SUPER_ADMIN' }).expect(403);

  const created = await call(rootId, 'post', '/users').send({
    ...payload, role: 'SUPPORT_EXECUTIVE', manager_id: managerId,
  }).expect(201);
  const [account] = await sql`SELECT auth_user_id, password_hash FROM internal_users WHERE id=${created.body.data.id}`;
  assert.equal(account.auth_user_id, null);
  assert.equal(verifyPassword(platformPassword, account.password_hash), true);
  assert.deepEqual(providerCalls, []);

  await request(app).post(prefix + '/auth/login').send({ identifier: email, password: platformPassword }).expect(200);
});
