// SuperAdmin profiles are keyed by the owner's Auth ID. POS signup creates a
// clinic and an OWNER user without necessarily creating a medical_profile.
const ownerLink = 'owners:users!users_clinic_id_fkey!inner';
const summaryColumns = `id,${ownerLink}(id)`;
const detailColumns = `
  id,name,owner_name,address,phone,gstin,drug_licence_number,logo_url,
  created_at,is_active,plan,trial_ends_at,verified,superadmin_address_line_2,superadmin_amount_paid,
  superadmin_city,superadmin_state,superadmin_pincode,
  ${ownerLink}(id,full_name,phone),
  stores!stores_clinic_id_fkey(city,state,pincode,address,phone),
  subscriptions:clinic_subscriptions!clinic_subscriptions_clinic_id_fkey(status,trial_end)
`;

function clinicQuery(client, countOnly, options) {
  const query = client.from('clinics').select(countOnly ? summaryColumns : detailColumns, options)
    .or('business_type.eq.MEDICAL,business_type.is.null')
    .is('deleted_at', null).eq('_deleted', 0)
    .eq('owners.role', 'OWNER').is('owners.deleted_at', null).eq('owners._deleted', 0)
    .order('created_at', { referencedTable: 'owners' }).order('id', { referencedTable: 'owners' });
  if (countOnly) return query;
  return query
    .is('stores.deleted_at', null).eq('stores._deleted', 0)
    .order('created_at', { referencedTable: 'stores' }).order('id', { referencedTable: 'stores' })
    .limit(1, { referencedTable: 'stores' })
    .is('subscriptions.deleted_at', null).eq('subscriptions._deleted', 0)
    .order('created_at', { referencedTable: 'subscriptions', ascending: false })
    .order('id', { referencedTable: 'subscriptions' }).limit(1, { referencedTable: 'subscriptions' });
}

function posShop(clinic, clusterId) {
  const owner = clinic.owners[0];
  const store = clinic.stores[0];
  const subscription = clinic.subscriptions[0];
  return {
    id: owner.id, clinic_id: clinic.id, cluster_id: clusterId, source: 'pos',
    medical_name: clinic.name,
    owner_name: clinic.owner_name || owner.full_name,
    phone_number: clinic.phone || store?.phone || owner.phone || '',
    address_line_1: clinic.address || store?.address || '',
    address_line_2: clinic.superadmin_address_line_2, amount_paid: clinic.superadmin_amount_paid,
    verified: clinic.verified === true,
    city: store?.city ?? clinic.superadmin_city ?? '',
    state: store?.state ?? clinic.superadmin_state ?? '',
    pincode: store?.pincode ?? clinic.superadmin_pincode ?? '',
    gst_number: clinic.gstin, drug_license_number: clinic.drug_licence_number,
    logo_url: clinic.logo_url, created_at: clinic.created_at, plan: clinic.plan,
    onboarding_status: clinic.is_active === false ? 'suspended' : 'live',
    subscription_status: subscription?.status || (clinic.plan === 'trial' ? 'trial' : null),
    trial_ends_at: subscription?.trial_end || clinic.trial_ends_at,
  };
}

async function readPages(query, signal) {
  const rows = [];
  let total;
  do {
    const { data, error, count } = await query(rows.length ? {} : { count: 'exact' })
      .order('id').range(rows.length, rows.length + 499).abortSignal(signal);
    if (error) throw error;
    if (total === undefined) total = count;
    if (total == null || !data || (!data.length && rows.length < total)) {
      throw new Error('Incomplete medical shop directory');
    }
    rows.push(...data);
  } while (rows.length < total);
  return rows;
}

function isMissingTable(error) {
  return ['42P01', 'PGRST205'].includes(error?.code);
}

async function medicalShopDirectory(client, clusterId, countOnly = false) {
  const signal = AbortSignal.timeout(12000);
  const [profiles, clinics] = await Promise.allSettled([
    readPages(opts => client.from('medical_profile').select('*', opts), signal),
    readPages(opts => clinicQuery(client, countOnly, opts), signal),
  ]);
  // A cluster can predate either directory. Never report an outage as zero shops.
  if (profiles.status === 'rejected' && clinics.status === 'rejected') throw clinics.reason;
  const partial = clinics.status === 'rejected' || (profiles.status === 'rejected' && !isMissingTable(profiles.reason));
  if (partial) console.warn('Incomplete medical shop directory', clusterId, clinics.reason?.code || profiles.reason?.code);
  const rows = (profiles.value || []).filter(p => !p.deleted_at && !Number(p._deleted))
    .map(p => ({ ...p, cluster_id: clusterId, source: 'profile' }));
  // A soft-deleted profile must not reappear through its POS login.
  const profileIds = new Set((profiles.value || []).map(p => p.id));
  for (const clinic of clinics.value || []) {
    if (!clinic.owners.length || profileIds.has(clinic.id) ||
        clinic.owners.some(owner => profileIds.has(owner.id))) continue;
    rows.push(countOnly ? { id: clinic.owners[0].id } : posShop(clinic, clusterId));
  }
  return { rows, partial };
}

async function readPosShop(client, clusterId, ownerId) {
  const { data, error } = await clinicQuery(client, false, {})
    .eq('owners.id', ownerId).abortSignal(AbortSignal.timeout(12000)).maybeSingle();
  if (error && !isMissingTable(error)) throw error;
  return data ? posShop(data, clusterId) : null;
}

module.exports = { medicalShopDirectory, readPosShop, isMissingTable };
