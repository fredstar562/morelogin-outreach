#!/usr/bin/env node
// outreach <command> [campaign] ...   (see README.md)
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const morelogin = require('./morelogin');
const camp = require('./campaign');
const { guessTimezone } = require('./timezone');

const [cmd, name, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter(a => a.startsWith('--')));
const args = rest.filter(a => !a.startsWith('--'));
if (flags.has('--dry')) { process.env.DRY_RUN = '1'; cfg.DRY_RUN = true; }

const need = () => { if (!name) { console.error(`usage: outreach ${cmd} <campaign>`); process.exit(1); } return camp.load(name); };
const senders = async c => Promise.all(c.senders.map(s => morelogin.resolveProfile(s)));
const pad = (s, n) => String(s ?? '').padEnd(n);

const commands = {
  async profiles() {
    const all = await morelogin.listProfiles();
    const groups = {};
    for (const p of all) (groups[p.group || '(no group)'] = groups[p.group || '(no group)'] || []).push(p);
    for (const [g, ps] of Object.entries(groups)) { console.log(`\n${g}`); for (const p of ps) console.log(`  ${pad(p.name, 40)} ${p.id}`); }
  },

  async import() {
    const c = need(); const db = require('./db');
    const files = args.length ? args : fs.readdirSync(c.dir).filter(f => f.endsWith('.csv')).map(f => path.join(c.dir, f));
    if (!files.length) throw new Error(`no CSV files in ${c.dir}`);
    const ss = await senders(c);
    let i = db.leads(c.name).length, added = 0, dupes = 0; const bad = [], unseg = [], per = {};
    for (const f of files) for (const row of camp.parseCsv(fs.readFileSync(f, 'utf8'))) {
      const l = camp.toLead(row);
      if (!l.slug) { bad.push(l.name || JSON.stringify(row).slice(0, 60)); continue; }
      const seg = camp.assignSegment(c, l);
      if (!seg) { unseg.push(l.name); continue; }
      const ok = db.insertLead({ ...l, campaign: c.name, segment: seg, sender: ss[i % ss.length].id, timezone: guessTimezone(l.location, l.title) });
      if (ok) { added++; i++; per[seg] = (per[seg] || 0) + 1; } else dupes++;
    }
    console.log(`imported ${added} leads into "${c.name}" (${dupes} already there)`);
    for (const [s, n] of Object.entries(per)) console.log(`  ${pad(s, 28)} ${n}`);
    console.log(`senders: ${ss.map(s => s.name).join(', ')} (round robin)`);
    if (bad.length) console.log(`skipped ${bad.length} rows without a linkedin.com/in/ URL: ${bad.slice(0, 5).join('; ')}${bad.length > 5 ? ' ...' : ''}`);
    if (unseg.length) console.log(`skipped ${unseg.length} rows matching no segment (set default_segment to catch them): ${unseg.slice(0, 5).join('; ')}`);
  },

  // Preview: counts per segment and the exact messages the first leads of each segment would get.
  async plan() {
    const c = need(); const db = require('./db');
    const n = +(args[0] || 2);
    for (const s of c.segments) {
      const ls = db.leads(c.name, 'segment = ?', s.id);
      const mode = (s.on_reply || {}).mode || 'notify';
      console.log(`\n=== ${s.id}: ${ls.length} leads | on reply: ${mode} ===`);
      let missing = 0;
      for (const l of ls) for (const st of s.sequence) if (camp.render(st.type === 'connect' ? st.note || '' : st.text, l).missing.length) { missing++; break; }
      if (missing) console.log(`  !! ${missing} leads have empty placeholders and will be skipped`);
      for (const l of ls.slice(0, n)) {
        console.log(`\n  ${l.name} | ${l.title || ''} @ ${l.company || ''} | ${l.timezone}`);
        s.sequence.forEach((st, i) => {
          const r = camp.render(st.type === 'connect' ? st.note || '' : st.text, l);
          const when = i === 0 ? 'day 0' : `+${st.delay_days || 0}d${s.sequence[i - 1].type === 'connect' ? ' after accept' : ''}`;
          console.log(`   ${i + 1}. [${st.type}, ${when}] ${r.text || '(no note)'}${r.missing.length ? '   <-- missing ' + r.missing.join(' ') : ''}`);
        });
      }
    }
  },

  // Live, read-only checks: MoreLogin reachable, every sender logged in to LinkedIn, inbox readable,
  // a lead profile parsable, and a test notification. Sends nothing.
  async test() {
    const c = need(); const db = require('./db');
    process.env.DRY_RUN = '1'; cfg.DRY_RUN = true;
    const { connect } = require('./browser'); const li = require('./linkedin'); const { notify } = require('./notify');
    const ok = (m) => console.log('  PASS ' + m), bad = (m) => { console.log('  FAIL ' + m); process.exitCode = 1; };
    console.log('MoreLogin Local API'); const all = await morelogin.listProfiles(); ok(`${all.length} profiles visible`);
    for (const s of await senders(c)) {
      console.log(`\nSender ${s.name} (${s.id})`);
      let b;
      try {
        b = await connect(s.id); ok('attached over CDP in a minimised window');
        const me = await li.checkLoggedIn(b.page); ok(`logged in to LinkedIn${me.name ? ' as ' + me.name : ''}`);
        const inbox = await li.unreadThreads(b.page); ok(`inbox readable (${inbox.length} unread threads, none opened)`);
        const lead = db.leads(c.name, 'sender = ?', s.id)[0];
        if (lead) {
          const st = await li.profileState(b.page, lead);
          const acts = Object.entries(st.actions).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none';
          (st.name ? ok : bad)(`lead profile parsed: ${st.name} | degree ${st.degree || '?'} | buttons: ${acts}`);
        } else console.log('  (no imported lead for this sender, profile check skipped)');
      } catch (e) { bad(e.message); } finally { if (b) await b.close(); }
    }
    console.log('\nNotifications'); await notify('Outreach test', `Test notification for campaign "${c.name}". If you see this, reply alerts work.`); ok('sent (check your Mac / phone)');
  },

  async run() {
    const c = need(); const { runSender } = require('./engine');
    for (const s of await senders(c)) console.log(JSON.stringify(await runSender(c, s, { inboxOnly: flags.has('--inbox-only') })));
  },
  async inbox() { flags.add('--inbox-only'); return commands.run(); },

  async status() {
    const c = need(); const db = require('./db');
    const rows = db.stats(c.name); const segs = [...new Set(rows.map(r => r.segment))]; const states = ['queued', 'invited', 'connected', 'done', 'replied', 'do_not_contact', 'skipped', 'failed'];
    console.log(pad('segment', 24) + states.map(s => pad(s, s.length + 2)).join(''));
    for (const s of segs) console.log(pad(s, 24) + states.map(st => pad((rows.find(r => r.segment === s && r.state === st) || {}).n || 0, st.length + 2)).join(''));
    const t = db.db.prepare("SELECT kind, COUNT(*) n FROM events e JOIN leads l ON l.id = e.lead_id WHERE l.campaign = ? GROUP BY kind").all(c.name);
    console.log('\ntotals: ' + (t.map(r => `${r.kind} ${r.n}`).join(', ') || 'nothing sent yet'));
    const inv = t.find(r => r.kind === 'connect'), acc = t.find(r => r.kind === 'accepted'), rep = t.find(r => r.kind === 'reply');
    if (inv) console.log(`acceptance ${Math.round(100 * ((acc || {}).n || 0) / inv.n)}% | replied leads ${db.leads(c.name, "replied_at IS NOT NULL").length}`);
    const recent = db.leads(c.name, 'replied_at IS NOT NULL').sort((a, b) => b.replied_at.localeCompare(a.replied_at)).slice(0, 10);
    if (recent.length) { console.log('\nlatest replies:'); for (const l of recent) console.log(`  ${l.replied_at.slice(0, 16)} ${l.name} [${l.segment}] (${l.reply_handled || '-'}): ${(l.last_in_text || '').slice(0, 100)}`); }
  },

  // Runs forever: a full pass every INBOX_CHECK_MINUTES (steps only fire inside send hours; replies are checked any time).
  async daemon() {
    const names = name ? [name, ...args] : fs.readdirSync(path.join(cfg.ROOT, 'campaigns')).filter(d => d !== 'example' && fs.existsSync(path.join(cfg.ROOT, 'campaigns', d, 'campaign.json')));
    const { runSender } = require('./engine');
    console.log(`daemon: ${names.join(', ')} every ~${cfg.INBOX_CHECK_MINUTES} min${cfg.DRY_RUN ? ' (DRY RUN)' : ''}`);
    while (true) {
      for (const n of names) {
        try { const c = camp.load(n); for (const s of await senders(c)) console.log(new Date().toISOString(), n, JSON.stringify(await runSender(c, s))); }
        catch (e) { console.error(new Date().toISOString(), n, e.message); }
      }
      await new Promise(r => setTimeout(r, cfg.INBOX_CHECK_MINUTES * 60e3 * (0.8 + Math.random() * 0.4)));
    }
  },
};

if (!commands[cmd]) { console.log('commands: profiles | import <campaign> [csv...] | plan <campaign> [n] | test <campaign> | run <campaign> [--dry] [--inbox-only] | inbox <campaign> | status <campaign> | daemon [campaign...]'); process.exit(cmd ? 1 : 0); }
commands[cmd]().catch(e => { console.error('error: ' + e.message); process.exit(1); });
