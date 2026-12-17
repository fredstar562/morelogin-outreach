const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const dir = path.join(cfg.ROOT, 'log');
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const file = path.join(dir, `run-${stamp}.log`);

function line(level, msg, extra) {
  const t = new Date().toISOString();
  let s = `${t} [${level}] ${msg}`;
  if (extra !== undefined) s += ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra));
  fs.appendFileSync(file, s + '\n');
  if (level !== 'DEBUG') console.log(s);
}
module.exports = {
  file,
  info: (m, e) => line('INFO', m, e),
  warn: (m, e) => line('WARN', m, e),
  error: (m, e) => line('ERROR', m, e),
  debug: (m, e) => line('DEBUG', m, e),
  decision: (m, e) => line('DECISION', m, e),
  sent: (m, e) => line('SENT', m, e),
};
