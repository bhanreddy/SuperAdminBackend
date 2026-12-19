const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const express = require('express');
const request = require('supertest');
const postgres = require('postgres');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { collectionRoutes } = require('../../src/routes/superadmin/collectionRoutes');

const unit = randomUUID();
const app = express();
const body = { amount: '1200.50', month: 4, year: 2026, payment_mode: 'UPI' };
const client = { kind: 'school', cluster_id: 'north', id: '13' };
let db, server, sql;

test.before(async () => {
  db = new PGlite();
  server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
  await server.start();
  sql = postgres('postgres://postgres:postgres@127.0.0.1:' + server.server.address().port + '/postgres',
    { max: 1, prepare: false, onnotice() {} });
  await sql.unsafe(`
    CREATE TABLE business_units(id uuid primary key, name text, code text);
    CREATE TABLE collections(id uuid primary key default gen_random_uuid(), business_unit_id uuid references business_units,
      amount numeric(12,2), month int, year int, payment_mode text, notes text, status text,
      created_by_founder_id uuid, approved_by_founder_id uuid, rejection_reason text, created_at timestamptz default now());`);
  await sql`INSERT INTO business_units VALUES (${unit},'Legacy unit','UNIT')`;
  await sql`INSERT INTO collections (business_unit_id,amount,month,year,status) VALUES (${unit},4,4,2026,'APPROVED')`;
  await sql.unsafe(readFileSync(join(__dirname, '../../src/db/migrations/05_billing.sql'), 'utf8'));
  await sql.unsafe(readFileSync(join(__dirname, '../../src/db/migrations/10_billing_clients.sql'), 'utf8'));
  const migration = readFileSync(join(__dirname, '../../src/db/migrations/43_collection_clients.sql'), 'utf8');
  await sql.unsafe(migration);
  await sql.unsafe(migration);
  app.use(express.json(), (req, _res, next) => {
    req.superAdmin = req.headers.role ? { founderRole: req.headers.role } : { isSuperAdmin: true };
    next();
  });
  app.use('/collections', collectionRoutes(sql, async key => key.id === '13'
    ? { ...key, name: 'Central School', code: 'CEN' } : null));
});
test.after(async () => {
  await sql?.end({ timeout: 2 });
  await server?.stop();
  await db?.close();
});

test('unit-only rows survive migration, and new unit-only payments still work', async () => {
  const result = await request(app).get('/collections').query({ business_unit_id: unit }).expect(200);
  assert.equal(result.body.rows[0].business_units.name, 'Legacy unit');
  await request(app).post('/collections').send({ ...body, business_unit_id: unit }).expect(201);
});

test('server resolves client identity, retries once and enforces a single review', async () => {
  const submission = { ...body, request_id: randomUUID(), client: { ...client, name: 'Forged' }, notes: ' Test UTR ' };
  const saved = (await request(app).post('/collections').send(submission).expect(201)).body;
  assert.equal(saved.client_name, 'Central School');
  assert.equal(saved.notes, 'Test UTR');
  assert.equal(saved.created_by_founder_id, null);
  assert.equal(saved.status, 'PENDING');
  await request(app).post('/collections').send(submission).expect(200);
  await request(app).post('/collections').send({ ...submission, amount: '3' }).expect(409);
  const path = '/collections/' + saved.id;
  await request(app).post(path + '/approve').set('role', 'FOUNDER').expect(403);
  await request(app).post(path + '/reject').send({ reason: ' ' }).expect(400);
  await request(app).post(path + '/approve').expect(200);
  await request(app).post(path + '/reject').send({ reason: 'Late decision' }).expect(409);
  const result = await request(app).get('/collections').query({ q: 'utr' }).expect(200);
  assert.equal(result.body.total, 1);
  assert.equal(result.body.rows[0].status, 'APPROVED');
});

test('client filters distinguish identical IDs across clusters and kinds and totals span pages', async () => {
  const payload = { ...body, client, amount: '25.55' };
  const saved = await request(app).post('/collections').send(payload).expect(201);
  await request(app).post('/collections/' + saved.body.id + '/reject').send({ reason: ' Duplicate ' }).expect(200);
  await request(app).post('/collections').send({ ...payload, client: { ...client, cluster_id: 'south' } }).expect(201);
  await request(app).post('/collections').send({ ...payload, client: { ...client, kind: 'medical' } }).expect(201);
  const query = { client_kind: 'school', client_cluster_id: 'north', client_id: '13', pageSize: 1, q: 'cen' };
  const result = (await request(app).get('/collections').query(query).expect(200)).body;
  assert.equal(result.total, 2);
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.summary.APPROVED, { count: 1, amount: 1200.5 });
  assert.deepEqual(result.summary.REJECTED, { count: 1, amount: 25.55 });
  const rejected = (await request(app).get('/collections').query({ ...query, status: 'REJECTED' }).expect(200)).body;
  assert.equal(rejected.total, 1);
  assert.equal(rejected.rows[0].rejection_reason, 'Duplicate');
  assert.deepEqual(rejected.summary, result.summary);
});

test('invalid payment, missing client and incomplete filters are rejected', async () => {
  for (const patch of [{ client: null }, { amount: -1 }, { amount: '0.009' }, { month: 13 }, { payment_mode: 'sample' },
    { client: { ...client, id: 'unknown' } }, { client: { id: '13' } }]) {
    await request(app).post('/collections').send({ ...body, client, ...patch }).expect(400);
  }
  await request(app).post('/collections').set('role', 'APPROVER').send({ ...body, client }).expect(403);
  await request(app).get('/collections?client_id=13').expect(400);
  await request(app).get('/collections?page=-1').expect(400);
});

test('history includes issued billing receipts under the correct client, period and status', async () => {
  await sql`INSERT INTO billing_documents (document_number, document_type, financial_year,
    client_id, client_kind, client_cluster_id, client_legal_name, client_billing_address,
    supplier_gstin, supplier_state_code, place_of_supply_state_code, line_items,
    taxable_value, total_amount, status, issued_at)
    SELECT number, type, '2025-26', '37', 'school', 'west', 'Receipt School', 'Address',
      '123', '36', '36', '[]'::jsonb, 120, 120, state, '2025-12-31T20:00:00Z'::timestamptz
    FROM (VALUES ('RCT-01', 'receipt', 'issued'), ('RCT-02', 'receipt', 'cancelled'),
      ('RCT-03', 'receipt', 'draft'), ('INV-01', 'tax_invoice', 'issued')) AS docs(number, type, state)`;

  const clientQuery = { client_kind: 'school', client_cluster_id: 'west', client_id: '37' };
  const history = (await request(app).get('/collections').query({ ...clientQuery, period: 'ALL' }).expect(200)).body;
  assert.equal(history.total, 1);
  const [row] = history.rows;
  assert.equal(row.receipt_number, 'RCT-01');
  assert.equal(row.payment_mode, null);
  assert.equal(row.month, 1);
  assert.equal(row.year, 2026);
  assert.deepEqual(history.summary.APPROVED, { count: 1, amount: 120 });

  const byNumber = (await request(app).get('/collections').query({ q: 'rct-01', status: 'APPROVED' }).expect(200)).body;
  assert.equal(byNumber.rows[0].id, row.id);
  for (const query of [{ ...clientQuery, client_cluster_id: 'north' }, { ...clientQuery, business_unit_id: unit },
    { ...clientQuery, status: 'PENDING' }]) {
    const filtered = (await request(app).get('/collections').query(query).expect(200)).body;
    assert.equal(filtered.total, 0);
    assert.deepEqual(filtered.rows, []);
  }
  await request(app).post(`/collections/${row.id}/approve`).expect(409);
});
