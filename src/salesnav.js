// Everything on linkedin.com/sales: contracts, InMail credits, the lead page + InMail composer, and the inbox
// (read unread threads, put them back to unread). Verified against Sales Navigator Advanced, Dec 2026.
const cfg = require('./config');
const log = require('./log');
const { securityCheck, scrollSlowly, humanType, SecurityStop } = require('./browser');
const { sleep, rand, sleepRange, norm } = require('./util');

class NoSalesNav extends Error { constructor(m) { super(m || 'no Sales Navigator on this account'); this.name = 'NoSalesNav'; } }

async function go(page, url, wait = [5000, 8000]) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(rand(...wait));
  const u = page.url();
  if (/\/sales\/login|\/uas\/login|\/checkpoint|authwall|linkedin\.com\/login/.test(u)) throw new SecurityStop(`login page: ${u.slice(0, 80)}`);
  if (/premium\/products/.test(u)) throw new NoSalesNav();
  await securityCheck(page);
  return u;
}

// --- contracts -------------------------------------------------------------------------------------------
// A multi-contract seat shows ul.contract-list on /sales/contract-chooser; a single-contract seat redirects home.
async function listContracts(page) {
  const u = await go(page, 'https://www.linkedin.com/sales/contract-chooser', [6000, 9000]);
  if (!/contract-chooser/.test(u)) return [{ name: '', index: -1 }];
  const names = await page.evaluate(() => Array.from(document.querySelectorAll('ul.contract-list > li')).map(li => ((li.querySelector('.contract-name') || {}).innerText || '').trim()));
  return names.map((name, index) => ({ name: name || `contract ${index + 1}`, index }));
}
async function chooseContract(page, c) {
  if (!c || c.index < 0 || !c.name) return;
  await go(page, 'https://www.linkedin.com/sales/contract-chooser', [6000, 9000]);
  const li = page.locator('ul.contract-list > li').filter({ has: page.locator('.contract-name', { hasText: c.name }) }).first();
  if (!(await li.count())) throw new Error(`contract ${c.name} is not on the chooser`);
  await sleep(rand(1000, 2500));
  await li.locator('button.action-select-contract').click();
  await page.waitForURL(u => !/contract-chooser/.test(u.toString()), { timeout: 30000 });
  await sleep(rand(5000, 8000));
  await securityCheck(page);
}

// /sales/settings: "Account type: Sales Navigator Advanced" and "InMail messages: N available."
async function accountInfo(page) {
  await go(page, 'https://www.linkedin.com/sales/settings', [6000, 9000]);
  const t = await page.evaluate(() => document.body.innerText);
  const credits = t.match(/InMail\S*\s+messages\s*\n+\s*(\d+)\s+available/i) || t.match(/(\d+)\s+(?:InMail\s+)?(?:credits?\s+)?available/i);
  const type = t.match(/Account type\s*\n+\s*([^\n]+)/i);
  return { credits: credits ? +credits[1] : null, type: type ? norm(type[1]) : 'Sales Navigator' };
}

// --- lead page + composer -------------------------------------------------------------------------------
// Opens the lead in Sales Nav. Uses lead.sn_url when we have it, otherwise visits the public profile first
// (like a person would) and follows its "View in Sales Navigator" link.
async function openLead(page, lead) {
  if (lead.sn_url) { await go(page, lead.sn_url, [6000, 9000]); }
  else {
    await page.goto(lead.profile_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(rand(4000, 7000)); await securityCheck(page);
    if (/authwall|\/login/.test(page.url())) throw new SecurityStop('LinkedIn session is logged out');
    if (/\/in\/unavailable|404/.test(page.url())) return { ok: false, reason: 'profile not found' };
    await scrollSlowly(page, null, 'down', 1);
    const href = await page.evaluate(() => { const a = document.querySelector('a[href*="/sales/people/"], a[href*="/sales/lead/"]'); return a ? a.getAttribute('href') : ''; });
    if (!href) return { ok: false, reason: 'no "View in Sales Navigator" link on the profile' };
    await go(page, new URL(href, 'https://www.linkedin.com').toString().split('?')[0], [6000, 9000]);
  }
  const url = page.url().split('?')[0];
  const id = (url.match(/\/sales\/lead\/([^,/?]+)/) || [])[1] || '';
  if (!id) return { ok: false, reason: `lead page did not open (${url.slice(0, 80)})` };
  // the lead page renders late: wait for the name / Message button
  await page.waitForSelector('[data-anonymize="person-name"], button[data-anchor-send-inmail]', { timeout: 30000 }).catch(() => {});
  await sleep(rand(1500, 3000));
  const info = await page.evaluate(() => {
    const t = document.body.innerText;
    return { name: (document.querySelector('[data-anonymize="person-name"]') || {}).innerText || '', degree: (t.match(/\b(1st|2nd|3rd)\b/) || [])[1] || '', openProfile: /Open Profile/i.test(t.slice(0, 6000)) };
  });
  return { ok: true, sn_url: url, sn_lead_id: id, ...info, name: norm(info.name) };
}

const FORM = 'form[data-x-conversation-widget="compose-form"]';
// Clicks Message on the open lead page and reads what sending would cost.
// cost: 'credit' (uses an InMail credit), 'free' (Open Profile, connection, or reply in an open thread), 'blocked'
async function openComposer(page) {
  const btn = page.locator('button[data-anchor-send-inmail], main button:has-text("Message")').first();
  if (!(await btn.count())) return { cost: 'blocked', reason: 'no Message button on the lead page' };
  await sleep(rand(800, 2000));
  await btn.click();
  await sleep(rand(3500, 6000));
  await securityCheck(page);
  const st = await page.evaluate(sel => {
    const t = document.body.innerText;
    const form = document.querySelector(sel);
    const m = t.match(/Use (\d+) of (\d+) credits?/i);
    return {
      hasForm: !!form, subject: !!document.querySelector(`${sel} input[aria-label^="Subject"]`), box: !!document.querySelector(`${sel} textarea[name="message"]`),
      credits: m ? +m[2] : null, paid: !!m, free: /Free to Open Profile|free message|Open Profile/i.test(form ? form.innerText : ''),
      noCredits: /(don'?t|do not) have (enough|any) (InMail )?credits|out of InMail credits|0 credits/i.test(t),
      awaiting: /Awaiting reply/i.test(form ? form.closest('section, aside, div').innerText : ''),
      closed: /can.t send a message because the recipient has disabled|not accepting (InMail|messages)|can.t be messaged/i.test(t),
    };
  }, FORM);
  if (st.closed) return { cost: 'blocked', reason: 'they do not accept messages', unreachable: true, ...st };
  if (!st.hasForm || !st.box) return { cost: 'blocked', reason: st.noCredits ? 'no InMail credits left' : 'composer did not open', ...st };
  if (st.noCredits) return { cost: 'blocked', reason: 'no InMail credits left', ...st };
  return { cost: st.paid ? 'credit' : 'free', ...st };
}
async function closeComposer(page) {
  const x = page.locator('button[aria-label^="Close conversation"], button:has-text("Close conversation")').first();
  if (await x.count()) await x.click().catch(() => {});
  await sleep(rand(800, 1500));
  const discard = page.locator('button:has-text("Discard")').first(); // "discard this draft?" when anything was typed
  if (await discard.count() && await discard.isVisible().catch(() => false)) await discard.click().catch(() => {});
}

// Sends an InMail / Sales Nav message on the lead page that is already open.
// allowCredit=false refuses anything that costs a credit. Returns { ok, cost, reason, credits }.
async function sendFromLeadPage(page, { subject, text, allowCredit }) {
  const c = await openComposer(page);
  if (c.cost === 'blocked') { await closeComposer(page); return { ok: false, cost: c.cost, reason: c.reason, unreachable: !!c.unreachable }; }
  if (c.cost === 'credit' && !allowCredit) { await closeComposer(page); return { ok: false, cost: 'credit', reason: 'would use an InMail credit', credits: c.credits }; }
  if (cfg.DRY_RUN) { await closeComposer(page); return { ok: true, cost: c.cost, credits: c.credits, reason: 'dry run' }; }
  if (c.subject) {
    if (!subject) { await closeComposer(page); return { ok: false, cost: c.cost, reason: 'InMail needs a subject' }; }
    await humanType(page, page.locator(`${FORM} input[aria-label^="Subject"]`).first(), subject.slice(0, 200));
  }
  await humanType(page, page.locator(`${FORM} textarea[name="message"]`).first(), text);
  const send = page.locator(`${FORM} button:has-text("Send")`).last();
  await send.waitFor({ state: 'visible', timeout: 10000 });
  if (await send.isDisabled()) { await closeComposer(page); return { ok: false, cost: c.cost, reason: 'Send button disabled after typing' }; }
  await sleep(rand(800, 1800));
  await send.click();
  await sleep(rand(4000, 6500));
  await securityCheck(page);
  const after = await page.evaluate(() => document.body.innerText);
  const landed = after.includes(norm(text).slice(0, 40));
  return { ok: true, cost: c.cost, credits: c.credits != null && c.cost === 'credit' ? c.credits - 1 : c.credits, verified: landed };
}

// --- inbox ---------------------------------------------------------------------------------------------
const unreadBadge = async page => { const t = await page.evaluate(() => (document.querySelector('a[href*="/sales/inbox"]') || {}).innerText || '').catch(() => ''); const m = t.match(/(\d+)\s+new message/); return m ? +m[1] : 0; };

async function applyUnreadFilter(page) {
  const btn = page.locator('button', { hasText: /All messages/ }).first();
  if (!(await btn.count())) return false;
  await btn.click({ timeout: 10000 }); await sleep(rand(1200, 2200));
  const unread = page.locator('[role="menuitem"], [role="option"], .artdeco-dropdown__content button, .artdeco-dropdown__content li, li button').filter({ hasText: /^Unread/ }).first();
  if (!(await unread.count())) { await page.keyboard.press('Escape').catch(() => {}); return false; }
  await unread.click({ timeout: 10000 }); await sleep(rand(3000, 5000));
  return true;
}
const listItems = page => page.evaluate(() => Array.from(document.querySelectorAll('li.conversation-list-item')).map(li => ({
  id: li.getAttribute('data-x-conversation-list-item'), name: ((li.querySelector('.artdeco-entity-lockup__title') || {}).innerText || '').trim(),
  snippet: ((li.querySelector('.artdeco-entity-lockup__subtitle') || {}).innerText || '').trim(), time: ((li.querySelector('time') || {}).innerText || '').trim(),
  unread: !!li.querySelector('button[data-control-name="mark_read"]'),
})).filter(x => x.id));

async function readOpenThread(page) {
  await page.waitForSelector('article', { timeout: 20000 }).catch(() => {});
  await scrollSlowly(page, '[class*="message-list"], .inbox-content section', 'up', 2);
  return page.evaluate(() => {
    const txt = e => (e ? e.innerText : '').replace(/ /g, ' ').trim();
    const lead = document.querySelector('a[href*="/sales/lead/"]');
    const body = document.body.innerText;
    let name = '', headline = '';
    const m = body.match(/beginning of your conversation with ([^\n]+)\n([^\n]+)\n([^\n]+)/);
    if (m) { name = m[1].trim(); headline = m[2].trim() !== name ? m[2].trim() : m[3].trim(); }
    if (!name && lead) name = txt(lead).split('\n')[0].replace(/·.*$/, '').trim();
    const events = []; let heading = '';
    for (const n of document.querySelectorAll('.message-item__date-boundary, article')) {
      if (n.classList.contains('message-item__date-boundary')) { heading = txt(n); continue; }
      if (n.querySelector('article') || n.classList.contains('inbox-content')) continue;
      const lines = txt(n).split('\n').map(s => s.trim()).filter(Boolean);
      const ti = lines.findIndex(l => /\d{1,2}:\d{2}\s?[AP]M$/i.test(l));
      if (ti < 0) continue;
      const head = lines[ti].match(/^(.*?)\s*(\d{1,2}:\d{2}\s?[AP]M)$/i);
      const rest = lines.slice(ti + 1).filter(l => !/^Awaiting reply from$/i.test(l) && l !== name && !/^(Free to Open Profile|New InMail|Attach a file|Add Smart Link|Send|InMail|Seen|Accepted your InMail|Declined your InMail)$/i.test(l));
      if (!rest.length) continue;
      events.push({ day: heading, time: head ? head[2] : lines[ti], sender: head ? head[1].trim() : lines[Math.max(0, ti - 1)], text: rest.join('\n') });
    }
    const leadId = lead ? (lead.getAttribute('href').match(/\/sales\/lead\/([^,/?]+)/) || [])[1] : '';
    return { name, headline, leadId, events };
  });
}

async function markUnread(page, id) {
  const item = page.locator(`li[data-x-conversation-list-item="${id}"]`);
  if (!(await item.count())) return false;
  await item.hover().catch(() => {}); await sleep(rand(500, 1200));
  const btn = item.locator('button[data-control-name="mark_unread"]');
  if (!(await btn.count())) return !!(await item.locator('button[data-control-name="mark_read"]').count());
  await btn.click({ force: true }); await sleep(rand(1500, 2500));
  return !!(await item.locator('button[data-control-name="mark_read"]').count());
}

// Unread Sales Nav threads on the current contract. Opening /sales/inbox/ auto-opens (and reads) the newest
// thread, so it is included when the badge drops. Returns [{ id, name, snippet, time }].
async function unreadThreads(page) {
  await go(page, 'https://www.linkedin.com/sales/home');
  const before = await unreadBadge(page);
  if (!before) return [];
  await go(page, 'https://www.linkedin.com/sales/inbox/', [7000, 10000]);
  const top = (await listItems(page))[0];
  const ids = [];
  if (top && (await unreadBadge(page)) < before) ids.push(top);
  const filtered = await applyUnreadFilter(page);
  for (let i = 0; i < 8; i++) { const n = (await listItems(page)).length; await scrollSlowly(page, '.conversation-list, [class*="conversation-list"], ul', 'down', 1); if ((await listItems(page)).length === n) break; }
  for (const it of await listItems(page)) if ((filtered || it.unread) && !ids.some(x => x.id === it.id)) ids.push(it);
  return ids;
}

// Opens a thread by id, reads it. The caller re-marks it unread (it is still on the inbox list page).
async function openThread(page, id) {
  await go(page, 'https://www.linkedin.com/sales/inbox/' + id, [5000, 8000]);
  const t = await readOpenThread(page);
  const mine = e => /^you$/i.test(e.sender);
  const lastMine = t.events.map(mine).lastIndexOf(true);
  const newest = t.events.slice(lastMine + 1).filter(e => !mine(e));
  return { ...t, url: 'https://www.linkedin.com/sales/inbox/' + id, reply: newest.map(e => e.text).join('\n'), messages: t.events.map(e => ({ fromMe: mine(e), text: e.text, day: e.day, time: e.time })) };
}

async function replyInOpenThread(page, text) {
  if (cfg.DRY_RUN) return { ok: true, reason: 'dry run' };
  const box = page.locator('textarea[name="message"]').last();
  if (!(await box.count())) return { ok: false, reason: 'no reply box in the thread' };
  await humanType(page, box, text);
  const send = page.locator('button:has-text("Send")').last();
  if (await send.isDisabled()) return { ok: false, reason: 'send button disabled' };
  await sleep(rand(700, 1500)); await send.click(); await sleep(rand(3000, 5000));
  await securityCheck(page);
  return { ok: true };
}

module.exports = { NoSalesNav, go, listContracts, chooseContract, accountInfo, openLead, openComposer, closeComposer, sendFromLeadPage, unreadBadge, unreadThreads, openThread, markUnread, replyInOpenThread, listItems, readOpenThread, applyUnreadFilter, sleepRange };
