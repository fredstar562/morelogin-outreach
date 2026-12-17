#!/usr/bin/env node
// Reads unread Sales Navigator replies on every profile of a MoreLogin group, contract by contract, and puts each
// thread back to unread afterwards. Headless (no windows), one profile at a time, slow.
//   node src/sn-replies.js "My group" [--only "Name1,Name2"]
// Output: data/sn-replies-<date>.json (every reply read) and a log of profile/contract status.
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const log = require('./log');
const morelogin = require('./morelogin');
const { connect, scrollSlowly, SecurityStop } = require('./browser');
const { sleep, rand, sleepRange } = require('./util');

const group = process.argv[2];
const onlyArg = process.argv.indexOf('--only');
const only = onlyArg > 0 ? process.argv[onlyArg + 1].split(',').map(s => s.trim().toLowerCase()) : null;
const OUT = path.join(cfg.ROOT, 'data', `sn-replies-${new Date().toISOString().slice(0, 10)}.json`);
const results = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { profiles: {}, replies: [] };
const save = () => fs.writeFileSync(OUT, JSON.stringify(results, null, 1));

const { go, unreadBadge, listContracts: lc, chooseContract, applyUnreadFilter, listItems, readOpenThread, markUnread, NoSalesNav } = require('./salesnav');
const listContracts = async page => (await lc(page)).map(c => c.index < 0 ? { name: 'single contract', index: -1 } : c);

async function doContract(page, profile, contract) {
  await go(page, 'https://www.linkedin.com/sales/home');
  const before = await unreadBadge(page);
  const res = { contract: contract.name, unread: before, read: 0, remarked: 0, errors: [] };
  log.info(`${profile.name} / ${contract.name}: ${before} unread`);
  if (!before) return res;
  // Opening the inbox auto-opens the newest thread; if the badge drops, that thread was unread and must be included.
  await go(page, 'https://www.linkedin.com/sales/inbox/', [7000, 10000]);
  const top = (await listItems(page))[0];
  const afterOpen = await unreadBadge(page);
  const ids = [];
  if (top && afterOpen < before) ids.push(top);
  if (await applyUnreadFilter(page)) {
    for (let i = 0; i < 8; i++) { const n = (await listItems(page)).length; await scrollSlowly(page, '.conversation-list, [class*="conversation-list"]', 'down', 1); if ((await listItems(page)).length === n) break; }
    for (const it of await listItems(page)) if (!ids.some(x => x.id === it.id)) ids.push(it);
  } else {
    // no filter menu: load more of the list and take the items whose button offers "mark as read" (= unread)
    for (let i = 0; i < 10; i++) { const n = (await listItems(page)).length; await scrollSlowly(page, '.conversation-list, [class*="conversation-list"], ul', 'down', 1); if ((await listItems(page)).length === n) break; }
    for (const it of await listItems(page)) if (it.unread && !ids.some(x => x.id === it.id)) ids.push(it);
  }
  log.info(`${profile.name} / ${contract.name}: ${ids.length} unread threads to read`);
  for (const it of ids) {
    try {
      await go(page, 'https://www.linkedin.com/sales/inbox/' + it.id, [5000, 8000]);
      const t = await readOpenThread(page);
      const theirs = t.events.filter(e => !/^you$/i.test(e.sender));
      const lastMine = t.events.map(e => /^you$/i.test(e.sender)).lastIndexOf(true);
      const reply = t.events.slice(lastMine + 1).filter(e => !/^you$/i.test(e.sender)).map(e => e.text).join('\n') || (theirs[theirs.length - 1] || {}).text || it.snippet;
      results.replies.push({ account: profile.name, account_id: profile.id, license: contract.name, prospect: t.name || it.name, headline: t.headline, lead_id: t.leadId, sales_nav_thread: 'https://www.linkedin.com/sales/inbox/' + it.id, reply, reply_time: `${(theirs[theirs.length - 1] || {}).day || ''} ${(theirs[theirs.length - 1] || {}).time || it.time}`.trim(), conversation: t.events, read_at: new Date().toISOString() });
      res.read++; save();
      if (await markUnread(page, it.id)) res.remarked++; else res.errors.push(`could not re-mark ${it.name}`);
      log.info(`  read ${t.name || it.name}: "${reply.slice(0, 80)}"`);
    } catch (e) { if (e instanceof SecurityStop) throw e; res.errors.push(`${it.name}: ${e.message}`); }
    await sleepRange([6, 14], log, 'between threads');
  }
  await go(page, 'https://www.linkedin.com/sales/home');
  res.unread_after = await unreadBadge(page);
  return res;
}

(async () => {
  const all = (await morelogin.listProfiles()).filter(p => p.group === group && (!only || only.some(o => p.name.toLowerCase().startsWith(o))));
  console.log(`${all.length} profiles in "${group}"`);
  for (const p of all) {
    if (results.profiles[p.name] && results.profiles[p.name].done) { console.log(`skip ${p.name} (done earlier)`); continue; }
    const rec = results.profiles[p.name] = { id: p.id, status: '', contracts: [] };
    let b;
    try {
      b = await connect(p.id);
      const contracts = await listContracts(b.page);
      for (const c of contracts) {
        try { await chooseContract(b.page, c); rec.contracts.push(await doContract(b.page, p, c)); }
        catch (e) { if (e instanceof SecurityStop || e instanceof NoSalesNav) throw e; rec.contracts.push({ contract: c.name, errors: [e.message] }); }
        save(); await sleepRange([8, 15], log, 'between contracts');
      }
      rec.status = 'ok'; rec.done = true;
    } catch (e) {
      rec.status = e instanceof NoSalesNav ? 'no Sales Navigator on this account' : /locked/i.test(e.message) ? 'profile locked in MoreLogin (open elsewhere)' : e instanceof SecurityStop ? `needs a human: ${e.message}` : `error: ${e.message.slice(0, 150)}`;
      rec.done = true;
    } finally { if (b) await b.close().catch(() => {}); }
    save();
    console.log(`${p.name}: ${rec.status} | ${rec.contracts.map(c => `${c.contract}: ${c.read || 0}/${c.unread ?? '?'} read, ${c.remarked || 0} re-marked unread${c.unread_after !== undefined ? `, badge after ${c.unread_after}` : ''}${(c.errors || []).length ? ' ERR ' + c.errors.join('; ') : ''}`).join(' | ')}`);
    await sleepRange([20, 40], log, 'between profiles');
  }
  console.log('saved', OUT, results.replies.length, 'replies');
})().catch(e => { console.error('fatal', e); process.exit(1); });
