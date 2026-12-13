// @ts-check
const {
  check,
  allow,
  email,
  str,
  day,
  date,
  iso,
  instant,
  digest,
  json,
  hash,
  manager,
} = require('./common');
const { parseCsv, parseXlsx, formulaSafe } = require('../src/services/crm/importParser');
const { strictSchoolName, looseSchoolName, fold } = require('../src/services/crm/normalization');
const fields =
  'source_id school branch group_id group_name city email source verified campaign utm_source utm_medium utm_campaign utm_term utm_content ad_id click_id note'.split(
    ' '
  );
const adFields =
  'day account campaign currency zone amount clicks conversions budget shared creative search_term'.split(
    ' '
  );
function parse(b) {
  if (Array.isArray(b.rows)) {
    check(b.rows.length <= 500, 'Limit 500 rows');
    return { headers: Object.keys(b.rows[0] || {}), rows: b.rows };
  }
  const buf = Buffer.from(str(b.file, 'File', 2800000), 'base64');
  let sheet;
  try {
    sheet =
      buf[0] === 80 && buf[1] === 75 ? parseXlsx(buf) : parseCsv(buf, { delimiter: b.delimiter || ',' });
  } catch (e) {
    check(false, e.code || 'Check CSV or XLSX format');
  }
  check(
    !sheet.rows.some((r) => r.meta?.some((x) => x?.formula)),
    'Convert formulas to plain values before import'
  );
  const headers = sheet.sheets[0]?.headers || [];
  check(headers.length && sheet.rows.length <= 500, 'Use a header and at most 500 data rows');
  const keys = headers.map((h, i) => b.mapping?.[i] ?? String(h).trim().toLowerCase().replaceAll(' ', '_'));
  const mapped = keys.filter((k) => (b.ads ? adFields : fields).includes(k));
  check(new Set(mapped).size === mapped.length, 'Map each field once');
  return {
    headers,
    rows: sheet.rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, String(r.cells[i] ?? '').trim()]))),
  };
}
function normalize(row, ads) {
  const r = Object.fromEntries(
    (ads ? adFields : fields).map((k) => [
      k,
      String(row[k] ?? '')
        .normalize('NFKC')
        .trim()
        .replace(/\s+/g, ' '),
    ])
  );
  for (const k in r) check(r[k].length <= 500 && !r[k].includes('\0'), 'Invalid ' + k);
  if (ads) {
    for (const k of ['account', 'campaign', 'currency', 'zone']) str(r[k], k);
    date(r.day);
    check(
      /^[A-Z]{3}$/.test(r.currency) && /^\d{1,10}(\.\d{1,6})?$/.test(r.amount),
      'Check currency and cost'
    );
    try {
      new Intl.DateTimeFormat('en', { timeZone: r.zone });
    } catch {
      check(false, 'Invalid account timezone');
    }
    for (const k of ['budget', 'clicks', 'conversions'])
      if (r[k]) check(/^\d+(\.\d+)?$/.test(r[k]), 'Invalid ' + k);
    return r;
  }
  for (const key of ['source_id', 'school', 'branch', 'source']) str(r[key], key, 150);
  check(strictSchoolName(r.school).length >= 2, 'Check school name');
  r.email = email(r.email);
  check(Boolean(r.group_id) === Boolean(r.group_name), 'Supply both group fields or leave both empty');
  if (r.verified) check(date(r.verified) <= day(), 'Verification cannot be in the future');
  return r;
}
function tracking(r) {
  return Object.fromEntries(fields.slice(10, -1).map((k) => [k, String(r[k] || '').slice(0, 200)]));
}
async function touch(q, id, r, campaign, initial) {
  await q(
    'INSERT INTO rev_touches(deal,campaign,source,tracking,initial) VALUES($1,$2,$3,$4,$5)',
    id,
    campaign || null,
    str(r.source),
    json(tracking(r)),
    initial
  );
}
async function create(q, u, r, campaign, due = iso(1), opt = false) {
  const ref = r.group_id ? 'group/' + r.group_id : 'school/' + r.source_id;
  const [group] = await q(
    'INSERT INTO rev_groups(ref,name) VALUES($1,$2) ON CONFLICT(ref) DO UPDATE SET ref=excluded.ref RETURNING *',
    ref,
    r.group_name || r.school
  );
  check(group.name === (r.group_name || r.school), 'Group ID conflict');
  const [a] = await q(
    "INSERT INTO crm_accounts(name,vertical,owner_founder_id,email,created_by) VALUES($1,'SCHOOL',$2,$3,$2) RETURNING id",
    r.school,
    u.id,
    r.email
  );
  await q(
    'INSERT INTO rev_campuses VALUES($1,$2,$3,$4,$5,$6)',
    a.id,
    group.id,
    r.source_id,
    r.branch,
    r.source,
    digest(r)
  );
  await q(
    'INSERT INTO crm_school_profiles(account_id,school_name_normalized,school_name_loose,city_raw,city_normalized,organization_email_normalized,normalization_version) VALUES($1,$2,$3,$4,$5,$6,1)',
    a.id,
    strictSchoolName(r.school),
    looseSchoolName(r.school),
    r.city,
    fold(r.city),
    r.email
  );
  const [c] = await q(
    `INSERT INTO crm_contacts(account_id,contact_kind,full_name,email,role_title,metadata,created_by) VALUES($1,'ORGANIZATION','School office',$2,'Office',$3,$4) RETURNING id`,
    a.id,
    r.email,
    json({ source: r.source, verified: r.verified, permission: opt ? 'demo enquiry only' : 'unknown' }),
    u.id
  );
  await q(
    "INSERT INTO crm_contact_methods(contact_id,method_type,display_value,normalized_value,source_type) VALUES($1,'EMAIL',$2,$2,'revenue')",
    c.id,
    r.email
  );
  const [d] = await q(
    `INSERT INTO enquiries(name,organization,email,assigned_to,product_vertical,account_id,website_source,message,campaign_name) VALUES('School office',$1,$2,$3,'SCHOOL',$4,'REVENUE',$5,$6) RETURNING id`,
    r.school,
    r.email,
    u.id,
    a.id,
    r.note,
    r.campaign || null
  );
  await q('INSERT INTO rev_scope VALUES($1,$2)', d.id, a.id);
  await touch(q, d.id, r, campaign, true);
  const [t] = await q(
    `INSERT INTO crm_tasks(title,owner_founder_id,account_id,enquiry_id,due_at,created_by) VALUES('Verify school and buying route',$1,$2,$3,$4,$1) RETURNING id`,
    u.id,
    a.id,
    d.id,
    instant(due)
  );
  await q('UPDATE enquiries SET next_action_task_id=$2,next_follow_up_at=$3 WHERE id=$1', d.id, t.id, due);
  return d.id;
}
async function imports(q, u, b, commit, mode) {
  if (b.ads) manager(u);
  else allow(mode !== 'crm' && ['admin', 'sales', 'manager'].includes(u.role));
  const { rows, headers } = parse(b);
  check(rows.length, 'No data rows');
  const campaigns = await q('SELECT id,code FROM rev_campaigns');
  const known = await q(
    "SELECT c.*,a.name,a.email FROM crm_accounts a LEFT JOIN rev_campuses c ON c.account=a.id WHERE a.vertical='SCHOOL'"
  );
  const seen = new Map(),
    result = [];
  const groups = new Map((await q('SELECT ref,name FROM rev_groups')).map((g) => [g.ref, g.name]));
  for (const [i, row] of rows.entries()) {
    const res = { row: i + 2, status: 'ready' };
    result.push(res);
    try {
      const r = normalize(row, b.ads);
      if (mode !== 'demo')
        check(
          b.ads
            ? !/synthetic|fixture|demo-/i.test(r.account + ' ' + r.campaign)
            : !/^fixture-|^training-/.test(r.source_id) && !r.email.endsWith('.invalid'),
          'Training rows belong in the isolated demo'
        );
      const campaign = campaigns.find((c) => c.code === r.campaign)?.id;
      check(!r.campaign || campaign, 'Unknown campaign code');
      const key = b.ads ? digest(['google', r.account, r.campaign, r.day]) : r.source_id;
      res.label = b.ads
        ? r.campaign + ' · ' + r.day + ' · ' + r.currency + ' ' + r.amount
        : r.school + ' · ' + r.branch;
      res.key = key;
      if (seen.has(key)) {
        check(seen.get(key) === digest(r), 'Conflicting ID in file');
        res.status = 'duplicate';
        continue;
      }
      seen.set(key, digest(r));
      if (b.ads) {
        const [old] = await q('SELECT detail FROM rev_costs WHERE event=$1', key);
        if (old) {
          check(
            digest(old.detail) === digest(r),
            'Conflicting report for this day. Review the existing cost.'
          );
          res.status = 'duplicate';
          continue;
        }
        if (commit)
          await q(
            "INSERT INTO rev_costs(event,campaign,kind,day,account,currency,zone,amount,detail) VALUES($1,$2,'media',$3,$4,$5,$6,$7,$8)",
            key,
            campaign,
            r.day,
            r.account,
            r.currency,
            r.zone,
            r.amount,
            json(r)
          );
      } else {
        const prior = known.find((x) => x.source_id === key);
        if (prior) {
          check(prior.fingerprint === digest(r), 'Changed source ID. Correct the original record.');
          res.status = 'duplicate';
          continue;
        }
        if (r.group_id) {
          const ref = 'group/' + r.group_id;
          check(!groups.has(ref) || groups.get(ref) === r.group_name, 'Group name conflict');
          groups.set(ref, r.group_name);
        }
        if (known.some((x) => looseSchoolName(x.name) === looseSchoolName(r.school) || x.email === r.email)) {
          res.warning = 'Similar name or office email. Confirm a distinct campus.';
          if (!b.distinct) {
            res.status = 'review';
            continue;
          }
        }
        if (commit) {
          check(
            !b.due || Date.parse(instant(b.due)) > Date.now() || mode === 'demo',
            'Choose a future due date'
          );
          res.id = await create(q, u, r, campaign, b.due || iso(1));
        }
        known.push({ name: r.school, email: r.email, source_id: key, fingerprint: digest(r) });
      }
      if (commit) res.status = 'created';
    } catch (e) {
      if (e.status !== 400) throw e;
      res.status = 'rejected';
      res.reason = e.message;
    }
  }
  const token = digest({ rows, ads: !!b.ads, distinct: !!b.distinct, due: b.due || null });
  if (commit) {
    check(b.preview === token, 'Preview these rows and options again', 409);
    await q(
      'INSERT INTO rev_imports(source,digest,actor,result) VALUES($1,$2,$3,$4)',
      str(b.name || 'Manual'),
      token,
      u.id,
      json(result)
    );
  }
  return { headers, fields: b.ads ? adFields : fields, token, result };
}
function output(deals, xlsx) {
  const rows = [
    fields.concat(['stage', 'owner', 'due']),
    ...deals.map((d) => {
      const first = d.touches.find((t) => t.initial);
      const row = {
        source_id: d.source_id,
        school: d.school,
        branch: d.branch,
        group_id: d.group_ref?.startsWith('group/') ? d.group_ref.slice(6) : '',
        group_name: d.group_ref?.startsWith('group/') ? d.buyer_name : '',
        email: d.email,
        city: d.city,
        source: first?.source,
        verified: d.contacts.find((c) => c.contact_kind === 'ORGANIZATION')?.metadata.verified,
        campaign: first?.code,
        note: d.message,
        ...first?.tracking,
      };
      return [...fields.map((k) => row[k]), d.stage, d.owner, d.next_follow_up_at?.toISOString()];
    }),
  ].map((r) => r.map((v) => formulaSafe(String(v ?? '').trimStart())));
  if (!xlsx) return rows.map((r) => r.map((s) => '"' + s.replaceAll('"', '""') + '"').join(',')).join('\r\n');
  const X = require('xlsx'),
    book = X.utils.book_new();
  X.utils.book_append_sheet(book, X.utils.aoa_to_sheet(rows), 'Schools');
  return X.write(book, { type: 'buffer', bookType: 'xlsx' });
}
module.exports = { normalize, imports, output, create, touch, fields, adFields };
