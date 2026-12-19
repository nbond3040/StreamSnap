'use strict';
// NBA: today's games, teams, season schedules, box scores, and "where can I watch this" (for the NBA tab).
// Games come from ESPN's public scoreboard (no key). Streams are channels from the user's own Live TV provider:
// a channel is a candidate when its name carries one of the game's broadcasters (ESPN, TNT, NBA TV, ...) or the
// teams themselves (many IPTV services have per-game "NBA 03 | Lakers vs Celtics" channels), and the best candidate
// is the highest-quality one (4K > FHD > HD > SD) among those that fit.

const BASE = () => process.env.STREAMSNAP_NBA_URL || 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const FRESH_MS = 5 * 60 * 1000, LIVE_MS = 30 * 1000, STALE_MS = 6 * 3600 * 1000;
const GAME_MS = 3 * 3600 * 1000;   // an NBA game takes about 2.5 h; the guide window we look in

const cache = new Map();           // "from-to" -> { at, games, live }

const ymd = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`; };

const scoreOf = (s) => {
  if (s == null || s === '') return null;
  const n = typeof s === 'object' ? Number(s.value ?? s.displayValue) : Number(s);
  return Number.isFinite(n) ? n : null;
};
const logoOf = (t) => (typeof t.logo === 'string' && /^https?:\/\//.test(t.logo) ? t.logo : ((t.logos || []).find((l) => /^https?:\/\//.test(l.href || '')) || {}).href || '');

function team(c) {
  const t = c.team || {};
  return {
    id: String(t.id || ''), abbr: t.abbreviation || '', name: t.displayName || '', nick: t.shortDisplayName || t.name || '',
    logo: logoOf(t),
    // the scoreboard gives scores as "104", team schedules as { value: 104, displayValue: "104" }
    score: scoreOf(c.score), record: ((c.records || c.record || [])[0] || {}).summary || ((c.records || c.record || [])[0] || {}).displayValue || '',
    winner: !!c.winner,
  };
}

/** One ESPN event -> the small shape the calendar uses. */
function normalize(ev) {
  const comp = (ev.competitions || [])[0];
  if (!comp) return null;
  const home = (comp.competitors || []).find((c) => c.homeAway === 'home'), away = (comp.competitors || []).find((c) => c.homeAway === 'away');
  const start = Date.parse(ev.date);
  if (!home || !away || !Number.isFinite(start)) return null;
  const st = (ev.status || comp.status || {}).type || {};   // the scoreboard puts the status on the event, team schedules on the game
  const state = st.state === 'in' ? 'live' : st.state === 'post' ? 'final' : 'scheduled';
  const names = new Set();
  const tv = { national: new Set(), home: new Set(), away: new Set() };   // who shows it where: the regional networks only show their market
  const market = (m) => { const k = String((m && (m.type || m)) || '').toLowerCase(); return k === 'home' || k === 'away' ? k : 'national'; };
  for (const b of comp.broadcasts || []) for (const n of b.names || []) { names.add(String(n)); tv[market(b.market)].add(String(n)); }
  for (const g of comp.geoBroadcasts || []) {
    const n = g.media && g.media.shortName;
    if (!n || (g.type && g.type.shortName && !/^tv$/i.test(g.type.shortName))) { if (n) names.add(String(n)); continue; }   // radio, streaming apps
    names.add(String(n)); tv[market(g.market)].add(String(n));
  }
  return {
    id: String(ev.id), start, state, detail: st.shortDetail || st.description || '', postponed: /postponed|canceled|cancelled/i.test(st.description || st.detail || ''),
    home: team(home), away: team(away), broadcasts: [...names], tv: { national: [...tv.national], home: [...tv.home], away: [...tv.away] }, venue: ((comp.venue || {}).fullName) || '',
  };
}

async function getEvents(key) {
  const url = `${BASE()}/scoreboard?dates=${key}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
  if (!r.ok) {
    const body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
    throw Object.assign(new Error(`The NBA schedule service answered ${r.status} for dates=${key}${body ? ` (${body})` : ''}`), { status: r.status });
  }
  return ((await r.json()).events || []);
}

// Requests are made per week (Sunday-aligned, so neighbouring months share them) or, when the service accepts it,
// as one range. Which one works is learned once and remembered, so a refusing service isn't asked twice.
let mode = 'range';                          // 'range' -> 'week' -> 'day' (only ever steps down)
const chunkCache = new Map();                // "dates" key -> { at, events }
const WEEK = 7 * 86400000;
const startOfWeek = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay()); };

async function cachedChunk(key, now) {
  const hit = chunkCache.get(key);
  if (hit && now - hit.at < (hit.live ? LIVE_MS : FRESH_MS)) return hit.events;
  try {
    const events = await getEvents(key);
    chunkCache.set(key, { at: now, events, live: events.some((e) => (((e.status || {}).type || {}).state) === 'in') });
    if (chunkCache.size > 400) chunkCache.delete(chunkCache.keys().next().value);
    return events;
  } catch (e) { if (hit && now - hit.at < STALE_MS) return hit.events; throw e; }
}

async function inBatches(keys, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, keys.length) }, async () => { while (i < keys.length) { const k = keys[i++]; out.push(await fn(k)); } }));
  return out;
}

async function eventsFor(fromMs, toMs, now) {
  if (mode === 'range') {
    try { return await cachedChunk(`${ymd(fromMs)}-${ymd(toMs)}`, now); }
    catch (e) { if (e.status !== 400 && e.status !== 404 && e.status !== 422) throw e; mode = 'week'; }
  }
  const keys = [];
  if (mode === 'week') for (let t = startOfWeek(fromMs); t <= toMs; t += WEEK) keys.push(`${ymd(t)}-${ymd(t + 6 * 86400000)}`);
  else for (let t = fromMs; t <= toMs; t += 86400000) keys.push(ymd(t));
  const out = new Map(); let lastErr = null, ok = 0, refused = 0;
  await inBatches(keys, 6, async (k) => {
    try { for (const ev of await cachedChunk(k, now)) out.set(String(ev.id), ev); ok++; }
    catch (e) { lastErr = e; if (e.status === 400 || e.status === 404 || e.status === 422) refused++; }
  });
  if (!ok && mode === 'week' && refused) { mode = 'day'; return eventsFor(fromMs, toMs, now); }   // weeks refused too: single days
  if (!ok) throw lastErr || new Error('The NBA schedule service refused the request');
  return [...out.values()];
}

async function fetchRange(fromMs, toMs, now = Date.now()) {
  const key = `${ymd(fromMs)}-${ymd(toMs)}`;
  const hit = cache.get(key);
  const ttl = hit && hit.live ? LIVE_MS : FRESH_MS;
  if (hit && now - hit.at < ttl) return hit.games;
  try {
    const games = (await eventsFor(fromMs, toMs, now)).map(normalize).filter(Boolean).sort((a, b) => a.start - b.start);
    cache.set(key, { at: now, games, live: games.some((g) => g.state === 'live') });
    if (cache.size > 40) cache.delete(cache.keys().next().value);
    return games;
  } catch (e) {
    if (hit && now - hit.at < STALE_MS) return hit.games;   // stale schedule beats an error page
    throw e;
  }
}

// ---------- matching channels to a game ----------
const words = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(Boolean);

/** Quality implied by the channel's name, as [points, label]. */
function qualityOf(name) {
  const w = new Set(words(name));
  const has = (...x) => x.some((t) => w.has(t));
  let q;
  if (has('4k', 'uhd', '2160p')) q = [40, '4K'];
  else if (has('fhd', '1080', '1080p', '1080i')) q = [30, 'FHD'];
  else if (has('hd', 'hevc')) q = [20, 'HD'];
  else if (has('720', '720p')) q = [18, '720p'];
  else if (has('sd', '480', '480p', '360p', 'lq')) q = [0, 'SD'];
  else q = [10, ''];
  if (has('60fps', '50fps') || /\b60\s?fps\b/i.test(name)) q = [q[0] + 4, q[1]];
  return q;
}

// ---- finding the game in the user's channel list, the way a person does it: look up which channel it's on (the national network, or
// each team's own regional network), then search the list for the one team, then the other ----

// National networks as ESPN names them -> the words a provider puts in channel names
// ("prime" alone was in hundreds of channel names: Prime Ticket, Jio Prime, Novasport Prime. Prime Video's games are matched by
// "prime video" / "amazon prime"; its game slots carry the match-up anyway.)
const PRIME = [['prime', 'video'], ['amazon', 'prime']];
const NETWORK_ALIASES = { 'amazon prime video': PRIME, 'prime video': PRIME, 'prime': PRIME, 'nbc sports': ['nbc'], 'espn+': ['espn'], 'abc': ['abc'], 'nba tv': ['nba', 'tv'], 'peacock': ['peacock'], 'nbc': ['nbc'] };
/** The ways a network's name can appear in a channel name: [[words], …]. */
function networkWords(b) {
  const k = String(b).toLowerCase().trim(), a = NETWORK_ALIASES[k];
  return a ? (Array.isArray(a[0]) ? a : [a]) : [words(b)];
}

// Each team's regional sports network, by ESPN abbreviation: the names providers use for it, the current one first and earlier
// ones after (IPTV lists keep old names for years, e.g. "Bally Sports" for what is now "FanDuel Sports Network").
const FDSN = (region) => [`fanduel sports network ${region}`, `fanduel sports ${region}`, `fdsn ${region}`, `bally sports ${region}`, `fox sports ${region}`];
const RSN = {
  ATL: FDSN('southeast'), CHA: FDSN('southeast'), MEM: FDSN('southeast'),
  BOS: ['nbc sports boston', 'nbcs boston', 'nbcsb'],
  BKN: ['yes network', 'yes'],
  CHI: ['chicago sports network', 'chsn', 'nbc sports chicago', 'nbcs chicago'],
  CLE: FDSN('ohio'),
  DAL: ['kfaa', 'mavs tv', 'mavstv', ...FDSN('southwest')],
  DEN: ['altitude sports', 'altitude'],
  DET: FDSN('detroit'),
  GS: ['nbc sports bay area', 'nbcs bay area', 'nbcsba', 'nbc sports ba'],
  HOU: ['space city home network', 'space city', 'schn', 'att sportsnet southwest', 'at t sportsnet southwest'],
  IND: FDSN('indiana'),
  LAC: [...FDSN('socal'), 'clippervision', 'kclv'],
  LAL: ['spectrum sportsnet', 'spectrum sports net', 'spectrum sn', 'specsn'],
  MIA: [...FDSN('sun'), 'sun sports'],
  MIL: FDSN('wisconsin'),
  MIN: FDSN('north'),
  NO: ['gulf coast sports', 'gcsen', ...FDSN('new orleans')],
  NY: ['msg network', 'msg sportsnet', 'msgsn', 'msg'],
  OKC: FDSN('oklahoma'),
  ORL: FDSN('florida'),
  PHI: ['nbc sports philadelphia', 'nbcs philadelphia', 'nbc sports philly', 'nbcs philly'],
  PHX: ['arizona s family sports', 'arizonas family sports', 'arizona family sports', 'azfamily', 'az family'],
  POR: ['rip city television', 'rip city tv', 'rctv', 'kunp', 'root sports northwest', 'root sports'],
  SAC: ['nbc sports california', 'nbcs california', 'nbc sports ca', 'nbcs ca'],
  SA: FDSN('southwest'),
  TOR: ['tsn', 'tsn1', 'tsn4', 'sportsnet one', 'sportsnet ontario', 'sportsnet east', 'sportsnet 360', 'sn1', 'sn one'],
  UTAH: ['kjzz', 'jazz plus', 'jazzplus'],
  WSH: ['monumental sports network', 'monumental sports', 'monumental', 'mnmt', 'nbc sports washington', 'nbcs washington'],
};
const rsnOf = (abbr) => (RSN[abbr] || []).map(words);
// Other spellings of a team's abbreviation seen in per-game channel names ("GSW vs HOU", "NOP @ SAS")
const ABBR_ALT = { GS: ['gsw'], NO: ['nop'], NY: ['nyk'], SA: ['sas'], UTAH: ['uta'], WSH: ['was'], BKN: ['bkn', 'brk'], PHX: ['phx', 'pho'] };
const abbrsOf = (abbr) => [String(abbr).toLowerCase(), ...(ABBR_ALT[abbr] || [])].filter((a) => a.length >= 3);

function containsRun(hay, needle) {
  if (!needle.length) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return true; }
  return false;
}
/** National network match. "NBC" the network must not light up "NBC Sports Bay Area" (a regional network, which doesn't carry a
 *  national NBC game), and "ESPN" not "ESPN2" (one word) or "ESPN Deportes" (ranked down below as another language). */
function hasNetwork(w, n) {
  for (let i = 0; i + n.length <= w.length; i++) {
    if (!n.every((x, j) => w[i + j] === x)) continue;
    if (n.length === 1 && n[0] === 'nbc' && /^(sports|sport|sn|news)$/.test(w[i + 1] || '')) continue;
    // "ESPN 2", "ESPN U", "ESPN News": sister networks written as two words (seen at a second provider) are not ESPN
    if (n[n.length - 1] === 'espn' && /^(2|u|news|classic|plus)$/.test(w[i + n.length] || '')) continue;
    return true;
  }
  return false;
}

/**
 * Rank the provider's channels for one game. `channels` is the Xtream list ({id,num,name,logo}).
 * Returns up to `limit` candidates, best first: { id, num, name, logo, quality, score, why }.
 *   140  named for this game (both teams, by nickname, city or abbreviation)
 *   100  carries it: a national network ESPN lists, or a team's regional network when ESPN lists that team's market
 *    80  a team's regional network when ESPN has no TV listing for the game (it usually shows its team's games)
 *    45  names one of the teams ("search: warriors", "search: rockets")
 *    35  an NBA channel
 *    30  a team's regional network when ESPN lists only national TV (the game may be blacked out there)
 */
// Seen in real lists (two providers, ~57k channels each):
//   - another sport's game between the same cities: "Detroit Red Wings vs. Boston Bruins", "NHL: DET vs. BOS", Viaplay's "Boston vs
//     Detroit": the same score as the Pistons at the Celtics, before. Another league's teams, league or service in the name rules a
//     channel out, and a game matched by city or abbreviation alone needs a sign it's basketball (the name or its category)
//   - each team's own channel ("NBA: BOSTON CELTICS ᴴᴰ" in a team-pass category): counted like the team's regional network
//   - separator rows ("##### AMAZON PRIME 4K #####") and other countries' copies ("GR| NOVASPORT PRIME", "BR: NBA PASS PPV")
const lineup = { categoryKind: (c) => require('./lineup').categoryKind(c), regionOf: (c) => require('./lineup').regionOf(c) };   // (lib/lineup.js requires this file)
const OTHER_SPORT = /\b(?:NHL|NFL|MLB|MILB|NCAA[FB]?|WNBA|MLS|EPL|UFC|NASCAR|F1|HOCKEY|FOOTBALL|BASEBALL|SOCCER|RUGBY|VIAPLAY|TELIAPLAY|SPORTSNET\+|SN\+|COLLEGE)\b/i;
const FOREIGN = /^\s*(?:BR|PT|ES|FR|DE|IT|NL|PL|SE|DK|NO|FI|AR|MX|LAT|LATINO|TR|GR|RO|HU|CZ|SK|RU|UA|AL|BG|IL|CL|CO|PE|JP|KR|CN|IN|PK|VIX|EX-YU|ARAB|AFR)\s*(?:VIP)?\s*[|:]/i;
/** A numbered basketball slot that doesn't say what's on ("NBA: LEAGUE PASS 3 ᴴᴰ", ":NBA 05", "NBA PPV 7"). */
const isSlot = (name) => /LEAGUE PASS\s*\d+|^\s*:?\s*NBA\s*\d+\s*:?\s*$|^\s*NBA\s*(?:PASS|PPV)?\s*\d+\s*$/i.test(String(name).replace(/[ᴴᴰˢᴰᵁᴿᴬᵂ⁶⁰ᶠᵖˢ]/g, '').replace(/^\s*NBA\s*:\s*(?=LEAGUE)/i, '').trim());
const nbaContext = (name, cat) => /\bNBA\b|BASKETBALL|LEAGUE PASS/i.test(name) || (/\bNBA\b/i.test(cat || '') && !/\bWNBA\b/i.test(cat || ''));
/** A team's own channel: the name, past its prefixes and quality marks, is just the team ("NBA: NEW YORK KNICKS (NYK) ᴴᴰ"). */
function teamChannel(name, S) {
  const w = words(String(name).replace(/^(?:\s*[A-Z0-9&+]{1,8}\s*(?:VIP)?\s*[|:]\s*)+/i, '').replace(/\([A-Z]{2,4}\)/g, ''))
    .filter((x) => !['nba', 'hd', 'fhd', 'sd', 'uhd', '4k', 'raw', 'team', 'pass', 'feed', 'home', 'away', 'backup', 'bk', '60fps', 'tv'].includes(x));
  const full = [...words(S.t.name.replace(S.t.nick, '')), ...S.nick];
  // the full name ("Boston Celtics") can only be the team; the nickname alone needs a basketball category
  return !w.length ? false : w.join(' ') === full.join(' ') ? 'full' : w.join(' ') === S.nick.join(' ') ? 'nick' : false;
}

function matchChannels(game, channels, limit = 12, { catName = () => '' } = {}) {
  const side = (t) => {
    const city = words(t.name.replace(t.nick, ''));
    return { t, nick: words(t.nick), city: city.join(' ') === 'los angeles' || city.join(' ') === 'la' ? [] : city, abbrs: abbrsOf(t.abbr), rsn: rsnOf(t.abbr) };
  };
  const H = side(game.home), A = side(game.away);
  const tv = game.tv || { national: game.broadcasts || [], home: [], away: [] };
  const listed = tv.national.length + tv.home.length + tv.away.length > 0;
  const nets = tv.national.flatMap((b) => networkWords(b).map((w) => ({ b, w }))).filter((n) => n.w.length);
  // ESPN's own short names for the regional networks ("YES", "MSG", "SCHN") match too, when they are a real word, not a code like "SN"
  const listedRegional = (k) => tv[k].map((b) => ({ b, w: words(b) })).filter((n) => n.w.join('').length >= 3);
  const rsnScore = (k) => (tv[k].length ? 100 : !listed ? 80 : 30);
  const rsnWhy = (S, k) => (tv[k].length ? `${S.t.nick}' network (${tv[k][0]})` : !listed ? `${S.t.nick}' regional network` : `${S.t.nick}' network (this game may be national TV only)`);
  const out = [];
  const teamsOf = require('./events').teamsOf;   // (required here: lib/events.js requires this file)
  // every way below of scoring needs one of these words in the name (the first word of each team, city, network or regional-network
  // name, an abbreviation, or "nba"): a channel with none of them is passed over before the slower checks. All 56 000 channels
  // of one list took 1.7 s here and froze the app's server for up to 8 s a time on the viewer's laptop (two lists, every 2 minutes
  // while the NBA page showed a live game)
  const keys = new Set(['nba']);
  const first = (run) => { const r = Array.isArray(run) ? run : words(run); if (r.length) keys.add(r[0]); };
  for (const S of [H, A]) { first(S.nick); first(S.city); for (const a of S.abbrs) keys.add(String(a).toLowerCase()); for (const r of S.rsn) first(r); first(words(S.t.name)); }
  for (const n of nets) first(n.w);
  for (const k of ['home', 'away']) for (const n of listedRegional(k)) first(n.w);
  for (const ch of channels) {
    const w = words(ch.name);
    if (!w.some((x) => keys.has(x))) continue;
    if (w.length === 0 || /\b(vod|movie|series|replay|highlights)\b/i.test(ch.name) || /^\s*#|#{3,}/.test(ch.name) || isSlot(ch.name)) continue;   // (slots: see slotChannels)
    const cat = catName(ch.cat), ctx = nbaContext(ch.name, cat);
    // another country's category (Canada's networks carry the Raptors, so it counts as home): its copy of a game ranks lower, and
    // its networks don't count as the American ones they're named like
    const abroad = FOREIGN.test(ch.name) || (cat && lineup.categoryKind(cat) === 'foreign' && lineup.regionOf(cat) !== 'CA');
    // another sport, or another NBA game ("Pistons vs. Thunder" on the 22nd, "Trail Blazers vs Grizzlies (Prime Video)" tonight):
    // not this game, whatever network it names
    const tg = teamsOf(ch.name, 'nba');
    const mine = (t) => [H, A].some((S) => S.t.nick.toLowerCase() === String(t.nick).toLowerCase());
    if (tg && tg.league === 'nba' && !tg.teams.every(mine)) continue;
    // the same two teams on another day (last season's slot never renamed, next month's rematch): its own date says so
    if (tg && tg.league === 'nba' && game.start) { const p = require('./events').parse(ch.name, game.start); if (p && p.start && Math.abs(p.start - game.start) > 18 * 3600000) continue; }
    const other = OTHER_SPORT.test(ch.name) || !!(tg && tg.league !== 'nba');
    const nick = (S) => containsRun(w, S.nick);
    const named = (S) => nick(S) || (S.city.length && containsRun(w, S.city));
    const abbr = (S) => S.abbrs.some((a) => w.includes(a));
    let pts = 0, why = '';
    const up = (p, y) => { if (p > pts) { pts = p; why = y; } };
    // both teams; by abbreviation only when the name reads like a match-up ("GSW @ HOU"), as three letters alone could be anything;
    // by city or abbreviation alone only when something says it's basketball (Boston vs Detroit is also a hockey game)
    if (!other && (named(H) || abbr(H)) && (named(A) || abbr(A)) && (named(H) || named(A) || /@|\b(vs?|at|x)\b/i.test(ch.name)) && ((nick(H) && nick(A)) || ctx)) up(140, 'Channel for this game');
    // the team's own channel (a team pass): like its regional network
    for (const [S, k] of [[H, 'home'], [A, 'away']]) { const tc = !other && teamChannel(ch.name, S); if (tc === 'full' || (tc && ctx)) up(tv[k].length ? 105 : !listed ? 85 : 50, `${S.t.nick}' own channel${listed && !tv[k].length ? ' (this game may be national TV only)' : ''}`); }
    if (!abroad) for (const n of nets) if (hasNetwork(w, n.w)) up(100, `Carries ${n.b}`);
    for (const [S, k] of [[H, 'home'], [A, 'away']]) {
      if (S.rsn.some((r) => containsRun(w, r))) up(rsnScore(k), rsnWhy(S, k));
      for (const n of listedRegional(k)) if (containsRun(w, n.w)) up(100, `Carries ${n.b}`);
    }
    // a team named (by nickname; a city alone, like a local news station's, only on a basketball channel)
    if (!other && (nick(H) || nick(A) || (ctx && (named(H) || named(A))))) up(45, `Mentions the ${(named(H) ? H : A).t.nick}`);
    if (w.includes('nba') && !/\bWNBA\b/i.test(ch.name)) up(35, 'NBA channel');
    if (!pts) continue;
    if (w.some((t) => ['es', 'esp', 'deportes', 'latino', 'fr', 'de', 'it', 'pt', 'br', 'ar', 'radio'].includes(t)) || abroad) pts -= 40;   // other-language/audio-only feeds, and other countries' copies, rank lower
    const [qp, ql] = qualityOf(ch.name);
    out.push({ id: ch.id, num: ch.num, name: ch.name, logo: ch.logo || '', quality: ql, match: pts, score: pts + qp, why });
  }
  return out.sort((a, b) => b.score - a.score || a.num - b.num).slice(0, limit);
}

/**
 * Basketball slots whose names never say what's on ("NBA: LEAGUE PASS 3", ":NBA 05", "NBA 07"): only their guide can tell. Returned
 * as candidates marked `slot`, for confirmWithGuide to keep the ones whose guide names this game and drop the rest.
 */
function slotChannels(game, channels, { catName = () => '', taken = new Set(), max = 30 } = {}) {
  const out = [];
  for (const ch of channels) {
    if (taken.has(ch.id) || /^\s*#/.test(ch.name) || FOREIGN.test(ch.name)) continue;
    const cat = catName(ch.cat);
    if (!/\bNBA\b/i.test(cat) || /\bWNBA\b/i.test(cat) || lineup.categoryKind(cat) === 'foreign') continue;
    if (!isSlot(ch.name)) continue;
    out.push({ id: ch.id, num: ch.num, name: ch.name, logo: ch.logo || '', quality: '', match: 20, score: 20, why: 'NBA slot', slot: true, p: ch.p || 0 });
  }
  // the same number from each provider in turn, so both providers' slots get looked at
  const byP = [0, 1].map((p) => out.filter((c) => c.p === p));
  const mixed = []; for (let i = 0; mixed.length < max && (i < byP[0].length || i < byP[1].length); i++) for (const l of byP) if (l[i] && mixed.length < max) mixed.push(l[i]);
  return mixed;
}

/** Boost channels whose programme guide says this game is on right now / at tip-off. */
async function confirmWithGuide(game, cands, epgFor, top = 10) {
  const from = game.start - 30 * 60 * 1000, to = game.start + GAME_MS;
  const nicks = [game.home.nick, game.away.nick].map((n) => n.toLowerCase());
  const check = [...cands.slice(0, top), ...cands.slice(top).filter((c) => c.slot)];   // (slots are only worth anything by their guide)
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < check.length) await one(check[next++]); }));
  const kept = cands.filter((c) => !c.slot || c.guide);
  cands.length = 0; cands.push(...kept);
  return cands.sort((a, b) => b.score - a.score || a.num - b.num);
  async function one(c) {
    try {
      const list = await epgFor(c.id);
      const now = (list || []).filter((p) => p.start < to && p.end > from);
      // The guide naming a team is as sure as a channel named for the game: same tier, and picture quality decides between them.
      // A generic "NBA Basketball" could be any game: a small nudge, and only for a channel already known to carry this one.
      const named = now.find((p) => nicks.some((n) => p.title.toLowerCase().includes(n)));
      const generic = !named && now.find((p) => /\bnba\b|\bbasketball\b/i.test(p.title));
      if (named) { const lift = c.match < 140 ? 140 - c.match : 5; c.score += lift; c.match += lift; c.guide = named.title; c.why = 'Guide lists this game'; }   // +5 only where both agree
      else if (generic && !c.slot) { const lift = c.match >= 100 ? 10 : 20; c.score += lift; c.match += lift; c.guide = `Live: ${generic.title}`; }
    } catch { /* no guide data: keep the name match */ }
  }
}

/**
 * Re-rank candidates: measured quality (lib/chanquality.js) where it's known, in place of the guess from the channel's name.
 * Every "sure" match (100+: the game's own channel, a team's own, a network listed for it) carries the game, so between those the
 * picture decides: the 40 points between those tiers count for a third (a 720p game channel at 4.9 Mbit/s used to rank over a
 * 1080p60 team channel at 9.5, on Dec 18). An unmeasured "4K" in a name counts as no more than FHD (most such channels send
 * 1080p), and a channel that has stalled while watched this week ranks a little lower (lib/feed-score.js).
 */
function rankByQuality(cands, cq) {
  for (const c of cands) {
    if (c.match >= 100) c.score -= (c.match - 100) * 0.7;
    const f = cq.failedRecently && cq.failedRecently(c.id);
    if (f) { c.score -= 200; c.failed = true; c.why = `Didn’t play ${Math.max(1, Math.round((Date.now() - f.at) / 60000))} min ago`; }
    c.score -= require('./feed-score').penaltyFor(c.id);   // a provider (and channel) that has let the viewer down more lately
    // showing a "coming up" card a few minutes ago: below the channels already on (it may still be the feed once the game starts)
    if (cq.placeholder && cq.placeholder(c.id)) { c.score -= 150; c.placeholder = true; if (!c.failed) c.why = 'Showing a “coming up” card'; continue; }
    const q = cq.get(c.id), guess = qualityOf(c.name)[0];
    if (!q) { if (guess > 30) c.score -= guess - 30; continue; }
    c.score += cq.points(q) - guess;
    c.quality = cq.label(q); c.measured = true;
  }
  return cands.sort((a, b) => b.score - a.score || a.num - b.num);
}

// ---------- teams, team seasons and box scores (the NBA tab) ----------
// All from the same public ESPN service. Each answer is remembered for a while (a finished game's box score for a day, a live one
// for 20 seconds), and an answer that was fine a little while ago beats an error page if the service hiccups.
const memo = new Map();   // url -> { at, ttl, value }
async function getJson(path, ttl, what) {
  const url = `${BASE()}${path}`, hit = memo.get(url), now = Date.now();
  if (hit && now - hit.at < hit.ttl) return hit.value;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
    if (!r.ok) throw Object.assign(new Error(`The NBA ${what} service answered ${r.status}`), { status: r.status });
    const value = await r.json();
    memo.set(url, { at: now, ttl: typeof ttl === 'function' ? ttl(value) : ttl, value });
    if (memo.size > 300) memo.delete(memo.keys().next().value);
    return value;
  } catch (e) {
    if (hit && now - hit.at < STALE_MS) return hit.value;
    throw e;
  }
}
const hex = (c) => (/^[0-9a-f]{6}$/i.test(String(c || '')) ? `#${c}` : '');

/** All 30 teams: { id, abbr, name, short, location, color, alt, logo }, by name. */
async function teams() {
  const j = await getJson('/teams', 24 * 3600 * 1000, 'teams');
  return parseTeams(j, await standings());
}

function parseTeams(j, st) {
  const list = (((((j.sports || [])[0] || {}).leagues || [])[0] || {}).teams || []).map((x) => x.team || x).filter((t) => t && t.id && t.isActive !== false);
  return list.map((t) => {
    const rec = st.get(String(t.id)), d = divisionOf(t.abbreviation || '');
    return {
      id: String(t.id), abbr: t.abbreviation || '', name: t.displayName || '', short: t.shortDisplayName || t.name || '', location: t.location || '',
      color: hex(t.color), alt: hex(t.alternateColor), logo: logoOf(t),
      conf: (d && d.conf) || (rec && rec.conf) || '', div: (d && d.div) || '',
      ...(rec ? { wins: rec.wins, losses: rec.losses, seed: rec.seed, streak: rec.streak } : {}),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

// Conferences and divisions (stable since 2004), by ESPN abbreviation: how the team grid is laid out.
const DIVISIONS = {
  East: { Atlantic: ['BOS', 'BKN', 'NY', 'PHI', 'TOR'], Central: ['CHI', 'CLE', 'DET', 'IND', 'MIL'], Southeast: ['ATL', 'CHA', 'MIA', 'ORL', 'WSH'] },
  West: { Northwest: ['DEN', 'MIN', 'OKC', 'POR', 'UTAH'], Pacific: ['GS', 'LAC', 'LAL', 'PHX', 'SAC'], Southwest: ['DAL', 'HOU', 'MEM', 'NO', 'SA'] },
};
const divisionOf = (abbr) => { for (const [conf, ds] of Object.entries(DIVISIONS)) for (const [div, list] of Object.entries(ds)) if (list.includes(abbr)) return { conf, div }; return null; };

/** Each team's record and place in its conference: id -> { wins, losses, seed, streak, conf }. Lives one level up from the rest of
 *  the service (…/apis/v2/… rather than …/apis/site/v2/…). Missing or unreadable: an empty map, and the grid shows no records. */
async function standings() {
  const path = /\/apis\/site\/v2\//.test(BASE()) ? null : '/standings';
  let j;
  try {
    if (path) j = await getJson(path, FRESH_MS * 2, 'standings');
    else {
      const url = BASE().replace('/apis/site/v2/', '/apis/v2/') + '/standings', hit = memo.get(url);
      if (hit && Date.now() - hit.at < hit.ttl) j = hit.value;
      else {
        const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
        if (!r.ok) throw new Error(`standings ${r.status}`);
        j = await r.json(); memo.set(url, { at: Date.now(), ttl: FRESH_MS * 2, value: j });
      }
    }
  } catch { return new Map(); }
  return parseStandings(j);
}

function parseStandings(j) {
  const out = new Map();
  const walk = (node, conf) => {
    const name = String(node.abbreviation || node.name || '');
    const c = /east/i.test(name) ? 'East' : /west/i.test(name) ? 'West' : conf;
    for (const e of ((node.standings || {}).entries) || []) {
      const stat = (n) => ((e.stats || []).find((x) => x.name === n || x.type === n) || {});
      const w = Number(stat('wins').value), l = Number(stat('losses').value);
      if (!e.team || !Number.isFinite(w) || !Number.isFinite(l)) continue;
      out.set(String(e.team.id), { wins: w, losses: l, seed: Number(stat('playoffSeed').value) || null, streak: stat('streak').displayValue || '', conf: c || null });
    }
    for (const ch of node.children || []) walk(ch, c);
  };
  walk(j || {}, null);
  return out;
}

/** One team's season: the team (with its record) and every game, oldest first, in the same shape as the schedule's games. */
async function teamSeason(id, now = Date.now()) {
  if (!/^\d{1,4}$/.test(String(id))) throw Object.assign(new Error('bad team'), { status: 400 });
  const live = (j) => (j.events || []).some((e) => ((((e.competitions || [])[0] || {}).status || e.status || {}).type || {}).state === 'in');
  const ttl = (j) => (live(j) ? LIVE_MS : FRESH_MS);
  const reg = await getJson(`/teams/${id}/schedule?seasontype=2`, ttl, 'team schedule');
  const month = new Date(now).getUTCMonth();   // April to June: the play-offs may have started
  const post = month >= 3 && month <= 5 ? await getJson(`/teams/${id}/schedule?seasontype=3`, ttl, 'team schedule').catch(() => ({})) : {};
  return parseSeason(id, reg, post);
}

function parseSeason(id, reg, post) {
  const games = [...(reg.events || []), ...(post.events || [])].map(normalize).filter(Boolean).sort((a, b) => a.start - b.start);
  const t = reg.team || {};
  // the record ESPN states; if it doesn't, count the finished games
  let w = 0, l = 0;
  for (const g of games) if (g.state === 'final') { const us = g.home.id === String(id) ? g.home : g.away; us.winner ? w++ : l++; }
  return {
    team: { id: String(id), abbr: t.abbreviation || '', name: t.displayName || '', color: hex(t.color), logo: logoOf(t),
      record: t.recordSummary || (w + l ? `${w}-${l}` : ''), standing: t.standingSummary || '', season: ((reg.season || {}).displayName) || '' },
    games,
  };
}

/** A game's box score: the line score per quarter, and every player's stats per team (away first). */
async function boxScore(eventId) {
  if (!/^\d{1,12}$/.test(String(eventId))) throw Object.assign(new Error('bad game'), { status: 400 });
  const j = await getJson(`/summary?event=${eventId}`, (v) => (((((((v.header || {}).competitions || [])[0] || {}).status || {}).type || {}).state === 'post') ? 24 * 3600 * 1000 : 20000), 'box score');
  return parseBoxScore(eventId, j);
}

function parseBoxScore(eventId, j) {
  const comp = ((j.header || {}).competitions || [])[0] || {};
  const st = (comp.status || {}).type || {};
  const players = new Map();
  for (const p of (j.boxscore || {}).players || []) {
    const s = (p.statistics || [])[0] || {};
    players.set(String((p.team || {}).id), {
      labels: s.labels || s.names || [],
      athletes: (s.athletes || []).map((a) => {
        const at = a.athlete || {};
        return { name: at.displayName || at.shortName || '', short: at.shortName || at.displayName || '', pos: (at.position || {}).abbreviation || '', jersey: at.jersey || '',
          starter: !!a.starter, dnp: !!a.didNotPlay || !(a.stats || []).length, reason: a.reason || '', stats: (a.stats || []).map(String) };
      }),
      totals: (s.totals || []).map(String),
    });
  }
  const teamsOut = (comp.competitors || []).map((c) => {
    const t = c.team || {};
    const pl = players.get(String(t.id || c.id)) || { labels: [], athletes: [], totals: [] };
    return { id: String(t.id || c.id || ''), abbr: t.abbreviation || '', name: t.displayName || '', logo: logoOf(t), homeAway: c.homeAway || '', score: scoreOf(c.score), winner: !!c.winner,
      lines: (c.linescores || []).map((x) => String(x.displayValue ?? x.value ?? '')), ...pl };
  }).sort((a, b) => (a.homeAway === 'away' ? -1 : 1) - (b.homeAway === 'away' ? -1 : 1));
  return { id: String(eventId), start: Date.parse(comp.date) || null, state: st.state === 'in' ? 'live' : st.state === 'post' ? 'final' : 'scheduled', detail: st.shortDetail || st.detail || '', teams: teamsOut };
}

module.exports = { parseTeams, parseStandings, parseSeason, parseBoxScore, fetchRange, normalize, matchChannels, slotChannels, confirmWithGuide, rankByQuality, qualityOf, teams, teamSeason, boxScore, standings, DIVISIONS, _cache: cache, _reset() { cache.clear(); chunkCache.clear(); memo.clear(); mode = 'range'; }, GAME_MS };
