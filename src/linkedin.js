// Everything that touches linkedin.com. Selectors lean on aria-labels and stable msg-* classes, scoped to the
// profile's top card so buttons in "People also viewed" are never clicked.
const cfg = require('./config');
const log = require('./log');
const { goto, humanType, securityCheck, scrollSlowly } = require('./browser');
const { sleep, rand, sleepRange, norm, slugOf } = require('./util');

class LimitStop extends Error { constructor(m) { super(m); this.name = 'LimitStop'; } }
const LIMIT_TEXT = /weekly invitation limit|reached the (weekly )?limit|too many (pending )?invitations|you'?re out of invitations/i;

async function checkLoggedIn(page) {
  await goto(page, 'https://www.linkedin.com/feed/');
  const me = await page.evaluate(() => {
    const img = document.querySelector('img.global-nav__me-photo, .global-nav__me img, [data-control-name="identity_welcome_message"]');
    return { nav: !!document.querySelector('#global-nav, header.global-nav, nav[aria-label="Primary Navigation"]'), name: img ? (img.getAttribute('alt') || '') : '' };
  });
  if (!me.nav) throw new Error('LinkedIn feed did not load the signed-in navigation (is this profile logged in to LinkedIn?)');
  return me;
}

// Reads the top card of a profile: { name, degree, headline, location, actions: {connect, more, pending, message, follow} }
async function profileState(page, lead) {
  await goto(page, lead.profile_url);
  await page.waitForSelector('main h1', { timeout: 30000 });
  await sleep(rand(1500, 3500));
  return page.evaluate(() => {
    const h1 = document.querySelector('main h1');
    const top = h1.closest('section') || document.querySelector('main section');
    const text = (top.innerText || '').replace(/ /g, ' ');
    const labels = Array.from(top.querySelectorAll('button, a[role="button"], a[href*="/messaging/compose"], a[href*="/preload/custom-invite"]')).map(b => ({ label: (b.getAttribute('aria-label') || '').trim(), text: (b.innerText || '').trim(), href: b.getAttribute('href') || '' }));
    const has = re => labels.some(l => re.test(l.label) || re.test(l.text));
    const deg = (text.match(/·\s*(1st|2nd|3rd\+?)/) || (top.querySelector('.dist-value') || {}).innerText?.match(/(1st|2nd|3rd\+?)/) || [])[1] || null;
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
    return {
      name: h1.innerText.trim(), degree: deg, headline: lines[lines.indexOf(h1.innerText.trim()) + 1] || '',
      actions: {
        connect: labels.some(l => /^Invite .+ to connect$/i.test(l.label) || /^Connect$/i.test(l.text) || /custom-invite/.test(l.href)),
        pending: has(/^Pending\b|withdraw invitation/i),
        message: labels.some(l => /^Message\b/i.test(l.label) || /^Message$/i.test(l.text) || /messaging\/compose/.test(l.href)),
        more: has(/^More( actions)?$/i),
        follow: has(/^Follow\b/i),
      },
    };
  });
}

const topCard = page => page.locator('main section').filter({ has: page.locator('h1') }).first();

async function clickConnect(page) {
  const top = topCard(page);
  const direct = top.locator('button[aria-label^="Invite"][aria-label$="to connect"], a[href*="/preload/custom-invite"]').first();
  if (await direct.count() && await direct.isVisible().catch(() => false)) { await direct.click(); return true; }
  const plain = top.getByRole('button', { name: /^Connect$/ }).first();
  if (await plain.count() && await plain.isVisible().catch(() => false)) { await plain.click(); return true; }
  const more = top.locator('button[aria-label="More actions"], button[aria-label="More"]').first();
  if (!(await more.count())) return false;
  await more.click(); await sleep(rand(800, 1600));
  const item = page.locator('.artdeco-dropdown__content--is-open [aria-label^="Invite"][aria-label$="to connect"], [role="menu"] [aria-label^="Invite"][aria-label$="to connect"], .artdeco-dropdown__content--is-open div[role="button"]:has-text("Connect")').first();
  if (!(await item.count())) { await page.keyboard.press('Escape'); return false; }
  await item.click();
  return true;
}

// Sends a connection request (with note when given). Returns { ok, reason, noteSent }.
async function sendInvite(page, lead, note) {
  const st = await profileState(page, lead);
  if (st.degree === '1st') return { ok: false, reason: 'already connected', connected: true };
  if (st.actions.pending) return { ok: false, reason: 'invite already pending', pending: true };
  if (cfg.DRY_RUN) return { ok: true, reason: 'dry run', noteSent: !!note };
  if (!(await clickConnect(page))) return { ok: false, reason: 'no Connect button on the profile' };
  const modal = page.locator('div[role="dialog"]').last();
  await modal.waitFor({ state: 'visible', timeout: 15000 });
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
  await topCard(page).locator('button[aria-label^="Message"], a[href*="/messaging/compose"]').first().click();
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

module.exports = { LimitStop, checkLoggedIn, profileState, sendInvite, sendMessage, unreadThreads, openThread, replyInOpenThread, recentConnections, sleepRange };
