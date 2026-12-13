const { asyncHandler } = require('../../middleware/errorHandler');
const { bounded } = require('./whatsappManager');

const route = (handler) =>
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const data = await bounded(handler(req), 10000);
      return res.json(data);
    } catch (error) {
      if ([400, 404, 409].includes(error.status)) return res.status(error.status).json({ error: error.message });
      console.error('[whatsapp] request failed', error.code || 'SERVICE_UNAVAILABLE');
      return res.status(503).json({ error: 'WhatsApp service unavailable. Please retry.' });
    }
  });
module.exports = { route };
