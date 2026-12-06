const { managerOnly, note, dateOnly } = require('./territory');
const { formulaSafe } = require('./importParser');

async function report(sql, scope) {
  managerOnly(scope);
  const reps = await sql`
    WITH owned AS (
      SELECT r.user_id, COUNT(t.account_id)::int AS schools,
        COUNT(t.account_id) FILTER (WHERE t.pin_state<>'VERIFIED')::int AS unresolved_pins
      FROM crm_territory_reps r LEFT JOIN crm_accounts a ON a.owner_founder_id=r.owner_id AND a.archived_at IS NULL
      LEFT JOIN crm_territory_schools t ON t.account_id=a.id GROUP BY r.user_id
    )
    SELECT r.user_id,r.source_label,r.owner_id,o.schools,o.unresolved_pins,
      (SELECT count(*)::int FROM sales_visits v JOIN crm_territory_schools t ON t.account_id=v.school_account_id
        WHERE v.executive_id=r.user_id AND v.status='COMPLETED') AS visits,
      (SELECT count(*)::int FROM crm_demos d JOIN enquiries e ON e.id=d.enquiry_id
        JOIN crm_territory_schools t ON t.account_id=e.account_id
        WHERE COALESCE(d.host_founder_id,e.assigned_to)=r.owner_id AND d.status='SCHEDULED') AS demos_booked,
      (SELECT count(*)::int FROM sales_followups f JOIN crm_territory_schools t ON t.account_id=f.account_id
        WHERE f.executive_id=r.user_id AND f.status IN ('OPEN','BREACHED') AND f.due_at<now()) AS overdue
    FROM crm_territory_reps r JOIN owned o USING(user_id) ORDER BY r.source_label`;
  const [market] = await sql`
    SELECT (SELECT count(*)::int FROM crm_territory_schools WHERE original_rep_id IS NULL) AS reference_schools,
      (SELECT count(*)::int FROM crm_territory_coverage) AS coverage_rows`;
  const issues = await sql`
    SELECT e.id,e.account_id,e.details,e.created_at,t.school_name FROM crm_territory_events e
    JOIN crm_territory_schools t ON t.account_id=e.account_id WHERE e.kind='ISSUE_REPORTED'
    AND NOT EXISTS(SELECT 1 FROM crm_territory_events r WHERE r.account_id=e.account_id AND r.kind='ISSUE_RESOLVED' AND r.details->>'issue_id'=e.id::text)
    ORDER BY e.id DESC LIMIT 50`;
  const [latest] = await sql`SELECT result->'held' AS ids,payload->'held_matches' AS matches
    FROM crm_territory_imports WHERE applied_at IS NOT NULL ORDER BY applied_at DESC LIMIT 1`;
  return { reps, market, issues, held_total:latest?.ids?.length || 0, import_holds:latest?.matches?.slice(0,30) || [] };
}

async function research(sql, scope, query) {
  managerOnly(scope);
  const district = note(query.district, 120);
  const after = note(query.after, 100);
  const coverage = query.kind === 'coverage';
  const rows = coverage
    ? await sql`
      SELECT source_key AS id,district,mandal,settlement,level,data FROM crm_territory_coverage
      WHERE (${district}::text IS NULL OR lower(district)=lower(${district})) AND (${after}::text IS NULL OR source_key>${after})
      ORDER BY source_key LIMIT 51`
    : await sql`
      SELECT source_id AS id,school_name,district,mandal,locality,data FROM crm_territory_schools WHERE original_rep_id IS NULL
        AND (${district}::text IS NULL OR lower(district)=lower(${district})) AND (${after}::text IS NULL OR source_id>${after})
      ORDER BY source_id LIMIT 51`;
  return { rows: rows.slice(0,50), next: rows.length > 50 ? rows[49].id : null };
}

async function exportSchools(sql, scope) {
  managerOnly(scope);
  const rows = await sql`
    SELECT t.source_id,t.school_name,t.district,t.mandal,t.cluster,t.priority,t.pin_state,r.source_label
    FROM crm_territory_schools t JOIN crm_accounts a ON a.id=t.account_id
    LEFT JOIN crm_territory_reps r ON r.owner_id=a.owner_founder_id
    WHERE a.archived_at IS NULL ORDER BY t.source_id LIMIT 10000`;
  const fields = ['source_id','school_name','district','mandal','cluster','priority','pin_state','source_label'];
  return [fields.join(','), ...rows.map((row) => fields.map((key) => `"${formulaSafe(row[key]).replace(/"/g,'""')}"`).join(','))].join('\r\n');
}

async function officeSchedule(sql, scope, date) {
  const from = dateOnly(date);
  return sql`
    SELECT d.id,d.date,d.territory_hub,d.territory_note,r.source_label
    FROM sales_field_days d JOIN crm_territory_reps r ON r.user_id=d.executive_id
    WHERE d.territory_activity='OFFICE' AND (${scope.manager} OR d.executive_id=${scope.executiveId})
      AND d.date>=${from}::date AND d.date<${from}::date+28 ORDER BY d.date,r.source_label LIMIT 12`;
}

module.exports = { report,research,exportSchools,officeSchedule };
