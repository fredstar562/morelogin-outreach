// Offline checks (no browser, no MoreLogin): campaign validation, templates and variants, CSV import mapping,
// stage detection + limits, sheet round-trip, tracking tabs. Uses a throwaway database.
const fs = require('fs'); const os = require('os'); const path = require('path'); const assert = require('assert');
process.env.OUTREACH_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-')), 'test.db');
const camp = require('../src/campaign'); const sync = require('../src/sync'); const limits = require('../src/limits'); const db = require('../src/db');
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok', name); };

t('examples validate', () => { camp.load('example'); camp.load('example-inmail'); });
t('invalid campaigns are rejected', () => {
  assert.throws(() => camp.validate({ type: 'inmail', senders: ['x'], segments: [{ id: 's', sequence: [{ type: 'inmail', text: 'hi' }] }] }), /subject/);
  assert.throws(() => camp.validate({ type: 'connections', senders: ['x'], segments: [{ id: 's', sequence: [{ type: 'inmail', subject: 'a', text: 'b' }] }] }), /type must be/);
  assert.throws(() => camp.validate({ type: 'inmail', senders: ['x'], segments: [{ id: 's', sequence: [{ type: 'inmail', subject: 'a', text: 'b' }, { type: 'follow_up', day: 5, text: 'c' }, { type: 'follow_up', day: 3, text: 'd' }] }] }), /not after/);
});
t('templates, fallbacks, spintax', () => {
  const l = { first_name: 'Jane', company: '', data: {} };
  assert.strictEqual(camp.render('Hi {first_name}, {company|your team} {a|a}', l).text, 'Hi Jane, your team a');
  assert.deepStrictEqual(camp.render('Hi {missing_col}', l).missing, ['{missing_col}']);
});
t('A/B variants stick to a lead', () => {
  const step = { type: 'inmail', variants: [{ label: 'A', subject: 's1', text: 't1' }, { label: 'B', subject: 's2', text: 't2' }] };
  assert.strictEqual(camp.stepContent(step, { id: 1 }).variant, 'B');
  assert.strictEqual(camp.stepContent(step, { id: 2 }).variant, 'A');
  assert.strictEqual(camp.stepContent(step, { id: 2, variant: 'B' }).text, 't2');
});
t('CSV import maps public and Sales Nav URLs', () => {
  const rows = camp.parseCsv(fs.readFileSync(path.join(__dirname, '..', 'campaigns', 'example-inmail', 'leads.csv'), 'utf8'));
  const [a, b] = rows.map(camp.toLead);
  assert.strictEqual(a.slug, 'jane-doe-example'); assert.strictEqual(a.name, 'Jane Doe');
  assert.strictEqual(b.slug, 'sn:ACwAAExample123'); assert.ok(b.sn_url.includes('/sales/lead/ACwAAExample123')); assert.strictEqual(b.profile_url, '');
});
t('stage from MoreLogin note', () => {
  assert.strictEqual(limits.stageFromRemark('New Profile / Monitoring / Active / Banner, Location, pfp✅'), 'active');
  assert.strictEqual(limits.stageFromRemark('Optimise'), 'warmup');
  assert.strictEqual(limits.stageFromRemark('stage: paused, Active'), 'paused');
  assert.strictEqual(limits.stageFromRemark('Investors'), null);
});
t('limits: stage numbers, overrides, pauses, pending invites', () => {
  db.upsertSeat('p1', '', { name: 'P1', remark: 'Sending' });
  const L = limits.dailyLimits('p1');
  assert.strictEqual(L.stage, 'active'); assert.ok(L.connects <= 24 && L.connects >= 6);
  assert.strictEqual(limits.dailyLimits('p1', { stage: 'paused' }).connects, 0);
  assert.strictEqual(limits.dailyLimits('p1', { connects: 0 }).connects, 0);
  db.upsertSeat('p1', '', { pending_invites: 900 }); assert.strictEqual(limits.room('p1', 'connect'), 0);
  db.upsertSeat('p1', '', { pending_invites: 10 }); assert.ok(limits.room('p1', 'connect') > 0);
  limits.pause('p1', 'C1', 'test'); assert.strictEqual(limits.room('p1', 'inmail', { contract: 'C1' }), 0); assert.ok(limits.room('p1', 'inmail', { contract: 'C2' }) > 0);
});
t('Campaign sheet round-trip keeps sequence and flow', () => {
  const c = camp.load('example-inmail');
  const tabs = sync.campaignTabs(c, [{ name: 'Example Profile', id: '1', group: 'G', remark: '' }]);
  const asStrings = Object.fromEntries(Object.entries(tabs).map(([k, v]) => [k, v.map(r => r.map(x => x == null ? '' : String(x)))]));
  const back = sync.fromCampaignTabs(asStrings, {});
  camp.validate(back);
  assert.deepStrictEqual(back.segments.map(s => s.sequence), c.segments.map(s => s.sequence));
  assert.deepStrictEqual(back.flow, c.flow);
  assert.deepStrictEqual(back.accounts, c.accounts);
  assert.strictEqual(back.sender_group, c.sender_group);
});
t('tracking tabs', () => {
  const c = camp.load('example-inmail');
  db.insertLead({ campaign: c.name, segment: 'executive-directors', sender: 'p1', slug: 'x', profile_url: 'https://www.linkedin.com/in/x/', name: 'X Y', first_name: 'X', timezone: 'UTC' });
  const l = db.leads(c.name)[0];
  db.update(l.id, { positive: 1, replied_at: new Date().toISOString(), last_in_text: 'yes keen', contract: 'SN 1', category: 'positive' });
  db.event(l.id, 'p1', 'reply', 'yes keen', 'SN 1');
  const tabs = sync.trackingTabs(c);
  assert.strictEqual(tabs['Positive Replies'].length, 2); assert.strictEqual(tabs['Positive Replies'][1][3], 'X Y');
  assert.ok(tabs['Daily Log'].length >= 2); assert.ok(tabs['Accounts'].length >= 2);
});
console.log(`\n${n} checks passed`);
