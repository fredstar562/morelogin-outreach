// One pass for one sender profile: replies first, then accepted invites, then due sequence steps.
const cfg = require('./config');
const log = require('./log');
const db = require('./db');
const li = require('./linkedin');
const writer = require('./writer');
const { notify } = require('./notify');
const { connect, SecurityStop } = require('./browser');
const { render, segmentOf } = require('./campaign');
const { localHour } = require('./timezone');
const { sleep, rand, sleepRange, nameKey, norm } = require('./util');

const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const days = d => (d || 0) * 864e5 + rand(0, cfg.DELAY_JITTER_HOURS) * 36e5;
function inWindow(tz) {
  const h = localHour(tz || cfg.DEFAULT_TIMEZONE);
  const day = new Date(new Date().toLocaleString('en-US', { timeZone: tz || cfg.DEFAULT_TIMEZONE })).getDay();
  return cfg.WORK_DAYS.includes(day) && h >= cfg.SEND_HOURS[0] && h < cfg.SEND_HOURS[1];
}
// after finishing step i: schedule step i+1, or finish the sequence
function advance(lead, seq, extra = {}) {
  const next = lead.step + 1;
  if (next >= seq.length) return db.update(lead.id, { ...extra, step: next, state: extra.state === 'invited' ? 'invited' : 'done', next_at: null });
  db.update(lead.id, { ...extra, step: next, next_at: extra.state === 'invited' ? null : iso(days(seq[next].delay_days)) });
}

const WATCHED = "state IN ('invited','connected','done','replied')";

async function handleReply(page, campaign, lead, thread, { canReply }) {
  const theirs = [...thread].reverse().find(m => !m.fromMe);
  if (!theirs || norm(theirs.text) === norm(lead.last_in_text)) return false; // nothing new
  const seg = segmentOf(campaign, lead.segment) || { on_reply: { mode: 'notify' } };
  const mode = (seg.on_reply || {}).mode || 'notify';
  const first = lead.state !== 'replied';
  db.update(lead.id, { state: 'replied', replied_at: lead.replied_at || iso(), last_in_text: theirs.text, next_at: null });
  db.event(lead.id, lead.sender, 'reply', theirs.text);
  const head = `${first ? 'New reply' : 'Reply'} from ${lead.name}${lead.company ? ` (${lead.company})` : ''}`;
  const meta = `[${campaign.name} / ${lead.segment}]`;
  let d = mode === 'notify' ? { action: 'notify' } : writer.decide({ lead, segment: seg, campaign, thread });
  if (d.doNotContact) { db.update(lead.id, { state: 'do_not_contact' }); await notify(`${head}: opted out`, `"${theirs.text}"\nMarked do-not-contact. ${meta}`, { url: lead.profile_url }); return true; }
  if (mode === 'auto' && d.action === 'reply' && canReply) {
    await sleep(rand(60, 180) * 1000); // never answer instantly
    const r = await li.replyInOpenThread(page, d.text);
    if (r.ok) { db.update(lead.id, { last_out_at: iso(), last_out_text: d.text, reply_handled: 'auto' }); db.event(lead.id, lead.sender, 'auto_reply', d.text); await notify(`${head}: auto-replied`, `Them: "${theirs.text}"\nYou (auto): "${d.text}" ${meta}`, { url: lead.profile_url }); return true; }
    d = { action: 'notify', reason: `auto reply failed: ${r.reason}`, text: d.text };
  }
  const draft = d.text ? `\nSuggested reply: "${d.text}"` : '';
  const why = mode !== 'notify' && d.reason ? `\n(${mode === 'auto' ? 'not auto-sent' : 'draft only'}: ${d.reason})` : '';
  db.update(lead.id, { reply_handled: d.text ? 'draft' : 'notified' });
  await notify(head, `"${theirs.text}"${draft}${why} ${meta}`, { url: lead.profile_url });
  return true;
}

async function checkInbox(page, campaign, sender, summary) {
  const watched = db.leads(campaign.name, `sender = ? AND ${WATCHED}`, sender.id);
  if (!watched.length) return;
  const byName = new Map(watched.map(l => [nameKey(l.name), l]));
  const bySlug = new Map(watched.map(l => [l.slug, l]));
  const items = await li.unreadThreads(page);
  log.info(`${sender.name}: ${items.length} unread threads`);
  for (const it of items) {
    const lead = byName.get(nameKey(it.name));
    if (!lead) continue; // not part of this campaign: left unread for you
    const t = await li.openThread(page, it.name);
    if (!t) continue;
    const l = (t.slug && bySlug.get(t.slug)) || lead;
    if (await handleReply(page, campaign, db.get(l.id), t.messages, { canReply: true })) summary.replies++;
    await li.unreadThreads(page); // back to the list before opening the next one
    await sleepRange(cfg.THREAD_GAP_SECONDS, log, 'between threads');
  }
}

async function checkAccepted(page, campaign, sender, summary) {
  const invited = db.leads(campaign.name, "sender = ? AND state = 'invited'", sender.id);
  const now = Date.now();
  for (const l of invited) if (now - new Date(l.invited_at).getTime() > cfg.WITHDRAW_AFTER_DAYS * 864e5) { db.update(l.id, { state: 'done', error: `not accepted after ${cfg.WITHDRAW_AFTER_DAYS} days` }); }
  const due = invited.filter(l => now - new Date(l.invited_at).getTime() > 36e5 && (!l.accept_checked_at || now - new Date(l.accept_checked_at).getTime() > cfg.ACCEPT_CHECK_HOURS * 36e5));
  if (!due.length) return;
  const recent = await li.recentConnections(page);
  for (const l of due) {
    if (recent.has(l.slug)) {
      const seq = segmentOf(campaign, l.segment).sequence;
      db.update(l.id, { state: l.step >= seq.length ? 'done' : 'connected', connected_at: iso(), accept_checked_at: iso(), next_at: l.step < seq.length ? iso(days(seq[l.step].delay_days)) : null });
      db.event(l.id, sender.id, 'accepted'); summary.accepted++;
      log.info(`${l.name} accepted`);
    } else db.update(l.id, { accept_checked_at: iso() });
  }
}

async function doSteps(page, campaign, sender, summary) {
  const due = db.leads(campaign.name, "sender = ? AND state IN ('queued','connected') AND next_at <= ?", sender.id, iso());
  let actions = 0;
  for (const lead of due) {
    if (actions >= cfg.MAX_ACTIONS_PER_RUN) break;
    const seg = segmentOf(campaign, lead.segment);
    if (!seg) { db.update(lead.id, { state: 'skipped', error: `segment ${lead.segment} no longer exists` }); continue; }
    const step = seg.sequence[lead.step];
    if (!step) { db.update(lead.id, { state: 'done' }); continue; }
    if (!inWindow(lead.timezone)) continue;
    const kind = step.type === 'connect' ? 'connect' : 'message';
    if (db.countToday(sender.id, kind) >= (kind === 'connect' ? cfg.MAX_CONNECTS_PER_DAY : cfg.MAX_MESSAGES_PER_DAY)) continue;
    const { text, missing } = render(step.type === 'connect' ? (step.note || '') : step.text, lead);
    if (missing.length) { db.update(lead.id, { state: 'skipped', error: `missing ${missing.join(' ')}` }); summary.skipped++; continue; }
    if (actions > 0) await sleepRange(cfg.ACTION_GAP_SECONDS, log, 'between actions');
    actions++;
    try {
      if (kind === 'connect') {
        const r = await li.sendInvite(page, lead, text);
        if (r.ok) { db.event(lead.id, sender.id, 'connect', r.noteSent ? text : '(no note)'); summary.invites++; log.info(`INVITED ${lead.name}${cfg.DRY_RUN ? ' (dry run)' : ''}`); if (!cfg.DRY_RUN) advance(lead, seg.sequence, { state: 'invited', invited_at: iso() }); }
        else if (r.connected) advance(lead, seg.sequence, { state: 'connected', connected_at: iso() });
        else if (r.pending) advance(lead, seg.sequence, { state: 'invited', invited_at: lead.invited_at || iso() });
        else { db.update(lead.id, { state: 'failed', error: r.reason }); summary.failed++; log.warn(`${lead.name}: ${r.reason}`); }
      } else {
        const r = await li.sendMessage(page, lead, text);
        if (r.ok) { db.event(lead.id, sender.id, 'message', text); summary.messages++; log.info(`MESSAGED ${lead.name} (step ${lead.step + 1})${cfg.DRY_RUN ? ' (dry run)' : ''}`); if (!cfg.DRY_RUN) advance(lead, seg.sequence, { state: 'connected', last_out_at: iso(), last_out_text: text }); }
        else if (r.replied) { await handleReply(page, campaign, lead, r.thread, { canReply: false }); summary.replies++; }
        else if (r.notConnected && lead.state === 'queued') { db.update(lead.id, { state: 'skipped', error: 'sequence starts with a message but they are not a connection' }); summary.skipped++; }
        else if (r.notConnected) db.update(lead.id, { next_at: iso(days(1)) });
        else { db.update(lead.id, { state: 'failed', error: r.reason }); summary.failed++; log.warn(`${lead.name}: ${r.reason}`); }
      }
    } catch (e) {
      if (e instanceof SecurityStop || e instanceof li.LimitStop) throw e;
      db.update(lead.id, { error: String(e.message).slice(0, 200), next_at: iso(days(1)) });
      log.warn(`${lead.name}: ${e.message}`);
    }
  }
}

async function runSender(campaign, sender, { inboxOnly = false } = {}) {
  const summary = { sender: sender.name, replies: 0, accepted: 0, invites: 0, messages: 0, skipped: 0, failed: 0, stopped: null };
  let b;
  try {
    b = await connect(sender.id);
    await li.checkLoggedIn(b.page);
    await checkInbox(b.page, campaign, sender, summary);
    if (!inboxOnly) { await checkAccepted(b.page, campaign, sender, summary); await doSteps(b.page, campaign, sender, summary); }
  } catch (e) {
    summary.stopped = e.message;
    if (e instanceof SecurityStop || e instanceof li.LimitStop) await notify(`Outreach paused on ${sender.name}`, `${e.message}. Nothing more will be sent from this profile this pass. Check it by hand.`);
    log.error(`${sender.name}: ${e.message}`);
  } finally { if (b) await b.close(); }
  return summary;
}

module.exports = { runSender, inWindow, handleReply };
