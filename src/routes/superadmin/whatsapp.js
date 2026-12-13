const express = require('express');
const { verifySuperAdminMiddleware } = require('../../middleware/verifySuperAdmin');
const { route } = require('../../services/whatsapp/http');
const { parseSettings } = require('../../services/whatsapp/policy');
const { whatsappManager } = require('../../services/whatsapp/whatsappManager');

function createAdminRouter({
  sql = require('../../config/crmDb'),
  config = require('../../config/env').whatsapp,
  manager = whatsappManager,
} = {}) {
  const admin = express.Router();
  const reject = (status, message) => {
    throw Object.assign(new Error(message), { status });
  };
  const leadId = (req) => {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(req.params.id)) reject(400, 'Invalid lead ID.');
    return req.params.id;
  };

  admin.use(verifySuperAdminMiddleware);
  admin.get(
    '/session',
    route(async () => ({
      ...(await manager.status()),
      testMode: config.testMode,
      allowlistCount: config.allowlist.length,
      timezone: config.timezone,
      automationEnabled: config.enabled,
      configured: !!config.secret,
    }))
  );
  admin.post(
    '/session/start',
    route(async () => {
      if (!config.secret) reject(409, 'Configure the WhatsApp internal secret first.');
      void manager.startSession();
      return { accepted: true };
    })
  );
  admin.post(
    '/session/logout',
    route(async () => {
      await manager.logoutSession();
      return { accepted: true };
    })
  );
  admin.get(
    '/settings',
    route(async () => (await sql`SELECT * FROM whatsapp_automation_settings WHERE singleton`)[0])
  );
  admin.put(
    '/settings',
    route(async (req) => {
      const settings = parseSettings(req.body);
      const [updated] = await sql`UPDATE whatsapp_automation_settings
      SET ${sql({ ...settings, keywords: sql.json(settings.keywords) })} WHERE singleton RETURNING *`;
      return updated;
    })
  );
  admin.get(
    '/leads',
    route(async (req) => {
      const { status = '', keyword = '', page = '1' } = req.query;
      if (
        !['', 'new', 'replied', 'qualified', 'completed', 'stopped'].includes(status) ||
        typeof keyword !== 'string' ||
        keyword.length > 80 ||
        !/^[1-9]\d{0,5}$/.test(page)
      )
        reject(400, 'Invalid filter.');
      const leads = await sql`SELECT * FROM whatsapp_leads WHERE (${status}='' OR status=${status})
      AND (${keyword}='' OR keyword_matched=${keyword})
      ORDER BY last_inbound_at DESC,id OFFSET ${(Number(page) - 1) * 20} LIMIT 21`;
      const keywords = await sql`SELECT DISTINCT keyword_matched FROM whatsapp_leads ORDER BY keyword_matched`;
      return {
        leads: leads.slice(0, 20),
        more: leads.length > 20,
        keywords: keywords.map((r) => r.keyword_matched),
      };
    })
  );
  admin.get(
    '/leads/:id/messages',
    route(async (req) => {
      const id = leadId(req);
      const page = Number(req.query.page || 1);
      if (!Number.isInteger(page) || page < 1 || page > 100000) reject(400, 'Invalid page.');
      const messages = await sql`SELECT id,direction,sender_type,message_type,body,delivery_state,created_at
      FROM whatsapp_messages WHERE lead_id=${id} ORDER BY created_at DESC,id DESC
      OFFSET ${(page - 1) * 50} LIMIT 51`;
      return { messages: messages.slice(0, 50).reverse(), more: messages.length > 50 };
    })
  );
  admin.patch(
    '/leads/:id',
    route(async (req) => {
      const id = leadId(req);
      const action = req.body?.action;
      if (!['pause', 'resume', 'qualify'].includes(action)) reject(400, 'Choose pause, resume or qualify.');
      const [lead] = await sql`UPDATE whatsapp_leads l SET
      status=CASE WHEN ${action}='qualify' THEN 'qualified' ELSE l.status END,
      automation_paused=${action !== 'resume'}, updated_at=now(), welcome_due_at=NULL,
      next_followup_at=CASE WHEN ${action}='resume' THEN now()+
        (CASE WHEN l.followup_step=0 THEN s.followup_1_delay_hours ELSE s.followup_2_delay_hours END)*interval '1 hour' END
      FROM whatsapp_automation_settings s WHERE l.id=${id} AND s.singleton
        AND (${action}='qualify' OR (l.status='new' AND l.followup_step<2 AND l.automation_paused=${
        action === 'resume'
      }))
      RETURNING l.*`;
      if (!lead) reject(409, 'Lead changed. Refresh to see its current state.');
      return lead;
    })
  );
  return admin;
}

module.exports = createAdminRouter();
module.exports.createAdminRouter = createAdminRouter;
