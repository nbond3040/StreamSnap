'use strict';
/**
 * The standard lineup: out of a provider's tens of thousands of channels, the ~250 US networks a cable or streaming-TV package
 * carries (plus every US sports network), one row each, with the provider's copies of it behind the row best-first.
 *
 * Providers list the same network several times ("US| TNT", "US| TNT(BK)", "US| TNT HD", "TV| TNT ᴿᴬᵂ") and pad their lists with
 * local stations from every city, 24/7 loop channels, other countries and thousands of event slots. None of that is needed to
 * know what a channel is: the name says it, once the decoration (country tag, HD/FHD/4K, frame rate, "backup") is taken off.
 *
 * Category kinds, for what Live TV shows by default:
 *   standard  US/North-American TV channels         local    city stations (ABC/CBS/NBC/FOX… affiliates, Spectrum News)
 *   events    per-game / pay-per-view slots          loops    24/7 shows, free streaming channels, "originals" loops
 *   foreign   any other country
 * The NBA game finder still searches every channel: a local ABC station carries the national ABC game.
 */
const { qualityOf } = require('./nba');
const feed = require('./feed-score');

/** "US| ESPN ᴴᴰ ⁶⁰ᶠᵖˢ" -> "ESPN", "TV| TNT ᴿᴬᵂ" -> "TNT", "US| TNT HD(BK)" -> "TNT". */
// NFKC turns ᴴᴰ ⁶⁰ᶠᵖˢ into HD 60fps; a few small capitals (ᶦ → ɪ) need a hand
const nfkc = (s) => String(s || '').normalize('NFKC').replace(/ɪ/g, 'i').replace(/ʏ/g, 'y').replace(/ɴ/g, 'n').replace(/ʀ/g, 'r');
function normalize(name) {
  let s = nfkc(name).toUpperCase();
  s = s.replace(/^\s*[A-Z0-9+]{1,6}\s*[|:]\s*/, '');            // "US| ", "TV| ", "PRIME| ", and "US: " (another provider's style)
  s = s.replace(/\((?:BK|BACKUP|B|EVENT ONLY|ALT)\)/g, ' ');
  s = s.replace(/\b(?:UHD|FHD|HD|SD|4K|8K|RAW|\d+\s?FPS|HEVC|H265|EAST|VIP|1080P|720P|MULTI|BACKUP)\b/g, ' ');
  s = s.replace(/[^A-Z0-9&+ ]/g, ' ').replace(/\s+/g, ' ').trim();
  return s;
}
const isBackup = (name) => /\((?:bk|backup|b)\)|\bbackup\b/i.test(nfkc(name));

// [name shown, group, other names providers use (already normalized)]. Order within a group is the order on screen.
const G = { sports: 'Sports', rsn: 'Regional sports', news: 'News', ent: 'Entertainment', kids: 'Kids', movies: 'Movies & premium', es: 'Spanish' };
const NETWORKS = [
  ['ESPN', G.sports], ['ESPN2', G.sports, 'ESPN 2'], ['ESPNU', G.sports, 'ESPN U'], ['ESPNews', G.sports, 'ESPN NEWS', 'ESPNEWS'],
  ['ESPN Deportes', G.sports], ['SEC Network', G.sports, 'SECN'], ['ACC Network', G.sports, 'ACCN'], ['Big Ten Network', G.sports, 'BTN', 'B1G NETWORK'],
  ['FS1', G.sports, 'FOX SPORTS 1', 'FS 1'], ['FS2', G.sports, 'FOX SPORTS 2', 'FS 2'], ['TNT', G.sports], ['TBS', G.sports], ['truTV', G.sports, 'TRU TV'],
  ['NBA TV', G.sports, 'NBATV'], ['NFL Network', G.sports], ['NFL RedZone', G.sports, 'NFL REDZONE', 'REDZONE', 'RED ZONE'], ['MLB Network', G.sports],
  ['MLB Strike Zone', G.sports], ['NHL Network', G.sports], ['CBS Sports Network', G.sports, 'CBSSN', 'CBS SPORTS'], ['Golf Channel', G.sports, 'NBC GOLF', 'GOLF'],
  ['Tennis Channel', G.sports, 'TENNIS'], ['beIN Sports', G.sports, 'BEIN SPORTS 1'], ['beIN Sports Xtra', G.sports], ['Fox Soccer Plus', G.sports],
  ['Fox Deportes', G.sports], ['TUDN', G.sports], ['Olympic Channel', G.sports], ['Outdoor Channel', G.sports], ['Sportsman Channel', G.sports],
  ['MotorTrend', G.sports, 'MOTOR TREND'], ['FanDuel TV', G.sports, 'TVG NETWORK', 'TVG'], ['Willow', G.sports, 'WILLOW CRICKET', 'WILLOW SPORTS'],

  // regional sports networks (old names kept: providers rarely rename)
  ['NBC Sports Bay Area', G.rsn, 'NBCS BAY AREA', 'CSN BAY AREA'], ['NBC Sports California', G.rsn, 'NBCS CALIFORNIA', 'CSN CALIFORNIA'],
  ['NBC Sports Boston', G.rsn, 'NBCS BOSTON', 'CSN BOSTON'], ['NBC Sports Philadelphia', G.rsn, 'NBC SPORTS PHILADELFIA', 'NBCS PHILADELPHIA', 'CSN PHILADELPHIA'],
  ['Monumental Sports Network', G.rsn, 'NBC SPORTS WASHINGTON', 'CSN WASHINGTON', 'MONUMENTAL SPORTS'], ['Chicago Sports Network', G.rsn, 'CHSN', 'NBC SPORTS CHICAGO'],
  ['Marquee Sports Network', G.rsn, 'MARQUEE'], ['NESN', G.rsn], ['NESN Plus', G.rsn, 'NESN+'], ['YES Network', G.rsn, 'YES'], ['MSG', G.rsn, 'MSG NETWORK', 'MADISON SQUARE GARDEN'],
  ['MSG Sportsnet', G.rsn, 'MSG PLUS', 'MSG+'], ['SNY', G.rsn, 'SPORTSNET NEW YORK'], ['MASN', G.rsn], ['MASN2', G.rsn, 'MASN 2'],
  ['Altitude Sports', G.rsn, 'ALTITUDE'], ['Space City Home Network', G.rsn, 'SPACE CITY', 'AT&T SPORTSNET SOUTHWEST'], ['Root Sports Northwest', G.rsn, 'ROOT SPORTS'],
  ['Spectrum SportsNet', G.rsn, 'SPORTSNET LA LAKERS', 'SPECTRUM SPORTSNET LA'], ['SportsNet LA', G.rsn, 'SPORTSNET LA DODGERS'], ['SportsNet Pittsburgh', G.rsn, 'AT&T SPORTSNET PITTSBURGH'],
  ['SportsNet Rocky Mountain', G.rsn, 'AT&T SPORTSNET ROCKY MOUNTAIN'], ['Detroit SportsNet', G.rsn], ['BravesVision', G.rsn],
  ...['Detroit', 'Florida', 'Great Lakes', 'Indiana', 'Kansas City', 'Midwest', 'New Orleans', 'North', 'Ohio', 'Oklahoma', 'SoCal', 'South', 'Southeast', 'Southwest', 'Sun', 'West', 'Wisconsin', 'San Diego']
    .map((r) => { const R = r.toUpperCase(); return [`FanDuel Sports ${r}`, G.rsn, `FANDUEL SPORTS NETWORK ${R}`, `FANDUEL SPORTS ${R}`, `FDSN ${R}`, `BALLY SPORTS ${R}`, `FOX SPORTS ${R}`]; }),

  ['CNN', G.news], ['HLN', G.news], ['Fox News', G.news, 'FOX NEWS CHANNEL', 'FNC'], ['Fox Business', G.news, 'FOX BUSINESS NETWORK'], ['MS NOW', G.news, 'MSNBC'],
  ['CNBC', G.news], ['NewsNation', G.news, 'NEWS NATION'], ['Newsmax', G.news, 'NEWSMAX TV'], ['Bloomberg TV', G.news, 'BLOOMBERG'], ['ABC News Live', G.news, 'ABC NEWS'],
  ['CBS News', G.news, 'CBS NEWS 24 7'], ['NBC News Now', G.news], ['Scripps News', G.news, 'NEWSY'], ['C-SPAN', G.news, 'C SPAN', 'C SPAN 1', 'CSPAN'], ['C-SPAN 2', G.news, 'C SPAN 2', 'CSPAN 2'],
  ['The Weather Channel', G.news, 'WEATHER CHANNEL'], ['Fox Weather', G.news], ['BBC News', G.news, 'BBC WORLD NEWS'], ['Court TV', G.news],

  ['A&E', G.ent, 'A & E', 'A AND E'], ['AMC', G.ent], ['Adult Swim', G.ent], ['Animal Planet', G.ent], ['AXS TV', G.ent], ['BBC America', G.ent], ['BET', G.ent], ['BET Her', G.ent],
  ['Bravo', G.ent], ['CMT', G.ent], ['Comedy Central', G.ent], ['Cooking Channel', G.ent], ['Crime & Investigation', G.ent], ['Destination America', G.ent],
  ['Discovery', G.ent, 'DISCOVERY CHANNEL'], ['Discovery Life', G.ent], ['E!', G.ent, 'E', 'E ENTERTAINMENT'], ['Food Network', G.ent], ['Freeform', G.ent], ['Fuse', G.ent],
  ['FX', G.ent], ['FXX', G.ent], ['FYI', G.ent], ['Game Show Network', G.ent, 'GSN'], ['Great American Family', G.ent], ['Hallmark Channel', G.ent, 'HALLMARK'],
  ['Hallmark Family', G.ent, 'HALLMARK DRAMA'], ['HGTV', G.ent], ['History', G.ent, 'HISTORY CHANNEL'], ['IFC', G.ent], ['INSP', G.ent], ['Investigation Discovery', G.ent, 'ID'],
  ['Lifetime', G.ent], ['Logo', G.ent], ['Magnolia Network', G.ent, 'DIY CHANNEL'], ['MTV', G.ent], ['MTV2', G.ent, 'MTV 2'], ['Nat Geo', G.ent, 'NATIONAL GEOGRAPHIC'],
  ['Nat Geo Wild', G.ent], ['OWN', G.ent, 'OPRAH WINFREY NETWORK'], ['Oxygen', G.ent, 'OXYGEN TRUE CRIME'], ['Paramount Network', G.ent, 'PARAMOUNT'], ['Reelz', G.ent, 'REELZCHANNEL'],
  ['Science', G.ent, 'SCIENCE CHANNEL', 'DISCOVERY SCIENCE'], ['Smithsonian Channel', G.ent], ['SundanceTV', G.ent, 'SUNDANCE'], ['Syfy', G.ent, 'SYFYHD'], ['TLC', G.ent],
  ['Travel Channel', G.ent], ['TV Land', G.ent], ['TV One', G.ent], ['UP TV', G.ent, 'UPTV'], ['USA Network', G.ent, 'USA'], ['VH1', G.ent], ['Vice', G.ent, 'VICELAND'],
  ['WE tv', G.ent, 'WE TV', 'WETV'], ['Ovation', G.ent], ['Cleo TV', G.ent], ['Revolt', G.ent], ['Military History', G.ent], ['WWE Network', G.sports, 'WWE'],

  ['Cartoon Network', G.kids], ['Boomerang', G.kids], ['Disney Channel', G.kids], ['Disney Junior', G.kids, 'DISNEY JR'], ['Disney XD', G.kids],
  ['Nickelodeon', G.kids, 'NICK'], ['Nick Jr.', G.kids, 'NICK JR'], ['Nicktoons', G.kids, 'NICK TOONS'], ['TeenNick', G.kids, 'TEEN NICK'], ['Discovery Family', G.kids, 'DISCOVERY FAMILY CHANNEL'],
  ['Universal Kids', G.kids],

  ['HBO', G.movies], ['HBO 2', G.movies, 'HBO2'], ['HBO Signature', G.movies], ['HBO Comedy', G.movies], ['HBO Family', G.movies], ['HBO Zone', G.movies], ['HBO Hits', G.movies], ['HBO Drama', G.movies],
  ['Cinemax', G.movies], ['MoreMax', G.movies, 'CINEMAX MOREMAX'], ['ActionMax', G.movies, 'ACTION MAX', 'CINEMAX ACTION'], ['Showtime', G.movies, 'PARAMOUNT+ WITH SHOWTIME'],
  ['Showtime 2', G.movies], ['Showtime Extreme', G.movies], ['Showtime Showcase', G.movies], ['The Movie Channel', G.movies], ['Starz', G.movies], ['Starz Edge', G.movies],
  ['Starz Cinema', G.movies], ['Starz Comedy', G.movies], ['Starz Encore', G.movies], ['MGM+', G.movies, 'MGM', 'EPIX'], ['MGM+ Hits', G.movies, 'EPIX HITS'], ['TCM', G.movies, 'TURNER CLASSIC MOVIES'],
  ['FXM', G.movies, 'FX MOVIE CHANNEL'], ['LMN', G.movies, 'LIFETIME MOVIE NETWORK', 'LIFETIME MOVIES'], ['Hallmark Mystery', G.movies, 'HALLMARK MOVIES & MYSTERIES', 'HALLMARK MOVIES MYSTERIES'],
  ['Sony Movie Channel', G.movies], ['ScreenPix', G.movies],

  ['Univision', G.es], ['Telemundo', G.es], ['UniMás', G.es, 'UNIMAS'], ['Galavisión', G.es, 'GALAVISION'], ['Universo', G.es, 'NBC UNIVERSO'], ['CNN en Español', G.es, 'CNN EN ESPANOL'],
];
const GROUP_ORDER = [G.sports, G.rsn, G.news, G.ent, G.kids, G.movies, G.es];
const slug = (s) => normalize(s).toLowerCase().replace(/[^a-z0-9]+/g, '-');
const BY_NAME = new Map();
for (const [name, group, ...aliases] of NETWORKS) {
  const net = { key: slug(name), name, group };
  for (const a of [normalize(name), ...aliases]) if (!BY_NAME.has(a)) BY_NAME.set(a, net);
}

// ---- categories ----
const regionOf = (catName) => {
  const m = /^\s*([^|:]{1,12}?)\s*[|:]/.exec(nfkc(catName));
  return m ? m[1].trim().toUpperCase() : '';
};
const US = new Set(['US', 'USA', 'NA']);
function categoryKind(catName) {
  const raw = nfkc(catName).toUpperCase();
  if (!US.has(regionOf(raw))) return 'foreign';
  if (/\b(?:ABC|CBS|FOX|NBC|PBS|CW|CW\/MY|MY|TELEMUNDO|UNIVISION|UNIMAS) NETWORK\b|\bLATIN (?:UNIVISION|UNIMAS)\b|SPECTRUM|\bLOCALS?\b|\bCITY\b/.test(raw)) return 'local';
  if (/24\/7|\bTUBI\b|\bPRIME\b|CINEMANIA|PLUTO|NETFLIX ON AIR|\bRELAX\b|\b(?:HULU|PEACOCK|HBO MAX|DISNEY\+|PARAMOUNT\+) NETWORK\b|^\s*\w+\s*[|:]\s*PARAMOUNT\+\s*$/.test(raw)) return 'loops';
  if (/PPV|PACKAGE|\bNETWORK VIP\b|EVENTS?\b|\bPLUS\b|ESPN PLAY|\bFLO\b|HOCKEY LEAGUE|MARCH MADNESS|NFL NETWORK HULU|MLS NETWORK|\bREPLAY/.test(raw)) return 'events';
  return 'standard';
}

// a city station: the provider's "A3" locals tag, "ATLANTA, GA", a call sign next to a network or in brackets ("FOX HARTFORD (WTIC)",
// "69 NEWS (WFMZ)"), or a network plus a city ("CBS PHILADELPHIA", "ABC7 NEW YORK")
const NET_WORD = /\b(?:ABC|CBS|NBC|FOX|CW|PBS|MY|MYTV|IND|TELEMUNDO|UNIVISION|UNIMAS|NEWS)\b/;
function isLocalChannel(name) {
  const raw = nfkc(name).toUpperCase(), n = normalize(name), w = n.split(' ');
  if (w.includes('A3') || /\b[A-Z][A-Z .]+, [A-Z]{2}\b/.test(raw)) return true;
  if (/\(\s*[KW][A-Z]{2,3}(?:-[A-Z0-9]{1,3})?\s*\)/.test(raw)) return true;
  if (w.some((t) => /^[KW][A-Z]{3}$/.test(t)) && NET_WORD.test(n)) return true;
  if (/^[KW][A-Z]{3}$/.test(n)) return true;   // just a call sign ("WNYC")
  if (/^(?:ABC|CBS|NBC|FOX|CW|PBS|MY ?TV|MY|IND)\s*\d*\s+(?!NEWS|SPORTS|BUSINESS|WEATHER|SOUL|DEPORTES|KIDS|GOLF|SN\b|\+)[A-Z]/.test(n)) return true;
  if (/^(?:ABC|CBS|NBC|FOX|CW|MY)\d+\b/.test(n)) return true;
  return false;
}

/** How good one copy of a network looks before anyone has watched it: measured quality when known, else its name. */
function copyScore(ch) {
  let s = feed.score(ch.id, qualityOf(ch.name)[0]);
  if (isBackup(ch.name)) s -= 25;
  if (/\b25\s?fps\b/i.test(nfkc(ch.name))) s -= 3;
  return s;
}

/** The copies of one network, best first: by what each was measured to send, how steady it and its provider have been, and how fast the
 *  provider answers (lib/feed-score.js, lib/livehistory.js), so whichever provider is the better one for this channel comes first. */
const rank = (copies) => copies.map((c) => ({ c, s: copyScore(c) })).sort((a, b) => b.s - a.s || a.c.num - b.c.num).map((x) => x.c);

/**
 * @returns { lineup: [{ key, name, group, ids: [best copy first] }], kinds: { categoryId: kind } }
 * Only channels in US/North-American categories count; West-coast feeds (a different schedule) and local stations don't.
 */
function build(categories, channels) {
  const kinds = {};
  for (const c of categories) kinds[c.id] = categoryKind(c.name);
  const rows = new Map();
  for (const ch of channels) {
    const kind = kinds[ch.cat];
    if (kind !== 'standard' && kind !== 'events' && kind !== 'loops') continue;   // US categories; event/loop lists hold a few real networks too
    const net = BY_NAME.get(normalize(ch.name));
    if (!net) continue;
    if (!rows.has(net.key)) rows.set(net.key, { ...net, copies: [] });
    rows.get(net.key).copies.push(ch);
  }
  const order = new Map(NETWORKS.map(([name], i) => [slug(name), i]));
  const lineup = [...rows.values()]
    .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || order.get(a.key) - order.get(b.key))
    .map((r) => ({ key: r.key, name: r.name, group: r.group, ids: rank(r.copies).map((c) => c.id) }));
  // local stations filed in plain US categories (a "WABC NEW YORK" under US| ENTERTAINMENT): out of the list and search by default
  const localIds = channels.filter((ch) => kinds[ch.cat] === 'standard' && isLocalChannel(ch.name)).map((ch) => ch.id);
  return { lineup, kinds, localIds };
}

module.exports = { build, rank, copyScore, normalize, nfkc, categoryKind, isLocalChannel, regionOf, NETWORKS, GROUP_ORDER };
