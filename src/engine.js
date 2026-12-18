// One pass for one sender profile.
//   connections campaign: LinkedIn inbox -> accepted invites -> due steps (connect, message)
//   inmail campaign:      LinkedIn inbox -> for each Sales Nav contract (most credits first): switch to it,
//                         read credits, read its inbox, send due InMails / follow-ups -> accepted invites
// Limits come from limits.js (stage, daily wobble, quiet days, weekly invites, pauses).
const cfg = require('./config');
const log = require('./log');
const db = require('./db');
const li = require('./linkedin');
const sn = require('./salesnav');
const limits = require('./limits');
const writer = require('./writer');
const { notify } = require('./notify');
const { connect, SecurityStop } = require('./browser');
const { render, segmentOf, stepContent } = require('./campaign');
const { localHour } = require('./timezone');
const { sleep, rand, sleepRange, nameKey, norm } = require('./util');

class Stalled extends Error { constructor(m) { super(m); this.name = 'Stalled'; } }
// Never let one stuck page hold a profile forever: the step (or the whole pass) is abandoned and the browser closed.
const within = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Stalled(`${what} took over ${Math.round(ms / 60e3)} min`)), ms); })]).finally(() => clearTimeout(t)); };
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const jitter = () => rand(0, cfg.DELAY_JITTER_HOURS) * 36e5;
function inWindow(tz) {
  if (process.env.IGNORE_SEND_HOURS === '1') return true; // `run --dry --now` for testing outside office hours
  const zone = tz || cfg.DEFAULT_TIMEZONE;
  const h = localHour(zone);
  const day = new Date(new Date().toLocaleString('en-US', { timeZone: zone })).getDay();
  return cfg.WORK_DAYS.includes(day) && h >= cfg.SEND_HOURS[0] && h < cfg.SEND_HOURS[1];
}
// When step i of the sequence is due. `day` counts from the first touch, `delay_days` from now.
function dueAt(lead, seq, i) {
  const st = seq[i];
  if (st.day != null && lead.first_touch_at) return new Date(Math.max(Date.now() + 36e5, new Date(lead.first_touch_at).getTime() + st.day * 864e5 + jitter())).toISOString();
  return iso((st.delay_days || 0) * 864e5 + jitter());
}
// after finishing step i: schedule step i+1, or finish the sequence
function advance(lead, seq, extra = {}) {
  const l = { ...lead, ...extra };
  const next = lead.step + 1;
  if (next >= seq.length) return db.update(lead.id, { ...extra, step: next, state: extra.state === 'invited' ? 'invited' : 'done', next_at: null });
  db.update(lead.id, { ...extra, step: next, next_at: extra.state === 'invited' ? null : dueAt(l, seq, next) });
}
const overridesFor = (campaign, sender) => (campaign.accounts || {})[sender.name] || {};

const WATCHED = "state IN ('invited','connected','contacted','done','replied')";

// --- replies ---------------------------------------------------------------------------------------------
// thread: [{ fromMe, text }]. reply(text) sends in the open thread. Returns 'handled' | 'nothing new'.
async function handleReply(campaign, lead, thread, { reply, where }) {
  const theirs = [...thread].reverse().find(m => !m.fromMe);
  if (!theirs || norm(theirs.text) === norm(lead.last_in_text)) return 'nothing new';
  const seg = segmentOf(campaign, lead.segment) || { on_reply: { mode: 'notify' } };
  const mode = (seg.on_reply || {}).mode || 'notify';
  const first = lead.state !== 'replied';
  db.update(lead.id, { state: 'replied', replied_at: lead.replied_at || iso(), last_in_text: theirs.text, next_at: null });
  db.event(lead.id, lead.sender, 'reply', theirs.text, lead.contract);
  let d = await writer.decide({ lead, segment: seg, campaign, thread });
  db.update(lead.id, { category: d.category, positive: d.positive ? 1 : 0 });
  const head = `${d.positive ? 'Positive reply' : first ? 'New reply' : 'Reply'} from ${lead.name}${lead.company ? ` (${lead.company})` : ''}`;
  const meta = `[${campaign.name} / ${lead.segment} / ${where}]`;
  let sent = null;
  if (mode === 'auto' && d.action === 'reply' && reply) {
    await sleep(rand(60, 180) * 1000); // never answer instantly
    const r = await reply(d.text);
    if (r.ok) { sent = d.text; db.update(lead.id, { last_out_at: iso(), last_out_text: d.text, reply_handled: 'auto' }); db.event(lead.id, lead.sender, 'auto_reply', d.text, lead.contract); }
    else d = { ...d, action: 'notify', reason: `auto reply failed: ${r.reason}` };
  }
  if (d.doNotContact) db.update(lead.id, { state: 'do_not_contact' });
  if (!sent) db.update(lead.id, { reply_handled: d.text ? 'draft' : 'notified' });
  const body = `"${theirs.text}"\ncase: ${d.category}${sent ? `\nAuto-replied: "${sent}"` : d.text ? `\nSuggested reply: "${d.text}"` : ''}${!sent && d.reason && mode !== 'notify' ? `\n(${d.reason})` : ''}${d.doNotContact ? '\nMarked do-not-contact.' : ''} ${meta}`;
  await notify(head, body, { url: lead.thread_url || lead.profile_url || lead.sn_url });
  return sent ? 'auto' : 'handled';
}

// LinkedIn messaging inbox (connection campaigns, and InMail leads who accepted the parallel invite)
async function checkLinkedInInbox(page, campaign, sender, summary) {
  const watched = db.leads(campaign.name, `sender = ? AND ${WATCHED} AND profile_url IS NOT NULL AND profile_url != ''`, sender.id);
  if (!watched.length) return;
  const byName = new Map(watched.map(l => [nameKey(l.name), l]));
  const bySlug = new Map(watched.map(l => [l.slug, l]));
  const items = await li.unreadThreads(page);
  log.info(`${sender.name}: ${items.length} unread LinkedIn threads`);
  for (const it of items) {
    const lead = byName.get(nameKey(it.name));
    if (!lead) continue; // not part of this campaign: never opened, stays unread for you
    const t = await li.openThread(page, it.name);
    if (!t) continue;
    const l = db.get(((t.slug && bySlug.get(t.slug)) || lead).id);
    db.update(l.id, { thread_url: t.url });
    const r = await handleReply(campaign, { ...l, thread_url: t.url }, t.messages, { reply: text => li.replyInOpenThread(page, text), where: 'LinkedIn inbox' });
    if (r !== 'nothing new') summary.replies++;
    await li.unreadThreads(page);
    await sleepRange(cfg.THREAD_GAP_SECONDS, log, 'between threads');
  }
}

// Sales Nav inbox of the current contract. Only threads whose name matches a campaign lead are opened; the
// ones we don't auto-answer are put back to unread so a person sees them.
async function checkSalesNavInbox(page, campaign, sender, contract, summary) {
  const watched = db.leads(campaign.name, `sender = ? AND ${WATCHED} AND (contract = ? OR contract IS NULL)`, sender.id, contract);
  if (!watched.length) return;
  const byName = new Map(watched.map(l => [nameKey(l.name), l]));
  const byId = new Map(watched.filter(l => l.sn_lead_id).map(l => [l.sn_lead_id, l]));
  const items = await sn.unreadThreads(page);
  log.info(`${sender.name}${contract ? ' / ' + contract : ''}: ${items.length} unread Sales Nav threads`);
  for (const it of items) {
    const guess = byName.get(nameKey(it.name));
    if (!guess && items.indexOf(it) > 0) continue; // only the auto-opened top thread gets read without a match
    try {
      const t = await sn.openThread(page, it.id);
      const lead = (t.leadId && byId.get(t.leadId)) || guess || byName.get(nameKey(t.name));
      if (lead) {
        db.update(lead.id, { thread_url: t.url, contract: lead.contract || contract });
        const r = await handleReply(campaign, { ...db.get(lead.id), thread_url: t.url }, t.messages, { reply: text => sn.replyInOpenThread(page, text), where: `Sales Nav ${contract || ''}`.trim() });
        if (r !== 'nothing new') summary.replies++;
        if (r === 'auto') continue;
      }
      await sn.markUnread(page, it.id);
    } catch (e) { if (e instanceof SecurityStop) throw e; log.warn(`${it.name}: ${e.message}`); }
    await sleepRange(cfg.THREAD_GAP_SECONDS, log, 'between threads');
  }
}

async function checkAccepted(page, campaign, sender, summary) {
  const invited = db.leads(campaign.name, "sender = ? AND (state = 'invited' OR (state = 'contacted' AND invited_at IS NOT NULL AND connected_at IS NULL))", sender.id);
  const now = Date.now();
  for (const l of invited) if (l.state === 'invited' && now - new Date(l.invited_at).getTime() > cfg.WITHDRAW_AFTER_DAYS * 864e5) db.update(l.id, { state: 'done', error: `not accepted after ${cfg.WITHDRAW_AFTER_DAYS} days` });
  const due = invited.filter(l => now - new Date(l.invited_at).getTime() > 36e5 && (!l.accept_checked_at || now - new Date(l.accept_checked_at).getTime() > cfg.ACCEPT_CHECK_HOURS * 36e5));
  if (!due.length) return;
  const recent = await li.recentConnections(page);
  for (const l of due) {
    if (!recent.has(l.slug)) { db.update(l.id, { accept_checked_at: iso() }); continue; }
    db.event(l.id, sender.id, 'accepted'); summary.accepted++;
    log.info(`${l.name} accepted`);
    if (l.state === 'contacted') { db.update(l.id, { state: 'connected', connected_at: iso(), accept_checked_at: iso() }); continue; } // InMail lead: follow-ups now go as free messages
    const seq = segmentOf(campaign, l.segment).sequence;
    db.update(l.id, { state: l.step >= seq.length ? 'done' : 'connected', connected_at: iso(), accept_checked_at: iso(), next_at: l.step < seq.length ? iso((seq[l.step].delay_days || 0) * 864e5 + jitter()) : null });
  }
}

// --- sending ---------------------------------------------------------------------------------------------
async function doInvite(page, lead, seg, text, sender, summary, { advanceAfter = true } = {}) {
  const r = await li.sendInvite(page, lead, text);
  if (r.ok) {
    db.event(lead.id, sender.id, 'connect', r.noteSent ? text : '(no note)'); summary.invites++;
    log.info(`INVITED ${lead.name}${cfg.DRY_RUN ? ' (dry run)' : ''}`);
    if (!cfg.DRY_RUN) { if (advanceAfter) advance(lead, seg.sequence, { state: 'invited', invited_at: iso() }); else db.update(lead.id, { invited_at: iso() }); }
  } else if (r.connected) { if (advanceAfter) advance(lead, seg.sequence, { state: 'connected', connected_at: iso() }); else db.update(lead.id, { connected_at: iso() }); }
  else if (r.pending) { if (advanceAfter) advance(lead, seg.sequence, { state: 'invited', invited_at: lead.invited_at || iso() }); else db.update(lead.id, { invited_at: lead.invited_at || iso() }); }
  else if (advanceAfter) { db.update(lead.id, { state: 'failed', error: r.reason }); summary.failed++; log.warn(`${lead.name}: ${r.reason}`); }
  return r;
}

async function doMessage(page, campaign, lead, seg, text, sender, summary) {
  const r = await li.sendMessage(page, lead, text);
  if (r.ok) { db.event(lead.id, sender.id, 'message', text); summary.messages++; log.info(`MESSAGED ${lead.name} (step ${lead.step + 1})${cfg.DRY_RUN ? ' (dry run)' : ''}`); if (!cfg.DRY_RUN) advance(lead, seg.sequence, { state: 'connected', last_out_at: iso(), last_out_text: text }); }
  else if (r.replied) { await handleReply(campaign, lead, r.thread, { where: 'LinkedIn' }); summary.replies++; }
  else if (r.notConnected && lead.state === 'queued') { db.update(lead.id, { state: 'skipped', error: 'sequence starts with a message but they are not a connection' }); summary.skipped++; }
  else if (r.notConnected) db.update(lead.id, { next_at: iso(864e5) });
  else { db.update(lead.id, { state: 'failed', error: r.reason }); summary.failed++; log.warn(`${lead.name}: ${r.reason}`); }
  return r;
}

// InMail (first touch) or Sales Nav follow-up from the current contract.
async function doSalesNav(page, campaign, lead, seg, step, text, sender, contract, summary, ctx, stepSubject) {
  const first = step.type === 'inmail';
  const firstSubject = stepContent(seg.sequence[0], lead).subject;
  const subject = stepSubject || (firstSubject ? 'Re: ' + render(firstSubject, lead).text : '');
  const L = await sn.openLead(page, lead);
  if (!L.ok) { db.update(lead.id, { state: 'failed', error: L.reason }); summary.failed++; log.warn(`${lead.name}: ${L.reason}`); return; }
  db.update(lead.id, { sn_url: L.sn_url, sn_lead_id: lead.sn_lead_id || L.sn_lead_id });
  const allowCredit = first ? step.paid !== false : !!step.paid;
  if (allowCredit && ctx.credits === 0) { log.info(`${contract || sender.name}: out of InMail credits`); ctx.full = true; return; }
  const r = await sn.sendFromLeadPage(page, { subject, text, allowCredit });
  if (r.credits != null) { ctx.credits = r.credits; db.upsertSeat(sender.id, contract, { credits: r.credits }); }
  if (!r.ok) {
    if (r.unreachable) { db.update(lead.id, { state: 'skipped', error: r.reason, next_at: null }); summary.skipped++; log.info(`${lead.name}: ${r.reason}, skipped`); return; }
    if (/no InMail credits/.test(r.reason)) { ctx.credits = 0; ctx.full = true; db.upsertSeat(sender.id, contract, { credits: 0 }); return; }
    if (r.cost === 'credit' && !allowCredit) { // follow-up would cost a credit and this step doesn't allow it: skip the step
      db.event(lead.id, sender.id, 'skipped_paid', text, contract); log.info(`${lead.name}: step ${lead.step + 1} skipped (would use a credit)`);
      return advance(lead, seg.sequence, {});
    }
    db.update(lead.id, { error: r.reason, next_at: iso(864e5) }); summary.failed++; log.warn(`${lead.name}: ${r.reason}`); return;
  }
  const kind = r.cost === 'credit' ? 'inmail' : 'message';
  db.event(lead.id, sender.id, kind, `${lead.variant ? `(${lead.variant}) ` : ''}${first ? `[${subject}] ` : ''}${text}`, contract);
  summary[first ? 'inmails' : 'followups']++;
  log.info(`${first ? 'INMAIL' : 'FOLLOW-UP'} ${lead.name} via ${contract || 'Sales Nav'} (${r.cost}${r.credits != null ? `, ${r.credits} credits left` : ''})${cfg.DRY_RUN ? ' (dry run)' : ''}`);
  if (cfg.DRY_RUN) return;
  const extra = { last_out_at: iso(), last_out_text: text, contract, channel: 'salesnav' };
  if (first) Object.assign(extra, { state: 'contacted', first_touch_at: iso(), open_profile: r.cost === 'free' ? 1 : 0 });
  advance({ ...lead, ...extra }, seg.sequence, extra);
  // hybrid: also send a connection request, so later follow-ups can go as free messages once they accept
  if (first && step.also_connect && lead.profile_url && limits.room(sender.id, 'connect', { overrides: overridesFor(campaign, sender) }) > 0) {
    await sleepRange(cfg.ACTION_GAP_SECONDS, log, 'before the connection request');
    await doInvite(page, db.get(lead.id), seg, step.connect_note ? render(step.connect_note, lead).text : '', sender, summary, { advanceAfter: false }).catch(e => { if (e instanceof li.LimitStop || e instanceof SecurityStop) throw e; log.warn(`${lead.name}: invite failed ${e.message}`); });
  }
}

// Due steps for this sender. contract: the Sales Nav contract currently selected (inmail campaigns), else undefined.
async function doSteps(page, campaign, sender, summary, { contract, ctx = {} } = {}) {
  const isInmail = campaign.type === 'inmail';
  const where = isInmail ? "sender = ? AND state IN ('queued','contacted','connected') AND next_at <= ? AND (contract = ? OR contract IS NULL)" : "sender = ? AND state IN ('queued','connected') AND next_at <= ?";
  const due = isInmail ? db.leads(campaign.name, where, sender.id, iso(), contract) : db.leads(campaign.name, where, sender.id, iso());
  const ov = overridesFor(campaign, sender);
  for (const lead of due) {
    if (summary.actions >= cfg.MAX_ACTIONS_PER_RUN || ctx.full) break;
    const seg = segmentOf(campaign, lead.segment);
    if (!seg) { db.update(lead.id, { state: 'skipped', error: `segment ${lead.segment} no longer exists` }); continue; }
    const step = seg.sequence[lead.step];
    if (!step) { db.update(lead.id, { state: 'done' }); continue; }
    if (!inWindow(lead.timezone)) continue;
    // follow-ups to someone who accepted our invite go as a free LinkedIn message
    const viaLinkedIn = step.type === 'message' || (step.type === 'follow_up' && lead.state === 'connected' && lead.profile_url);
    const kind = step.type === 'connect' ? 'connect' : step.type === 'inmail' ? 'inmail' : 'message';
    if (limits.room(sender.id, kind, { contract, overrides: ov }) <= 0) continue;
    const content = stepContent(step, lead);
    const { text, missing } = render(content.text || '', lead);
    const subj = content.subject ? render(content.subject, lead) : { missing: [] };
    if (content.variant && !lead.variant) { db.update(lead.id, { variant: content.variant }); lead.variant = content.variant; }
    if (missing.length || subj.missing.length) { db.update(lead.id, { state: 'skipped', error: `missing ${[...missing, ...subj.missing].join(' ')}` }); summary.skipped++; continue; }
    if (summary.actions > 0) await sleepRange(cfg.ACTION_GAP_SECONDS, log, 'between actions');
    summary.actions++;
    try {
      const act = step.type === 'connect' ? doInvite(page, lead, seg, text, sender, summary)
        : viaLinkedIn ? doMessage(page, campaign, lead, seg, text, sender, summary)
        : doSalesNav(page, campaign, lead, seg, step, text, sender, contract, summary, ctx, subj.text);
      await within(act, 5 * 60e3, `${lead.name}: ${step.type}`);
    } catch (e) {
      if (e instanceof SecurityStop || e instanceof li.LimitStop || e instanceof sn.NoSalesNav) throw e;
      db.update(lead.id, { error: String(e.message).slice(0, 200), next_at: iso(864e5) });
      if (e instanceof Stalled) throw e; // the page is in an unknown state: end this profile's pass
      log.warn(`${lead.name}: ${e.message}`);
    }
  }
}

// Reads what this profile can do right now and stores it on its seat rows: contracts, credits, pending invites.
async function refreshSeat(page, sender, { needsInmail, needsConnect, force } = {}) {
  const seat = db.seat(sender.id, '');
  const fresh = seat && seat.checked_at && Date.now() - new Date(seat.checked_at).getTime() < cfg.SEATS_REFRESH_HOURS * 36e5;
  db.upsertSeat(sender.id, '', { name: sender.name, grp: sender.group, remark: sender.remark, logged_in: 1 });
  if (fresh && !force) return { contracts: db.contractsOf(sender.id).map((c, index) => ({ name: c.contract, index })) };
  const out = { contracts: [] };
  if (needsConnect) { const n = await li.pendingInvites(page).catch(() => null); db.upsertSeat(sender.id, '', { pending_invites: n }); }
  if (needsInmail) {
    try {
      out.contracts = (await sn.listContracts(page)).map(c => c.index < 0 ? { name: '', index: -1 } : c);
      db.upsertSeat(sender.id, '', { sales_nav: out.contracts.length > 1 ? `${out.contracts.length} contracts` : 'single contract' });
      for (const c of out.contracts) if (c.name) db.upsertSeat(sender.id, c.name, { name: sender.name, grp: sender.group });
    } catch (e) { if (e instanceof sn.NoSalesNav) db.upsertSeat(sender.id, '', { sales_nav: 'none' }); throw e; }
  }
  db.upsertSeat(sender.id, '', { checked_at: iso() });
  return out;
}

async function runSender(campaign, sender, { inboxOnly = false } = {}) {
  const summary = { sender: sender.name, stage: limits.stageOf(sender.id, overridesFor(campaign, sender).stage), replies: 0, accepted: 0, invites: 0, messages: 0, inmails: 0, followups: 0, skipped: 0, failed: 0, actions: 0, stopped: null };
  const p = limits.paused(sender.id);
  if (p && !inboxOnly) { summary.stopped = `paused: ${p}`; inboxOnly = true; }
  const steps = campaign.segments.flatMap(s => s.sequence);
  const isInmail = campaign.type === 'inmail';
  const needsConnect = steps.some(s => s.type === 'connect' || s.also_connect);
  let b;
  const pass = async () => {
    b = await connect(sender.id);
    await li.checkLoggedIn(b.page);
    if (!inboxOnly && Math.random() < cfg.BROWSE_FEED_CHANCE) await li.browseFeed(b.page);
    const { contracts } = await refreshSeat(b.page, sender, { needsInmail: isInmail, needsConnect });
    await checkLinkedInInbox(b.page, campaign, sender, summary);
    if (isInmail) {
      let list = contracts.length ? contracts : [{ name: '', index: -1 }];
      // most credits first, so credits are spread across the seat's contracts
      list = list.map(c => ({ ...c, credits: (db.seat(sender.id, c.name) || {}).credits })).sort((a, b) => (b.credits ?? 99) - (a.credits ?? 99));
      for (const c of list) {
        if (limits.paused(sender.id, c.name)) continue;
        await sn.chooseContract(b.page, c);
        const info = await sn.accountInfo(b.page).catch(() => ({}));
        if (info.credits != null) db.upsertSeat(sender.id, c.name, { credits: info.credits, sales_nav: info.type });
        await checkSalesNavInbox(b.page, campaign, sender, c.name, summary);
        if (!inboxOnly) await doSteps(b.page, campaign, sender, summary, { contract: c.name, ctx: { credits: info.credits } });
        if (list.length > 1) await sleepRange([8, 20], log, 'between contracts');
      }
    }
    if (needsConnect) await checkAccepted(b.page, campaign, sender, summary);
    if (!isInmail && !inboxOnly) await doSteps(b.page, campaign, sender, summary);
  };
  try {
    await within(pass(), 30 * 60e3, `${sender.name} pass`);
  } catch (e) {
    summary.stopped = e.message;
    if (e instanceof li.LimitStop) { limits.pause(sender.id, '', 'weekly invitation limit'); }
    if (e instanceof SecurityStop) { db.upsertSeat(sender.id, '', { logged_in: /logged out|login/.test(e.message) ? 0 : 1 }); limits.pause(sender.id, '', e.message.slice(0, 80), 1); }
    if (e instanceof SecurityStop || e instanceof li.LimitStop || e instanceof sn.NoSalesNav) await notify(`Outreach paused on ${sender.name}`, `${e.message}. Nothing more will be sent from this profile for now. Check it by hand.`);
    log.error(`${sender.name}: ${e.message}`);
  } finally { if (b) await within(b.close(), 60e3, 'closing the profile').catch(() => {}); }
  return summary;
}

module.exports = { runSender, inWindow, handleReply, refreshSeat, dueAt };
