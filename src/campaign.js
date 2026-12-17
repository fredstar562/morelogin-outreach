// Campaign files: campaigns/<name>/campaign.json (segments, sequences, reply rules) + one or more lead CSVs.
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const { norm, firstName, slugOf, profileUrl } = require('./util');
const { guessTimezone } = require('./timezone');

const dirOf = name => path.join(cfg.ROOT, 'campaigns', name);

function load(name) {
  const file = path.join(dirOf(name), 'campaign.json');
  if (!fs.existsSync(file)) throw new Error(`no campaign at ${file}`);
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  c.name = c.name || name; c.dir = dirOf(name);
  validate(c);
  return c;
}

const STEP_TYPES = { connections: ['connect', 'message'], inmail: ['inmail', 'follow_up', 'message', 'connect'] };

function validate(c) {
  const errs = [];
  c.type = c.type || 'connections';
  if (!STEP_TYPES[c.type]) errs.push('type must be "connections" or "inmail"');
  if (!(Array.isArray(c.senders) && c.senders.length) && !c.sender_group) errs.push('senders: list MoreLogin profile names/ids, or set sender_group to a MoreLogin group');
  if (!Array.isArray(c.segments) || !c.segments.length) errs.push('segments: at least one segment is required');
  for (const f of c.flow || []) if (!f.id || !f.when) errs.push('every flow case needs an id and a "when"');
  for (const s of c.segments || []) {
    if (!s.id) errs.push('every segment needs an id');
    if (!Array.isArray(s.sequence) || !s.sequence.length) errs.push(`segment ${s.id}: empty sequence`);
    (s.sequence || []).forEach((st, i) => {
      const where = `segment ${s.id} step ${i + 1}`;
      if (!(STEP_TYPES[c.type] || []).includes(st.type)) errs.push(`${where}: type must be one of ${(STEP_TYPES[c.type] || []).join(', ')} in a ${c.type} campaign`);
      const vs = st.variants && st.variants.length ? st.variants : [st];
      if (['message', 'follow_up', 'inmail'].includes(st.type) && vs.some(v => !norm(v.text))) errs.push(`${where}: needs text${st.variants ? ' in every variant' : ''}`);
      if (st.type === 'inmail' && vs.some(v => !norm(v.subject))) errs.push(`${where}: an InMail needs a subject${st.variants ? ' in every variant' : ''}`);
      if (st.type === 'inmail' && i > 0) errs.push(`segment ${s.id}: the InMail must be the first step (later touches are follow_up)`);
      if (st.type === 'connect' && st.note && st.note.length > 300) errs.push(`${where}: connection note over 300 characters`);
      if (st.type === 'connect' && i > 0) errs.push(`segment ${s.id}: connect can only be the first step (use also_connect on the InMail)`);
      if (st.day != null && i > 0 && s.sequence[i - 1].day != null && st.day <= s.sequence[i - 1].day) errs.push(`${where}: day ${st.day} is not after the previous step`);
    });
    const mode = (s.on_reply || {}).mode || 'notify';
    if (!['notify', 'draft', 'auto'].includes(mode)) errs.push(`segment ${s.id}: on_reply.mode must be notify, draft or auto`);
    if (mode !== 'notify' && !norm((s.on_reply || {}).guidance) && !flowFor(c, s).length) errs.push(`segment ${s.id}: ${mode} mode needs a conversation flow or on_reply.guidance`);
  }
  if (errs.length) throw new Error('campaign.json is invalid:\n  - ' + errs.join('\n  - '));
}

// A step can carry A/B variants: [{ label, subject, text }]. A lead keeps the same letter for the whole sequence.
const LETTERS = 'ABCDEFGH';
function stepContent(step, lead) {
  const vs = step.variants && step.variants.length ? step.variants : null;
  if (!vs) return { subject: step.subject, text: step.type === 'connect' ? (step.note || '') : step.text, variant: lead.variant || '' };
  const want = lead.variant || LETTERS[(lead.id || 0) % vs.length];
  const v = vs.find((x, i) => (x.label || LETTERS[i]) === want) || vs[(lead.id || 0) % vs.length];
  return { subject: v.subject || step.subject, text: v.text, variant: v.label || LETTERS[vs.indexOf(v)] };
}

const flowFor = (c, s) => ((s && s.on_reply && s.on_reply.flow) || c.flow || []);

// Small RFC 4180 CSV parser (quotes, commas and newlines inside quotes).
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = (rows.shift() || []).map(h => norm(h).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return rows.filter(r => r.some(c => norm(c))).map(r => Object.fromEntries(head.map((h, i) => [h, norm(r[i])])));
}

const pickCol = (row, ...names) => { for (const n of names) if (row[n]) return row[n]; return ''; };

// Normalises a CSV row from Sales Nav exports, Apollo, Clay, PhantomBuster etc. into a lead.
function toLead(row) {
  const url = pickCol(row, 'profile_url', 'linkedin_url', 'linkedin', 'linkedin_profile', 'person_linkedin_url', 'profileurl', 'url');
  const snRaw = /\/sales\/(lead|people)\//.test(url) ? url : pickCol(row, 'sales_navigator_url', 'sales_nav_url', 'sn_url', 'lead_url');
  const snId = (String(snRaw).match(/\/sales\/(?:lead|people)\/([^,/?]+)/) || [])[1] || '';
  const slug = slugOf(url) || (snId ? 'sn:' + snId : '');
  let name = pickCol(row, 'name', 'full_name', 'fullname') || norm(`${pickCol(row, 'first_name', 'firstname')} ${pickCol(row, 'last_name', 'lastname')}`);
  const lastFirst = name.match(/^([^,]+),\s*([^,]+)$/); // "Doe, Jane" -> "Jane Doe" (but not "Jane Doe, MBA")
  if (lastFirst && !/\b(mba|phd|cpa|cfa|pmp|jr|sr)\b/i.test(lastFirst[2])) name = `${lastFirst[2]} ${lastFirst[1]}`;
  name = name.replace(/,.*$/, '').replace(/[^\p{L}\p{M}\s'.-]/gu, '').trim(); // drop credentials and emoji
  return {
    slug, profile_url: slug && !slug.startsWith('sn:') ? profileUrl(slug) : '', name,
    sn_url: snId ? `https://www.linkedin.com/sales/lead/${snId},NAME_SEARCH` : '', sn_lead_id: snId,
    first_name: pickCol(row, 'first_name', 'firstname') || firstName(name),
    company: pickCol(row, 'company', 'company_name', 'organization', 'current_company'),
    title: pickCol(row, 'title', 'job_title', 'headline', 'position'),
    location: pickCol(row, 'location', 'city', 'country', 'region'),
    industry: pickCol(row, 'industry', 'company_industry'),
    segment: pickCol(row, 'segment'),
    data: row,
  };
}

// segment.match = { field: ["any", "of", "these"] } -> case-insensitive substring match on that field (all fields must match).
function assignSegment(c, lead) {
  if (lead.segment && c.segments.some(s => s.id === lead.segment)) return lead.segment;
  for (const s of c.segments) {
    const m = s.match || {};
    const keys = Object.keys(m);
    if (!keys.length) continue;
    const ok = keys.every(k => { const v = String(lead[k] ?? lead.data[k] ?? '').toLowerCase(); return [].concat(m[k]).some(x => v.includes(String(x).toLowerCase())); });
    if (ok) return s.id;
  }
  return c.default_segment || null;
}

// {first_name} {company} {title} {any_csv_column}; {a|b|c} picks one at random (spintax).
function render(tpl, lead) {
  const data = typeof lead.data === 'string' ? JSON.parse(lead.data || '{}') : (lead.data || {});
  const vals = { ...data, first_name: lead.first_name, name: lead.name, company: lead.company, title: lead.title, location: lead.location };
  let out = String(tpl).replace(/\{([a-z0-9_]+)(?:\|([^{}]*))?\}/gi, (all, k, fallback) => {
    const key = k.toLowerCase();
    if (fallback !== undefined && !(key in vals)) return all; // spintax that happens to start with a word
    const v = vals[key];
    return v ? v : (fallback !== undefined ? fallback : all);
  });
  out = out.replace(/\{([^{}]*\|[^{}]*)\}/g, (_, opts) => { const o = opts.split('|'); return o[Math.floor(Math.random() * o.length)]; });
  const missing = out.match(/\{[a-z0-9_]+\}/gi);
  return { text: out.trim(), missing: missing || [] };
}

const segmentOf = (c, id) => c.segments.find(s => s.id === id);

module.exports = { stepContent, flowFor, STEP_TYPES, load, validate, parseCsv, toLead, assignSegment, render, segmentOf, dirOf, guessTimezone };
