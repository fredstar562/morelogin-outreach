// One place that talks to Claude. With ANTHROPIC_API_KEY it calls the Messages API directly (cheap: only the
// playbook + thread are sent, and the playbook is prompt-cached). Without a key it falls back to `claude -p`
// (your Claude Code login; it also sends Claude Code's own system prompt, so it is slower and heavier).
// Every call is logged to the ai_usage table with its cost, so `cost` can show spend per account.
const { execFileSync } = require('child_process');
const cfg = require('./config');
const log = require('./log');
const db = require('./db');

function price(model, u) {
  const p = (cfg.AI_PRICES_PER_MTOK || {})[model];
  if (!p) return 0;
  return ((u.input || 0) * p.input + (u.cache_write || 0) * p.input * 1.25 + (u.cache_read || 0) * p.input * 0.1 + (u.output || 0) * p.output) / 1e6;
}

// system: stable text (playbook) that is cached; user: the per-call part. Returns the text answer.
async function ask({ system, user, maxTokens = 600, purpose = 'reply', sender, campaign }) {
  const model = cfg.AI_MODEL;
  if (process.env.ANTHROPIC_API_KEY) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: user }] }),
      signal: AbortSignal.timeout(90000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${JSON.stringify(j.error || j).slice(0, 200)}`);
    const u = { input: j.usage.input_tokens, output: j.usage.output_tokens, cache_read: j.usage.cache_read_input_tokens || 0, cache_write: j.usage.cache_creation_input_tokens || 0 };
    db.addUsage({ sender, campaign, model, purpose, ...u, cost: price(model, u) });
    return (j.content || []).map(c => c.text || '').join('');
  }
  const out = execFileSync('claude', ['-p', '--output-format', 'json', '--model', model], { input: `${system}\n\n${user}`, encoding: 'utf8', timeout: 180000, stdio: ['pipe', 'pipe', 'pipe'] });
  const j = JSON.parse(out);
  const u = j.usage || {};
  db.addUsage({ sender, campaign, model: `${model} (claude -p)`, purpose, input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens, cost: j.total_cost_usd || 0 });
  return j.result || '';
}

const json = s => { try { return JSON.parse((String(s).match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch { return {}; } };

module.exports = { ask, json, price };
