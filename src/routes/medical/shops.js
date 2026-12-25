const express = require('express');
const { schoolSupabaseAdmin } = require('../../config/supabase');
const { verifySuperAdminMiddleware } = require('../../middleware/verifySuperAdmin');
const { getClusterServiceClient } = require('../../utils/clusterClient');

const { medicalShopDirectory, readPosShop, isMissingTable } = require('../../utils/medicalShopDirectory');

const router = express.Router();

/**
 * Retry an async operation with exponential back-off.
 * Retries only on transient network errors (ETIMEDOUT, ECONNRESET, etc.).
 */
async function withRetry(fn, { retries = 3, baseDelayMs = 1000 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const isTransient =
        err.code === 'ETIMEDOUT' ||
        err.code === 'ECONNRESET' ||
        err.code === 'ECONNREFUSED' ||
        err.code === 'UND_ERR_CONNECT_TIMEOUT' ||
        err.type === 'system' ||
        (err.message && err.message.includes('ETIMEDOUT'));
      if (!isTransient || attempt === retries) throw err;
      const delay = baseDelayMs * Math.pow(2, attempt);
      console.warn(`[retry] attempt ${attempt + 1} failed (${err.code || err.message}), retrying in ${delay}ms…`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

async function findShopAndClient(req, { includePos = false } = {}) {
  const { id } = req.params;
  const requestedCluster = req.query.cluster_id;
  const { data: clusters, error } = await schoolSupabaseAdmin.from('clusters').select('cluster_id').eq('status', 'active');
  if (error) throw error;
  let failure;
  for (const { cluster_id } of clusters || []) {
    if (requestedCluster !== undefined && requestedCluster !== cluster_id) continue;
    try {
      const client = await getClusterServiceClient(cluster_id, 'medical');
      const { data, error } = await client.from('medical_profile').select('*').eq('id', id).maybeSingle();
      if (error && !isMissingTable(error)) throw error;
      if (data && !data.deleted_at && !Number(data._deleted)) return { shop: data, client, cluster_id };
      // The caller chooses whether POS-backed records support this operation.
      if (!data) {
        const shop = await readPosShop(client, cluster_id, id);
        if (shop) return includePos ? { shop, client, cluster_id } : { posOnly: true };
      }
    } catch (err) {
      failure = err;
    }
  }
  if (failure) throw new Error('Medical shop lookup unavailable');
  return { shop: null, client: null, cluster_id: null };
}

async function managePosShop(client, ownerId, action, changes = {}) {
  const { data, error } = await client.rpc('manage_superadmin_medical_shop', {
    p_owner_id: ownerId,
    p_action: action,
    p_changes: changes,
  });
  if (error) throw error;
  return data === true;
}

function missingProfile(res, posOnly) {
  if (posOnly) {
    return res.status(409).json({ success: false, error: 'This shop has no SuperAdmin onboarding profile.' });
  }
  return res.status(404).json({ success: false, error: 'Shop not found' });
}

router.get('/shops', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const { data: clusters, error } = await schoolSupabaseAdmin.from('clusters').select('cluster_id').eq('status', 'active');
    if (error) throw error;
    const results = await Promise.all((clusters || []).map(async ({ cluster_id }) => {
      try {
        const client = await getClusterServiceClient(cluster_id, 'medical');
        return await medicalShopDirectory(client, cluster_id);
      } catch (err) {
        console.error('Medical shop directory unavailable', cluster_id, err.code);
        return { rows: [], partial: true };
      }
    }));
    const allShops = results.flatMap(result => result.rows);
    const partial = results.some(result => result.partial);
    if (!results.length || (partial && !allShops.length)) {
      return res.status(503).json({ success: false, error: 'Medical shops are temporarily unavailable. Please retry.' });
    }
    allShops.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    return res.json({ success: true, data: allShops, cluster_unreachable: partial });
  } catch (error) {
    console.error('Failed to fetch medical shops', error.code);
    return res.status(503).json({ success: false, error: 'Medical shops are temporarily unavailable. Please retry.' });
  }
});

const SUBSCRIPTION_STATUSES = new Set([
  'created',
  'authenticated',
  'active',
  'paused',
  'cancelled',
  'expired',
  'trial',
  'pending',
]);

const BILLING_CYCLES = new Set(['monthly', 'annual']);
const MEDICAL_PLANS = new Set(['trial', 'basic', 'pro', 'custom']);

/** PostgREST: table missing from schema / not exposed to API. */
function isMissingUsersTableError(err) {
  if (!err) return false;
  const msg = String(err.message || err.details || '').toLowerCase();
  return (
    err.code === 'PGRST205' ||
    err.code === '42P01' ||
    msg.includes('could not find the table') ||
    msg.includes('relation') && msg.includes('users') && msg.includes('does not exist')
  );
}

/**
 * POS tenant row: `public.users.id` = auth user id, links to `clinics`.
 * Returns null when row missing or `users` table is not deployed on this project.
 */
async function getPosUserRow(client, shopId) {
  const { data, error } = await withRetry(
    () =>
      client.from('users').select('id, clinic_id, role').eq('id', shopId).maybeSingle(),
    { retries: 2, baseDelayMs: 1000 },
  );
  if (error) {
    if (isMissingUsersTableError(error)) {
      return { data: null, usersTableMissing: true, error: null };
    }
    return { data: null, usersTableMissing: false, error };
  }
  return { data, usersTableMissing: false, error: null };
}

async function getPosUserRowPatch(client, shopId) {
  const { data, error } = await withRetry(
    () => client.from('users').select('id, clinic_id').eq('id', shopId).maybeSingle(),
    { retries: 2, baseDelayMs: 1000 },
  );
  if (error) {
    if (isMissingUsersTableError(error)) {
      return { data: null, usersTableMissing: true, error: null };
    }
    return { data: null, usersTableMissing: false, error };
  }
  return { data, usersTableMissing: false, error: null };
}

/**
 * @route   GET /api/v1/medical/shops/:id/subscription
 * @desc    Subscription + clinic linkage for a shop (medical_profile.id = users.id)
 * @access  Private (SuperAdmin)
 */
router.get(
  '/shops/:id/subscription',
  verifySuperAdminMiddleware,
  async (req, res) => {
    try {
      const shopId = req.params.id;

      const { shop, client } = await findShopAndClient(req, { includePos: true });
      if (!shop) return res.status(404).json({ success: false, error: 'Shop not found' });

      const { data: userRow, usersTableMissing, error: userErr } = shop.source === 'pos'
        ? { data: { clinic_id: shop.clinic_id } }
        : await getPosUserRow(client, shopId);
      if (userErr) throw userErr;

      if (usersTableMissing) {
        return res.status(200).json({
          success: true,
          data: {
            linked: false,
            shop_user_id: shopId,
            message:
              'POS database is missing the public.users table (Medical POS Backend schema). ' +
              'Apply medical/Medical POS Backend/schema.sql (or expose users in Supabase) to link shops to clinics and subscriptions.',
          },
        });
      }

      if (!userRow?.clinic_id) {
        return res.status(200).json({
          success: true,
          data: {
            linked: false,
            shop_user_id: shopId,
            message:
              'No POS user/clinic linked yet. The shop owner must complete Medical POS signup or be provisioned so a users row exists.',
          },
        });
      }

      const clinicId = userRow.clinic_id;

      const [{ data: clinic, error: clinicErr }, { data: subscription, error: subErr }, plansResult, invoicesResult] =
        await Promise.all([
          withRetry(
            () =>
              client
                .from('clinics')
                .select('id, name, slug, plan, is_active, email, phone')
                .eq('id', clinicId)
                .maybeSingle(),
            { retries: 2, baseDelayMs: 1000 },
          ),
          withRetry(
            () =>
              client
                .from('clinic_subscriptions')
                .select('*')
                .eq('clinic_id', clinicId)
                .is('deleted_at', null).eq('_deleted', 0)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle(),
            { retries: 2, baseDelayMs: 1000 },
          ),
          withRetry(
            () =>
              client
                .from('subscription_plans')
                .select('*')
                .eq('is_active', true)
                .order('price_monthly', { ascending: true }),
            { retries: 2, baseDelayMs: 1000 },
          ),
          withRetry(
            () =>
              client
                .from('subscription_invoices')
                .select('id, amount, status, paid_at, created_at, razorpay_invoice_id, razorpay_payment_id')
                .eq('clinic_id', clinicId)
                .order('created_at', { ascending: false })
                .limit(50),
            { retries: 2, baseDelayMs: 1000 },
          ),
        ]);

      if (clinicErr) throw clinicErr;
      if (subErr) throw subErr;

      const plans = plansResult.error ? [] : plansResult.data || [];
      const invoices = invoicesResult.error ? [] : invoicesResult.data || [];
      if (plansResult.error) {
        console.warn('subscription_plans read failed (non-fatal):', plansResult.error.message);
      }
      if (invoicesResult.error) {
        console.warn('subscription_invoices read failed (non-fatal):', invoicesResult.error.message);
      }

      res.status(200).json({
        success: true,
        data: {
          linked: true,
          shop_user_id: shopId,
          clinic_id: clinicId,
          clinic: clinic || null,
          subscription: subscription || null,
          plans: plans || [],
          invoices: invoices || [],
        },
      });
    } catch (error) {
      console.error('Failed to fetch shop subscription', error.message);
      res.status(500).json({ success: false, error: error.message });
    }
  },
);

/**
 * @route   PATCH /api/v1/medical/shops/:id/subscription
 * @desc    Super-admin override for clinic subscription + optional clinic.plan sync
 * @access  Private (SuperAdmin)
 */
router.patch(
  '/shops/:id/subscription',
  verifySuperAdminMiddleware,
  async (req, res) => {
    try {
      const shopId = req.params.id;
      const {
        plan_name,
        status,
        billing_cycle,
        current_period_start,
        current_period_end,
        trial_end,
        cancelled_at,
        sync_clinic_plan = true,
      } = req.body || {};

      const { shop, client, posOnly } = await findShopAndClient(req, { includePos: true });
      if (!shop) return missingProfile(res, posOnly);

      const { data: userRow, usersTableMissing, error: userErr } = shop.source === 'pos'
        ? { data: { clinic_id: shop.clinic_id } }
        : await getPosUserRowPatch(client, shopId);
      if (userErr) throw userErr;
      if (usersTableMissing) {
        return res.status(400).json({
          success: false,
          error:
            'Cannot update subscription: public.users is not available on this Medical Supabase project. ' +
            'Deploy the Medical POS Backend schema so users.clinic_id can link shops to clinics.',
        });
      }
      if (!userRow?.clinic_id) {
        return res.status(400).json({
          success: false,
          error: 'No POS clinic linked to this shop user. Cannot update subscription.',
        });
      }

      const clinicId = userRow.clinic_id;

      const { data: existingSub, error: existingSubError } = await withRetry(
        () =>
          client
            .from('clinic_subscriptions')
            .select('*')
            .eq('clinic_id', clinicId)
            .is('deleted_at', null).eq('_deleted', 0)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle(),
        { retries: 2, baseDelayMs: 1000 },
      );

      if (existingSubError) throw existingSubError;

      if (status !== undefined && !SUBSCRIPTION_STATUSES.has(status)) {
        return res.status(400).json({
          success: false,
          error: `Invalid status. Allowed: ${[...SUBSCRIPTION_STATUSES].join(', ')}`,
        });
      }
      if (billing_cycle !== undefined && !BILLING_CYCLES.has(billing_cycle)) {
        return res.status(400).json({ success: false, error: 'billing_cycle must be monthly or annual' });
      }

      if (plan_name !== undefined && !MEDICAL_PLANS.has(plan_name) && plan_name !== existingSub?.plan_name) {
        const { data: planRow, error: pErr } = await client
          .from('subscription_plans')
          .select('name')
          .eq('name', plan_name)
          .maybeSingle();
        if (pErr) throw pErr;
        if (!planRow) {
          return res.status(400).json({ success: false, error: 'Unknown plan_name' });
        }
      }

      const updates = {};
      if (plan_name !== undefined) updates.plan_name = plan_name;
      if (status !== undefined) updates.status = status;
      if (billing_cycle !== undefined) updates.billing_cycle = billing_cycle;
      if (current_period_start !== undefined) updates.current_period_start = current_period_start;
      if (current_period_end !== undefined) updates.current_period_end = current_period_end;
      if (trial_end !== undefined) updates.trial_end = trial_end;
      if (cancelled_at !== undefined) updates.cancelled_at = cancelled_at;

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ success: false, error: 'No subscription fields to update' });
      }

      let subscriptionRow = existingSub;

      if (!existingSub) {
        const insertPayload = {
          clinic_id: clinicId,
          plan_name: plan_name || 'trial',
          status: status || 'trial',
          billing_cycle: billing_cycle || 'monthly',
          ...updates,
        };
        const { data: inserted, error: insErr } = await withRetry(
          () => client.from('clinic_subscriptions').insert(insertPayload).select().single(),
          { retries: 2, baseDelayMs: 1000 },
        );
        if (insErr) throw insErr;
        subscriptionRow = inserted;
      } else {
        const { data: updated, error: updErr } = await withRetry(
          () =>
            client.from('clinic_subscriptions').update(updates).eq('id', existingSub.id).select().single(),
          { retries: 2, baseDelayMs: 1000 },
        );
        if (updErr) throw updErr;
        subscriptionRow = updated;
      }

      if (sync_clinic_plan && MEDICAL_PLANS.has(plan_name)) {
        const { error: syncError } = await withRetry(
          () => client.from('clinics').update({ plan: plan_name }).eq('id', clinicId),
          { retries: 2, baseDelayMs: 1000 },
        );
        if (syncError) throw syncError;
      }

      res.status(200).json({
        success: true,
        data: {
          subscription: subscriptionRow,
        },
      });
    } catch (error) {
      console.error('Failed to update shop subscription', error.message);
      res.status(500).json({ success: false, error: error.message });
    }
  },
);

// The SuperAdmin form sends DD/MM/YYYY. Keep ISO input for existing API clients.
function parseTrialEnd(value) {
  if (value == null || value === '') return new Date(Date.now() + 30 * 86400000).toISOString();
  if (typeof value !== 'string') return null;
  const input = value.trim().replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$2-$1');
  const date = input.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}(?:T.+)?$/.test(input) || !Number.isFinite(Date.parse(input))) return null;
  if (new Date(date).toISOString().slice(0, 10) !== date) return null;
  return new Date(input).toISOString();
}

/**
 * @route   POST /api/v1/medical/shops
 * @desc    Create a new medical shop
 * @access  Private (SuperAdmin)
 */
router.post('/shops', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const required = [
      'medical_name', 'owner_name', 'email', 'gst_number', 'drug_license_number',
      'address_line_1', 'city', 'state', 'pincode', 'phone_number',
    ];
    if (required.some(key => typeof body[key] !== 'string' || !body[key].trim()) ||
        typeof body.password !== 'string' || !body.password) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    // Match Medical POS sign-in and registration before creating any Auth user.
    const email = body.email.trim().toLowerCase();
    const phone = body.phone_number.trim().replace(/[\s()-]/g, '');
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Enter a valid owner email address.' });
    }
    if (body.password.length < 8 || body.password.length > 128 || !body.password.trim()) {
      return res.status(400).json({ success: false, error: 'Use 8 to 128 characters for the owner password.' });
    }
    if (!/^\+?\d{10,15}$/.test(phone) || !/^\d{6}$/.test(body.pincode.trim())) {
      return res.status(400).json({ success: false, error: 'Enter a valid phone number and a six-digit pincode.' });
    }
    if (body.gst_number.trim().length !== 15 || body.drug_license_number.trim().length < 3) {
      return res.status(400).json({ success: false, error: 'Enter a 15-character GSTIN and a valid drug license number.' });
    }

    const trialEnd = parseTrialEnd(body.trial_ends_at);
    if (!trialEnd) {
      return res.status(400).json({ success: false, error: 'Enter a valid trial end date in DD/MM/YYYY format.' });
    }
    const plan = String(body.plan || 'trial').trim().toLowerCase();
    const amount = typeof body.amount_paid === 'number' || typeof body.amount_paid === 'string'
      ? Number(body.amount_paid) : body.amount_paid == null ? 0 : NaN;
    if (!MEDICAL_PLANS.has(plan) || !Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ success: false, error: 'Check the subscription plan and amount paid.' });
    }

    const { data: clusters, error: clusterErr } = await schoolSupabaseAdmin
      .from('clusters')
      .select('cluster_id, medical_count, max_schools, medical_backend_url')
      .eq('status', 'active');
    if (clusterErr) throw clusterErr;
    const available = clusters.filter(c => (c.medical_count || 0) < c.max_schools);
    if (!available.length) {
      return res.status(503).json({ success: false, error: 'All clusters at capacity. Add a new cluster before onboarding more medical shops.' });
    }
    available.sort((a, b) => (a.medical_count || 0) - (b.medical_count || 0));
    const assigned = available[0];
    const targetClient = await getClusterServiceClient(assigned.cluster_id, 'medical');
    const shop = {
      medical_name: body.medical_name.trim(),
      owner_name: body.owner_name.trim(),
      gst_number: body.gst_number.trim().toUpperCase(),
      drug_license_number: body.drug_license_number.trim(),
      address_line_1: body.address_line_1.trim(),
      address_line_2: body.address_line_2 || null,
      city: body.city.trim(),
      state: body.state.trim(),
      pincode: body.pincode.trim(),
      phone_number: phone,
      logo_url: body.logo_url || null,
      plan,
      amount_paid: amount,
      cluster_id: assigned.cluster_id,
      backend_url: assigned.medical_backend_url,
      razorpay_key_id: body.razorpay_key_id || null,
      razorpay_plan_id: body.razorpay_plan_id || null,
      trial_ends_at: trialEnd,
    };

    // Only provision an identity created by this request. Never attach an existing login.
    const { data: authData, error: authError } = await targetClient.auth.admin.createUser({
      email, password: body.password, email_confirm: true,
      user_metadata: { full_name: shop.owner_name },
    });
    if (authError || !authData?.user?.id) {
      const duplicate = ['email_exists', 'user_already_exists'].includes(authError?.code) ||
        authError?.status === 409 || /already|exists|registered/i.test(authError?.message || '');
      if (duplicate) return res.status(409).json({ success: false, error: 'An account with this email already exists' });
      if (authError?.status === 400 || authError?.status === 422) {
        return res.status(400).json({ success: false, error: 'Check the owner email and password.' });
      }
      return res.status(503).json({ success: false, error: 'The owner login service is unavailable.' });
    }

    const owner = authData.user;
    const { data, error } = await targetClient.rpc('provision_medical_shop_owner', {
      p_user_id: owner.id, p_email: owner.email || email, p_shop: shop,
    });
    if (error) {
      // PostgreSQL/PostgREST rejected the transaction. A lost response, however,
      // could mean it committed, so never delete the login on a network error.
      if (/^(?:22...|23...|42...|P0001|PGRST20[0-5])$/.test(error.code)) {
        const cleanup = await targetClient.auth.admin.deleteUser(owner.id).catch(() => ({ error: true }));
        if (cleanup.error) console.error('[medical] Owner cleanup failed', owner.id);
      } else {
        console.error('[medical] Check provisioning outcome for owner', owner.id);
      }
      console.error('[medical] Owner provisioning failed', assigned.cluster_id, error.code);
      const conflict = error.code === '23505';
      return res.status(conflict ? 409 : 503).json({
        success: false,
        error: conflict ? 'Medical shop or owner already exists' : 'Could not confirm medical shop and owner setup. Check the shop list before retrying.',
      });
    }
    if (data?.id !== owner.id || data.role !== 'OWNER' || !data.clinic_id) {
      return res.status(503).json({ success: false, error: 'Could not confirm medical shop and owner setup' });
    }

    // The shop has committed. A registry refresh can reconcile a stale count.
    try {
      const { error: countError } = await schoolSupabaseAdmin.from('clusters')
        .update({ medical_count: (assigned.medical_count || 0) + 1 })
        .eq('cluster_id', assigned.cluster_id);
      if (countError) throw countError;
    } catch (err) {
      console.warn('[medical] Cluster count refresh needed', assigned.cluster_id);
    }

    return res.status(201).json({ success: true, data });
  } catch (error) {
    console.error('Failed to create medical shop', error.code);
    return res.status(503).json({ success: false, error: 'Could not confirm medical shop and owner setup' });
  }
});

/**
 * @route   PUT /api/v1/medical/shops/:id
 * @desc    Update a medical shop's profile fields
 * @access  Private (SuperAdmin)
 */
router.put('/shops/:id', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const allowedFields = [
      'medical_name', 'owner_name', 'gst_number', 'drug_license_number',
      'address_line_1', 'address_line_2', 'city', 'state', 'pincode',
      'phone_number', 'logo_url', 'plan', 'amount_paid',
    ];

    const updates = {};
    for (const key of allowedFields) {
      if (req.body[key] !== undefined) {
        updates[key] = req.body[key];
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, error: 'No valid fields to update' });
    }

    const { shop, client, posOnly } = await findShopAndClient(req, { includePos: true });
    if (!shop) return missingProfile(res, posOnly);
    if (shop.source === 'pos') {
      if (!await managePosShop(client, id, 'edit', updates)) return missingProfile(res, false);
      const updated = await readPosShop(client, shop.cluster_id, id);
      return res.json({ success: true, data: updated });
    }

    const { data: profileData, error: profileError } = await withRetry(
      () =>
        client
          .from('medical_profile')
          .update(updates)
          .eq('id', id)
          .select()
          .single(),
      { retries: 2, baseDelayMs: 1000 },
    );

    if (profileError) throw profileError;

    // Sync to 'clinics' table if linked
    try {
      const { data: userRow } = await client
        .from('users')
        .select('clinic_id')
        .eq('id', id)
        .maybeSingle();

      if (userRow?.clinic_id) {
        const clinicUpdates = {};
        if (updates.medical_name) clinicUpdates.name = updates.medical_name;
        if (updates.address_line_1) clinicUpdates.address = updates.address_line_1;
        if (updates.phone_number) clinicUpdates.phone = updates.phone_number;
        if (updates.gst_number) clinicUpdates.gstin = updates.gst_number;
        if (updates.drug_license_number) clinicUpdates.drug_licence_number = updates.drug_license_number;
        if (updates.logo_url) clinicUpdates.logo_url = updates.logo_url;

        if (Object.keys(clinicUpdates).length > 0) {
          await client.from('clinics').update(clinicUpdates).eq('id', userRow.clinic_id);
        }
      }
    } catch (syncErr) {
      console.warn('[sync] Failed to sync profile updates to clinics table:', syncErr.message);
    }

    res.status(200).json({ success: true, data: profileData });
  } catch (error) {
    console.error('Failed to update medical shop', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * @route   PATCH /api/v1/medical/shops/:id/password
 * @desc    Change a medical shop owner's login password
 * @access  Private (SuperAdmin)
 */
router.patch('/shops/:id/password', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { password } = req.body;

    if (typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
    }

    const { shop, client, posOnly } = await findShopAndClient(req, { includePos: true });
    if (!shop) return missingProfile(res, posOnly);

    const { error } = await withRetry(
      () => client.auth.admin.updateUserById(id, { password }),
      { retries: 2, baseDelayMs: 1000 },
    );

    if (error) throw error;

    res.status(200).json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Failed to update shop password', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * @route   PATCH /api/v1/medical/shops/:id/verify
 * @desc    Toggle verified status for a medical shop
 * @access  Private (SuperAdmin)
 */
router.patch('/shops/:id/verify', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { verified } = req.body;

    if (typeof verified !== 'boolean') {
      return res.status(400).json({ success: false, error: 'verified must be a boolean' });
    }

    const { shop, client, posOnly } = await findShopAndClient(req, { includePos: true });
    if (!shop) return missingProfile(res, posOnly);
    if (shop.source === 'pos') {
      if (!await managePosShop(client, id, 'verify', { verified })) return missingProfile(res, false);
      return res.json({ success: true, data: { ...shop, verified } });
    }


    const { data, error } = await withRetry(
      () =>
        client
          .from('medical_profile')
          .update({ verified })
          .eq('id', id)
          .select()
          .single(),
      { retries: 2, baseDelayMs: 1000 },
    );

    if (error) throw error;

    res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('Failed to update shop verification', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * @route   DELETE /api/v1/medical/shops/:id
 * @desc    Archive a POS shop or remove an unlinked legacy profile
 * @access  Private (SuperAdmin)
 */
router.delete('/shops/:id', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const { shop, client, cluster_id, posOnly } = await findShopAndClient(req, { includePos: true });
    if (!shop) return missingProfile(res, posOnly);

    const archived = await managePosShop(client, id, 'delete');
    if (!archived) {
      if (shop.source === 'pos') return missingProfile(res, false);
      // An unlinked legacy profile has its own login and no POS history.
      const { error: authError } = await client.auth.admin.deleteUser(id, true);
      if (authError) throw authError;
      const { error: profileError } = await client.from('medical_profile').delete().eq('id', id);
      if (profileError) throw profileError;
    }

    try {
      const { rows, partial } = await medicalShopDirectory(client, cluster_id, true);
      if (!partial) {
        await schoolSupabaseAdmin.from('clusters').update({ medical_count: rows.length }).eq('cluster_id', cluster_id);
      }
    } catch (countError) {
      console.warn('[medical] Cluster count refresh needed', cluster_id, countError.code);
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Failed to delete medical shop', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * @route   PATCH /api/v1/medical/shops/:id/onboarding-status
 * @desc    Update the onboarding status of a medical shop
 * @access  Private (SuperAdmin)
 */
router.patch('/shops/:id/onboarding-status', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const validStatuses = ['pending_build', 'app_delivered', 'live', 'suspended'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid onboarding status' });
    }

    const setObj = { onboarding_status: status };
    if (status === 'live') {
      setObj.onboarding_completed_at = new Date().toISOString();
    }

    const { shop, client, posOnly } = await findShopAndClient(req);
    if (!shop) return missingProfile(res, posOnly);

    const { data: updated, error } = await client
      .from('medical_profile')
      .update(setObj)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    console.error('Error updating medical onboarding status:', err);
    return res.status(500).json({ success: false, error: 'Failed to update onboarding status' });
  }
});

/**
 * @route   GET /api/v1/medical/shops/:id/build-config
 * @desc    Get the build configuration for a medical shop
 * @access  Private (SuperAdmin)
 */
router.get('/shops/:id/build-config', verifySuperAdminMiddleware, async (req, res) => {
  try {
    const { shop, cluster_id } = await findShopAndClient(req, { includePos: true });
    if (!shop) {
      return res.status(404).json({ success: false, error: 'Shop not found' });
    }

    const { data: cluster, error: clusterErr } = await schoolSupabaseAdmin
      .from('clusters')
      .select('*')
      .eq('cluster_id', cluster_id)
      .single();

    if (clusterErr || !cluster) {
      return res.status(404).json({ success: false, error: 'Assigned cluster not found' });
    }

    const env_file = `VITE_MEDICAL_SHOP_ID=${shop.id}
VITE_SHOP_NAME="${shop.medical_name}"
VITE_API_URL=${cluster.medical_backend_url}
VITE_SUPABASE_URL=${cluster.medical_supabase_url}
VITE_SUPABASE_ANON_KEY=${cluster.medical_anon_key}
VITE_RAZORPAY_KEY_ID=${shop.razorpay_key_id || ''}
`;

    const sanitizedShopName = shop.medical_name.toLowerCase().replace(/[^a-z0-9]/g, '');

    const tauri_config_changes = {
      productName: shop.medical_name,
      identifier: `com.nexsyrus.medicpos.${sanitizedShopName}`,
      version: "1.0.0"
    };

    const setup_commands = [
      "npm install",
      "npm run tauri build"
    ];

    const subscription_info = {
      razorpay_plan_id: shop.razorpay_plan_id || null,
      subscription_status: shop.subscription_status || 'trial',
      trial_ends_at: shop.trial_ends_at || null
    };

    return res.status(200).json({
      success: true,
      data: {
        env_file,
        tauri_config_changes,
        setup_commands,
        subscription_info,
        shop: {
          cluster_id,
          backend_url: cluster.medical_backend_url,
          onboarding_status: shop.onboarding_status || 'pending_build',
          source: shop.source === 'pos' ? 'pos' : 'profile',
        },
      }
    });
  } catch (err) {
    console.error('Error generating medical build config:', err);
    res.status(500).json({ success: false, error: 'Failed to generate build config' });
  }
});

module.exports = router;
