'use strict';
// NBA: today's games, teams, season schedules, box scores, and "where can I watch this" (for the NBA tab).
// Games come from ESPN's public scoreboard (no key). Streams are channels from the user's own Live TV provider:
// a channel is a candidate when its name carries one of the game's broadcasters (ESPN, TNT, NBA TV, ...) or the
// teams themselves (many IPTV services have per-game "NBA 03 | Lakers vs Celtics" channels), and the best candidate
// is the highest-quality one (4K > FHD > HD > SD) among those that fit.

const sports = require('./sports');
const NBA = () => sports.league('nba');
const GAME_MS = 3 * 3600 * 1000;   // an NBA game takes about 2.5 h; the guide window we look in
const fetchRange = (...a) => NBA().fetchRange(...a);

// ---------- matching channels to a game ----------
// (a channel's words, kept with it: each of a night's games went through all 56 000 names and split them again)
const split = new WeakMap();
const wordsOfChannel = (ch) => { let w = split.get(ch); if (!w || w.name !== ch.name) { w = { name: ch.name, words: words(ch.name) }; split.set(ch, w); } return w.words; };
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
// Other leagues' networks (college conferences', football's, hockey's and baseball's own): the short names ESPN uses, and the
// ways IPTV lists write them
const MORE_ALIASES = {
  'fs1': [['fs1'], ['fox', 'sports', '1']], 'fs2': [['fs2'], ['fox', 'sports', '2']], 'espn2': [['espn2'], ['espn', '2']], 'espnu': [['espnu'], ['espn', 'u']],
  'espnews': [['espnews'], ['espn', 'news']], 'sec network': [['sec', 'network'], ['secn']], 'secn': [['sec', 'network'], ['secn']],
  'acc network': [['acc', 'network'], ['accn']], 'accn': [['acc', 'network'], ['accn']], 'big ten network': [['big', 'ten', 'network'], ['btn'], ['b1g', 'network']], 'btn': [['big', 'ten', 'network'], ['btn'], ['b1g', 'network']],
  'cbs sports network': [['cbs', 'sports', 'network'], ['cbssn'], ['cbs', 'sports', 'net']], 'cbssn': [['cbs', 'sports', 'network'], ['cbssn'], ['cbs', 'sports', 'net']],
  'nfl network': [['nfl', 'network']], 'nfl net': [['nfl', 'network']], 'nhl network': [['nhl', 'network']], 'mlb network': [['mlb', 'network']],
  'trutv': [['trutv'], ['tru', 'tv']], 'cw': [['cw']], 'the cw': [['cw']], 'longhorn network': [['longhorn', 'network'], ['lhn']], 'lhn': [['longhorn', 'network'], ['lhn']],
  'peacock': [['peacock']], 'tnt': [['tnt']], 'tbs': [['tbs']], 'abc': [['abc']], 'nbc': [['nbc']], 'cbs': [['cbs']], 'fox': [['fox']], 'espn': [['espn']],
  'prime video': PRIME, 'amazon prime video': PRIME, 'prime': PRIME, 'nbc sports': [['nbc']], 'nba tv': [['nba', 'tv']],
};
// Streaming services with no channel of their own (in another league than the NBA, whose alias for ESPN+ stays as it was): a channel
// named "ESPN" doesn't show an ESPN+ game, and a college game on ESPN+ is nearly always only there
const STREAMING_ONLY = /^(?:espn\+|espn3|accnx|acc network extra|secn\+|sec network\+|b1g\+|big ten plus|flohoops|flofootball|flosports|paramount\+|nfl\+|nhl\.tv|mlb\.tv|youtube|youtube tv|dazn|apple tv\+?|netflix)$/i;
/** The ways a network's name can appear in a channel name: [[words], …]. */
function networkWords(b, league = 'nba') {
  const k = String(b).toLowerCase().trim();
  if (league !== 'nba' && STREAMING_ONLY.test(k)) return [];
  const a = league === 'nba' ? NETWORK_ALIASES[k] : MORE_ALIASES[k];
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
const abbrsOf = (abbr, league = 'nba') => [String(abbr).toLowerCase(), ...((league === 'nba' && ABBR_ALT[abbr]) || [])].filter((a) => a.length >= 3);

function containsRun(hay, needle) {
  if (!needle.length) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return true; }
  return false;
}
/** National network match. "NBC" the network must not light up "NBC Sports Bay Area" (a regional network, which doesn't carry a
 *  national NBC game), and "ESPN" not "ESPN2" (one word) or "ESPN Deportes" (ranked down below as another language). */
function hasNetwork(w, n, league = 'nba') {
  for (let i = 0; i + n.length <= w.length; i++) {
    if (!n.every((x, j) => w[i + j] === x)) continue;
    if (n.length === 1 && n[0] === 'nbc' && /^(sports|sport|sn|news)$/.test(w[i + 1] || '')) continue;
    // ("CBS Sports Network", "FOX Sports 1", "FOX News" are not the CBS or FOX that shows the game)
    if (league !== 'nba' && n.length === 1 && (n[0] === 'cbs' || n[0] === 'fox') && /^(sports|sport|sn|news|business|soccer|deportes|college|1|2)$/.test(w[i + 1] || '')) continue;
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
const leagueOf = (x) => require('./leagues').get(x) || require('./leagues').get('nba');
/** Does a channel's name or category say it is this league's sport? */
const contextOf = (l, name, cat) => (l.key === 'nba' ? nbaContext(name, cat) : l.ctx.test(name) || !!(cat && l.cat(cat)));
const SUPERSCRIPTS = /[ᴴᴰˢᴰᵁᴿᴬᵂ⁶⁰ᶠᵖˢ]/g;
/** A numbered slot of this league's that doesn't say what's on. */
const slotOf = (l, name) => (l.key === 'nba' ? isSlot(name) : l.slot.test(String(name).replace(SUPERSCRIPTS, '').trim()));
// A college school's name inside a longer one is another school: "Texas" in "Texas Tech" or "North Texas", "Michigan" in "Michigan
// State", "Miami" in "Miami (OH)". Without the league's full list, these words next to it say the same.
const SCHOOL_NEXT = new Set(['state', 'st', 'tech', 'a', 'am', 'southern', 'christian', 'international', 'baptist', 'methodist', 'wesleyan', 'poly', 'oh', 'ohio', 'fl', 'pa', 'el', 'arlington', 'san', 'rio', 'chattanooga', 'martin', 'corpus', 'dominguez', 'upstate', 'lutheran', 'pacific', 'atlantic', 'gulf', 'central', 'northern', 'eastern', 'western']);
const SCHOOL_PREV = new Set(['north', 'south', 'east', 'west', 'northern', 'southern', 'eastern', 'western', 'central', 'middle', 'new', 'coastal', 'little', 'ut', 'uc', 'cal', 'ole', 'old', 'mount', 'loyola', 'saint', 'st', 'sam', 'stephen', 'grand', 'george', 'fort']);
/** A college channel name or school as compared: no apostrophes ("Saint Peter's" / "Saint Peters"), and "Ohio St." as "Ohio State". */
const collegeName = (s) => String(s || '').replace(/['’]/g, '').replace(/\b([A-Za-z]+) St\.?(?=\s*(?:$|vs\.?\b|v\.?\b|at\b|x\b|@|\||-|:|,|\(|#|\d))/g, '$1 State');
function schoolAt(w, run, schools) {
  if (!run.length) return false;
  for (let at = 0; at + run.length <= w.length; at++) {
    if (!run.every((x, j) => w[at + j] === x)) continue;
    const end = at + run.length;
    if (schools && schools.some((o) => o.length > run.length && spans(w, o, at, end))) continue;   // inside a longer school's name
    if (SCHOOL_NEXT.has(w[end]) || SCHOOL_PREV.has(w[at - 1])) continue;
    return true;
  }
  return false;
}
function spans(w, o, at, end) {
  for (let i = Math.max(0, end - o.length); i <= at && i + o.length <= w.length; i++) if (o.every((x, j) => w[i + j] === x)) return true;
  return false;
}
/** A team's own channel: the name, past its prefixes and quality marks, is just the team ("NBA: NEW YORK KNICKS (NYK) ᴴᴰ"). */
function teamChannel(name, S, l = leagueOf('nba')) {
  const w = words(String(name).replace(/^(?:\s*[A-Z0-9&+]{1,8}\s*(?:VIP)?\s*[|:]\s*)+/i, '').replace(/\([A-Z]{2,4}\)/g, ''))
    .filter((x) => !['nba', ...l.words, 'hd', 'fhd', 'sd', 'uhd', '4k', 'raw', 'team', 'pass', 'feed', 'home', 'away', 'backup', 'bk', '60fps', 'tv'].includes(x));
  const full = l.key === 'nba' ? [...words(S.t.name.replace(S.t.nick, '')), ...S.nick] : words(S.t.name);
  // the full name ("Boston Celtics") can only be the team; the nickname alone needs a basketball category
  return !w.length ? false : w.join(' ') === full.join(' ') ? 'full' : w.join(' ') === S.nick.join(' ') ? 'nick' : false;
}

function matchChannels(game, channels, limit = 12, { catName = () => '', league, schools } = {}) {
  const l = leagueOf(league || game.league), college = !!l.college;
  const side = (t) => {
    // a college team by its school ("Kentucky"): the mascot ("Wildcats") is shared by a dozen schools
    if (college) return { t, nick: words(collegeName(t.location || t.name.replace(t.mascot || '', ''))), city: [], abbrs: abbrsOf(t.abbr, l.key), rsn: [] };
    const city = words(t.name.replace(t.nick, ''));
    return { t, nick: words(t.nick), city: city.join(' ') === 'los angeles' || city.join(' ') === 'la' ? [] : city, abbrs: abbrsOf(t.abbr, l.key), rsn: l.key === 'nba' ? rsnOf(t.abbr) : [] };
  };
  const label = (S) => (college ? S.t.location || S.t.nick : S.t.nick);
  const H = side(game.home), A = side(game.away);
  const tv = game.tv || { national: game.broadcasts || [], home: [], away: [] };
  const listed = tv.national.length + tv.home.length + tv.away.length > 0;
  const nets = tv.national.flatMap((b) => networkWords(b, l.key).map((w) => ({ b, w }))).filter((n) => n.w.length);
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
  const keys = new Set(['nba', ...l.words]);
  const first = (run) => { const r = Array.isArray(run) ? run : words(run); if (r.length) keys.add(r[0]); };
  for (const S of [H, A]) { first(S.nick); first(S.city); for (const a of S.abbrs) keys.add(String(a).toLowerCase()); for (const r of S.rsn) first(r); first(words(S.t.name)); }
  for (const n of nets) first(n.w);
  for (const k of ['home', 'away']) for (const n of listedRegional(k)) first(n.w);
  const runs = college && schools ? schools.map((x) => words(collegeName(x))).filter((x) => x.length) : null;
  for (const ch of channels) {
    const w = college ? words(collegeName(ch.name)) : wordsOfChannel(ch);
    if (!w.some((x) => keys.has(x))) continue;
    if (w.length === 0 || /\b(vod|movie|series|replay|highlights)\b/i.test(ch.name) || /^\s*#|#{3,}/.test(ch.name) || slotOf(l, ch.name)) continue;   // (slots: see slotChannels)
    const cat = catName(ch.cat), ctx = contextOf(l, ch.name, cat);
    // another country's category (Canada's networks carry the Raptors, so it counts as home): its copy of a game ranks lower, and
    // its networks don't count as the American ones they're named like
    const abroad = FOREIGN.test(ch.name) || (cat && lineup.categoryKind(cat) === 'foreign' && lineup.regionOf(cat) !== 'CA');
    // another sport, or another NBA game ("Pistons vs. Thunder" on the 22nd, "Trail Blazers vs Grizzlies (Prime Video)" tonight):
    // not this game, whatever network it names
    // (college: a pro match-up in the name is another league's game)
    const tg = teamsOf(ch.name, l.teams || undefined);
    const mine = (t) => [H, A].some((S) => S.t.nick.toLowerCase() === String(t.nick).toLowerCase());
    if (tg && l.teams && tg.league === l.teams && !tg.teams.every(mine)) continue;
    if (tg && college) continue;
    // the same two teams on another day (last season's slot never renamed, next month's rematch): its own date says so
    const otherDay = () => { const p = game.start && require('./events').parse(ch.name, game.start); return !!(p && p.start && Math.abs(p.start - game.start) > 18 * 3600000); };
    if (tg && l.teams && tg.league === l.teams && otherDay()) continue;
    const other = (l.key === 'nba' ? OTHER_SPORT : l.other).test(ch.name) || !!(tg && tg.league !== l.teams);
    const nick = college ? (S) => schoolAt(w, S.nick, runs) : (S) => containsRun(w, S.nick);
    const named = (S) => nick(S) || (S.city.length && containsRun(w, S.city));
    const abbr = (S) => S.abbrs.some((a) => w.includes(a));
    let pts = 0, why = '';
    const up = (p, y) => { if (p > pts) { pts = p; why = y; } };
    // college: a channel named for a match-up that isn't this one is another game ("NCAAM: UMBC vs Army", "Manhattan vs. Fairfield"),
    // as the team tables do for the pro leagues (the "@ Dec 2 7:00 PM" of a slot's name is its time, not a match-up)
    const matchup = college && /\b(?:vs?|at|x)\b|\s@\s/i.test(String(ch.name).replace(/@\s*(?:[A-Za-z]{3,9}\.?\s+\d{1,2}|\d{1,2}[:.]\d{2})\b.*$/, ''));
    // both teams; by abbreviation only when the name reads like a match-up ("GSW @ HOU"), as three letters alone could be anything;
    // by city or abbreviation alone only when something says it's basketball (Boston vs Detroit is also a hockey game)
    if (!other && (named(H) || abbr(H)) && (named(A) || abbr(A)) && (named(H) || named(A) || /@|\b(vs?|at|x)\b/i.test(ch.name)) && ((nick(H) && nick(A)) || ctx)
      && !(college && otherDay())) up(140, 'Channel for this game');
    if (matchup && pts < 140) continue;
    // the team's own channel (a team pass): like its regional network
    for (const [S, k] of [[H, 'home'], [A, 'away']]) { const tc = !other && teamChannel(ch.name, S, l); if (tc === 'full' || (tc && ctx)) up(tv[k].length ? 105 : !listed ? 85 : 50, `${S.t.nick}' own channel${listed && !tv[k].length ? ' (this game may be national TV only)' : ''}`); }
    // (NFL on CBS or FOX on a Sunday afternoon: the station's market decides which game it shows)
    if (!abroad) for (const n of nets) if (hasNetwork(w, n.w, l.key)) up(l.local && n.w.length === 1 && l.local.includes(n.w[0]) ? 75 : 100, `Carries ${n.b}${l.local && n.w.length === 1 && l.local.includes(n.w[0]) ? ' (a local station: it may show another game)' : ''}`);
    for (const [S, k] of [[H, 'home'], [A, 'away']]) {
      if (S.rsn.some((r) => containsRun(w, r))) up(rsnScore(k), rsnWhy(S, k));
      for (const n of listedRegional(k)) if (containsRun(w, n.w)) up(100, `Carries ${n.b}`);
    }
    // a team named (by nickname; a city alone, like a local news station's, only on a basketball channel)
    if (!other && (college ? ctx && (nick(H) || nick(A)) : nick(H) || nick(A) || (ctx && (named(H) || named(A))))) up(45, college ? `Mentions ${label(named(H) ? H : A)}` : `Mentions the ${(named(H) ? H : A).t.nick}`);
    if (l.key === 'nba' ? w.includes('nba') && !/\bWNBA\b/i.test(ch.name) : !other && l.words.some((x) => w.includes(x))) up(35, `${l.label} channel`);
    if (!pts) continue;
    if (l.women && l.own.test(ch.name)) pts += 8;   // (women's games: a channel that says so is surely not the men's game)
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
function slotChannels(game, channels, { catName = () => '', taken = new Set(), max = 30, league } = {}) {
  const l = leagueOf(league || game.league);
  const out = [];
  for (const ch of channels) {
    if (taken.has(ch.id) || /^\s*#/.test(ch.name) || FOREIGN.test(ch.name)) continue;
    const cat = catName(ch.cat);
    if (l.key === 'nba' ? !/\bNBA\b/i.test(cat) || /\bWNBA\b/i.test(cat) : !(l.cat(cat) || l.own.test(ch.name))) continue;
    if (lineup.categoryKind(cat) === 'foreign') continue;
    if (!slotOf(l, ch.name)) continue;
    out.push({ id: ch.id, num: ch.num, name: ch.name, logo: ch.logo || '', quality: '', match: 20, score: 20, why: `${l.label} slot`, slot: true, p: ch.p || 0 });
  }
  // the same number from each provider in turn, so both providers' slots get looked at
  const byP = [0, 1].map((p) => out.filter((c) => c.p === p));
  const mixed = []; for (let i = 0; mixed.length < max && (i < byP[0].length || i < byP[1].length); i++) for (const l of byP) if (l[i] && mixed.length < max) mixed.push(l[i]);
  return mixed;
}

/** Boost channels whose programme guide says this game is on right now / at tip-off. */
async function confirmWithGuide(game, cands, epgFor, top = 10) {
  const l = leagueOf(game.league);
  const from = game.start - 30 * 60 * 1000, to = game.start + (l.key === 'nba' ? GAME_MS : l.gameMs);
  // (a college team by its school: "Kentucky at Louisville", "College Basketball: Duke vs. North Carolina")
  const nicks = [game.home, game.away].map((t) => (l.college ? t.location || t.nick : t.nick)).map((n) => String(n).toLowerCase()).filter(Boolean);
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
      const generic = !named && now.find((p) => l.guide.test(p.title));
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

// ---------- teams, team seasons and box scores (now in lib/sports.js, for every league) ----------
const teams = () => NBA().teams();
const teamSeason = (id, now) => NBA().teamSeason(id, now);
const boxScore = (id) => NBA().boxScore(id);
const standings = () => NBA().standings();
const { normalize, parseTeams, parseStandings, parseSeason, parseBoxScore } = sports;
const DIVISIONS = sports.NBA_DIVISIONS;

module.exports = { parseTeams, parseStandings, parseSeason, parseBoxScore, fetchRange, normalize, matchChannels, slotChannels, confirmWithGuide, rankByQuality, qualityOf, teams, teamSeason, boxScore, standings, DIVISIONS, get _cache() { return NBA()._cache; }, _reset() { NBA()._reset(); }, GAME_MS };
