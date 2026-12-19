'use strict';
/* The sports the app has a tab for, and what differs between them.

   Every league comes from the same public ESPN service (site.api.espn.com/apis/site/v2/sports/<espn>/…), with the same shapes:
   a scoreboard, teams, standings one level up, a team's schedule and a game's summary (lib/sports.js). What differs is how long a
   game lasts, what its periods are called, which games the scoreboard lists by default (college: only the Top 25 and featured
   ones, unless asked for a whole division with `groups`), and the words that tell a channel is about this league rather than
   another (lib/nba.js matches channels to a game with them).

   own      words in a channel's name that say it is this league's ("NBA", "NFL Sunday Ticket")
   ctx      a channel or its category is about this sport (lets a city or a school alone count, and per-league slots be found)
   other    another sport or league named in a channel: not this game, whatever teams it names
   words    the league's own word(s): a channel named with it and nothing else ranks as "an NBA channel"
   slot     a numbered slot that doesn't say what's on ("NFL 03", "NCAAF 12", "NHL CENTER ICE 4"): only its guide can tell
   guide    a programme title that is this sport, generically ("NFL Football", "College Basketball")
   teams    the team table in lib/events.js used to tell another game of the same league in a channel's name ('' for college) */

const H = 3600000;
const SPORT_WORDS = {
  basketball: /BASKETBALL/i, football: /FOOTBALL/i, hockey: /HOCKEY/i, baseball: /BASEBALL/i,
};

const LEAGUES = {
  nba: {
    post: [3, 4, 5],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'NBA', label: 'NBA', espn: 'basketball/nba', sport: 'basketball', icon: 'basketball', gameMs: 3 * H, periods: 'quarters', teams: 'nba',
    own: /\bNBA\b|LEAGUE PASS/i, ctx: /\bNBA\b|BASKETBALL|LEAGUE PASS/i,
    // (exactly the rule the NBA tab always had)
    other: /\b(?:NHL|NFL|MLB|MILB|NCAA[FB]?|WNBA|MLS|EPL|UFC|NASCAR|F1|HOCKEY|FOOTBALL|BASEBALL|SOCCER|RUGBY|VIAPLAY|TELIAPLAY|SPORTSNET\+|SN\+|COLLEGE)\b/i,
    cat: (c) => /\bNBA\b/i.test(c) && !/\bWNBA\b/i.test(c), words: ['nba'], guide: /\bnba\b|\bbasketball\b/i,
  },
  wnba: {
    post: [8, 9],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'WNBA', label: 'WNBA', espn: 'basketball/wnba', sport: 'basketball', icon: 'basketball', gameMs: 2.5 * H, periods: 'quarters', teams: 'wnba',
    own: /\bWNBA\b/i, ctx: /\bWNBA\b|BASKETBALL/i,
    other: /\b(?:NBA|NHL|NFL|MLB|MILB|NCAA[FBMW]?|MLS|EPL|UFC|NASCAR|F1|HOCKEY|FOOTBALL|BASEBALL|SOCCER|RUGBY|COLLEGE|G LEAGUE)\b/i,
    cat: (c) => /\bWNBA\b/i.test(c), words: ['wnba'], guide: /\bwnba\b|\bbasketball\b/i,
  },
  nfl: {
    standings: '?level=3',   // (by division: the default stops at the conferences)
    post: [0, 1],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'NFL', label: 'NFL', espn: 'football/nfl', sport: 'football', icon: 'football', gameMs: 3.6 * H, periods: 'quarters', teams: 'nfl', weekly: true,
    own: /\bNFL\b|SUNDAY TICKET|REDZONE|RED ZONE/i, ctx: /\bNFL\b|FOOTBALL|SUNDAY TICKET|REDZONE/i,
    other: /\b(?:NBA|WNBA|NHL|MLB|MILB|NCAA[FBMW]?|CFB|COLLEGE|XFL|USFL|UFL|CFL|MLS|EPL|UFC|NASCAR|F1|HOCKEY|BASKETBALL|BASEBALL|SOCCER|RUGBY|VIAPLAY|TELIAPLAY|BOWL)\b/i,
    cat: (c) => /\bNFL\b|SUNDAY TICKET/i.test(c), words: ['nfl'], guide: /\bnfl\b|\bfootball\b/i,
    // CBS and FOX show Sunday afternoon games by market: the local station may well have another game on
    local: ['cbs', 'fox'],
  },
  ncaaf: {
    post: [11, 0],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'College football', label: 'CFB', espn: 'football/college-football', sport: 'football', icon: 'football', gameMs: 4 * H, periods: 'quarters', teams: '', weekly: true,
    college: true, groups: '80',   // FBS
    own: /\bNCAAF\b|\bCFB\b|COLLEGE FOOTBALL|NCAA FOOTBALL/i, ctx: /\bNCAAF?\b|\bCFB\b|COLLEGE FOOTBALL|NCAA FOOTBALL|\bBOWL\b|FOOTBALL/i,
    other: /\b(?:NBA|WNBA|NFL|NHL|MLB|MILB|NCAAB|NCAAM|NCAAW|MBB|WBB|MLS|EPL|UFC|NASCAR|F1|HOCKEY|BASKETBALL|BASEBALL|SOFTBALL|VOLLEYBALL|SOCCER|RUGBY|LACROSSE|WRESTLING)\b/i,
    cat: (c) => /NCAAF|\bCFB\b|COLLEGE FOOTBALL|NCAA FOOTBALL|\bNCAA\b|COLLEGE/i.test(c) && !/BASKETBALL|NCAAB/i.test(c), words: ['ncaaf', 'cfb'], guide: /college football|\bncaaf?\b|\bfootball\b/i,
  },
  ncaam: {
    post: [2, 3],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'College basketball', label: 'CBB', espn: 'basketball/mens-college-basketball', sport: 'basketball', icon: 'basketball', gameMs: 2.5 * H, periods: 'halves', teams: '',
    college: true, groups: '50',   // Division I
    own: /\bNCAAB\b|\bNCAAM\b|\bMBB\b|COLLEGE BASKETBALL|NCAA BASKETBALL|MARCH MADNESS/i, ctx: /\bNCAA[BM]?\b|\bMBB\b|COLLEGE BASKETBALL|NCAA BASKETBALL|MARCH MADNESS|BASKETBALL/i,
    other: /\b(?:NBA|WNBA|NFL|NHL|MLB|MILB|NCAAF|NCAAW|CFB|WBB|WOMEN'?S?|MLS|EPL|UFC|NASCAR|F1|HOCKEY|FOOTBALL|BASEBALL|SOFTBALL|VOLLEYBALL|SOCCER|RUGBY|LACROSSE|WRESTLING|BOWL)\b/i,
    cat: (c) => /NCAAB|NCAAM|COLLEGE BASKETBALL|MARCH MADNESS|\bNCAA\b|COLLEGE/i.test(c) && !/FOOTBALL|NCAAF|WOMEN/i.test(c), words: ['ncaab', 'ncaam'], guide: /college basketball|\bncaab?\b|\bbasketball\b/i,
  },
  ncaaw: {
    post: [2, 3],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'Women’s college basketball', label: 'WCBB', espn: 'basketball/womens-college-basketball', sport: 'basketball', icon: 'basketball', gameMs: 2.5 * H, periods: 'quarters', teams: '',
    college: true, groups: '50',
    own: /\bNCAAW\b|\bWBB\b|WOMEN'?S? (?:COLLEGE )?BASKETBALL/i, ctx: /\bNCAAW?\b|\bWBB\b|WOMEN'?S? (?:COLLEGE )?BASKETBALL|BASKETBALL/i,
    other: /\b(?:NBA|WNBA|NFL|NHL|MLB|MILB|NCAAF|NCAAB|NCAAM|CFB|MBB|MEN'?S|MLS|EPL|UFC|NASCAR|F1|HOCKEY|FOOTBALL|BASEBALL|SOFTBALL|VOLLEYBALL|SOCCER|RUGBY|LACROSSE|WRESTLING|BOWL)\b/i,
    cat: (c) => /NCAAW|\bWBB\b|WOMEN/i.test(c) && /BASKETBALL|NCAAW|WBB/i.test(c), words: ['ncaaw', 'wbb'], guide: /women'?s? (?:college )?basketball|\bncaaw\b/i,
    women: true,
  },
  nhl: {
    standings: '?level=3',   // (by division: the default stops at the conferences)
    post: [3, 4, 5],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'NHL', label: 'NHL', espn: 'hockey/nhl', sport: 'hockey', icon: 'hockey', gameMs: 3 * H, periods: 'periods', teams: 'nhl',
    own: /\bNHL\b|CENTER ICE|CENTRE ICE/i, ctx: /\bNHL\b|HOCKEY|CENTER ICE|CENTRE ICE/i,
    other: /\b(?:NBA|WNBA|NFL|MLB|MILB|NCAA[FBMW]?|AHL|OHL|WHL|QMJHL|KHL|SHL|PWHL|MLS|EPL|UFC|NASCAR|F1|BASKETBALL|FOOTBALL|BASEBALL|SOCCER|RUGBY|COLLEGE)\b/i,
    cat: (c) => /\bNHL\b|CENTER ICE|CENTRE ICE/i.test(c), words: ['nhl'], guide: /\bnhl\b|\bhockey\b/i,
  },
  mlb: {
    standings: '?level=3',   // (by division: the default stops at the conferences)
    post: [9, 10],   // months the play-offs (bowls, tournaments) can be on: a team's page asks for those games too
    name: 'MLB', label: 'MLB', espn: 'baseball/mlb', sport: 'baseball', icon: 'baseball', gameMs: 3.5 * H, periods: 'innings', teams: 'mlb',
    own: /\bMLB\b|EXTRA INNINGS/i, ctx: /\bMLB\b|BASEBALL|EXTRA INNINGS/i,
    other: /\b(?:NBA|WNBA|NFL|NHL|MILB|NCAA[FBMW]?|KBO|NPB|MLS|EPL|UFC|NASCAR|F1|HOCKEY|BASKETBALL|FOOTBALL|SOFTBALL|SOCCER|RUGBY|COLLEGE)\b/i,
    cat: (c) => /\bMLB\b|EXTRA INNINGS/i.test(c), words: ['mlb'], guide: /\bmlb\b|\bbaseball\b/i,
  },
};
// college channels show every sport the schools play ("BTN+ | Soccer (W) | Ohio State at Rutgers", "Tennis (M): #2 Ohio State vs #10
// Nebraska"): another sport between the same two schools is not the game
const COLLEGE_OTHER = /\b(?:TENNIS|GOLF|GYMNASTICS|SWIMMING|DIVING|TRACK|ROWING|BOWLING|FENCING|ESPORTS|BEACH|CROSS COUNTRY|SKIING|RIFLE|EQUESTRIAN|WATER POLO|FIELD HOCKEY|ICE HOCKEY|POSTGAME|PRESS CONFERENCE|PREGAME SHOW|HIGHLIGHTS)\b/i;
for (const [key, l] of Object.entries(LEAGUES)) {
  l.key = key;
  if (l.college) {
    const base = l.other, marker = l.women ? /\(M\)|\bMEN'?S\b/i : /\(W\)|\bWOMEN'?S?\b/i;
    l.other = { test: (name) => base.test(name) || COLLEGE_OTHER.test(name) || marker.test(name) };
  }
  // "NFL 03", ":NCAAF 12", "NHL CENTER ICE 4", "MLB EXTRA INNINGS 07": a slot of this league's that says nothing about what's on
  const own = l.words.map((w) => w.toUpperCase()).join('|');
  if (key !== 'nba') l.slot = new RegExp(`^\\s*:?\\s*(?:${own})\\s*(?:PPV|PASS|PACKAGE|GAME|SUNDAY TICKET|CENTER ICE|EXTRA INNINGS|EVENT)?\\s*:?\\s*\\d+\\s*:?\\s*$`, 'i');
}

/** The order leagues are offered in (and listed on the home bar). */
const ORDER = ['nba', 'nfl', 'ncaaf', 'ncaam', 'ncaaw', 'nhl', 'mlb', 'wnba'];
const get = (key) => LEAGUES[String(key || '').toLowerCase()] || null;
const list = () => ORDER.map((k) => LEAGUES[k]);
/** What the browser needs to know about each league. */
const publicList = () => list().map((l) => ({ key: l.key, name: l.name, label: l.label, sport: l.sport, icon: l.icon, college: !!l.college, weekly: !!l.weekly, periods: l.periods }));

/** A league's period labels, for a line score with `n` columns: Q1-Q4 OT 2OT, 1H 2H OT, P1-P3 OT 2OT, 1-9 10 11. */
function periodNames(kind, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    if (kind === 'innings') out.push(String(i + 1));
    else if (kind === 'halves') out.push(i < 2 ? `${i + 1}H` : i === 2 ? 'OT' : `${i - 1}OT`);
    else if (kind === 'periods') out.push(i < 3 ? `P${i + 1}` : i === 3 ? 'OT' : `${i - 2}OT`);
    else out.push(i < 4 ? `Q${i + 1}` : i === 4 ? 'OT' : `${i - 3}OT`);
  }
  return out;
}

module.exports = { LEAGUES, ORDER, get, list, publicList, periodNames, SPORT_WORDS };
