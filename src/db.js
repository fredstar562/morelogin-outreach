// SQLite store (node:sqlite, no dependency): leads, their place in the sequence, an event log, the seats
// (profile + Sales Nav contract) with their limits, and AI token usage.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

fs.mkdirSync(path.join(cfg.ROOT, 'data'), { recursive: true });
const db = new DatabaseSync(process.env.OUTREACH_DB || path.join(cfg.ROOT, 'data', 'outreach.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY,
  campaign TEXT NOT NULL, segment TEXT, sender TEXT,     -- sender = MoreLogin profile id
  slug TEXT NOT NULL, profile_url TEXT,
  name TEXT, first_name TEXT, company TEXT, title TEXT, location TEXT, timezone TEXT,
  data TEXT,                                            -- the full CSV row as JSON, for {placeholders}
  state TEXT DEFAULT 'queued',                          -- queued | invited | connected | contacted | replied | done | do_not_contact | skipped | failed
  step INTEGER DEFAULT 0,                               -- index of the next step in the segment's sequence
  next_at TEXT,
  invited_at TEXT, connected_at TEXT, accept_checked_at TEXT,
  last_out_at TEXT, last_out_text TEXT,
  replied_at TEXT, last_in_text TEXT, reply_handled TEXT,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(campaign, slug)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, lead_id INTEGER, sender TEXT, kind TEXT, text TEXT, at TEXT DEFAULT (datetime('now'))
);
-- one row per MoreLogin profile and Sales Nav contract ('' = the profile itself / single contract)
CREATE TABLE IF NOT EXISTS seats (
  sender TEXT NOT NULL, contract TEXT NOT NULL DEFAULT '',
  name TEXT, grp TEXT, remark TEXT, stage TEXT,
  logged_in INTEGER, sales_nav TEXT, credits INTEGER, pending_invites INTEGER,
  first_seen TEXT DEFAULT (datetime('now')), checked_at TEXT,
  paused_until TEXT, pause_reason TEXT,
  PRIMARY KEY (sender, contract)
);
CREATE TABLE IF NOT EXISTS ai_usage (
  id INTEGER PRIMARY KEY, sender TEXT, campaign TEXT, model TEXT, purpose TEXT,
  input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, cost REAL, at TEXT DEFAULT (datetime('now'))
);
`);
// columns added after the first release
const have = new Set(db.prepare('PRAGMA table_info(leads)').all().map(c => c.name));
for (const [col, type] of [['channel', 'TEXT'], ['contract', 'TEXT'], ['sn_url', 'TEXT'], ['sn_lead_id', 'TEXT'], ['open_profile', 'INTEGER'],
  ['first_touch_at', 'TEXT'], ['category', 'TEXT'], ['positive', 'INTEGER'], ['booked_at', 'TEXT'], ['thread_url', 'TEXT'], ['variant', 'TEXT']])
  if (!have.has(col)) db.exec(`ALTER TABLE leads ADD COLUMN ${col} ${type}`);
const haveE = new Set(db.prepare('PRAGMA table_info(events)').all().map(c => c.name));
if (!haveE.has('contract')) db.exec('ALTER TABLE events ADD COLUMN contract TEXT');

const COLS = ['campaign','segment','sender','slug','profile_url','name','first_name','company','title','location','timezone','data','state','step','next_at','invited_at','connected_at','accept_checked_at','last_out_at','last_out_text','replied_at','last_in_text','reply_handled','error',
  'channel','contract','sn_url','sn_lead_id','open_profile','first_touch_at','category','positive','booked_at','thread_url','variant'];

function insertLead(l) {
  const r = db.prepare(`INSERT OR IGNORE INTO leads (campaign, segment, sender, slug, profile_url, sn_url, sn_lead_id, name, first_name, company, title, location, timezone, data, next_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(l.campaign, l.segment, l.sender, l.slug, l.profile_url || null, l.sn_url || null, l.sn_lead_id || null, l.name, l.first_name, l.company || null, l.title || null, l.location || null, l.timezone, JSON.stringify(l.data || {}), l.next_at || new Date().toISOString());
  return r.changes > 0;
}
function update(id, fields) {
  const keys = Object.keys(fields).filter(k => COLS.includes(k));
  if (!keys.length) return;
  db.prepare(`UPDATE leads SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...keys.map(k => fields[k] ?? null), id);
}
const get = id => db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
const leads = (campaign, where = '1=1', ...args) => db.prepare(`SELECT * FROM leads WHERE campaign = ? AND ${where} ORDER BY id`).all(campaign, ...args);
const event = (lead_id, sender, kind, text, contract) => db.prepare('INSERT INTO events (lead_id, sender, kind, text, contract) VALUES (?,?,?,?,?)').run(lead_id, sender, kind, text || null, contract || null);

// Actions of a kind since local midnight (all campaigns share the profile's limits). contract narrows it to one Sales Nav contract.
const startOfDay = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString().replace('T', ' ').slice(0, 19); };
const countToday = (sender, kind, contract) => contract == null
  ? db.prepare('SELECT COUNT(*) n FROM events WHERE sender = ? AND kind = ? AND at >= ?').get(sender, kind, startOfDay()).n
  : db.prepare('SELECT COUNT(*) n FROM events WHERE sender = ? AND kind = ? AND contract = ? AND at >= ?').get(sender, kind, contract, startOfDay()).n;
const countSince = (sender, kind, days) => db.prepare(`SELECT COUNT(*) n FROM events WHERE sender = ? AND kind = ? AND at >= datetime('now', ?)`).get(sender, kind, `-${days} days`).n;
const stats = campaign => db.prepare('SELECT segment, state, COUNT(*) n FROM leads WHERE campaign = ? GROUP BY segment, state ORDER BY segment, state').all(campaign);

// seats
const seat = (sender, contract = '') => db.prepare('SELECT * FROM seats WHERE sender = ? AND contract = ?').get(sender, contract);
const seats = sender => sender ? db.prepare('SELECT * FROM seats WHERE sender = ? ORDER BY contract').all(sender) : db.prepare('SELECT * FROM seats ORDER BY name, contract').all();
function upsertSeat(sender, contract, fields) {
  db.prepare('INSERT OR IGNORE INTO seats (sender, contract) VALUES (?, ?)').run(sender, contract || '');
  const keys = Object.keys(fields).filter(k => ['name','grp','remark','stage','logged_in','sales_nav','credits','pending_invites','checked_at','paused_until','pause_reason'].includes(k));
  if (keys.length) db.prepare(`UPDATE seats SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE sender = ? AND contract = ?`).run(...keys.map(k => fields[k] ?? null), sender, contract || '');
}
const contractsOf = sender => db.prepare("SELECT * FROM seats WHERE sender = ? AND contract != '' ORDER BY contract").all(sender);

// AI usage
const addUsage = u => db.prepare('INSERT INTO ai_usage (sender, campaign, model, purpose, input, output, cache_read, cache_write, cost) VALUES (?,?,?,?,?,?,?,?,?)').run(u.sender || null, u.campaign || null, u.model, u.purpose, u.input || 0, u.output || 0, u.cache_read || 0, u.cache_write || 0, u.cost || 0);
const usageSince = days => db.prepare(`SELECT sender, COUNT(*) calls, SUM(input) input, SUM(output) output, SUM(cost) cost FROM ai_usage WHERE at >= datetime('now', ?) GROUP BY sender`).all(`-${days} days`);

module.exports = { db, insertLead, update, get, leads, event, countToday, countSince, stats, seat, seats, upsertSeat, contractsOf, addUsage, usageSince };
