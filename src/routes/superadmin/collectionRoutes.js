const express = require('express');
const { requireCrmWrite, requireFinanceApproval } = require('../../middleware/crmAccess');

const statuses = ['PENDING', 'APPROVED', 'REJECTED'];
const uuid = value => typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);
const clientKey = ({ kind, id, cluster_id }) => ['school', 'medical'].includes(kind)
  && [id, cluster_id].every(value => typeof value === 'string' && value.trim() && value.length <= 200);
const invalid = (res, error) => res.status(400).json({ error });

function collectionRoutes(sql, resolveBillingClient) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    try {
      const { period = 'ALL', status = 'ALL', business_unit_id, client_kind, client_id, client_cluster_id } = req.query;
      const page = Number(req.query.page ?? 0), pageSize = Number(req.query.pageSize ?? 50);
      if (!Number.isSafeInteger(page) || page < 0 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100
          || !['ALL', ...statuses].includes(status) || !['ALL', 'THIS_MONTH', 'LAST_MONTH', 'THIS_YEAR'].includes(period)) {
        return invalid(res, 'Invalid period, status or page.');
      }
      let where = sql`TRUE`;
      if (business_unit_id && business_unit_id !== 'ALL') {
        if (!uuid(business_unit_id)) return invalid(res, 'Invalid business unit.');
        where = sql`${where} AND c.business_unit_id = ${business_unit_id}`;
      }
      if (client_kind != null || client_id != null || client_cluster_id != null) {
        if (!clientKey({ kind: client_kind, id: client_id, cluster_id: client_cluster_id })) return invalid(res, 'Incomplete client selection.');
        where = sql`${where} AND c.client_kind = ${client_kind} AND c.client_cluster_id = ${client_cluster_id} AND c.client_id = ${client_id}`;
      }

      const search = String(req.query.q || '').trim().toLowerCase();
      if (search) {
        where = sql`${where} AND strpos(lower(concat_ws(' ', c.client_name, c.client_code, c.client_cluster_id,
          bu.name, bu.code, c.notes, c.payment_mode, c.receipt_number)), ${search}) > 0`;
      }
      // Collections are filtered by the recorded billing period, in Indian time.
      const now = new Date(Date.now() + 330 * 60000);
      if (period === 'LAST_MONTH') now.setUTCMonth(now.getUTCMonth() - 1, 1);
      if (period !== 'ALL') where = sql`${where} AND c.year = ${now.getUTCFullYear()}`;
      if (period === 'LAST_MONTH' || period === 'THIS_MONTH') where = sql`${where} AND c.month = ${now.getUTCMonth() + 1}`;

      // Issued receipts already record payments in Billing. Read them in place
      // so they appear in history without creating another ledger entry.
      const source = sql`FROM (
        SELECT id, business_unit_id, amount, month, year, payment_mode, status, notes,
          created_by_founder_id, approved_by_founder_id, rejection_reason, created_at,
          client_kind, client_cluster_id, client_id, client_name, client_code, NULL::text AS receipt_number
        FROM collections
        UNION ALL
        SELECT id, NULL, total_amount,
          extract(month FROM issued_at AT TIME ZONE 'Asia/Kolkata')::int,
          extract(year FROM issued_at AT TIME ZONE 'Asia/Kolkata')::int,
          NULL, 'APPROVED', NULL, NULL, NULL, NULL, issued_at,
          client_kind, client_cluster_id, client_id::text, client_legal_name, NULL, document_number
        FROM billing_documents
        WHERE document_type = 'receipt' AND status = 'issued' AND issued_at IS NOT NULL
      ) c LEFT JOIN business_units bu ON c.business_unit_id = bu.id WHERE ${where}`;
      const filter = status === 'ALL' ? sql`` : sql`AND c.status = ${status}`;
      const rows = await sql`
        SELECT c.*, bu.name AS business_unit_name, bu.code AS business_unit_code
        ${source} ${filter} ORDER BY c.created_at DESC, c.id DESC, c.receipt_number LIMIT ${pageSize} OFFSET ${page * pageSize}`;
      // Status cards describe the whole filtered ledger, independent of the
      // visible page and which status card is selected.
      const groups = await sql`SELECT c.status, count(*)::int AS count, sum(c.amount) AS amount ${source} GROUP BY c.status`;
      const summary = Object.fromEntries(statuses.map(key => {
        const group = groups.find(row => row.status === key);
        return [key, { count: group?.count || 0, amount: Number(group?.amount || 0) }];
      }));
      const total = status === 'ALL' ? groups.reduce((sum, group) => sum + group.count, 0) : summary[status].count;
      return res.json({ rows: rows.map(row => ({
        ...row, business_units: row.business_unit_name ? { name: row.business_unit_name, code: row.business_unit_code } : null,
      })), total, summary });
    } catch (err) {
      console.error('Error listing collections:', err);
      return res.status(500).json({ error: 'Failed to list collections.' });
    }
  });

  router.post('/', requireCrmWrite, async (req, res) => {
    try {
      const { business_unit_id: unit = null, client, amount, month, year, payment_mode, request_id = null } = req.body || {};
      if (req.body?.notes != null && typeof req.body.notes !== 'string') return invalid(res, 'Notes must be text.');
      const notes = req.body?.notes?.trim() || null;
      if ((!unit && !client) || (unit != null && !uuid(unit)) || (client != null && !clientKey(client))) {
        return invalid(res, 'Choose a client or business unit.');
      }
      if (!['number', 'string'].includes(typeof amount) || !/^\d{1,10}(\.\d{1,2})?$/.test(String(amount)) || Number(amount) <= 0) {
        return invalid(res, 'Enter a positive amount with up to two decimal places.');
      }
      if (![month, year].every(value => ['number', 'string'].includes(typeof value))
          || !/^(0?[1-9]|1[0-2])$/.test(String(month)) || !/^[2-9]\d{3}$/.test(String(year))
          || !['CASH', 'UPI', 'BANK', 'CHEQUE', 'OTHER'].includes(payment_mode)
          || (request_id !== null && !uuid(request_id)) || notes?.length > 500) {
        return invalid(res, 'Check the month, year, payment method and notes.');
      }
      if (unit) {
        const [bu] = await sql`SELECT id FROM business_units WHERE id = ${unit}`;
        if (!bu) return invalid(res, 'This business unit no longer exists. Refresh and try again.');
      }
      let snapshot;
      if (client) {
        try {
          snapshot = await resolveBillingClient(client);
        } catch {
          return res.status(503).json({ error: 'Could not verify this client. Retry when the cluster is available.' });
        }
        if (!snapshot) return invalid(res, 'This client is no longer listed. Refresh and select a client again.');
      }

      // The optional UUID is stable across retries of the same form submission.
      // Use the primary key to avoid duplicate payments after a lost response.
      const actor = req.superAdmin.founderId || null;
      const [saved] = await sql`
        INSERT INTO collections (id, business_unit_id, amount, month, year, payment_mode, status,
          created_by_founder_id, notes, client_kind, client_cluster_id, client_id, client_name, client_code)
        VALUES (coalesce(${request_id}::uuid, gen_random_uuid()), ${unit}, ${amount}, ${month}, ${year}, ${payment_mode}, 'PENDING',
          ${actor}, ${notes}, ${snapshot?.kind ?? null}, ${snapshot?.cluster_id ?? null}, ${snapshot?.id ?? null},
          ${snapshot?.name ?? null}, ${snapshot?.code ?? null})
        ON CONFLICT (id) DO NOTHING RETURNING *`;
      if (saved) return res.status(201).json(saved);
      const [existing] = await sql`
        SELECT * FROM collections WHERE id = ${request_id} AND business_unit_id IS NOT DISTINCT FROM ${unit}
          AND created_by_founder_id IS NOT DISTINCT FROM ${actor} AND amount = ${amount} AND month = ${month}
          AND year = ${year} AND payment_mode = ${payment_mode} AND notes IS NOT DISTINCT FROM ${notes}
          AND client_kind IS NOT DISTINCT FROM ${snapshot?.kind ?? null}
          AND client_cluster_id IS NOT DISTINCT FROM ${snapshot?.cluster_id ?? null}
          AND client_id IS NOT DISTINCT FROM ${snapshot?.id ?? null}`;
      if (existing) return res.json(existing);
      return res.status(409).json({ error: 'This submission was already used. Check collection history before recording another payment.' });
    } catch (err) {
      console.error('Error creating collection:', err);
      return res.status(500).json({ error: 'Failed to create collection.' });
    }
  });

  for (const action of ['approve', 'reject']) {
    router.post('/:id/' + action, requireFinanceApproval, async (req, res) => {
      const reason = action === 'reject' && typeof req.body?.reason === 'string' ? req.body.reason.trim() : null;
      if (!uuid(req.params.id)) return invalid(res, 'Invalid collection.');
      if (action === 'reject' && (!reason || reason.length > 500)) return invalid(res, 'Enter a reason of up to 500 characters.');
      try {
        const [row] = await sql`
          UPDATE collections SET status = ${action === 'approve' ? 'APPROVED' : 'REJECTED'},
            approved_by_founder_id = ${req.superAdmin.founderId || null}, rejection_reason = ${reason}
          WHERE id = ${req.params.id} AND status = 'PENDING' RETURNING id`;
        if (!row) return res.status(409).json({ error: 'This collection is no longer pending. Refresh to see the latest decision.' });
        return res.json({ success: true });
      } catch (err) {
        console.error('Error reviewing collection:', err);
        return res.status(500).json({ error: 'Failed to review collection.' });
      }
    });
  }
  return router;
}

module.exports = { collectionRoutes };
