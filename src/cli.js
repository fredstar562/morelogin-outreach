#!/usr/bin/env node
// outreach <command> [campaign] ...   (see README.md)
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('./config');
const morelogin = require('./morelogin');
const camp = require('./campaign');
const { guessTimezone } = require('./timezone');

const [cmd, name, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter(a => a.startsWith('--')));
const args = rest.filter(a => !a.startsWith('--'));
const argv = process.argv.slice(2);
const opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
if (flags.has('--dry')) { process.env.DRY_RUN = '1'; cfg.DRY_RUN = true; }
if (flags.has('--now')) { if (!cfg.DRY_RUN) { console.error('--now only works with --dry'); process.exit(1); } process.env.IGNORE_SEND_HOURS = '1'; }

const need = () => { if (!name) { console.error(`usage: outreach ${cmd} <campaign>`); process.exit(1); } return camp.load(name); };
const pad = (s, n) => String(s ?? '').padEnd(n);

// The campaign's sending profiles: sender_group (every profile in that MoreLogin group) and/or senders,
// minus any account marked Active = no on the Accounts tab.
async function senders(c) {
  const all = await morelogin.listProfiles();
  const out = [];
  if (c.sender_group) out.push(...all.filter(p => p.group === c.sender_group));
  for (const s of c.senders || []) { const p = await morelogin.resolveProfile(s); if (!out.some(o => o.id === p.id)) out.push(p); }
  if (!out.length) throw new Error(c.sender_group ? `no MoreLogin profiles in group "${c.sender_group}"` : 'no senders');
  return out.filter(p => ((c.accounts || {})[p.name] || {}).active !== false);
}

const commands = {
  async profiles() {
    const { stageFromRemark } = require('./limits');
    const all = (await morelogin.listProfiles()).filter(p => !name || p.group === name || p.group.toLowerCase().startsWith(name.toLowerCase()));
    const groups = {};
    for (const p of all) (groups[p.group || '(no group)'] = groups[p.group || '(no group)'] || []).push(p);
    for (const [g, ps] of Object.entries(groups)) { console.log(`\n${g}`); for (const p of ps) console.log(`  ${pad(p.name, 32)} ${pad(p.id, 22)} ${pad(stageFromRemark(p.remark) || '-', 11)} ${p.remark.replace(/\s+/g, ' ').slice(0, 60)}`); }
  },

  // Live, read-only: for each profile, logged in?, Sales Nav contracts, InMail credits per contract, pending invites.
  // outreach seats <campaign>   or   outreach seats --group "My group"
  async seats() {
    const db = require('./db'); const li = require('./linkedin'); const sn = require('./salesnav'); const limits = require('./limits');
    const { connect, SecurityStop } = require('./browser'); const { sleepRange } = require('./util'); const log = require('./log');
    const group = opt('--group');
    const c = group ? null : need();
    const list = group ? (await morelogin.listProfiles()).filter(p => p.group === group) : await senders(c);
    const only = opt('--only'); const pick = only ? list.filter(p => only.split(',').some(o => p.name.toLowerCase().startsWith(o.trim().toLowerCase()))) : list;
    for (const p of pick) {
      db.upsertSeat(p.id, '', { name: p.name, grp: p.group, remark: p.remark });
      let b, line = '';
      try {
        b = await connect(p.id);
        await li.checkLoggedIn(b.page); db.upsertSeat(p.id, '', { logged_in: 1 });
        const was = db.seat(p.id, ''); if (was && /logged out|login|security|captcha/i.test(was.pause_reason || '')) db.upsertSeat(p.id, '', { paused_until: null, pause_reason: null }); // signed back in: un-pause
        const pending = await li.pendingInvites(b.page).catch(() => null); db.upsertSeat(p.id, '', { pending_invites: pending });
        line = `logged in | ${pending ?? '?'} pending invites`;
        try {
          const cs = await sn.listContracts(b.page);
          db.upsertSeat(p.id, '', { sales_nav: cs.length > 1 ? `${cs.length} contracts` : 'single contract' });
          const parts = [];
          for (const ct of cs) {
            await sn.chooseContract(b.page, ct);
            const info = await sn.accountInfo(b.page);
            db.upsertSeat(p.id, ct.name, { name: p.name, grp: p.group, credits: info.credits, sales_nav: info.type, checked_at: new Date().toISOString() });
            parts.push(`${ct.name || info.type}: ${info.credits ?? '?'} credits`);
            if (cs.length > 1) await sleepRange([5, 12], log, 'between contracts');
          }
          line += ' | ' + parts.join(' | ');
        } catch (e) { if (e instanceof sn.NoSalesNav) { db.upsertSeat(p.id, '', { sales_nav: 'none' }); line += ' | no Sales Navigator'; } else throw e; }
        db.upsertSeat(p.id, '', { checked_at: new Date().toISOString() });
      } catch (e) {
        if (e instanceof SecurityStop) db.upsertSeat(p.id, '', { logged_in: /logged out|login/.test(e.message) ? 0 : 1 });
        line = (e instanceof SecurityStop ? 'NEEDS A HUMAN: ' : /locked/i.test(e.message) ? 'open elsewhere (locked): ' : 'error: ') + e.message.slice(0, 120);
      } finally { if (b) await b.close().catch(() => {}); }
      const L = limits.dailyLimits(p.id, c ? (c.accounts || {})[p.name] : {});
      console.log(`${pad(p.name, 26)} ${pad(L.stage, 11)} ${line}`);
      if (pick.indexOf(p) < pick.length - 1) await sleepRange([10, 25], log, 'between profiles');
    }
    if (c) await require('./sync').pushTracking(c).catch(e => console.log('sheet sync: ' + e.message));
  },

  async import() {
    const c = need(); const db = require('./db');
    const files = args.length ? args : fs.readdirSync(c.dir).filter(f => f.endsWith('.csv')).map(f => path.join(c.dir, f));
    if (!files.length) throw new Error(`no CSV files in ${c.dir}`);
    const ss = await senders(c);
    // InMail campaigns: each Sales Nav contract is its own sender, so a profile with 3 contracts gets 3 shares
    const slots = c.type === 'inmail' ? ss.flatMap(s => Array(Math.max(1, db.contractsOf(s.id).length)).fill(s)) : ss;
    let i = db.leads(c.name).length, added = 0, dupes = 0; const bad = [], unseg = [], per = {}, perSender = {};
    for (const f of files) for (const row of camp.parseCsv(fs.readFileSync(f, 'utf8'))) {
      const l = camp.toLead(row);
      if (!l.slug || (c.type !== 'inmail' && !l.profile_url)) { bad.push(l.name || JSON.stringify(row).slice(0, 60)); continue; }
      const seg = camp.assignSegment(c, l);
      if (!seg) { unseg.push(l.name); continue; }
      const s = slots[i % slots.length];
      const ok = db.insertLead({ ...l, campaign: c.name, segment: seg, sender: s.id, timezone: guessTimezone(l.location, l.title) });
      if (ok) { added++; i++; per[seg] = (per[seg] || 0) + 1; perSender[s.name] = (perSender[s.name] || 0) + 1; } else dupes++;
    }
    console.log(`imported ${added} leads into "${c.name}" (${dupes} already there)`);
    for (const [s, n] of Object.entries(per)) console.log(`  ${pad(s, 28)} ${n}`);
    console.log('per sender: ' + Object.entries(perSender).map(([k, v]) => `${k} ${v}`).join(', '));
    if (bad.length) console.log(`skipped ${bad.length} rows without a ${c.type === 'inmail' ? 'LinkedIn or Sales Nav' : 'linkedin.com/in/'} URL: ${bad.slice(0, 5).join('; ')}${bad.length > 5 ? ' ...' : ''}`);
    if (unseg.length) console.log(`skipped ${unseg.length} rows matching no segment (set default_segment to catch them): ${unseg.slice(0, 5).join('; ')}`);
  },

  // Preview: counts per segment, the exact messages for the first leads, and (InMail) how many credits it needs.
  async plan() {
    const c = need(); const db = require('./db');
    const n = +(args[0] || 2);
    console.log(`campaign ${c.name} | type ${c.type}`);
    for (const s of c.segments) {
      const ls = db.leads(c.name, 'segment = ?', s.id);
      const mode = (s.on_reply || {}).mode || 'notify';
      console.log(`\n=== ${s.id}: ${ls.length} leads | on reply: ${mode} ===`);
      let missing = 0;
      for (const l of ls) for (const st of s.sequence) { const cnt = camp.stepContent(st, l); if (camp.render(cnt.text || '', l).missing.length || (cnt.subject && camp.render(cnt.subject, l).missing.length)) { missing++; break; } }
      if (missing) console.log(`  !! ${missing} leads have empty placeholders and will be skipped`);
      if (c.type === 'inmail') {
        const paid = s.sequence.filter((st, i) => i === 0 ? st.paid !== false : st.paid).length;
        console.log(`  credits: up to ${paid} per lead (${paid * ls.length} for the segment) unless they have an Open Profile; other follow-ups only go when free`);
      }
      for (const l of ls.slice(0, n)) {
        console.log(`\n  ${l.name} | ${l.title || ''} @ ${l.company || ''} | ${l.timezone}`);
        s.sequence.forEach((st, i) => {
          const cnt = camp.stepContent(st, l);
          const r = camp.render(cnt.text || '', l);
          const when = st.day != null ? `day ${st.day}` : i === 0 ? 'day 0' : `+${st.delay_days || 0}d${s.sequence[i - 1].type === 'connect' ? ' after accept' : ''}`;
          const subj = (cnt.variant ? ` (version ${cnt.variant})` : '') + (cnt.subject ? ` [subject: ${camp.render(cnt.subject, l).text}]` : '');
          const extra = st.type === 'follow_up' ? (st.paid ? ' (may use a credit)' : ' (only if free)') : st.also_connect ? ' (+ connection request)' : '';
          console.log(`   ${i + 1}. [${st.type}, ${when}${extra}]${subj} ${(r.text || '(no note)').replace(/\n/g, ' / ')}${r.missing.length ? '   <-- missing ' + r.missing.join(' ') : ''}`);
        });
      }
    }
    if (c.type === 'inmail') {
      const ss = await senders(c);
      console.log('\ncredits on hand (from the last seats scan):');
      for (const s of ss) { const cs = db.contractsOf(s.id); const single = db.seat(s.id, ''); console.log(`  ${pad(s.name, 26)} ${cs.length ? cs.map(x => `${x.contract}: ${x.credits ?? '?'}`).join(' | ') : (single && single.credits != null ? single.credits : '? (run: seats ' + c.name + ')')}`); }
    }
  },

  // Live, read-only checks: MoreLogin, every sender logged in, inbox readable, a lead parsed, (InMail) contracts +
  // credits + the composer cost for one lead (opened and closed, nothing typed), and a test notification.
  async test() {
    const c = need(); const db = require('./db');
    process.env.DRY_RUN = '1'; cfg.DRY_RUN = true;
    const { connect } = require('./browser'); const li = require('./linkedin'); const sn = require('./salesnav'); const { notify } = require('./notify');
    const ok = (m) => console.log('  PASS ' + m), bad = (m) => { console.log('  FAIL ' + m); process.exitCode = 1; };
    console.log('MoreLogin Local API'); const all = await morelogin.listProfiles(); ok(`${all.length} profiles visible`);
    console.log(`AI: ${process.env.ANTHROPIC_API_KEY ? 'Anthropic API key set (' + cfg.AI_MODEL + ')' : 'no ANTHROPIC_API_KEY, replies use `claude -p` (works, costs more)'}`);
    console.log(`Google Sheets: ${require('./sheets').enabled() ? 'service account ' + require('./sheets').serviceEmail() : 'not set up, tabs are written as CSV in campaigns/' + c.name + '/sheets/'}`);
    for (const s of (await senders(c)).filter(s => !opt('--only') || s.name.toLowerCase().startsWith(opt('--only').toLowerCase()))) {
      console.log(`\nSender ${s.name} (${s.id})`);
      let b;
      try {
        b = await connect(s.id); ok(`attached over CDP${cfg.HEADLESS ? ' (headless)' : ''}`);
        await li.checkLoggedIn(b.page); ok('logged in to LinkedIn');
        const inbox = await li.unreadThreads(b.page); ok(`LinkedIn inbox readable (${inbox.length} unread, none opened)`);
        const lead = db.leads(c.name, 'sender = ?', s.id)[0];
        if (lead && lead.profile_url) {
          const st = await li.profileState(b.page, lead);
          const acts = Object.entries(st.actions).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none';
          (st.name ? ok : bad)(`lead profile parsed: ${st.name} | degree ${st.degree || '?'} | buttons: ${acts}`);
        }
        if (c.type === 'inmail') {
          const cs = await sn.listContracts(b.page); ok(`Sales Nav: ${cs.length > 1 ? cs.map(x => x.name).join(', ') : 'single contract'}`);
          await sn.chooseContract(b.page, cs[0]);
          const info = await sn.accountInfo(b.page); ok(`${info.type}: ${info.credits ?? '?'} InMail credits`);
          if (lead) {
            const L = await sn.openLead(b.page, lead);
            if (!L.ok) bad(`Sales Nav lead page: ${L.reason}`);
            else { const comp = await sn.openComposer(b.page); await sn.closeComposer(b.page); (comp.cost !== 'blocked' ? ok : bad)(`composer for ${L.name || lead.name}: ${comp.cost}${comp.credits != null ? ` (${comp.credits} credits)` : ''}${comp.reason ? ' ' + comp.reason : ''}, closed without typing`); }
          }
        }
      } catch (e) { bad(e.message); } finally { if (b) await b.close(); }
    }
    console.log('\nNotifications'); await notify('Outreach test', `Test notification for campaign "${c.name}". If you see this, reply alerts work.`); ok('sent (check your Mac / phone)');
  },

  async run() {
    const c = need(); const { runSender } = require('./engine');
    const only = opt('--only');
    for (const s of (await senders(c)).filter(s => !only || only.split(',').some(o => s.name.toLowerCase().startsWith(o.trim().toLowerCase())))) console.log(JSON.stringify(await runSender(c, s, { inboxOnly: flags.has('--inbox-only') })));
    await require('./sync').pushTracking(c).catch(e => console.log('sheet sync: ' + e.message));
  },
  async inbox() { flags.add('--inbox-only'); return commands.run(); },

  async status() {
    const c = need(); const db = require('./db'); const limits = require('./limits');
    const rows = db.stats(c.name); const segs = [...new Set(rows.map(r => r.segment))]; const states = ['queued', 'invited', 'contacted', 'connected', 'done', 'replied', 'do_not_contact', 'skipped', 'failed'];
    console.log(pad('segment', 24) + states.map(s => pad(s, s.length + 2)).join(''));
    for (const s of segs) console.log(pad(s, 24) + states.map(st => pad((rows.find(r => r.segment === s && r.state === st) || {}).n || 0, st.length + 2)).join(''));
    const t = db.db.prepare("SELECT kind, COUNT(*) n FROM events e JOIN leads l ON l.id = e.lead_id WHERE l.campaign = ? GROUP BY kind").all(c.name);
    console.log('\ntotals: ' + (t.map(r => `${r.kind} ${r.n}`).join(', ') || 'nothing sent yet'));
    const touched = (t.find(r => r.kind === 'connect') || {}).n || (t.find(r => r.kind === 'inmail') || {}).n || 0;
    const replied = db.leads(c.name, 'replied_at IS NOT NULL').length, pos = db.leads(c.name, 'positive = 1').length;
    if (touched) console.log(`reply rate ${Math.round(100 * replied / touched)}% | positive ${pos}`);
    console.log('\ntoday per sender (stage: connects / messages / InMails left)');
    for (const id of [...new Set(db.leads(c.name).map(l => l.sender))]) {
      const seat = db.seat(id, '') || {}; const ov = (c.accounts || {})[seat.name] || {}; const L = limits.dailyLimits(id, ov);
      const left = k => limits.room(id, k, { overrides: ov, contract: '' });
      console.log(`  ${pad(seat.name || id, 26)} ${pad(L.stage + (L.quiet ? ' (quiet)' : ''), 18)} ${left('connect')} / ${left('message')} / ${L.inmails} per contract ${limits.paused(id) ? ' PAUSED ' + limits.paused(id) : ''}`);
    }
    const recent = db.leads(c.name, 'replied_at IS NOT NULL').sort((a, b) => b.replied_at.localeCompare(a.replied_at)).slice(0, 10);
    if (recent.length) { console.log('\nlatest replies:'); for (const l of recent) console.log(`  ${l.replied_at.slice(0, 16)} ${l.positive ? '[+] ' : ''}${l.name} [${l.segment}/${l.category || '-'}] (${l.reply_handled || '-'}): ${(l.last_in_text || '').slice(0, 100)}`); }
  },

  // Positive replies as a table (and CSV in data/) for Sheets
  async replies() {
    const c = need(); const sync = require('./sync');
    const rows = sync.trackingTabs(c)['Positive Replies'];
    const out = path.join(cfg.ROOT, 'data', `positive-replies-${c.name}.csv`);
    fs.writeFileSync(out, rows.map(r => r.map(v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v).join(',')).join('\n') + '\n');
    for (const r of rows.slice(1)) console.log(`${r[0]} | ${r[1]} | ${r[2]} | ${r[3]} | ${r[4]}\n   "${String(r[5]).replace(/\n/g, ' / ')}"`);
    console.log(`\n${rows.length - 1} positive replies -> ${out}`);
  },

  // AI spend per account (from the ai_usage table)
  async cost() {
    const db = require('./db'); const days = +(name || 30);
    const rows = db.usageSince(days);
    let total = 0;
    for (const r of rows) { total += r.cost || 0; console.log(`${pad((db.seat(r.sender, '') || {}).name || r.sender || '-', 28)} ${pad(r.calls + ' calls', 12)} ${pad((r.input || 0) + ' in', 12)} ${pad((r.output || 0) + ' out', 12)} $${(r.cost || 0).toFixed(3)}`); }
    console.log(`\ntotal last ${days} days: $${total.toFixed(2)}${rows.length ? ` | per account: $${(total / rows.length).toFixed(2)}` : ''}`);
  },

  // sheets init <campaign> [campaignSheetUrl trackingSheetUrl] | sheets push <campaign> | sheets pull <campaign>
  async sheets() {
    const sub = name; const cname = args[0];
    if (!cname) throw new Error('usage: sheets init|push|pull|csv <campaign> [campaign-sheet-url tracking-sheet-url]');
    const c = camp.load(cname); const sync = require('./sync');
    const profiles = await senders(c).catch(() => []);
    if (sub === 'csv') { sync.writeCsv(c, 'campaign', sync.campaignTabs(c, profiles)); sync.writeCsv(c, 'tracking', sync.trackingTabs(c)); return console.log(`CSV tabs written to ${path.join(c.dir, 'sheets')}`); }
    if (!require('./sheets').enabled()) throw new Error('set GOOGLE_SERVICE_ACCOUNT_FILE in .env first (see SOP.md, "Google Sheets"). `sheets csv` works without it.');
    if (sub === 'init') { const r = await sync.init(c, profiles, { campaign: args[1], tracking: args[2] }); return console.log(`Campaign sheet: ${r.campaign}\nTracking sheet: ${r.tracking}`); }
    if (sub === 'push') { await sync.pushCampaign(c, profiles); await sync.pushTracking(c); return console.log('pushed'); }
    if (sub === 'pull') { const n = await sync.pullCampaign(c); return console.log(`campaign.json updated from the sheet: ${n.segments.length} segments, ${n.segments.reduce((a, s) => a + s.sequence.length, 0)} steps, ${(n.flow || []).length} flow cases`); }
    throw new Error('unknown sheets command ' + sub);
  },

  // Runs forever: a pass over every sender every ~INBOX_CHECK_MINUTES. Steps only fire inside send hours;
  // replies are checked any time. Senders go in random order and now and then one sits a pass out.
  async daemon() {
    const names = name ? [name, ...args] : fs.readdirSync(path.join(cfg.ROOT, 'campaigns')).filter(d => d !== 'example' && fs.existsSync(path.join(cfg.ROOT, 'campaigns', d, 'campaign.json')));
    const { runSender } = require('./engine'); const sync = require('./sync');
    console.log(`daemon: ${names.join(', ')} every ~${cfg.INBOX_CHECK_MINUTES} min${cfg.DRY_RUN ? ' (DRY RUN)' : ''}${cfg.HEADLESS ? ', headless' : ''}`);
    while (true) {
      for (const n of names) {
        try {
          let c = camp.load(n);
          if ((c.sheets || {}).campaign && require('./sheets').enabled()) { try { await sync.pullCampaign(c); c = camp.load(n); } catch (e) { console.error(new Date().toISOString(), n, 'campaign sheet not applied: ' + e.message.split('\n').slice(0, 3).join(' ')); } }
          const ss = (await senders(c)).sort(() => Math.random() - 0.5);
          for (const s of ss) {
            if (Math.random() < 0.1) { console.log(new Date().toISOString(), n, `${s.name} sits this pass out`); continue; }
            console.log(new Date().toISOString(), n, JSON.stringify(await runSender(c, s)));
          }
          await sync.pushTracking(c).catch(e => console.error('sheet sync: ' + e.message));
        } catch (e) { console.error(new Date().toISOString(), n, e.message); }
      }
      await new Promise(r => setTimeout(r, cfg.INBOX_CHECK_MINUTES * 60e3 * (0.7 + Math.random() * 0.6)));
    }
  },

  // service install [campaign...] | service uninstall | service status : runs the daemon in the background on
  // macOS (launchd), restarts it after a crash or reboot, logs to log/daemon.out
  async service() {
    const label = 'com.morelogin-outreach.daemon';
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    const { execFileSync } = require('child_process');
    if (name === 'uninstall') { try { execFileSync('launchctl', ['unload', plist]); } catch {} if (fs.existsSync(plist)) fs.unlinkSync(plist); return console.log('stopped and removed'); }
    if (name === 'status') { try { console.log(execFileSync('launchctl', ['list'], { encoding: 'utf8' }).split('\n').filter(l => l.includes(label)).join('\n') || 'not running'); } catch { console.log('not running'); } return; }
    if (name !== 'install') throw new Error('usage: service install [campaign...] | service uninstall | service status');
    fs.mkdirSync(path.join(cfg.ROOT, 'log'), { recursive: true });
    const progArgs = [process.execPath, '--no-warnings', path.join(cfg.ROOT, 'src', 'cli.js'), 'daemon', ...args];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${progArgs.map(a => `<string>${a}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${cfg.ROOT}</string>
  <key>EnvironmentVariables</key><dict><key>MORELOGIN_HEADLESS</key><string>1</string><key>PATH</key><string>${process.env.PATH}</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${path.join(cfg.ROOT, 'log', 'daemon.out')}</string>
  <key>StandardErrorPath</key><string>${path.join(cfg.ROOT, 'log', 'daemon.out')}</string>
</dict></plist>
`;
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, xml);
    try { execFileSync('launchctl', ['unload', plist], { stdio: 'ignore' }); } catch {}
    execFileSync('launchctl', ['load', plist]);
    console.log(`running in the background (headless). Logs: log/daemon.out. Stop with: npm run service -- uninstall`);
  },
};

if (!commands[cmd]) { console.log('commands: profiles [group] | seats <campaign> [--only A,B] | seats --group "<group>" | import <campaign> [csv...] | plan <campaign> [n] | test <campaign> [--only A] | run <campaign> [--dry] [--inbox-only] [--only A,B] | inbox <campaign> | status <campaign> | replies <campaign> | cost [days] | sheets init|push|pull|csv <campaign> | daemon [campaign...] | service install|uninstall|status'); process.exit(cmd ? 1 : 0); }
commands[cmd]().catch(e => { console.error('error: ' + e.message); process.exit(1); });
