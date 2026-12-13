const { getClusterServiceClient } = require('./clusterClient');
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

async function discoverMedicalBillingClients(clusterId) {
  const client = await getClusterServiceClient(clusterId, 'medical');
  const [profiles, clinics, owners] = await Promise.all([
    client.from('medical_profile').select(
      'id,medical_name,owner_name,address_line_1,address_line_2,city,state,pincode,subscription_status,onboarding_status,created_at'
    ),
    client.from('clinics').select('id,name,address,is_active,created_at').is('deleted_at', null),
    client.from('users').select('id,clinic_id,full_name').eq('role', 'OWNER')
      .eq('is_active', true).is('deleted_at', null).not('clinic_id', 'is', null).order('id'),
  ]);
  if (profiles.error && !missingMedicalProfileTable(profiles.error)) throw profiles.error;
  if (clinics.error) throw clinics.error;
  if (owners.error) throw owners.error;

  const shops = profiles.data || [];
  const profilesById = new Set(shops.map(shop => shop.id));
  const representedClinicIds = new Set(owners.data.filter(owner => profilesById.has(owner.id))
    .map(owner => owner.clinic_id));
  const ownerByClinic = new Map(owners.data.map(owner => [owner.clinic_id, owner]));

  return [
    ...shops.map(shop => ({
      id: String(shop.id), kind: 'medical', cluster_id: clusterId,
      name: shop.medical_name, code: shop.owner_name || null,
      address: [shop.address_line_1, shop.address_line_2, shop.city, shop.state, shop.pincode].filter(Boolean).join(', ') || null,
      is_active: !['cancelled', 'expired'].includes(shop.subscription_status)
        && shop.onboarding_status !== 'suspended',
      created_at: shop.created_at,
    })),
    ...clinics.data.filter(clinic => ownerByClinic.has(clinic.id) && !representedClinicIds.has(clinic.id)).map(clinic => ({
      id: String(clinic.id), kind: 'medical', cluster_id: clusterId,
      name: clinic.name, code: ownerByClinic.get(clinic.id).full_name || null,
      address: clinic.address, is_active: clinic.is_active, created_at: clinic.created_at,
    })),
  ];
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
