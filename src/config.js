const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

// minimal .env loader (no dependency)
const envPath = path.join(ROOT, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
cfg.ROOT = ROOT;
cfg.MORELOGIN_API = process.env.MORELOGIN_API || cfg.MORELOGIN_API;
cfg.DRY_RUN = process.env.DRY_RUN === '1';
// headless (no windows on screen) unless config.json says false or MORELOGIN_HEADLESS=0
cfg.HEADLESS = process.env.MORELOGIN_HEADLESS ? process.env.MORELOGIN_HEADLESS === '1' : cfg.HEADLESS !== false;
cfg.AI_MODEL = process.env.AI_MODEL || cfg.AI_MODEL;
module.exports = cfg;
