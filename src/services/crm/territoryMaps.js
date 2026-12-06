const { managerOnly, required, note, coords, httpsUrl } = require('./territory');
const { writeAudit } = require('./contactService');

async function importCandidates(sql, scope, buffer) {
  managerOnly(scope);
  let payload;
  try { payload = JSON.parse(buffer?.toString('utf8') || 'null'); } catch { /* Validation supplies a readable error. */ }
  required(Array.isArray(payload?.candidates) && payload.candidates.length <= 2500,
    'Choose a SchoolIMS OpenStreetMap candidate file');
  const rows = payload.candidates.map((row) => {
    const sourceId = note(row?.source_id,100);
    required(/^NS-[A-Z0-9-]+$/.test(sourceId || ''), 'A candidate has an invalid source Lead ID');
    const point = coords(row);
    required(point.lat >= 15 && point.lat <= 20 && point.lng >= 76 && point.lng <= 82, 'A candidate is outside the Telangana region');
    const url = new URL(httpsUrl(row.evidence));
    const osm = url.hostname === 'www.openstreetmap.org' && /^\/(node|way|relation)\/\d+$/.test(url.pathname);
    const registry = url.href === 'https://github.com/DavidChristopherNelson/india-school-coordinates/releases/tag/v1.0';
    required(osm || registry, 'Candidates require an OpenStreetMap object or the supported UDISE+ snapshot');
    required(!registry || /^NS-\d{11}$/.test(sourceId), 'The UDISE+ snapshot requires an exact numeric school ID');
    return { source_id:sourceId,...point,evidence:url.href,reason:note(row.reason,250),osm_name:note(row.osm_name,180) };
  });
  required(new Set(rows.map((row)=>row.source_id)).size===rows.length, 'Candidate file has duplicate Lead IDs');
  return sql.begin(async (tx) => {
    const [result] = await tx`
      WITH changed AS (
        UPDATE crm_territory_schools t SET pin_state='CANDIDATE',lat=i.lat,lng=i.lng,pin_source=i.evidence,
          pin_reviewed_by=${scope.actor.id},pin_reviewed_at=now()
        FROM jsonb_to_recordset(${tx.json(rows)}::jsonb) AS i(source_id text,lat double precision,lng double precision,
          evidence text,reason text,osm_name text)
        WHERE t.source_id=i.source_id AND t.account_id IS NOT NULL AND t.pin_state='UNVERIFIED' AND t.pin_reviewed_at IS NULL
        RETURNING t.account_id,i.lat,i.lng,i.evidence,i.reason,i.osm_name,t.priority
      ), events AS (
        INSERT INTO crm_territory_events(account_id,actor_id,kind,details)
        SELECT account_id,${scope.actor.id},'PIN_CANDIDATE_IMPORTED',
          jsonb_build_object('lat',lat,'lng',lng,'source',evidence,'reason',reason,'osm_name',osm_name) FROM changed
        RETURNING id
      )
      SELECT count(*)::int AS candidates,count(*) FILTER(WHERE priority='A')::int AS priority_a FROM changed`;
    await writeAudit(tx,scope.actor,'territory_map','IMPORT_CANDIDATES',null,{...result,uploaded:rows.length});
    return {...result,uploaded:rows.length};
  });
}

module.exports={importCandidates};
