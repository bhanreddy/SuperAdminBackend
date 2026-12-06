const { parseCsv, parseXlsx } = require('./importParser');
const { normalizeSchool, normalizePhone, normalizeEmail } = require('./normalization');
const { stableHash } = require('./helpers');
const { CrmError } = require('./errors');

const REP_LABELS = ['Arun', 'Naveen', 'Kiran'];
const DAY_OFFSETS = { Mon: 0, Tue: 1, Thu: 3, Fri: 4 };
const EXPECTED = { Arun: 415, Naveen: 400, Kiran: 407, reference: 232, coverage: 2272, field: 36, office: 12, priority_a: 13 };
const SOURCE_FIELDS = ['master', 'coverage', 'workbook', ...REP_LABELS];

function requireSource(condition, message) {
  if (!condition) throw new CrmError(422, message, 'INVALID_TERRITORY_SOURCE');
}

function rowsOf(parsed, required) {
  const headers = parsed.sheets[0].headers.map((value) => value.trim());
  requireSource(required.every((name) => headers.includes(name)), 'A source file is missing required columns');
  return parsed.rows.map(({ cells, meta }) => Object.fromEntries(headers
    .map((name, index) => [name, meta?.[index]?.formula ? '' : cells[index] || ''])
    .filter(([name]) => name)));
}

function available(value) {
  const text = String(value || '').trim();
  return !text || /^(not publicly available|not applicable|unknown|pending|—)$/i.test(text) ? null : text;
}

function mapsLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'www.google.com' && url.pathname.startsWith('/maps/')) return url.href;
  } catch { /* Search links are generated in the portal when the source has none. */ }
  return null;
}

function indianMobile(value) {
  const phone = normalizePhone(available(value), 'IN');
  return phone.ok && /^\+91[6-9]\d{9}$/.test(phone.normalized) ? phone.normalized : null;
}

function schoolRecord(row) {
  const sourceId = row['Lead ID'];
  requireSource(/^NS-[A-Z0-9-]+$/.test(sourceId) && row.District && row.Mandal, 'A school has an invalid Lead ID, district or mandal');
  const mobile = indianMobile(row['Institutional mobile']);
  const landline = normalizePhone(available(row['School landline']), 'IN');
  const email = normalizeEmail(available(row['Institutional email']));
  const udise = available(row['UDISE code']);
  const rep = available(row['Assigned executive']);
  const priority = available(row.Priority);
  requireSource((!rep && ['Government', 'Private aided'].includes(row.Management)) ||
    (REP_LABELS.includes(rep) && row.Management === 'Private unaided' && ['A','B','C'].includes(priority)),
  `Invalid management or allocation for ${sourceId}`);
  const normalized = normalizeSchool({
    school_name: row['Official school name'], udise, country: 'IN', state: row.State,
    district: row.District, mandal: row.Mandal, locality: available(row['Town / village / habitation']),
    postal_code: available(row['PIN code']), address_line_1: available(row['Postal address as published']),
    phone: mobile || (landline.ok ? landline.normalized : null), email: email.ok ? email.normalized : null,
    website: available(row.Website), management_type: row.Management, board: available(row['Board / curriculum']),
    estimated_student_count: available(row['Reported students']), notes: available(row.Notes),
  });
  requireSource(normalized.valid, `Could not normalize ${sourceId}: ${normalized.errors.map((error) => error.field).join(', ')}`);
  return {
    source_id: sourceId, rep, name: normalized.school_name, district: row.District, mandal: row.Mandal,
    locality: normalized.location.locality_raw, cluster: available(row.Cluster), priority,
    score: priority ? Number(row['Lead score']) : null, maps_url: mapsLink(row['Campus directions']),
    mobile, data: row, normalized: { ...normalized, contacts: [] },
  };
}

function readSources(buffers) {
  requireSource(SOURCE_FIELDS.every((name) => Buffer.isBuffer(buffers[name])), 'Upload the master, coverage, workbook, and all three assignment CSVs');
  const csv = (name, headers) => rowsOf(parseCsv(buffers[name], { delimiter: ',' }), headers);
  const workbook = (name, headers) => rowsOf(parseXlsx(buffers.workbook, { sheetName: name, headerRow: 6 }), headers);
  const master = csv('master', ['Lead ID', 'Official school name', 'Management', 'Assigned executive', 'UDISE code', 'Campus directions']);
  const sourceById = new Map(master.map((row) => [row['Lead ID'], row]));
  requireSource(master.length === sourceById.size, 'The master contains duplicate Lead IDs');
  const schools = master.map(schoolRecord);
  const udises = schools.map((row) => row.normalized.udise_code).filter(Boolean);
  requireSource(udises.length === new Set(udises).size, 'The master contains duplicate valid UDISE identifiers');
  const counts = { reference: schools.filter((s) => !s.rep).length, priority_a: schools.filter((s) => s.priority === 'A').length };
  for (const label of REP_LABELS) {
    const assigned = csv(label, ['Lead ID', 'Assigned executive']);
    counts[label] = assigned.length;
    const ids = new Set(assigned.map((row) => row['Lead ID']));
    requireSource(ids.size === assigned.length && schools.filter((row) => row.rep === label).every((row) => ids.has(row.source_id)) &&
      assigned.every((row) => {
        const source = sourceById.get(row['Lead ID']);
        return source && source['Assigned executive'] === label && Object.entries(row).every(([key, value]) => source[key] === value);
      }), `${label}'s CSV differs from the master allocation`);
  }
  const coverage = csv('coverage', ['Level', 'Current district', 'Mandal', 'Settlement']).map((row) => ({
    source_key: stableHash([row.Level, row['Current district'], row.Mandal, row.Settlement, row['Village code']]),
    district: row['Current district'], mandal: row.Mandal, settlement: row.Settlement || null, level: row.Level,
    data: row,
  }));
  counts.coverage = coverage.length;
  requireSource(new Set(coverage.map((row) => row.source_key)).size === coverage.length, 'Geographic coverage has duplicate source keys');

  const schedule = workbook('Monthly Route Planner', ['Executive', 'Week', 'Day', 'Activity', 'Target lead IDs']).map((row) => {
    const label = row.Executive;
    const week = Number(row.Week);
    const weekday = DAY_OFFSETS[row.Day];
    const targets = row['Activity'] === 'Field' ? row['Target lead IDs'].split(/\s*\/\s*/).filter(Boolean) : [];
    requireSource(REP_LABELS.includes(label) && Number.isInteger(week) && week >= 1 && week <= 4 && weekday !== undefined &&
      (weekday === 4 ? row.Activity === 'Office' : row.Activity === 'Field' && targets.length > 0) &&
      targets.every((id) => sourceById.get(id)?.['Assigned executive'] === label),
    'The workbook has a draft day or target outside the master allocation');
    return { source_label: label, week, weekday, hub: row['Cluster hub'], targets, notes: row['Appointment notes'] || null };
  });
  requireSource(new Set(schedule.map((row) => `${row.source_label}:${row.week}:${row.weekday}`)).size === schedule.length, 'The workbook contains duplicate draft days');
  counts.field = schedule.filter((row) => row.targets.length).length;
  counts.office = schedule.length - counts.field;
  const budgetInputs = new Map(workbook('Monthly Budget Calculator', ['Budget driver','Input / current value'])
    .map((row) => [row['Budget driver'], row['Input / current value']]));
  const budget = {
    reserve: Number(budgetInputs.get('Contingency share')),
    motorcycle_kmpl: Number(budgetInputs.get('Bike efficiency (km/L)')),
    car_kmpl: Number(budgetInputs.get('Car efficiency (km/L)')),
    fuel_rate: Number(budgetInputs.get('Narayanpet petrol proxy (₹/L)')),
  };
  requireSource(Object.values(budget).every((value) => value > 0) && budget.reserve < 1, 'The workbook budget assumptions are missing or invalid');
  const matchesBaseline = Object.entries(EXPECTED).every(([key, count]) => counts[key] === count);
  return { schools, coverage, schedule, counts, matchesBaseline, budget };
}

module.exports = { readSources, SOURCE_FIELDS, REP_LABELS, EXPECTED, indianMobile };
