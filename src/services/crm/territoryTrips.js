const { CrmError } = require('./errors');
const { stableHash } = require('./helpers');
const { writeAudit } = require('./contactService');
const { kolkataDate } = require('./fieldVisits');
const { required, uuid, note, decimal, optionalDecimal, dateOnly, instant, clientKey, coords, httpsUrl, managerOnly } = require('./territory');

const VEHICLES = ['MOTORCYCLE','CAR'];
const DEFAULT_BUDGET = { reserve: 0.10, fuel_rate: 117.07, fuel_rate_label: 'Narayanpet proxy · 6 December 2026', motorcycle_kmpl: 40, car_kmpl: 15 };
const MAX_STOPS = 12;
const MADDUR_PREVIEW = {
  lat:16.86008, lng:77.61548, source:'https://www.openstreetmap.org/node/245638870', approximate:true,
};
const { embeddedRouteUrl, embeddedGraphVersion } = require('./territoryRouter');

function vehicle(value) {
  required(VEHICLES.includes(value), 'Choose motorcycle or petrol car');
  return value;
}
function monthOf(value) {
  return `${dateOnly(value).slice(0, 7)}-01`;
}
function currency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
function budgetEstimate(meters, mode, settings, other = 0, stops = 0) {
  if (meters == null) return null;
  const km = meters / 1000;
  const kmpl = Number(mode === 'MOTORCYCLE' ? settings.motorcycle_kmpl : settings.car_kmpl);
  const liters = km / kmpl;
  const fuel = currency(liters * Number(settings.fuel_rate));
  const costReady = ['field_allowance','per_stop_allowance','per_km_allowance','monthly_allowance'].every((key) => settings[key] != null);
  return {
    liters: Math.round(liters * 1000) / 1000, fuel,
    total: costReady ? currency(fuel + other + Number(settings.field_allowance) +
      Number(settings.per_stop_allowance) * stops + Number(settings.per_km_allowance) * km) : null,
  };
}

async function baseAndBudget(sql, date) {
  const [base] = await sql`SELECT lat,lng,source,updated_at FROM crm_territory_base WHERE singleton`;
  const [budget] = await sql`SELECT * FROM crm_territory_months WHERE month=${monthOf(date)}`;
  return { base: base || MADDUR_PREVIEW, budget: budget || { ...DEFAULT_BUDGET, month: monthOf(date) } };
}

async function setBase(sql, scope, body) {
  managerOnly(scope);
  const { lat, lng } = coords(body);
  const source = httpsUrl(body.source);
  return sql.begin(async (tx) => {
    const [base] = await tx`INSERT INTO crm_territory_base(singleton,lat,lng,source,updated_by)
      VALUES (true,${lat},${lng},${source},${scope.actor.id}) ON CONFLICT(singleton) DO UPDATE
      SET lat=EXCLUDED.lat,lng=EXCLUDED.lng,source=EXCLUDED.source,updated_by=EXCLUDED.updated_by,updated_at=now()
      RETURNING lat,lng,source,updated_at`;
    await tx`UPDATE crm_territory_trips SET released_at=NULL,signature='' WHERE signature<>'' AND field_day_id IN(
      SELECT id FROM sales_field_days WHERE date>=${kolkataDate()}::date AND status='PLANNED')`;
    await writeAudit(tx, scope.actor, 'territory_budget', 'SET_MADDUR_BASE', null, { source });
    return base;
  });
}

function requireBudgetApprover(scope) {
  if (!scope.manager || !scope.actor.platform) {
    throw new CrmError(403, 'SuperAdmin budget approval is required', 'BUDGET_APPROVAL_REQUIRED');
  }
}

async function setBudget(sql, scope, body) {
  requireBudgetApprover(scope);
  const month = monthOf(body.month);
  const capType = body.cap_type;
  required(['REP','TEAM'].includes(capType), 'Choose a per-rep or team cap');
  const cap = decimal(body.cap, 'approved monthly cap');
  const reserve = decimal(body.reserve ?? DEFAULT_BUDGET.reserve, 'reserve fraction', 0, 1);
  const fuelRate = decimal(body.fuel_rate ?? DEFAULT_BUDGET.fuel_rate, 'petrol price', 1, 1000);
  const label = note(body.fuel_rate_label, 150);
  required(label, 'Record the petrol price source or date');
  const motorcycle = decimal(body.motorcycle_kmpl ?? DEFAULT_BUDGET.motorcycle_kmpl, 'motorcycle efficiency', 1, 200);
  const car = decimal(body.car_kmpl ?? DEFAULT_BUDGET.car_kmpl, 'car efficiency', 1, 200);
  const allowances = ['field_allowance','per_stop_allowance','per_km_allowance','monthly_allowance']
    .map((key) => decimal(body[key], key.replace(/_/g, ' ')));
  return sql.begin(async (tx) => {
    await lockBudgetMonth(tx, month);
    const [budget] = await tx`INSERT INTO crm_territory_months(month,cap_type,cap,reserve,fuel_rate,fuel_rate_label,motorcycle_kmpl,car_kmpl,
      field_allowance,per_stop_allowance,per_km_allowance,monthly_allowance,updated_by)
      VALUES (${month},${capType},${cap},${reserve},${fuelRate},${label},${motorcycle},${car},${allowances[0]},${allowances[1]},${allowances[2]},${allowances[3]},${scope.actor.id})
      ON CONFLICT(month) DO UPDATE SET cap_type=EXCLUDED.cap_type,cap=EXCLUDED.cap,reserve=EXCLUDED.reserve,
        fuel_rate=EXCLUDED.fuel_rate,fuel_rate_label=EXCLUDED.fuel_rate_label,motorcycle_kmpl=EXCLUDED.motorcycle_kmpl,car_kmpl=EXCLUDED.car_kmpl,
        field_allowance=EXCLUDED.field_allowance,per_stop_allowance=EXCLUDED.per_stop_allowance,
        per_km_allowance=EXCLUDED.per_km_allowance,monthly_allowance=EXCLUDED.monthly_allowance,updated_by=EXCLUDED.updated_by,updated_at=now()
      RETURNING *`;
    await tx`UPDATE crm_territory_trips SET released_at=NULL,signature='' WHERE signature<>'' AND field_day_id IN(
      SELECT id FROM sales_field_days WHERE date_trunc('month',date)::date=${month}::date AND status='PLANNED')`;
    await writeAudit(tx, scope.actor, 'territory_budget', 'SET_MONTH', null, { month, cap, cap_type: capType, fuel_rate: fuelRate });
    return budget;
  });
}

async function draftSchedule(sql, scope, date, { notBefore } = {}) {
  managerOnly(scope);
  const monday = dateOnly(date);
  const weekStart = new Date(`${monday}T00:00:00Z`);
  const firstDay = notBefore == null ? monday : dateOnly(notBefore);
  const daysFromMonday = (Date.parse(`${firstDay}T00:00:00Z`) - weekStart.getTime()) / 86_400_000;
  required(weekStart.getUTCDay() === 1, 'Choose a Monday for the draft schedule');
  required(daysFromMonday >= 0 && daysFromMonday < 28 && firstDay >= kolkataDate(),
    'Choose a start date on or after today within the four-week schedule (India time)');
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('territory-draft-schedule')::bigint)`;
    const [summary] = await tx`
      WITH scheduled AS (
        SELECT r.user_id,r.source_label,${monday}::date + ((s.week-1)*7+s.weekday) AS date,s.hub,s.notes,s.targets
        FROM crm_territory_schedule s JOIN crm_territory_reps r USING(source_label)
        WHERE (s.week-1)*7+s.weekday >= ${daysFromMonday}
      ), created AS (
        INSERT INTO sales_field_days(executive_id,executive_name,date,status,started_at,client_key,territory_activity,territory_hub,territory_note)
        SELECT user_id,source_label,date,'PLANNED',NULL,'territory-draft:'||user_id::text||':'||date::text,
          CASE WHEN cardinality(targets)=0 THEN 'OFFICE' ELSE 'FIELD' END,hub,notes FROM scheduled
        ON CONFLICT(executive_id,date) DO NOTHING RETURNING territory_activity
      )
      SELECT count(*) FILTER(WHERE territory_activity='FIELD')::int AS field,
        count(*) FILTER(WHERE territory_activity='OFFICE')::int AS office FROM created`;
    const stops = await tx`
      WITH upcoming AS (
        SELECT day.id AS day_id,rep.user_id,source.school_name,source.account_id,source.source_id,source.mandal,
          source.priority,template.notes,template.hub, u.position,
          COALESCE((SELECT max(v.sequence_number) FROM sales_visits v WHERE v.field_day_id=day.id),0) AS last_pos
        FROM crm_territory_schedule template JOIN crm_territory_reps rep USING(source_label)
        JOIN sales_field_days day ON day.executive_id=rep.user_id AND day.date=${monday}::date+((template.week-1)*7+template.weekday)
          AND day.status='PLANNED' AND day.territory_activity='FIELD'
        CROSS JOIN LATERAL unnest(template.targets) WITH ORDINALITY AS u(source_id,position)
        JOIN crm_territory_schools source ON source.source_id=u.source_id
        JOIN crm_accounts a ON a.id=source.account_id AND a.owner_founder_id=rep.owner_id AND a.archived_at IS NULL
        WHERE day.date>=${firstDay}::date
          AND NOT EXISTS(SELECT 1 FROM sales_visits v WHERE v.field_day_id=day.id AND v.school_account_id=source.account_id)
      )
      INSERT INTO sales_visits(executive_id,field_day_id,school_account_id,planned,unplanned,sequence_number,status,checkin_at,
        priority,research_note,area_label,client_key,territory_draft_source)
      SELECT user_id,day_id,account_id,true,false,last_pos+position,'PLANNED',NULL,
        CASE priority WHEN 'A' THEN 'HIGH' WHEN 'C' THEN 'LOW' ELSE 'MEDIUM' END,notes,hub,
        'territory-draft:'||day_id::text||':'||source_id,source_id FROM upcoming
      ON CONFLICT(client_key) DO NOTHING RETURNING id,field_day_id`;
    const dayIds = [...new Set(stops.map((s) => s.field_day_id))];
    if (dayIds.length) {
      await tx`UPDATE sales_field_days d SET planned_count=(
        SELECT count(*) FROM sales_visits v WHERE v.field_day_id=d.id AND v.planned AND v.status<>'SKIPPED'
      ),updated_at=now() WHERE d.id=ANY(${dayIds}::uuid[])`;
    }
    await writeAudit(tx, scope.actor, 'territory_schedule', 'DRAFT', null, { monday, first_day:firstDay, ...summary, stops: stops.length });
    return { ...summary, stops: stops.length, monday };
  });
}

async function listDays(sql, scope, query) {
  const from = query.from ? dateOnly(query.from) : kolkataDate();
  const budgetReview = query.budget_review === '1';
  if (budgetReview) requireBudgetApprover(scope);
  const executive = scope.manager ? (query.executive_id ? uuid(query.executive_id) : null) : scope.executiveId;
  return sql`
    SELECT d.id,d.date::text AS date,d.status,d.territory_activity,d.territory_hub,d.territory_note,d.planned_count,
      r.source_label,t.released_at,
      CASE WHEN t.signature<>'' THEN t.road_meters END AS road_meters,
      CASE WHEN t.signature<>'' THEN t.planned_fuel_rupees END AS planned_fuel_rupees,
      CASE WHEN t.signature<>'' THEN t.planned_total_rupees END AS planned_total_rupees,t.actual_spend
    FROM sales_field_days d JOIN crm_territory_reps r ON r.user_id=d.executive_id
    LEFT JOIN crm_territory_trips t ON t.field_day_id=d.id
    WHERE (${executive}::uuid IS NULL OR d.executive_id=${executive}) AND d.date>=${from}::date AND d.date<${from}::date+28
      AND (NOT ${budgetReview} OR (d.status='PLANNED' AND d.territory_activity IS DISTINCT FROM 'OFFICE'
        AND t.signature<>'' AND t.road_meters IS NOT NULL AND t.planned_total_rupees IS NOT NULL AND t.released_at IS NULL))
    ORDER BY d.date,r.source_label LIMIT 100`;
}

function lockBudgetMonth(tx, month) {
  return tx`SELECT pg_advisory_xact_lock(hashtext(${`territory-budget:${month}`})::bigint)`;
}

async function dayFor(sql, scope, id, lock = false) {
  uuid(id);
  const [day] = await sql`
    SELECT d.id,d.date::text AS date,d.status,d.executive_id,d.territory_activity,d.territory_hub,d.territory_note,r.source_label,r.owner_id
    FROM sales_field_days d JOIN crm_territory_reps r ON r.user_id=d.executive_id
    WHERE d.id=${id} AND (${scope.manager} OR d.executive_id=${scope.executiveId})
    ${lock ? sql`FOR UPDATE OF d` : sql``}`;
  if (!day) throw new CrmError(404, 'Field day not found', 'NOT_FOUND');
  return day;
}

async function stopsFor(sql, day) {
  return sql`
    SELECT v.id,v.school_account_id,v.sequence_number,v.status,v.appointment_at,v.territory_confirmed_at,
      t.school_name,t.pin_state,t.pin_reviewed_at,t.lat,t.lng,t.maps_url
    FROM sales_visits v JOIN crm_accounts a ON a.id=v.school_account_id AND a.owner_founder_id=${day.owner_id} AND a.archived_at IS NULL
    JOIN crm_territory_schools t ON t.account_id=a.id WHERE v.field_day_id=${day.id} AND v.executive_id=${day.executive_id}
      AND v.status<>'SKIPPED' ORDER BY v.sequence_number,v.created_at,v.id LIMIT ${MAX_STOPS + 1}`;
}

function routeInputs(stops, base) {
  const maddur = { label: base?.approximate ? 'Maddur town pin' : 'Maddur',
    lat: base?.lat ?? null, lng: base?.lng ?? null, approximate: Boolean(base?.approximate) };
  const points = stops.map((stop) => ({
    id: stop.id, label: stop.school_name, lat: stop.pin_state === 'UNVERIFIED' ? null : stop.lat,
    lng: stop.pin_state === 'UNVERIFIED' ? null : stop.lng, approximate: stop.pin_state === 'CANDIDATE',
  }));
  return [maddur, ...points, maddur];
}

function signatureFor(stops, base, budget, mode, other) {
  const serializeTime = (value) => value ? new Date(value).toISOString() : null;
  return stableHash({
    points: routeInputs(stops, base), mode, other, budget: serializeTime(budget.updated_at),
    appointments: stops.map((s) => [s.id, serializeTime(s.appointment_at), serializeTime(s.territory_confirmed_at)]),
    graph: process.env.VALHALLA_GRAPH_VERSION || embeddedGraphVersion(),
  });
}

async function valhallaLeg(from, to, mode, fetchRoute = fetch) {
  if ([from.lat,from.lng,to.lat,to.lng].some((value) => value == null)) return { reason: 'PIN_REQUIRED' };
  if (from.lat === to.lat && from.lng === to.lng) return { meters: 0, seconds: 0 };
  const provider = process.env.VALHALLA_URL || embeddedRouteUrl();
  if (!provider) return { reason: 'ROUTER_UNCONFIGURED' };
  try {
    const base = new URL(provider);
    const key = process.env.VALHALLA_AUTH_TOKEN;
    const response = await fetchRoute(new URL('route', `${base.href.replace(/\/$/, '')}/`), {
      method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ locations: [from,to].map(({lat,lng}) => ({ lat, lon: lng, radius: 150, search_cutoff: 150 })),
        costing: mode === 'CAR' ? 'auto' : 'motorcycle', units: 'kilometers', shape_format: 'no_shape', directions_type: 'none' }),
    });
    if (!response.ok) return { reason: 'ROAD_ROUTE_UNAVAILABLE' };
    const { trip } = await response.json();
    const summary = trip?.summary;
    if (!Number.isFinite(summary?.length) || summary.length <= 0 || summary.length > 3000 ||
        !Number.isFinite(summary?.time) || summary.time < 0) return { reason: 'ROAD_ROUTE_UNAVAILABLE' };
    return { meters: Math.round(summary.length * 1000), seconds: Math.round(summary.time) };
  } catch {
    return { reason: 'ROAD_ROUTE_UNAVAILABLE' };
  }
}

async function routeLegs(points, mode, compute = valhallaLeg) {
  const pairs = points.slice(1).map((to, index) => ({ from: points[index], to }));
  const legs = [];
  for (let index = 0; index < pairs.length; index += 3) {
    legs.push(...await Promise.all(pairs.slice(index, index + 3).map(async ({from,to}) => ({
      from: from.label, to: to.label, to_visit_id: to.id || null, provisional: Boolean(from.approximate || to.approximate), ...(await compute(from,to,mode)),
    }))));
  }
  return legs;
}

async function tripDetails(sql, scope, id) {
  const day = await dayFor(sql, scope, id);
  const stops = await stopsFor(sql, day);
  const { base, budget } = await baseAndBudget(sql, day.date);
  const [saved] = await sql`SELECT * FROM crm_territory_trips WHERE field_day_id=${id}`;
  const current = saved && saved.signature === signatureFor(stops, base, budget, saved.vehicle, Number(saved.other_cost));
  const trip = current || day.status !== 'PLANNED' ? saved : saved && { ...saved, released_at: null, legs: [], road_meters: null,
    planned_fuel_rupees: null, planned_total_rupees: null, stale: true };
  return { day, stops, base, budget, trip: trip || null };
}

async function confirmAppointment(sql, scope, dayId, visitId, value) {
  uuid(visitId);
  const at = instant(value);
  return sql.begin(async (tx) => {
    const day = await dayFor(tx, scope, dayId, true);
    required(day.status !== 'COMPLETED', 'Reopen this field day before changing appointments');
    required(new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at)) === day.date,
      'Appointment time must be on this field day in India');
    const [stop] = await tx`
      UPDATE sales_visits v SET appointment_at=${at},territory_confirmed_at=now(),updated_at=now()
      FROM crm_accounts a WHERE v.id=${visitId} AND v.field_day_id=${dayId} AND v.executive_id=${day.executive_id}
        AND v.status='PLANNED' AND a.id=v.school_account_id AND a.owner_founder_id=${day.owner_id} AND a.archived_at IS NULL
      RETURNING v.id,v.appointment_at`;
    if (!stop) throw new CrmError(404, 'Planned school stop not found', 'NOT_FOUND');
    await tx`UPDATE crm_territory_trips SET released_at=NULL,signature='' WHERE field_day_id=${dayId}`;
    return stop;
  });
}

async function calculateTrip(sql, scope, id, body) {
  const approving = body.release === true;
  if (approving) requireBudgetApprover(scope);
  const mode = vehicle(body.vehicle);
  const other = optionalDecimal(body.other_cost, 'additional trip costs') ?? 0;
  const { day, stops, base, budget, trip } = await tripDetails(sql, scope, id);
  required(day.status === 'PLANNED' && day.territory_activity !== 'OFFICE', 'Select a planned field day');
  required(stops.length > 0 && stops.length <= MAX_STOPS, `Plan between one and ${MAX_STOPS} school stops`);
  const signature = signatureFor(stops, base, budget, mode, other);
  const legs = trip?.signature === signature && trip.road_meters != null
    ? trip.legs : await routeLegs(routeInputs(stops, base), mode);
  const roadMeters = legs.every((leg) => Number.isInteger(leg.meters)) ? legs.reduce((total, leg) => total + leg.meters, 0) : null;
  const estimate = budgetEstimate(roadMeters, mode, budget, other, stops.length);
  return sql.begin(async (tx) => {
    await lockBudgetMonth(tx, monthOf(day.date));
    const lockedDay = await dayFor(tx, scope, id, true);
    const [record] = await tx`SELECT * FROM crm_territory_trips WHERE field_day_id=${id}`;
    if (approving && (body.expected_signature !== signature || record?.signature !== signature ||
        record.road_meters == null || record.road_meters !== roadMeters || record.road_meters !== body.expected_road_meters ||
        record.planned_total_rupees == null || record.planned_total_rupees !== body.expected_total ||
        Number(record.planned_total_rupees) !== estimate?.total)) {
      throw new CrmError(409, 'The estimate changed. Recalculate and review before approving.', 'TRIP_CHANGED');
    }
    if (record?.odometer_start != null && record.vehicle !== mode) {
      throw new CrmError(409, 'The trip already has actual odometer readings for another vehicle', 'VEHICLE_CHANGED');
    }
    const currentStops = await stopsFor(tx, lockedDay);
    const current = await baseAndBudget(tx, day.date);
    if (lockedDay.status !== 'PLANNED' || signatureFor(currentStops, current.base, current.budget, mode, other) !== signature) {
      throw new CrmError(409, 'The route or budget changed during calculation. Refresh and retry.', 'TRIP_CHANGED');
    }
    const [used] = await tx`
      SELECT count(DISTINCT r.user_id)::int AS reps,
        (SELECT COALESCE(sum(COALESCE(t.actual_spend,t.planned_total_rupees)),0)
          FROM crm_territory_trips t JOIN sales_field_days d ON d.id=t.field_day_id
          WHERE d.executive_id=${day.executive_id} AND d.id<>${id} AND date_trunc('month',d.date)::date=${monthOf(day.date)}::date
            AND (t.released_at IS NOT NULL OR t.actual_spend IS NOT NULL)) AS committed
      FROM crm_territory_reps r`;
    const divisor = budget.cap_type === 'TEAM' ? used.reps : 1;
    const budgetReady = budget.cap != null && estimate?.total != null && divisor > 0;
    const available = budgetReady ? currency(Number(budget.cap) / divisor * (1 - Number(budget.reserve)) -
      Number(budget.monthly_allowance) - Number(used.committed)) : null;
    const hold = [];
    if (!stops.every((stop) => stop.territory_confirmed_at)) hold.push('Confirm all appointments');
    if (roadMeters == null) hold.push('Complete all road legs');
    if (base?.approximate) hold.push('Verify the Maddur office starting point');
    if (stops.some((stop)=>stop.pin_state!=='VERIFIED')) hold.push('Verify each campus pin before confirming the field day');
    if (!budgetReady) hold.push('Set the approved cap and operating allowances');
    if (available != null && estimate.total > available) hold.push('The trip exceeds the monthly operating balance');
    const review = { base: current.base, budget: current.budget, stops: currentStops };
    if (approving && record.released_at) {
      return { ...record, review, hold: [], remaining_before_trip: available, estimated_liters: estimate.liters };
    }
    const released = approving && hold.length === 0;
    const [saved] = await tx`
      INSERT INTO crm_territory_trips(field_day_id,vehicle,signature,legs,road_meters,planned_fuel_rupees,planned_total_rupees,other_cost,released_at)
      VALUES (${id},${mode},${signature},${tx.json(legs)},${roadMeters},${estimate?.fuel ?? null},${estimate?.total ?? null},${other},
        CASE WHEN ${released} THEN now() ELSE NULL END)
      ON CONFLICT (field_day_id) DO UPDATE SET vehicle=EXCLUDED.vehicle,signature=EXCLUDED.signature,legs=EXCLUDED.legs,
        road_meters=EXCLUDED.road_meters,planned_fuel_rupees=EXCLUDED.planned_fuel_rupees,planned_total_rupees=EXCLUDED.planned_total_rupees,
        other_cost=EXCLUDED.other_cost,released_at=CASE WHEN EXCLUDED.released_at IS NOT NULL THEN EXCLUDED.released_at
          WHEN crm_territory_trips.signature=EXCLUDED.signature THEN crm_territory_trips.released_at ELSE NULL END,updated_at=now()
      RETURNING *`;
    if (released) await writeAudit(tx, scope.actor, 'territory_trip', 'RELEASE', id, { planned_total: estimate.total, vehicle: mode, road_meters: roadMeters, schools: stops.length });
    return { ...saved, review, hold: saved.released_at ? [] : hold, remaining_before_trip: available, estimated_liters: estimate?.liters ?? null };
  });
}

async function changeDayStatus(sql, scope, id, action) {
  required(action === 'START' || action === 'END', 'Choose whether to start or close the field day');
  return sql.begin(async (tx) => {
    const day = await dayFor(tx, scope, id, true);
    const requested = action === 'START' ? 'ACTIVE' : 'COMPLETED';
    if (day.status === requested) return { status: requested };
    if (action === 'START') {
      required(day.status === 'PLANNED' && day.date === kolkataDate() && day.territory_activity !== 'OFFICE',
        'Start a planned field day on its scheduled date');
      const stops = await stopsFor(tx, day);
      const {base,budget} = await baseAndBudget(tx, day.date);
      const [trip] = await tx`SELECT * FROM crm_territory_trips WHERE field_day_id=${id}`;
      required(trip?.released_at && trip.signature === signatureFor(stops,base,budget,trip.vehicle,Number(trip.other_cost)),
        'Confirm the appointments, route and budget before starting the field day');
    } else {
      required(day.status === 'ACTIVE', 'Start the field day before closing it');
    }
    await tx`
      UPDATE sales_field_days SET status=${requested},
        started_at=CASE WHEN ${action}='START' THEN COALESCE(started_at,now()) ELSE started_at END,
        ended_at=CASE WHEN ${action}='END' THEN now() ELSE NULL END,
        updated_at=now() WHERE id=${id}`;
    await writeAudit(tx, scope.actor,'territory_trip',action,id,{ executive_id:day.executive_id, date:day.date });
    return { status: requested };
  });
}

async function recordActual(sql, scope, id, body) {
  const start = decimal(body.odometer_start, 'starting odometer', 0, 9_999_999);
  const end = decimal(body.odometer_end, 'ending odometer', start, 9_999_999);
  const spend = optionalDecimal(body.actual_spend, 'actual spend');
  const receipt = body.receipt_id ? uuid(body.receipt_id) : null;
  return sql.begin(async (tx) => {
    const day = await dayFor(tx, scope, id, true);
    const mode = vehicle(body.vehicle);
    const [existing] = await tx`SELECT vehicle,receipt_id FROM crm_territory_trips WHERE field_day_id=${id}`;
    if (existing && existing.vehicle !== mode) throw new CrmError(409, 'Use the vehicle selected for this trip', 'VEHICLE_CHANGED');
    if (receipt) {
      const [asset] = await tx`SELECT id FROM crm_territory_assets WHERE id=${receipt} AND kind='RECEIPT' AND actor_id=${scope.actor.id}`;
      required(asset, 'Use a receipt uploaded from this account');
    }
    const stops = await stopsFor(tx, day);
    const readings = {};
    let last = start;
    for (const stop of stops) {
      const observed = body.stop_odometers?.[stop.id];
      if (observed == null || observed === '') continue;
      required(stop.status === 'COMPLETED', 'Add odometer readings only for completed stops');
      last = decimal(observed, 'school stop odometer', last, end);
      readings[stop.id] = last;
    }
    const [trip] = await tx`
      INSERT INTO crm_territory_trips(field_day_id,vehicle,signature,legs,odometer_start,odometer_end,actual_spend,receipt_id,stop_odometers)
      VALUES (${id},${mode},'','[]'::jsonb,${start},${end},${spend},${receipt},${tx.json(readings)})
      ON CONFLICT(field_day_id) DO UPDATE SET odometer_start=EXCLUDED.odometer_start,odometer_end=EXCLUDED.odometer_end,
        actual_spend=EXCLUDED.actual_spend,receipt_id=COALESCE(EXCLUDED.receipt_id,crm_territory_trips.receipt_id),
        stop_odometers=EXCLUDED.stop_odometers,updated_at=now() RETURNING *`;
    await tx`UPDATE sales_field_days SET total_distance_km=${currency(end-start)},updated_at=now() WHERE id=${id}`;
    await writeAudit(tx, scope.actor, 'territory_trip', 'LOG_ACTUALS', id, { actual_km: end - start, spend });
    return { ...trip, actual_km: currency(end - start) };
  });
}

function fullTankMileage(refills) {
  let start = null;
  let intervalLiters = 0;
  let liters = 0;
  let km = 0;
  let intervals = 0;
  for (const refill of refills) {
    const reading = Number(refill.odometer);
    if (start != null) intervalLiters += Number(refill.liters);
    if (refill.full_tank) {
      if (start != null && reading > start && intervalLiters > 0) {
        km += reading - start;
        liters += intervalLiters;
        intervals += 1;
      }
      start = reading;
      intervalLiters = 0;
    }
  }
  return { intervals, km: currency(km), liters: Math.round(liters * 1000) / 1000, kmpl: liters > 0 ? currency(km / liters) : null };
}

async function mileage(sql, scope, mode, label) {
  const rows = await sql`
    SELECT * FROM (SELECT id,filled_at,odometer,liters,full_tank FROM crm_territory_refills
    WHERE executive_id=${scope.executiveId} AND vehicle=${vehicle(mode)} AND vehicle_label=${note(label,40)}
    ORDER BY filled_at DESC LIMIT 100) recent ORDER BY filled_at`;
  return { ...fullTankMileage(rows), refills: rows.slice(-10).reverse() };
}

async function addRefill(sql, scope, body) {
  required(scope.label, 'A confirmed rep account is required to record a refill');
  const mode = vehicle(body.vehicle);
  const label = note(body.vehicle_label, 40);
  required(label, 'Give the vehicle a short unique label');
  const filledAt = instant(body.filled_at);
  required(Date.parse(filledAt) <= Date.now() + 60000, 'Refill time must be in the past');
  const odometer = decimal(body.odometer, 'odometer', 0, 9_999_999);
  const liters = decimal(body.liters, 'refill litres', 0.001, 250);
  const key = clientKey(body.client_key);
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`territory-fuel:${scope.executiveId}:${mode}:${label}`})::bigint)`;
    const [seen] = await tx`SELECT id,vehicle,vehicle_label FROM crm_territory_refills WHERE executive_id=${scope.executiveId} AND client_key=${key}`;
    if (seen) {
      required(seen.vehicle === mode && seen.vehicle_label === label, 'Retry key belongs to a different vehicle');
      return;
    }
    const [clock] = await tx`SELECT max(odometer) FILTER(WHERE filled_at<${filledAt}) AS before,
      min(odometer) FILTER(WHERE filled_at>${filledAt}) AS after,
      count(*) FILTER(WHERE filled_at=${filledAt})::int AS duplicate
      FROM crm_territory_refills WHERE executive_id=${scope.executiveId} AND vehicle=${mode} AND vehicle_label=${label}`;
    required(!clock.duplicate && (clock.before == null || odometer >= Number(clock.before)) &&
      (clock.after == null || odometer <= Number(clock.after)), 'Refill time and odometer must match the vehicle history');
    await tx`
      INSERT INTO crm_territory_refills(executive_id,vehicle,vehicle_label,filled_at,odometer,liters,full_tank,client_key)
      VALUES (${scope.executiveId},${mode},${label},${filledAt},${odometer},${liters},${body.full_tank === true},${key})`;
  });
  return mileage(sql, scope, mode, label);
}

module.exports = { baseAndBudget,setBase,setBudget,draftSchedule,listDays,tripDetails,confirmAppointment,calculateTrip,changeDayStatus,
  recordActual,mileage,addRefill,budgetEstimate,fullTankMileage,routeInputs,routeLegs,valhallaLeg };
