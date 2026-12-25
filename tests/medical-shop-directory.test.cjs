const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createClient } = require('@supabase/supabase-js');
const request = require('supertest');
const express = require('express');
const { medicalShopDirectory } = require('../src/utils/medicalShopDirectory');

const clinic = {
  id: 'shop-1', name: 'City Pharmacy', is_active: true, created_at: '2026-11-10',
  owners: [{ id: '00000000-0000-4000-8000-000000000001', full_name: 'City Owner', phone: '1234' }],
  stores: [{ city: 'Hyderabad', state: 'Telangana' }], subscriptions: [{ status: 'active' }],
};

// Use the installed Supabase query builder. Simulate a one-row PostgREST cap.
function fixture({ profiles = [], clinics = [clinic], failed = [] } = {}) {
  const calls = [];
  const client = createClient('https://test.invalid', 'fixture', {
    global: { fetch: async (url, init) => {
      const { pathname, searchParams: params } = new URL(url);
      const table = pathname.split('/').pop();
      calls.push({ table, params, method: init.method, body: init.body && JSON.parse(init.body) });
      if (table === 'manage_superadmin_medical_shop') return Response.json(true);
      if (pathname.startsWith('/auth/v1/admin/users/')) return Response.json({ id: '00000000-0000-4000-8000-000000000001' });
      if (table === 'clinic_subscriptions' && init.method === 'POST') {
        return Response.json({ clinic_id: clinic.id, status: 'active' });
      }
      if (failed.includes(table)) return Response.json({ code: '42501', message: 'private diagnostic' }, { status: 403 });
      let rows = table === 'medical_profile' ? profiles : table === 'clinics' ? clinics : [];
      if (params.has('owners.id')) {
        rows = rows.filter(c => c.owners.some(o => 'eq.' + o.id === params.get('owners.id')));
      }
      if (params.has('id')) rows = rows.filter(r => 'eq.' + r.id === params.get('id'));
      const offset = Number(params.get('offset') || 0);
      return Response.json(rows.slice(offset, offset + 1), {
        headers: { 'Content-Range': rows.length ? `${offset}-${offset}/${rows.length}` : '*/0' },
      });
    } },
  });
  return { calls, client };
}

function server(client, clusters = [{ cluster_id: 'east' }]) {
  const registry = {
    from: () => ({ select: () => ({
      eq: () => ({ data: clusters, single: async () => ({ data: { medical_backend_url: 'https://medical.invalid' } }) }),
    }) }),
  };
  const stubs = {
    '../src/config/supabase': { schoolSupabaseAdmin: registry },
    '../src/middleware/verifySuperAdmin': {
      verifySuperAdminMiddleware: (req, res, next) => req.get('Authorization') ? next() : res.sendStatus(401),
    },
    '../src/utils/clusterClient': { getClusterServiceClient: async (id, vertical) => {
      assert.equal(vertical, 'medical');
      if (id === 'offline') throw Error('private diagnostic');
      return client;
    } },
  };
  const route = require.resolve('../src/routes/medical/shops');
  const original = new Map([[route, require.cache[route]]]);
  try {
    for (const [name, exports] of Object.entries(stubs)) {
      const id = require.resolve(name);
      original.set(id, require.cache[id]);
      require.cache[id] = { id, filename: id, exports, loaded: true };
    }
    delete require.cache[route];
    const app = express();
    app.use(express.json(), require(route));
    return request(app);
  } finally {
    for (const [id, saved] of original) {
      if (saved) require.cache[id] = saved;
      else delete require.cache[id];
    }
  }
}

test('POS-only shops use owner IDs, contact fallbacks and the current subscription', async () => {
  const { client, calls } = fixture();
  const api = server(client);
  await api.get('/shops').expect(401);
  assert.equal(calls.length, 0);
  const { body } = await api.get('/shops').set('Authorization', 'test').expect(200);
  assert.equal(body.cluster_unreachable, false);
  assert.equal(body.data.length, 1);
  const [row] = body.data;
  assert.equal(row.id, '00000000-0000-4000-8000-000000000001');
  assert.equal(row.cluster_id, 'east');
  assert.equal(row.clinic_id, 'shop-1');
  assert.equal(row.medical_name, clinic.name);
  assert.equal(row.phone_number, '1234');
  assert.equal(row.city, 'Hyderabad');
  assert.equal(row.onboarding_status, 'live');
  assert.equal(row.subscription_status, 'active');
  assert.equal(row.owners, undefined);
  const { params } = calls.find(c => c.table === 'clinics');
  assert.match(params.get('select'), /users!users_clinic_id_fkey!inner/);
  assert.equal(params.get('or'), '(business_type.eq.MEDICAL,business_type.is.null)');
  assert.equal(params.get('owners.role'), 'eq.OWNER');
  for (const key of ['', 'owners.', 'stores.', 'subscriptions.']) {
    assert.equal(params.get(key + 'deleted_at'), 'is.null');
    assert.equal(params.get(key + '_deleted'), 'eq.0');
  }
  assert.equal(params.get('subscriptions.limit'), '1');
  assert.match(params.get('subscriptions.order'), /created_at.desc/);
});

test('profile wins across all owners, capped pages are merged, archived profiles stay hidden and count agrees', async () => {
  const { client } = fixture({
    profiles: [{ id: 'owner-2', medical_name: 'Profile', created_at: '2026-10-01' },
      { id: 'archive', _deleted: 1 }, { id: 'deleted', deleted_at: '2025-01-01' }],
    clinics: [{ ...clinic, owners: [...clinic.owners, { id: 'owner-2' }] },
      { ...clinic, id: 'shop-2', is_active: false, owners: [{ id: 'other' }] },
      { ...clinic, id: 'shop-3', owners: [{ id: 'archive' }] }],
  });
  const { body } = await server(client).get('/shops').set('Authorization', 'test').expect(200);
  assert.deepEqual(body.data.map(r => r.id), ['other', 'owner-2']);
  assert.equal(body.data[0].onboarding_status, 'suspended');
  assert.equal(body.data[1].medical_name, 'Profile');
  const result = await medicalShopDirectory(client, 'east', true);
  assert.equal(result.rows.length, body.data.length);
  assert.equal(result.partial, false);
});

test('a real empty list, an outage and partial results are distinguishable', async () => {
  const list = (opts, clusters) => server(fixture(opts).client, clusters).get('/shops').set('Authorization', 'test');
  await list({ clinics: [] }).expect(200, { success: true, data: [], cluster_unreachable: false });
  for (const req of [list({}, []), list({ failed: ['clinics'] }), list({ failed: ['medical_profile', 'clinics'] })]) {
    const { body } = await req.expect(503);
    assert.equal(body.success, false);
    assert.doesNotMatch(body.error, /private diagnostic/);
  }
  for (const req of [list({ failed: ['medical_profile'] }), list({}, [{ cluster_id: 'east' }, { cluster_id: 'offline' }])]) {
    const { body } = await req.expect(200);
    assert.equal(body.cluster_unreachable, true);
    assert.equal(body.data.length, 1);
  }
});

test('POS shop actions resolve their own clinic and owner, and archive without removing Auth', async () => {
  const { client, calls } = fixture();
  const api = server(client);
  const { body } = await api.get('/shops/00000000-0000-4000-8000-000000000001/subscription').set('Authorization', 'test').expect(200);
  assert.equal(body.data.clinic_id, clinic.id);
  await api.get('/shops/unknown/subscription').set('Authorization', 'test').expect(404);
  const config = await api.get('/shops/00000000-0000-4000-8000-000000000001/build-config').set('Authorization', 'test').expect(200);
  assert.match(config.body.data.env_file, /VITE_MEDICAL_SHOP_ID=00000000-0000-4000-8000-000000000001/);
  await api.put('/shops/00000000-0000-4000-8000-000000000001').set('Authorization', 'test').send({ medical_name: 'Updated Pharmacy' }).expect(200);
  await api.patch('/shops/00000000-0000-4000-8000-000000000001/verify').set('Authorization', 'test').send({ verified: true }).expect(200);
  await api.patch('/shops/00000000-0000-4000-8000-000000000001/password').set('Authorization', 'test').send({ password: 'test-value' }).expect(200);
  await api.patch('/shops/00000000-0000-4000-8000-000000000001/subscription').set('Authorization', 'test').send({ status: 'active' }).expect(200);
  await api.delete('/shops/00000000-0000-4000-8000-000000000001').set('Authorization', 'test').expect(200);
  assert.deepEqual(calls.filter(c => c.table === 'manage_superadmin_medical_shop').map(c => c.body), [
    { p_owner_id: '00000000-0000-4000-8000-000000000001', p_action: 'edit', p_changes: { medical_name: 'Updated Pharmacy' } },
    { p_owner_id: '00000000-0000-4000-8000-000000000001', p_action: 'verify', p_changes: { verified: true } },
    { p_owner_id: '00000000-0000-4000-8000-000000000001', p_action: 'delete', p_changes: {} },
  ]);
  assert.equal(calls.find(c => c.table === 'clinic_subscriptions' && c.method === 'POST').body.clinic_id, clinic.id);
  assert.deepEqual(calls.filter(c => c.table === '00000000-0000-4000-8000-000000000001').map(c => c.method), ['PUT']);
  assert.ok(!calls.some(c => c.method === 'DELETE'));
});

test('cluster-scoped build and mutation routes stay on the selected cluster', async () => {
  const { client, calls } = fixture();
  const api = server(client, [{ cluster_id: 'offline' }, { cluster_id: 'east' }]);
  const { body } = await api.get('/shops/00000000-0000-4000-8000-000000000001/build-config?cluster_id=east').set('Authorization', 'test').expect(200);
  assert.deepEqual(body.data.shop, {
    cluster_id: 'east', backend_url: 'https://medical.invalid', onboarding_status: 'live', source: 'pos',
  });
  const reads = calls.length;
  await api.get('/shops/00000000-0000-4000-8000-000000000001/build-config?cluster_id=unknown').set('Authorization', 'test').expect(404);
  await api.patch('/shops/00000000-0000-4000-8000-000000000001/password?cluster_id=unknown').set('Authorization', 'test')
    .send({ password: 'test-value' }).expect(404);
  assert.equal(calls.length, reads);
});
