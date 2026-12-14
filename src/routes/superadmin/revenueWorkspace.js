const express = require('express');
const path = require('node:path');
const fs = require('node:fs/promises');
const { authenticateUser } = require('../../middleware/rbac');
const { requirePlatformAdmin } = require('../../middleware/crmAccess');
const { commandForSuperAdmin } = require('../../../revenue/service');
const { context, initializeRevenueWorkspace } = require('../../services/crm/revenueWorkspace');

const root = path.resolve(__dirname, '../../../revenue');
const files = new Map([
  ['index.html', 'web/index.html'],
  ['app.js', 'web/app.js'],
  ['bridge.js', 'web/bridge.js'],
  ['styles.css', 'web/styles.css'],
  ['logo.png', '../src/assets/brand-logo.png'],
]);

const router = express.Router();

const viewPolicy =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";
const frameAncestors = process.env.X_ZOHO_CATALYST_LISTEN_PORT
  ? 'https://founderconsole.nexsyrus.com'
  : 'https://founderconsole.nexsyrus.com http://localhost:8081 http://127.0.0.1:8081';

// Only the static presentation is public. All reads and mutations require
// the current SuperAdmin session and go through the authenticated API.
router.get('/view/*', (req, res) => {
  const file = files.get(req.params[0] || 'index.html');
  if (!file) return res.sendStatus(404);
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': file === 'web/index.html'
      ? `${viewPolicy}; frame-ancestors ${frameAncestors}`
      : viewPolicy,
  });
  return res.sendFile(path.resolve(root, file));
});

router.post(
  '/command',
  (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  },
  authenticateUser,
  requirePlatformAdmin,
  async (req, res) => {
    const body = req.body;
    if (!body || typeof body.op !== 'string' || ['lead', 'login', 'logout'].includes(body.op))
      return res.status(400).json({ error: 'Choose a Revenue OS operation.' });
    try {
      if (body.op === 'template') {
        const template = await fs.readFile(path.join(root, 'templates/google-ads.csv'));
        return res.json({ name: 'google-ads.csv', data: template.toString('base64') });
      }
      await initializeRevenueWorkspace(context);
      const result = await commandForSuperAdmin(context, req.user, body);
      if (body.op === 'export') {
        const format = body.format === 'xlsx' ? 'xlsx' : body.format === 'contacts' ? 'contacts' : 'csv';
        const ext = format === 'contacts' ? 'json' : format;
        const data = Buffer.isBuffer(result)
          ? result
          : Buffer.from(format === 'contacts' ? JSON.stringify(result) : result);
        return res.json({ name: 'schools.' + ext, data: data.toString('base64') });
      }
      return res.json(result);
    } catch (error) {
      if (['42P01', '42703', 'ECONNREFUSED', 'CONNECT_TIMEOUT'].includes(error.code)) {
        return res
          .status(503)
          .json({ error: 'Revenue OS is unavailable. Check the dedicated CRM connection and migrations.' });
      }
      if (!error.status) console.error('[revenue] Command failed:', error.code || 'unknown');
      return res
        .status(error.status || 500)
        .json({ error: error.status ? error.message : 'Revenue OS could not complete the request.' });
    }
  }
);
module.exports = router;
