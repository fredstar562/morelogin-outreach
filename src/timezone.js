const cfg = require('./config');
// Rough location -> IANA timezone guess from headline/location text. Falls back to DEFAULT_TIMEZONE.
const MAP = [
  [/\b(london|united kingdom|\buk\b|england|scotland|wales|manchester|birmingham|edinburgh|bristol|leeds|sheffield|cambridge|oxford)\b/i, 'Europe/London'],
  [/\b(ireland|dublin)\b/i, 'Europe/Dublin'],
  [/\b(portugal|lisbon)\b/i, 'Europe/Lisbon'],
  [/\b(spain|madrid|barcelona|france|paris|germany|berlin|munich|netherlands|amsterdam|belgium|brussels|switzerland|zurich|geneva|italy|milan|rome|sweden|stockholm|denmark|copenhagen|norway|oslo|austria|vienna|poland|warsaw|czech|prague)\b/i, 'Europe/Paris'],
  [/\b(israel|tel aviv)\b/i, 'Asia/Jerusalem'],
  [/\b(dubai|uae|united arab emirates|abu dhabi)\b/i, 'Asia/Dubai'],
  [/\b(india|bangalore|bengaluru|mumbai|delhi|hyderabad|pune|chennai)\b/i, 'Asia/Kolkata'],
  [/\b(singapore)\b/i, 'Asia/Singapore'],
  [/\b(hong kong|china|shanghai|beijing|shenzhen)\b/i, 'Asia/Shanghai'],
  [/\b(japan|tokyo)\b/i, 'Asia/Tokyo'],
  [/\b(australia|sydney|melbourne|brisbane)\b/i, 'Australia/Sydney'],
  [/\b(new zealand|auckland)\b/i, 'Pacific/Auckland'],
  [/\b(toronto|ontario|montreal|quebec|canada)\b/i, 'America/Toronto'],
  [/\b(vancouver|british columbia)\b/i, 'America/Vancouver'],
  [/\b(california|san francisco|bay area|los angeles|san diego|silicon valley|palo alto|seattle|washington state|portland|oregon|las vegas|nevada)\b/i, 'America/Los_Angeles'],
  [/\b(denver|colorado|utah|salt lake|arizona|phoenix|new mexico)\b/i, 'America/Denver'],
  [/\b(texas|austin|dallas|houston|chicago|illinois|minnesota|minneapolis|wisconsin|missouri|st\.? louis|kansas|nashville|tennessee|oklahoma|iowa|nebraska)\b/i, 'America/Chicago'],
  [/\b(new york|nyc|manhattan|brooklyn|boston|massachusetts|miami|florida|atlanta|georgia|washington,? d\.?c\.?|dc area|philadelphia|pennsylvania|new jersey|connecticut|virginia|north carolina|charlotte|raleigh|ohio|michigan|detroit|pittsburgh|baltimore|maryland)\b/i, 'America/New_York'],
  [/\b(mexico|mexico city)\b/i, 'America/Mexico_City'],
  [/\b(brazil|são paulo|sao paulo|argentina|buenos aires|chile|santiago|colombia|bogot)\b/i, 'America/Sao_Paulo'],
  [/\b(nigeria|lagos|kenya|nairobi|south africa|cape town|johannesburg|egypt|cairo)\b/i, 'Africa/Lagos'],
];
function guessTimezone(...texts) {
  const t = texts.filter(Boolean).join(' ');
  for (const [re, tz] of MAP) if (re.test(t)) return tz;
  return cfg.DEFAULT_TIMEZONE;
}
function localHour(tz, d = new Date()) {
  try { return +new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: tz }).format(d).replace(/^24$/, '0'); }
  catch { return d.getHours(); }
}
function inSendWindow(tz) { const h = localHour(tz || cfg.DEFAULT_TIMEZONE); return h >= cfg.SEND_HOURS[0] && h < cfg.SEND_HOURS[1]; }
module.exports = { guessTimezone, localHour, inSendWindow };
