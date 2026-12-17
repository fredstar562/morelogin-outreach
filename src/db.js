// SQLite store (node:sqlite, no dependency): leads, their state in the sequence, and an event log.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

fs.mkdirSync(path.join(cfg.ROOT, 'data'), { recursive: true });
const db = new DatabaseSync(path.join(cfg.ROOT, 'data', 'outreach.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY,
  campaign TEXT NOT NULL, segment TEXT, sender TEXT,     -- sender = MoreLogin profile id
  slug TEXT NOT NULL, profile_url TEXT,
  name TEXT, first_name TEXT, company TEXT, title TEXT, location TEXT, timezone TEXT,
  data TEXT,                                            -- the full CSV row as JSON, for {placeholders}
  state TEXT DEFAULT 'queued',                          -- queued | invited | connected | replied | done | do_not_contact | skipped | failed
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
`);

const COLS = ['campaign','segment','sender','slug','profile_url','name','first_name','company','title','location','timezone','data','state','step','next_at','invited_at','connected_at','accept_checked_at','last_out_at','last_out_text','replied_at','last_in_text','reply_handled','error'];

function insertLead(l) {
  const r = db.prepare(`INSERT OR IGNORE INTO leads (campaign, segment, sender, slug, profile_url, name, first_name, company, title, location, timezone, data, next_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(l.campaign, l.segment, l.sender, l.slug, l.profile_url, l.name, l.first_name, l.company || null, l.title || null, l.location || null, l.timezone, JSON.stringify(l.data || {}), l.next_at || new Date().toISOString());
  return r.changes > 0;
}
function update(id, fields) {
  const keys = Object.keys(fields).filter(k => COLS.includes(k));
  if (!keys.length) return;
  db.prepare(`UPDATE leads SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...keys.map(k => fields[k] ?? null), id);
}
const get = id => db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
const leads = (campaign, where = '1=1', ...args) => db.prepare(`SELECT * FROM leads WHERE campaign = ? AND ${where} ORDER BY id`).all(campaign, ...args);
const event = (lead_id, sender, kind, text) => db.prepare('INSERT INTO events (lead_id, sender, kind, text) VALUES (?,?,?,?)').run(lead_id, sender, kind, text || null);
// actions of a kind sent by a sender since local midnight (all campaigns share the profile's daily limits)
const countToday = (sender, kind) => db.prepare(`SELECT COUNT(*) n FROM events WHERE sender = ? AND kind = ? AND at >= datetime('now', 'start of day')`).get(sender, kind).n;
const stats = campaign => db.prepare('SELECT segment, state, COUNT(*) n FROM leads WHERE campaign = ? GROUP BY segment, state ORDER BY segment, state').all(campaign);

module.exports = { db, insertLead, update, get, leads, event, countToday, stats };
