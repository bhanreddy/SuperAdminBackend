const { getClusterServiceClient } = require('./clusterClient');
const { billingPages } = require('./billingPages');
const { BillingError } = require('./billingDocument');

function missingMedicalProfileTable(error) {
  return error?.code === '42P01' || error?.code === 'PGRST205';
}

function medicalFeePaise(fee) {
  if (fee === null) return null;
  const amount = Math.round(fee * 100);
  if (fee !== amount / 100 || amount > 999999999999 || (amount > 0 && amount < 100)) {
    throw new BillingError('VALIDATION_ERROR', 'Enter zero or a monthly fee of at least ₹1, with up to two decimal places.');
  }
  return amount;
}

async function discoverMedicalBillingClients(clusterId, signal) {
  const client = await getClusterServiceClient(clusterId, 'medical', signal);
  const [profiles, clinics, owners] = await Promise.allSettled([
    billingPages(opts => client.from('medical_profile').select(
      'id,medical_name,owner_name,address_line_1,address_line_2,city,state,pincode,subscription_status,onboarding_status,created_at', opts
    ), 'id', signal),
    billingPages(opts => client.from('clinics').select('id,name,address,is_active,created_at', opts)
      .is('deleted_at', null), 'id', signal),
    billingPages(opts => client.from('users').select('id,clinic_id,full_name', opts).eq('role', 'OWNER')
      .eq('is_active', true).is('deleted_at', null).not('clinic_id', 'is', null), 'id', signal),
  ]);
  const shops = profiles.value || [];
  const profilesById = new Set(shops.map(shop => shop.id));
  const representedClinicIds = new Set((owners.value || []).filter(owner => profilesById.has(owner.id))
    .map(owner => owner.clinic_id));
  const ownerByClinic = new Map((owners.value || []).map(owner => [owner.clinic_id, owner]));
  // Without the owner mapping we cannot safely merge two sets of identities.
  const standalone = shops.length && !owners.value ? [] : (clinics.value || []);
  const clients = [
    ...shops.map(shop => ({
      id: String(shop.id), kind: 'medical', cluster_id: clusterId,
      name: shop.medical_name || 'Medical shop ' + shop.id, code: shop.owner_name || null,
      address: [shop.address_line_1, shop.address_line_2, shop.city, shop.state, shop.pincode].filter(Boolean).join(', ') || null,
      is_active: !['cancelled', 'expired'].includes(shop.subscription_status)
        && shop.onboarding_status !== 'suspended',
      created_at: shop.created_at,
    })),
    ...standalone.filter(clinic => !representedClinicIds.has(clinic.id) && !profilesById.has(clinic.id)).map(clinic => ({
      id: String(clinic.id), kind: 'medical', cluster_id: clusterId,
      name: clinic.name || 'Medical shop ' + clinic.id, code: ownerByClinic.get(clinic.id)?.full_name || null,
      address: clinic.address, is_active: clinic.is_active, created_at: clinic.created_at,
    })),
  ];
  const partial = (profiles.status === 'rejected' && !missingMedicalProfileTable(profiles.reason))
    || clinics.status === 'rejected' || owners.status === 'rejected';
  return { clients, partial };
}

async function syncMedicalMonthlyFee(clusterId, clientId, feePaise) {
  const client = await getClusterServiceClient(clusterId, 'medical');
  const { data: profile, error: profileError } = await client.from('medical_profile')
    .select('id').eq('id', clientId).maybeSingle();
  if (profileError && !missingMedicalProfileTable(profileError)) throw profileError;

  let clinicId = clientId;
  if (profile) {
    const { data: owner, error: ownerError } = await client.from('users').select('clinic_id')
      .eq('id', clientId).eq('role', 'OWNER').eq('is_active', true).is('deleted_at', null).maybeSingle();
    if (ownerError) throw ownerError;
    if (!owner?.clinic_id) {
      if (feePaise === null) return;
      throw new BillingError('CLINIC_NOT_LINKED', 'Link this shop to its Medical POS clinic before setting a monthly fee.', 409);
    }
    clinicId = owner.clinic_id;
  }

  const { data: clinic, error: clinicError } = await client.from('clinics').select('id')
    .eq('id', clinicId).is('deleted_at', null).maybeSingle();
  if (clinicError) throw clinicError;
  if (!clinic) throw new BillingError('CLINIC_NOT_LINKED', 'The Medical POS clinic could not be found.', 409);

  const pricing = client.from('clinic_subscription_pricing');
  const { error } = feePaise === null
    ? await pricing.delete().eq('clinic_id', clinic.id)
    : await pricing.upsert({ clinic_id: clinic.id, monthly_fee_paise: feePaise }, { onConflict: 'clinic_id' });
  if (error) throw error;
}

module.exports = { discoverMedicalBillingClients, medicalFeePaise, syncMedicalMonthlyFee };
