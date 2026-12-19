const { CrmError } = require('./errors');
const { writeAudit } = require('./contactService');
const { kolkataDate, scoreQualification } = require('./fieldVisits');
const { proximityMeters, verifyProximity } = require('./distanceEngine');
const { indianMobile } = require('./territorySource');
const { normalizeContact, normalizeSchool } = require('./normalization');
const { addNormalizedContact, maybeEnquiry } = require('./prospects');
const { scheduleDemo } = require('./salesCrm');
const { prepareSchoolVisit, scheduleSchoolRevisit } = require('./schoolVisitForm');

const BAD_INPUT = 'TERRITORY_VALIDATION';
const ISSUE_REASONS = ['WRONG_PIN','DUPLICATE','CLOSED','MOVED','OTHER'];
const OUTREACH_RESULTS = ['SENT_MANUALLY','REPLIED','NO_REPLY','WRONG_NUMBER','OPTED_OUT'];
const VISIT_OUTCOMES = ['VISITED','INTERESTED','NOT_INTERESTED','DM_UNAVAILABLE','FOLLOW_UP_REQUIRED','DEMO_COMPLETED','REVISIT_REQUIRED'];
const TERRITORY_VISIT_FILTERS = [...VISIT_OUTCOMES, 'PROPOSAL_REQUESTED', 'PILOT_REQUESTED'];

function required(condition, message) {
  if (!condition) throw new CrmError(422, message, BAD_INPUT);
}

function uuid(value) {
  required(typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value), 'A valid record ID is required');
  return value;
}

function note(value, max = 500) {
  if (value == null) return null;
  required(typeof value === 'string' && value.length <= max, `Text must be at most ${max} characters`);
  return value.trim() || null;
}

function decimal(value, label, min = 0, max = 1_000_000) {
  required((typeof value === 'number' || typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) &&
    Number.isFinite(Number(value)) && Number(value) >= min && Number(value) <= max, `Enter a valid ${label}`);
  return Number(value);
}

function optionalDecimal(value, ...limits) {
  return value == null || value === '' ? null : decimal(value, ...limits);
}

function dateOnly(value) {
  required(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'Use a date in YYYY-MM-DD format');
  const date = new Date(`${value}T00:00:00Z`);
  required(!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value, 'Enter a valid date');
  return value;
}

function instant(value) {
  required(typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/i.test(value) && Number.isFinite(Date.parse(value)), 'Use a valid time with a timezone');
  return new Date(value).toISOString();
}

function clientKey(value) {
  required(typeof value === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(value), 'A retry key is required');
  return value;
}

function coords(body) {
  return { lat: decimal(body.lat, 'latitude', -90, 90), lng: decimal(body.lng, 'longitude', -180, 180) };
}

function httpsUrl(value) {
  try {
    const url = new URL(note(value, 2048));
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* Validation is reported consistently below. */ }
  throw new CrmError(422, 'Enter an HTTPS evidence link', BAD_INPUT);
}

async function territoryRep(sql, userId) {
  const [rep] = await sql`SELECT user_id,owner_id,source_label FROM crm_territory_reps WHERE user_id=${userId}`;
  return rep;
}

async function territoryScope(sql, user, admin) {
  const platform = Boolean(user.isFounder && admin?.isSuperAdmin);
  const rep = platform || user.role === 'TERRITORY_SUPER_ADMIN'
    ? await territoryRep(sql, user.id) : null;
  const manager = !rep && (platform || Boolean(user.permissions?.includes('territory.manage')));
  if (!manager && !rep) throw new CrmError(403, 'A confirmed territory assignment is required', 'TERRITORY_SCOPE_REQUIRED');
  return {
    kind: manager ? 'platform' : 'owner',
    manager, ownerId: rep?.owner_id || null, executiveId: user.id, label: rep?.source_label || null,
    actor: { id: user.id, fullName: user.fullName, email: user.email, platform },
  };
}

function managerOnly(scope) {
  if (!scope.manager) throw new CrmError(403, 'Territory management permission required', 'TERRITORY_MANAGEMENT_REQUIRED');
}

async function schoolFor(sql, scope, accountId, lock = false) {
  uuid(accountId);
  const [row] = await sql`
    SELECT t.*, a.name, a.owner_founder_id, a.phone, a.email, a.lifecycle_stage,
      current_rep.user_id AS executive_id, current_rep.source_label AS current_rep,
      p.address_line_1, p.postal_code, p.udise_code, p.board
    FROM crm_territory_schools t JOIN crm_accounts a ON a.id=t.account_id
    LEFT JOIN crm_territory_reps current_rep ON current_rep.owner_id=a.owner_founder_id
    LEFT JOIN crm_school_profiles p ON p.account_id=a.id
    WHERE a.id=${accountId} AND a.archived_at IS NULL AND (${scope.manager} OR a.owner_founder_id=${scope.ownerId})
    ${lock ? sql`FOR UPDATE OF a,t` : sql``}`;
  if (!row) throw new CrmError(404, 'School not found', 'NOT_FOUND');
  return row;
}

async function listSchools(sql, scope, query) {
  const q = note(query.q, 120);
  const district = note(query.district, 120);
  const mandal = note(query.mandal, 120);
  const cluster = note(query.cluster, 120);
  const priority = note(query.priority, 1);
  const pin = note(query.pin, 16);
  required(!pin || ['CANDIDATE','VERIFIED','UNVERIFIED'].includes(pin), 'Choose a campus pin state');
  const outcome = note(query.outcome, 25);
  required(!outcome || outcome === 'NO_VISIT' || TERRITORY_VISIT_FILTERS.includes(outcome), 'Choose a valid visit outcome filter');
  const after = note(query.after, 100);
  const limit = query.limit == null ? 40 : decimal(query.limit, 'page size', 1, 100);
  required(Number.isInteger(limit), 'Use a whole page size');
  const owner = scope.manager && query.owner ? uuid(query.owner) : null;
  const rows = await sql`
    SELECT t.source_id,t.account_id,t.school_name,t.district,t.mandal,t.locality,t.cluster,t.priority,t.score,
      t.pin_state,t.maps_url,t.mobile IS NOT NULL AS has_mobile,r.source_label AS current_rep,
      last_visit.visit_outcome AS last_outcome,last_visit.checkout_at AS last_visited_at
    FROM crm_territory_schools t JOIN crm_accounts a ON a.id=t.account_id
    LEFT JOIN crm_territory_reps r ON r.owner_id=a.owner_founder_id
    LEFT JOIN LATERAL (
      SELECT COALESCE(v.visit_outcome,'VISITED') AS visit_outcome,v.checkout_at
      FROM sales_visits v WHERE v.school_account_id=a.id AND v.status='COMPLETED'
      ORDER BY v.checkin_at DESC,v.id DESC LIMIT 1
    ) last_visit ON true
    WHERE a.archived_at IS NULL AND (${scope.manager} OR a.owner_founder_id=${scope.ownerId})
      AND (${owner}::uuid IS NULL OR r.user_id=${owner})
      AND (${after}::text IS NULL OR t.source_id > ${after})
      AND (${q}::text IS NULL OR t.school_name ILIKE ${`%${q || ''}%`} OR t.source_id ILIKE ${`%${q || ''}%`})
      AND (${district}::text IS NULL OR lower(btrim(t.district))=lower(${district}))
      AND (${mandal}::text IS NULL OR lower(btrim(t.mandal))=lower(${mandal}))
      AND (${cluster}::text IS NULL OR lower(t.cluster)=lower(${cluster}))
      AND (${pin}::text IS NULL OR t.pin_state=${pin})
      AND (${priority}::text IS NULL OR t.priority=${priority})
      AND (${outcome}::text IS NULL OR COALESCE(last_visit.visit_outcome,'NO_VISIT')=${outcome})
    ORDER BY t.source_id LIMIT ${limit + 1}`;
  return { rows: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].source_id : null };
}

async function listSchoolDistricts(sql, scope) {
  const rows = await sql`
    SELECT min(btrim(t.district)) AS district
    FROM crm_territory_schools t JOIN crm_accounts a ON a.id=t.account_id
    WHERE a.archived_at IS NULL AND (${scope.manager} OR a.owner_founder_id=${scope.ownerId})
      AND btrim(t.district) <> ''
    GROUP BY lower(btrim(t.district)) ORDER BY lower(btrim(t.district))`;
  return rows.map(({ district }) => district);
}

async function listSchoolMandals(sql, scope, query = {}) {
  const district = note(query.district, 120);
  const rows = await sql`
    SELECT min(btrim(t.mandal)) AS mandal
    FROM crm_territory_schools t JOIN crm_accounts a ON a.id=t.account_id
    WHERE a.archived_at IS NULL AND (${scope.manager} OR a.owner_founder_id=${scope.ownerId})
      AND (${district}::text IS NULL OR lower(btrim(t.district))=lower(${district}))
      AND btrim(t.mandal) <> ''
    GROUP BY lower(btrim(t.mandal)) ORDER BY lower(btrim(t.mandal))`;
  return rows.map(({ mandal }) => mandal);
}

async function getSchool(sql, scope, accountId) {
  return sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (tx) => {
    const school = await schoolFor(tx, scope, accountId);
    const contacts = await tx`
      SELECT id,full_name,role_title,phone,email,preferred_channel,do_not_contact FROM crm_contacts
      WHERE account_id=${accountId} AND archived_at IS NULL ORDER BY is_primary DESC, created_at DESC LIMIT 25`;
    const visits = await tx`
      SELECT id,checkin_at,checkout_at,status,visit_outcome,verification_status,notes,contact_name,visit_form
      FROM sales_visits WHERE school_account_id=${accountId} AND status IN ('CHECKED_IN','IN_PROGRESS','COMPLETED')
      ORDER BY checkin_at DESC LIMIT 25`;
    const events = await tx`
      SELECT id,kind,details,created_at FROM crm_territory_events WHERE account_id=${accountId} ORDER BY id DESC LIMIT 25`;
    const followups = await tx`
      SELECT id,action,due_at,contact_name,status,lead_id,crm_task_id FROM sales_followups
      WHERE account_id=${accountId} AND status IN ('OPEN','BREACHED') ORDER BY due_at LIMIT 20`;
    const demos = await tx`
      SELECT id,starts_at,ends_at,status,agenda FROM crm_demos WHERE account_id=${accountId} AND status='SCHEDULED'
      ORDER BY starts_at LIMIT 20`;
    const sales = scope.manager && !scope.actor.platform ? {} :
      await require('./visitPipeline').visitOpportunity(tx, accountId, school.owner_founder_id);
    const last = visits.find(v => v.status === 'COMPLETED');
    const { data, ...safe } = school;
    const denied = await tx`
      SELECT DISTINCT details->>'phone' AS phone FROM crm_territory_events WHERE account_id=${accountId}
      AND kind='OUTREACH_RESULT' AND details->>'result' IN ('WRONG_NUMBER','OPTED_OUT')`;
    const blocked = new Set(denied.map((row) => row.phone));
    const suppressMobile = blocked.has(school.mobile) ||
      school.mobile && contacts.some((contact) => contact.do_not_contact && indianMobile(contact.phone) === school.mobile);
    return {
      ...sales, last_outcome:last ? last.visit_outcome || 'VISITED' : null, last_visited_at:last?.checkout_at,
      ...safe, mobile: suppressMobile ? null : safe.mobile,
      contacts: contacts.map((contact) => ({ ...contact, do_not_contact: contact.do_not_contact || blocked.has(indianMobile(contact.phone)) })),
      visits, events, followups,demos,
      sources: ['Identity / directory source','Corroboration source','Contact source'].map((key) => data[key]).filter((url) => /^https?:\/\//i.test(url)),
      contact_evidence: data['Contact evidence'], principal: data.Principal === 'Not publicly available' ? null : data.Principal,
      open_research: data['Open research'], management: data.Management,
    };
  });
}

async function today(sql, scope, query = {}) {
  const kind = note(query.kind, 24);
  required(!kind || ['OVERDUE','APPOINTMENT','FIRST_CONTACT'].includes(kind), 'Choose a queue');
  const offset = decimal(query.offset ?? 0, 'offset', 0, 1000000);
  required(Number.isInteger(offset), 'Use a whole offset');
  const date = kolkataDate();
  const [result] = await sql`
    WITH owned AS (
      SELECT t.account_id,t.school_name,t.mandal,t.cluster,t.priority,t.score,t.pin_state
      FROM crm_territory_schools t JOIN crm_accounts a ON a.id=t.account_id
      WHERE a.archived_at IS NULL AND (${scope.manager} OR a.owner_founder_id=${scope.ownerId})
    ), queue AS (
      SELECT 'OVERDUE' AS kind, 1 AS rank, s.*, f.id, f.due_at AS at, f.action AS detail, f.lead_id, f.crm_task_id
      FROM sales_followups f JOIN owned s ON s.account_id=f.account_id
      WHERE f.status IN ('OPEN','BREACHED') AND f.due_at<now() AND (${scope.manager} OR f.executive_id=${scope.executiveId})
      UNION ALL
      SELECT 'APPOINTMENT', 2, s.*, v.id,
        CASE WHEN v.territory_confirmed_at IS NULL THEN v.revisit_reminder_at ELSE v.appointment_at END,
        CASE WHEN v.territory_confirmed_at IS NULL THEN 'Planned revisit' END, NULL::uuid, NULL::uuid
      FROM sales_visits v JOIN owned s ON s.account_id=v.school_account_id
      JOIN sales_field_days day ON day.id=v.field_day_id
      WHERE v.status='PLANNED' AND ((v.territory_confirmed_at IS NOT NULL AND v.appointment_at>=now())
        OR (v.revisit_reminder_at IS NOT NULL AND day.date>=${date}::date))
        AND (${scope.manager} OR v.executive_id=${scope.executiveId})
      UNION ALL
      SELECT 'APPOINTMENT', 2, s.*, d.id,d.starts_at,'SchoolIMS demo',d.enquiry_id,NULL::uuid FROM crm_demos d
      JOIN owned s ON s.account_id=d.account_id WHERE d.status='SCHEDULED' AND d.starts_at>=now()
        AND (${scope.manager} OR d.host_founder_id=${scope.ownerId})
      UNION ALL
      SELECT 'FIRST_CONTACT', 3, s.*, NULL::uuid, NULL::timestamptz, NULL::text, NULL::uuid, NULL::uuid FROM owned s
      WHERE s.priority='A' AND NOT EXISTS (
        SELECT 1 FROM crm_territory_events e WHERE e.account_id=s.account_id AND e.kind='OUTREACH_RESULT'
          AND e.details->>'result' IN ('SENT_MANUALLY','REPLIED','NO_REPLY','OPTED_OUT','WRONG_NUMBER')
      ) AND NOT EXISTS (
        SELECT 1 FROM sales_visits v WHERE v.school_account_id=s.account_id AND v.status='COMPLETED'
      )
    ), first_wins AS (
      SELECT DISTINCT ON (e.account_id) e.account_id,e.assigned_to,e.closed_at
      FROM enquiries e JOIN crm_accounts a ON a.id=e.account_id AND a.vertical='SCHOOL'
      WHERE e.outcome='WON' AND e.closed_at<=now()
      ORDER BY e.account_id,e.closed_at,e.id
    ), monthly_wins AS (
      SELECT assigned_to,count(*)::int AS won FROM first_wins
      WHERE closed_at >= (date_trunc('month', ${date}::date)::timestamp AT TIME ZONE 'Asia/Kolkata')
      GROUP BY assigned_to
    )
    SELECT
      (SELECT jsonb_build_object('schools',count(*)::int,
        'verified',count(*) FILTER(WHERE pin_state='VERIFIED')::int,
        'candidates',count(*) FILTER(WHERE pin_state='CANDIDATE')::int) FROM owned) AS campus,
      (SELECT jsonb_build_object('overdue',count(*) FILTER(WHERE kind='OVERDUE')::int,
        'appointments',count(*) FILTER(WHERE kind='APPOINTMENT')::int,
        'first_contacts',count(*) FILTER(WHERE kind='FIRST_CONTACT')::int) FROM queue) AS workload,
      COALESCE((SELECT jsonb_agg(to_jsonb(q) ORDER BY rank,at NULLS LAST,score DESC NULLS LAST,account_id,id)
        FROM (SELECT * FROM queue WHERE (${kind}::text IS NULL OR kind=${kind})
          ORDER BY rank,at NULLS LAST,score DESC NULLS LAST,account_id,id LIMIT 60 OFFSET ${offset}) q),'[]') AS rows,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('rep',r.source_label,'won',COALESCE(w.won,0))
        ORDER BY COALESCE(w.won,0) DESC,r.source_label) FROM crm_territory_reps r
        LEFT JOIN monthly_wins w ON w.assigned_to=r.owner_id),'[]'::jsonb) AS conversions,
      (SELECT jsonb_build_object('id',d.id,'date',d.date::text,'hub',d.territory_hub,
        'stops',route.stops,'status',d.status,'released',t.released_at IS NOT NULL)
        FROM sales_field_days d LEFT JOIN crm_territory_trips t ON t.field_day_id=d.id
        CROSS JOIN LATERAL (
          SELECT count(*)::int AS stops FROM sales_visits v JOIN owned s ON s.account_id=v.school_account_id
          WHERE v.field_day_id=d.id AND v.executive_id=d.executive_id AND v.status<>'SKIPPED'
        ) route
        WHERE d.territory_activity IS DISTINCT FROM 'OFFICE' AND d.date>=${date}::date
          AND d.status IN ('PLANNED','ACTIVE') AND d.executive_id=${scope.executiveId}
          AND (d.territory_activity='FIELD' OR route.stops>0)
        ORDER BY d.date LIMIT 1) AS next_field_day`;
  return { date, manager: scope.manager, budget_approver: scope.manager && scope.actor.platform, label: scope.label, target:20, ...result };
}

async function writeEvent(tx, scope, accountId, kind, details, key = null) {
  const [event] = await tx`
    INSERT INTO crm_territory_events(account_id,actor_id,kind,details,client_key)
    VALUES (${accountId},${scope.actor.id},${kind},${tx.json(details)},${key})
    ON CONFLICT (actor_id,client_key) DO NOTHING RETURNING id,kind,details,created_at`;
  if (event) return event;
  const [prior] = await tx`
    SELECT id,kind,details,created_at FROM crm_territory_events
    WHERE actor_id=${scope.actor.id} AND client_key=${key} AND account_id=${accountId} AND kind=${kind}`;
  if (!prior) throw new CrmError(409, 'Retry key belongs to another action', 'RETRY_KEY_CONFLICT');
  return prior;
}

async function schoolEvent(sql, scope, accountId, body) {
  const kind = body.kind;
  const key = clientKey(body.client_key);
  return sql.begin(async (tx) => {
    const school = await schoolFor(tx, scope, accountId, true);
    let details;
    switch (kind) {
      case 'ISSUE_REPORTED':
        required(ISSUE_REASONS.includes(body.reason) && note(body.notes), 'Choose a school issue and enter what needs to be checked');
        details = { reason: body.reason, notes: note(body.notes), prior_pin: { state: school.pin_state, lat: school.lat, lng: school.lng } };
        break;
      case 'ISSUE_RESOLVED': {
        managerOnly(scope);
        const issueId = String(body.issue_id || '');
        required(/^\d+$/.test(issueId) && note(body.notes), 'Choose an issue and record the resolution');
        const [issue] = await tx`SELECT id FROM crm_territory_events WHERE id=${issueId} AND account_id=${accountId} AND kind='ISSUE_REPORTED'`;
        if (!issue) throw new CrmError(404, 'School issue not found', 'NOT_FOUND');
        const [resolved] = await tx`SELECT id FROM crm_territory_events WHERE account_id=${accountId} AND kind='ISSUE_RESOLVED' AND details->>'issue_id'=${issueId}`;
        if (resolved) return { id: resolved.id, kind };
        details = { issue_id: issueId, notes: note(body.notes) };
        break;
      }
      case 'WHATSAPP_PREFLIGHT':
      case 'WHATSAPP_OPENED':
      case 'OUTREACH_RESULT': {
        const phone = indianMobile(body.phone || school.mobile);
        const [policy] = phone ? await tx`
          SELECT EXISTS (SELECT 1 FROM crm_contacts c WHERE c.account_id=${accountId} AND c.archived_at IS NULL
            AND c.do_not_contact AND regexp_replace(COALESCE(c.phone,''),'[^0-9]','','g') IN (${phone.slice(1)},${phone.slice(3)}))
          OR EXISTS (SELECT 1 FROM crm_territory_events e WHERE e.account_id=${accountId} AND e.kind='OUTREACH_RESULT'
            AND e.details->>'phone'=${phone} AND e.details->>'result' IN ('OPTED_OUT','WRONG_NUMBER')) AS blocked` : [];
        const [contact] = phone && phone !== school.mobile ? await tx`
          SELECT id FROM crm_contacts WHERE account_id=${accountId} AND archived_at IS NULL AND NOT do_not_contact
            AND regexp_replace(COALESCE(phone,''),'[^0-9]','','g') IN (${phone.slice(1)},${phone.slice(3)}) LIMIT 1` : [];
        required(phone && (phone === school.mobile || contact), 'Select a school mobile number from the saved contacts');
        if (kind !== 'OUTREACH_RESULT') required(!policy?.blocked, 'This number is marked as unavailable for outreach');
        if (kind === 'WHATSAPP_PREFLIGHT') return { allowed: true };
        if (kind === 'OUTREACH_RESULT') required(OUTREACH_RESULTS.includes(body.result), 'Choose the outreach result');
        details = { phone, result: kind === 'OUTREACH_RESULT' ? body.result : null, notes: note(body.notes) };
        break;
      }
      default:
        throw new CrmError(422, 'Unknown school action', BAD_INPUT);
    }
    const [prior] = await tx`SELECT id,kind FROM crm_territory_events WHERE account_id=${accountId} AND actor_id=${scope.actor.id} AND client_key=${key}`;
    if (prior) {
      if (prior.kind !== kind) throw new CrmError(409, 'Retry key belongs to another action', 'RETRY_KEY_CONFLICT');
      return prior;
    }
    if (kind === 'ISSUE_REPORTED' && ['WRONG_PIN','CLOSED','MOVED'].includes(body.reason)) {
      await tx`UPDATE crm_territory_schools SET pin_state='UNVERIFIED' WHERE account_id=${accountId}`;
      await tx`UPDATE school_sales_profiles SET lat=NULL,lng=NULL,updated_at=now() WHERE account_id=${accountId}`;
      await invalidateRoutes(tx, accountId);
    }
    if ((!scope.manager || scope.actor.platform) && kind === 'OUTREACH_RESULT' && !['WRONG_NUMBER','OPTED_OUT'].includes(body.result)) {
      const leads = await tx`SELECT id,row_version FROM enquiries e WHERE account_id=${accountId}
        AND assigned_to=${school.owner_founder_id} AND outcome='OPEN' AND crm_school_sales_class(e)='SCHOOL' LIMIT 2 FOR UPDATE`;
      required(!body.next_step || leads.length === 1, 'The opportunity changed. Refresh the school before saving.');
      if (leads.length === 1) {
        const [lead] = leads;
        const work = { kind:'owner', founderId:school.owner_founder_id, actor:scope.actor, canWrite:true };
        const inbound = body.result === 'REPLIED';
        await require('./salesCrm').logActivity({begin:(fn)=>fn(tx)},work,lead.id,{
          expected_version:lead.row_version, activity_type:'CUSTOMER_MESSAGE',
          contact_outcome:inbound ? 'RECEIVED' : body.result === 'NO_REPLY' ? 'NO_ANSWER' : 'SENT',
          direction:inbound ? 'INBOUND' : 'OUTBOUND', summary:details.notes || 'WhatsApp · ' + body.result,
        });
        if (body.next_step) await require('./salesProgress').confirmStep(tx,work,lead.id,body.next_step);
        if (inbound) await require('./salesProgress').advance(tx,work,lead.id);
      }
    }
    return writeEvent(tx, scope, accountId, kind, details, key);
  });
}

async function setPin(sql, scope, accountId, body) {
  const point = coords(body);
  const key = clientKey(body.client_key);
  const method = body.method;
  required(['GPS','OFFICIAL','OPENSTREETMAP'].includes(method), 'Choose the campus evidence source');
  if (method !== 'GPS') managerOnly(scope);
  const evidence = method === 'GPS' ? null : httpsUrl(body.evidence);
  if (method === 'OPENSTREETMAP') required(new URL(evidence).hostname === 'www.openstreetmap.org', 'Use the OpenStreetMap school object link');
  const accuracy = method === 'GPS' ? decimal(body.accuracy, 'GPS accuracy (1–50 m)', 1, 50) : null;
  const capturedAt = method === 'GPS' ? instant(body.captured_at) : null;
  const state = method === 'OPENSTREETMAP' ? 'CANDIDATE' : 'VERIFIED';
  return sql.begin(async (tx) => {
    const school = await schoolFor(tx, scope, accountId, true);
    const [prior] = await tx`SELECT id,kind FROM crm_territory_events WHERE account_id=${accountId} AND actor_id=${scope.actor.id} AND client_key=${key}`;
    if (prior) {
      if (prior.kind !== 'PIN_CHANGED') throw new CrmError(409, 'Retry key belongs to another action', 'RETRY_KEY_CONFLICT');
      return { pin_state: school.pin_state, lat: school.lat, lng: school.lng };
    }
    if (capturedAt) {
      const age = Date.now() - Date.parse(capturedAt);
      required(age >= -60_000 && age <= 10 * 60_000, 'Capture a fresh on-site GPS fix');
      if (school.pin_state === 'VERIFIED' && !scope.manager) {
        required(proximityMeters(point.lat, point.lng, school.lat, school.lng) <= 150,
          'Report the inaccurate pin for review before moving a verified campus');
      }
    }
    if (state === 'CANDIDATE' && school.pin_state === 'VERIFIED') {
      throw new CrmError(409, 'This campus already has a verified pin', 'ALREADY_VERIFIED');
    }
    await tx`UPDATE crm_territory_schools SET pin_state=${state},lat=${point.lat},lng=${point.lng},
      pin_source=${evidence || 'GPS'},pin_accuracy_m=${accuracy},pin_captured_at=${capturedAt},
      pin_reviewed_by=${scope.actor.id},pin_reviewed_at=now() WHERE account_id=${accountId}`;
    if (state === 'VERIFIED') {
      await invalidateRoutes(tx, accountId);
      await tx`INSERT INTO school_sales_profiles(account_id,lat,lng) VALUES (${accountId},${point.lat},${point.lng})
        ON CONFLICT (account_id) DO UPDATE SET lat=EXCLUDED.lat,lng=EXCLUDED.lng,updated_at=now()`;
    }
    await writeEvent(tx, scope, accountId, 'PIN_CHANGED', {
      ...point, previous_state: school.pin_state, method, evidence, accuracy, captured_at: capturedAt,
    }, key);
    return { pin_state: state, ...point };
  });
}

async function logVisit(sql, scope, accountId, body) {
  if (body.expected_actor_id && body.expected_actor_id !== scope.actor.id) {
    throw new CrmError(403, 'This offline visit belongs to another signed-in account', 'DRAFT_OWNER_MISMATCH');
  }
  const outcome = body.outcome;
  required(body.visit_form != null || VISIT_OUTCOMES.includes(outcome), 'Choose the visit outcome');
  const key = clientKey(body.client_key);
  const performedAt = body.event_time ? instant(body.event_time) : new Date().toISOString();
  const elapsed = Date.now() - Date.parse(performedAt);
  required(elapsed >= -60_000 && elapsed <= 7 * 86400_000, 'Visit time must be within the last seven days');
  const action = note(body.next_action, 160);
  const needsFollowup = body.visit_form == null && ['INTERESTED','DM_UNAVAILABLE','FOLLOW_UP_REQUIRED','DEMO_COMPLETED','REVISIT_REQUIRED'].includes(outcome);
  const followAt = body.follow_at ? instant(body.follow_at) : null;
  required(!needsFollowup || (action && followAt && followAt > performedAt), 'Enter a next action and a follow-up time after the visit');
  const point = body.gps ? coords(body.gps) : null;
  const accuracy = point ? optionalDecimal(body.gps.accuracy, 'GPS accuracy', 1, 10000) : null;
  const captureTime = point ? instant(body.gps.captured_at) : null;
  const usableFix = point && accuracy != null && accuracy <= 50 && Math.abs(Date.parse(performedAt) - Date.parse(captureTime)) <= 60_000;
  const fallbackReason = note(body.location_note, 300);
  const contactName = note(body.contact_name, 120);
  const notes = note(body.notes, 3000);
  const qualification = {};
  for (const [field, values] of Object.entries({
    need: ['HIGH','MEDIUM','LOW'], authority: ['DECISION_MAKER','INFLUENCER','UNKNOWN'],
    budget: ['AVAILABLE','UNKNOWN','UNAVAILABLE'], timeline: ['IMMEDIATE','<30_DAYS','LATER'], engagement: ['HIGH','MEDIUM','LOW'],
  })) {
    if (body.qualification?.[field]) {
      required(values.includes(body.qualification[field]), 'Invalid visit qualification');
      qualification[field] = body.qualification[field];
    }
  }
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(performedAt));
  return sql.begin(async (tx) => {
    const school = await schoolFor(tx, scope, accountId, true);
    const [prior] = await tx`
      SELECT id,details FROM crm_territory_events WHERE account_id=${accountId} AND actor_id=${scope.actor.id} AND client_key=${key}`;
    if (prior) {
      const [visit] = prior.details.visit_id
        ? await tx`SELECT id,status,visit_outcome FROM sales_visits WHERE id=${prior.details.visit_id}` : [];
      if (!visit) throw new CrmError(409, 'Retry key belongs to another action', 'RETRY_KEY_CONFLICT');
      return visit;
    }
    const distance = usableFix && school.pin_state === 'VERIFIED'
      ? proximityMeters(point.lat, point.lng, school.lat, school.lng) : null;
    const verification = verifyProximity(distance);
    required((usableFix && verification !== 'OUTSIDE') || fallbackReason, 'Capture an accurate GPS fix or record why the visit location could not be verified');
    const executiveId = school.executive_id;
    required(executiveId, 'A confirmed school assignment is required to log a visit');
    await tx`INSERT INTO sales_field_days(executive_id,executive_name,date,status,started_at,client_key)
      VALUES (${executiveId},${school.current_rep},${date},'ACTIVE',${performedAt},${`territory:${executiveId}:${date}`})
      ON CONFLICT (executive_id,date) DO NOTHING`;
    const [day] = await tx`SELECT * FROM sales_field_days WHERE executive_id=${executiveId} AND date=${date} FOR UPDATE`;
    const [planned] = await tx`SELECT * FROM sales_visits WHERE field_day_id=${day.id} AND executive_id=${executiveId} AND school_account_id=${accountId}
      AND status='PLANNED' ORDER BY sequence_number LIMIT 1 FOR UPDATE`;
    if (day.status === 'PLANNED' && (day.territory_activity === 'FIELD' || planned)) {
      throw new CrmError(409, 'Start the approved field day before recording route visits.', 'FIELD_DAY_NOT_STARTED');
    }
    const leads = await tx`SELECT id FROM enquiries e WHERE account_id=${accountId} AND assigned_to=${school.owner_founder_id} AND outcome='OPEN' AND crm_school_sales_class(e)='SCHOOL' LIMIT 2`;
    const lead = leads.length === 1 ? leads[0] : null;
    const principal = school.data?.Principal === 'Not publicly available' ? null : school.data?.Principal;
    const form = body.visit_form == null ? null : await prepareSchoolVisit(tx, body.visit_form, accountId,
      { visitDate: date, today: kolkataDate(), latest: kolkataDate(90), principal });
    const CRMOutcome = form ? form.outcome : outcome === 'VISITED' ? null : outcome;
    const details = form ? form.qualification : qualification;
    const met = form ? form.contactName : contactName;
    const visitNotes = form ? form.reason || notes : notes;
    const followup = form ? form.followup : followAt && action ? { action, due_at: followAt, notes } : null;
    const formData = form ? tx.json(form.form) : null;
    const { priority, reasons } = scoreQualification(details);
    const [visit] = planned
      ? await tx`UPDATE sales_visits SET status='COMPLETED',checkin_at=${performedAt},checkout_at=${performedAt},visit_outcome=${CRMOutcome},
          checkin_lat=${point?.lat ?? null},checkin_lng=${point?.lng ?? null},gps_accuracy=${accuracy},
          verification_status=${verification},proximity_distance_m=${distance},remote_reason=${fallbackReason},
          contact_name=CASE WHEN ${Boolean(form)} THEN ${met}::text ELSE COALESCE(${met},contact_name) END,
          notes=${visitNotes},qualification=${tx.json(details)},visit_form=${formData},
          priority=${priority},priority_reasons=${tx.json(reasons)},lead_id=COALESCE(lead_id,${lead?.id || null}),updated_at=now()
          WHERE id=${planned.id} RETURNING id,status,visit_outcome`
      : await tx`INSERT INTO sales_visits(executive_id,field_day_id,school_account_id,lead_id,status,planned,unplanned,sequence_number,
          checkin_at,checkout_at,visit_outcome,checkin_lat,checkin_lng,gps_accuracy,verification_status,proximity_distance_m,remote_reason,
          contact_name,notes,qualification,visit_form,priority,priority_reasons,client_key)
          SELECT ${executiveId},${day.id},${accountId},${lead?.id || null},'COMPLETED',false,true,COALESCE(max(sequence_number),0)+1,
          ${performedAt},${performedAt},${CRMOutcome},${point?.lat ?? null},${point?.lng ?? null},${accuracy},${verification},${distance},
          ${fallbackReason},${met},${visitNotes},${tx.json(details)},${formData},${priority},${tx.json(reasons)},${`territory:${scope.actor.id}:${key}`}
          FROM sales_visits WHERE field_day_id=${day.id} RETURNING id,status,visit_outcome`;
    if (followup) {
      await tx`INSERT INTO sales_followups(visit_id,account_id,lead_id,executive_id,action,due_at,contact_name,notes)
        VALUES (${visit.id},${accountId},${lead?.id || null},${executiveId},${followup.action},${followup.due_at},${met},${followup.notes || null})`;
    }
    await tx`INSERT INTO sales_visit_events(visit_id,event_type,label,actor_id,metadata)
      VALUES (${visit.id},'COMPLETED','Visit logged',${scope.actor.id},${tx.json({ outcome: CRMOutcome || 'VISITED', verification, capture_time: captureTime })})`;
    await tx`UPDATE sales_field_days SET visited_count=visited_count+1,demo_count=demo_count+${form?.form.outcome === 'DEMO' ? 1 : 0},
      status=CASE WHEN status='PLANNED' THEN 'ACTIVE' ELSE status END,
      started_at=COALESCE(started_at,${performedAt}),updated_at=now() WHERE id=${day.id}`;
    await tx`INSERT INTO school_sales_profiles(account_id,visit_count,last_visit_at) VALUES (${accountId},1,${performedAt})
      ON CONFLICT(account_id) DO UPDATE SET visit_count=school_sales_profiles.visit_count+1,
      last_visit_at=GREATEST(school_sales_profiles.last_visit_at,EXCLUDED.last_visit_at),updated_at=now()`;
    const loggedOutcome = CRMOutcome || 'VISITED';
    const leadId = await require('./visitPipeline').linkVisit(tx, scope.actor, {
      ...visit, lead_id:lead?.id, school_account_id:accountId, visit_form:form?.form, notes:visitNotes,
    }, performedAt, school.owner_founder_id, form?.form.next_visit_date ? form.form.next_visit_date+'T08:00:00+05:30' : null, scope.manager && !scope.actor.platform ? undefined : body.visit_form?.next_step);
    if (form) await scheduleSchoolRevisit(tx, { ...visit, executive_id: executiveId, school_account_id: accountId,
      lead_id: leadId, contact_name: met, priority }, form.form.next_visit_date, scope.actor, true);
    await writeEvent(tx, scope, accountId, 'VISIT_LOGGED', {
      visit_id: visit.id, outcome: loggedOutcome, follow_at: followup?.due_at || null,
      ...(form ? { next_visit_date: form.form.next_visit_date } : {}),
    }, key);
    return visit;
  });
}

async function invalidateRoutes(tx, accountId) {
  await tx`UPDATE crm_territory_trips SET released_at=NULL,signature='' WHERE field_day_id IN (
    SELECT d.id FROM sales_visits v JOIN sales_field_days d ON d.id=v.field_day_id
    WHERE v.school_account_id=${accountId} AND d.status='PLANNED'
  )`;
}

async function addContact(sql, scope, accountId, body) {
  const name = note(body.full_name, 120);
  const email = note(body.email, 254);
  const phone = body.phone ? indianMobile(body.phone) : null;
  required(name && (phone || email), 'Enter the decision-maker name and a mobile number or email');
  required(!body.phone || phone, 'Enter a valid Indian mobile number');
  const contact = normalizeContact({ full_name:name, phone, email, role_title:note(body.role_title,120) || 'Principal',
    is_decision_maker:true }, 'IN');
  required(contact.valid, 'Enter valid contact details');
  return sql.begin(async (tx) => {
    await schoolFor(tx, scope, accountId, true);
    const [known] = await tx`SELECT id,full_name FROM crm_contacts WHERE account_id=${accountId} AND archived_at IS NULL
      AND ((${phone}::text IS NOT NULL AND regexp_replace(COALESCE(phone,''),'[^0-9]','','g') IN
          (${phone?.slice(1) || null},${phone?.slice(3) || null})) OR (${email}::text IS NOT NULL AND lower(email)=lower(${email}))) LIMIT 1`;
    if (known) return known;
    const result = await addNormalizedContact(tx, scope, accountId, contact, 'territory_field');
    await writeAudit(tx, scope.actor, 'crm_contact', 'CREATE', result.id, { account_id:accountId, source:'territory_field' });
    return { id:result.id,full_name:result.full_name };
  });
}

async function completeFollowup(sql, scope, accountId, id) {
  uuid(id);
  return sql.begin(async (tx) => {
    const school = await schoolFor(tx, scope, accountId, true);
    const [row] = await tx`UPDATE sales_followups SET status='DONE',updated_at=now() WHERE id=${id}
      AND account_id=${accountId} AND executive_id=${school.executive_id} AND status IN ('OPEN','BREACHED') RETURNING id,crm_task_id`;
    if (!row) {
      const [done] = await tx`SELECT id FROM sales_followups WHERE id=${id} AND account_id=${accountId}
        AND executive_id=${school.executive_id} AND status='DONE'`;
      if (done) return done;
      throw new CrmError(404, 'Open follow-up not found', 'NOT_FOUND');
    }
    if (row.crm_task_id && (await tx`SELECT id FROM enquiries WHERE next_action_task_id=${row.crm_task_id} AND outcome='OPEN'`).length) {
      throw new CrmError(409,'Open the deal and schedule the next action before completing this task','NEXT_ACTION_REQUIRED');
    }
    if (row.crm_task_id) await tx`UPDATE crm_tasks SET status='COMPLETED',completed_at=now(),updated_at=now()
      WHERE id=${row.crm_task_id} AND owner_founder_id=${school.owner_founder_id} AND status IN ('OPEN','IN_PROGRESS')`;
    await writeEvent(tx, scope, accountId, 'FOLLOWUP_COMPLETED', { followup_id:id });
    return { id:row.id };
  });
}

async function bookDemo(sql, scope, accountId, body) {
  const starts = instant(body.starts_at);
  required(Date.parse(starts) > Date.now(), 'Choose a future demo time');
  const agenda = note(body.agenda, 500);
  const key = clientKey(body.client_key);
  return sql.begin(async (tx) => {
    const school = await schoolFor(tx, scope, accountId, true);
    const [prior] = await tx`SELECT kind,details FROM crm_territory_events
      WHERE account_id=${accountId} AND actor_id=${scope.actor.id} AND client_key=${key}`;
    if (prior?.kind === 'DEMO_BOOKED') return prior.details;
    if (prior) throw new CrmError(409,'Retry key belongs to another action','RETRY_KEY_CONFLICT');
    const [existing] = await tx`SELECT id FROM crm_demos WHERE account_id=${accountId} AND status='SCHEDULED' AND starts_at=${starts}`;
    if (existing) return { demo_id:existing.id,starts_at:starts };
    const candidates = await tx`SELECT id,row_version FROM enquiries e WHERE account_id=${accountId} AND assigned_to=${school.owner_founder_id}
      AND outcome='OPEN' AND crm_school_sales_class(e)='SCHOOL' LIMIT 2 FOR UPDATE`;
    required(candidates.length < 2, 'Choose the opportunity in Deal pipeline to book this demo');
    let [lead] = candidates;
    if (!lead) {
      const [contact] = await tx`SELECT phone,email FROM crm_contacts WHERE account_id=${accountId} AND archived_at IS NULL
        AND NOT do_not_contact AND (phone IS NOT NULL OR email IS NOT NULL) ORDER BY is_primary DESC,created_at LIMIT 1`;
      const normalized = { ...normalizeSchool({school_name:school.school_name,country:'IN',phone:contact?.phone||school.mobile||school.phone,
        email:contact?.email||school.email}),contacts:[] };
      const result = await maybeEnquiry(tx,{id:accountId},normalized,school.owner_founder_id);
      required(result.enquiry?.id,'Save a school or decision-maker phone number or email before booking the demo');
      [lead] = await tx`SELECT id,row_version FROM enquiries WHERE id=${result.enquiry.id} AND assigned_to=${school.owner_founder_id}`;
      required(lead,'The existing CRM enquiry needs owner reconciliation before booking this demo');
    }
    const ends=new Date(Date.parse(starts)+15*60_000).toISOString();
    // The reusable CRM command joins the same transaction as the territory access lock and event.
    const demo = await scheduleDemo({begin:(command)=>command(tx)},{
      kind:'owner',founderId:school.owner_founder_id,canWrite:true,actor:scope.actor,
    },lead.id,{expected_version:lead.row_version,starts_at:starts,ends_at:ends,timezone:'Asia/Kolkata',
      host_founder_id:school.owner_founder_id,agenda});
    const work = { kind:'owner', founderId:school.owner_founder_id, canWrite:true, actor:scope.actor };
    if (!scope.manager || scope.actor.platform) {
      if (body.next_step) await require('./salesProgress').confirmStep(tx,work,lead.id,body.next_step);
      await require('./salesProgress').advance(tx,work,lead.id);
    }
    const detail={demo_id:demo.id,starts_at:starts,ends_at:ends,agenda};
    await writeEvent(tx,scope,accountId,'DEMO_BOOKED',detail,key);
    return detail;
  });
}

async function transfer(sql, schoolSql, scope, accountId, body) {
  managerOnly(scope);
  const target = uuid(body.executive_id);
  const reason = note(body.reason);
  required(reason, 'Enter the transfer reason');
  const [active] = await schoolSql`SELECT id FROM internal_users WHERE id=${target} AND status='ACTIVE'
    AND role IN ('TERRITORY_SUPER_ADMIN','FOUNDER','SUPER_ADMIN')`;
  if (!active) throw new CrmError(422, 'The receiving rep must have an active territory account', 'BAD_REP_BINDINGS');
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('schoolims-territory-transfer')::bigint)`;
    const school = await schoolFor(tx, scope, accountId, true);
    const [destination] = await tx`SELECT owner_id FROM crm_territory_reps WHERE user_id=${target}`;
    if (!destination) throw new CrmError(422, 'The receiving rep has no confirmed territory', 'BAD_REP_BINDINGS');
    if (destination.owner_id === school.owner_founder_id) return { changed: false };
    const stops = await tx`
      SELECT v.id,v.field_day_id,d.date::text AS date,v.appointment_at,v.revisit_reminder_at,v.revisit_reminded_at FROM sales_visits v JOIN sales_field_days d ON d.id=v.field_day_id
      WHERE v.school_account_id=${accountId} AND v.status='PLANNED' AND d.date>=${kolkataDate()}::date
      ORDER BY d.date,v.id FOR UPDATE OF v`;
    await tx`UPDATE crm_accounts SET owner_founder_id=${destination.owner_id},updated_at=now() WHERE id=${accountId}`;
    await tx`UPDATE enquiries SET assigned_to=${destination.owner_id},updated_at=now(),row_version=row_version+1 WHERE account_id=${accountId} AND outcome='OPEN'`;
    await tx`UPDATE crm_demos SET host_founder_id=${destination.owner_id},updated_at=now()
      WHERE account_id=${accountId} AND status='SCHEDULED' AND starts_at>now() AND host_founder_id=${school.owner_founder_id}`;
    await tx`UPDATE sales_followups SET executive_id=${target},updated_at=now() WHERE account_id=${accountId} AND status IN ('OPEN','BREACHED')`;
    await tx`UPDATE crm_tasks SET owner_founder_id=${destination.owner_id},updated_at=now()
      WHERE status IN ('OPEN','IN_PROGRESS') AND (account_id=${accountId} OR enquiry_id IN(SELECT id FROM enquiries WHERE account_id=${accountId}))`;
    for (const stop of stops) {
      await tx`INSERT INTO sales_field_days(executive_id,date,status,started_at,client_key)
        VALUES (${target},${stop.date},'PLANNED',NULL,${`transfer:${target}:${stop.date}`})
        ON CONFLICT(executive_id,date) DO NOTHING`;
      const [day] = await tx`SELECT id,status FROM sales_field_days WHERE executive_id=${target} AND date=${stop.date} FOR UPDATE`;
      if (day.status === 'COMPLETED') throw new CrmError(409, 'The receiving rep already closed a day with a transferred stop', 'TRANSFER_DAY_CLOSED');
      const [duplicate] = await tx`SELECT id FROM sales_visits WHERE field_day_id=${day.id} AND school_account_id=${accountId} AND id<>${stop.id} AND status<>'SKIPPED' LIMIT 1`;
      if (duplicate) {
        if (stop.revisit_reminder_at && !stop.revisit_reminded_at) {
          await tx`UPDATE sales_visits SET revisit_reminder_at=COALESCE(revisit_reminder_at,${stop.revisit_reminder_at}) WHERE id=${duplicate.id}`;
        }
        await tx`UPDATE sales_visits SET status='SKIPPED',updated_at=now() WHERE id=${stop.id}`;
      } else {
        const [position] = await tx`SELECT COALESCE(max(sequence_number),0)+1 AS number FROM sales_visits WHERE field_day_id=${day.id}`;
        await tx`UPDATE sales_visits SET executive_id=${target},field_day_id=${day.id},sequence_number=${position.number},updated_at=now() WHERE id=${stop.id}`;
        await tx`UPDATE sales_field_days SET planned_count=planned_count+1,updated_at=now() WHERE id=${day.id}`;
      }
      await tx`UPDATE sales_field_days SET planned_count=greatest(planned_count-1,0),updated_at=now() WHERE id=${stop.field_day_id}`;
      await tx`UPDATE crm_territory_trips SET released_at=NULL,signature='',updated_at=now() WHERE field_day_id IN (${day.id},${stop.field_day_id})`;
    }
    const details = { from_owner: school.owner_founder_id, to_owner: destination.owner_id, reason, future_stops: stops.length };
    await writeAudit(tx, scope.actor, 'crm_account', 'TERRITORY_TRANSFER', accountId, details);
    await writeEvent(tx, scope, accountId, 'TRANSFERRED', { reason, future_stops: stops.length });
    return { changed: true, future_stops: stops.length };
  });
}

module.exports = {
  required, uuid, note, decimal, optionalDecimal, dateOnly, instant, clientKey, coords, httpsUrl,
  territoryRep, territoryScope, managerOnly, schoolFor, listSchools, listSchoolDistricts, listSchoolMandals, getSchool, today, schoolEvent, setPin, logVisit, addContact, completeFollowup, bookDemo, transfer,
};
