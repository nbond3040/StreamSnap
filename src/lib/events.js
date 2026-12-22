'use strict';
/**
 * Live events from a provider's event slots: thousands of channels whose names say what's on them, in a handful of styles:
 *
 *   NEXT | MIA - HEAT VS WAS - WIZARDS | Thu 03 Dec 18:30 EST (US) | 8K EXCLUSIVE | US: NBA PASS PPV 1
 *   Next | Kings vs. Suns | all | 03-12-2026 | 00:00 (GMT) | 8K EXCLUSIVE | US: SOCCER PPV 10
 *   Detroit Pistons vs Memphis Grizzlies @ Dec 2 7:00 PM :NBA  01
 *   US (Peacock 007) | Minnesota vs. Notre Dame (2026-12-04 19:00:00)          (also ESPN+, FloSports, Apple MLS: Eastern time)
 *   (FLSP 005) | hoops:  Bowling Green vs UNC Wilmington _ Women`s (Bowling Green vs UNCW) (2026-12-03 10:45:00)
 *   NHL | 06 - 7:30pm Islanders @ Flyers          UEFA | 05 - Olympiakos vs AC Milan 17:45pm          LIVE EVENT 02 - 11am Power Slap 28
 *   Celtics vs. Spurs | all | 8K EXCLUSIVE | US: SOCCER PPV 69                  (on now, no time given)
 *
 * and empty slots in a dozen disguises ("- NO EVENT STREAMING -", ":Disney+ USA 259", "TC+ 81:", "End | ..."), which are skipped.
 * The same game sits in several slots (NBA Pass, the NBA package, a "soccer" PPV slot): those become one event with several feeds.
 *
 * The provider's clocks don't agree with each other (one style's "EST" is an hour off another's for the same game), so the start
 * time of a game ESPN knows comes from ESPN, and each category's error is measured on those games and applied to the rest of it.
 */
const lineup = require('./lineup');
const { qualityOf } = require('./nba');
const feed = require('./feed-score');

// ---------- time ----------
const ZONES = { EST: 'America/New_York', EDT: 'America/New_York', ET: 'America/New_York', CST: 'America/Chicago', CDT: 'America/Chicago', CT: 'America/Chicago',
  PST: 'America/Los_Angeles', PDT: 'America/Los_Angeles', PT: 'America/Los_Angeles', GMT: 'UTC', UTC: 'UTC', BST: 'Europe/London', UK: 'Europe/London', CET: 'Europe/Paris' };
// Making a time-zone formatter is slow (tens of microseconds): one was made for every channel name with a time in it, and reading
// the Events slots of two providers' lists took the app's server 3-4 s (a freeze, each time the background quality check rebuilt its
// list). One formatter per zone, and each zone's offset remembered per quarter hour (daylight saving changes on the hour).
const fmts = new Map();
const fmt = (tz, opts) => { const k = tz + JSON.stringify(opts); if (!fmts.has(k)) fmts.set(k, new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts })); return fmts.get(k); };
const offsets = new Map();
const offsetMin = (ms, tz) => {
  const k = `${tz}|${Math.floor(ms / 900000)}`;
  let v = offsets.get(k);
  if (v == null) {
    const p = {}; for (const x of fmt(tz, { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(ms)) p[x.type] = x.value;
    v = (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) - Math.floor(ms / 60000) * 60000) / 60000;
    if (offsets.size > 5000) offsets.clear();
    offsets.set(k, v);
  }
  return v;
};
/** A wall-clock time in a time zone -> epoch ms (daylight saving included). */
function zoned(y, mo, d, h, mi, tz = 'America/New_York') {
  const guess = Date.UTC(y, mo, d, h, mi);
  let t = guess - offsetMin(guess, tz) * 60000;
  const again = offsetMin(t, tz);
  if (guess - again * 60000 !== t) t = guess - again * 60000;
  return t;
}
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** A date written without a year: the year that puts it nearest to now. */
function nearestYear(mo, d, h, mi, tz, now) {
  const y = new Date(now).getUTCFullYear();
  return [y - 1, y, y + 1].map((yy) => zoned(yy, mo, d, h, mi, tz)).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
}
const hour12 = (h, ap) => (ap ? (+h % 12) + (/p/i.test(ap) ? 12 : 0) : +h);
/** Today's date in a time zone, as [y, m, d]. */
function todayIn(tz, now) {
  const p = {}; for (const x of fmt(tz, { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)) p[x.type] = x.value;
  return [+p.year, +p.month - 1, +p.day];
}

// ---------- names ----------
const EMPTY = /NO EVENT|^\s*[-–]?\s*$|^\s*:|:\s*$|^\s*(?:TC\+|NCAAF|NCAAB|MLB|NBA|NHL|NFL|MILB|FLO RACING|PARAMOUNT\+|MARCH MADNESS)\s*\d+\s*:?\s*$/i;
const clean = (s) => lineup.nfkc(s).replace(/[⁦-⁩​-‏]/g, '').replace(/`/g, '\'').replace(/\s+/g, ' ').trim();

/**
 * One channel name -> { title, start (ms) | null, tz: how the time was written, status: 'end' | 'next' | '', tag: the provider's
 * sport word ("hoops"), country } or null when the slot holds nothing.
 */
function parse(rawName, now = Date.now()) {
  const name = clean(rawName);
  if (!name || /NO EVENT/i.test(name)) return null;
  let m;
  // 1) "… | Title (2026-12-04 19:00:00)": Peacock, ESPN+, FloSports, Apple MLS, Stan
  if ((m = /^(.*?)\|\s*(.+?)\s*\((\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)(?::\d\d)?\)\s*$/.exec(name))) {
    const country = (/^\s*([A-Z]{2})\s*\(/.exec(m[1]) || [])[1] || 'US';
    let title = m[2], tag = '';
    const t = /^([a-z][a-z ]{2,20}):\s+(.+)$/i.exec(title);
    if (t) { tag = t[1].toLowerCase(); if (KNOWN_TAG.test(tag)) title = t[2]; }   // "hoops: A vs B"; but keep "UFC Fight Night: A vs B" whole
    title = title.replace(/\s*\([^()]*\)\s*$/, '').replace(/\s+\w{3} \d\d? \d{1,2}:\d\d\s*[AP]M ET\s*$/i, '').replace(/\s+_\s+/g, ' · ');
    if (!title.trim()) return null;
    return { title: title.trim(), start: zoned(+m[3], +m[4] - 1, +m[5], +m[6], +m[7]), tz: 'paren', status: '', tag, country };
  }
  // 2) "Away vs Home @ Dec 2 7:00 PM :NBA 01", and the same shape from other services: "Gonzaga at Washington State @ Nov 19 9:00 PM
  //    :Fubo US 11", "Basketball: Nebraska at Creighton @ Dec 5 12:30 PM :MAX US 01", "World Rugby: Cape Town Day 1 @ Dec 5 3:15 AM
  //    :Paramount+ 01", 24-hour "@ Nov 19 05:00 :FOX ONE 01" (the last "@ <month> <day>" is the time; "News @ 10AM" in a title stays)
  //    (and "… @ Dec 4 19:00 PM - Ischgl Trophy :Tennis 01": the competition after the time)
  if ((m = /^(.+)\s@\s*([A-Za-z]{3})\w* (\d{1,2}) (\d{1,2}):(\d\d)\s*([AP]M)?\s*(?:-\s*([^:@]+?)\s*)?(:\s*[^:@]*)?$/i.exec(name)) && MONTHS[m[2].toLowerCase()] != null
    && (m[8] || /\bvs?\.?\s|\sat\s/i.test(m[1]))) {
    let title = m[1].trim() + (m[7] ? ` · ${m[7].trim()}` : ''), tag = '';
    const t = /^([a-z][a-z ]{2,20}):\s+(.+)$/i.exec(title);
    if (t && KNOWN_TAG.test(t[1].toLowerCase())) { tag = t[1].toLowerCase(); title = t[2]; }
    const h = +m[4] > 12 || !m[6] ? +m[4] : hour12(m[4], m[6]);   // ("15:15 PM": a 24-hour clock with PM after it)
    return { title, start: nearestYear(MONTHS[m[2].toLowerCase()], +m[3], h, +m[5], 'America/New_York', now), tz: 'at', status: '', tag, country: 'US' };
  }
  // 1b) "florugby: 2026 Ulster Rugby vs Bayonne (Ulster vs Bayonne) (2026-12-12 08:00:00)": format 1 without the slot in front
  if ((m = /^([a-z][a-z ]{2,20}):\s+(.+?)\s*\((\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)(?::\d\d)?\)\s*$/i.exec(name))) {
    const title = m[2].replace(/\s*\([^()]*\)\s*$/, '').replace(/^(?:19|20)\d\d\s+/, '').trim();
    if (title) return { title, start: zoned(+m[3], +m[4] - 1, +m[5], +m[6], +m[7]), tz: 'paren', status: '', tag: m[1].toLowerCase(), country: 'US' };
  }
  // 1c) "Flo (FLSP) 10: 2025 New Jersey Bears vs Pennsylvania Huntsmen - 22/10 11:30" (day/month, Eastern)
  if ((m = /^(.{2,30}?)\s*\d{1,3}\s*:\s*(.+?)\s+-\s+(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d\d)\s*$/.exec(name))) {
    const title = m[2].replace(/^(?:19|20)\d\d\s+/, '').trim();
    if (/[a-z]{3}/i.test(title)) return { title, start: nearestYear(+m[4] - 1, +m[3], +m[5], +m[6], 'America/New_York', now), tz: 'daymonth', status: '', tag: '', country: 'US' };
  }
  // 2b) "MLB 01 | Brewers x Rays start:2026-10-28 00:00:00 stop:…", "NBA 02: Knicks (NYK) x Timberwolves (MIN) start:…",
  //     "wnba: 1 name: A x B start:…" (UTC)
  if ((m = /^(.*?)\s*\bstart:\s*(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/i.exec(name))) {
    const title = m[1].replace(/^\s*[A-Za-z][\w+ ]{0,15}?\s*\d*\s*[:|]\s*/, '').replace(/^\s*\d+\s*/, '').replace(/^name:\s*/i, '')
      .replace(/\s*\((?:[A-Z]{2,4})\)/g, '').replace(/\s+x\s+/gi, ' vs ').trim();
    if (!/[a-z]{3}/i.test(title)) return null;
    return { title, start: Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6]), tz: 'start-utc', status: '', tag: '', country: 'US' };
  }
  // 3) "NHL | 06 - 7:30pm Islanders @ Flyers", "UEFA | 05 - Olympiakos vs AC Milan 17:45pm", "LIVE EVENT 02 - 11am Power Slap 28"
  if ((m = /^(?:([A-Z][A-Z0-9 +]{1,15}?)\s*\|\s*\d+|LIVE EVENT \d+)\s*-\s*(.*)$/i.exec(name))) {
    let rest = m[2].trim(); if (!rest) return null;
    const tz = /UEFA|EPL|PREMIER/i.test(m[1] || '') ? 'Europe/London' : 'America/New_York';
    let h = null, mi = 0, t;
    if ((t = /^(\d{1,2})(?::(\d\d))?\s*([ap]m)\b\s*(.*)$/i.exec(rest))) { h = hour12(t[1], +t[1] > 12 ? '' : t[3]); mi = +(t[2] || 0); rest = t[4]; }
    else if ((t = /^(.*?)\s*\b(\d{1,2}):(\d\d)\s*([ap]m)?\b\s*(.*)$/i.exec(rest))) { h = hour12(t[2], +t[2] > 12 ? '' : t[4]); mi = +t[3]; rest = `${t[1]} ${t[5]}`; }
    rest = rest.replace(/\b(?:TNF|SNF|MNF)\b/g, '').replace(/\s+/g, ' ').trim();
    if (!rest.trim()) return null;
    const [y, mo, d] = todayIn(tz, now);
    return { title: rest.trim(), start: h == null ? null : zoned(y, mo, d, h, mi, tz), tz: 'timeonly', status: '', tag: '', country: 'US' };
  }
  // 3b) "NCAAF 21: 3:30PM Pittsburgh at Notre Dame", "Rugby 1: Bath vs Bristol 7:45pm", "Boxing 3 | Canelo vs Mbilli UK 2:00pm",
  //     "PPV EVENT 03: UFC FN Adesanya vs. Kopylov (12.5 1:00 PM ET)", "FBL - 35 - A vs B 20:00pm", "NFL | 4k - SNF 8:20pm Texans at Steelers"
  if ((m = /^([A-Z][A-Za-z+ ]{1,15}?)\s*(?:\d{1,3}|4k)\s*[:|]\s*(.+)$/i.exec(name)) || (m = /^([A-Z][A-Za-z+ ]{1,15}?)\s*[|-]\s*(?:\d{1,3}|4k)\s*-\s*(.+)$/i.exec(name))) {
    const r = labelled(m[1], m[2], now);
    if (r) return r;
  }
  // 4) pipe-separated: [status |] title | [all |] (Thu 03 Dec 18:30 EST (US) | 03-12-2026 | 00:00 (GMT)) | …
  if (name.includes('|')) {
    const parts = name.split('|').map((p) => p.trim());
    if (/^[A-Z0-9+ ]{1,6}$/.test(parts[0]) && !/^(NEXT|LIVE|END|NOW)$/i.test(parts[0]) && parts.length === 2) return null;   // "US| ESPN HD": a channel
    let status = '';
    if (/^(NEXT|LIVE|END|NOW)$/i.test(parts[0])) status = parts.shift().toLowerCase() === 'end' ? 'end' : 'next';
    // ("BTN+ 1 HD (D): B1G+ | Field Hockey | Ball State at Michigan State | Tue 14 Oct 13:00": the match-up isn't the first part)
    const title = /:\s/.test(parts[0]) && !MATCHUP.test(parts[0]) ? parts.find((x) => MATCHUP.test(x)) || parts[0] : parts[0];
    if (!title || EMPTY.test(title) || !/[a-z]{3}/i.test(title) || /^(?:all|8K EXCLUSIVE)$/i.test(title)) return null;
    let start = null, tz = 'none';
    for (let i = 1; i < parts.length; i++) {
      let d;
      if ((d = /^\w{3} (\d\d?) (\w{3}) (\d\d?):(\d\d)(?: ([A-Z]{2,4})\b|$)/.exec(parts[i])) && MONTHS[d[2].toLowerCase()] != null) {
        start = nearestYear(MONTHS[d[2].toLowerCase()], +d[1], +d[3], +d[4], ZONES[d[5]] || 'America/New_York', now); tz = `label-${d[5] || 'ET'}`; break;
      }
      if ((d = /^(\d\d)-(\d\d)-(\d{4})$/.exec(parts[i])) && parts[i + 1]) {
        const tm = /^(\d\d):(\d\d)\s*\((\w+)\)/.exec(parts[i + 1]);
        if (tm) { start = zoned(+d[3], +d[2] - 1, +d[1], +tm[1], +tm[2], ZONES[tm[3]] || 'UTC'); tz = `label-${tm[3]}`; break; }
      }
    }
    if (start == null && !/\bvs?\.?\s|\s@\s|\sv\s/i.test(title)) return null;   // no time and not a matchup: a label, not an event
    return { title, start, tz, status, tag: '', country: 'US' };
  }
  return null;
}

const MATCHUP = /\bvs?\.?\s|\s@\s|\sat\s|\sx\s/i;
/** "<label> <n>: <rest>" slots: the time can come first or last ("3:30PM …", "… 6pm", "… UK 2:00pm", "(12.5 1:00 PM ET)"). */
function labelled(label, rest, now) {
  rest = rest.trim();
  if (!rest || EMPTY.test(rest)) return null;
  let tz = /UK\b|UEFA|EPL|PREMIER|FBL|RUGBY|BOXING/i.test(`${label} ${rest}`) && /\bUK\b|FBL|UEFA|EPL|RUGBY/i.test(`${label} ${rest}`) ? 'Europe/London' : 'America/New_York';
  let h = null, mi = 0, day = null, t;
  if ((t = /\((\d{1,2})\.(\d{1,2})\s+(\d{1,2}):(\d\d)\s*([AP]M)\s*(ET|PT|CT|UK|GMT)?\)/i.exec(rest))) {   // "(12.5 1:00 PM ET)"
    day = [+t[1] - 1, +t[2]]; h = hour12(t[3], t[5]); mi = +t[4]; if (t[6]) tz = ZONES[t[6].toUpperCase()] || tz; rest = rest.replace(t[0], ' ');
  } else if ((t = /^(\d{1,2})(?::(\d\d))?\s*([ap]m)\b\s*(.*)$/i.exec(rest))) { h = hour12(t[1], +t[1] > 12 ? '' : t[3]); mi = +(t[2] || 0); rest = t[4]; }
  else if ((t = /^(.*?)\s*\b(?:UK\s+)?(\d{1,2})(?::(\d\d))\s*([ap]m)?\s*(.*)$/i.exec(rest)) || (t = /^(.*?)\s*\b(?:UK\s+)?(\d{1,2})()\s*([ap]m)\b\s*(.*)$/i.exec(rest))) {
    h = hour12(t[2], +t[2] > 12 ? '' : t[4]); mi = +(t[3] || 0); rest = `${t[1]} ${t[5]}`;
  }
  rest = rest.replace(/\b(?:TNF|SNF|MNF|UK|ET)\b/g, '').replace(/^\s*4k\s*-\s*/i, '').replace(/\s+x\s+/gi, ' vs ').replace(/\s+/g, ' ').replace(/[\s,-]+$/, '').trim();
  if (!rest || !/[a-z]{3}/i.test(rest) || (h == null && !MATCHUP.test(rest))) return null;   // "NBA: LEAGUE PASS 1": a channel, not an event
  let start = null;
  if (h != null) { if (day) start = nearestYear(day[0], day[1], h, mi, tz, now); else { const [y, mo, d] = todayIn(tz, now); start = zoned(y, mo, d, h, mi, tz); } }
  return { title: rest, start, tz: 'timeonly', status: '', tag: '', country: 'US' };
}

// ---------- what sport, which teams ----------
const TEAMS = {
  nba: [['ATL', 'Atlanta', 'Hawks'], ['BOS', 'Boston', 'Celtics'], ['BKN', 'Brooklyn', 'Nets'], ['CHA', 'Charlotte', 'Hornets'], ['CHI', 'Chicago', 'Bulls'], ['CLE', 'Cleveland', 'Cavaliers|Cavs'],
    ['DAL', 'Dallas', 'Mavericks|Mavs'], ['DEN', 'Denver', 'Nuggets'], ['DET', 'Detroit', 'Pistons'], ['GS', 'Golden State', 'Warriors'], ['HOU', 'Houston', 'Rockets'], ['IND', 'Indiana', 'Pacers'],
    ['LAC', 'LA', 'Clippers'], ['LAL', 'Los Angeles', 'Lakers'], ['MEM', 'Memphis', 'Grizzlies'], ['MIA', 'Miami', 'Heat'], ['MIL', 'Milwaukee', 'Bucks'], ['MIN', 'Minnesota', 'Timberwolves'],
    ['NO', 'New Orleans', 'Pelicans'], ['NY', 'New York', 'Knicks'], ['OKC', 'Oklahoma City', 'Thunder'], ['ORL', 'Orlando', 'Magic'], ['PHI', 'Philadelphia', '76ers|Sixers'], ['PHX', 'Phoenix', 'Suns'],
    ['POR', 'Portland', 'Trail Blazers|Blazers'], ['SAC', 'Sacramento', 'Kings'], ['SA', 'San Antonio', 'Spurs'], ['TOR', 'Toronto', 'Raptors'], ['UTAH', 'Utah', 'Jazz'], ['WSH', 'Washington', 'Wizards']],
  nfl: [['ARI', 'Arizona', 'Cardinals'], ['ATL', 'Atlanta', 'Falcons'], ['BAL', 'Baltimore', 'Ravens'], ['BUF', 'Buffalo', 'Bills'], ['CAR', 'Carolina', 'Panthers'], ['CHI', 'Chicago', 'Bears'],
    ['CIN', 'Cincinnati', 'Bengals'], ['CLE', 'Cleveland', 'Browns'], ['DAL', 'Dallas', 'Cowboys'], ['DEN', 'Denver', 'Broncos'], ['DET', 'Detroit', 'Lions'], ['GB', 'Green Bay', 'Packers'],
    ['HOU', 'Houston', 'Texans'], ['IND', 'Indianapolis', 'Colts'], ['JAX', 'Jacksonville', 'Jaguars'], ['KC', 'Kansas City', 'Chiefs'], ['LV', 'Las Vegas', 'Raiders'], ['LAC', 'Los Angeles', 'Chargers'],
    ['LAR', 'Los Angeles', 'Rams'], ['MIA', 'Miami', 'Dolphins'], ['MIN', 'Minnesota', 'Vikings'], ['NE', 'New England', 'Patriots'], ['NO', 'New Orleans', 'Saints'], ['NYG', 'New York', 'Giants'],
    ['NYJ', 'New York', 'Jets'], ['PHI', 'Philadelphia', 'Eagles'], ['PIT', 'Pittsburgh', 'Steelers'], ['SF', 'San Francisco', '49ers'], ['SEA', 'Seattle', 'Seahawks'], ['TB', 'Tampa Bay', 'Buccaneers|Bucs'],
    ['TEN', 'Tennessee', 'Titans'], ['WSH', 'Washington', 'Commanders']],
  nhl: [['ANA', 'Anaheim', 'Ducks'], ['BOS', 'Boston', 'Bruins'], ['BUF', 'Buffalo', 'Sabres'], ['CGY', 'Calgary', 'Flames'], ['CAR', 'Carolina', 'Hurricanes'], ['CHI', 'Chicago', 'Blackhawks'],
    ['COL', 'Colorado', 'Avalanche'], ['CBJ', 'Columbus', 'Blue Jackets'], ['DAL', 'Dallas', 'Stars'], ['DET', 'Detroit', 'Red Wings'], ['EDM', 'Edmonton', 'Oilers'], ['FLA', 'Florida', 'Panthers'],
    ['LA', 'Los Angeles', 'Kings'], ['MIN', 'Minnesota', 'Wild'], ['MTL', 'Montreal', 'Canadiens'], ['NSH', 'Nashville', 'Predators'], ['NJ', 'New Jersey', 'Devils'], ['NYI', 'New York', 'Islanders'],
    ['NYR', 'New York', 'Rangers'], ['OTT', 'Ottawa', 'Senators'], ['PHI', 'Philadelphia', 'Flyers'], ['PIT', 'Pittsburgh', 'Penguins'], ['SJ', 'San Jose', 'Sharks'], ['SEA', 'Seattle', 'Kraken'],
    ['STL', 'St. Louis', 'Blues'], ['TB', 'Tampa Bay', 'Lightning'], ['TOR', 'Toronto', 'Maple Leafs'], ['UTAH', 'Utah', 'Mammoth|Hockey Club'], ['VAN', 'Vancouver', 'Canucks'],
    ['VGK', 'Vegas', 'Golden Knights'], ['WSH', 'Washington', 'Capitals'], ['WPG', 'Winnipeg', 'Jets']],
  mlb: [['ARI', 'Arizona', 'Diamondbacks|D-backs'], ['ATL', 'Atlanta', 'Braves'], ['BAL', 'Baltimore', 'Orioles'], ['BOS', 'Boston', 'Red Sox'], ['CHC', 'Chicago', 'Cubs'], ['CHW', 'Chicago', 'White Sox'],
    ['CIN', 'Cincinnati', 'Reds'], ['CLE', 'Cleveland', 'Guardians'], ['COL', 'Colorado', 'Rockies'], ['DET', 'Detroit', 'Tigers'], ['HOU', 'Houston', 'Astros'], ['KC', 'Kansas City', 'Royals'],
    ['LAA', 'Los Angeles', 'Angels'], ['LAD', 'Los Angeles', 'Dodgers'], ['MIA', 'Miami', 'Marlins'], ['MIL', 'Milwaukee', 'Brewers'], ['MIN', 'Minnesota', 'Twins'], ['NYM', 'New York', 'Mets'],
    ['NYY', 'New York', 'Yankees'], ['ATH', 'Oakland', 'Athletics|A\'s'], ['PHI', 'Philadelphia', 'Phillies'], ['PIT', 'Pittsburgh', 'Pirates'], ['SD', 'San Diego', 'Padres'], ['SF', 'San Francisco', 'Giants'],
    ['SEA', 'Seattle', 'Mariners'], ['STL', 'St. Louis', 'Cardinals'], ['TB', 'Tampa Bay', 'Rays'], ['TEX', 'Texas', 'Rangers'], ['TOR', 'Toronto', 'Blue Jays'], ['WSH', 'Washington', 'Nationals']],
  wnba: [['LV', 'Las Vegas', 'Aces'], ['ATL', 'Atlanta', 'Dream'], ['CHI', 'Chicago', 'Sky'], ['CONN', 'Connecticut', 'Sun'], ['DAL', 'Dallas', 'Wings'], ['IND', 'Indiana', 'Fever'],
    ['LA', 'Los Angeles', 'Sparks'], ['MIN', 'Minnesota', 'Lynx'], ['NY', 'New York', 'Liberty'], ['PHX', 'Phoenix', 'Mercury'], ['SEA', 'Seattle', 'Storm'], ['WSH', 'Washington', 'Mystics'],
    ['GS', 'Golden State', 'Valkyries'], ['TOR', 'Toronto', 'Tempo'], ['POR', 'Portland', 'Fire']],
  epl: [['ARS', '', 'Arsenal'], ['AVL', '', 'Aston Villa'], ['BOU', '', 'Bournemouth'], ['BRE', '', 'Brentford'], ['BHA', '', 'Brighton'], ['BUR', '', 'Burnley'], ['CHE', '', 'Chelsea'],
    ['CRY', '', 'Crystal Palace'], ['EVE', '', 'Everton'], ['FUL', '', 'Fulham'], ['LEE', '', 'Leeds'], ['LIV', '', 'Liverpool'], ['MCI', '', 'Man City|Manchester City'],
    ['MUN', '', 'Man United|Man Utd|Manchester United'], ['NEW', '', 'Newcastle'], ['NFO', '', 'Nottingham Forest|Nott\'m Forest'], ['SUN', '', 'Sunderland'], ['TOT', '', 'Tottenham'],
    ['WHU', '', 'West Ham'], ['WOL', '', 'Wolves|Wolverhampton']],
};
const LEAGUE_ORDER = ['nba', 'nfl', 'nhl', 'mlb', 'epl', 'wnba'];
const words = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/'/g, '').split(/[^a-z0-9]+/).filter(Boolean);
const NICKS = {};   // league -> [{ abbr, full, nick: [words] }]
for (const [lg, list] of Object.entries(TEAMS)) {
  NICKS[lg] = list.flatMap(([abbr, city, nicks]) => { const primary = nicks.split('|')[0]; return nicks.split('|').map((n) => ({ abbr, city, primary, full: city ? `${city} ${primary}` : primary, nick: words(n) })); });
}
function runIn(w, run, from = 0) { for (let i = from; i + run.length <= w.length; i++) if (run.every((x, j) => w[i + j] === x)) return i; return -1; }
// a nickname counts only as the pro team: not "Winnipeg Wild U17", "Smiths Falls Jr. Bears" or the G League's "Stockton Kings"
const NOT_PRO = /\bU\d{2}\b|\bJR\b|JUNIOR|\bAAA?\b|HIGH SCHOOL|\bHS\b|G ?LEAGUE|\bWOMEN|ACADEMY|COLLEGE|UNIVERSITY|\bU SPORTS\b|\bACHA\b/i;
const NEUTRAL = new Set(['vs', 'v', 'x', 'at', 'and', 'the', 'hockey', 'football', 'basketball', 'baseball', 'nba', 'nfl', 'nhl', 'mlb', 'wnba', 'network', 'live', 'game', 'tnf', 'snf', 'mnf', 'next', 'preseason', 'playoffs']);
function teamAt(w, t, team) {
  for (let at = runIn(w, t.nick); at >= 0; at = runIn(w, t.nick, at + 1)) {
    const prev = w[at - 1];
    if (at === 0 || NEUTRAL.has(prev) || /^\d/.test(prev) || prev === t.abbr.toLowerCase()) return at;
    const city = words(team.city);
    if (city.length && at >= city.length && city.every((x, j) => w[at - city.length + j] === x)) return at - city.length;
    if (prev === 'la' && /^los angeles$/i.test(team.city)) return at - 1;
  }
  return -1;
}
/** The two teams of a matchup, if both are teams of one league: { league, teams: [{abbr, full, nick}] } in the order written. */
// (the same few thousand names are asked about over and over, by the event list, its clocks and the game cards: answers are kept)
const teamsMemo = new Map();
function teamsOf(title, hint) {
  const key = `${hint || ''}|${title}`;
  if (!teamsMemo.has(key)) { if (teamsMemo.size > 20000) teamsMemo.clear(); teamsMemo.set(key, findTeams(title, hint)); }
  return teamsMemo.get(key);
}
function findTeams(title, hint) {
  if (NOT_PRO.test(title)) return null;
  const w = words(String(title).replace(/\b[A-Z]{2,4} - /g, '').replace(/\s@\s/g, ' at '));   // "Islanders @ Flyers"   // "MIA - HEAT VS WAS - WIZARDS": the provider's own abbreviations
  const found = [];
  for (const lg of LEAGUE_ORDER) {
    const hits = new Map();
    for (const t of NICKS[lg]) { const at = teamAt(w, t, t); if (at >= 0 && !hits.has(t.abbr)) hits.set(t.abbr, { abbr: t.abbr, full: t.full, nick: t.primary, at }); }
    if (hits.size === 2) found.push({ league: lg, teams: [...hits.values()].sort((a, b) => a.at - b.at) });
  }
  // By city when the league is known (its category, or "NHL" in the name) and nothing matched by nickname: "NHL Calgary - Washington",
  // "NHL BOSTON - DETROIT". Only cities with one team in that league (not New York, Los Angeles, Chicago in baseball).
  const lg = hint || (/\b(NBA|NFL|NHL|MLB)\b/i.exec(title) || [])[1]?.toLowerCase();
  if (!found.length && lg && CITIES[lg]) {
    const hits = new Map();
    for (const [city, t] of CITIES[lg]) { const at = runIn(w, city); if (at >= 0 && !hits.has(t.abbr)) hits.set(t.abbr, { abbr: t.abbr, full: t.full, nick: t.primary, at }); }
    if (hits.size === 2) found.push({ league: lg, teams: [...hits.values()].sort((a, b) => a.at - b.at), byCity: true });
  }
  if (!found.length) return null;
  return found.find((f) => f.league === hint) || found[0];
}
const CITIES = {};   // league -> [[city words, team]] for cities with a single team in that league
for (const [lg, list] of Object.entries(NICKS)) {
  const count = new Map(); for (const t of list) count.set(t.city, (count.get(t.city) || new Set()).add(t.abbr));
  CITIES[lg] = list.filter((t, i) => t.city && count.get(t.city).size === 1 && list.findIndex((x) => x.abbr === t.abbr) === i).map((t) => [words(t.city), t]);
}

/** The league a category is for, from its name. */
function leagueOfCategory(cat) {
  const c = String(cat || '').toUpperCase();
  if (/\bWNBA\b/.test(c)) return 'wnba';
  if (/\bNBA\b/.test(c)) return 'nba';
  if (/\bNFL\b/.test(c)) return 'nfl';
  if (/\bNHL\b|HOCKEY/.test(c)) return 'nhl';
  if (/\bMLB\b/.test(c)) return 'mlb';
  if (/NCAAF|B1G|BTN\+/.test(c)) return 'ncaaf';
  if (/NCAAB|MARCH MADNESS/.test(c)) return 'ncaab';
  if (/\bMLS\b|SOCCER|FIFA|DAZN/.test(c)) return 'soccer';
  if (/\bF1\b|RACING|DIRTVISION/.test(c)) return 'racing';
  if (/TENNIS/.test(c)) return 'tennis';
  if (/FITE|TRILLER/.test(c)) return 'fights';
  if (/MILB/.test(c)) return 'milb';
  if (/NFHS/.test(c)) return 'highschool';
  return '';
}
const TAG_SPORT = { hoops: 'basketball', basketball: 'basketball', hockey: 'hockey', wrestling: 'wrestling', football: 'football', baseball: 'baseball', softball: 'softball',
  volleyball: 'volleyball', soccer: 'soccer', golf: 'golf', racing: 'racing', cricket: 'cricket', rugby: 'rugby', lacrosse: 'lacrosse', tennis: 'tennis', track: 'track', swimming: 'swimming' };
const KNOWN_TAG = new RegExp(`^(?:${['ncaa football', 'beach volleyball', 'varsity', 'grappling', 'cheer', 'nhl', 'nba', 'nfl', 'mlb', 'ufc', 'laliga', 'spanish laliga', 'curling'].join('|')}|${Object.keys(TAG_SPORT).join('|')})$`);
function sportOf(title, tag, catLeague) {
  const t = String(title).toUpperCase();
  if (/\bUFC\b|BOXING|\bPFL\b|\bBKFC\b|POWER SLAP|\bBFL\b|FIGHT NIGHT|\bMMA\b|\bBELLATOR\b|\bKICKBOXING\b/.test(t)) return 'fights';
  if (/\bWWE\b|\bAEW\b|\bTNA\b|\bNWA\b/.test(t)) return 'wrestling';
  if (/\bF1\b|FORMULA ?1|GRAND PRIX|\bNASCAR\b|INDYCAR|MOTO ?GP|SPEEDWAY|\bDERBY\b|SUPERCROSS|DIRT NATIONALS/.test(t)) return 'racing';
  if (/\bPGA\b|\bLPGA\b|\bGOLF\b|CHAMPIONS CUP/.test(t)) return 'golf';
  if (TAG_SPORT[tag]) return TAG_SPORT[tag];
  // a sport written first beats the category's ("Ice Hockey (W): Syracuse at Penn State" in a college-football list)
  const lead = /^(?:ice )?(hockey|basketball|soccer|volleyball|wrestling|baseball|softball|lacrosse|swimming|tennis|golf|rugby|cricket)\b/i.exec(String(title));
  if (lead && TAG_SPORT[lead[1].toLowerCase()] && !MAJOR_PRO.has(catLeague)) return TAG_SPORT[lead[1].toLowerCase()];
  if (catLeague) return catLeague;
  if (/PREMIER LEAGUE|\bUEFA\b|CHAMPIONS LEAGUE|LALIGA|LA LIGA|BUNDESLIGA|SERIE A|\bMLS\b|LIGA MX|\bFC\b|\bCF\b|\bSC\b| V\. | V /.test(t)) return 'soccer';
  return 'other';
}
const MAJOR_PRO = new Set(['nba', 'nfl', 'nhl', 'mlb', 'wnba']);
const MAJOR_SPORTS = new Set(['nba', 'nfl', 'nhl', 'mlb', 'wnba', 'epl', 'ncaaf', 'ncaab']);
const SPORT_LABEL = { nba: 'NBA', nfl: 'NFL', nhl: 'NHL', mlb: 'MLB', wnba: 'WNBA', epl: 'Premier League', ncaaf: 'College football', ncaab: 'College basketball', soccer: 'Soccer',
  fights: 'Fights', racing: 'Racing', golf: 'Golf', tennis: 'Tennis', wrestling: 'Wrestling', basketball: 'Basketball', hockey: 'Hockey', football: 'Football', baseball: 'Baseball',
  milb: 'Minor league baseball', highschool: 'High school', other: 'Other' };
const HOURS = { nba: 2.6, wnba: 2.2, nfl: 3.4, ncaaf: 3.6, nhl: 2.7, mlb: 3.2, epl: 2.1, soccer: 2.1, ncaab: 2.3, basketball: 2.3, fights: 5, racing: 3.5, golf: 6, tennis: 3, wrestling: 3 };
const lengthOf = (sport) => (HOURS[sport] || 2.5) * 3600000;

// ---------- feeds ----------
// a commentary language or a multi-camera version of the same event ("UFC Fight Night English", "… en Español", "… Multiview"):
// one event, its versions its feeds, English first
const LANG_WORDS = ['english', 'en', 'em', 'espanol', 'spanish', 'portugues', 'portuguese', 'french', 'francais', 'multiview', 'ingles'];
const OTHER_LANG = /\b(?:en Espa[nñ]ol|em Portugu[eê]s|Portuguese|Spanish|French|Fran[cç]ais|Multiview)\b/i;
function feedScore(ch, catLeague, league) {
  let s = feed.score(ch.id, qualityOf(ch.name)[0], true);
  if (league && catLeague === league) s += 15;                               // the league's own package before a generic PPV slot
  if (/\(ES\)|ESPA[NÑ]OL|DEPORTES|SPANISH|\bLATINO\b/i.test(ch.name) || OTHER_LANG.test(ch.name)) s -= 30;
  return s;
}

/**
 * Every event in the US event categories, merged across slots.
 * @param opts.hidden   category ids the user hid (skipped unless `all`)
 * @param opts.offsets  { categoryId: minutes } measured corrections (see calibrate)
 * @param opts.schedules  { nba|nfl|nhl|mlb|wnba: ESPN games or null }: a listed game gives the start time; a matchup with no game
 *                       nearby is a stale slot or a replay and is dropped (only for leagues whose schedule is known)
 * @returns [{ id, title, sport, sportLabel, major, start, end, timeKnown, feeds: [channel ids], cats: [category names] }]
 */
function collect(categories, channels, { hidden = [], all = false, offsets = {}, schedules = {}, now = Date.now(), horizonMs = 36 * 3600000 } = {}) {
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const skip = all ? new Set() : new Set(hidden.map(String));
  const slots = [];
  const kinds = new Map();   // category id -> its kind (worked out once per category, not once per channel)
  const kindOf = (id, name) => { if (!kinds.has(id)) kinds.set(id, lineup.categoryKind(name)); return kinds.get(id); };
  for (const ch of channels) {
    const cname = catName.get(ch.cat);
    if (kindOf(ch.cat, cname) !== 'events' || skip.has(ch.cat)) continue;
    const p = parse(ch.name, now);
    if (!p || p.status === 'end' || p.country !== 'US') continue;
    const catLeague = leagueOfCategory(cname);
    const match = teamsOf(p.title, catLeague);
    const sport = match ? match.league : sportOf(p.title, p.tag, catLeague);
    let start = p.start;
    if (start != null && offsets[ch.cat]) start += offsets[ch.cat] * 60000;
    let espn = null;
    const sched = match && schedules[match.league];
    if (sched) {
      espn = findGame(sched, match, start, p.tz === 'timeonly' || p.tz === 'none' ? 14 : 3.5, now);
      if (!espn) continue;                                         // not on today's schedule: last week's slot name, or a replay
      start = espn.start;
    }
    slots.push({ ch, cat: ch.cat, cname, catLeague, sport, match, title: p.title, start, timeKnown: start != null, espn });
  }
  // merge: same two teams (or the same words) and starts within three hours of each other
  const keyOf = (s) => (s.match ? `${s.match.league}:${s.match.teams.map((t) => t.abbr).sort().join('-')}` : words(s.title).filter((x) => x.length > 2 && !STOP.has(x)).sort().join(' '));
  const events = [];
  for (const s of slots) {
    const k = keyOf(s);
    if (!k) continue;
    const e = events.find((x) => x.key === k && (x.start == null || s.start == null || Math.abs(x.start - s.start) < 3 * 3600000));
    if (e) { e.slots.push(s); if (e.start == null && s.start != null) e.start = s.start; if (s.espn) e.start = s.start; }
    else events.push({ key: k, slots: [s], start: s.start });
  }
  const out = [];
  for (const e of events) {
    const english = e.slots.filter((s) => !OTHER_LANG.test(s.title));
    const lead = e.slots.find((s) => s.match) || english.find((s) => s.timeKnown) || e.slots.find((s) => s.timeKnown) || english[0] || e.slots[0];
    const sport = lead.sport;
    const end = e.start != null ? e.start + lengthOf(sport) : null;
    if (end != null && end < now) continue;                          // over
    if (e.start != null && e.start > now + horizonMs) continue;      // days away
    const league = lead.match ? lead.match.league : '';
    const feeds = e.slots.map((s) => ({ id: s.ch.id, s: feedScore(s.ch, s.catLeague, league || sport) })).sort((a, b) => b.s - a.s).map((f) => f.id);
    const title = lead.match ? lead.match.teams.map((t) => t.full).join(' vs ') : tidyTitle(lead.title).replace(/[\s:,-]+English$/i, '');
    out.push({ id: `${e.key}@${e.start || 0}`, title, sport, sportLabel: SPORT_LABEL[sport] || sport, major: isMajor(sport, e.slots, title), start: e.start, end, timeKnown: e.start != null,
      espn: !!e.slots.find((s) => s.espn), feeds: [...new Set(feeds)], cats: [...new Set(e.slots.map((s) => s.cname))] });
  }
  return out.sort((a, b) => (a.start ?? now) - (b.start ?? now) || a.title.localeCompare(b.title));
}
const STOP = new Set(['the', 'and', 'vs', 'women', 'womens', 'men', 'mens', 'all', 'live', 'game', 'hoops', 'stream', ...LANG_WORDS]);
const SHOW = /PREVIEW|\bSHOW\b|PODCAST|PRESS CONFERENCE|POSTGAME|PREGAME|REPLAY|HIGHLIGHTS|MAGAZINE|RADIO|\bWRAP|PERFORMANCE VIEW|GAMEDAY|FANTASY|\bTALK\b|INSIDE THE/i;
function isMajor(sport, slots, title) {
  if (SHOW.test(title)) return false;
  if (sport === 'racing') return /\bF1\b|FORMULA|NASCAR|INDYCAR|MOTO ?GP|GRAND PRIX/i.test(title);
  if (sport === 'fights') return /\bUFC\b|BOXING|\bPFL\b|BELLATOR|\bVS\.? /i.test(title) && !/BJJ|GRAPPLING/i.test(title);
  if (sport === 'soccer') return slots.some((s) => /\bMLS\b/i.test(s.cname)) || /PREMIER LEAGUE|UEFA|CHAMPIONS LEAGUE|EUROPA|LALIGA|LA LIGA|BUNDESLIGA|SERIE A|WORLD CUP|\bMLS\b/i.test(title);
  return MAJOR_SPORTS.has(sport);
}
/** "FAIRFIELD VS. LEHIGH" -> "Fairfield vs. Lehigh" (titles in capitals only). */
function tidyTitle(t) {
  let s = String(t).replace(/^(?:NEXT|LIVE)\s*\|\s*/i, '').replace(/\s+/g, ' ').trim();
  if (!/[a-z]/.test(s)) s = s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\bVs\b/g, 'vs').replace(/\b(Ufc|Nba|Nfl|Nhl|Mlb|Wwe|Ncaa|Pga|Lpga|Ii|Iii|Iv)\b/g, (x) => x.toUpperCase());
  return s;
}

const nickOf = (t) => words(t.nick || t.name || '').join(' ');
/** The ESPN game between the same two teams, starting within `hours` of `start` (any game in the next day and a half without one). */
function findGame(games, match, start, hours, now = Date.now()) {
  const want = new Set(match.teams.map((t) => words(t.nick).join(' ')));
  return games.find((g) => want.has(nickOf(g.home)) && want.has(nickOf(g.away)) && !g.postponed && g.state !== 'final'
    && (start == null ? Math.abs(g.start - now) < 36 * 3600000 : Math.abs(g.start - start) < hours * 3600000)) || null;
}

/**
 * How far each category's clock is off: for games ESPN knows, the difference between ESPN's start and the slot's own, per
 * category, rounded to 15 minutes (the median when there are several). Categories with no such games keep what they had.
 */
function calibrate(categories, channels, schedules, now = Date.now()) {
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const diffs = new Map();
  for (const ch of channels) {
    const cname = catName.get(ch.cat);
    if (lineup.categoryKind(cname) !== 'events') continue;
    const p = parse(ch.name, now);
    if (!p || p.start == null || p.tz === 'timeonly') continue;
    const m = teamsOf(p.title, leagueOfCategory(cname));
    const sched = m && schedules[m.league];
    if (!sched) continue;
    const g = sched.find((x) => { const n = new Set(m.teams.map((t) => words(t.nick).join(' '))); return n.has(nickOf(x.home)) && n.has(nickOf(x.away)) && Math.abs(x.start - p.start) < 4 * 3600000; });
    if (!g) continue;
    const d = Math.round((g.start - p.start) / 900000) * 15;
    if (!diffs.has(ch.cat)) diffs.set(ch.cat, []);
    diffs.get(ch.cat).push(d);
  }
  const out = {};
  for (const [cat, list] of diffs) { const s = list.sort((a, b) => a - b); out[cat] = { min: s[s.length >> 1], n: s.length }; }
  return out;
}

module.exports = { parse, collect, calibrate, teamsOf, sportOf, leagueOfCategory, zoned, SPORT_LABEL };
