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
  for (const b of comp.broadcasts || []) for (const n of b.names || []) names.add(String(n));
  for (const g of comp.geoBroadcasts || []) { const n = g.media && g.media.shortName; if (n) names.add(String(n)); }
  return {
    id: String(ev.id), start, state, detail: st.shortDetail || st.description || '', postponed: /postponed|canceled|cancelled/i.test(st.description || st.detail || ''),
    home: team(home), away: team(away), broadcasts: [...names], venue: ((comp.venue || {}).fullName) || '',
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

// Broadcaster names ESPN prints -> the words a provider puts in channel names
const NETWORK_ALIASES = { 'amazon prime video': ['prime'], 'prime video': ['prime'], 'nbc sports': ['nbc'], 'espn+': ['espn'], 'abc': ['abc'], 'nba tv': ['nba', 'tv'], 'peacock': ['peacock'] };

function networkWords(b) {
  const k = String(b).toLowerCase().trim();
  return NETWORK_ALIASES[k] || words(b);
}

function containsRun(hay, needle) {
  if (!needle.length) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return true; }
  return false;
}

/**
 * Rank the provider's channels for one game. `channels` is the Xtream list ({id,num,name,logo}).
 * Returns up to `limit` candidates, best first: { id, num, name, logo, quality, score, why }.
 */
function matchChannels(game, channels, limit = 12) {
  const homeNick = words(game.home.nick), awayNick = words(game.away.nick);
  const homeCity = words(game.home.name.replace(game.home.nick, '')), awayCity = words(game.away.name.replace(game.away.nick, ''));
  const nets = game.broadcasts.map((b) => ({ b, w: networkWords(b) })).filter((n) => n.w.length);
  const out = [];
  for (const ch of channels) {
    const w = words(ch.name);
    if (w.length === 0 || /\b(vod|movie|series)\b/i.test(ch.name)) continue;
    let pts = 0, why = '';
    const hNick = containsRun(w, homeNick), aNick = containsRun(w, awayNick);
    const hCity = homeCity.length && containsRun(w, homeCity), aCity = awayCity.length && containsRun(w, awayCity);
    if ((hNick || hCity) && (aNick || aCity)) { pts = 140; why = 'Channel for this game'; }
    else if (hNick || aNick) { pts = 45; why = 'Team channel'; }
    const nbaWord = w.includes('nba');
    // "ESPN" must not light up "ESPN2" or "ESPN Deportes": whole words only, so the extra word makes a different channel
    for (const n of nets) if (pts < 70 && containsRun(w, n.w)) { pts = 70; why = `Carries ${n.b}`; }
    if (!pts && nbaWord) { pts = 35; why = 'NBA channel'; }
    if (!pts) continue;
    if (w.some((t) => ['es', 'esp', 'deportes', 'latino', 'fr', 'de', 'it', 'pt', 'br', 'ar', 'radio'].includes(t))) pts -= 40;   // other-language/audio-only feeds rank lower
    const [qp, ql] = qualityOf(ch.name);
    out.push({ id: ch.id, num: ch.num, name: ch.name, logo: ch.logo || '', quality: ql, match: pts, score: pts + qp, why });
  }
  return out.sort((a, b) => b.score - a.score || a.num - b.num).slice(0, limit);
}

/** Boost channels whose programme guide says this game is on right now / at tip-off. */
async function confirmWithGuide(game, cands, epgFor, top = 10) {
  const from = game.start - 30 * 60 * 1000, to = game.start + GAME_MS;
  const nicks = [game.home.nick, game.away.nick].map((n) => n.toLowerCase());
  await Promise.all(cands.slice(0, top).map(async (c) => {
    try {
      const list = await epgFor(c.id);
      const hit = (list || []).find((p) => p.start < to && p.end > from && (nicks.some((n) => p.title.toLowerCase().includes(n)) || /\bnba\b/i.test(p.title) || /\bbasketball\b/i.test(p.title)));
      if (hit) { c.score += 90; c.guide = hit.title; c.why = 'Guide lists this game'; }
    } catch { /* no guide data: keep the name match */ }
  }));
  return cands.sort((a, b) => b.score - a.score || a.num - b.num);
}

/** Re-rank candidates with measured quality (lib/chanquality.js) where it's known, in place of the guess from the channel's name. */
function rankByQuality(cands, cq) {
  for (const c of cands) {
    const q = cq.get(c.id);
    if (!q) continue;
    c.score += cq.points(q) - qualityOf(c.name)[0];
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
  const list = (((((j.sports || [])[0] || {}).leagues || [])[0] || {}).teams || []).map((x) => x.team || x).filter((t) => t && t.id && t.isActive !== false);
  const st = await standings();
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

module.exports = { fetchRange, normalize, matchChannels, confirmWithGuide, rankByQuality, qualityOf, teams, teamSeason, boxScore, standings, DIVISIONS, _cache: cache, _reset() { cache.clear(); chunkCache.clear(); memo.clear(); mode = 'range'; }, GAME_MS };
