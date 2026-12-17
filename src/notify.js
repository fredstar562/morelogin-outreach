// Reply notifications: macOS banner + replies.md always; Slack / Telegram / ntfy when configured in .env.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const cfg = require('./config');
const log = require('./log');

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

async function notify(title, body, { url } = {}) {
  const tasks = [];
  if (process.platform === 'darwin') tasks.push(new Promise(r => execFile('osascript', ['-e', `display notification "${esc(body.slice(0, 220))}" with title "${esc(title)}" sound name "Glass"`], () => r())));
  if (process.env.SLACK_WEBHOOK_URL) tasks.push(post(process.env.SLACK_WEBHOOK_URL, { text: `*${title}*\n${body}${url ? `\n${url}` : ''}` }));
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) tasks.push(post(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, { chat_id: process.env.TELEGRAM_CHAT_ID, text: `${title}\n\n${body}${url ? `\n${url}` : ''}`, disable_web_page_preview: true }));
  if (process.env.NTFY_TOPIC) tasks.push(fetch(`https://ntfy.sh/${encodeURIComponent(process.env.NTFY_TOPIC)}`, { method: 'POST', headers: { Title: title.replace(/[^\x20-\x7e]/g, ''), ...(url ? { Click: url } : {}) }, body }).catch(e => log.warn('ntfy failed ' + e.message)));
  fs.appendFileSync(path.join(cfg.ROOT, 'replies.md'), `\n## ${new Date().toISOString().slice(0, 16).replace('T', ' ')} ${title}\n${body}${url ? `\n${url}` : ''}\n`);
  await Promise.all(tasks);
  log.info('NOTIFIED ' + title);
}
const post = (u, json) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) }).then(r => { if (!r.ok) log.warn(`notify ${new URL(u).host} -> HTTP ${r.status}`); }).catch(e => log.warn('notify failed ' + e.message));

module.exports = { notify };
