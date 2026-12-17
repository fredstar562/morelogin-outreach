// Drafts replies with the Claude CLI (`claude -p`, uses your Claude login). Returns { action: 'reply'|'notify', text, reason }.
// Anything the segment's guidance doesn't clearly cover comes back as 'notify', so a person handles it.
const { execFileSync } = require('child_process');
const log = require('./log');

const STOP = /\b(not interested|no thanks|no thank you|unsubscribe|stop (messaging|contacting)|remove me|don'?t (message|contact) me|leave me alone|spam)\b/i;

function decide({ lead, segment, campaign, thread }) {
  if (STOP.test(thread.map(m => m.fromMe ? '' : m.text).join(' '))) return { action: 'notify', text: '', reason: 'asked not to be contacted', doNotContact: true };
  const r = segment.on_reply || {};
  const convo = thread.slice(-12).map(m => `${m.fromMe ? 'ME' : 'THEM'}: ${m.text}`).join('\n');
  const prompt = `You are replying on LinkedIn as the sender in this conversation. Decide whether you can answer it safely using ONLY the guidance below.

CAMPAIGN: ${campaign.offer || campaign.name}
LEAD: ${lead.name}, ${lead.title || ''} at ${lead.company || ''}
REPLY GUIDANCE (from the account owner):
${r.guidance}
${(r.examples || []).length ? 'EXAMPLE REPLIES:\n' + r.examples.map(e => '- ' + e).join('\n') : ''}

CONVERSATION (oldest first):
${convo}

Rules:
- Only use facts in the guidance or the conversation. Never invent prices, results, clients, dates or promises.
- If they ask something the guidance doesn't answer, raise an objection the guidance doesn't cover, are hostile, or it's ambiguous: action "notify".
- Keep it short and plain, like a person typing on their phone. No em dashes. Match their tone.
Answer with JSON only: {"action":"reply"|"notify","text":"<the reply, empty if notify>","reason":"<one short line>"}`;
  try {
    const out = execFileSync('claude', ['-p', '--output-format', 'text'], { input: prompt, encoding: 'utf8', timeout: 120000, stdio: ['pipe', 'pipe', 'pipe'] });
    const j = JSON.parse((out.match(/\{[\s\S]*\}/) || ['{}'])[0]);
    if (j.action === 'reply' && j.text && j.text.length < 1200) return { action: 'reply', text: j.text.replace(/\s*—\s*/g, ', ').trim(), reason: j.reason || '' };
    return { action: 'notify', text: '', reason: j.reason || 'writer chose to hand over' };
  } catch (e) {
    log.warn('reply writer failed: ' + e.message.slice(0, 200));
    return { action: 'notify', text: '', reason: 'reply writer unavailable' };
  }
}
module.exports = { decide, STOP };
