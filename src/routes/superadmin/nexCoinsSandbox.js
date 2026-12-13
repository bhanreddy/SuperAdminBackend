const express = require('express');
const { verifySuperAdminMiddleware } = require('../../middleware/verifySuperAdmin');
const { sandboxFinanceConfig, callSandboxFinance } = require('../../services/nexCoinsSandboxFinance');

const router = express.Router();
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  req.nexCoinsFinance = sandboxFinanceConfig();
  if (!req.nexCoinsFinance) return res.status(404).json({ error: 'Nex Coins sandbox finance is unavailable.' });
  return next();
}, verifySuperAdminMiddleware, (req, res, next) => {
  if (req.user.tokenSource !== 'internal' || !req.user.sessionId || !req.nexCoinsFinance.operatorIds.has(req.user.id)) {
    return res.status(403).json({ error: 'A designated sandbox finance operator session is required.' });
  }
  return next();
});

async function send(req, res, action, fields) {
  if (!/^[1-9]\d{0,8}$/.test(req.params.schoolId ?? '')) return res.status(422).json({ error: 'Invalid sandbox school ID.' });
  if (!['wallet', 'list'].includes(action) && (typeof fields.reason !== 'string' || fields.reason.trim().length < 4 || fields.reason.length > 240)) {
    return res.status(422).json({ error: 'A short refund reason is required.' });
  }
  try {
    const result = await callSandboxFinance(req.nexCoinsFinance, req.user.id, req.params.schoolId, action, fields);
    const payload = await result.json();
    if (!result.ok) {
      const status = [403, 404, 409, 422, 429].includes(result.status) ? result.status : 502;
      return res.status(status).json(status === 502 ? { error: 'SchoolIMS sandbox finance is unavailable.' } : { error: payload.error, code: payload.code });
    }
    return res.json(payload);
  } catch {
    return res.status(502).json({ error: 'SchoolIMS sandbox finance is unavailable.' });
  }
}

router.get('/refunds/:schoolId', (req, res) => send(req, res, 'list', {}));
router.get('/wallets/:schoolId', (req, res) => send(req, res, 'wallet', {}));
router.post('/refunds/:schoolId', (req, res) => {
  const id = req.get('Idempotency-Key')?.toLowerCase();
  const { orderId, principalPaise, reason } = req.body ?? {};
  if (!uuid.test(id ?? '') || !uuid.test(orderId ?? '') || !/^[1-9]\d{0,8}$/.test(principalPaise ?? '')) {
    return res.status(422).json({ error: 'A request UUID, completed order UUID, and principal in paise are required.' });
  }
  return send(req, res, 'request', { id, orderId: orderId.toLowerCase(), principalPaise: String(principalPaise), reason });
});
router.post('/refunds/:schoolId/:id/review', (req, res) => {
  const { action, reason } = req.body ?? {};
  if (!uuid.test(req.params.id) || !['approve', 'decline', 'recheck'].includes(action)) {
    return res.status(422).json({ error: 'A refund UUID and valid review action are required.' });
  }
  return send(req, res, action, { id: req.params.id.toLowerCase(), reason });
});

module.exports = router;
