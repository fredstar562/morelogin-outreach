// Attaches to a running MoreLogin profile over CDP in its own minimised window, so it never steals focus
// and never touches the tabs you have open in that profile.
const { chromium } = require('playwright-core');
const log = require('./log');
const morelogin = require('./morelogin');
const { sleep, rand } = require('./util');

class SecurityStop extends Error { constructor(m) { super(m); this.name = 'SecurityStop'; } }

const SECURITY_URL = /\/(checkpoint|login|uas\/login|authwall|signup|challenge)\b|captcha/i;
const SECURITY_TEXT = /let'?s do a quick security check|verify (?:you'?re|that you are) (?:a )?human|enter the code|security verification|unusual activity|we'?ve restricted|your account has been restricted|sign in to linkedin|join linkedin|recaptcha challenge/i;

async function connect(envId) {
  const { debugPort, started } = await morelogin.open(envId);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`, { timeout: 30000 });
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('no browser context on the profile');
  const before = new Set(ctx.pages());
  const cdp = await browser.newBrowserCDPSession();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true, width: 1280, height: 900 });
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }).catch(() => {});
  let page;
  for (let i = 0; i < 100 && !page; i++) { await sleep(150); page = ctx.pages().find(p => !before.has(p)); }
  if (!page) throw new Error('could not attach to the new tab');
  page.setDefaultTimeout(30000);
  // Chrome freezes background tabs after a while (scripts then never return). Keep ours active and "focused"
  // without raising any window.
  const ps = await ctx.newCDPSession(page);
  await ps.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  await ps.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // "Leave this page?" prompts (e.g. after closing the Sales Nav composer) block every script on the page until
  // answered, so accept those; dismiss any other dialog.
  page.on('dialog', d => (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}));
  log.info('attached to profile', { envId, debugPort });
  const close = async () => {
    try { await cdp.send('Target.closeTarget', { targetId }); } catch {}
    try { await browser.close(); } catch {} // only disconnects from a CDP-attached browser
    if (started) await morelogin.close(envId).catch(() => {}); // leave profiles you had open yourself alone
  };
  return { page, close };
}

async function securityCheck(page) {
  const url = page.url();
  if (SECURITY_URL.test(url)) throw new SecurityStop(`security/login page: ${url}`);
  const text = await page.evaluate(() => (document.body && document.body.innerText || '').slice(0, 4000)).catch(() => '');
  if (SECURITY_TEXT.test(text)) throw new SecurityStop(`security prompt on ${url}`);
  const challenge = await page.evaluate(() => !!document.querySelector('#captcha-internal, .challenge-dialog, form#captcha-challenge')).catch(() => false);
  if (challenge) throw new SecurityStop(`captcha on ${url}`);
}

async function goto(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(rand(3500, 6500));
  await securityCheck(page);
}

// Human-paced typing: per-key random delays, longer after punctuation, Shift+Enter for new lines. Never pastes.
async function humanType(page, locator, text) {
  await locator.click({ timeout: 15000 });
  await sleep(rand(600, 1400));
  for (const chunk of text.split(/(\s+)/)) {
    for (const ch of chunk) {
      if (ch === '\n') { await page.keyboard.press('Shift+Enter'); await sleep(rand(250, 600)); continue; }
      await page.keyboard.type(ch, { delay: 0 });
      await sleep(rand(55, 170) + (/[.,!?;:]/.test(ch) ? rand(200, 550) : 0));
    }
    if (Math.random() < 0.06) await sleep(rand(500, 1500));
  }
  await sleep(rand(800, 2000));
}

async function scrollSlowly(page, selector, direction = 'up', rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    const changed = await page.evaluate(({ selector, direction }) => {
      const el = selector ? document.querySelector(selector) : document.scrollingElement; if (!el) return false;
      const before = el.scrollTop; el.scrollTop = direction === 'up' ? 0 : el.scrollHeight; return el.scrollTop !== before;
    }, { selector, direction }).catch(() => false);
    await sleep(rand(1500, 3000));
    if (!changed) break;
  }
}

module.exports = { connect, securityCheck, goto, humanType, scrollSlowly, SecurityStop };
