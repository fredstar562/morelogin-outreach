// What each profile is allowed to do today. Stage comes from (highest priority first): the Accounts tab of the
// campaign sheet, a "stage:<name>" tag in the MoreLogin profile note, the last stage word in that note
// ("New Profile / Monitoring / Active" -> active), else DEFAULT_STAGE. Daily numbers wobble by DAILY_VARIANCE and
// some days are quiet, both seeded by date + profile so every pass on the same day agrees.
const cfg = require('./config');
const db = require('./db');

const STAGE_WORDS = [
  [/\b(new profile|new|warm ?up|warming|optimi[sz]e|to verify|needs connections)\b/i, 'warmup'],
  [/\bmonitor(ing)?\b/i, 'monitoring'],
  [/\b(active|sending)\b/i, 'active'],
  [/\b(paused?|restricted|banned|stop|suspended)\b/i, 'paused'],
];

function stageFromRemark(remark) {
  const r = String(remark || '');
  const tag = r.match(/\bstage\s*[:=]\s*(warmup|monitoring|active|paused)\b/i);
  if (tag) return tag[1].toLowerCase();
  let best = null, at = -1;
  for (const [re, st] of STAGE_WORDS) { const g = new RegExp(re.source, 'gi'); let m; while ((m = g.exec(r))) if (m.index > at) { at = m.index; best = st; } }
  return best;
}

// deterministic 0..1 from a string
function seeded(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return ((h >>> 0) % 100000) / 100000; }
const today = () => new Date().toISOString().slice(0, 10);

function stageOf(sender, override) {
  if (override && cfg.STAGES[override]) return override;
  const s = db.seat(sender, '');
  return (s && s.stage && cfg.STAGES[s.stage] && s.stage) || stageFromRemark(s && s.remark) || cfg.DEFAULT_STAGE;
}

// overrides: { stage, connects, messages, inmails } from the campaign's Accounts tab
function dailyLimits(sender, overrides = {}) {
  const stage = stageOf(sender, overrides.stage);
  const S = cfg.STAGES[stage];
  const seat = db.seat(sender, '') || {};
  const quiet = seeded(`${today()}:${sender}:quiet`) < cfg.QUIET_DAY_CHANCE;
  const wobble = k => 1 + (seeded(`${today()}:${sender}:${k}`) * 2 - 1) * cfg.DAILY_VARIANCE;
  let connects = S.connects;
  if (stage === 'warmup' && S.connects_ramp_per_day) {
    const age = Math.max(0, Math.floor((Date.now() - new Date((seat.first_seen || new Date().toISOString()).replace(' ', 'T') + 'Z').getTime()) / 864e5));
    connects = Math.min(S.connects_max || connects, connects + age * S.connects_ramp_per_day);
  }
  const pick = (k, base) => Math.max(0, Math.round((overrides[k] != null && overrides[k] !== '' ? +overrides[k] : base) * (quiet ? 0.3 : wobble(k))));
  return {
    stage, quiet,
    connects: pick('connects', connects),
    messages: pick('messages', S.messages),
    inmails: pick('inmails', S.inmails), // per Sales Nav contract
    weekly_connects: overrides.weekly_connects ? +overrides.weekly_connects : S.weekly_connects,
  };
}

function paused(sender, contract = '') {
  for (const c of contract ? ['', contract] : ['']) {
    const s = db.seat(sender, c);
    if (s && s.paused_until && new Date(s.paused_until) > new Date()) return `${c ? c + ': ' : ''}${s.pause_reason || 'paused'} until ${s.paused_until.slice(0, 10)}`;
  }
  return null;
}
function pause(sender, contract, reason, days = cfg.LIMIT_PAUSE_DAYS) {
  db.upsertSeat(sender, contract || '', { paused_until: new Date(Date.now() + days * 864e5).toISOString(), pause_reason: reason });
}

// Remaining room for one kind of action right now. kind: connect | message | inmail
function room(sender, kind, { contract, overrides } = {}) {
  const L = dailyLimits(sender, overrides);
  if (paused(sender, kind === 'inmail' ? contract : '')) return 0;
  if (kind === 'connect') {
    const seat = db.seat(sender, '') || {};
    if (seat.pending_invites != null && seat.pending_invites >= cfg.MAX_PENDING_INVITES) return 0;
    return Math.max(0, Math.min(L.connects - db.countToday(sender, 'connect'), L.weekly_connects - db.countSince(sender, 'connect', 7)));
  }
  if (kind === 'message') return Math.max(0, L.messages - db.countToday(sender, 'message'));
  if (kind === 'inmail') {
    const used = db.countToday(sender, 'inmail', contract || '');
    return Math.max(0, L.inmails - used);
  }
  return 0;
}

module.exports = { stageFromRemark, stageOf, dailyLimits, paused, pause, room, seeded };
