const dns = require('node:dns/promises');
const https = require('node:https');
const ipaddr = require('ipaddr.js');
const fetch = require('node-fetch');

function directJid(jid) {
  return typeof jid === 'string' && /^\d{1,24}(?::\d+)?@(s\.whatsapp\.net|lid)$/.test(jid);
}

function phoneFor(...jids) {
  return jids.find((jid) => directJid(jid) && jid.endsWith('@s.whatsapp.net'))?.split(/[:@]/)[0] || null;
}

function allowed(config, phone, jid) {
  if (!directJid(jid)) return false;
  if (!config.testMode) return true;
  return config.allowlist.some(
    (entry) => entry === jid || (phone && /^\+?[\d ()-]+$/.test(entry) && entry.replace(/\D/g, '') === phone)
  );
}

function matchKeyword(body, keywords) {
  return [...keywords]
    .sort((a, b) => b.length - a.length)
    .find((word) => {
      const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp('(?:^|[^\\p{L}\\p{N}_])' + literal + '(?![\\p{L}\\p{N}_])', 'iu').test(body);
    });
}

function businessHours(settings, timezone, now) {
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  }).format(now);
  return time >= settings.business_hours_start && time < settings.business_hours_end;
}

function pdfUrl(input) {
  const url = new URL(input);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hostname.toLowerCase() === 'localhost' ||
    !url.hostname.includes('.') ||
    ipaddr.isValid(url.hostname) ||
    url.hostname.startsWith('[')
  )
    throw new Error('Invalid brochure URL');
  return url;
}

// Pin the validated address, disable redirects and limit the downloaded PDF.
async function downloadPdf(input) {
  const url = pdfUrl(input);
  const { address } = await dns.lookup(url.hostname, { family: 4 });
  if (ipaddr.parse(address).range() !== 'unicast') throw new Error('Non-public brochure host');
  const agent = new https.Agent({
    family: 4,
    lookup: (_host, _options, done) => done(null, address, 4),
  });
  const response = await fetch(url.href, {
    agent,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    size: 8 * 1024 * 1024,
  });
  if (!response.ok) throw new Error('Brochure download failed');
  const data = await response.buffer();
  if (!data.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Not a PDF');
  return data;
}

function parseSettings(input) {
  const invalid = (message) => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  const text = (key, max = 4096) => {
    const value = typeof input[key] === 'string' ? input[key].trim() : '';
    if (!value || value.length > max || value.includes('\0')) invalid('Check ' + key.replaceAll('_', ' '));
    return value;
  };
  if (typeof input?.enabled !== 'boolean') invalid('Choose whether automation is enabled.');
  if (
    !Array.isArray(input.keywords) ||
    !input.keywords.length ||
    input.keywords.length > 30 ||
    input.keywords.some((k) => typeof k !== 'string' || !k.trim() || k.length > 80 || /[,\n\0]/.test(k))
  ) {
    invalid('Enter 1–30 keywords, each up to 80 characters.');
  }
  const keywords = input.keywords.map((k) => k.trim());
  if (new Set(keywords.map((k) => k.toLowerCase())).size !== keywords.length)
    invalid('Remove duplicate keywords.');
  const result = {
    enabled: input.enabled,
    keywords,
    welcome_message: text('welcome_message'),
    brochure_file_url: null,
  };
  for (const n of [1, 2]) {
    const key = 'followup_' + n + '_delay_hours';
    if (!Number.isInteger(input[key]) || input[key] < 1 || input[key] > 8760)
      invalid('Use whole hours between 1 and 8760.');
    result[key] = input[key];
    result['followup_' + n + '_message'] = text('followup_' + n + '_message');
  }
  for (const key of ['business_hours_start', 'business_hours_end']) {
    result[key] = text(key, 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(result[key])) invalid('Use 24-hour times such as 09:00 and 20:30.');
  }
  if (result.business_hours_start >= result.business_hours_end) invalid('End time must be later than start time.');
  if (input.brochure_file_url) {
    try {
      result.brochure_file_url = pdfUrl(text('brochure_file_url', 2048)).href;
    } catch {
      invalid('Enter a public HTTPS link to a PDF.');
    }
  }
  return result;
}

module.exports = { directJid, phoneFor, allowed, matchKeyword, businessHours, downloadPdf, parseSettings };
