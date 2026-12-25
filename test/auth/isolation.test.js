const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const postgres = require('postgres');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const request = require('supertest');
const sharp = require('sharp');
const { hashPassword } = require('../../src/utils/passwords');
const SECRET = 'phase8-isolated-auth-test-secret-only';
const ids = { employee: '10000000-0000-4000-8000-000000000001', founder: '10000000-0000-4000-8000-000000000002', stranger: '10000000-0000-4000-8000-000000000003' };
let db, socket, sql, app, employee, session, createSession;
test.before(async () => {
  db = new PGlite(); socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 }); await socket.start();
  const url = `postgres://postgres:postgres@127.0.0.1:${socket.server.address().port}/postgres`;
  Object.assign(process.env, { SCHOOL_DATABASE_URL: url, CRM_DATABASE_URL: url, SCHOOL_SUPABASE_URL: 'http://127.0.0.1:9', SCHOOL_SUPABASE_ANON_KEY: 'test', SCHOOL_SUPABASE_SERVICE_ROLE_KEY: 'test', SUPERADMIN_JWT_SECRET: SECRET, SCHOOL_SUPABASE_JWT_SECRET: SECRET });
  const prep = postgres(url, { ssl: false, max: 1, onnotice: () => {} });
  await require('../helpers/authSchema').createAuthSchema(prep);
  await prep.unsafe(fs.readFileSync(path.join(__dirname, '../../src/db/migrations/38_account_profile_photos.sql'), 'utf8'));
  await prep.unsafe(`CREATE TABLE super_admins(id uuid PRIMARY KEY, is_active boolean, email text, full_name text);
    CREATE TABLE founders(id uuid PRIMARY KEY,user_id uuid,is_active boolean,email text,full_name text,role text);`);
  await prep.end(); sql = require('../../src/config/db');
  const filename = require.resolve('../../src/config/supabase');
  require.cache[filename] = { id: filename, filename, loaded: true, exports: { schoolSupabaseAdmin: { auth: { getUser: async token => token === 'remote-metadata-test' ? { data: { user: { id: ids.stranger, email: 'stranger@example.invalid', user_metadata: { sub: ids.founder, email: 'founder@example.invalid', sid: 'forged' } } } } : { error: new Error('Not a verified remote session') } } } } };
  [employee] = await sql`INSERT INTO internal_users(id,auth_user_id,employee_id,full_name,email,role) VALUES (${ids.employee},${ids.employee},'QA-E','QA Employee','employee@example.invalid','SALES_EXECUTIVE') RETURNING *`;
  await sql`INSERT INTO internal_users(id,auth_user_id,employee_id,full_name,email,role) VALUES (${ids.founder},${ids.founder},'QA-F','QA Founder','founder@example.invalid','FOUNDER')`;
  await sql`INSERT INTO internal_user_schools(user_id,school_id) VALUES (${ids.employee},101)`;
  ({ createSession } = require('../../src/services/sessionService'));
  session = await createSession(employee);
  const { authenticateUser, requirePermission, requireSchoolAccess } = require('../../src/middleware/rbac');
  app = express(); app.use(express.json());
  app.use('/api/super-admin/auth', require('../../src/routes/superadmin/founderAuth'));
  app.get('/profile', authenticateUser, (req, res) => res.json(req.user));
  app.get('/schools/:id', authenticateUser, requirePermission('schools.read.assigned'), requireSchoolAccess(), (req, res) => res.json({ school_id: Number(req.params.id), actor: req.user.id }));
});
test.after(async () => { if (sql) await sql.end(); if (socket) await socket.stop(); if (db) await db.close(); });
const get = (url, token = session.access_token) => request(app).get(url).set('Authorization', `Bearer ${token}`);
test('real sessions permit the assigned school and reject another school despite query tampering', async () => {
  assert.equal((await get('/schools/101')).status, 200);
  assert.equal((await get('/schools/202?school_id=101&assignedSchools[]=202')).status, 403);
  assert.equal((await get('/schools/invalid')).status, 400);
});
test('authentication forms reject malformed values before credential processing', async () => {
  for (const body of [{ identifier: {}, password: 'password' }, { identifier: 'employee@example.invalid', password: ['password'] }, { identifier: ' ', password: 'password' }]) {
    assert.equal((await request(app).post('/api/super-admin/auth/login').send(body)).status, 400);
  }
  for (const newPassword of [null, [], { length: 12 }, 'short', 'a'.repeat(257)]) {
    assert.equal((await request(app).post('/api/super-admin/auth/change-password').set('Authorization', `Bearer ${session.access_token}`).send({ newPassword })).status, 400);
  }
});
test('an internal technical account can change its password and previous sessions are revoked', async () => {
  const email = 'technical@example.invalid';
  const original = 'Local test password 1234';
  const newPassword = 'Replacement password 5678';
  await sql`
    INSERT INTO internal_users(employee_id, full_name, email, role, password_hash)
    VALUES ('QA-TECH', 'Technical Employee', ${email}, 'SOFTWARE_ENGINEER', ${hashPassword(original)})
  `;
  const authPath = '/api/super-admin/auth';
  const login = (password) => request(app).post(authPath + '/login').send({ identifier: email, password });
  const first = await login(original).expect(200);
  const second = await login(original).expect(200);
  const change = (currentPassword) => request(app).post(authPath + '/change-password')
    .set('Authorization', `Bearer ${first.body.session.access_token}`)
    .send({ currentPassword, newPassword });

  await sql`UPDATE internal_user_sessions SET created_at = now() - interval '10 minutes'
    WHERE id = ${jwt.decode(first.body.session.access_token).sid}`;
  await change().expect(400);
  await change('Wrong password').expect(403);
  await login(original).expect(200);
  await change(original).expect(200);
  await login(original).expect(401);
  await login(newPassword).expect(200);
  for (const prior of [first, second]) {
    await get(authPath + '/me', prior.body.session.access_token).expect(401);
    await request(app).post(authPath + '/refresh').send({ refresh_token: prior.body.session.refresh_token }).expect(401);
  }
  await get(authPath + '/me').expect(200);
});

test('a legacy client can change only its platform password immediately after a fresh sign-in', async () => {
  const email = 'legacy-client@example.invalid';
  const oldPassword = 'Legacy Client Password 123';
  const newPassword = 'Legacy Client Password 456';
  await sql`
    INSERT INTO internal_users(employee_id,full_name,email,role,password_hash)
    VALUES ('LEGACY-CLIENT','Legacy Client',${email},'QA',${hashPassword(oldPassword)})
  `;
  const path = '/api/super-admin/auth';
  const login = (password) => request(app).post(path + '/login').send({ identifier: email, password });
  const current = await login(oldPassword).expect(200);
  await request(app).post(path + '/change-password')
    .set('Authorization', `Bearer ${current.body.session.access_token}`)
    .send({ newPassword }).expect(200);
  await login(oldPassword).expect(401);
  await login(newPassword).expect(200);
});
test('a shared school account changes its SuperAdmin password without touching the provider', async () => {
  const email = 'linked@example.invalid';
  const oldPassword = 'Provider Test Password 1234';
  const newPassword = 'Provider Test Password 5678';
  const externalId = '10000000-0000-4000-8000-000000000004';
  const provider = require('../../src/config/supabase');
  let providerCalls = 0;
  provider.schoolSupabaseAdmin.auth.admin = {
    updateUserById: async () => { providerCalls++; return { error: { status: 503 } }; },
  };
  // No shared directory service is needed to verify the new platform password.
  await sql`CREATE TABLE IF NOT EXISTS public.users(id uuid PRIMARY KEY, school_id int NOT NULL)`;
  await sql`INSERT INTO public.users(id, school_id) VALUES (${externalId}, 101)`;
  await sql`
    INSERT INTO internal_users(auth_user_id, employee_id, full_name, email, role, password_hash)
    VALUES (${externalId}, 'QA-LINKED', 'Linked Employee', ${email}, 'QA', ${hashPassword(oldPassword)})
  `;
  const authPath = '/api/super-admin/auth';
  const login = (password) => request(app).post(authPath + '/login').send({ identifier: email, password });
  const active = await login(oldPassword).expect(200);
  await request(app).post(authPath + '/change-password')
    .set('Authorization', `Bearer ${active.body.session.access_token}`)
    .send({ currentPassword: oldPassword, newPassword })
    .expect(200);
  await get(authPath + '/me', active.body.session.access_token).expect(401);
  await login(oldPassword).expect(401);
  await login(newPassword).expect(200);
  assert.equal(providerCalls, 0);
  assert.equal((await sql`SELECT school_id FROM public.users WHERE id = ${externalId}`)[0].school_id, 101);
});
test('account photos are normalized, stored, and available only to their owner', async () => {
  const photoPath = '/api/super-admin/auth/me/photo';
  const upload = (buffer) => request(app).put(photoPath)
    .set('Authorization', `Bearer ${session.access_token}`)
    .attach('photo', buffer, 'profile.png');

  assert.equal((await request(app).get(photoPath)).status, 401);
  assert.deepEqual((await get(photoPath)).body, { photo: null });

  const png = (background) => sharp({ create: { width: 720, height: 600, channels: 3, background } }).png().toBuffer();
  const saved = await upload(await png('#634AC0'));
  assert.equal(saved.status, 200);
  assert.match(saved.headers['cache-control'], /private, no-store/);
  assert.match(saved.body.photo, /^data:image\/jpeg;base64,/);
  const bytes = Buffer.from(saved.body.photo.split(',')[1], 'base64');
  const { format, width, height } = await sharp(bytes).metadata();
  assert.deepEqual({ format, width, height }, { format: 'jpeg', width: 512, height: 512 });
  assert.deepEqual((await get(photoPath)).body, saved.body);

  const [founder] = await sql`SELECT * FROM internal_users WHERE id = ${ids.founder}`;
  const founderSession = await createSession(founder);
  assert.deepEqual((await get(photoPath, founderSession.access_token)).body, { photo: null });
  assert.equal((await upload(Buffer.from('not an image'))).status, 415);
  assert.equal((await upload(Buffer.alloc(5 * 1024 * 1024 + 1))).status, 413);
  assert.deepEqual((await get(photoPath)).body, saved.body);

  const updated = await upload(await png('#4C8F71'));
  assert.equal(updated.status, 200);
  assert.notEqual(updated.body.photo, saved.body.photo);
  assert.deepEqual((await get(photoPath)).body, updated.body);
});
test('database permission denials and account suspension take effect on the same access token', async () => {
  await sql`INSERT INTO internal_user_permission_overrides(user_id,permission,effect) VALUES (${ids.employee},'schools.read.assigned','DENY')`;
  assert.equal((await get('/schools/101')).status, 403);
  await sql`DELETE FROM internal_user_permission_overrides WHERE user_id=${ids.employee}`;
  assert.equal((await get('/schools/101')).status, 200);
  await sql`UPDATE internal_users SET status='SUSPENDED' WHERE id=${ids.employee}`;
  assert.equal((await get('/profile')).status, 401);
  await sql`UPDATE internal_users SET status='ACTIVE' WHERE id=${ids.employee}`;
});
test('matching an internal employee email cannot authenticate another token subject', async () => {
  const token = jwt.sign({ sub: ids.stranger, email: employee.email }, SECRET);
  assert.equal((await get('/profile', token)).status, 403);
  const emailOnly = jwt.sign({ email: 'founder@example.invalid' }, SECRET);
  assert.equal((await get('/profile', emailOnly)).status, 401);
});
test('untrusted remote user metadata cannot replace the verified identity', async () => {
  assert.equal((await get('/profile', 'remote-metadata-test')).status, 403);
});
test('wrong-audience internal tokens cannot fall back to legacy authentication', async () => {
  const payload = jwt.decode(session.access_token); delete payload.exp; delete payload.iat;
  const token = jwt.sign({ ...payload, aud: 'different-application' }, SECRET);
  assert.equal((await get('/profile', token)).status, 401);
});
test('refresh preserves identity and the original 30-day deadline while rotating credentials', async () => {
  const current = await createSession(employee);
  const claims = jwt.decode(current.access_token);
  const [stored] = await sql`SELECT created_at, expires_at FROM internal_user_sessions WHERE id = ${claims.sid}`;
  assert.equal(stored.expires_at - stored.created_at, 30 * 24 * 60 * 60 * 1000);
  assert.equal(current.expires_in, 15 * 60);

  const refresh = (token) => request(app).post('/api/super-admin/auth/refresh').send({ refresh_token: token });
  const { status, body } = await refresh(current.refresh_token);
  assert.equal(status, 200);
  assert.notEqual(body.refresh_token, current.refresh_token);
  assert.equal(body.refresh_expires_at, stored.expires_at.toISOString());
  assert.equal(jwt.decode(body.access_token).sid, claims.sid);
  assert.equal(jwt.decode(body.access_token).sub, employee.id);
  assert.equal((await get('/api/super-admin/auth/me', body.access_token)).body.user.id, employee.id);
  assert.equal((await refresh(current.refresh_token)).status, 401);
  assert.equal((await request(app).post('/api/super-admin/auth/logout').set('Authorization', `Bearer ${body.access_token}`)).status, 200);
  assert.equal((await refresh(body.refresh_token)).status, 401);
});
test('still-valid seven-day sessions receive the new deadline, while expired sessions stay expired', async () => {
  const current = await createSession(employee);
  const { sid } = jwt.decode(current.access_token);
  const [stored] = await sql`
    UPDATE internal_user_sessions SET expires_at = created_at + INTERVAL '168 hours'
    WHERE id = ${sid} RETURNING created_at
  `;
  const refresh = (token) => request(app).post('/api/super-admin/auth/refresh').send({ refresh_token: token });
  const renewed = await refresh(current.refresh_token);
  assert.equal(renewed.status, 200);
  assert.equal(Date.parse(renewed.body.refresh_expires_at) - stored.created_at.getTime(), 30 * 24 * 60 * 60 * 1000);
  await sql`UPDATE internal_user_sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${sid}`;
  assert.equal((await refresh(renewed.body.refresh_token)).status, 401);
});
test('revoked sessions and token-version changes immediately reject an otherwise valid JWT', async () => {
  const payload = jwt.decode(session.access_token);
  await sql`UPDATE internal_user_sessions SET revoked_at=now() WHERE id=${payload.sid}`;
  assert.equal((await get('/profile')).status, 401);
  const next = await createSession(employee);
  await sql`UPDATE internal_users SET token_version=token_version+1 WHERE id=${ids.employee}`;
  assert.equal((await get('/profile', next.access_token)).status, 401);
});
