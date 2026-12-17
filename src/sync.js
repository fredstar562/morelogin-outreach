// The two Google Sheets of a campaign.
//   Campaign sheet (setup, people edit it): Campaign, Segments, Messages, Conversation Flow, Lead Lists, Accounts, Profile Checklist
//   Tracking sheet (the engine writes it):  Leads, Positive Replies, Daily Log, Accounts, Booked, Do Not Contact
// campaign.json stays the engine's source; `sheets pull` turns the Campaign sheet into campaign.json and
// `sheets push` does the reverse. Every tab is also written as CSV to campaigns/<name>/sheets/ so it works
// without Google set up (and can be uploaded by hand or by the Claude agent).
const fs = require('fs');
const path = require('path');
const db = require('./db');
const sheets = require('./sheets');
const limits = require('./limits');
const log = require('./log');
const camp = require('./campaign');

const DEFAULT_CHECKLIST = ['Banner', 'Photo', 'Headline', 'Experience', 'About', 'Featured', 'Open Profile', 'Public', 'Custom URL', 'Contact info', 'Connected to owner', 'Following company page'];
const yes = v => /^(y|yes|true|1|x|✅|☑|✓)$/i.test(String(v || '').trim());
const num = v => (v === '' || v == null || isNaN(+v)) ? undefined : +v;
const d = s => s ? String(s).replace('T', ' ').slice(0, 16) : '';

// --- campaign.json -> rows ---------------------------------------------------------------------------------
function campaignTabs(c, profiles = []) {
  const kv = [['Field', 'Value'], ['Name', c.name], ['Type (connections or inmail)', c.type || 'connections'], ['Offer', c.offer || ''], ['Goal', c.goal || ''],
    ['Booking link', c.booking_link || ''], ['Sender group (MoreLogin)', c.sender_group || ''], ['Senders (if no group)', (c.senders || []).join(', ')], ['Default segment', c.default_segment || '']];
  const segs = [['Segment', 'Who', 'Match field', 'Match values', 'Reply mode (notify/draft/auto)', 'Extra reply guidance', 'Leads']];
  const msgs = [['Segment', 'Step', 'Variant', 'Type', 'Day', 'Delay days', 'Subject', 'Message', 'Uses credit (yes/no)', 'Also connect (yes/no)']];
  const flow = [['Segment (* = all)', 'Case id', 'When they say', 'Reply to send']];
  for (const f of c.flow || []) flow.push(['*', f.id, f.when, f.reply || '']);
  for (const s of c.segments) {
    const [mf, mv] = Object.entries(s.match || {})[0] || ['', []];
    segs.push([s.id, s.who || '', mf, [].concat(mv).join(', '), (s.on_reply || {}).mode || 'notify', (s.on_reply || {}).guidance || '', db.leads(c.name, 'segment = ?', s.id).length]);
    s.sequence.forEach((st, i) => (st.variants && st.variants.length ? st.variants.map((v, k) => ({ ...st, ...v, label: v.label || 'ABCDEFGH'[k] })) : [{ ...st, label: '' }]).forEach(v =>
      msgs.push([s.id, i + 1, v.label, st.type, st.day ?? '', st.delay_days ?? '', v.subject || '', st.type === 'connect' ? (st.note || '') : v.text, st.paid == null ? '' : st.paid ? 'yes' : 'no', st.also_connect ? 'yes' : ''])));
    for (const f of (s.on_reply || {}).flow || []) flow.push([s.id, f.id, f.when, f.reply || '']);
  }
  const lists = [['Segment', 'Source', 'Leads imported', 'Notes'], ...(c.lead_lists || []).map(l => [l.segment || '', l.source || '', l.count ?? '', l.notes || ''])];
  const acc = [['MoreLogin profile', 'Profile id', 'Group', 'Stage override (warmup/monitoring/active/paused)', 'Connects/day', 'Messages/day', 'InMails/day per contract', 'Active (yes/no)', 'MoreLogin note']];
  for (const p of profiles) { const o = (c.accounts || {})[p.name] || {}; acc.push([p.name, p.id, p.group, o.stage || '', o.connects ?? '', o.messages ?? '', o.inmails ?? '', o.active === false ? 'no' : 'yes', p.remark || '']); }
  const items = c.profile_checklist || DEFAULT_CHECKLIST;
  const check = [['Profile', ...items], ...profiles.map(p => [p.name, ...items.map(i => ((c.checklist || {})[p.name] || {})[i] ? '✅' : '☐')])];
  return { 'Campaign': kv, 'Segments': segs, 'Messages': msgs, 'Conversation Flow': flow, 'Lead Lists': lists, 'Accounts': acc, 'Profile Checklist': check };
}

// --- rows -> campaign.json -----------------------------------------------------------------------------------
function fromCampaignTabs(t, base = {}) {
  const c = { ...base };
  const kv = Object.fromEntries((t['Campaign'] || []).slice(1).map(r => [String(r[0] || '').split(' (')[0].toLowerCase(), r[1] || '']));
  if (kv.name) c.name = kv.name;
  c.type = (kv.type || c.type || 'connections').toLowerCase();
  c.offer = kv.offer || ''; c.goal = kv.goal || ''; c.booking_link = kv['booking link'] || '';
  if (kv['sender group']) c.sender_group = kv['sender group']; else delete c.sender_group;
  const senders = String(kv['senders'] || '').split(',').map(s => s.trim()).filter(Boolean);
  if (senders.length) c.senders = senders; else delete c.senders;
  if (kv['default segment']) c.default_segment = kv['default segment'];
  const segRows = (t['Segments'] || []).slice(1).filter(r => r[0]);
  const msgRows = (t['Messages'] || []).slice(1).filter(r => r[0] && r[3]);
  const flowRows = (t['Conversation Flow'] || []).slice(1).filter(r => r[1] && r[2]);
  c.flow = flowRows.filter(r => !r[0] || r[0] === '*').map(r => ({ id: r[1], when: r[2], reply: r[3] || '' }));
  c.segments = segRows.map(r => {
    const rows = msgRows.filter(m => m[0] === r[0]).sort((a, b) => +a[1] - +b[1] || String(a[2]).localeCompare(String(b[2])));
    const seq = [...new Set(rows.map(m => +m[1]))].map(n => {
      const group = rows.filter(m => +m[1] === n), m = group[0];
      const st = { type: m[3].trim().toLowerCase() };
      if (num(m[4]) != null) st.day = num(m[4]);
      if (num(m[5]) != null) st.delay_days = num(m[5]);
      if (group.length > 1 || m[2]) st.variants = group.map(g => ({ label: g[2] || '', ...(g[6] ? { subject: g[6] } : {}), text: g[7] || '' }));
      else { if (m[6]) st.subject = m[6]; if (st.type === 'connect') st.note = m[7] || ''; else st.text = m[7] || ''; }
      if (String(m[8] || '').trim()) st.paid = yes(m[8]);
      if (yes(m[9])) st.also_connect = true;
      return st;
    });
    const segFlow = flowRows.filter(f => f[0] === r[0]).map(f => ({ id: f[1], when: f[2], reply: f[3] || '' }));
    const s = { id: r[0], sequence: seq, on_reply: { mode: (r[4] || 'notify').toLowerCase() } };
    if (r[1]) s.who = r[1];
    if (r[2] && r[3]) s.match = { [r[2]]: String(r[3]).split(',').map(x => x.trim()).filter(Boolean) };
    if (r[5]) s.on_reply.guidance = r[5];
    if (segFlow.length) s.on_reply.flow = segFlow;
    return s;
  });
  c.lead_lists = (t['Lead Lists'] || []).slice(1).filter(r => r[0] || r[1]).map(r => ({ segment: r[0] || '', source: r[1] || '', count: num(r[2]), notes: r[3] || '' }));
  c.accounts = {};
  for (const r of (t['Accounts'] || []).slice(1).filter(r => r[0])) {
    const o = {};
    if (r[3]) o.stage = String(r[3]).toLowerCase().trim();
    for (const [k, i] of [['connects', 4], ['messages', 5], ['inmails', 6]]) if (num(r[i]) != null) o[k] = num(r[i]);
    if (String(r[7] || '').trim() && !yes(r[7])) o.active = false;
    if (Object.keys(o).length) c.accounts[r[0]] = o;
  }
  const ch = t['Profile Checklist'] || [];
  if (ch.length) { c.profile_checklist = ch[0].slice(1).filter(Boolean); c.checklist = Object.fromEntries(ch.slice(1).filter(r => r[0]).map(r => [r[0], Object.fromEntries(c.profile_checklist.map((i, k) => [i, yes(r[k + 1])]))])); }
  return c;
}

// --- tracking tabs from the database -------------------------------------------------------------------------
function trackingTabs(c) {
  const seatName = id => (db.seat(id, '') || {}).name || id;
  const leads = db.leads(c.name);
  const L = [['Name', 'Company', 'Title', 'LinkedIn', 'Sales Nav', 'Segment', 'Version', 'Account', 'License', 'Status', 'Step', 'Next action', 'Last sent', 'Replied', 'Case', 'Positive', 'Thread', 'Error']];
  for (const l of leads) L.push([l.name, l.company || '', l.title || '', l.profile_url || '', l.sn_url || '', l.segment, l.variant || '', seatName(l.sender), l.contract || '', l.state, l.step, d(l.next_at), d(l.last_out_at), d(l.replied_at), l.category || '', l.positive ? 'yes' : '', l.thread_url || '', l.error || '']);
  const P = [['Received', 'Account', 'License', 'Prospect', 'LinkedIn URL', 'Reply', 'Case', 'Thread', 'Segment', 'Version']];
  for (const l of leads.filter(l => l.positive).sort((a, b) => String(a.replied_at).localeCompare(String(b.replied_at)))) P.push([d(l.replied_at), seatName(l.sender), l.contract || 'single contract', l.name, l.profile_url || l.sn_url || '', l.last_in_text || '', l.category || '', l.thread_url || '', l.segment, l.variant || '']);
  const D = [['Date', 'Account', 'License', 'Connects', 'Accepted', 'InMails (credit)', 'Free Sales Nav / LinkedIn messages', 'Replies', 'Positive', 'Auto replies']];
  const rows = db.db.prepare(`SELECT date(e.at, 'localtime') day, e.sender, COALESCE(e.contract, '') ctr, e.kind, COUNT(*) n, SUM(CASE WHEN l.positive = 1 AND e.kind = 'reply' THEN 1 ELSE 0 END) pos
    FROM events e JOIN leads l ON l.id = e.lead_id WHERE l.campaign = ? GROUP BY day, e.sender, ctr, e.kind ORDER BY day DESC`).all(c.name);
  const byKey = new Map();
  for (const r of rows) { const k = `${r.day}|${r.sender}|${r.ctr}`; const o = byKey.get(k) || { day: r.day, sender: r.sender, contract: r.ctr }; o[r.kind] = (o[r.kind] || 0) + r.n; if (r.kind === 'reply') o.pos = (o.pos || 0) + r.pos; byKey.set(k, o); }
  for (const o of byKey.values()) D.push([o.day, seatName(o.sender), o.contract, o.connect || 0, o.accepted || 0, o.inmail || 0, o.message || 0, o.reply || 0, o.pos || 0, o.auto_reply || 0]);
  const usage = new Map(db.usageSince(30).map(u => [u.sender, u]));
  const A = [['Account', 'Profile id', 'License', 'Stage', 'Today: connects / messages / InMails', 'Credits left', 'Pending invites', 'Logged in', 'Paused', 'AI cost 30 days ($)', 'Checked']];
  const ids = [...new Set(leads.map(l => l.sender))];
  for (const id of ids) {
    const L0 = limits.dailyLimits(id, (c.accounts || {})[seatName(id)] || {});
    const rowsFor = db.seats(id).length ? db.seats(id) : [{ contract: '' }];
    for (const s of rowsFor) A.push([seatName(id), id, s.contract || (s.sales_nav || ''), L0.stage + (L0.quiet ? ' (quiet day)' : ''), `${L0.connects} / ${L0.messages} / ${L0.inmails}`, s.credits ?? '', s.contract ? '' : (s.pending_invites ?? ''), s.contract ? '' : (s.logged_in === 0 ? 'NO' : s.logged_in ? 'yes' : ''), limits.paused(id, s.contract) || '', s.contract ? '' : ((usage.get(id) || {}).cost || 0).toFixed(2), d(s.checked_at)]);
  }
  const N = [['LinkedIn URL', 'Name', 'Reason', 'Added'], ...leads.filter(l => l.state === 'do_not_contact').map(l => [l.profile_url || l.sn_url || '', l.name, l.category || l.last_in_text || '', d(l.updated_at)])];
  return { 'Leads': L, 'Positive Replies': P, 'Daily Log': D, 'Accounts': A, 'Do Not Contact': N };
}
const TRACKING_ORDER = ['Positive Replies', 'Leads', 'Daily Log', 'Accounts', 'Booked', 'Do Not Contact'];
const BOOKED_HEADER = [['Name', 'Organisation', 'Segment', 'Sending profile', 'Date booked', 'Notes']];

// --- CSV mirror ------------------------------------------------------------------------------------------------
const csvCell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function writeCsv(c, which, tabs) {
  const dir = path.join(c.dir, 'sheets', which);
  fs.mkdirSync(dir, { recursive: true });
  for (const [tab, rows] of Object.entries(tabs)) fs.writeFileSync(path.join(dir, `${tab}.csv`), rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n');
  return dir;
}

// --- Google -----------------------------------------------------------------------------------------------------
function saveIds(c, ids) {
  const file = path.join(c.dir, 'campaign.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.sheets = { ...(raw.sheets || {}), ...ids };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
  c.sheets = raw.sheets;
}

// Creates (or adopts) both spreadsheets. ids: { campaign, tracking } as ids or URLs of sheets you made and shared.
async function init(c, profiles, ids = {}) {
  const out = { campaign: sheets.idFromUrl(ids.campaign || (c.sheets || {}).campaign), tracking: sheets.idFromUrl(ids.tracking || (c.sheets || {}).tracking) };
  const folder = process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (!out.campaign) out.campaign = await sheets.create(`${c.name} | Campaign`, folder);
  if (!out.tracking) out.tracking = await sheets.create(`${c.name} | Tracking`, folder);
  saveIds(c, out);
  await pushCampaign(c, profiles);
  await pushTracking(c);
  return { campaign: `https://docs.google.com/spreadsheets/d/${out.campaign}/edit`, tracking: `https://docs.google.com/spreadsheets/d/${out.tracking}/edit` };
}

async function pushCampaign(c, profiles) {
  const tabs = campaignTabs(c, profiles);
  writeCsv(c, 'campaign', tabs);
  const id = (c.sheets || {}).campaign;
  if (!id || !sheets.enabled()) return false;
  await sheets.ensureTabs(id, Object.keys(tabs));
  for (const [tab, rows] of Object.entries(tabs)) await sheets.write(id, tab, rows);
  await sheets.boldHeaders(id).catch(() => {});
  return true;
}

async function pullCampaign(c) {
  const id = (c.sheets || {}).campaign;
  if (!id || !sheets.enabled()) throw new Error('no Campaign sheet linked (run: sheets init) or GOOGLE_SERVICE_ACCOUNT_FILE not set');
  const tabs = {};
  for (const tab of ['Campaign', 'Segments', 'Messages', 'Conversation Flow', 'Lead Lists', 'Accounts', 'Profile Checklist']) tabs[tab] = await sheets.read(id, tab).catch(() => []);
  const file = path.join(c.dir, 'campaign.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const next = fromCampaignTabs(tabs, raw);
  camp.validate({ ...next }); // throws with the list of problems; campaign.json is left untouched
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  return next;
}

// Tracking: engine-owned tabs are rewritten; Booked and Do Not Contact are read first (people add rows there).
async function pushTracking(c) {
  const id = (c.sheets || {}).tracking;
  if (id && sheets.enabled()) await pullTrackingInputs(c, id).catch(e => log.warn('reading Booked / Do Not Contact failed: ' + e.message));
  const tabs = trackingTabs(c);
  writeCsv(c, 'tracking', { ...tabs, Booked: BOOKED_HEADER });
  if (!id || !sheets.enabled()) return false;
  await sheets.ensureTabs(id, TRACKING_ORDER);
  for (const tab of ['Leads', 'Positive Replies', 'Daily Log', 'Accounts']) await sheets.write(id, tab, tabs[tab]);
  // Do Not Contact: keep rows people added, add ours that are missing
  const dnc = await sheets.read(id, 'Do Not Contact').catch(() => []);
  const have = new Set(dnc.slice(1).map(r => r[0]));
  if (!dnc.length) await sheets.write(id, 'Do Not Contact', tabs['Do Not Contact']);
  else await sheets.append(id, 'Do Not Contact', tabs['Do Not Contact'].slice(1).filter(r => !have.has(r[0])));
  const booked = await sheets.read(id, 'Booked').catch(() => []);
  if (!booked.length) await sheets.write(id, 'Booked', BOOKED_HEADER);
  return true;
}

// People mark leads booked or do-not-contact in the Tracking sheet; bring that back into the database.
async function pullTrackingInputs(c, id) {
  const { slugOf, nameKey } = require('./util');
  const leads = db.leads(c.name);
  const bySlug = new Map(leads.map(l => [l.slug, l])), byName = new Map(leads.map(l => [nameKey(l.name), l]));
  for (const r of (await sheets.read(id, 'Do Not Contact').catch(() => [])).slice(1)) {
    const l = bySlug.get(slugOf(r[0])) || byName.get(nameKey(r[1]));
    if (l && l.state !== 'do_not_contact') { db.update(l.id, { state: 'do_not_contact', next_at: null }); log.info(`do-not-contact from sheet: ${l.name}`); }
  }
  for (const r of (await sheets.read(id, 'Booked').catch(() => [])).slice(1)) {
    const l = byName.get(nameKey(r[0]));
    if (l && !l.booked_at) { db.update(l.id, { booked_at: new Date().toISOString(), state: 'done', next_at: null }); db.event(l.id, l.sender, 'booked'); }
  }
}

module.exports = { campaignTabs, fromCampaignTabs, trackingTabs, writeCsv, init, pushCampaign, pullCampaign, pushTracking, DEFAULT_CHECKLIST };
