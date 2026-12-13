const express = require('express');
const { timingSafeEqual } = require('node:crypto');
const { route } = require('../../services/whatsapp/http');
const { bounded, whatsappManager } = require('../../services/whatsapp/whatsappManager');

function createCronRouter({ config = require('../../config/env').whatsapp, manager = whatsappManager } = {}) {
  const internal = express.Router();
  internal.use((req, res, next) => {
    const expected = Buffer.from(config.secret);
    const supplied = Buffer.from(req.get('x-internal-secret') || '');
    if (!expected.length || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      return res.sendStatus(401);
    }
    next();
  });
  internal.get(
    '/health',
    route(async () => {
      void manager.restore();
      const { status, connectedPhone } = await bounded(manager.status(), 800).catch(() => manager.snapshot());
      return { status, connectedPhone, uptimeSeconds: Math.floor(process.uptime()) };
    })
  );
  internal.post(
    '/run-followups',
    route(async () => ({ accepted: await manager.triggerFollowups() }))
  );

  return internal;
}

module.exports = createCronRouter();
module.exports.createCronRouter = createCronRouter;
