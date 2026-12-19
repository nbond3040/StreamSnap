'use strict';
/* Games, teams, standings, a team's season and box scores for each league in lib/leagues.js, from ESPN's public service (no key).
   Grew out of the NBA tab: the same shapes serve every league, so one engine per league holds its own caches.

   College leagues list only the Top 25 and featured games on the scoreboard unless asked for a whole division (`groups`), and have
   hundreds of teams: those come grouped by conference from the standings. Teams carry their AP rank where the scoreboard gives one. */
const leagues = require('./leagues');

const FRESH_MS = 5 * 60 * 1000, LIVE_MS = 30 * 1000, STALE_MS = 6 * 3600 * 1000;
const ROOT = () => process.env.STREAMSNAP_ESPN_URL || 'https://site.api.espn.com/apis/site/v2/sports';
/** The service address for a league (the NBA's can be pointed elsewhere on its own, as the tests always have). */
const baseOf = (l) => (l.key === 'nba' && process.env.STREAMSNAP_NBA_URL) || `${ROOT()}/${l.espn}`;

const ymd = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`; };
const scoreOf = (s) => {
  if (s == null || s === '') return null;
  const n = typeof s === 'object' ? Number(s.value ?? s.displayValue) : Number(s);
  return Number.isFinite(n) ? n : null;
};
const logoOf = (t) => (typeof t.logo === 'string' && /^https?:\/\//.test(t.logo) ? t.logo : ((t.logos || []).find((l) => /^https?:\/\//.test(l.href || '')) || {}).href || '');
const hex = (c) => (/^[0-9a-f]{6}$/i.test(String(c || '')) ? `#${c}` : '');

function team(c) {
  const t = c.team || {};
  const rank = Number(((c.curatedRank || {}).current) ?? c.rank);
  return {
    id: String(t.id || ''), abbr: t.abbreviation || '', name: t.displayName || '', nick: t.shortDisplayName || t.name || '',
    // college: the school ("Kentucky") and its mascot ("Wildcats"), which many schools share; channels name the school
    location: t.location || '', mascot: t.name || '',
    logo: logoOf(t), color: hex(t.color), alt: hex(t.alternateColor),
    // the scoreboard gives scores as "104", team schedules as { value: 104, displayValue: "104" }
    score: scoreOf(c.score), record: ((c.records || c.record || [])[0] || {}).summary || ((c.records || c.record || [])[0] || {}).displayValue || '',
    winner: !!c.winner, ...(rank >= 1 && rank <= 25 ? { rank } : {}),
  };
}

/** One ESPN event -> the small shape the pages use. */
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
  const notes = (comp.notes || []).map((n) => n.headline).filter(Boolean);   // "College Football Playoff Semifinal at the Rose Bowl"
  return {
    id: String(ev.id), start, state, detail: st.shortDetail || st.description || '', postponed: /postponed|canceled|cancelled/i.test(st.description || st.detail || ''),
    home: team(home), away: team(away), broadcasts: [...names], tv: { national: [...tv.national], home: [...tv.home], away: [...tv.away] }, venue: ((comp.venue || {}).fullName) || '',
    ...(notes.length ? { note: notes[0] } : {}), ...(comp.neutralSite ? { neutral: true } : {}),
  };
}

// ---------- teams, standings ----------
// NBA conferences and divisions (stable since 2004), by ESPN abbreviation: how its team grid has always been laid out
const NBA_DIVISIONS = {
  East: { Atlantic: ['BOS', 'BKN', 'NY', 'PHI', 'TOR'], Central: ['CHI', 'CLE', 'DET', 'IND', 'MIL'], Southeast: ['ATL', 'CHA', 'MIA', 'ORL', 'WSH'] },
  West: { Northwest: ['DEN', 'MIN', 'OKC', 'POR', 'UTAH'], Pacific: ['GS', 'LAC', 'LAL', 'PHX', 'SAC'], Southwest: ['DAL', 'HOU', 'MEM', 'NO', 'SA'] },
};
const nbaDivisionOf = (abbr) => { for (const [conf, ds] of Object.entries(NBA_DIVISIONS)) for (const [div, l] of Object.entries(ds)) if (l.includes(abbr)) return { conf, div }; return null; };

/** Every team's record and place: id -> { wins, losses, ties, otl, seed, streak, conf, div }. The NBA's conferences come out as
 *  'East' / 'West'; other leagues' as the standings name them (a conference, then a division where there is one). */
function parseStandings(j, l = leagues.get('nba')) {
  const out = new Map();
  const walk = (node, conf, div, depth) => {
    const name = String(node.name || node.abbreviation || '');
    let c = conf, d = div;
    if (l.key === 'nba') c = /east/i.test(String(node.abbreviation || node.name || '')) ? 'East' : /west/i.test(String(node.abbreviation || node.name || '')) ? 'West' : conf;
    else if (depth === 1) c = name;
    else if (depth >= 2) d = name;
    for (const e of ((node.standings || {}).entries) || []) {
      const stat = (n) => ((e.stats || []).find((x) => x.name === n || x.type === n) || {});
      // (college football lists wins and the overall record, "11-2", but no losses)
      const overall = String(((e.stats || []).find((x) => x.type === 'total' || x.name === 'overall') || {}).displayValue || '').split('-').map(Number);
      const w = Number.isFinite(Number(stat('wins').value)) ? Number(stat('wins').value) : overall[0];
      const lo = Number.isFinite(Number(stat('losses').value)) ? Number(stat('losses').value) : overall[1];
      if (!e.team || !Number.isFinite(w) || !Number.isFinite(lo)) continue;
      const ties = Number(stat('ties').value) || 0, otl = Number(stat('otLosses').value ?? stat('overtimeLosses').value) || 0;
      out.set(String(e.team.id), { wins: w, losses: lo, ...(ties ? { ties } : {}), ...(otl ? { otl } : {}), seed: Number(stat('playoffSeed').value) || null, streak: stat('streak').displayValue || '',
        conf: c || null, ...(l.key !== 'nba' && d ? { div: d } : {}) });
    }
    for (const ch of node.children || []) walk(ch, c, d, depth + 1);
  };
  walk(j || {}, null, null, 0);
  return out;
}

/** All teams: { id, abbr, name, short, location, color, alt, logo, conf, div, wins, losses… }, by name. College: only the teams in
 *  the standings (the teams list holds every school ESPN covers, a thousand and more). */
function parseTeams(j, st, l = leagues.get('nba')) {
  const list = (((((j.sports || [])[0] || {}).leagues || [])[0] || {}).teams || []).map((x) => x.team || x).filter((t) => t && t.id && t.isActive !== false);
  return list.map((t) => {
    const rec = st.get(String(t.id)), d = l.key === 'nba' ? nbaDivisionOf(t.abbreviation || '') : null;
    return {
      id: String(t.id), abbr: t.abbreviation || '', name: t.displayName || '', short: t.shortDisplayName || t.name || '', location: t.location || '', mascot: t.name || '',
      color: hex(t.color), alt: hex(t.alternateColor), logo: logoOf(t),
      conf: (d && d.conf) || (rec && rec.conf) || '', div: (d && d.div) || (rec && rec.div) || '',
      ...(rec ? { wins: rec.wins, losses: rec.losses, ...(rec.ties ? { ties: rec.ties } : {}), ...(rec.otl ? { otl: rec.otl } : {}), seed: rec.seed, streak: rec.streak } : {}),
    };
  }).filter((t) => !l.college || !st.size || st.has(t.id)).sort((a, b) => a.name.localeCompare(b.name));
}

function parseSeason(id, reg, post) {
  const games = [...(reg.events || []), ...((post && post.events) || [])].map(normalize).filter(Boolean)
    .filter((g, i, a) => a.findIndex((x) => x.id === g.id) === i).sort((a, b) => a.start - b.start);
  const t = reg.team || {};
  // the record ESPN states; if it doesn't, count the finished games
  let w = 0, lo = 0;
  for (const g of games) if (g.state === 'final') { const us = g.home.id === String(id) ? g.home : g.away; us.winner ? w++ : lo++; }
  return {
    team: { id: String(id), abbr: t.abbreviation || '', name: t.displayName || '', color: hex(t.color), logo: logoOf(t),
      record: t.recordSummary || (w + lo ? `${w}-${lo}` : ''), standing: t.standingSummary || '', season: ((reg.season || {}).displayName) || '' },
    games,
  };
}

/** A game's box score: the line score per period (named for the sport), and each team's player stats in the sport's groups
 *  (basketball: one table; football: passing, rushing, receiving…; hockey: skaters and goalies; baseball: batting and pitching).
 *  The first group is also given flat (labels / athletes / totals), as the NBA tab and the phone app read it. */
function parseBoxScore(eventId, j, l = leagues.get('nba')) {
  const comp = ((j.header || {}).competitions || [])[0] || {};
  const st = (comp.status || {}).type || {};
  const players = new Map();
  for (const p of (j.boxscore || {}).players || []) {
    const groups = (p.statistics || []).map((s) => ({
      name: s.text || s.displayName || (s.name ? s.name.replace(/^./, (c) => c.toUpperCase()) : ''),
      labels: s.labels || s.names || [],
      athletes: (s.athletes || []).map((a) => {
        const at = a.athlete || {};
        return { name: at.displayName || at.shortName || '', short: at.shortName || at.displayName || '', pos: (at.position || {}).abbreviation || '', jersey: at.jersey || '',
          starter: !!a.starter, dnp: !!a.didNotPlay || !(a.stats || []).length, reason: a.reason || '', stats: (a.stats || []).map(String) };
      }),
      totals: (s.totals || []).map(String),
    })).filter((g) => g.labels.length || g.athletes.length);
    const first = groups[0] || { labels: [], athletes: [], totals: [] };
    players.set(String((p.team || {}).id), { labels: first.labels, athletes: first.athletes, totals: first.totals, groups });
  }
  const teamsOut = (comp.competitors || []).map((c) => {
    const t = c.team || {};
    const pl = players.get(String(t.id || c.id)) || { labels: [], athletes: [], totals: [], groups: [] };
    return { id: String(t.id || c.id || ''), abbr: t.abbreviation || '', name: t.displayName || '', logo: logoOf(t), homeAway: c.homeAway || '', score: scoreOf(c.score), winner: !!c.winner,
      lines: (c.linescores || []).map((x) => String(x.displayValue ?? x.value ?? '')), ...pl };
  }).sort((a, b) => (a.homeAway === 'away' ? -1 : 1) - (b.homeAway === 'away' ? -1 : 1));
  const n = Math.max(0, ...teamsOut.map((t) => t.lines.length));
  return { id: String(eventId), start: Date.parse(comp.date) || null, state: st.state === 'in' ? 'live' : st.state === 'post' ? 'final' : 'scheduled', detail: st.shortDetail || st.detail || '',
    periods: leagues.periodNames(l.periods, n), teams: teamsOut };
}

// ---------- one league's service, with its own caches ----------
function engine(l) {
  const what = l.name;
  const cache = new Map();          // "from-to" -> { at, games, live }
  const chunkCache = new Map();     // "dates" key -> { at, events, live }
  const memo = new Map();           // url -> { at, ttl, value }
  // Requests are made per week (Sunday-aligned, so neighbouring months share them) or, when the service accepts it, as one range.
  // Which one works is learned once and remembered, so a refusing service isn't asked twice.
  // (college: the service refuses a range or a week when asked for a whole division, so those go a day at a time from the start)
  let mode = l.groups ? 'day' : 'range';   // 'range' -> 'week' -> 'day' (only ever steps down)
  const WEEK = 7 * 86400000;
  const startOfWeek = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay()); };
  const extra = l.groups ? `&groups=${l.groups}&limit=500` : '';

  async function getEvents(key) {
    const url = `${baseOf(l)}/scoreboard?dates=${key}${extra}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
    if (!r.ok) {
      const body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
      throw Object.assign(new Error(`The ${what} schedule service answered ${r.status} for dates=${key}${body ? ` (${body})` : ''}`), { status: r.status });
    }
    return ((await r.json()).events || []);
  }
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
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, keys.length) }, async () => { while (i < keys.length) await fn(keys[i++]); }));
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
    if (!ok) throw lastErr || new Error(`The ${what} schedule service refused the request`);
    return [...out.values()];
  }
  /** Every game from `fromMs` to `toMs` (whole UTC days), oldest first. */
  async function fetchRange(fromMs, toMs, now = Date.now()) {
    const key = `${ymd(fromMs)}-${ymd(toMs)}`;
    const hit = cache.get(key);
    if (hit && now - hit.at < (hit.live ? LIVE_MS : FRESH_MS)) return hit.games;
    try {
      const games = (await eventsFor(fromMs, toMs, now)).map(normalize).filter(Boolean).map((g) => ({ ...g, league: l.key })).sort((a, b) => a.start - b.start);
      cache.set(key, { at: now, games, live: games.some((g) => g.state === 'live') });
      if (cache.size > 40) cache.delete(cache.keys().next().value);
      return games;
    } catch (e) {
      if (hit && now - hit.at < STALE_MS) return hit.games;   // stale schedule beats an error page
      throw e;
    }
  }

  async function getUrl(url, ttl, label) {
    const hit = memo.get(url), now = Date.now();
    if (hit && now - hit.at < hit.ttl) return hit.value;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
      if (!r.ok) throw Object.assign(new Error(`The ${what} ${label} service answered ${r.status}`), { status: r.status });
      const value = await r.json();
      memo.set(url, { at: now, ttl: typeof ttl === 'function' ? ttl(value) : ttl, value });
      if (memo.size > 300) memo.delete(memo.keys().next().value);
      return value;
    } catch (e) {
      if (hit && now - hit.at < STALE_MS) return hit.value;
      throw e;
    }
  }
  const getJson = (path, ttl, label) => getUrl(`${baseOf(l)}${path}`, ttl, label);

  /** The standings (one level up from the rest: …/apis/v2/… rather than …/apis/site/v2/…). Unreadable: an empty map, and the
   *  team grid shows no records. */
  async function standings() {
    try {
      const base = baseOf(l);
      const url = /\/apis\/site\/v2\//.test(base) ? base.replace('/apis/site/v2/', '/apis/v2/') + '/standings' : `${base}/standings`;
      return parseStandings(await getUrl(url + (l.standings || (l.groups ? `?group=${l.groups}` : '')), FRESH_MS * 2, 'standings'), l);
    } catch { return new Map(); }
  }
  async function teams() {
    const [j, st] = await Promise.all([getJson(`/teams${l.college ? '?limit=1000' : ''}`, 24 * 3600 * 1000, 'teams'), standings()]);
    return parseTeams(j, st, l);
  }
  /** One team's season: the team (with its record) and every game, oldest first. */
  async function teamSeason(id, now = Date.now()) {
    if (!/^\d{1,8}$/.test(String(id))) throw Object.assign(new Error('bad team'), { status: 400 });
    const live = (j) => (j.events || []).some((e) => ((((e.competitions || [])[0] || {}).status || e.status || {}).type || {}).state === 'in');
    const ttl = (j) => (live(j) ? LIVE_MS : FRESH_MS);
    const reg = await getJson(`/teams/${id}/schedule?seasontype=2`, ttl, 'team schedule');
    const post = (l.post || []).includes(new Date(now).getUTCMonth()) ? await getJson(`/teams/${id}/schedule?seasontype=3`, ttl, 'team schedule').catch(() => ({})) : {};
    const out = parseSeason(id, reg, post);
    for (const g of out.games) g.league = l.key;
    return out;
  }
  async function boxScore(eventId) {
    if (!/^\d{1,12}$/.test(String(eventId))) throw Object.assign(new Error('bad game'), { status: 400 });
    const j = await getJson(`/summary?event=${eventId}`, (v) => (((((((v.header || {}).competitions || [])[0] || {}).status || {}).type || {}).state === 'post') ? 24 * 3600 * 1000 : 20000), 'box score');
    return parseBoxScore(eventId, j, l);
  }
  return { league: l, fetchRange, teams, teamSeason, boxScore, standings, _cache: cache, _reset() { cache.clear(); chunkCache.clear(); memo.clear(); mode = l.groups ? 'day' : 'range'; } };
}

const engines = new Map();
/** The service for league `key` (one per league, made on first use); null for a league there isn't. */
function league(key) {
  const l = leagues.get(key);
  if (!l) return null;
  if (!engines.has(l.key)) engines.set(l.key, engine(l));
  return engines.get(l.key);
}

module.exports = { league, normalize, parseTeams, parseStandings, parseSeason, parseBoxScore, NBA_DIVISIONS, _engines: engines };
