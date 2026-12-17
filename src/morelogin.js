// MoreLogin Local API client. The desktop app serves it on 127.0.0.1:40000 while you are logged in (401 when logged out).
// Every call is a POST with a JSON body and returns { code: 0, data } on success.
const cfg = require('./config');
const log = require('./log');
const { sleep } = require('./util');

async function api(path, body) {
  let res;
  try { res = await fetch(cfg.MORELOGIN_API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }); }
  catch (e) { throw new Error(`MoreLogin is not reachable at ${cfg.MORELOGIN_API} (is the app open and logged in?)`); }
  if (res.status === 401) throw new Error('MoreLogin Local API returned 401: log in to the MoreLogin app');
  const json = await res.json().catch(() => ({}));
  if (json.code !== 0) throw new Error(`MoreLogin ${path} failed: ${JSON.stringify(json).slice(0, 300)}`);
  return json.data;
}

// All profiles: [{ id, name, group, status }]
async function listProfiles() {
  const out = [];
  for (let pageNo = 1; pageNo < 50; pageNo++) {
    const d = await api('/api/env/page', { pageNo, pageSize: 100 });
    for (const e of d.dataList || []) out.push({ id: String(e.id), name: e.envName, group: e.groupName || '', remark: e.envRemark || '' });
    if ((d.dataList || []).length < 100) break;
  }
  return out;
}

// Accepts a profile id or an exact name (falls back to a unique prefix match).
async function resolveProfile(ref) {
  const all = await listProfiles();
  const hit = all.find(p => p.id === String(ref)) || all.find(p => p.name === ref) || (() => { const m = all.filter(p => p.name.toLowerCase().startsWith(String(ref).toLowerCase())); return m.length === 1 ? m[0] : null; })();
  if (!hit) throw new Error(`MoreLogin profile "${ref}" not found (run: npm run profiles)`);
  return hit;
}

const status = envId => api('/api/env/status', { envId });

// Returns the CDP debug port for a profile, starting it if needed.
async function open(envId) {
  const st = await status(envId);
  if (st.localStatus === 'running' && st.debugPort && await portAlive(st.debugPort)) return { debugPort: st.debugPort, started: false };
  log.info('starting MoreLogin profile', envId);
  const started = await api('/api/env/start', { envId, ...(cfg.HEADLESS ? { isHeadless: true } : {}) }); // headless: no window on screen
  let port = started && started.debugPort;
  for (let i = 0; i < 40 && !port; i++) { await sleep(2000); const s = await status(envId); if (s.localStatus === 'running' && s.debugPort) port = s.debugPort; }
  if (!port) throw new Error('profile started but no debugPort reported');
  await sleep(5000);
  return { debugPort: port, started: true };
}
// MoreLogin sometimes reports a stale debugPort for a stopped profile: only trust a port that answers.
const portAlive = port => fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok).catch(() => false);
const close = envId => api('/api/env/close', { envId });

module.exports = { api, listProfiles, resolveProfile, status, open, close };
