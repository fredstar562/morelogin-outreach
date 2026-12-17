// Reads a reply, sorts it into one of the campaign's Conversation Flow cases, and (when the mode allows) writes
// the answer from that case's script. Returns { category, positive, action: 'reply'|'notify', text, reason, doNotContact }.
// Anything the flow doesn't clearly cover comes back as 'notify', so a person handles it.
const ai = require('./ai');
const log = require('./log');
const { flowFor } = require('./campaign');

const STOP = /\b(not interested|no thanks|no thank you|unsubscribe|stop (messaging|contacting)|remove me|don'?t (message|contact) me|leave me alone|spam)\b/i;

// The stable part of the prompt (cached): offer, rules and the whole conversation flow of the segment.
function playbook(campaign, segment) {
  const r = segment.on_reply || {};
  const flow = flowFor(campaign, segment);
  return `You handle replies to LinkedIn outreach for one sender. You never invent anything.

CAMPAIGN: ${campaign.name}
OFFER: ${campaign.offer || ''}
GOAL: ${campaign.goal || 'a booked call'}
${campaign.booking_link ? `BOOKING LINK: ${campaign.booking_link}\n` : ''}${r.guidance ? `EXTRA GUIDANCE FROM THE OWNER:\n${r.guidance}\n` : ''}
CONVERSATION FLOW (case -> what to send). Fill {first_name} and {company} from the lead:
${flow.map((f, i) => `${i + 1}. [${f.id}] WHEN: ${f.when}\n   SEND: ${f.reply || '(hand to a person)'}`).join('\n')}
${(r.examples || []).length ? '\nEXAMPLE REPLIES:\n' + r.examples.map(e => '- ' + e).join('\n') : ''}

How to answer:
- Pick the ONE case that matches their latest message. If none clearly matches, or they ask something the flow does not answer, category "other" and action "notify".
- positive = true when they show interest, ask for details, agree to talk, give their availability, or share contact details.
- action "reply" only when the matching case has a script. Send that script adapted lightly to what they said (same facts, same links, nothing new). Keep it short, plain, like a person typing. Never use em dashes.
- Never invent prices, results, clients, dates or promises beyond the flow.
Answer with JSON only: {"category":"<case id or other>","positive":true|false,"action":"reply"|"notify","text":"<message, empty if notify>","reason":"<one short line>"}`;
}

async function decide({ lead, segment, campaign, thread }) {
  const theirs = thread.filter(m => !m.fromMe).map(m => m.text).join(' ');
  if (STOP.test(theirs)) return { category: 'not_interested', positive: false, action: 'notify', text: '', reason: 'asked not to be contacted', doNotContact: true };
  const convo = thread.slice(-12).map(m => `${m.fromMe ? 'ME' : 'THEM'}: ${m.text}`).join('\n');
  try {
    const out = await ai.ask({
      system: playbook(campaign, segment),
      user: `LEAD: ${lead.name} (first name ${lead.first_name}), ${lead.title || ''} at ${lead.company || ''}\n\nCONVERSATION (oldest first):\n${convo}`,
      purpose: 'reply', sender: lead.sender, campaign: campaign.name,
    });
    const j = ai.json(out);
    const text = String(j.text || '').replace(/\s*[—–]\s*/g, ', ').trim();
    const dnc = /^not_interested$/i.test(j.category || '');
    if (j.action === 'reply' && text && text.length < 1500) return { category: j.category || 'other', positive: !!j.positive, action: 'reply', text, reason: j.reason || '', doNotContact: dnc };
    return { category: j.category || 'other', positive: !!j.positive, action: 'notify', text: '', reason: j.reason || 'writer chose to hand over', doNotContact: dnc };
  } catch (e) {
    log.warn('reply writer failed: ' + e.message.slice(0, 200));
    return { category: 'other', positive: false, action: 'notify', text: '', reason: 'reply writer unavailable' };
  }
}
module.exports = { decide, playbook, STOP };
