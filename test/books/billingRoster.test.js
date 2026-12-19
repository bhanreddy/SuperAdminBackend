const test = require('node:test');
const assert = require('node:assert/strict');
const { billingPages } = require('../../src/utils/billingPages');

const tables = {
  clusters: [{ cluster_id: 'a' }, { cluster_id: 'b' }],
  schools: [{ id: 1, name: 'First' }, { id: 2, name: 'Second' }, { id: 3, name: 'Last' }],
  saas_subscriptions: [{ school_id: 1 }, { school_id: 2 }, { school_id: 3, monthly_fee: 23 }],
  medical_profile: [{ id: 'profile', medical_name: 'Linked shop' }],
  users: [{ id: 'profile', clinic_id: 'linked' }],
  clinics: [{ id: 'linked' }, { id: 'orphan', name: 'Unassigned' }, { id: 'other', is_active: false }],
};
function database(data) {
  return { from: table => ({
    select() { return this; }, eq() { return this; }, is() { return this; },
    not() { return this; }, order() { return this; }, range(start) { this.start = start; return this; },
    async abortSignal() {
      const rows = data[table];
      if (!rows) return { error: { code: 'TIMEOUT' } };
      // Simulate an API cap smaller than the requested range.
      return { data: rows.slice(this.start, this.start + 2), count: rows.length };
    },
  }) };
}
function mock(name, exports) {
  const file = require.resolve(name);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
mock('../../src/config/supabase', { schoolSupabaseAdmin: database(tables) });
mock('../../src/utils/clusterClient', {
  async getClusterServiceClient(cluster, kind) {
    if (cluster === 'b' && kind === 'medical') throw Error('Offline');
    return database(cluster === 'b' ? { ...tables, saas_subscriptions: null } : tables);
  },
});
const { discoverBillingClients } = require('../../src/utils/billingRoster');

test('client and fee pages are complete, duplicate shop links collapse, ownerless and inactive clinics remain', async () => {
  const roster = await discoverBillingClients();
  assert.equal(roster.cluster_unreachable, true);
  assert.equal(roster.subscriptions_unavailable, true);
  assert.deepEqual(roster.clients.filter(row => row.kind === 'medical').map(row => row.id), ['profile', 'orphan', 'other']);
  const schools = roster.clients.filter(row => row.kind === 'school');
  assert.equal(schools.length, 6);
  assert.equal(schools[2].runtime_subscription.monthly_fee, 23);
  assert.equal(schools[5].runtime_subscription, null);
});

test('incomplete page results fail visibly and zero records complete normally', async () => {
  await assert.rejects(billingPages(() => ({
    order() { return this; }, range() { return this; }, abortSignal() { return { data: [], count: 3 }; },
  }), 'id'), /Incomplete/);
  assert.deepEqual(await billingPages(() => database({ schools: [] }).from('schools'), 'id'), []);
});
