const { randomInt } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { directJid, phoneFor, allowed, businessHours, matchKeyword, downloadPdf } = require('./policy');

function extract(message) {
  const body =
    message?.conversation ??
    message?.extendedTextMessage?.text ??
    message?.imageMessage?.caption ??
    message?.documentMessage?.caption ??
    message?.videoMessage?.caption;
  if (
    typeof body !== 'string' &&
    !message?.documentMessage &&
    !message?.imageMessage &&
    !message?.videoMessage &&
    !message?.audioMessage &&
    !message?.stickerMessage
  )
    return null;
  return {
    body: String(body || message.documentMessage?.fileName || '[Media]').replaceAll('\0', ''),
    type: message.documentMessage ? 'document' : 'text',
  };
}

async function contacts(tx, phone) {
  if (!phone) return [];
  return tx`SELECT DISTINCT c.id, c.full_name, c.do_not_contact
    FROM crm_contacts c JOIN crm_contact_methods m ON m.contact_id=c.id
    WHERE m.method_type IN ('WHATSAPP','PHONE') AND m.normalized_value=${'+' + phone}
      AND m.archived_at IS NULL AND c.archived_at IS NULL AND m.verification_state<>'REJECTED'`;
}

function createAutomation({
  sql,
  client,
  config,
  now = () => new Date(),
  wait = sleep,
  fetchPdf = downloadPdf,
  log,
}) {
  const report = (error) => log.error({ code: error.code || 'WHATSAPP_ERROR' }, 'WhatsApp processing failed');
  const inHours = (settings) => businessHours(settings, config.timezone, now());
  const settingsFor = async (db) => (await db`SELECT * FROM whatsapp_automation_settings WHERE singleton`)[0];

  async function record(msg) {
    const { remoteJid: jid, remoteJidAlt: alt, id, fromMe } = msg?.key || {};
    if (!directJid(jid) || !id || typeof fromMe !== 'boolean' || (fromMe && client.isBotId(id))) return;
    const content = extract(msg.message);
    if (!content) return;
    const phone = phoneFor(jid, alt);
    const delay = randomInt(4000, 8001);
    return sql.begin(async (tx) => {
      // Serialize first-contact races, including alternate PN/LID representations.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${phone || jid}, 40))`;
      if ((await tx`SELECT 1 FROM whatsapp_messages WHERE wa_message_id=${id}`).length) return;
      const [lead] = await tx`SELECT * FROM whatsapp_leads WHERE chat_id=${jid}
        OR chat_id=${directJid(alt) ? alt : jid} OR phone=${phone}
        ORDER BY (chat_id=${jid}) DESC LIMIT 1 FOR UPDATE`;
      const resolved = phone || lead?.phone;
      if (!fromMe && !allowed(config, resolved, jid)) return;
      let leadId = lead?.id;
      if (!lead) {
        if (fromMe || !config.enabled) return;
        const settings = await settingsFor(tx);
        const keyword = settings.enabled && matchKeyword(content.body, settings.keywords);
        if (!keyword) return;
        const matches = await contacts(tx, phone);
        const contact = matches.length === 1 ? matches[0] : null;
        const blocked = matches.some((c) => c.do_not_contact);
        const name = (
          String(msg.pushName || '')
            .replaceAll('\0', '')
            .trim() ||
          contact?.full_name ||
          phone ||
          jid
        ).slice(0, 180);
        const [created] = await tx`INSERT INTO whatsapp_leads
          (chat_id,phone,client_name,keyword_matched,crm_contact_id,status,automation_paused,next_followup_at,welcome_due_at)
          VALUES (${jid},${phone},${name},${keyword},${contact?.id || null},${
          blocked ? 'stopped' : 'new'
        },${blocked},
            CASE WHEN NOT ${blocked} THEN now()+${settings.followup_1_delay_hours} * interval '1 hour' END,
            CASE WHEN NOT ${blocked} THEN now()+${delay} * interval '1 millisecond' END) RETURNING id`;
        leadId = created.id;
      }
      await tx`INSERT INTO whatsapp_messages(lead_id,wa_message_id,direction,sender_type,message_type,body)
        VALUES (${leadId},${id},${fromMe ? 'outbound' : 'inbound'},${fromMe ? 'human' : 'client'},${
        content.type
      },${content.body})`;
      if (!lead) return { leadId, delay };
      if (fromMe) {
        await tx`UPDATE whatsapp_leads SET automation_paused=true, next_followup_at=NULL, welcome_due_at=NULL,
          last_outbound_at=now(), updated_at=now() WHERE id=${leadId}`;
      } else {
        await tx`UPDATE whatsapp_leads SET status='replied', next_followup_at=NULL, welcome_due_at=NULL,
          phone=COALESCE(phone,${phone}), last_inbound_at=now(), updated_at=now() WHERE id=${leadId}`;
      }
    });
  }

  // Reserve the exact outbound ID before the network call. Never hold a row lock
  // while Baileys waits for Signal key updates or a WhatsApp acknowledgement.
  async function reserve(id, kind, attachment, customText) {
    if (!config.enabled || !client.ready()) return;
    return sql.begin(async (tx) => {
      const [lead] = await tx`SELECT *, next_followup_at<=now() AS due, welcome_due_at<=now() AS welcome
        FROM whatsapp_leads WHERE id=${id} AND status='new' AND NOT automation_paused FOR UPDATE`;
      if (!lead || !allowed(config, lead.phone, lead.chat_id)) return;
      const settings = await settingsFor(tx);
      if (!settings.enabled || !client.ready()) return;
      if (kind === 'welcome' && !lead.welcome) return;
      if (
        kind === 'followup' &&
        (!lead.due || lead.welcome_due_at || lead.followup_step >= 2 || !inHours(settings))
      )
        return;
      if (kind === 'brochure' && attachment.url !== settings.brochure_file_url) return;
      if ((await contacts(tx, lead.phone)).some((person) => person.do_not_contact)) {
        await tx`UPDATE whatsapp_leads SET status='stopped', automation_paused=true, next_followup_at=NULL,
          welcome_due_at=NULL, updated_at=now() WHERE id=${id}`;
        return;
      }
      const messageId = client.newMessageId();
      const text =
        customText ??
        (kind === 'welcome'
          ? settings.welcome_message
          : kind === 'brochure'
          ? 'SchoolIMS brochure'
          : settings['followup_' + (lead.followup_step + 1) + '_message']);
      await tx`INSERT INTO whatsapp_messages(lead_id,wa_message_id,direction,sender_type,message_type,body,delivery_state)
        VALUES (${id},${messageId},'outbound','bot',${attachment ? 'document' : 'text'},${text},'pending')`;
      if (kind === 'welcome' || kind === 'followup') {
        await tx`UPDATE whatsapp_leads SET next_followup_at=NULL, welcome_due_at=NULL, updated_at=now() WHERE id=${id}`;
      }
      return { lead, settings, messageId, text };
    });
  }

  async function deliver(id, kind, attachment, customText) {
    const bytes = attachment && (await fetchPdf(attachment.url));
    const job = await reserve(id, kind, attachment, customText);
    if (!job) return false;
    const { lead, settings, messageId, text } = job;
    try {
      if (attachment) await client.sendDocument(lead.chat_id, bytes, attachment.filename, text, messageId);
      else await client.sendText(lead.chat_id, text, messageId);
      await sql.begin(async (tx) => {
        await tx`UPDATE whatsapp_messages SET delivery_state='recorded',created_at=clock_timestamp() WHERE wa_message_id=${messageId}`;
        await tx`UPDATE whatsapp_leads SET last_outbound_at=now(),updated_at=now() WHERE id=${id}`;
        // A reply, qualification or manual pause may have arrived during send.
        if (kind === 'welcome') {
          await tx`UPDATE whatsapp_leads SET next_followup_at=${lead.next_followup_at}
            WHERE id=${id} AND status='new' AND NOT automation_paused`;
        } else if (kind === 'followup') {
          const final = lead.followup_step === 1;
          await tx`UPDATE whatsapp_leads SET followup_step=followup_step+1,
            status=CASE WHEN ${final} THEN 'completed' ELSE 'new' END,
            next_followup_at=CASE WHEN NOT ${final} THEN now()+${settings.followup_2_delay_hours} * interval '1 hour' END
            WHERE id=${id} AND status='new' AND NOT automation_paused`;
        }
      });
    } catch (error) {
      // A timeout may mean the message already left the device. Never auto-retry it.
      await sql.begin(async (tx) => {
        await tx`UPDATE whatsapp_messages SET delivery_state='uncertain' WHERE wa_message_id=${messageId}`;
        await tx`UPDATE whatsapp_leads SET automation_paused=true,next_followup_at=NULL,updated_at=now()
          WHERE id=${id} AND status='new'`;
      });
      throw error;
    }
    if (kind === 'welcome' && settings.brochure_file_url) {
      await deliver(id, 'brochure', { url: settings.brochure_file_url, filename: 'SchoolIMS.pdf' });
    }
    return messageId;
  }

  // Internal callers use the same consent, idempotency and delivery log as the scheduler.
  async function sendOne(jid, text, attachment) {
    const [lead] = await sql`SELECT id,phone FROM whatsapp_leads WHERE chat_id=${jid}
      AND status='new' AND NOT automation_paused`;
    if (!lead || !allowed(config, lead.phone, jid) || !client.ready() || !config.enabled) return false;
    if (typeof text !== 'string' || (!attachment && !text.trim())) throw new Error('Missing WhatsApp text');
    return deliver(lead.id, 'single', attachment, text);
  }

  async function onMessages({ type, messages }) {
    if (type !== 'notify') return;
    const welcomes = [];
    for (const message of messages) {
      try {
        const job = await record(message);
        if (job) welcomes.push(job);
      } catch (error) {
        report(error);
      }
    }
    // Finish recording the entire batch first: a later reply cancels the greeting.
    await Promise.all(
      welcomes.map(async (job) => {
        await wait(job.delay);
        await deliver(job.leadId, 'welcome');
      })
    ).catch(report);
  }

  function testScope() {
    if (!config.testMode) return sql`true`;
    const phones = config.allowlist.filter((v) => /^\+?[\d ()-]+$/.test(v)).map((v) => v.replace(/\D/g, ''));
    return sql`(phone=ANY(${phones}::text[]) OR chat_id=ANY(${config.allowlist}::text[]))`;
  }

  async function runFollowups() {
    if (!client.ready() || !config.enabled) return 0;
    const settings = await settingsFor(sql);
    if (!settings.enabled || !inHours(settings)) return 0;
    const due = await sql`SELECT id FROM whatsapp_leads WHERE status='new' AND NOT automation_paused
      AND next_followup_at<=now() AND welcome_due_at IS NULL AND followup_step<2
      AND ${testScope()}
      ORDER BY next_followup_at,id LIMIT 5`;
    let count = 0;
    for (const [index, lead] of due.entries()) {
      if (index) await wait(randomInt(3000, 5001));
      if (!client.ready() || !inHours(settings)) break;
      try {
        if (await deliver(lead.id, 'followup')) count++;
      } catch (error) {
        report(error);
      }
    }
    return count;
  }

  async function recoverWelcomes() {
    if (!client.ready() || !config.enabled) return;
    const due = await sql`SELECT id FROM whatsapp_leads WHERE status='new' AND NOT automation_paused
      AND welcome_due_at<=now() AND ${testScope()} ORDER BY welcome_due_at LIMIT 5`;
    for (const lead of due) await deliver(lead.id, 'welcome').catch(report);
  }
  return { onMessages, runFollowups, recoverWelcomes, sendOne };
}

module.exports = { createAutomation, extract };
