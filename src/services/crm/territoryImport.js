const { randomUUID } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const { CrmError } = require('./errors');
const { stableHash } = require('./helpers');
const { maybeEnquiry } = require('./prospects');
const { writeAudit } = require('./contactService');
const { REP_LABELS } = require('./territorySource');

const SCOPED_ROLE = 'TERRITORY_SUPER_ADMIN';

async function directoryUsers(sql) {
  return sql`
    SELECT id, full_name, email, employee_id, role FROM internal_users
    WHERE status = 'ACTIVE' AND role IN ('FOUNDER','SUPER_ADMIN','TERRITORY_SUPER_ADMIN','SALES_EXECUTIVE','SALES_MANAGER')
    ORDER BY full_name, id LIMIT 200`;
}

async function resolveBindings(schoolSql, crmSql, actorId, input) {
  const ids = REP_LABELS.map((label) => input?.[label]);
  if (ids.some((id) => typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) ||
      new Set(ids).size !== ids.length || ids.includes(actorId)) {
    throw new CrmError(422, 'Choose three distinct active accounts other than your own', 'BAD_REP_BINDINGS');
  }
  const users = await directoryUsers(schoolSql);
  const bindings = await crmSql`SELECT user_id, owner_id, source_label FROM crm_territory_reps`;
  const [legacyColumns] = await schoolSql`
    SELECT EXISTS(SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='founders' AND column_name='user_id') AS available`;
  const legacy = legacyColumns?.available ? await schoolSql`
    SELECT f.id, u.id AS user_id FROM founders f
    JOIN internal_users u ON f.user_id IN (u.id,u.auth_user_id) OR f.id=u.id
    WHERE u.id = ANY(${ids}::uuid[]) AND f.is_active = true` : [];
  return REP_LABELS.map((label, index) => {
    const user = users.find((row) => row.id === ids[index]);
    if (!user) throw new CrmError(422, `${label}'s directory account is inactive or unavailable`, 'BAD_REP_BINDINGS');
    const existing = bindings.find((row) => row.source_label === label || row.user_id === user.id);
    if (existing && (existing.user_id !== user.id || existing.source_label !== label)) {
      throw new CrmError(409, `${label}'s allocation already has a confirmed account. Transfer schools from the territory instead.`, 'REP_ALREADY_BOUND');
    }
    const founderIds = [...new Set(legacy.filter((row) => row.user_id === user.id).map((row) => row.id))];
    if (founderIds.length > 1 && !existing) throw new CrmError(409, `${label}'s account has multiple CRM owner identities`, 'AMBIGUOUS_OWNER');
    return { ...user, source_label: label, owner_id: existing?.owner_id || founderIds[0] || user.id };
  });
}

function batches(rows, size = 80) {
  const parts = [];
  for (let index = 0; index < rows.length; index += size) parts.push(rows.slice(index,index+size));
  return parts;
}

function encodePreview(payload) {
  return { encoding:'gzip-json', content:gzipSync(JSON.stringify(payload)).toString('base64') };
}
function decodePreview(payload) {
  return payload.encoding === 'gzip-json'
    ? JSON.parse(gunzipSync(Buffer.from(payload.content,'base64'),{maxOutputLength:32*1024*1024}).toString('utf8'))
    : payload;
}

async function matchSchools(sql, source, reps) {
  const targets = source.schools.filter((row) => row.rep).map((row) => ({
    source_id: row.source_id, udise: row.normalized.udise_code, name: row.normalized.school_name_normalized,
    district: row.normalized.location.district_normalized, mandal: row.normalized.location.mandal_normalized,
    location: row.normalized.location.location_key, phone: row.normalized.phones[0]?.normalized || null,
    email: row.normalized.emails[0]?.normalized || null,
  }));
  const results = [];
  for (const batch of batches(targets)) results.push(...await sql`
    SELECT x.source_id, t.account_id AS bound_account, bound.archived_at AS bound_archived,
      COALESCE(matches.accounts, '[]'::jsonb) AS matches,
      CASE WHEN t.account_id IS NOT NULL THEN false ELSE EXISTS (
        SELECT 1 FROM crm_school_customer_directory d
        WHERE (d.school_name_normalized = x.name AND d.location_key = x.location)
          OR (x.phone IS NOT NULL AND d.phones @> ARRAY[x.phone])
          OR (x.email IS NOT NULL AND d.emails @> ARRAY[x.email])
      ) END AS customer_match,
      CASE WHEN t.account_id IS NOT NULL THEN false ELSE EXISTS (
        SELECT 1 FROM enquiries e WHERE e.account_id IS NULL AND e.outcome='OPEN' AND
          ((x.email IS NOT NULL AND lower(e.email)=lower(x.email)) OR lower(trim(e.organization))=x.name)
      ) END AS unlinked_enquiry
    FROM jsonb_to_recordset(${sql.json(batch)}::jsonb)
      AS x(source_id text, udise text, name text, district text, mandal text, location text, phone text, email text)
    LEFT JOIN crm_territory_schools t USING (source_id)
    LEFT JOIN crm_accounts bound ON bound.id=t.account_id
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(hit)) AS accounts FROM (
        SELECT DISTINCT a.id, a.name, a.owner_founder_id, a.account_type, a.archived_at, a.row_version,
          p.udise_code, (x.udise IS NOT NULL AND p.udise_code=x.udise AND p.udise_valid) AS exact_udise,
          ((p.district_normalized IS NOT NULL AND p.district_normalized=x.district)
            OR p.school_name_normalized=x.name) AS compatible_identity,
          EXISTS (SELECT 1 FROM crm_territory_schools used WHERE used.account_id=a.id AND used.source_id<>x.source_id) AS already_bound
        FROM crm_school_profiles p JOIN crm_accounts a ON a.id=p.account_id AND a.vertical='SCHOOL'
        WHERE (x.udise IS NOT NULL AND p.udise_code=x.udise AND p.udise_valid)
          OR (p.school_name_normalized=x.name AND (
            p.location_key=x.location OR p.district_normalized=x.district AND p.mandal_normalized=x.mandal
          ))
          OR (x.phone IS NOT NULL AND p.organization_phone_normalized=x.phone)
          OR (x.email IS NOT NULL AND p.organization_email_normalized=x.email)
        ORDER BY a.id LIMIT 8
      ) hit
    ) matches ON t.account_id IS NULL
    ORDER BY x.source_id`);
  results.sort((left,right)=>left.source_id < right.source_id ? -1 : left.source_id > right.source_id ? 1 : 0);
  const rows = new Map(source.schools.map((row) => [row.source_id, row]));
  return results.map((result) => {
    const row = rows.get(result.source_id);
    const rep = reps.find((entry) => entry.source_label === row.rep);
    const [hit] = result.matches;
    let action = 'CREATE';
    let accountId = null;
    if (result.bound_account && !result.bound_archived) {
      action = 'KEEP';
      accountId = result.bound_account;
    } else if (result.bound_account || result.customer_match || result.unlinked_enquiry ||
      (hit && (result.matches.length !== 1 || !hit.exact_udise || !hit.compatible_identity || hit.already_bound ||
        hit.archived_at || hit.account_type !== 'PROSPECT' || hit.owner_founder_id && hit.owner_founder_id !== rep.owner_id))) {
      action = 'REVIEW';
    } else if (hit) {
      action = 'LINK';
      accountId = hit.id;
    }
    return { source_id: row.source_id, school_name: row.name, rep: row.rep, action, account_id: accountId,
      candidates: result.matches, customer_match: result.customer_match, unlinked_enquiry: result.unlinked_enquiry };
  });
}

async function previewImport(crmSql, schoolSql, scope, source, selected) {
  const reps = await resolveBindings(schoolSql, crmSql, scope.actor.id, selected);
  const decisions = await matchSchools(crmSql, source, reps);
  const payload = { source, selected, rep_ids: reps.map((rep) => rep.owner_id), hash: stableHash(decisions) };
  const [batch] = await crmSql`
    INSERT INTO crm_territory_imports(actor_id,payload) VALUES (${scope.actor.id},${crmSql.json(encodePreview(payload))}) RETURNING id`;
  return {
    id: batch.id, counts: source.counts, matches_baseline: source.matchesBaseline, budget: source.budget,
    bindings: reps.map(({ id, source_label, full_name, email, role }) => ({ id, source_label, full_name, email, role })),
    actions: decisions.reduce((counts, row) => ({ ...counts, [row.action]: (counts[row.action] || 0) + 1 }), {}),
    review: decisions.filter((row) => row.action === 'REVIEW'),
  };
}

async function scopeDirectoryAccounts(schoolSql, actor, reps) {
  const ids = reps.map((rep) => rep.id);
  await schoolSql.begin(async (tx) => {
    const targets = await tx`
      SELECT id,role,status FROM internal_users WHERE id=ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    if (targets.length !== ids.length || targets.some((row) => row.status !== 'ACTIVE')) {
      throw new CrmError(409, 'A selected account is no longer active', 'BAD_REP_BINDINGS');
    }
    const changing = targets.filter((row) => ![SCOPED_ROLE, 'FOUNDER'].includes(row.role)).map((row) => row.id);
    if (!changing.length) return;
    if (!actor.platform) throw new CrmError(403, 'A platform administrator must scope these directory accounts first', 'PLATFORM_REQUIRED');
    const [operator] = await tx`
      SELECT id FROM internal_users WHERE id=${actor.id} AND status='ACTIVE' AND role IN ('SUPER_ADMIN','FOUNDER') FOR SHARE`;
    if (!operator) throw new CrmError(403, 'Sign in with a separate active directory platform account to scope the three reps', 'PLATFORM_REQUIRED');
    await tx`
      UPDATE internal_users SET role=${SCOPED_ROLE}, token_version=token_version+1, updated_at=now()
      WHERE id=ANY(${changing}::uuid[])`;
  });
}

async function createAccounts(tx, items, actor) {
  if (!items.length) return;
  const metadata = items.map(({ row, id, rep }) => {
    const school = row.normalized;
    return {
      id, owner: rep.owner_id, name: row.name, source_id: row.source_id, district: row.district, mandal: row.mandal,
      udise: school.udise_code, strict_name: school.school_name_normalized, loose_name: school.school_name_loose,
      location: school.location, phone: school.phones[0]?.normalized || null, email: school.emails[0]?.normalized || null,
      website: school.website, board: school.board, management: school.management_type, students: school.estimated_student_count,
      notes: school.notes, normalization: school.normalization_version,
    };
  });
  await tx`
    INSERT INTO crm_accounts(id, name, account_type, vertical, lifecycle_stage, owner_founder_id, email, phone, website, created_by, metadata)
    SELECT id,name,'PROSPECT','SCHOOL','LEAD',owner,email,phone,website,${actor.id},jsonb_build_object('territory_source_id',source_id)
    FROM jsonb_to_recordset(${tx.json(metadata)}::jsonb) AS x(id uuid,owner uuid,name text,source_id text,email text,phone text,website text)`;
  await tx`
    INSERT INTO crm_school_profiles(
      account_id,udise_code,udise_valid,school_name_normalized,school_name_loose,country_code,state_raw,state_normalized,
      district_raw,district_normalized,city_raw,city_normalized,locality_raw,locality_normalized,mandal_raw,mandal_normalized,
      address_line_1,postal_code,location_key,organization_phone_normalized,organization_email_normalized,website,board,
      management_type,estimated_student_count,notes,normalization_version)
    SELECT id,udise,udise IS NOT NULL,strict_name,loose_name,'IN',location->>'state_raw',location->>'state_normalized',
      district,location->>'district_normalized',location->>'city_raw',location->>'city_normalized',location->>'locality_raw',
      location->>'locality_normalized',mandal,location->>'mandal_normalized',location->>'address_line_1',
      location->>'postal_code',location->>'location_key',phone,email,website,board,management,students,notes,normalization
    FROM jsonb_to_recordset(${tx.json(metadata)}::jsonb) AS x(id uuid,udise text,strict_name text,loose_name text,
      district text,mandal text,location jsonb,phone text,email text,website text,board text,management text,students integer,
      notes text,normalization integer)`;
  await tx`
    INSERT INTO activity_logs(entity_type,action,actor_id,metadata)
    SELECT 'crm_account','CREATE',${actor.id},jsonb_build_object('entity_id',id,'source','territory_import','source_id',source_id)
    FROM jsonb_to_recordset(${tx.json(metadata)}::jsonb) AS x(id uuid,source_id text)`;
  for (const { row, id, rep } of items) {
    if (row.normalized.phones.length || row.normalized.emails.length) {
      await maybeEnquiry(tx, { id }, row.normalized, rep.owner_id);
    }
  }
}

async function applyImport(crmSql, schoolSql, scope, id, acceptUnresolved) {
  const [preview] = await crmSql`SELECT * FROM crm_territory_imports WHERE id=${id} AND actor_id=${scope.actor.id}`;
  if (!preview) throw new CrmError(404, 'Import preview not found', 'NOT_FOUND');
  if (preview.applied_at) return preview.result;
  const { source, selected, rep_ids: ownerIds, hash } = decodePreview(preview.payload);
  const reps = await resolveBindings(schoolSql, crmSql, scope.actor.id, selected);
  const check = await matchSchools(crmSql, source, reps);
  if (stableHash(check) !== hash || reps.some((rep, index) => rep.owner_id !== ownerIds[index])) {
    throw new CrmError(409, 'CRM matches changed. Create a new preview before import.', 'STALE_PREVIEW');
  }
  if (!acceptUnresolved && check.some((row) => row.action === 'REVIEW')) {
    throw new CrmError(409, 'Review the held matches and confirm import of the remaining schools', 'REVIEW_REQUIRED');
  }
  await scopeDirectoryAccounts(schoolSql, scope.actor, reps);
  return crmSql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('schoolims-territory-import')::bigint)`;
    const [locked] = await tx`SELECT * FROM crm_territory_imports WHERE id=${id} FOR UPDATE`;
    if (locked.applied_at) return locked.result;
    const lockKeys = source.schools.filter((row) => row.rep).flatMap(({ normalized }) => [
      normalized.udise_code && `udise:${normalized.udise_code}`,
      normalized.location.location_key && `name:${normalized.school_name_normalized}|${normalized.location.location_key}`,
    ]).filter(Boolean).sort();
    await tx`SELECT pg_advisory_xact_lock(hashtext(key)::bigint) FROM unnest(${lockKeys}::text[]) AS key`;
    const decisions = await matchSchools(tx, source, reps);
    if (stableHash(decisions) !== hash) throw new CrmError(409, 'CRM matches changed. Preview the import again.', 'STALE_PREVIEW');
    const byId = new Map(decisions.map((row) => [row.source_id, row]));
    for (const rep of reps) {
      await tx`INSERT INTO founders(id,full_name,email,is_active) VALUES (${rep.owner_id},${rep.full_name},${rep.email},true)
        ON CONFLICT (id) DO UPDATE SET is_active=true`;
      const binding = await tx`
        INSERT INTO crm_territory_reps(user_id,owner_id,source_label) VALUES (${rep.id},${rep.owner_id},${rep.source_label})
        ON CONFLICT (source_label) DO UPDATE SET source_label=EXCLUDED.source_label
          WHERE crm_territory_reps.user_id=EXCLUDED.user_id AND crm_territory_reps.owner_id=EXCLUDED.owner_id
        RETURNING user_id`;
      if (!binding.length) throw new CrmError(409, 'The territory is already bound to another account', 'REP_ALREADY_BOUND');
    }
    const items = source.schools.map((row) => {
      const decision = byId.get(row.source_id);
      return { row, decision, rep: reps.find((rep) => rep.source_label === row.rep),
        id: decision?.action === 'CREATE' ? randomUUID() : decision?.account_id || null };
    });
    for (const batch of batches(items.filter((entry) => entry.decision?.action === 'CREATE'))) {
      await createAccounts(tx,batch,scope.actor);
    }
    for (const item of items.filter((entry) => entry.decision?.action === 'LINK')) {
      const updated = await tx`UPDATE crm_accounts SET owner_founder_id=${item.rep.owner_id},updated_at=now()
        WHERE id=${item.id} AND archived_at IS NULL AND account_type='PROSPECT'
          AND (owner_founder_id IS NULL OR owner_founder_id=${item.rep.owner_id})
        RETURNING id`;
      if (!updated.length) throw new CrmError(409, 'A matched school changed during import', 'STALE_PREVIEW');
      await tx`UPDATE enquiries SET assigned_to=${item.rep.owner_id},updated_at=now()
        WHERE account_id=${item.id} AND outcome='OPEN' AND assigned_to IS NULL`;
      await writeAudit(tx, scope.actor, 'crm_account', 'TERRITORY_LINK', item.id, { source_id: item.row.source_id });
    }
    const rows = items.filter((entry) => entry.decision?.action !== 'REVIEW').map(({ row, id: account_id, rep }) => ({
      ...row, normalized: undefined, account_id, rep_id: rep?.id || null,
    }));
    for (const batch of batches(rows)) await tx`
      INSERT INTO crm_territory_schools(source_id,account_id,original_rep_id,school_name,district,mandal,locality,cluster,priority,score,maps_url,mobile,data)
      SELECT source_id,account_id,rep_id,name,district,mandal,locality,cluster,priority,score,maps_url,mobile,data
      FROM jsonb_to_recordset(${tx.json(batch)}::jsonb) AS x(source_id text,account_id uuid,rep_id uuid,name text,district text,
        mandal text,locality text,cluster text,priority text,score numeric,maps_url text,mobile text,data jsonb)
      ON CONFLICT (source_id) DO UPDATE SET school_name=EXCLUDED.school_name,district=EXCLUDED.district,mandal=EXCLUDED.mandal,
        locality=EXCLUDED.locality,cluster=EXCLUDED.cluster,priority=EXCLUDED.priority,score=EXCLUDED.score,
        maps_url=COALESCE(EXCLUDED.maps_url,crm_territory_schools.maps_url),mobile=COALESCE(EXCLUDED.mobile,crm_territory_schools.mobile),
        data=EXCLUDED.data`;
    for (const batch of batches(source.coverage)) await tx`
      INSERT INTO crm_territory_coverage(source_key,district,mandal,settlement,level,data)
      SELECT source_key,district,mandal,settlement,level,data FROM jsonb_to_recordset(${tx.json(batch)}::jsonb)
        AS x(source_key text,district text,mandal text,settlement text,level text,data jsonb)
      ON CONFLICT (source_key) DO UPDATE SET data=EXCLUDED.data`;
    await tx`
      INSERT INTO crm_territory_schedule(source_label,week,weekday,hub,targets,notes)
      SELECT source_label,week,weekday,hub,targets,notes FROM jsonb_to_recordset(${tx.json(source.schedule)}::jsonb)
        AS x(source_label text,week smallint,weekday smallint,hub text,targets text[],notes text)
      ON CONFLICT (source_label,week,weekday) DO UPDATE SET hub=EXCLUDED.hub,targets=EXCLUDED.targets,notes=EXCLUDED.notes`;
    const result = { counts: source.counts, assigned: rows.filter((row) => row.account_id).length,
      created: decisions.filter((row) => row.action === 'CREATE').length,
      linked: decisions.filter((row) => row.action === 'LINK').length,
      held: decisions.filter((row) => row.action === 'REVIEW').map((row) => row.source_id) };
    const heldMatches = decisions.filter((row) => row.action === 'REVIEW').map((row) => ({
      source_id:row.source_id,school_name:row.school_name,rep:row.rep,customer_match:row.customer_match,
      unlinked_enquiry:row.unlinked_enquiry,candidates:row.candidates.map(({id,name})=>({id,name})),
    }));
    await tx`UPDATE crm_territory_imports SET applied_at=now(),result=${tx.json(result)},
      payload=${tx.json({ selected, counts:source.counts, held_matches:heldMatches })} WHERE id=${id}`;
    await writeAudit(tx, scope.actor, 'territory_import', 'APPLY', id, result);
    return result;
  });
}

module.exports = { directoryUsers, previewImport, applyImport, SCOPED_ROLE };
