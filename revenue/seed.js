// @ts-check
const fs = require('node:fs'),
  path = require('node:path');
const { command } = require('./service');
const { day, iso, uuid, check } = require('./common');
const { topics } = require('./studio');
const key = (ctx, role) => fs.readFileSync(path.join(ctx.dir, role + '.key'), 'utf8').trim();
async function initialize(ctx) {
  if (ctx.mode === 'crm') return;
  const demo = ctx.mode === 'demo';
  const run = (b, role = 'admin') => command(ctx, key(ctx, role), { ...b, event: 'seed/' + uuid() });
  const known = await ctx.tx((q) => q('SELECT topic FROM rev_facts'));
  const sample = {
    Feature: 'Training fixture · school office workflow review',
    'Price INR': '100000',
    Terms: 'Synthetic annual subscription · one campus · INR',
  };
  const history = {
    Company: 'NexSyrus Pvt. Ltd. · Bhanu Bhai · SchoolIMS',
    Geography: 'Telangana and Andhra Pradesh are historical leads. Confirm current targeting.',
    Audience: 'Hypothesis · school principal, operations lead and trust purchase committee',
    Playbook: 'Discovery → decision criteria → short demo → agreed next step',
    Brand: 'Provisional maroon, warm white and slate. Verify public usage.',
  };
  for (const topic of topics)
    if (!known.some((t) => t.topic === topic)) {
      if (demo && sample[topic])
        await run({
          op: 'fact',
          topic,
          value: sample[topic],
          source: 'Synthetic training fixtures only',
          revision: '1',
          approved: true,
          verified: day(),
        });
      else
        await ctx.tx((q) =>
          q(
            'INSERT INTO rev_facts(topic,value,source,version) VALUES($1,$2,$3,$4)',
            topic,
            history[topic] || 'Unknown',
            history[topic] ? 'Founder brief / hypothesis' : 'Awaiting owner',
            '1'
          )
        );
    }
}
async function lifecycle(ctx, index, stage, campaign, clock = iso) {
  check(ctx.mode === 'demo', 'Synthetic fixtures only');
  const admin = key(ctx, 'admin'),
    rep = key(ctx, 'sales');
  const send = (b, who = rep) => command(ctx, who, { event: uuid(), ...b });
  const names = [
    'Amber Grove',
    'Juniper Valley',
    'Cedar Heights',
    'Willow Park',
    'Silver Oak',
    'Orchid Hill',
    'Riverstone',
    'Maple Square',
    'Suncrest',
    'Pearl Ridge',
    'Linden Hall',
    'Coral Bay',
  ];
  const row = {
    school: (names[index] || 'Fixture ' + index) + ' School',
    source_id: 'training-' + index,
    branch: 'Main',
    city: 'Sample district',
    email: 'office' + index + '@example.invalid',
    source: 'Synthetic · training only',
    campaign: campaign || '',
    utm_source: campaign ? 'google' : '',
    utm_medium: campaign ? 'cpc' : '',
    utm_campaign: campaign || '',
  };
  const data = { rows: [row], name: 'Synthetic schools', due: clock(index % 2 ? 0.03 : -0.2) };
  const preview = await send({ ...data, op: 'preview' });
  const saved = await send({ ...data, op: 'import', preview: preview.token });
  const id = saved.result[0].id;
  if (!id) return;
  const get = async () => ctx.tx(async (q) => (await require('./read').schools(q, { role: 'admin' }, id))[0]);
  const move = async (op, extra = {}, who = rep) =>
    send(
      {
        op,
        id,
        version: (await get()).row_version,
        evidence: 'Training record ' + index,
        next: 'Check decision route',
        due: clock(1),
        ...extra,
      },
      who
    );
  if (stage >= 1) await move('contacted', { next: 'Confirm buying committee' });
  if (stage >= 2)
    await move('qualify', {
      real: true,
      need: 'Office workflow review',
      route: 'Office introduction to principal',
      fit: 'Synthetic workflow scope',
      next: 'Agree a demo slot',
    });
  if (stage >= 3)
    await move('book', {
      start: clock(stage === 3 ? 0.02 : -0.15),
      agenda: 'Review current process',
      next: 'Prepare demo notes',
    });
  if (stage >= 4)
    await move('complete', { evidence: 'Requested terms for review', next: 'Prepare proposal' });
  if (stage >= 5) {
    const proposal = await send({ op: 'draft', kind: 'Proposal', id, valid: day(clock(14)) });
    await send(
      { op: 'review', id: proposal.id, approve: true, feedback: 'Training price and terms verified' },
      admin
    );
    await move('deliver', {
      offer: proposal.offer,
      evidence: 'Synthetic transmission log ' + index,
      next: 'Review proposal with buyer',
    });
    if (stage >= 6) await move('negotiate', { next: 'Confirm terms with committee' });
    if (stage === 7) {
      await move(
        'win',
        {
          offer: proposal.offer,
          evidence: 'Simulated signed order ' + index,
          signed: true,
          ref: 'SO-' + index,
          dueDate: day(clock(365)),
          recurring: '100000',
          next: '',
        },
        admin
      );
      await move(
        'invoice',
        { amount: '100000', ref: 'INV-' + index, dueDate: day(clock(7)), next: '' },
        admin
      );
      await move(
        'payment',
        {
          amount: '40000',
          ref: 'RCPT-' + index,
          parent: (await get()).ledger.find((x) => x.kind === 'invoice').id,
          next: '',
          evidence: 'Synthetic settlement reference ' + index,
        },
        admin
      );
    }
  }
  return id;
}
async function seed(ctx) {
  await initialize(ctx);
  if (ctx.mode !== 'demo') return;
  if ((await ctx.tx((q) => q("SELECT 1 FROM rev_events WHERE op='seeded'"))).length) return;
  const run = (b, role = 'admin') => command(ctx, key(ctx, role), { event: uuid(), ...b });
  let [c] = await ctx.tx((q) => q("SELECT * FROM rev_campaigns WHERE code='DEMO-SEARCH'"));
  if (!c)
    c = await run({
      op: 'campaign',
      name: 'School office walkthrough',
      code: 'DEMO-SEARCH',
      objective: 'Qualified demos',
      audience: 'School operations leads',
      geography: 'Test region',
      offer: 'Short discovery call',
      channel: 'Search',
      cta: 'Request a demo',
      assets: 'Creative pending',
      landing: '/lead',
      tracking: 'First touch · campaign code',
      hypothesis: 'A focused invitation may reach more qualified buyers.',
      rules: 'Review after the decision window. Stop if permission is unclear.',
      start: day(iso(-7)),
      end: day(iso(14)),
    });
  for (const [i, stage] of [7, 6, 5, 4, 3, 3, 2, 2, 1, 0, 0, 0].entries())
    await lifecycle(ctx, i, stage, i < 8 ? 'DEMO-SEARCH' : null);
  const ads = {
    ads: true,
    rows: [
      {
        account: 'Synthetic account',
        campaign: 'DEMO-SEARCH',
        day: day(),
        amount: '12000',
        currency: 'INR',
        zone: 'Asia/Kolkata',
        clicks: '150',
        conversions: '9',
        shared: 'no',
        budget: '500',
      },
    ],
  };
  await run({ ...ads, op: 'import', preview: (await run({ ...ads, op: 'preview' })).token });
  await run({
    op: 'cost',
    kind: 'acquisition',
    ref: 'DEMO-COST',
    account: 'Training',
    day: day(),
    campaign: c.id,
    amount: '8000',
    evidence: 'Synthetic fixture',
  });
  await run({ op: 'draft', campaign: c.id, kind: 'Ad copy', lang: 'Telugu', due: day() }, 'sales');
  await run({ op: 'draft', campaign: c.id, kind: 'Creative brief', due: day() }, 'agent');
  await ctx.tx(async (q) => {
    await q(
      "UPDATE crm_tasks SET due_at=now()-interval '2 hours' WHERE title IN ('Review proposal with buyer','Agree a demo slot','Confirm buying committee') AND status='OPEN'"
    );
    await q(
      'UPDATE enquiries e SET next_follow_up_at=t.due_at FROM crm_tasks t WHERE e.next_action_task_id=t.id'
    );
    await q("INSERT INTO rev_events(op,data) VALUES('seeded','{}')");
  });
}
module.exports = { initialize, lifecycle, seed, key };
