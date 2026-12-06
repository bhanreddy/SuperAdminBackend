const express = require('express');
const router = express.Router();
const { territoryRouterState } = require('../services/crm/territoryRouter');

function sendHealth(req, res) {
  res.json({
    status: 'ok',
    service: 'superadmin-backend',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    territory_routing: territoryRouterState(),
  });
}

// GET /health (mounted under /health)
router.get('/', sendHealth);

module.exports = router;
module.exports.sendHealth = sendHealth;
