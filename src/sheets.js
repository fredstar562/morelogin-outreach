// Google Sheets over REST with a service account (no dependency: the JWT is signed with node:crypto).
// Setup: GOOGLE_SERVICE_ACCOUNT_FILE=/path/key.json in .env, and share each sheet (or a Shared Drive folder,
// GOOGLE_DRIVE_FOLDER_ID) with the service account's email as Editor.
const fs = require('fs');
const crypto = require('crypto');

let cached = null;
function key() {
  const f = process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
  if (!f || !fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
const enabled = () => !!key();
const serviceEmail = () => (key() || {}).client_email || '';

async function token() {
  if (cached && cached.exp > Date.now() + 60e3) return cached.token;
  const k = key(); if (!k) throw new Error('GOOGLE_SERVICE_ACCOUNT_FILE is not set');
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: k.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = crypto.createSign('RSA-SHA256').update(body).sign(k.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${body}.${sig}` });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google auth failed: ' + JSON.stringify(j).slice(0, 200));
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached.token;
}

async function call(method, url, body) {
  const r = await fetch(url, { method, headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google ${method} ${url.split('?')[0].slice(-60)} -> ${r.status} ${JSON.stringify(j.error || j).slice(0, 200)}`);
  return j;
}
const S = id => `https://sheets.googleapis.com/v4/spreadsheets/${id}`;
const q = tab => encodeURIComponent(`'${tab.replace(/'/g, "''")}'`);

const meta = id => call('GET', `${S(id)}?fields=properties.title,sheets.properties`);
async function ensureTabs(id, tabs) {
  const m = await meta(id);
  const have = new Map(m.sheets.map(s => [s.properties.title, s.properties.sheetId]));
  const reqs = tabs.filter(t => !have.has(t)).map(title => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } }));
  if (reqs.length) await call('POST', `${S(id)}:batchUpdate`, { requests: reqs });
  // drop the default empty "Sheet1" once real tabs exist
  if (have.has('Sheet1') && !tabs.includes('Sheet1')) await call('POST', `${S(id)}:batchUpdate`, { requests: [{ deleteSheet: { sheetId: have.get('Sheet1') } }] }).catch(() => {});
}
async function read(id, tab) {
  const j = await call('GET', `${S(id)}/values/${q(tab)}?valueRenderOption=FORMATTED_VALUE`);
  return j.values || [];
}
const col = n => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
// Replaces the tab's contents with rows (first row = header). Only the columns the rows use are cleared, so
// columns people add to the right (notes, owner, status) survive.
async function write(id, tab, rows) {
  const width = Math.max(1, ...rows.map(r => r.length));
  await call('POST', `${S(id)}/values/${q(tab)}!A:${col(width - 1)}:clear`, {});
  if (rows.length) await call('PUT', `${S(id)}/values/${q(tab)}!A1?valueInputOption=RAW`, { values: rows });
}
async function append(id, tab, rows) {
  if (rows.length) await call('POST', `${S(id)}/values/${q(tab)}!A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: rows });
}
// New spreadsheet inside a Drive folder (service accounts have no Drive storage of their own, so a folder in a
// Shared Drive, or a folder shared with them, is required).
async function create(title, folderId) {
  if (!folderId) throw new Error('set GOOGLE_DRIVE_FOLDER_ID (a Shared Drive folder shared with ' + serviceEmail() + ')');
  const f = await call('POST', 'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', { name: title, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [folderId] });
  return f.id;
}
async function boldHeaders(id) {
  const m = await meta(id);
  await call('POST', `${S(id)}:batchUpdate`, { requests: m.sheets.map(s => ({ repeatCell: { range: { sheetId: s.properties.sheetId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.94, blue: 0.96 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } })) });
}

const idFromUrl = s => (String(s || '').match(/\/d\/([a-zA-Z0-9_-]{20,})/) || [])[1] || String(s || '');

module.exports = { enabled, serviceEmail, token, meta, ensureTabs, read, write, append, create, boldHeaders, idFromUrl };
