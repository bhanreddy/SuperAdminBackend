/**
 * NexSyrus Client Billing — SaaS subscription invoicing (GST tax invoice + non-GST receipt).
 *
 * Mounted at /api/super-admin/billing (behind verifySuperAdminMiddleware).
 *
 * Data model (STEP-0 audit): there is no central `clients` table — clients live
 * in per-cluster DBs across two verticals. Per the chosen "free-text snapshot
 * only" model, every document freezes its own client snapshot at issue time;
 * `client_id`/`client_kind`/`client_cluster_id` are optional, informational only.
 *
 * Document numbers come exclusively from `billing_document_counters` inside a
 * single row-locked transaction — the frontend never supplies or guesses one.
 */

const express = require('express');
const sql = require('../../config/db');
const { sendResponse, sendError } = require('../../utils/apiResponse');
const { verifySuperAdminMiddleware } = require('../../middleware/verifySuperAdmin');
const { schoolSupabaseAdmin } = require('../../config/supabase');
const { getClusterServiceClient } = require('../../utils/clusterClient');
const { discoverMedicalBillingClients, medicalFeePaise, syncMedicalMonthlyFee } = require('../../utils/medicalBilling');
const {
  BillingError,
  computeFinancialYear,
  isValidGstin,
  formatDocumentNumber,
  normaliseLineItems,
  computeTaxBreakup,
  renderDocumentHtml,
} = require('../../utils/billingDocument');

const router = express.Router();
router.use(verifySuperAdminMiddleware);

async function syncSchoolSubscription(clusterId, schoolId, subscription) {
  const schoolClient = await getClusterServiceClient(clusterId, 'school');
  const { error } = await schoolClient.from('saas_subscriptions').upsert({
    school_id: Number(schoolId),
    plan_name: subscription.plan_name,
    billing_cycle: subscription.billing_cycle,
    subscription_status: subscription.subscription_status,
    monthly_fee: subscription.monthly_fee,
    current_period_start: subscription.current_period_start,
    current_period_end: subscription.current_period_end,
    next_due_date: subscription.next_due_date,
    amount_due: subscription.amount_due,
    currency: subscription.currency || 'INR',
    reminder_enabled: subscription.reminder_enabled,
    reminder_message: subscription.reminder_message,
    last_paid_at: subscription.last_paid_at,
    updated_by: subscription.updated_by,
    updated_at: subscription.updated_at || new Date().toISOString(),
  }, { onConflict: 'school_id' });
  if (error) throw error;

  const { error: bannerError } = await schoolClient.from('schools').update({
    payment_banner_enabled: subscription.reminder_enabled,
    payment_banner_reason: subscription.reminder_message,
  }).eq('id', schoolId);
  if (bannerError) throw bannerError;
}

async function syncSchoolReceipt(document, config) {
  if (document.document_type !== 'receipt' || document.client_kind !== 'school'
      || !document.client_cluster_id || !document.client_id) return false;
  const schoolClient = await getClusterServiceClient(document.client_cluster_id, 'school');
  const payload = {
    ...document,
    supplier_legal_name: config.supplier_legal_name,
    supplier_address: config.supplier_address,
    supplier_logo_url: config.supplier_logo_url,
    currency: 'INR',
  };
  const { error } = await schoolClient.from('saas_subscription_receipts').upsert({
    id: document.id,
    school_id: Number(document.client_id),
    document_number: document.document_number,
    financial_year: document.financial_year,
    total_amount: document.total_amount,
    status: document.status,
    document_payload: payload,
    issued_at: document.issued_at,
    created_at: document.created_at,
    synced_at: new Date().toISOString(),
  }, { onConflict: 'id' });
  if (error) throw error;
  return true;
}

async function syncSchoolReceiptCancellation(document) {
  if (document.document_type !== 'receipt' || document.client_kind !== 'school'
      || !document.client_cluster_id || !document.client_id) return false;
  const schoolClient = await getClusterServiceClient(document.client_cluster_id, 'school');
  const { error } = await schoolClient.from('saas_subscription_receipts').update({
    status: 'cancelled',
    synced_at: new Date().toISOString(),
  }).eq('id', document.id).eq('school_id', document.client_id);
  if (error) throw error;
  return true;
}

async function discoverBillingClients() {
  const { data: clusters, error } = await schoolSupabaseAdmin
    .from('clusters').select('cluster_id').eq('status', 'active');
  if (error) throw error;
  const timeout = (promise, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), 2500)),
  ]);
  const results = await Promise.allSettled((clusters || []).flatMap(({ cluster_id }) => [
    (async () => {
      const client = await getClusterServiceClient(cluster_id, 'school');
      const { data, error: schoolError } = await client
        .from('schools').select('id,name,code,address,is_active,created_at');
      if (schoolError) throw schoolError;
      const { data: subscriptions, error: subscriptionError } = await client
        .from('saas_subscriptions').select('*');
      if (subscriptionError && subscriptionError.code !== '42P01') {
        console.warn(`[billing] cluster ${cluster_id} subscription read failed:`, subscriptionError.message);
      }
      const subscriptionBySchool = new Map(
        (subscriptions || []).map((subscription) => [String(subscription.school_id), subscription])
      );
      return (data || []).map((school) => ({
        id: String(school.id), kind: 'school', cluster_id,
        name: school.name, code: school.code, address: school.address,
        is_active: school.is_active, created_at: school.created_at,
        runtime_subscription: subscriptionBySchool.get(String(school.id)) || null,
      }));
    })(),
    discoverMedicalBillingClients(cluster_id),
  ].map((promise, index) => timeout(promise, index % 2 === 0 ? 'School cluster' : 'Medical cluster'))));
  const clients = results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
  return { clients, cluster_unreachable: results.some((result) => result.status === 'rejected') };
}

// Live tenant roster plus founder-owned subscription settings.
router.get('/clients', async (_req, res) => {
  try {
    const { clients: discovered, cluster_unreachable } = await discoverBillingClients();
    const settings = await sql`SELECT * FROM billing_clients`;
    const byKey = new Map(settings.map((row) => [`${row.client_kind}:${row.client_cluster_id}:${row.client_external_id}`, row]));
    const clients = discovered.map((client) => {
      const centralSetting = byKey.get(`${client.kind}:${client.cluster_id}:${client.id}`);
      // The cluster row is the runtime source of truth: SchoolIMS updates it
      // after a successful PhonePe payment without calling this local API.
      const setting = client.runtime_subscription || centralSetting;
      return {
        id: client.id,
        kind: client.kind,
        cluster_id: client.cluster_id,
        name: client.name,
        code: client.code,
        address: client.address,
        is_active: client.is_active,
        created_at: client.created_at,
        monthly_fee: setting?.monthly_fee ?? null,
        payment_link: centralSetting?.payment_link ?? null,
        plan_name: setting?.plan_name ?? (client.kind === 'medical' ? 'Medical POS' : 'NexSyrus School ERP'),
        billing_cycle: setting?.billing_cycle ?? 'monthly',
        subscription_status: setting?.subscription_status ?? 'active',
        current_period_start: setting?.current_period_start ?? null,
        current_period_end: setting?.current_period_end ?? null,
        next_due_date: setting?.next_due_date ?? null,
        amount_due: setting?.amount_due ?? 0,
        currency: setting?.currency ?? 'INR',
        reminder_enabled: setting?.reminder_enabled ?? false,
        reminder_message: setting?.reminder_message ?? null,
        last_paid_at: setting?.last_paid_at ?? null,
        subscription_updated_at: setting?.updated_at ?? null,
      };
    }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return sendResponse(res, 200, { data: clients, cluster_unreachable });
  } catch (err) {
    return failBilling(res, err, 'GET /clients');
  }
});

router.put('/clients/:kind/:clusterId/:clientId', async (req, res) => {
  try {
    const kind = req.params.kind;
    if (!['school', 'medical'].includes(kind)) return sendError(res, 400, 'VALIDATION_ERROR', 'Unsupported client kind');
    const monthlyFee = req.body?.monthly_fee === null || req.body?.monthly_fee === ''
      ? null : Number(req.body?.monthly_fee);
    if (monthlyFee !== null && (!Number.isFinite(monthlyFee) || monthlyFee < 0)) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'monthly_fee must be zero or a positive number');
    }
    const feePaise = kind === 'medical' ? medicalFeePaise(monthlyFee) : null;
    const paymentLink = req.body?.payment_link ? String(req.body.payment_link).trim() : null;
    if (paymentLink && !/^https:\/\//i.test(paymentLink)) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'payment_link must be a secure https URL');
    }
    const planName = String(req.body?.plan_name || (kind === 'medical' ? 'Medical POS' : 'NexSyrus School ERP')).trim().slice(0, 120);
    const billingCycle = String(req.body?.billing_cycle || 'monthly');
    const subscriptionStatus = String(req.body?.subscription_status || 'active');
    if (!['monthly', 'quarterly', 'annual', 'custom'].includes(billingCycle)) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Unsupported billing cycle');
    }
    if (!['trial', 'active', 'past_due', 'paused', 'cancelled'].includes(subscriptionStatus)) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Unsupported subscription status');
    }
    const amountDue = req.body?.amount_due === null || req.body?.amount_due === ''
      ? 0 : Number(req.body?.amount_due ?? monthlyFee ?? 0);
    if (!Number.isFinite(amountDue) || amountDue < 0) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'amount_due must be zero or a positive number');
    }
    const reminderEnabled = Boolean(req.body?.reminder_enabled);
    const reminderMessage = req.body?.reminder_message ? String(req.body.reminder_message).trim() : null;
    if (reminderMessage && reminderMessage.length > 280) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'reminder_message must be 280 characters or fewer');
    }
    const dateOrNull = (value, field) => {
      if (!value) return null;
      const text = String(value).slice(0, 10);
      const parsed = new Date(`${text}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
        throw new BillingError('VALIDATION_ERROR', `${field} must use YYYY-MM-DD format`);
      }
      return text;
    };
    const createdBy = req.superAdmin?.id || null;
    const saveSubscription = (db) => db`
      INSERT INTO billing_clients
        (client_kind, client_cluster_id, client_external_id, monthly_fee, payment_link,
         plan_name, billing_cycle, subscription_status, current_period_start,
         current_period_end, next_due_date, amount_due, reminder_enabled,
         reminder_message, updated_by)
      VALUES (${kind}, ${req.params.clusterId}, ${req.params.clientId}, ${monthlyFee}, ${paymentLink},
              ${planName}, ${billingCycle}, ${subscriptionStatus}, ${dateOrNull(req.body?.current_period_start, 'current_period_start')},
              ${dateOrNull(req.body?.current_period_end, 'current_period_end')}, ${dateOrNull(req.body?.next_due_date, 'next_due_date')}, ${amountDue},
              ${reminderEnabled}, ${reminderMessage}, ${createdBy})
      ON CONFLICT (client_kind, client_cluster_id, client_external_id) DO UPDATE SET
        monthly_fee = EXCLUDED.monthly_fee, payment_link = EXCLUDED.payment_link,
        plan_name = EXCLUDED.plan_name, billing_cycle = EXCLUDED.billing_cycle,
        subscription_status = EXCLUDED.subscription_status,
        current_period_start = EXCLUDED.current_period_start,
        current_period_end = EXCLUDED.current_period_end,
        next_due_date = EXCLUDED.next_due_date, amount_due = EXCLUDED.amount_due,
        reminder_enabled = EXCLUDED.reminder_enabled,
        reminder_message = EXCLUDED.reminder_message,
        updated_by = EXCLUDED.updated_by, updated_at = now()
      RETURNING *
    `;
    // Hold the client's settings row lock while copying the fee so parallel saves reach POS in order.
    const [row] = kind === 'medical' ? await sql.begin(async (tx) => {
      const saved = await saveSubscription(tx);
      try {
        await syncMedicalMonthlyFee(req.params.clusterId, req.params.clientId, feePaise);
      } catch (error) {
        if (error instanceof BillingError) throw error;
        console.error('[billing] medical monthly fee sync failed:', error.message);
        throw new BillingError('CLUSTER_SYNC_FAILED', 'Could not save the monthly fee to Medical POS. Please retry.', 502);
      }
      return saved;
    }) : await saveSubscription(sql);
    // SuperAdmin is commonly run locally, so it writes directly to the target
    // cluster. SchoolIMS never needs this API to be online at runtime.
    if (kind === 'school') {
      try {
        await syncSchoolSubscription(req.params.clusterId, req.params.clientId, row);
      } catch (syncError) {
        console.error('[billing] school subscription sync failed:', syncError?.message || syncError);
        return sendError(res, 502, 'CLUSTER_SYNC_FAILED',
          'Subscription was saved centrally but could not be copied to the school database. Apply the SchoolIMS billing migration and save again.');
      }
    }
    return sendResponse(res, 200, row);
  } catch (err) {
    return failBilling(res, err, 'PUT /clients/:clusterId/:clientId');
  }
});

router.post('/clients/:kind/:clusterId/:clientId/send-payment-link', async (req, res) => {
  try {
    if (req.params.kind !== 'school') {
      return sendError(res, 400, 'MESSAGING_UNAVAILABLE', 'Medical shop messaging is not connected to the SchoolIMS messenger');
    }
    const [setting] = await sql`
      SELECT monthly_fee, payment_link FROM billing_clients
      WHERE client_kind = ${req.params.kind} AND client_cluster_id = ${req.params.clusterId}
        AND client_external_id = ${req.params.clientId}
    `;
    const link = String(req.body?.payment_link || setting?.payment_link || '').trim();
    if (!/^https:\/\//i.test(link)) return sendError(res, 400, 'VALIDATION_ERROR', 'Save or enter a secure payment link first');

    const schoolClient = await getClusterServiceClient(req.params.clusterId, 'school');
    const schoolId = req.params.clientId;
    const { data: adminRole } = await schoolClient.from('roles').select('id').eq('school_id', schoolId).eq('code', 'admin').maybeSingle();
    if (!adminRole) return sendError(res, 404, 'ADMIN_NOT_FOUND', 'This school has no admin role');
    const { data: adminAssignments } = await schoolClient.from('user_roles').select('user_id').eq('school_id', schoolId).eq('role_id', adminRole.id).limit(1);
    const adminId = adminAssignments?.[0]?.user_id;
    if (!adminId) return sendError(res, 404, 'ADMIN_NOT_FOUND', 'This school has no assigned admin');
    let { data: supportUser } = await schoolClient.from('users').select('id').eq('school_id', schoolId).eq('is_support_bot', true).is('deleted_at', null).maybeSingle();
    if (!supportUser) {
      const { data: genders } = await schoolClient.from('genders').select('id').limit(1);
      if (!genders?.[0]) return sendError(res, 409, 'SUPPORT_NOT_INITIALISED', 'This school has no gender seed row required for the support identity');
      const { data: supportPerson, error: personError } = await schoolClient.from('persons').insert({
        first_name: 'Nexsyrus', last_name: 'Support', display_name: 'Nexsyrus Support',
        gender_id: genders[0].id, school_id: Number(schoolId),
      }).select('id').single();
      if (personError) throw personError;
      const { data: createdSupport, error: supportError } = await schoolClient.from('users').insert({
        person_id: supportPerson.id, school_id: Number(schoolId), account_status: 'active', is_support_bot: true,
      }).select('id').single();
      if (supportError) {
        // A concurrent school-side request may have created the unique support user.
        const { data: raced } = await schoolClient.from('users').select('id').eq('school_id', schoolId).eq('is_support_bot', true).is('deleted_at', null).maybeSingle();
        if (!raced) throw supportError;
        supportUser = raced;
      } else supportUser = createdSupport;
    }
    const [low, high] = [String(adminId), String(supportUser.id)].sort();
    let { data: conversation } = await schoolClient.from('message_conversations').select('id')
      .eq('school_id', schoolId).eq('participant_low_user_id', low).eq('participant_high_user_id', high)
      .eq('pair_type', 'support').is('deleted_at', null).maybeSingle();
    if (!conversation) {
      const { data: created, error: createError } = await schoolClient.from('message_conversations')
        .insert({ school_id: Number(schoolId), pair_type: 'support', participant_low_user_id: low, participant_high_user_id: high })
        .select('id').single();
      if (createError) throw createError;
      conversation = created;
      const { error: participantError } = await schoolClient.from('message_participants').insert([
        { conversation_id: conversation.id, school_id: Number(schoolId), user_id: supportUser.id },
        { conversation_id: conversation.id, school_id: Number(schoolId), user_id: adminId },
      ]);
      if (participantError) throw participantError;
    }
    const feeText = setting?.monthly_fee == null ? '' : ` Monthly subscription: ₹${Number(setting.monthly_fee).toLocaleString('en-IN')}.`;
    const body = String(req.body?.message || `Your NexSyrus subscription payment is due.${feeText} Pay securely: ${link}`).trim();
    const { data: message, error: messageError } = await schoolClient.from('messages')
      .insert({ conversation_id: conversation.id, school_id: Number(schoolId), sender_user_id: supportUser.id, body })
      .select('*').single();
    if (messageError) throw messageError;
    await schoolClient.from('support_message_notification_outbox').insert({
      message_id: message.id, conversation_id: conversation.id, school_id: Number(schoolId),
      target_user_id: adminId, preview: body.slice(0, 120),
    });
    return sendResponse(res, 201, { conversation_id: conversation.id, message });
  } catch (err) {
    return failBilling(res, err, 'POST /clients/:clusterId/:clientId/send-payment-link');
  }
});

// ─── Typed error mapping (no bare catch — always log + return a stable code) ──
function failBilling(res, err, context) {
  if (err instanceof BillingError) {
    console.error(`[billing] ${context} :: ${err.code} :: ${err.message}`);
    return sendError(res, err.httpStatus, err.code, err.message);
  }
  // Postgres lock/serialization failures surface as specific SQLSTATEs.
  const pgCode = err && err.code;
  if (pgCode === '55P03' || pgCode === '40001' || pgCode === '40P01') {
    console.error(`[billing] ${context} :: COUNTER_LOCK_FAILED :: pg=${pgCode} :: ${err.message}`);
    return sendError(res, 409, 'COUNTER_LOCK_FAILED', 'Could not acquire the document counter lock — please retry');
  }
  if (pgCode === '23505') {
    console.error(`[billing] ${context} :: DUPLICATE_DOCUMENT_NUMBER :: ${err.message}`);
    return sendError(res, 409, 'DUPLICATE_DOCUMENT_NUMBER', 'A document with this number already exists — please retry');
  }
  if (pgCode === '23514' || pgCode === '22P02') return sendError(res, 422, 'FINANCE_VALIDATION', err.message);
  // 42P01 undefined_table / 42703 undefined_column — migration not applied yet.
  if (pgCode === '42P01' || pgCode === '42703') {
    console.error(`[billing] ${context} :: NOT_MIGRATED :: pg=${pgCode} :: ${err.message}`);
    return sendError(res, 503, 'NOT_MIGRATED', 'Billing tables are missing — apply migrations 05_billing.sql through 11_subscription_portal.sql to the central database');
  }
  console.error(`[billing] ${context} :: INTERNAL :: ${err && err.stack ? err.stack : err}`);
  return sendError(res, 500, 'INTERNAL', 'Unexpected billing failure');
}

// ─── Config helpers ──────────────────────────────────────────────────────────
async function loadConfig(executor = sql) {
  const [row] = await executor`SELECT * FROM billing_config WHERE id = 1`;
  if (!row) {
    throw new BillingError('CONFIG_MISSING', 'Billing config row is missing — run migration 05_billing.sql', 500);
  }
  return row;
}

function requireSupplierIdentity(config) {
  if (!config.supplier_gstin || !config.supplier_state_code) {
    throw new BillingError(
      'CONFIG_MISSING',
      'Supplier GSTIN and state code must be set in billing config before issuing documents',
      400,
    );
  }
}

/**
 * Validate the issue/preview payload and derive every computed field. Pure (no
 * DB) apart from the config passed in. Returns the full row-shaped object ready
 * for insert, minus the document_number / id which the transaction assigns.
 */
function buildDocumentDraft(body, config) {
  const documentType = body && body.document_type;
  if (documentType !== 'tax_invoice' && documentType !== 'receipt') {
    throw new BillingError('VALIDATION_ERROR', "document_type must be 'tax_invoice' or 'receipt'");
  }

  const client = (body && body.client) || {};
  const clientLegalName = String(client.legal_name ?? '').trim();
  const clientBillingAddress = String(client.billing_address ?? '').trim();
  if (!clientLegalName) throw new BillingError('VALIDATION_ERROR', 'client.legal_name is required');
  if (!clientBillingAddress) throw new BillingError('VALIDATION_ERROR', 'client.billing_address is required');

  const { lineItems, taxableValue } = normaliseLineItems(body.line_items, {
    defaultSacCode: config.default_sac_code,
  });

  let clientGstin = client.gstin ? String(client.gstin).trim().toUpperCase() : null;
  let clientStateCode = client.state_code ? String(client.state_code).trim() : null;
  let placeOfSupply;
  let gstRate;

  if (documentType === 'tax_invoice') {
    if (!clientGstin) {
      throw new BillingError('GSTIN_REQUIRED', 'A client GSTIN is required for a tax invoice', 422);
    }
    if (!isValidGstin(clientGstin)) {
      // Never silently fall back to receipt mode.
      throw new BillingError('GSTIN_INVALID', 'The client GSTIN failed format validation', 422);
    }
    clientStateCode = clientGstin.slice(0, 2);
    placeOfSupply = String(body.place_of_supply_state_code ?? clientStateCode).trim();
    gstRate = body.gst_rate != null ? Number(body.gst_rate) : Number(config.default_gst_rate);
    if (!Number.isFinite(gstRate) || gstRate < 0) {
      throw new BillingError('VALIDATION_ERROR', 'A valid gst_rate (or billing_config.default_gst_rate) is required');
    }
  } else {
    // Receipt: no GST. Place of supply still satisfies the NOT NULL column.
    if (clientGstin && !isValidGstin(clientGstin)) clientGstin = null; // optional + lenient on receipts
    if (clientGstin) clientStateCode = clientGstin.slice(0, 2);
    placeOfSupply = String(
      body.place_of_supply_state_code ?? clientStateCode ?? config.supplier_state_code,
    ).trim();
    gstRate = null;
  }

  const tax = computeTaxBreakup({
    documentType,
    taxableValue,
    gstRate,
    supplierStateCode: config.supplier_state_code,
    placeOfSupplyStateCode: placeOfSupply,
  });

  return {
    settles_invoice_id: documentType === 'receipt' ? body.settles_invoice_id || null : null,
    document_type: documentType,
    client_id: client.id || null,
    client_kind: client.kind === 'school' || client.kind === 'medical' ? client.kind : null,
    client_cluster_id: client.cluster_id || null,
    client_legal_name: clientLegalName,
    client_gstin: clientGstin,
    client_billing_address: clientBillingAddress,
    client_state_code: clientStateCode,
    supplier_gstin: config.supplier_gstin,
    supplier_state_code: config.supplier_state_code,
    place_of_supply_state_code: placeOfSupply,
    line_items: lineItems,
    taxable_value: taxableValue,
    gst_rate: gstRate,
    ...tax,
  };
}

// ─── GET /config — supplier + defaults (drives the frontend form) ────────────
router.get('/config', async (req, res) => {
  try {
    const config = await loadConfig();
    return sendResponse(res, 200, config);
  } catch (err) {
    return failBilling(res, err, 'GET /config');
  }
});

// ─── PUT /config — update supplier identity / defaults ───────────────────────
router.put('/config', async (req, res) => {
  try {
    const b = req.body || {};
    const [row] = await sql`
      UPDATE billing_config SET
        supplier_legal_name = ${b.supplier_legal_name ?? null},
        supplier_gstin      = ${b.supplier_gstin ? String(b.supplier_gstin).trim().toUpperCase() : null},
        supplier_state_code = ${b.supplier_state_code ?? null},
        supplier_address    = ${b.supplier_address ?? null},
        supplier_logo_url   = ${b.supplier_logo_url ?? null},
        invoice_prefix      = COALESCE(${b.invoice_prefix ?? null}, invoice_prefix),
        default_gst_rate    = COALESCE(${b.default_gst_rate ?? null}, default_gst_rate),
        default_sac_code    = ${b.default_sac_code ?? null},
        updated_at          = now()
      WHERE id = 1
      RETURNING *
    `;
    return sendResponse(res, 200, row);
  } catch (err) {
    return failBilling(res, err, 'PUT /config');
  }
});

// ─── POST /documents/preview — compute totals without consuming a number ─────
router.post('/documents/preview', async (req, res) => {
  try {
    const config = await loadConfig();
    requireSupplierIdentity(config);
    const draft = buildDocumentDraft(req.body, config);
    return sendResponse(res, 200, {
      document_type: draft.document_type,
      line_items: draft.line_items,
      taxable_value: draft.taxable_value,
      cgst_rate: draft.cgst_rate,
      cgst_amount: draft.cgst_amount,
      sgst_rate: draft.sgst_rate,
      sgst_amount: draft.sgst_amount,
      igst_rate: draft.igst_rate,
      igst_amount: draft.igst_amount,
      total_amount: draft.total_amount,
      place_of_supply_state_code: draft.place_of_supply_state_code,
    });
  } catch (err) {
    return failBilling(res, err, 'POST /documents/preview');
  }
});

// ─── POST /documents/issue — number + persist + render, in one transaction ───
router.post('/documents/issue', async (req, res) => {
  try {
    const config = await loadConfig();
    requireSupplierIdentity(config);
    const draft = buildDocumentDraft(req.body, config);

    const issuedAt = new Date();
    const { fyFull, fyShort } = computeFinancialYear(issuedAt);
    const createdBy = req.superAdmin && req.superAdmin.id ? req.superAdmin.id : null;

    const inserted = await sql.begin(async (tx) => {
      // Ensure the counter row exists for this (FY, type) before locking it.
      await tx`
        INSERT INTO billing_document_counters (financial_year, document_type, last_number)
        VALUES (${fyFull}, ${draft.document_type}, 0)
        ON CONFLICT (financial_year, document_type) DO NOTHING
      `;
      // Row-level lock — serialises concurrent issuers for this counter.
      await tx`
        SELECT last_number FROM billing_document_counters
        WHERE financial_year = ${fyFull} AND document_type = ${draft.document_type}
        FOR UPDATE
      `;
      const [{ last_number: sequence }] = await tx`
        UPDATE billing_document_counters
        SET last_number = last_number + 1
        WHERE financial_year = ${fyFull} AND document_type = ${draft.document_type}
        RETURNING last_number
      `;

      const documentNumber = formatDocumentNumber({
        prefix: config.invoice_prefix || 'NEX',
        fyShort,
        documentType: draft.document_type,
        sequence,
      });

      // Pre-generate the id so pdf_url is set at INSERT time — the immutability
      // trigger forbids post-issue UPDATEs to an issued row.
      const [{ id }] = await tx`SELECT gen_random_uuid() AS id`;
      const pdfUrl = `/api/super-admin/billing/documents/${id}/document.html`;

      const [row] = await tx`
        INSERT INTO billing_documents (
          id, document_number, document_type, financial_year, settles_invoice_id,
          client_id, client_kind, client_cluster_id,
          client_legal_name, client_gstin, client_billing_address, client_state_code,
          supplier_gstin, supplier_state_code, place_of_supply_state_code,
          line_items, taxable_value,
          cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
          total_amount, status, pdf_url, issued_at, created_by
        ) VALUES (
          ${id}, ${documentNumber}, ${draft.document_type}, ${fyFull}, ${draft.settles_invoice_id},
          ${draft.client_id}, ${draft.client_kind}, ${draft.client_cluster_id},
          ${draft.client_legal_name}, ${draft.client_gstin}, ${draft.client_billing_address}, ${draft.client_state_code},
          ${draft.supplier_gstin}, ${draft.supplier_state_code}, ${draft.place_of_supply_state_code},
          ${tx.json(draft.line_items)}, ${draft.taxable_value},
          ${draft.cgst_rate}, ${draft.cgst_amount}, ${draft.sgst_rate}, ${draft.sgst_amount}, ${draft.igst_rate}, ${draft.igst_amount},
          ${draft.total_amount}, 'issued', ${pdfUrl}, ${issuedAt.toISOString()}, ${createdBy}
        )
        RETURNING *
      `;
      return row;
    });

    let portalSynced = false;
    let portalSyncWarning = null;
    try {
      portalSynced = await syncSchoolReceipt(inserted, config);
    } catch (syncError) {
      portalSyncWarning = 'The receipt was issued, but it could not be copied to the school portal. Apply the SchoolIMS billing migration, then contact support before issuing another receipt.';
      console.error('[billing] issued receipt cluster sync failed:', syncError?.message || syncError);
    }
    return sendResponse(res, 201, {
      ...inserted,
      portal_synced: portalSynced,
      ...(portalSyncWarning ? { portal_sync_warning: portalSyncWarning } : {}),
    });
  } catch (err) {
    return failBilling(res, err, 'POST /documents/issue');
  }
});

// Receipts can settle an existing client invoice without recognizing revenue twice.
router.get('/invoices/outstanding', async (req, res) => {
  try {
    const name = String(req.query.customer || '').trim();
    const rows = await sql`
      SELECT b.*, b.total_amount-COALESCE(p.paid,0) AS outstanding_amount
      FROM billing_documents b
      LEFT JOIN (SELECT settles_invoice_id,sum(total_amount) paid FROM billing_documents WHERE status='issued' GROUP BY settles_invoice_id) p ON p.settles_invoice_id=b.id
      WHERE b.status='issued' AND b.document_type='tax_invoice'
        AND b.client_legal_name=${name} AND b.total_amount>COALESCE(p.paid,0)
      ORDER BY b.issued_at DESC LIMIT 100`;
    return sendResponse(res, 200, rows);
  } catch (err) { return failBilling(res, err, 'GET /invoices/outstanding'); }
});

// ─── GET /documents — paginated + filterable list ────────────────────────────
router.get('/documents', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.page_size, 10) || 25));
    const offset = (page - 1) * pageSize;

    const fy = req.query.financial_year ? String(req.query.financial_year) : null;
    const docType = req.query.document_type ? String(req.query.document_type) : null;
    const status = req.query.status ? String(req.query.status) : null;
    const clientId = req.query.client_id ? String(req.query.client_id) : null;

    const rows = await sql`
      SELECT id, document_number, document_type, financial_year,
             client_id, client_legal_name, client_gstin,
             taxable_value, total_amount, status, pdf_url, issued_at, created_at
      FROM billing_documents
      WHERE (${fy}::text IS NULL OR financial_year = ${fy})
        AND (${docType}::text IS NULL OR document_type = ${docType})
        AND (${status}::text IS NULL OR status = ${status})
        AND (${clientId}::text IS NULL OR client_id = ${clientId}::text)
      ORDER BY created_at DESC
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    const [{ count }] = await sql`
      SELECT count(*)::int AS count FROM billing_documents
      WHERE (${fy}::text IS NULL OR financial_year = ${fy})
        AND (${docType}::text IS NULL OR document_type = ${docType})
        AND (${status}::text IS NULL OR status = ${status})
        AND (${clientId}::text IS NULL OR client_id = ${clientId}::text)
    `;
    return sendResponse(res, 200, { data: rows, page, page_size: pageSize, total: count });
  } catch (err) {
    return failBilling(res, err, 'GET /documents');
  }
});

// ─── GET /documents/:id — full detail ────────────────────────────────────────
router.get('/documents/:id', async (req, res) => {
  try {
    const [row] = await sql`SELECT * FROM billing_documents WHERE id = ${req.params.id}::uuid`;
    if (!row) return sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'No billing document with that id');
    return sendResponse(res, 200, row);
  } catch (err) {
    return failBilling(res, err, 'GET /documents/:id');
  }
});

// ─── POST /documents/:id/cancel — status -> cancelled (never delete) ─────────
router.post('/documents/:id/cancel', async (req, res) => {
  try {
    const [existing] = await sql`SELECT * FROM billing_documents WHERE id = ${req.params.id}::uuid`;
    if (!existing) return sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'No billing document with that id');
    if (existing.status === 'cancelled') {
      return sendError(res, 409, 'ALREADY_CANCELLED', 'This document is already cancelled');
    }
    const [row] = await sql`
      UPDATE billing_documents SET status = 'cancelled'
      WHERE id = ${req.params.id}::uuid
      RETURNING *
    `;
    let portalSyncWarning = null;
    try {
      await syncSchoolReceiptCancellation(row);
    } catch (syncError) {
      portalSyncWarning = 'The document was cancelled centrally, but the school portal could not be updated.';
      console.error('[billing] cancelled receipt cluster sync failed:', syncError?.message || syncError);
    }
    return sendResponse(res, 200, {
      ...row,
      ...(portalSyncWarning ? { portal_sync_warning: portalSyncWarning } : {}),
    });
  } catch (err) {
    return failBilling(res, err, 'POST /documents/:id/cancel');
  }
});

// ─── GET /documents/:id/document.html — print-ready artifact (the "pdf_url") ──
router.get('/documents/:id/document.html', async (req, res) => {
  try {
    const [row] = await sql`SELECT * FROM billing_documents WHERE id = ${req.params.id}::uuid`;
    if (!row) return sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'No billing document with that id');
    const config = await loadConfig();
    let html;
    try {
      html = renderDocumentHtml({
        ...row,
        supplier_legal_name: config.supplier_legal_name,
        supplier_address: config.supplier_address,
        supplier_logo_url: config.supplier_logo_url,
      });
    } catch (renderErr) {
      console.error(`[billing] document.html :: PDF_RENDER_FAILED :: ${renderErr && renderErr.stack ? renderErr.stack : renderErr}`);
      return sendError(res, 500, 'PDF_RENDER_FAILED', 'Failed to render the billing document');
    }
    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  } catch (err) {
    return failBilling(res, err, 'GET /documents/:id/document.html');
  }
});

module.exports = router;
