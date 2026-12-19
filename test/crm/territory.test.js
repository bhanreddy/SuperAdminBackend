const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { createServer } = require('node:http');
const postgres = require('postgres');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');

const ROOT = process.env.SCHOOLIMS_TERRITORY_SOURCE_DIR;
const IDS = {
  operator: '11111111-1111-4111-8111-111111111111',
  Arun: '22222222-2222-4222-8222-222222222222',
  Naveen: '33333333-3333-4333-8333-333333333333',
  Kiran: '44444444-4444-4444-8444-444444444444',
};

test('territory routing includes every leg, with a pending leg for a missing pin', async () => {
  const { budgetEstimate, fullTankMileage, routeInputs, routeLegs, valhallaLeg } = require('../../src/services/crm/territoryTrips');
  const base = { lat: 16.87, lng: 77.62 };
  const stops = [
    { id:'one', school_name:'Campus A', lat:16.88, lng:77.63, pin_state:'VERIFIED' },
    { id:'two', school_name:'Campus B', lat:16.89, lng:77.64, pin_state:'VERIFIED' },
  ];
  const legs = await routeLegs(routeInputs(stops,base),'MOTORCYCLE',async (from,to) => ({
    meters:from.label==='Maddur'?20000:30000,seconds:600,
  }));
  assert.deepEqual(legs.map((leg)=>[leg.from,leg.to]), [['Maddur','Campus A'],['Campus A','Campus B'],['Campus B','Maddur']]);
  const meters = legs.reduce((total,leg)=>total+leg.meters,0);
  assert.deepEqual(budgetEstimate(meters,'MOTORCYCLE',{
    motorcycle_kmpl:40,fuel_rate:117.07,field_allowance:0,per_stop_allowance:0,per_km_allowance:0,monthly_allowance:0,
  }),{liters:2,fuel:234.14,total:234.14});
  assert.equal(budgetEstimate(null,'MOTORCYCLE',{}),null);
  const provisional = routeInputs([{ ...stops[0],pin_state:'CANDIDATE' }],base);
  assert.equal(provisional[1].approximate,true);
  assert.equal(provisional[1].lat,stops[0].lat);
  const candidate = routeInputs([{ ...stops[0],pin_state:'UNVERIFIED' }],base);
  assert.deepEqual(await valhallaLeg(candidate[0],candidate[1],'MOTORCYCLE'),{reason:'PIN_REQUIRED'});
  const savedUrl=process.env.VALHALLA_URL;
  process.env.VALHALLA_URL='https://private-router.example/';
  try {
    assert.deepEqual(await valhallaLeg(base,stops[0],'CAR',async()=>({ok:false})),{reason:'ROAD_ROUTE_UNAVAILABLE'});
  } finally {
    if (savedUrl) process.env.VALHALLA_URL=savedUrl;
    else delete process.env.VALHALLA_URL;
  }
  assert.deepEqual(fullTankMileage([
    {odometer:'100',liters:'8',full_tank:true},
    {odometer:'140',liters:'2',full_tank:false},
    {odometer:'300',liters:'3',full_tank:true},
    {odometer:'350',liters:'1.5',full_tank:false},
  ]),{intervals:1,km:200,liters:5,kmpl:40});
});

async function database(t) {
  const db = new PGlite();
  const server = new PGLiteSocketServer({ db, host:'127.0.0.1',port:0,maxConnections:15 });
  await server.start();
  const url = `postgres://postgres:postgres@127.0.0.1:${server.server.address().port}/postgres`;
  const sql = postgres(url,{max:1,ssl:false,onnotice:()=>{}});
  t.after(async()=>{ await sql.end({timeout:2}); await server.stop(); await db.close(); });
  return { url,sql };
}

function syntheticSource() {
  const { normalizeSchool }=require('../../src/services/crm/normalization');
  const labels=['Arun','Naveen','Kiran'];
  const schools=labels.map((rep,index)=>{
    const name=`Field School ${index}`;
    const mandal=['Maddur','Kosgi','Damaragidda'][index];
    const district = index === 1 ? 'Vikarabad' : 'Narayanpet';
    const mobile=index===0?'+919876543210':null;
    const normalized={ ...normalizeSchool({name,country:'IN',state:'Telangana',district,mandal,
      udise:`3625000000${index}`,phone:mobile }),contacts:[] };
    return {source_id:`NS-3625000000${index}`,rep,name,district,mandal,locality:'Maddur',
      cluster:'Maddur–Kosgi',priority:index===0?'A':'B',score:90-index,mobile,data:{},normalized};
  });
  return {schools,coverage:[],schedule:schools.map((row)=>({source_label:row.rep,week:1,weekday:0,hub:'Maddur',
    targets:[row.source_id],notes:'Draft'})),counts:{Arun:1,Naveen:1,Kiran:1,priority_a:1,reference:0,coverage:0,field:3,office:0},matchesBaseline:false,
  budget:{reserve:.1,fuel_rate:117.07,motorcycle_kmpl:40,car_kmpl:15}};
}

function fullSource() {
  const { readSources, SOURCE_FIELDS }=require('../../src/services/crm/territorySource');
  const files={master:'Master.csv',coverage:'Coverage.csv',workbook:'Sales_Intelligence.xlsx'};
  return readSources(Object.fromEntries(SOURCE_FIELDS.map((key)=>[key,
    readFileSync(join(ROOT,`NexSyrus_SchoolIMS_${files[key]||key+'.csv'}`))])));
}

test('territory import, private HTTP access, visit replay, route release and assignment transfer', {timeout:90000}, async (t) => {
  const crm = await database(t);
  const directory = await database(t);
  const secret='territory-local-test-secret-with-enough-bytes';
  Object.assign(process.env,{
    SCHOOL_DATABASE_URL:directory.url, CRM_DATABASE_URL:crm.url,
    SCHOOL_SUPABASE_URL:'http://127.0.0.1:9',SCHOOL_SUPABASE_ANON_KEY:'test-anon',
    SCHOOL_SUPABASE_SERVICE_ROLE_KEY:'test-service',SCHOOL_SUPABASE_JWT_SECRET:secret,
    SUPERADMIN_JWT_SECRET:secret, ALLOWED_ORIGINS:'*',
  });
  await crm.sql.unsafe('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;');
  const { applyCrmMigrations } = require('../../src/db/applyCrmMigrations');
  await applyCrmMigrations(crm.url);
  await directory.sql.unsafe(`
    CREATE TABLE internal_users(id uuid PRIMARY KEY,auth_user_id uuid,employee_id text,full_name text,email text,phone text,
      role text,status text,manager_id uuid,territory text,token_version int DEFAULT 0,updated_at timestamptz DEFAULT now());
    CREATE TABLE internal_user_permission_overrides(user_id uuid,permission text,effect text);
    CREATE TABLE internal_user_schools(user_id uuid,school_id int);
    CREATE TABLE founders(id uuid PRIMARY KEY,user_id uuid,is_active boolean,full_name text,email text);
  `);
  for (const [name,id] of Object.entries(IDS)) {
    await directory.sql`INSERT INTO internal_users(id,full_name,email,role,status)
      VALUES (${id},${name},${name+'@example.test'},${name==='Kiran' ? 'FOUNDER' : 'SUPER_ADMIN'},'ACTIVE')`;
  }
  // Even a previous broad override is filtered after account scoping.
  await directory.sql`INSERT INTO internal_user_permission_overrides VALUES (${IDS.Arun},'territory.manage','GRANT'),(${IDS.Arun},'users.manage','GRANT')`;
  const source=ROOT?fullSource():syntheticSource();
  if (ROOT) {
    assert.equal(source.matchesBaseline,true);
    assert.equal(source.schools.filter((row)=>row.mobile).length,13);
    assert.ok(source.schools.filter((row)=>row.rep).every((row)=>row.maps_url));
  }
  const { previewImport,applyImport }=require('../../src/services/crm/territoryImport');
  const managerScope={manager:true,kind:'platform',actor:{id:IDS.operator,platform:true}};
  const selected={Arun:IDS.Arun,Naveen:IDS.Naveen,Kiran:IDS.Kiran};
  const preview=await previewImport(crm.sql,directory.sql,managerScope,source,selected);
  const expected=source.counts.Arun+source.counts.Naveen+source.counts.Kiran;
  assert.equal(preview.actions.CREATE,expected);
  const result=await applyImport(crm.sql,directory.sql,managerScope,preview.id,false);
  assert.equal(result.assigned,expected);
  assert.deepEqual(await applyImport(crm.sql,directory.sql,managerScope,preview.id,false),result);
  const next=await previewImport(crm.sql,directory.sql,managerScope,source,selected);
  assert.equal(next.actions.KEEP,expected);
  assert.equal((await applyImport(crm.sql,directory.sql,managerScope,next.id,false)).created,0);

  const { createApp }=require('../../src/app');
  const http=createApp().listen(0,'127.0.0.1');
  await new Promise((resolve)=>http.once('listening',resolve));
  t.after(()=>new Promise((resolve)=>http.close(resolve)));
  const url=`http://127.0.0.1:${http.address().port}/api/super-admin`;
  async function request(name,path,method='GET',body) {
    const token=jwt.sign({sub:IDS[name],email:name+'@example.test'},secret);
    const response=await fetch(url+path,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined});
    const text=await response.text();
    return {status:response.status,body:response.headers.get('content-type')?.includes('json')?JSON.parse(text):text};
  }
  const own=await request('Arun','/territory/schools?priority=A');
  assert.equal(own.status,200,JSON.stringify(own.body));
  const arun=own.body.rows.find((row)=>row.priority==='A');
  const naveen=(await request('Naveen','/territory/schools')).body.rows[0];
  assert.ok(arun && naveen);
  const contactsPage = await request('Arun','/territory/today?kind=FIRST_CONTACT');
  assert.equal(contactsPage.status,200);
  assert.ok(contactsPage.body.rows.every(row=>row.kind==='FIRST_CONTACT'));
  const afterContacts = await request('Arun','/territory/today?kind=FIRST_CONTACT&offset=1');
  assert.deepEqual(afterContacts.body.rows.slice(0,59),contactsPage.body.rows.slice(1));
  assert.equal((await request('Arun','/territory/today?kind=INVALID')).status,422);
  const mandals=await request('Arun','/territory/schools/mandals');
  assert.equal(mandals.status,200);
  assert.deepEqual(new Set(mandals.body.map((mandal)=>mandal.toLowerCase())),
    new Set(source.schools.filter((school)=>school.rep==='Arun').map((school)=>school.mandal.trim().toLowerCase()).filter(Boolean)));
  const districts = await request('Arun','/territory/schools/districts');
  assert.equal(districts.status, 200);
  if (!ROOT) {
    assert.deepEqual(districts.body, ['Narayanpet']);
    assert.deepEqual((await request('operator','/territory/schools/districts')).body, ['Narayanpet','Vikarabad']);
    assert.deepEqual((await request('operator','/territory/schools/mandals?district=vikarabad')).body, ['Kosgi']);
    assert.deepEqual((await request('Arun','/territory/schools/mandals?district=vikarabad')).body, []);
  }
  const district = arun.district.trim().toLowerCase();
  const assigned = source.schools.filter((school) => school.rep === 'Arun');
  assert.deepEqual(districts.body.map((name) => name.toLowerCase()),
    [...new Set(assigned.map((s) => s.district.trim().toLowerCase()).filter(Boolean))].sort());
  const districtQuery = 'district=' + encodeURIComponent(' ' + district + ' ');
  const scoped = await request('Arun','/territory/schools/mandals?' + districtQuery);
  assert.deepEqual(new Set(scoped.body.map((name) => name.toLowerCase())),
    new Set(assigned.filter((s) => s.district.trim().toLowerCase() === district)
      .map((s) => s.mandal.trim().toLowerCase()).filter(Boolean)));
  assert.deepEqual((await request('Arun','/territory/schools/mandals?district=MissingDistrict')).body, []);
  const filtered = await request('Arun', '/territory/schools?' + districtQuery + '&mandal=' + encodeURIComponent(arun.mandal));
  assert.ok(filtered.body.rows.some((row) => row.account_id === arun.account_id));
  assert.ok(filtered.body.rows.every((row) => row.district.trim().toLowerCase() === district));
  assert.deepEqual((await request('Arun','/territory/schools?district=MissingDistrict')).body.rows, []);
  const directoryPage=await request('operator','/territory/schools?limit=1');
  const arunMandal=await request('Arun',`/territory/schools?limit=1&mandal=${encodeURIComponent(arun.mandal.toLowerCase())}`);
  assert.equal(arunMandal.status,200);
  assert.equal(arunMandal.body.rows[0].mandal.trim().toLowerCase(),arun.mandal.trim().toLowerCase());
  const cursor=directoryPage.body.next;
  assert.equal(cursor,directoryPage.body.rows[0].source_id);
  const nextPage=await request('operator',`/territory/schools?limit=1&after=${encodeURIComponent(cursor)}`);
  assert.ok(nextPage.body.rows[0].source_id>cursor);
  assert.equal((await request('Arun',`/territory/schools/${naveen.account_id}`)).status,404);
  assert.equal((await request('Arun','/territory/management/export')).status,403);
  assert.equal((await request('Arun','/crm/accounts')).status,403);
  assert.equal((await request('Arun','/backups/stats')).status,403);
  const founderSales = await request('Kiran','/territory/today');
  assert.equal(founderSales.status,200,JSON.stringify(founderSales.body));
  assert.equal(founderSales.body.manager,false);
  assert.equal(founderSales.body.label,'Kiran');
  assert.equal(founderSales.body.target,20);
  assert.equal(founderSales.body.conversions.length,3);
  assert.equal(founderSales.body.budget_approver,false);
  assert.equal(founderSales.body.campus.schools,source.counts.Kiran);
  assert.equal((await request('Kiran','/crm/accounts')).status,200);
  assert.equal((await request('Kiran',`/territory/schools/${naveen.account_id}`)).status,404);
  assert.equal((await request('Kiran','/territory/management/export')).status,403);
  assert.equal((await request('Kiran','/field/plan/stops','POST',{school_account_id:naveen.account_id})).status,404);
  const kiran = (await request('Kiran','/territory/schools')).body.rows[0];
  const [{ owner_id: kiranOwner }] = await crm.sql`SELECT owner_id FROM crm_territory_reps WHERE user_id=${IDS.Kiran}`;
  const [{ id: referral }] = await crm.sql`
    INSERT INTO crm_accounts(name,account_type,vertical,lifecycle_stage,owner_founder_id)
    VALUES ('School from a referral','PROSPECT','SCHOOL','LEAD',${kiranOwner}) RETURNING id`;
  await crm.sql`INSERT INTO enquiries(name,email,account_id,assigned_to,outcome,closed_at)
    VALUES ('First win','win@example.test',${kiran.account_id},${kiranOwner},'WON',now()),
      ('Duplicate win','duplicate@example.test',${kiran.account_id},${kiranOwner},'WON',now()),
      ('Referral win','referral@example.test',${referral},${kiranOwner},'WON',now()),
      ('Previous month win','prior@example.test',${arun.account_id},${IDS.Arun},'WON',now()-interval '2 months'),
      ('Repeat from previous month','repeat@example.test',${arun.account_id},${IDS.Arun},'WON',now())`;
  const progress = (await request('Arun','/territory/today')).body.conversions;
  assert.deepEqual(progress[0],{rep:'Kiran',won:2});
  assert.deepEqual(progress.find(({rep})=>rep==='Arun'),{rep:'Arun',won:0});
  assert.equal((await request('Kiran','/field/visits/check-in','POST',{school_account_id:kiran.account_id})).status,403);
  const forbidden=await request('Arun','/field/plan/stops','POST',{school_account_id:naveen.account_id});
  assert.equal(forbidden.status,404,JSON.stringify(forbidden.body));
  const { importCandidates } = require('../../src/services/crm/territoryMaps');
  const mapCandidate = Buffer.from(JSON.stringify({candidates:[{
    source_id:arun.source_id,lat:16.87,lng:77.62,evidence:'https://www.openstreetmap.org/node/5512364481',
    reason:'Test candidate from map data',
  }]}));
  assert.equal((await importCandidates(crm.sql,managerScope,mapCandidate)).candidates,1);
  assert.equal((await importCandidates(crm.sql,managerScope,mapCandidate)).candidates,0);
  const pendingSchool=await request('Arun',`/territory/schools/${arun.account_id}`);
  assert.equal(pendingSchool.body.pin_state,'CANDIDATE');
  const candidates=await request('Arun','/territory/schools?pin=CANDIDATE');
  assert.ok(candidates.body.rows.some(row=>row.account_id===arun.account_id));
  assert.ok(candidates.body.rows.every(row=>row.pin_state==='CANDIDATE'));
  const noGps=await request('Arun',`/territory/schools/${arun.account_id}/pin`,'PUT',{
    method:'GPS',lat:16.87,lng:77.62,accuracy:100,captured_at:new Date().toISOString(),client_key:randomUUID()});
  assert.equal(noGps.status,422);
  const visit={outcome:'DM_UNAVAILABLE',location_note:'Location permission unavailable',client_key:randomUUID(),event_time:new Date().toISOString()};
  assert.equal((await request('Arun',`/territory/schools/${arun.account_id}/visits`,'POST',visit)).status,422);
  visit.next_action='Call principal';
  visit.follow_at=new Date(Date.now()+86400000).toISOString();
  const saved=await request('Arun',`/territory/schools/${arun.account_id}/visits`,'POST',visit);
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  const replay=await request('Arun',`/territory/schools/${arun.account_id}/visits`,'POST',visit);
  assert.equal(replay.body.id,saved.body.id);
  const beforeTransfer=await request('Arun',`/territory/schools/${arun.account_id}`);
  assert.equal(beforeTransfer.status,200,JSON.stringify(beforeTransfer.body));
  assert.equal(beforeTransfer.body.followups.length,1);

  const { kolkataDate }=require('../../src/services/crm/fieldVisits');
  const currentDay = (await request('Arun','/territory/today')).body.next_field_day;
  assert.equal(currentDay.date, kolkataDate());
  assert.equal(currentDay.status,'ACTIVE');
  assert.equal(currentDay.stops,1);
  const monday=new Date(`${kolkataDate(1)}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate()+(8-monday.getUTCDay())%7);
  const start=monday.toISOString().slice(0,10);
  const drafted=await request('operator','/territory/days/draft','POST',{monday:start});
  assert.equal(drafted.status,200,JSON.stringify(drafted.body));
  assert.equal(drafted.body.field,source.counts.field);
  const days=await request('Arun',`/territory/days?from=${start}`);
  assert.equal(days.status,200,JSON.stringify(days.body));
  const day=days.body[0];
  const route=await request('Arun',`/territory/days/${day.id}/route`,'POST',{vehicle:'MOTORCYCLE',release:false});
  assert.equal(route.status,200,JSON.stringify(route.body));
  assert.equal(route.body.released_at,null);
  assert.equal(route.body.road_meters,null);
  assert.ok(route.body.hold.includes('Complete all road legs'));
  const [published] = await crm.sql`
    SELECT mobile FROM crm_territory_schools WHERE account_id=${arun.account_id}`;
  assert.ok(published.mobile);
  assert.equal((await request('Arun',`/territory/schools/${arun.account_id}/events`,'POST',{
    kind:'WHATSAPP_PREFLIGHT',phone:published.mobile,client_key:randomUUID(),
  })).status,200);
  const record=(await request('Arun',`/territory/schools/${arun.account_id}`)).body;
  const outreach={kind:'OUTREACH_RESULT',phone:published.mobile,result:'REPLIED',client_key:randomUUID(),
    next_step:{mode:'keep',task_id:record.opportunity.task_id}};
  const urlEvents=`/territory/schools/${arun.account_id}/events`;
  const reply=await request('Arun',urlEvents,'POST',outreach);
  assert.equal(reply.status,200,JSON.stringify(reply.body));
  assert.equal((await request('Arun',urlEvents,'POST',outreach)).body.id,reply.body.id);
  const activity=await crm.sql`SELECT id FROM crm_activities WHERE enquiry_id=${record.opportunity.id} AND activity_type='CUSTOMER_MESSAGE'`;
  assert.equal(activity.length,1);
  const demoKey=randomUUID();
  const demoTime=new Date(Date.now()+86_400_000).toISOString();
  const demo=await request('Arun',`/territory/schools/${arun.account_id}/demos`,'POST',{
    starts_at:demoTime,agenda:'Attendance demo',client_key:demoKey,
  });
  assert.equal(demo.status,200,JSON.stringify(demo.body));
  assert.equal((await request('Arun',`/territory/schools/${arun.account_id}/demos`,'POST',{
    starts_at:demoTime,agenda:'Attendance demo',client_key:demoKey,
  })).body.demo_id,demo.body.demo_id);

  const selectedDay=(await request('Arun',`/territory/days/${day.id}`)).body;
  assert.ok(selectedDay.stops.length);
  const stub=createServer((req,res)=>{
    let raw='';
    req.on('data',(chunk)=>{raw+=chunk;});
    req.on('end',()=>{
      const sent=JSON.parse(raw);
      assert.equal(sent.costing,'motorcycle');
      assert.equal(sent.locations.length,2);
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({trip:{summary:{length:20,time:1800}}}));
    });
  }).listen(0,'127.0.0.1');
  await new Promise((resolve)=>stub.once('listening',resolve));
  t.after(()=>new Promise((resolve)=>stub.close(resolve)));
  process.env.VALHALLA_URL=`http://127.0.0.1:${stub.address().port}/`;
  const base=await request('operator','/territory/settings/base','PUT',{lat:16.866,lng:77.621,source:'https://example.test/office'});
  assert.equal(base.status,200,JSON.stringify(base.body));
  const budget=await request('operator','/territory/settings/budget','PUT',{
    month:start,cap_type:'TEAM',cap:30_000,reserve:.1,motorcycle_kmpl:40,car_kmpl:15,fuel_rate:117.07,
    fuel_rate_label:'Staging rate',field_allowance:50,per_stop_allowance:25,per_km_allowance:2,monthly_allowance:0,
  });
  assert.equal(budget.status,200,JSON.stringify(budget.body));
  for(const [index,stop] of selectedDay.stops.entries()){
    const set=await request('operator',`/territory/schools/${stop.school_account_id}/pin`,'PUT',{
      method:'OFFICIAL',lat:16.88+index*.012,lng:77.63,evidence:'https://example.test/campus',client_key:randomUUID(),
    });
    assert.equal(set.status,200,JSON.stringify(set.body));
    const appointment=await request('Arun',`/territory/days/${day.id}/stops/${stop.id}/appointment`,'PUT',{
      at:`${start}T10:00:00+05:30`,
    });
    assert.equal(appointment.status,200,JSON.stringify(appointment.body));
  }
  assert.equal((await request('Arun',`/territory/days/${day.id}/route`,'POST',{vehicle:'MOTORCYCLE',release:true})).status,403);
  const estimate=await request('operator',`/territory/days/${day.id}/route`,'POST',{vehicle:'MOTORCYCLE'});
  assert.equal(estimate.status,200);
  const reviewPath = `/territory/days?from=${start}&budget_review=1`;
  assert.equal((await request('Arun',reviewPath)).status,403);
  assert.ok((await request('operator',reviewPath)).body.some((row)=>row.id===day.id));
  const quote = { vehicle:'MOTORCYCLE',release:true,expected_signature:estimate.body.signature,
    expected_road_meters:estimate.body.road_meters,expected_total:estimate.body.planned_total_rupees };
  assert.equal((await request('operator',`/territory/days/${day.id}/route`,'POST',{...quote,expected_road_meters:0})).status,409);
  const released=await request('operator',`/territory/days/${day.id}/route`,'POST',quote);
  assert.equal(released.status,200,JSON.stringify(released.body));
  assert.ok(released.body.released_at);
  assert.equal((await request('operator',`/territory/days/${day.id}/route`,'POST',quote)).body.released_at,released.body.released_at);
  assert.ok(!(await request('operator',reviewPath)).body.some((row)=>row.id===day.id));
  assert.equal(released.body.legs.length,selectedDay.stops.length+1);
  assert.equal(released.body.legs.at(-1).to,'Maddur');
  assert.equal(released.body.road_meters,(selectedDay.stops.length+1)*20000);
  const expectedCost = Number(estimate.body.planned_fuel_rupees) + 50 + 25 * selectedDay.stops.length + 2 * estimate.body.road_meters / 1000;
  assert.equal(Number(released.body.planned_total_rupees),expectedCost);
  const claimed=await request('Arun',`/territory/days/${day.id}/actual`,'PUT',{
    vehicle:'MOTORCYCLE',odometer_start:100,odometer_end:180,actual_spend:243.50,
  });
  assert.equal(claimed.status,200,JSON.stringify(claimed.body));
  assert.equal(claimed.body.actual_km,80);
  const transfer=await request('operator',`/territory/schools/${arun.account_id}/transfer`,'POST',{executive_id:IDS.Naveen,reason:'Redistribute a route'});
  assert.equal(transfer.status,200,JSON.stringify(transfer.body));
  assert.equal((await request('Arun',`/territory/schools/${arun.account_id}`)).status,404);
  const nowOwned=await request('Naveen',`/territory/schools/${arun.account_id}`);
  assert.equal(nowOwned.status,200,JSON.stringify(nowOwned.body));
  assert.equal(nowOwned.body.followups.length,1);
  const [visitOwner]=await crm.sql`SELECT executive_id FROM sales_visits WHERE id=${saved.body.id}`;
  assert.equal(visitOwner.executive_id,IDS.Arun);
  assert.equal((await request('operator','/territory/management/report')).status,200);
  assert.equal((await request('operator','/territory/management/export')).status,200);
});

test('school visit selections, scheduling, rollback, and rep-only reminders work in both workspaces', { timeout: 30000 }, async (t) => {
  const crm = await database(t);
  const directory = await database(t);
  Object.assign(process.env, {
    SCHOOL_DATABASE_URL: directory.url, CRM_DATABASE_URL: crm.url,
    SCHOOL_SUPABASE_URL: 'http://127.0.0.1:9', SCHOOL_SUPABASE_ANON_KEY: 'test-anon',
    SCHOOL_SUPABASE_SERVICE_ROLE_KEY: 'test-service', SCHOOL_SUPABASE_JWT_SECRET: 'school-visit-test-secret',
    SUPERADMIN_JWT_SECRET: 'school-visit-test-secret',
  });
  const { applyCrmMigrations } = require('../../src/db/applyCrmMigrations');
  const field = require('../../src/services/crm/fieldVisits');
  const territory = require('../../src/services/crm/territory');
  const { createVisitReminderBridge } = require('../../src/services/notifications/crmBridge');
  await crm.sql.unsafe('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;');
  await applyCrmMigrations(crm.url);

  const owner = randomUUID();
  await crm.sql`INSERT INTO founders(id) VALUES (${owner})`;
  await crm.sql`INSERT INTO crm_territory_reps(user_id,owner_id,source_label) VALUES (${IDS.Naveen},${owner},'Naveen')`;
  const [{ id: fieldSchool }, { id: territorySchool }] = await crm.sql`
    INSERT INTO crm_accounts(name,account_type,vertical,lifecycle_stage,owner_founder_id)
    VALUES ('Field campus','PROSPECT','SCHOOL','LEAD',NULL), ('Territory campus','PROSPECT','SCHOOL','LEAD',${owner}) RETURNING id`;
  await crm.sql`INSERT INTO crm_territory_schools(source_id,account_id,school_name,district,mandal,data)
    VALUES ('territory-test',${territorySchool},'Territory campus','District','Mandal',${crm.sql.json({ Principal: 'Published principal' })})`;
  const [{ id: contact }] = await crm.sql`INSERT INTO crm_contacts(account_id,full_name,role_title)
    VALUES (${fieldSchool},'Office contact','Administrator') RETURNING id`;
  const date = field.kolkataDate(2);
  const answers = {
    outcome: 'DEMO', met_contact_id: contact, approval: 'NOT_MET', approver_role: 'OWNER',
    needs: ['FEES', 'TRANSPORT'], brochure_interests: ['COPILOT', 'LIVE_BUS'], erp: 'YES', vendor: 'EDUNEXT',
    improvement: 'INTEGRATION', timing: 'NEXT_TERM', reason: 'CONTRACT',
    next_action: 'PROPOSAL', followup_date: field.kolkataDate(1), next_visit_date: date,
  };
  const fieldScope = { kind: 'owner', founderId: IDS.Arun, actor: { id: IDS.Arun } };
  const territoryScope = { kind: 'owner', manager: false, ownerId: owner, executiveId: IDS.Naveen, actor: { id: IDS.Naveen } };
  const fieldVisit = await field.checkIn(crm.sql, fieldScope, {
    school_account_id: fieldSchool, remote_reason: 'GPS unavailable', client_key: 'checkin-school-form-test',
  });
  assert.ok(fieldVisit.checkin_at);
  const unavailableDate = field.kolkataDate(3);
  await crm.sql`INSERT INTO sales_field_days (executive_id,date,status,client_key)
    VALUES (${IDS.Arun},${unavailableDate},'COMPLETED','closed-test-day')`;
  await assert.rejects(field.completeVisit(crm.sql, fieldScope, fieldVisit.id, {
    visit_form: { ...answers, next_visit_date: unavailableDate },
  }), { code: 'REVISIT_DAY_UNAVAILABLE' });
  assert.equal((await field.getVisit(crm.sql, fieldScope, fieldVisit.id)).status, 'CHECKED_IN');
  assert.equal((await field.listFollowups(crm.sql, fieldScope)).length, 0);

  await field.completeVisit(crm.sql, fieldScope, fieldVisit.id, { visit_form: answers });
  await field.completeVisit(crm.sql, fieldScope, fieldVisit.id, { visit_form: answers });
  const checked = await field.getVisit(crm.sql, fieldScope, fieldVisit.id);
  assert.equal(checked.contact_name, 'Office contact');
  for (const [key, value] of Object.entries(answers)) assert.deepEqual(checked.visit_form[key], value);
  assert.equal((await field.listFollowups(crm.sql, fieldScope)).length, 1);
  const fieldPlan = await field.getPlan(crm.sql, fieldScope, date);
  assert.equal(fieldPlan.stops.length, 1);
  assert.equal(new Date(fieldPlan.stops[0].revisit_reminder_at).toISOString(), `${date}T02:30:00.000Z`);

  const territoryPayload = {
    client_key: 'territory-school-form-test', location_note: 'GPS unavailable',
    visit_form: { ...answers, met_contact_id: undefined, met_role: 'PRINCIPAL', next_action: 'REVISIT' },
  };
  await assert.rejects(territory.logVisit(crm.sql, territoryScope, territorySchool, {
    ...territoryPayload, visit_form: answers,
  }), { code: 'VISIT_FORM_VALIDATION' });
  const logged = await territory.logVisit(crm.sql, territoryScope, territorySchool, territoryPayload);
  assert.equal((await territory.logVisit(crm.sql, territoryScope, territorySchool, territoryPayload)).id, logged.id);
  const schoolRecord = await territory.getSchool(crm.sql, territoryScope, territorySchool);
  assert.equal(schoolRecord.visits[0].contact_name, 'Published principal');
  assert.deepEqual(schoolRecord.visits[0].visit_form.brochure_interests, answers.brochure_interests);
  assert.equal(schoolRecord.followups.length, 0);
  const territoryPlan = await field.getPlan(crm.sql, { founderId: IDS.Naveen }, date);
  assert.equal(territoryPlan.stops.length, 1);
  assert.equal(territoryPlan.day.territory_activity, 'FIELD');

  await directory.sql.unsafe(`
    CREATE TABLE internal_users(id uuid PRIMARY KEY,auth_user_id uuid,status text);
    CREATE TABLE founders(id uuid PRIMARY KEY,user_id uuid);
    CREATE TABLE superadmin_notification_events(source_key text PRIMARY KEY,channel text,kind text,title text,
      body text,audience jsonb,action_path text,expires_at timestamptz)
  `);
  await directory.sql`INSERT INTO internal_users VALUES
    (${IDS.Arun},NULL,'ACTIVE'),(${IDS.Naveen},NULL,'ACTIVE'),(${IDS.operator},NULL,'ACTIVE')`;
  const copyReminders = createVisitReminderBridge(directory.sql, crm.sql);
  assert.equal(await copyReminders(), 0);
  // Advance the stop dates and reminder times in the test database only.
  await crm.sql`UPDATE sales_visits SET revisit_reminder_at=now()-interval '1 minute' WHERE id IN
    (${fieldPlan.stops[0].id},${territoryPlan.stops[0].id})`;
  // Today's original field days already exist, so move the stops onto them.
  await crm.sql`UPDATE sales_visits v SET field_day_id=d.id FROM sales_field_days d
    WHERE v.id IN (${fieldPlan.stops[0].id},${territoryPlan.stops[0].id}) AND d.executive_id=v.executive_id
      AND d.date=${field.kolkataDate()}`;
  assert.equal(await copyReminders(), 2);
  assert.equal(await copyReminders(), 0);
  const events = await directory.sql`SELECT * FROM superadmin_notification_events ORDER BY body`;
  assert.deepEqual(events.map((event) => event.audience), [
    { mode: 'direct', user_ids: [IDS.Arun] }, { mode: 'direct', user_ids: [IDS.Naveen] },
  ]);
  assert.equal(events[0].action_path, `/field/visit/${fieldPlan.stops[0].id}`);
  assert.equal(events[1].action_path, `/territory/school/${territorySchool}?panel=visit`);
});
