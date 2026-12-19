const { schoolSupabaseAdmin } = require('../config/supabase');
const { getClusterServiceClient } = require('./clusterClient');
const { discoverMedicalBillingClients } = require('./medicalBilling');
const { billingPages } = require('./billingPages');

async function schools(cluster_id, signal, id) {
  const client = await getClusterServiceClient(cluster_id, 'school', signal);
  const [rows, settings] = await Promise.all([
    billingPages(opts => {
      const query = client.from('schools').select('id,name,code,address,is_active,created_at', opts);
      return id ? query.eq('id', id) : query;
    }, 'id', signal),
    id ? [] : billingPages(opts => client.from('saas_subscriptions').select('*', opts), 'school_id', signal)
      .catch(error => ['42P01', 'PGRST205'].includes(error.code) ? [] : null),
  ]);
  const byId = new Map((settings || []).map(row => [String(row.school_id), row]));
  return {
    clients: rows.map(school => ({
      ...school, id: String(school.id), name: school.name || 'School ' + school.id, kind: 'school', cluster_id,
      runtime_subscription: byId.get(String(school.id)) || null,
    })),
    subscriptions_unavailable: settings === null,
  };
}

// Share one deadline across the registry and every vertical. Keep completed
// rosters even when an optional subscription read times out.
async function discoverBillingClients() {
  const signal = AbortSignal.timeout(15000);
  const clusters = await billingPages(opts => schoolSupabaseAdmin.from('clusters')
    .select('cluster_id', opts).eq('status', 'active'), 'cluster_id', signal);
  const results = await Promise.allSettled(clusters.flatMap(({ cluster_id }) => [
    schools(cluster_id, signal),
    discoverMedicalBillingClients(cluster_id, signal),
  ]));
  return {
    clients: results.flatMap(result => result.value?.clients || []),
    cluster_unreachable: !clusters.length || results.some(result => result.status === 'rejected' || result.value.partial),
    subscriptions_unavailable: results.some(result => result.value?.subscriptions_unavailable),
  };
}

// Re-read only the selected active cluster and vertical. The stored name and
// code come from the same directory as Billing, never from a submitted label.
async function resolveBillingClient({ kind, cluster_id, id }) {
  const signal = AbortSignal.timeout(15000);
  const { data, error } = await schoolSupabaseAdmin.from('clusters').select('cluster_id')
    .eq('cluster_id', cluster_id).eq('status', 'active').abortSignal(signal).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const roster = kind === 'school'
    ? await schools(cluster_id, signal, id)
    : await discoverMedicalBillingClients(cluster_id, signal);
  const match = roster.clients.find(client => client.id === id);
  if (!match && roster.partial) throw new Error('Incomplete client directory');
  return match;
}

module.exports = { discoverBillingClients, resolveBillingClient };
