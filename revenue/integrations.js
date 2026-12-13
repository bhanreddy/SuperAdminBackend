// @ts-check
const { check, iso, day } = require('./common');
const { imports } = require('./imports');
const configured = () =>
  /^\d{10}$/.test(process.env.REVENUE_ADS_CUSTOMER || '') && !!process.env.REVENUE_ADS_TOKEN;
function connections(s) {
  const demo = s.workspace.mode === 'demo';
  const last = s.jobs.find((j) => j.kind === 'Google Ads read' && j.state === 'succeeded');
  const failure = s.jobs.find((j) => j.kind === 'Google Ads read' && j.error);
  const media = s.costs.filter((c) => c.kind === 'media');
  return [
    {
      name: 'SuperAdmin CRM',
      account: s.workspace.id,
      state: demo ? 'demo' : s.workspace.mode === 'crm' ? 'read-only' : 'live-authorized',
      permissions:
        s.workspace.mode === 'crm' ? 'School enquiries · read only' : 'Local records · ' + s.user.role,
      coverage: s.deals.length + ' visible enquiries',
      sync: s.report.asOf,
    },
    {
      name: 'Google Ads files',
      state: demo ? 'demo' : 'read-only',
      permissions: 'CSV / XLSX · no platform writes',
      account: [...new Set(media.map((m) => m.account))].join(', '),
      coverage: s.report.coverage,
      sync: media[0]?.synced,
    },
    {
      name: 'Google Ads API',
      state: !demo && configured() && last ? 'read-only' : 'disconnected',
      account: !demo ? process.env.REVENUE_ADS_CUSTOMER : null,
      permissions: 'Campaign daily report only',
      sync: last?.updated,
      coverage: last?.receipt?.coverage,
      error: failure && (!last || failure.updated > last.updated) ? failure.error : null,
      canRead: !demo && configured(),
    },
    ...['Meta Ads', 'Analytics', 'Messaging'].map((name) => ({
      name,
      state: 'disconnected',
      permissions: 'No provider operations',
    })),
  ];
}
async function google(mode, request = fetch) {
  check(mode !== 'demo' && configured(), 'Google Ads read disconnected');
  const {
    REVENUE_ADS_CUSTOMER: account,
    REVENUE_ADS_TOKEN: token,
    REVENUE_ADS_MANAGER: manager,
    REVENUE_ADS_VERSION: version = 'v26',
  } = process.env;
  check(/^v\d+$/.test(version) && (!manager || /^\d{10}$/.test(manager)), 'Check Google configuration');
  const query =
    'SELECT customer.id, customer.currency_code, customer.time_zone, campaign.id, segments.date, metrics.cost_micros, metrics.clicks, metrics.conversions, campaign_budget.amount_micros, campaign_budget.explicitly_shared FROM campaign WHERE segments.date DURING LAST_7_DAYS LIMIT 501';
  const r = await request(
    `https://googleads.googleapis.com/${version}/customers/${account}/googleAds:search`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        ...(manager ? { 'login-customer-id': manager } : {}),
      },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    }
  );
  check(r.ok, 'Google Ads HTTP ' + r.status + ' · check access and token');
  const { results = [], nextPageToken } = await r.json();
  check(!nextPageToken && results.length <= 500, 'Report exceeds 500 rows. Import a smaller file.');
  return results.map((r) => {
    check(String(r.customer.id) === account, 'Account mismatch');
    return {
      account,
      campaign: String(r.campaign.id),
      day: r.segments.date,
      currency: r.customer.currencyCode,
      zone: r.customer.timeZone,
      amount: (Number(r.metrics.costMicros) / 1e6).toFixed(6),
      clicks: r.metrics.clicks,
      conversions: r.metrics.conversions,
      budget: r.campaignBudget?.amountMicros == null ? '' : Number(r.campaignBudget.amountMicros) / 1e6,
      shared: String(r.campaignBudget?.explicitlyShared ?? 'unknown'),
    };
  });
}
async function ingest(q, u, mode, rows) {
  if (!rows.length) return { coverage: 'No rows returned' };
  const b = { ads: true, name: 'Google Ads API', rows };
  b.preview = (await imports(q, u, b, false, mode)).token;
  const { result } = await imports(q, u, b, true, mode);
  const bad = result.find((x) => x.status === 'rejected');
  check(!bad, bad?.reason + ' · reconcile mapping or revised report');
  return { coverage: rows.length + ' campaign days · ' + rows.map((r) => r.day).sort()[0] + ' onwards' };
}
function writable(adapter, mode) {
  return mode === 'demo'
    ? adapter?.state === 'demo'
    : adapter?.state === 'live-authorized' && adapter?.production === true;
}
module.exports = { connections, google, ingest, writable };
