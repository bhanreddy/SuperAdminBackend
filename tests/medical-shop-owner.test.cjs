const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');

const input = {
  owner_name: 'Shop Owner', medical_name: 'North Pharmacy', email: ' Owner@Example.Invalid ',
  password: 'example-password', address_line_1: '12 North Street', city: 'Hyderabad',
  state: 'Telangana', pincode: '500001', phone_number: '9876543210',
  gst_number: '36ABCDE1234F1Z5', drug_license_number: 'DL-123', trial_ends_at: '23/01/2028',
  plan: 'pro', amount_paid: '5000',
};

function fixture(options = {}) {
  const calls = { auth: [], removed: [], rpc: [], counts: [] };
  const cluster = { cluster_id: 'medical-b', medical_count: 2, max_schools: 5, medical_backend_url: 'https://medical.invalid' };
  const registry = {
    from: () => ({
      select: () => ({ eq: async () => ({ data: [{ ...cluster, medical_count: 5 }, cluster] }) }),
      update: values => ({ eq: async (key, id) => {
        calls.counts.push({ values, key, id });
        if (options.registryOffline) throw new Error('Registry unavailable');
        return { error: null };
      } }),
    }),
  };
  const client = {
    auth: { admin: {
      async createUser(attributes) {
        calls.auth.push(attributes);
        if (options.authError) return { error: options.authError };
        return { data: { user: { id: 'new-login', email: attributes.email } } };
      },
      async deleteUser(id) { calls.removed.push(id); return { error: null }; },
    } },
    async rpc(name, params) {
      calls.rpc.push({ name, ...params });
      if (options.rpcError) return { error: options.rpcError };
      return { data: { id: 'new-login', role: 'OWNER', clinic_id: 'new-clinic', ...params.p_shop, ...options.result } };
    },
  };
  const stubs = {
    '../src/config/supabase': { schoolSupabaseAdmin: registry },
    '../src/utils/clusterClient': { getClusterServiceClient: async (id, vertical) => {
      assert.equal(id, cluster.cluster_id);
      assert.equal(vertical, 'medical');
      return client;
    } },
    '../src/middleware/verifySuperAdmin': {
      verifySuperAdminMiddleware: (req, res, next) => req.get('Authorization') ? next() : res.sendStatus(401),
    },
  };
  const route = require.resolve('../src/routes/medical/shops');
  const original = new Map([[route, require.cache[route]]]);
  try {
    for (const [path, exports] of Object.entries(stubs)) {
      const id = require.resolve(path);
      original.set(id, require.cache[id]);
      require.cache[id] = { id, filename: id, loaded: true, exports };
    }
    delete require.cache[route];
    const app = express();
    app.use(express.json());
    app.use('/api/v1/medical', require(route));
    const post = () => request(app).post('/api/v1/medical/shops');
    return { calls, post, create: fields => post().set('Authorization', 'Bearer test').send({ ...input, ...fields }) };
  } finally {
    for (const [id, saved] of original) {
      if (saved) require.cache[id] = saved;
      else delete require.cache[id];
    }
  }
}

test('only the selected cluster and new Auth ID can determine the shop owner and store', async () => {
  const { calls, create } = fixture();
  const res = await create({ role: 'SUPER_ADMIN', user_id: 'staff', clinic_id: 'other', cluster_id: 'wrong' }).expect(201);
  assert.equal(res.body.data.id, 'new-login');
  assert.equal(res.body.data.role, 'OWNER');
  assert.equal(res.body.data.clinic_id, 'new-clinic');
  assert.equal(res.text.includes(input.password), false);
  assert.deepEqual(calls.auth, [{ email: 'owner@example.invalid', password: input.password,
    email_confirm: true, user_metadata: { full_name: input.owner_name } }]);
  const [rpc] = calls.rpc;
  assert.equal(rpc.name, 'provision_medical_shop_owner');
  assert.equal(rpc.p_user_id, 'new-login');
  assert.equal(rpc.p_email, 'owner@example.invalid');
  assert.equal(rpc.p_shop.cluster_id, 'medical-b');
  assert.equal(rpc.p_shop.trial_ends_at, '2028-01-23T00:00:00.000Z');
  assert.equal(rpc.p_shop.plan, 'pro');
  assert.equal(rpc.p_shop.amount_paid, 5000);
  for (const key of ['role', 'user_id', 'clinic_id', 'password']) assert.equal(key in rpc.p_shop, false);
  assert.deepEqual(calls.counts, [{ values: { medical_count: 3 }, key: 'cluster_id', id: 'medical-b' }]);
  assert.deepEqual(calls.removed, []);
});

test('authentication and calendar validation happen before creating a login', async () => {
  const { calls, post, create } = fixture();
  await post().send(input).expect(401);
  await create({ trial_ends_at: '31/02/2028' }).expect(400);
  await create({ trial_ends_at: 'bad' }).expect(400);
  assert.deepEqual(calls.auth, []);
});

test('an existing email cannot be reassigned or deleted', async () => {
  const { calls, create } = fixture({ authError: { message: 'Email already registered' } });
  await create().expect(409);
  assert.deepEqual(calls.rpc, []);
  assert.deepEqual(calls.removed, []);
  assert.deepEqual(calls.counts, []);
});

test('a rejected transaction removes the new login and leaves the cluster count unchanged', async () => {
  const { calls, create } = fixture({ rpcError: { code: '23503', message: 'Foreign key violation' } });
  await create().expect(503);
  assert.deepEqual(calls.removed, ['new-login']);
  assert.deepEqual(calls.counts, []);
});

test('an incomplete or lost reply never confirms success or deletes a potentially committed owner', async () => {
  for (const options of [{ result: { role: 'CASHIER' } }, { result: { clinic_id: null } }, { rpcError: { code: '' } }]) {
    const { calls, create } = fixture(options);
    await create().expect(503);
    assert.deepEqual(calls.removed, []);
    assert.deepEqual(calls.counts, []);
  }
});

test('registry failure after commit keeps the linked owner, and ISO trial dates still work', async () => {
  const { calls, create } = fixture({ registryOffline: true });
  await create({ trial_ends_at: '2028-01-02T12:00:00Z' }).expect(201);
  assert.equal(calls.rpc[0].p_shop.trial_ends_at, '2028-01-02T12:00:00.000Z');
  assert.deepEqual(calls.removed, []);
});

test('the web form default date and an ambiguous date use day/month order, and formatted phones are accepted', async () => {
  const { calls, create } = fixture();
  for (const [date, iso] of [['23/01/2027', '2027-01-23'], ['05/02/2027', '2027-02-05'], ['29/02/2028', '2028-02-29']]) {
    await create({ trial_ends_at: date, phone_number: '+91 98765 43210', plan: 'trial', amount_paid: '0' }).expect(201);
    const payload = calls.rpc.at(-1).p_shop;
    assert.equal(payload.trial_ends_at, iso + 'T00:00:00.000Z');
    assert.equal(payload.phone_number, '+919876543210');
    assert.equal(payload.amount_paid, 0);
  }
});

test('reject invalid POS signup fields before creating an account or changing capacity', async () => {
  const { calls, create } = fixture();
  for (const fields of [
    { email: 'not-a-login' }, { password: 'short' }, { password: '        ' }, { pincode: '123' },
    { phone_number: 'x' }, { gst_number: 'bad' }, { drug_license_number: 'x' }, { plan: 'unknown' },
    { amount_paid: -1 }, { amount_paid: true }, { trial_ends_at: '29/02/2027' }, { owner_name: '  ' },
  ]) await create(fields).expect(400);
  assert.deepEqual(calls, { auth: [], removed: [], rpc: [], counts: [] });
});

test('an uncertain commit or a server timeout must not delete the new owner identity', async () => {
  for (const code of ['FETCH', '08006', 'PGRST000']) {
    const { calls, create } = fixture({ rpcError: { code } });
    await create().expect(503);
    assert.deepEqual(calls.removed, []);
    assert.deepEqual(calls.counts, []);
  }
});
