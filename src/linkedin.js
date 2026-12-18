// Everything that touches linkedin.com. Selectors lean on aria-labels and stable msg-* classes, scoped to the
// profile's top card so buttons in "People also viewed" are never clicked.
const cfg = require('./config');
const log = require('./log');
const { goto, humanType, securityCheck, scrollSlowly, SecurityStop } = require('./browser');
const { sleep, rand, sleepRange, norm, slugOf } = require('./util');

class LimitStop extends Error { constructor(m) { super(m); this.name = 'LimitStop'; } }
const LIMIT_TEXT = /weekly invitation limit|reached the (weekly )?limit|too many (pending )?invitations|you'?re out of invitations/i;

// Signed in = the li_at session cookie exists and /feed/ doesn't bounce to a login page.
async function checkLoggedIn(page) {
  await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(rand(3500, 6000));
  const cookies = await page.context().cookies('https://www.linkedin.com').catch(() => []);
  if (!cookies.some(c => c.name === 'li_at') || /\/login|authwall|signup/.test(page.url())) throw new SecurityStop('LinkedIn is logged out on this profile (sign in by hand)');
  await securityCheck(page);
  return { name: '' };
}

const nameFromTitle = t => String(t || '').replace(/^\(\d+\)\s*/, '').replace(/\s*\|\s*LinkedIn.*$/i, '').trim();
const esc = s => s.replace(/["\\]/g, '\\$&');

// Reads the top card of a profile: { name, degree, headline, urn, actions: {connect, more, pending, message, follow} }.
// LinkedIn's 2026 profile has no h1 and hashed class names, so everything is keyed on the person's name
// (from the page title) and their own member/profile URN.
async function profileState(page, lead) {
  await goto(page, lead.profile_url);
  if (/\/in\/unavailable/.test(page.url())) return { name: '', degree: null, actions: {}, unavailable: true };
  await page.waitForFunction(() => /\|\s*LinkedIn/i.test(document.title) && document.body.innerText.length > 500, null, { timeout: 30000 }).catch(() => {});
  await sleep(rand(1500, 3500));
  return page.evaluate(() => {
    const name = document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*\|\s*LinkedIn.*$/i, '').trim();
    const html = document.documentElement.innerHTML;
    const sn = document.querySelector('a[href*="/sales/people/ACoA"]'); // "View in Sales Navigator" carries the person's own id
    const urn = (sn && (sn.getAttribute('href').match(/people\/(ACoA[A-Za-z0-9_-]+)/) || [])[1]) || (html.match(/urn:li:fsd_profile:(ACoA[A-Za-z0-9_-]+)/) || [])[1] || '';
    const text = document.body.innerText.replace(/\u00a0/g, ' ');
    const at = text.indexOf(name);
    const top = at >= 0 ? text.slice(at, at + 1500) : text.slice(0, 2500);
    const label = (re) => Array.from(document.querySelectorAll('main button, main a, button, a')).some(b => re.test(b.getAttribute('aria-label') || ''));
    const nm = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lines = top.split('\n').map(s => s.trim()).filter(Boolean);
    const degree = (top.match(/·\s*(1st|2nd|3rd\+?)/) || [])[1] || null;
    return {
      name, urn, degree,
      headline: lines.find((l, i) => i > 0 && l !== name && !/^·/.test(l)) || '',
      actions: {
        connect: label(new RegExp(`^Invite ${nm} to connect$`, 'i')),
        pending: degree !== '1st' && (label(new RegExp(`^Pending.*${nm}|withdraw.*${nm}`, 'i')) || /\nPending\n/.test(top)),
        message: !!(urn && document.querySelector(`a[href*="/messaging/compose/"][href*="${urn}"]`)) || label(new RegExp(`^Message ${nm}`, 'i')),
        more: !!document.querySelector('main button[aria-label="More"], main button[aria-label="More actions"]'),
        follow: label(new RegExp(`^Follow ${nm}`, 'i')),
      },
    };
  });
}

async function clickConnect(page, name) {
  const direct = page.locator(`[aria-label="Invite ${esc(name)} to connect"]`).first();
  if (await direct.count() && await direct.isVisible().catch(() => false)) { await direct.click(); return true; }
  // Connect hidden under "More" on profiles that lead with Follow
  const mores = page.locator('main button[aria-label="More"], main button[aria-label="More actions"]');
  for (let i = 0; i < Math.min(await mores.count(), 2); i++) {
    const more = mores.nth(i);
    if (!(await more.isVisible().catch(() => false))) continue;
    await more.click(); await sleep(rand(800, 1600));
    const item = page.locator(`[aria-label="Invite ${esc(name)} to connect"]:visible, [role="menu"] :text-is("Connect"):visible`).first();
    if (await item.count()) { await item.click(); return true; }
    await page.keyboard.press('Escape'); await sleep(rand(400, 900));
  }
  return false;
}

// Sends a connection request (with note when given). Returns { ok, reason, noteSent }.
async function sendInvite(page, lead, note) {
  const st = await profileState(page, lead);
  if (st.degree === '1st') return { ok: false, reason: 'already connected', connected: true };
  if (st.actions.pending) return { ok: false, reason: 'invite already pending', pending: true };
  if (cfg.DRY_RUN) return { ok: true, reason: 'dry run', noteSent: !!note };
  if (!(await clickConnect(page, st.name))) return { ok: false, reason: 'no Connect button on the profile' };
  const modal = page.locator('div[role="dialog"]').last();
  const opened = await modal.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);
  if (!opened) { // some layouts send straight away without a dialog: confirm it went pending
    await sleep(rand(2000, 3500));
    const body = await page.evaluate(() => document.body.innerText.slice(0, 6000)).catch(() => '');
    if (LIMIT_TEXT.test(body)) throw new LimitStop('LinkedIn weekly invitation limit reached');
    const again = await profileState(page, lead);
    return again.actions.pending ? { ok: true, noteSent: false } : { ok: false, reason: 'clicked Connect but no dialog and not pending' };
  }
  await sleep(rand(1000, 2000));
  const mtext = await modal.innerText().catch(() => '');
  if (LIMIT_TEXT.test(mtext)) throw new LimitStop('LinkedIn weekly invitation limit reached');
  if (/how do you know|enter (their|her|his) email|email address to connect/i.test(mtext)) { await closeDialog(page); return { ok: false, reason: 'LinkedIn asks for their email to connect' }; }
  let noteSent = false;
  if (note) {
    const add = modal.locator('button[aria-label="Add a note"]').first();
    if (await add.count()) {
      await add.click(); await sleep(rand(800, 1500));
      const box = page.locator('div[role="dialog"] textarea[name="message"], div[role="dialog"] #custom-message').first();
      if (await box.count() && await box.isVisible().catch(() => false)) { await humanType(page, box, note); noteSent = true; }
      else log.warn(`${lead.name}: note box not offered (free-plan note limit?), sending without a note`);
    }
  }
  const send = page.locator('div[role="dialog"] button[aria-label="Send invitation"], div[role="dialog"] button[aria-label="Send now"], div[role="dialog"] button[aria-label="Send without a note"], div[role="dialog"] button:has-text("Send")').first();
  await send.waitFor({ state: 'visible', timeout: 10000 });
  if (await send.isDisabled()) { await closeDialog(page); return { ok: false, reason: 'Send button disabled' }; }
  await sleep(rand(700, 1500));
  await send.click();
  await sleep(rand(2500, 4500));
  const after = await page.evaluate(() => document.body.innerText.slice(0, 5000)).catch(() => '');
  if (LIMIT_TEXT.test(after)) throw new LimitStop('LinkedIn weekly invitation limit reached');
  await securityCheck(page);
  return { ok: true, noteSent };
}

async function closeDialog(page) {
  const x = page.locator('div[role="dialog"] button[aria-label="Dismiss"]').first();
  if (await x.count()) await x.click().catch(() => {}); else await page.keyboard.press('Escape');
  await sleep(rand(500, 1000));
}

// Reads the open conversation (full page thread or overlay bubble). Messages without the --other class are ours.
async function readConversation(page, scope) {
  return page.evaluate(sel => {
    const root = sel ? document.querySelector(sel) : document;
    if (!root) return [];
    const out = [];
    for (const n of root.querySelectorAll('.msg-s-event-listitem')) {
      const body = n.querySelector('.msg-s-event-listitem__body');
      const text = body ? body.innerText.replace(/ /g, ' ').trim() : '';
      if (!text) continue;
      out.push({ fromMe: !n.classList.contains('msg-s-event-listitem--other'), text });
    }
    return out;
  }, scope || null);
}

// Messages a 1st-degree connection from their profile. Returns { ok, reason, replied, thread }.
async function sendMessage(page, lead, text) {
  const st = await profileState(page, lead);
  if (!st.actions.message) return { ok: false, reason: 'no Message button (not connected?)', notConnected: true };
  if (st.degree && st.degree !== '1st') return { ok: false, reason: `not connected yet (${st.degree})`, notConnected: true };
  const msgBtn = st.urn ? page.locator(`a[href*="/messaging/compose/"][href*="${st.urn}"]`).first() : page.locator(`[aria-label^="Message ${esc(st.name)}"]`).first();
  await msgBtn.click();
  await sleep(rand(2500, 4000));
  await securityCheck(page);
  const bubble = '.msg-overlay-conversation-bubble--is-active, .msg-overlay-conversation-bubble:last-of-type';
  const inBubble = await page.locator(bubble).count() > 0 && !/\/messaging\//.test(page.url());
  const scope = inBubble ? bubble : null;
  const box = page.locator(`${scope ? scope + ' ' : ''}.msg-form__contenteditable`).last();
  await box.waitFor({ state: 'visible', timeout: 20000 });
  await scrollSlowly(page, scope ? `${bubble.split(',')[0]} .msg-s-message-list` : '.msg-s-message-list', 'up', 2);
  const thread = await readConversation(page, scope);
  const last = thread[thread.length - 1];
  if (last && !last.fromMe) { await closeBubble(page); return { ok: false, reason: 'they already replied', replied: true, thread }; }
  if (last && last.fromMe && norm(last.text) === norm(text)) { await closeBubble(page); return { ok: false, reason: 'identical message already sent' }; }
  if (cfg.DRY_RUN) { await closeBubble(page); return { ok: true, reason: 'dry run', thread }; }
  await humanType(page, box, text);
  const send = page.locator(`${scope ? scope + ' ' : ''}button.msg-form__send-button`).last();
  await send.waitFor({ state: 'visible', timeout: 10000 });
  if (await send.isDisabled()) { await closeBubble(page); return { ok: false, reason: 'send button disabled after typing' }; }
  await sleep(rand(700, 1500));
  await send.click();
  await sleep(rand(3000, 5000));
  await securityCheck(page);
  const after = await readConversation(page, scope);
  const landed = after.slice(-3).some(m => m.fromMe && norm(m.text).startsWith(norm(text).slice(0, 40)));
  await closeBubble(page);
  return { ok: true, verified: landed, thread: after };
}

async function closeBubble(page) {
  const x = page.locator('.msg-overlay-conversation-bubble button[aria-label^="Close your"], .msg-overlay-bubble-header__controls button:has(svg[data-test-icon="close-small"])').first();
  if (await x.count()) await x.click().catch(() => {});
  await sleep(rand(600, 1200));
}

// Unread conversations in linkedin.com/messaging. Opening one marks it read on LinkedIn.
const INBOX = 'https://www.linkedin.com/messaging/?filter=unread';
async function unreadThreads(page, max = 30) {
  await goto(page, INBOX);
  await page.waitForSelector('li.msg-conversation-listitem, .msg-conversations-container', { timeout: 30000 }).catch(() => {});
  await sleep(rand(1500, 3000));
  const items = await page.evaluate(() => Array.from(document.querySelectorAll('li.msg-conversation-listitem')).map(li => ({
    name: ((li.querySelector('.msg-conversation-listitem__participant-names') || {}).innerText || '').replace(/\s+/g, ' ').trim(),
    snippet: ((li.querySelector('.msg-conversation-card__message-snippet-body, .msg-conversation-card__message-snippet') || {}).innerText || '').replace(/\s+/g, ' ').trim(),
    unread: !!li.querySelector('.msg-conversation-card__convo-item-container--unread, .notification-badge--show, .msg-conversation-card__unread-count'),
  })).filter(x => x.name));
  return items.slice(0, max);
}
async function openThread(page, name) {
  const item = page.locator('li.msg-conversation-listitem').filter({ has: page.locator('.msg-conversation-listitem__participant-names', { hasText: name }) }).first();
  if (!(await item.count())) return null;
  await item.locator('.msg-conversation-listitem__link, a').first().click({ timeout: 15000 });
  await page.waitForURL(/\/messaging\/thread\//, { timeout: 20000 }).catch(() => {});
  await sleep(rand(2500, 4500));
  await securityCheck(page);
  await scrollSlowly(page, '.msg-s-message-list', 'up', 2);
  const profileHref = await page.evaluate(() => { const a = document.querySelector('.msg-thread__link-to-profile, .msg-entity-lockup a[href*="/in/"]'); return a ? a.href : ''; });
  return { url: page.url().split('?')[0], slug: slugOf(profileHref), messages: await readConversation(page, null) };
}
async function replyInOpenThread(page, text) {
  if (cfg.DRY_RUN) return { ok: true, reason: 'dry run' };
  const box = page.locator('.msg-form__contenteditable').last();
  await box.waitFor({ state: 'visible', timeout: 20000 });
  await humanType(page, box, text);
  const send = page.locator('button.msg-form__send-button').last();
  if (await send.isDisabled()) return { ok: false, reason: 'send button disabled' };
  await sleep(rand(700, 1500)); await send.click(); await sleep(rand(3000, 5000));
  await securityCheck(page);
  return { ok: true };
}

// Recently added connections (newest first): set of profile slugs. One page load covers many accepted invites.
async function recentConnections(page) {
  await goto(page, 'https://www.linkedin.com/mynetwork/invite-connect/connections/');
  await sleep(rand(2000, 3500));
  await scrollSlowly(page, null, 'down', 3);
  const hrefs = await page.evaluate(() => Array.from(document.querySelectorAll('main a[href*="/in/"]')).map(a => a.href));
  return new Set(hrefs.map(slugOf).filter(Boolean));
}

// Sent invitations still pending (LinkedIn starts refusing new ones somewhere past ~1000).
async function pendingInvites(page) {
  await goto(page, 'https://www.linkedin.com/mynetwork/invitation-manager/sent/');
  const t = await page.evaluate(() => document.body.innerText).catch(() => '');
  const m = t.match(/People\s*\(?([\d,]+)\)?/);
  return m ? +m[1].replace(/,/g, '') : null;
}

// A short, ordinary look at the feed before working, like a person opening LinkedIn.
async function browseFeed(page, seconds = [25, 70]) {
  if (!/\/feed\//.test(page.url())) await goto(page, 'https://www.linkedin.com/feed/');
  const end = Date.now() + rand(...seconds) * 1000;
  while (Date.now() < end) {
    // scroll from inside the page: Playwright's mouse.wheel waits for an animation frame, which never comes in a background headless tab
    await page.evaluate(dy => window.scrollBy({ top: dy, behavior: 'smooth' }), Math.round(rand(250, 700))).catch(() => {});
    await sleep(rand(2500, 7000));
  }
}

module.exports = { pendingInvites, browseFeed, nameFromTitle, LimitStop, checkLoggedIn, profileState, sendInvite, sendMessage, unreadThreads, openThread, replyInOpenThread, recentConnections, sleepRange };
