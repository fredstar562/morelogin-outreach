const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const randInt = (a, b) => Math.floor(rand(a, b + 1));
const sleepRange = async ([a, b], log, why) => {
  const s = rand(a, b);
  if (log) log.debug(`waiting ${s.toFixed(1)}s ${why || ''}`);
  await sleep(s * 1000);
};
const norm = s => (s || '').replace(/\s+/g, ' ').trim();
// "Dr. Jane O'Neil, MBA" -> "jane oneil": used to match inbox senders to leads
const nameKey = s => norm(s).toLowerCase().replace(/[^a-z\s]/g, '').replace(/\b(dr|mr|mrs|ms|cfa|frm|mba|phd|cpa|pmp|jr|sr|ii|iii)\b/g, '').replace(/\s+/g, ' ').trim();
const firstName = s => norm(s).split(' ')[0];
// https://www.linkedin.com/in/Jane-Doe-12/?x=1 -> "jane-doe-12"
const slugOf = url => { const m = String(url || '').match(/linkedin\.com\/in\/([^/?#]+)/i); return m ? decodeURIComponent(m[1]).toLowerCase() : ''; };
const profileUrl = slug => `https://www.linkedin.com/in/${slug}/`;
const today = () => new Date().toISOString().slice(0, 10);
module.exports = { sleep, rand, randInt, sleepRange, norm, nameKey, firstName, slugOf, profileUrl, today };
