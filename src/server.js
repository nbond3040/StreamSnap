'use strict';
// Windows: FFmpeg, VLC and mpv where Windows keeps them, on PATH for everything below (lib/winenv.js)
const winTools = require('./lib/winenv').extendPath();
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { spawn, execFile } = require('child_process');
const host = require('./lib/host');
const updates = require('./lib/updates');
const NO_CONTENT = Symbol('no content');
const netlogos = require('./lib/netlogos');
const epgHas = new Map();   // channel id -> whether its provider had listings for it last time (lineup rows ask their copies in that order)
const config = require('./lib/config');
const secrets = require('./lib/secrets');
const cinemeta = require('./lib/cinemeta');
const torrentio = require('./lib/torrentio');
const subtitles = require('./lib/subtitles');
const mkvsubs = require('./lib/mkvsubs');
const tunes = require('./lib/tunes');
const subpick = require('./lib/subpick');
const tmdb = require('./lib/tmdb');
const xtream = require('./lib/xtream');
const providers = require('./lib/providers');
const livesession = require('./lib/livesession');
const homenet = require('./lib/homenet');
const livecopies = require('./lib/livecopies');
const livehistory = require('./lib/livehistory');
const qualitySweep = require('./lib/qualitysweep');
const health = require('./lib/health');
const probecache = require('./lib/probecache');
const player = require('./lib/player');
const { selectStreams } = require('./lib/select');
const { LANGS, tagMatches, isUnknownTag, detectLanguages } = require('./lib/language');

const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

const streamsByRef = new Map(); // ref -> parsed stream (so the browser never handles URLs/keys)
const offline = require('./lib/offline');
const nba = require('./lib/nba');
const sports = require('./lib/sports');
const leagues = require('./lib/leagues');
const people = require('./lib/people');
const kitsu = require('./lib/kitsu');
const animeaudio = require('./lib/animeaudio');
const anime = require('./lib/anime');
const AnimeShow = require('../public/animeshow');
const diag = require('./lib/diag');
const gpuenc = require('./lib/gpu');
const vsr = require('./lib/vsr');
const chanquality = require('./lib/chanquality');
const lineup = require('./lib/lineup');
const liveEvents = require('./lib/events');
const schedules = require('./lib/schedules');
const remote = require('./lib/remote');
const sync = require('./lib/sync');
const prepared = new Map();   // ref -> promise of its preparation (POST /api/prepare)

// ---- the best feed for a game: channels ranked by what they really send (see lib/chanquality.js) ----
/** Was this channel showing a "coming up" card within `ms` (by its playlist or its picture), and not seen playing since? */
function showingCard(id, ms = 10 * 60000) {
  const at = Math.max(chanquality.placeholderAt(id), qualitySweep.placeholderAt(id)), q = chanquality.get(id);
  return at > 0 && Date.now() - at < ms && !(q && q.at > at);
}
const rankByQuality = (cands) => nba.rankByQuality(cands, { ...chanquality, placeholder: (id) => showingCard(id) });
/**
 * Which copy a recording that's starting should use. Plans often allow one connection each, so: a copy on a provider with a
 * connection free besides what's being watched (a standby there gives way); else move what's being watched to its copy on the other
 * provider and record where it was; else record the channel asked for anyway (the stream being watched may then buffer).
 */
function recordingPicker(cfg) {
  return async (rec) => {
    const cands = [rec.channelId, ...(rec.alts || [])].map(Number).filter((id, i, a) => a.indexOf(id) === i && providers.forId(cfg, id));
    if (!cands.length) return null;
    const live = livesession.activeProviders();
    const recs = [...offline.active.values()].filter((a) => a.kind === 'rec' && a.channelId != null).map((a) => providers.providerOf(a.channelId));
    const room = async (p) => (await providers.maxConnections(cfg, p)) - recs.filter((x) => x === p).length - (live.has(p) ? 1 : 0);
    const use = (id, why) => { const p = providers.providerOf(id); livesession.reserve(p); return { url: providers.liveUrl(cfg, id), channelId: id, why }; };
    for (const id of cands) if ((await room(providers.providerOf(id))) >= 1) return use(id, live.size ? 'free provider' : '');
    for (const id of cands) if (await livesession.moveOff(providers.providerOf(id))) return use(id, 'moved the stream being watched');
    diag.log('recording.conflict', { channel: rec.channelId, copies: cands.length });
    return use(cands[0], 'conflict');
  };
}
/** A channel id from a request, of a provider that is set up. */
function liveId(cfg, raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || !providers.forId(cfg, id)) throw new HttpError(404, 'That channel’s provider isn’t set up any more.');
  return id;
}
const checkQueue = new Map();   // channel id -> true: waiting for a check
const checkFailed = new Map();  // channel id -> when a check got nothing (off air): not retried for 10 minutes
const checkers = new Set();     // providers with a check running
/** Check the channels that could still come out on top. Never while Live TV is playing or recording (a plan may allow only one
 *  connection), and only while the game is on (before it, event channels often show a holding slate, not the feed).
 *  One check at a time on each provider, both providers at once; each starts with the channel's playlist, which shows a
 *  "coming up" card in well under a second (these were checked one after another, 4-6 s each: half a minute for six). */
function checkCandidates(game, cands, cfg) {
  if (game.state !== 'live' && Math.abs(Date.now() - game.start) > 10 * 60000) return 0;
  const top = cands[0] ? cands[0].score : 0;
  // a card seen two minutes ago is looked at again (cheap: its playlist), as the feed can start at tip-off
  const skip = (id) => Date.now() - (checkFailed.get(id) || 0) < 10 * 60000 || showingCard(id, 2 * 60000);
  const want = cands.filter((c) => !c.measured && c.score >= top - 60 - (c.placeholder ? 150 : 0) && !skip(c.id)).slice(0, 8);
  for (const c of want) checkQueue.set(c.id, true);
  for (const p of new Set([...checkQueue.keys()].map((id) => providers.providerOf(id)))) if (!checkers.has(p)) runChecks(p, cfg);
  return want.length;
}
async function runChecks(p, cfg) {
  checkers.add(p);
  try {
    await qualitySweep.yieldNow();   // (the background sweep may hold this provider's one connection)
    for (;;) {
      if (health.activeKinds().includes('live') || [...offline.active.values()].some((a) => a.kind === 'rec')) break;   // try again on the next look at the card
      const id = [...checkQueue.keys()].find((x) => providers.providerOf(x) === p);
      if (id == null) break;
      checkQueue.delete(id);
      const t0 = Date.now();
      const r = await qualitySweep.check(cfg, id).catch(() => ({ how: 'nothing' }));
      diag.log('nba.check', { key: String(id), provider: p, how: r.how, ms: Date.now() - t0 });
      if (r.how === 'nothing') checkFailed.set(id, Date.now());
    }
  } finally { checkers.delete(p); }
}
/** The channels to watch a game on, best first (both providers ranked together), and how many are being checked. */
const cardLogged = new Map();   // game id -> when its timings were last logged
const matchMemo = new WeakMap();   // the combined channel list -> game id -> its matched channels
async function gameStreams(game, cfg, { check = true } = {}) {
  const t0 = Date.now();
  const { channels, categories } = await providers.catalog(cfg);
  const t1 = Date.now();
  // matched once per game while the channel lists stay the same (they're cached for 10 minutes): the card refreshes every 30 s
  let byGame = matchMemo.get(channels);
  if (!byGame) { byGame = new Map(); matchMemo.set(channels, byGame); }
  let found = byGame.get(gameKey(game));
  if (!found) {
    const catNames = new Map(categories.map((c) => [c.id, c.name])), catName = (cid) => catNames.get(cid) || '';
    const lg = leagues.get(game.league || 'nba');
    // college: every school in the league, so "Texas" isn't found inside "Texas Tech" (the teams are cached for a day)
    const schools = lg.college ? await sports.league(lg.key).teams().then((ts) => ts.map((t) => t.location).filter(Boolean), () => null) : null;
    found = nba.matchChannels(game, channels, 16, { catName, schools });
    // plus the slots whose names don't say what's on (League Pass 1-10, NCAAB 50…): kept only if their guide names this game
    found.push(...nba.slotChannels(game, channels, { catName, taken: new Set(found.map((c) => c.id)), max: 24 }));
    byGame.set(gameKey(game), found);
  }
  const cands = found.map((c) => ({ ...c }));   // (the guide and the ranking change their copies)
  const looked = cands.length, tm = Date.now();
  const streams = rankByQuality(await nba.confirmWithGuide(game, cands, (cid) => providers.epg(cfg, cid, 6), 14));
  const measuring = check ? checkCandidates(game, streams, cfg) : 0;
  for (const s of streams) s.p = providers.providerOf(s.id);
  if (check && Date.now() - (cardLogged.get(gameKey(game)) || 0) > 60000) {
    remember(cardLogged, gameKey(game), Date.now(), 50);
    diag.log('nba.card', { game: game.id, league: game.league || 'nba', state: game.state, listMs: t1 - t0, matchMs: tm - t1, guideMs: Date.now() - tm, looked, kept: streams.length, measured: streams.filter((x) => x.measured).length, cards: streams.filter((x) => x.placeholder).length, measuring });
  }
  return { streams, measuring };
}
const warmed = new Map();   // game key -> when its channels and guide were last fetched ahead of the card
const gameKey = (g) => `${g.league || 'nba'}:${g.id}`;
/** The league a request names (?league=nfl), the NBA when it names none. */
function leagueOf(q) {
  const e = sports.league(q.get('league') || 'nba');
  if (!e) throw new HttpError(400, 'No such sport.');
  return e;
}
async function sportsToday(e, q) {
  const from = Number(q.get('from')), to = Number(q.get('to'));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 8 * 86400000) throw new HttpError(400, 'bad day');
  let games;
  try { games = await e.fetchRange(from - 86400000, to + 7 * 86400000); } catch (err) { throw new HttpError(502, err.message); }
  const day = to - from, inDay = (k) => games.filter((g) => g.start >= from + k * day && g.start < to + k * day);
  const today = inDay(0);
  let next = null;
  if (!today.length) for (let k = 1; k <= 7 && !next; k++) { const g = inDay(k); if (g.length) next = { from: from + k * day, games: g }; }
  // games on now or starting soon: fetch their channels and guide now, so opening one doesn't wait for them
  const cfg = config.loadConfig();
  if (providers.configured(cfg)) {
    for (const g of today.filter((x) => !x.postponed && x.state !== 'final' && (x.state === 'live' || Math.abs(x.start - Date.now()) < 30 * 60000)).slice(0, 6)) {
      if (Date.now() - (warmed.get(gameKey(g)) || 0) < 2 * 60000) continue;
      remember(warmed, gameKey(g), Date.now(), 50);
      gameStreams(g, cfg, { check: false }).catch(() => {});
    }
  }
  return { games: today, next, hasLive: providers.configured(cfg) };
}
async function sportsGame(e, q) {
  const id = q.get('id'), start = Number(q.get('start'));
  if (!/^\d+$/.test(id || '') || !Number.isFinite(start)) throw new HttpError(400, 'bad game');
  let games;
  try { games = await e.fetchRange(start - 86400000, start + 2 * 86400000); } catch (err) { throw new HttpError(502, err.message); }
  const game = games.find((g) => g.id === id);
  if (!game) throw new HttpError(404, 'That game isn\'t on the schedule any more.');
  const cfg = config.loadConfig();
  let streams = [], measuring = 0;
  if (providers.configured(cfg) && game.state !== 'final' && !game.postponed) {
    try { ({ streams, measuring } = await gameStreams(game, cfg)); } catch { /* provider down: the card still shows the score */ }
  }
  return { game, streams: streams.slice(0, 10), measuring, hasLive: providers.configured(cfg), providers: providers.list(cfg).map((p) => ({ idx: p.idx, label: p.label })),
    ends: game.start + (e.league.key === 'nba' ? nba.GAME_MS : e.league.gameMs) };
}
const source = require('./lib/source');
let selfPort = 0;   // this server's port, for handing ffmpeg a local address
/** Where ffmpeg / ffprobe read a release from: through this server, which keeps the file's start and end in memory. */
const localSrc = (ref) => (selfPort ? `http://127.0.0.1:${selfPort}/api/src/${ref}` : null);
const srcOpts = (ref) => ({
  getUrl: (fresh) => (fresh ? (resolved.delete(ref), resolveFinal(ref, { fresh: true })) : resolveFinal(ref)),
  onBytes: (n) => { const e = health.entry(`vod:${ref}`); if (e) health.countIn(e, n); },
  tap: (pos) => mkvsubs.tap(ref, pos),   // (the captions inside the file are taken from what goes by)
});
const TITLE_ID = /^(tt\d+|kitsu:\d+)$/;                          // a movie, show or anime: IMDb or Kitsu id
const EPISODE_ID = /^(tt\d+(:\d+:\d+)?|kitsu:\d+(:\d+)?)$/;   // ...or one of its episodes
const langName = (tag) => { const k = String(tag || '').toLowerCase(); return (Object.values(LANGS).find((l) => l.iso3 === k) || LANGS[k] || {}).name || ''; };
const metaFor = (type, id) => (anime.isKitsuId(id) ? kitsu.meta(id) : cinemeta.meta(type, id));
// Anime: the catalog has an entry per season, and what was watched or saved is kept under the entry it was in. Everything shown goes by the show
// (public/animeshow.js): one title for all its seasons, with their real numbers. showOf: what's known of the show an entry belongs to.
const showOf = (id) => (/^kitsu:/.test(id || '') && kitsu.known(id)) || null;
const titleOf = (id) => { const s = showOf(id); return s ? s.id : id; };          // the title something is shown under
const shownAs = (m) => { const s = showOf(m.id); return s ? AnimeShow.shownAs(s, m) : m; };
const isAnime = (id) => /^kitsu:\d+$/.test(id || '');
/** Look up the shows of what's saved, once each; never for long (what isn't known yet is shown as it is stored). */
const knowShows = (data, ms = 3000) => kitsu.ensure([...new Set([...data.library, ...(data.pinned || []), ...Object.values(data.progress).map((p) => p.meta || {})].map((m) => m.id).filter(isAnime))], ms);
const personCache = new Map();   // name -> { at, out }
const resolved = new Map();     // ref -> { url, at }
const fileHashes = new Map();   // release -> { hash, size }: OpenSubtitles' fingerprint of the file, for subtitles timed to it
/** Keep a map from growing without end: newest entries last, oldest dropped past `max` (these used to grow for as long as the app ran). */
function remember(map, key, value, max) {
  map.delete(key); map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// Releases Real-Debrid has said it can't provide (no download link, an archive, not cached yet): left out of the picks for a day, so the
// app stops choosing them (your log showed 27 of these, two of them the release that Play picked).
// The standard lineup is worked out once per channel list (the provider's list is cached for ten minutes)
const lineupMemo = new WeakMap();
function lineupOf(categories, channels) {
  // (the list object stays the same while the provider's list does; the ranking inside goes by tonight's quality and trouble)
  let v = lineupMemo.get(channels);
  if (!v || Date.now() - v.at > 10 * 60000) { v = { ...lineup.build(categories, channels), at: Date.now() }; lineupMemo.set(channels, v); }
  return v;
}
const unavailableStore = require('./lib/jsonstore').createStore('unavailable-releases', { max: 3000, ttl: 24 * 3600 * 1000 });
const releaseKey = (s) => (s && s.filename && s.size ? `${s.filename}|${s.size}` : null);
function markUnavailable(s) { const k = releaseKey(s); if (k && !unavailableStore.get(k)) { unavailableStore.set(k, true); diag.log('release.unavailable', { file: String(s.filename).slice(0, 120) }); } }
const isUnavailable = (s) => { const k = releaseKey(s); return !!(k && unavailableStore.get(k)); };

async function resolveFinal(ref, { fresh = false } = {}) {
  const hit = fresh ? null : resolved.get(ref);
  if (hit && Date.now() - hit.at < 15 * 60 * 1000) return hit.url;
  const s = streamsByRef.get(ref);
  if (!s) throw new HttpError(404, 'Stream expired, reload the stream list.');
  remember(streamsByRef, ref, s, 6000);   // in use: keep it
  let url;
  try { url = await resolveDirect(s.url); }
  catch (e) { if (e.unavailable) markUnavailable(s); throw e; }
  remember(resolved, ref, { url, at: Date.now() }, 2000);
  return url;
}

// Torrentio answers a resolve request with a redirect to the Real-Debrid file, or, when something is wrong, with a redirect to one
// of its own placeholder videos (or an error page). Treating those as the stream is what makes a title "load" and then never play.
const PLACEHOLDER_REASONS = [
  [/download(ing)?/i, 'Real-Debrid is still downloading this file. Try again in a minute.'],
  [/access/i, 'Real-Debrid refused access. Check your API key and account status in Settings.'],
  [/rar|archive/i, 'This release is packed in an archive that can’t be streamed. Pick another one.'],
  [/no_download|no_links|unavailable/i, 'Real-Debrid has no download link for this file. Pick another release.'],
  [/ban|limit|traffic/i, 'Real-Debrid is limiting this account right now (too many requests or traffic). Wait a bit and try again.'],
];
const reasonFor = (name) => (PLACEHOLDER_REASONS.find(([re]) => re.test(name)) || [0, `Real-Debrid couldn’t provide this file (${name}). Pick another release.`])[1];

/** The direct URL for a stream, re-checked when it was resolved a while ago (Real-Debrid links expire; a dead one fails silently). */
async function checkedUrl(ref) {
  const hit = resolved.get(ref);
  const url = await resolveFinal(ref);
  if (hit && Date.now() - hit.at > 60 * 1000) {
    try {
      const r = await fetch(url, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.timeout(10000) });
      r.body && r.body.cancel().catch(() => {});
      if (r.status >= 400) { resolved.delete(ref); return resolveFinal(ref, { fresh: true }); }
    } catch { /* unreachable now: let the caller's own request report it */ }
  }
  return url;
}

async function resolveDirect(url, attempts = 3) {
  const t0 = Date.now();
  try { const out = await resolveDirectInner(url, attempts); diag.log('resolve', { ms: Date.now() - t0, ok: true }); return out; }
  catch (e) { diag.log('resolve', { ms: Date.now() - t0, ok: false, reason: String(e.message).slice(0, 160) }); throw e; }
}
async function resolveDirectInner(url, attempts) {
  let last = 'Real-Debrid didn’t answer';
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(500 * 2 ** (i - 1));
    try { // Torrentio's /resolve/ link 302s to the Real-Debrid direct link
      const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
      const loc = r.headers.get('location');
      const type = r.headers.get('content-type') || '';
      r.body && r.body.cancel().catch(() => {});
      if (r.status >= 300 && r.status < 400 && loc) {
        const to = new URL(loc, url);
        if (/^\/videos\//.test(to.pathname) && to.host === new URL(url).host) { const name = to.pathname.split('/').pop(); throw Object.assign(new Error(reasonFor(name)), { final: true, unavailable: /no_download|no_links|unavailable|rar|archive|download(ing)?/i.test(name) }); }
        return to.toString();
      }
      if (r.ok && /^(video|application\/octet-stream)/i.test(type)) return url;           // served directly, no redirect
      last = r.status === 429 ? 'Real-Debrid / Torrentio is rate limiting requests. Wait a moment and try again.' : `The stream service answered ${r.status} instead of a video.`;
    } catch (e) {
      if (e.final) throw Object.assign(new HttpError(502, e.message), { unavailable: !!e.unavailable });
      last = `Couldn’t reach the stream service (${e.name === 'TimeoutError' ? 'timed out' : e.message}).`;
    }
  }
  throw new HttpError(502, last);
}

function redacted(cfg) {
  const { realDebridKey, tmdbKey, xtreamPass, xtream2Pass, locked = [], ...rest } = cfg, has = (k, v) => !!v || locked.includes(k);
  // (locked: saved, but the system's password storage hasn't opened: lib/secrets.js)
  return { ...rest, hasXtreamPass: has('xtreamPass', xtreamPass), hasXtream2Pass: has('xtream2Pass', xtream2Pass), hasRealDebridKey: has('realDebridKey', realDebridKey), realDebridKeyHint: realDebridKey ? `…${realDebridKey.slice(-4)}` : '', hasTmdbKey: has('tmdbKey', tmdbKey),
    vault: { ...secrets.report(), locked } };
}

const rankOpts = (type) => ({ ffmpeg: player.available().ffmpeg, throughputKbps: health.throughput() || 0, runtimeMin: type === 'movie' ? 110 : 45 });
const publicStream = (s) => ({ notes: s.notes || [], bit10: s.bit10, audio: s.audio,
  ref: s.ref, name: s.name, filename: s.filename, resolution: s.resolution, size: s.size, seeders: s.seeders,
  provider: s.provider, audioLangs: s.audioLangs, langs: [...detectLanguages(s).codes].map((c) => LANGS[c]?.name || c), cached: s.cached, hdr: s.hdr, source: s.source, codec: s.codec, languageMatch: s.languageMatch,
});

const showId = (q) => { const id = String(q.get('id') || ''); if (!id || id.length > 200) throw new HttpError(400, 'bad id'); return id; };
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1e6) throw new HttpError(413, 'body too large'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw new HttpError(400, 'invalid JSON'); }
}

/**
 * Torrentio's language flags are only hints. Open each candidate with ffprobe and drop the ones whose
 * audio tracks are all in another language, then re-pick the best remaining stream per resolution.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dropUnavailable(picks) {
  return picks.map((p) => { const list = [p.stream, ...p.alternatives].filter((s) => !isUnavailable(s)); return list.length ? { ...p, stream: list[0], alternatives: list.slice(1) } : null; }).filter(Boolean);
}

async function verifyAudio(picks, cfg, hidden) {
  const avail = player.available();
  if (!cfg.verifyAudio || !(avail.ffprobe || avail.ffmpeg)) return dropUnavailable(picks);
  // While something is playing, never compete with it for bandwidth: only use what we already know.
  const busy = health.active() > 0;
  const perRes = busy ? 1 : 3, workers = busy ? 2 : 8;
  const bad = new Set(), done = new Set();
  const check = async (s) => {
    if (done.has(s.ref)) return;
    try {
      if (busy && !probecache.get(s)) return;
      const raw = await probe(s.ref);
      if (raw.probed) {
        s.audioLangs = [...new Set(raw.audioTracks.map((t) => t.lang).filter((l) => !isUnknownTag(l)))];
        done.add(s.ref);
        if (lacksNativeAudio(raw, cfg.nativeLanguage)) bad.add(s.ref);
      }
    } catch { /* unverifiable: keep it */ }
  };
  const pool = async (items) => {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(workers, items.length) }, async () => { while (i < items.length) await check(items[i++]); }));
  };
  // The best few per resolution decide what gets picked, so those are the ones worth checking. Checking never delays the
  // page for long: whatever isn't finished within the budget keeps going in the background and is remembered for next time.
  await Promise.race([(async () => {
    await pool(picks.flatMap((p) => [p.stream, ...p.alternatives].slice(0, perRes)));
    const next = picks.flatMap((p) => { const left = [p.stream, ...p.alternatives].filter((s) => !bad.has(s.ref)); return left.length && !done.has(left[0].ref) ? left.slice(0, 3) : []; });
    await pool(next);   // every checked candidate was in the wrong language: look a little further down the list
  })(), sleep(4500)]);
  hidden.audio = bad.size;
  return picks.map((p) => {
    const list = [p.stream, ...p.alternatives].filter((s) => !bad.has(s.ref) && !isUnavailable(s));
    return list.length ? { ...p, stream: list[0], alternatives: list.slice(1) } : null;
  }).filter(Boolean);
}

/** Titles saved before genres were recorded get them from Cinemeta once, then they're stored with the entry. */
async function backfillGenres(data) {
  const missing = data.library.filter((m) => !Array.isArray(m.genres));
  if (!missing.length) return;
  await Promise.all(missing.map(async (m) => {
    try { const meta = await metaFor(m.type, m.id); m.genres = (meta && meta.genres) || []; } catch { /* offline: try again next time */ }
  }));
  if (missing.some((m) => Array.isArray(m.genres))) config.saveData(data);
}

/**
 * Continue watching. The most recent record of each title decides, as on the phone: unfinished, it's resumed; a finished episode
 * gives way to the next aired one not watched yet (`nextOf`, from the show's episode list), and a show with none waits off the
 * row. Plus titles pinned by hand. It used to offer the most recent *unfinished* episode, so finishing one brought back whatever
 * older episode had been left half-watched: Young Sheldon offered S1 E18 the evening after S3 E5-E7 were watched (Dec 17).
 * nextOf(meta) -> { videoId, season, episode, episodeName } | null; without it (a quick yes/no) every finished show counts.
 */
function continueList(data, nextOf = () => ({}), show = showOf) {
  const latest = new Map(), titleOf = (id) => { const s = show(id); return s ? s.id : id; };
  for (const [key, p] of Object.entries(data.progress)) {
    if (!p.meta || !TITLE_ID.test(p.meta.id)) continue;
    const id = titleOf(p.meta.id), cur = latest.get(id);
    if (!cur || (p.at || 0) > (cur.p.at || 0)) latest.set(id, { key, p });
  }
  // (an anime's season is stored as a title of its own: shown as its show, under the season's real number)
  const seen = (m) => { const s = show(m.id); return s ? { ...m, id: s.id, name: s.name || m.name, poster: s.poster || m.poster, ...AnimeShow.locate(s, m.videoId) } : m; };
  const items = new Map();
  for (const [id, { key, p }] of latest) {
    const finished = p.dur > 0 && p.pos / p.dur > 0.9;
    if (!finished && p.pos > 10) { items.set(id, { key, pos: p.pos, dur: p.dur, at: p.at, ...seen(p.meta) }); continue; }
    if (!p.meta.videoId) continue;   // a film: finished, or opened for a moment
    // an episode opened for a moment (the next one autoplay started, say) is where the show is up to; a finished one, the next
    if (!finished) { items.set(id, { key, pos: 0, dur: 0, at: p.at, ...seen(p.meta) }); continue; }
    const next = nextOf(p.meta, data);
    // (the next one started some time before and left partway: from where it was left)
    const part = next && next.videoId && data.progress[`series:${next.videoId}`];
    const resume = part && part.pos > 10 && !(part.dur && part.pos / part.dur > 0.9) ? { key: `series:${next.videoId}`, pos: part.pos, dur: part.dur } : { key: null, pos: 0, dur: 0 };
    if (next) items.set(id, { at: p.at, ...seen(p.meta), stream: undefined, ...next, ...resume, upNext: !resume.pos });
  }
  for (const m of data.pinned || []) if (!items.has(titleOf(m.id))) items.set(titleOf(m.id), { key: null, pos: 0, dur: 0, ...seen(m) });
  return [...items.values()].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 24);
}

/** The episode after `meta.videoId` in the order the app plays a show (regular seasons, in order, one after the other; specials only if
 *  that's all there is), skipping ones already watched; aired ones only. null when the show is caught up. */
function nextEpisode(show, meta, data, now = Date.now()) {
  const id = meta.id, kitsu = /^kitsu:/.test(id);
  const all = ((show && show.videos) || []).filter((v) => v.season != null && v.episode != null);
  const regular = all.filter((v) => v.season > 0);
  const list = (regular.length ? regular : all).map((v) => ({ vid: kitsu ? v.id || `${id}:${v.episode}` : `${id}:${v.season}:${v.episode}`, v }))
    .sort((a, b) => a.v.season - b.v.season || a.v.episode - b.v.episode);
  const i = kitsu ? AnimeShow.indexIn(list.map((x) => ({ id: x.vid })), meta.videoId) : list.findIndex((x) => x.vid === meta.videoId);
  if (i < 0) return null;
  for (const x of list.slice(i + 1)) {
    const aired = Date.parse(x.v.released || x.v.firstAired || '');
    if (Number.isFinite(aired) && aired > now) return null;   // not out yet
    if (data.watched[`series:${x.vid}`]) continue;
    return { videoId: x.vid, season: x.v.season, episode: x.v.episode, episodeName: x.v.name || x.v.title || '' };
  }
  return null;
}
/** Continue watching with each finished show's next episode looked up (the details are cached; a slow one is left off this time). */
async function continueWatching(data) {
  await knowShows(data);
  const shows = new Map();
  const quick = continueList(data);
  await Promise.all(quick.filter((c) => c.upNext).map(async (c) => {
    try { shows.set(c.id, await Promise.race([metaFor('series', c.id), new Promise((r) => setTimeout(() => r(null), 4000))])); } catch { /* left off */ }
  }));
  return continueList(data, (meta) => nextEpisode(shows.get(titleOf(meta.id)), meta, data));
}

/** Aired episodes after the furthest one watched; shows never started have no badge. */
function newEpisodeCount(data, id, meta, now = Date.now()) {
  const eps = ((meta && meta.videos) || []).filter((v) => v.season > 0 && v.released && Date.parse(v.released) <= now);
  let last = null;
  for (const v of eps) if (data.watched[`series:${v.id}`] && (!last || v.season > last.season || (v.season === last.season && v.episode > last.episode))) last = v;
  if (!last) return 0;
  return eps.filter((v) => (v.season > last.season || (v.season === last.season && v.episode > last.episode)) && !data.watched[`series:${v.id}`]).length;
}

function resumePoint(p) {
  return { pos: p && p.dur && p.pos > 10 && p.pos / p.dur < 0.9 ? p.pos : 0 };
}

const probes = new Map();
const SAFE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const SAFE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);

function run(cmd, args) {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 25000, maxBuffer: 4e6 }, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
}

async function ffprobeInfo(url) {
  const { err, stdout } = await run('ffprobe', ['-v', 'error', '-rw_timeout', '10000000', '-analyzeduration', '2000000', '-probesize', '2000000', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', url]);
  if (err) return null;
  try {
    const j = JSON.parse(stdout);
    const v = (j.streams || []).find((x) => x.codec_type === 'video' && !x.disposition?.attached_pic);
    const audioTracks = (j.streams || []).filter((x) => x.codec_type === 'audio').map((x) => ({ codec: x.codec_name, lang: x.tags?.language || '' }));
    const KIND = { ass: 'ass', ssa: 'ass', hdmv_pgs_subtitle: 'pgs', dvd_subtitle: 'dvd', subrip: 'text', srt: 'text', webvtt: 'text', mov_text: 'text', text: 'text' };
    const subTracks = (j.streams || []).filter((x) => x.codec_type === 'subtitle').map((x, n) => ({ n, codec: x.codec_name, kind: KIND[x.codec_name] || '', lang: x.tags?.language || '', title: x.tags?.title || '', forced: !!x.disposition?.forced, default: !!x.disposition?.default, sdh: !!x.disposition?.hearing_impaired }))
      .filter((t) => t.kind);
    const chapters = (j.chapters || []).map((c) => ({ start: parseFloat(c.start_time), end: parseFloat(c.end_time), title: c.tags?.title || '' }));
    return { duration: parseFloat(j.format?.duration) || 0, video: v ? v.codec_name : '', height: v ? Number(v.height) || 0 : 0, audioTracks, subTracks, eightBit: !v || !/10|12/.test(v.pix_fmt || ''), chapters };
  } catch { return null; }
}

/** Same facts from `ffmpeg -i` output, for machines that have ffmpeg but no ffprobe. */
async function ffmpegInfo(url) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-i', url]); // exits non-zero by design (no output file)
  const text = String(stderr || '');
  const d = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(text);
  const v = /Stream #[^\n]*Video:\s*(\w+)[^\n]*/.exec(text);
  const audioTracks = [...text.matchAll(/Stream #\d+:\d+(?:\((\w+)\))?[^\n]*Audio:\s*(\w+)/g)].map((m) => ({ codec: m[2].toLowerCase(), lang: m[1] || '' }));
  if (!v && !audioTracks.length) return null;
  return {
    duration: d ? +d[1] * 3600 + +d[2] * 60 + parseFloat(d[3]) : 0,
    video: v ? v[1].toLowerCase() : '', audioTracks,
    eightBit: !v || !/10le|10be|p10|12le/.test(v[0]),
  };
}

/** Ask ffprobe what's inside the file so we know whether Chromium can play it directly. */
async function probe(ref, lang) {
  if (!probes.has(ref)) remember(probes, ref, rawProbe(ref), 800);
  const raw = await probes.get(ref);
  if (!raw.probed && raw.ffmpeg) probes.delete(ref);   // couldn't read the file this time (a hiccup): ask again next time instead of remembering it
  const cfg = config.loadConfig();
  const idx = nativeAudioIndex(raw.audioTracks, lang || cfg.nativeLanguage);   // `lang`: anime asks for Japanese (sub) or the dub language
  const track = raw.audioTracks[idx] || null;
  const videoOk = !raw.video || (SAFE_VIDEO.has(raw.video) && (raw.video !== 'h264' || raw.eightBit));
  const audioOk = !track || SAFE_AUDIO.has(track.codec);
  const needsConvert = !videoOk || !audioOk || idx > 0;
  return { ...raw, audioIndex: idx, audio: track ? track.codec : '', copyVideo: copiesVideo(raw), subTracks: inFile(ref, raw, cfg.nativeLanguage), foreign: !!track && subpick.foreign(track.lang, cfg.nativeLanguage), mode: raw.ffmpeg && (needsConvert || (streamsByRef.get(ref) || {}).forceCompat) ? 'compat' : 'direct' };
}

/** Index of the audio track in the user's language (first track if none is tagged). */
function nativeAudioIndex(tracks, native) {
  const i = tracks.findIndex((t) => tagMatches(native, t.lang));
  return i >= 0 ? i : 0;
}

/** True when the file has language-tagged audio and none of it is the user's language. */
function lacksNativeAudio(raw, native) {
  const known = raw.audioTracks.filter((t) => !isUnknownTag(t.lang));
  return known.length > 0 && !known.some((t) => tagMatches(native, t.lang));
}

async function rawProbe(ref) {
  const info = { duration: 0, video: '', eightBit: true, audioTracks: [], ffmpeg: player.available().ffmpeg, probed: false };
  const avail = player.available();
  if (avail.ffprobe || avail.ffmpeg) {
    const stream = streamsByRef.get(ref), remembered = probecache.get(stream);
    if (remembered) return { ...info, ...remembered, ffmpeg: info.ffmpeg };          // seen this exact release before: no network at all
    const real = await resolveFinal(ref), url = localSrc(ref) ? `${localSrc(ref)}?look=1` : real;   // (through this server: what is read for this is there for playing, then)
    const tp = Date.now();
    const found = avail.ffprobe ? await ffprobeInfo(url) : await ffmpegInfo(url);
    diag.log('probe', { ref, ms: Date.now() - tp, ok: !!found, file: (stream && stream.filename || '').slice(0, 120) });
    if (found) { Object.assign(info, found, { probed: true }); probecache.set(stream, { ...found, probed: true }); }
  }
  return info;
}

// What the app window says it can decode (sent once at startup). HEVC needs the graphics chip, so it's only passed through when the window
// reports it can play it; otherwise HEVC is re-encoded on the CPU as before.
const clientCaps = { hevc: false, hevc10: false };
const copiesVideo = (info, forceTranscode = false) => !forceTranscode && ((info.video === 'h264' && info.eightBit !== false) || info.video === 'vp9' || info.video === 'av1'
  || (info.video === 'hevc' && (info.eightBit !== false ? clientCaps.hevc : clientCaps.hevc10)));

/**
 * ffmpeg arguments that remux (or transcode when needed) one file to fragmented MP4 from `t` seconds on.
 * Copied video can only start on a keyframe, so it starts a little before `t` and the audio must start at that same moment:
 * trimming the audio to start at `t` instead (aresample first_pts=0) leaves the sound running seconds ahead of the picture.
 * `clock`: the stream carries the film's own times (plus CLOCK_LEAD, because MP4 has no negative ones), so nobody has to know which
 * keyframe it starts on. Without it the stream counts from 0, and the client asks /api/keyframe and passes that keyframe's time as `t`:
 * ffmpeg looks for a keyframe from 3/23 s before the time it is given (it allows for B-frames that way), so given the keyframe's exact
 * time it starts on the one BEFORE that. Captions ran a whole keyframe early after every jump. Hence the little extra.
 * (With the film's own times only as much as makes up for that: asked for a scene's first picture, as after an opening, it begins with that one, not ten seconds before.)
 * (negative_cts_offsets: without it copied video with B-frames is written two pictures late, behind the sound and the captions.)
 */
const CLOCK_LEAD = 10;   // (msefeed.js takes the same off again)
// Where a release was put together from pieces (typically at the ending song), a picture can have an empty part in it, or bytes that belong to none.
// Every player passes over that, except a browser that is fed the stream piece by piece: it gives up on the whole video ("Failed to prepare
// video sample for decode"), with a minute of good picture still in hand. Taken apart and put together again on the way, it is a clean
// picture; the odd one that can't be read at all is left out.
const MEND = { h264: 'h264_mp4toannexb', hevc: 'hevc_mp4toannexb' };
// (Pieces of half a second: by keyframes alone they were as long as the keyframes are apart, ten seconds in many releases, and nothing
// could be shown before the first of them was there as a whole: 10 to 14 MB.)
function compatArgs(url, info, { t = 0, delay = 0, maxH = 1080, transcode = false, encoder = 'cpu', hwDecode = false, clock = false } = {}) {
  const copyVideo = copiesVideo(info, transcode), from = String(copyVideo && t > 0 ? Math.round((t + (clock ? 0.16 : 0.2)) * 100) / 100 : t);
  const copyAudio = info.audio === 'opus'; // Opus-in-MP4 decodes in every Chromium build, AAC needs proprietary codecs
  delay = Math.max(-10, Math.min(10, delay));
  const seekFlags = copyVideo ? ['-noaccurate_seek'] : [];
  // a dropped connection to the provider used to end the converted stream (and the player took that for the end of the episode)
  const retry = /^https?:/i.test(url) ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5'] : [];
  const gpu = !copyVideo && encoder === 'nvenc';
  const hw = gpu && hwDecode ? ['-hwaccel', 'cuda'] : [];   // decode on the card too (only the video input)
  const inputs = delay
    ? [...seekFlags, ...retry, ...hw, '-ss', from, '-i', url, '-itsoffset', String(delay), ...seekFlags, ...retry, '-ss', from, '-i', url]
    : [...seekFlags, ...retry, ...hw, '-ss', from, '-i', url];
  const aIn = delay ? 1 : 0;
  const big = info.height > 1080 || maxH <= 480;
  const scale = info.height > maxH || !info.height ? [`scale=-2:'min(${maxH},ih)'${gpu ? ':flags=bilinear' : ''}`] : [];
  const vf = scale.length ? ['-vf', scale.join(',')] : [];
  // NVENC takes 8-bit 4:2:0 here: 10-bit HDR sources are converted on the way (the same as x264's yuv420p)
  const gpuVf = ['-vf', [...scale, 'format=yuv420p'].join(',')];
  return { copyVideo, encoder: copyVideo ? 'copy' : gpu ? 'nvenc' : 'x264', args: ['-v', 'error', '-nostats', '-progress', 'pipe:2', '-fflags', '+genpts', ...inputs, '-map', '0:v:0', '-map', `${aIn}:a:${info.audioIndex || 0}?`, '-sn',
    ...(copyVideo ? ['-c:v', 'copy', ...(MEND[info.video] ? ['-bsf:v', MEND[info.video]] : []), ...(info.video === 'hevc' ? ['-tag:v', 'hvc1'] : [])]
      : gpu ? [...gpuVf, ...gpuenc.nvencArgs(maxH)]
        : ['-c:v', 'libx264', '-preset', big ? 'ultrafast' : 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', ...vf]),
    ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', '160k', '-ar', '48000', '-ac', '2', '-strict', '-2', '-af', 'aresample=async=1']),
    ...(clock ? ['-copyts', '-output_ts_offset', String(CLOCK_LEAD), '-avoid_negative_ts', 'disabled'] : ['-avoid_negative_ts', 'make_zero']),
    '-f', 'mp4', ...(clock ? ['-frag_duration', '500000'] : []), '-movflags', `frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets${clock ? '+frag_discont' : ''}`, 'pipe:1'] };
}

/** Start time of the keyframe a copy-mode stream beginning at `t` would actually start on (null when it can't be found). */
const keyframeCache = new Map();
async function keyframeBefore(ref, t) {
  const key = `${ref}|${Math.round(t * 10)}`;
  if (keyframeCache.has(key)) return keyframeCache.get(key);
  const url = localSrc(ref) ? (await resolveFinal(ref), localSrc(ref)) : await checkedUrl(ref);
  const tk = Date.now();
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${t}%+#1`, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', url]);
  const k = parseFloat(String(stdout).split('\n')[0]);
  const out = Number.isFinite(k) && k <= t + 0.05 && t - k < 60 ? k : null;
  diag.log('keyframe', { ref, at: Math.round(t), start: out, ms: Date.now() - tk });
  if (out != null) { keyframeCache.set(key, out); if (keyframeCache.size > 300) keyframeCache.delete(keyframeCache.keys().next().value); }
  return out;
}

const compatRunning = new Set();   // converter processes alive right now (to spot ones left running)
/** Remux (or transcode when needed) to fragmented MP4 so any stream plays in the app window. */
async function compatStream(req, res, ref, t, delay = 0, maxH = 1080, lang, transcode = false, clock = false) {
  // through the local copy of the file's start and end when possible (a stale link is replaced there), straight from the provider otherwise
  const url = localSrc(ref) ? (await resolveFinal(ref), localSrc(ref)) : await checkedUrl(ref);
  const info = await probe(ref, lang);
  await gpuenc.detect();
  diag.log('compat.request', { ref, at: Math.round(t), range: req.headers.range || null, running: compatRunning.size });
  let closed = false, ff = null, entry = null;
  res.on('close', () => { closed = true; if (ff) ff.kill('SIGKILL'); });
  const label = (streamsByRef.get(ref) || {}).filename || '';

  // On the graphics card when it can; if that fails before the first byte, the same conversion again on the processor.
  // The response header waits for the first byte, so the player never sees the failed attempt.
  const attempt = (encoder) => {
    const { copyVideo, encoder: used, args } = compatArgs(url, info, { t, delay, maxH, transcode, clock, encoder, hwDecode: encoder === 'nvenc' && gpuenc.decodeArgs().length > 0 });
    const t0 = Date.now();
    ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const me = ff;
    let got = false, errText = '', odd = 0;
    me.stderr.on('data', (d) => {
      if (!got) errText = (errText + d).slice(-4000);
      const bad = /Error applying bitstream[^\n]*|Invalid NAL unit[^\n]*/.exec(d);   // a picture that was mended, or left out
      if (bad && ++odd <= 3) diag.log('compat.mended', { ref, leftOut: /Error applying/.test(d), what: bad[0].slice(0, 80) });
    });
    compatRunning.add(me); me.on('close', () => compatRunning.delete(me));
    entry = health.track(`vod:${ref}`, { kind: 'vod', mode: copyVideo ? 'copy' : used === 'nvenc' ? 'gpu' : 'transcode', label });
    health.watchFfmpeg(entry, me);
    me.stdout.once('data', (first) => {
      got = true;
      if (used === 'nvenc') gpuenc.worked();
      diag.log('compat.firstbyte', { ref, at: Math.round(t), ms: Date.now() - t0, copy: copyVideo, encoder: used, maxH, video: info.video, height: info.height || null });
      if (closed) return;
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' });
      res.write(first);
      me.stdout.pipe(res);
    });
    me.on('close', (code) => {
      if (got || closed) { if (!res.writableEnded && !closed) res.end(); return; }
      const why = errText.split('\n').map((l) => l.trim()).filter((l) => l && !health.PROGRESS.test(l)).slice(0, 2).join(' | ');
      if (used === 'nvenc') {
        // only an error from the card itself counts against it; anything else may be the source, which the processor gets to try too
        if (gpuenc.gpuError(errText)) gpuenc.failed(why, { ref, video: info.video, height: info.height || null });
        else diag.log('gpu.retry', { ref, code, error: why.slice(0, 200) });
        return attempt('cpu');
      }
      diag.log('compat.fail', { ref, code, encoder: used, error: why.slice(0, 200) });
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('The converter could not read this stream.'); }
      else res.end();
    });
    me.on('error', () => { if (!got && !res.headersSent) { res.writeHead(500); res.end(); } else res.destroy(); });
  };
  attempt(gpuenc.useGpu() ? 'nvenc' : 'cpu');
}

// (frag_discont: without it an MP4 always says that it starts at 0, wherever in the film that was)
const hearArgs = (url, info, t, rate = 6) => ['-v', 'error', '-readrate', String(rate), '-ss', String(t), '-i', url, '-map', `0:a:${info.audioIndex || 0}`, '-vn', '-sn', '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1',
  '-copyts', '-output_ts_offset', String(CLOCK_LEAD), '-avoid_negative_ts', 'disabled', '-f', 'mp4', '-frag_duration', '1000000', '-movflags', 'empty_moov+default_base_moof+frag_discont', 'pipe:1'];
/** For another episode's opening: up to 16 times as fast as it plays, and about 25 Mbit/s of the connection (all of the file comes along with its sound). */
const hearRate = (ref, info) => { const st = streamsByRef.get(ref), kbps = st && st.size && info.duration ? st.size * 8 / info.duration / 1000 : 0; return kbps ? Math.round(Math.max(2, Math.min(16, 25000 / kbps))) : 6; };
/** The sound alone from `t` seconds on, with the film's own times (see CLOCK_LEAD), small and at a few times the speed of playing: for lining
 *  captions up with the voices of a video that is played as it is (public/hearing.js). */
async function soundStream(req, res, ref, t, how) {
  const url = localSrc(ref) ? (await resolveFinal(ref), localSrc(ref)) : await checkedUrl(ref);
  const info = await probe(ref); let closed = false, ff = null; const t0 = Date.now();
  res.on('close', () => { closed = true; if (ff) ff.kill('SIGKILL'); });
  if (closed) return;
  ff = spawn('ffmpeg', hearArgs(url, info, t, how === 'slow' ? 3 : how === 'fast' ? hearRate(ref, info) : 6), { stdio: ['ignore', 'pipe', 'pipe'] });
  let got = false, errText = '';
  ff.stderr.on('data', (d) => { errText = (errText + d).slice(-1000); });
  ff.stdout.once('data', (first) => { got = true; if (closed) return; diag.log('hear.firstbyte', { ref, at: Math.round(t), ms: Date.now() - t0 }); res.writeHead(200, { 'content-type': 'audio/mp4', 'cache-control': 'no-store' }); res.write(first); ff.stdout.pipe(res); });
  ff.on('error', () => { if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy(); });
  ff.on('close', (code) => { if (closed || got) return; diag.log('hear.none', { ref, code, error: errText.split('\n')[0].replace(/https?:\S+/g, '(address)').slice(0, 160) }); res.writeHead(502); res.end(); });
}

function recordProgress(key, pos, dur, meta) {
  const data = config.loadData();
  const prev = data.progress[key] || {};
  // (an anime episode is kept under the catalog entry it's in, whatever the show's page is called: other devices read it by that)
  const entry = meta && AnimeShow.entryOf(meta.videoId); if (entry) meta = { ...meta, id: entry };
  data.progress[key] = { ...prev, pos, dur, at: Date.now(), meta: meta || prev.meta };
  if (dur > 0 && pos / dur > 0.9) data.watched[key] = true;
  config.saveData(data);
}

// ---------- anime ----------
/** Releases for a Kitsu id: Torrentio's anime providers, asked as "anime" first and as "series" if that has nothing. */
async function animeStreamList(cfg, ids) {
  let lastErr = null, asked = false;
  for (const sid of ids) for (const t of ['anime', 'series']) {
    try { const l = await torrentio.fetchStreams(cfg, t, sid); asked = true; if (l.length) return l; } catch (e) { lastErr = e; }
  }
  if (!asked && lastErr) throw lastErr;
  return [];
}

/** The stream list for an anime episode or film, as picks for subbed and for dubbed viewing. */
async function animeStreams(cfg, id, wanted) {
  const t0 = Date.now();
  const all = await animeStreamList(cfg, /^kitsu:\d+$/.test(id) ? [id, `${id}:1`] : [id]);
  for (const s of all) remember(streamsByRef, s.ref, s, 6000);
  const by = {};
  for (const kind of ['sub', 'dub']) {
    const sel = selectStreams(anime.forKind(all, kind), cfg, { ...rankOpts('series'), ignoreLanguage: true });   // anime audio isn't about the native-language flag
    by[kind] = { picks: kind === 'dub' ? await verifyAudio(sel.picks, cfg, sel.hidden) : dropUnavailable(sel.picks), hidden: sel.hidden };
  }
  const pub = (picks) => picks.map((p) => ({ resolution: p.resolution, stream: publicStream(p.stream), alternatives: p.alternatives.map(publicStream) }));
  const want = wanted === 'dub' || wanted === 'sub' ? wanted : cfg.animeAudio === 'dub' ? 'dub' : 'sub';
  const other = want === 'sub' ? 'dub' : 'sub';
  const kind = by[want].picks.length || !by[other].picks.length ? want : other;
  return {
    timings: { totalMs: Date.now() - t0 }, languageFallback: false, total: all.length, hidden: by[kind].hidden, language: LANGS[cfg.nativeLanguage]?.name || cfg.nativeLanguage,
    picks: pub(by[kind].picks),
    anime: { kind, fallback: kind !== want, wanted: want, audioLang: { sub: 'ja', dub: cfg.nativeLanguage }, available: { sub: by.sub.picks.length > 0, dub: by.dub.picks.length > 0 }, variants: { sub: pub(by.sub.picks), dub: pub(by.dub.picks) } },
  };
}

// Captions inside the file. In an MKV (nearly every release) they are taken from the video as it goes by on its way to the player
// (lib/mkvsubs.js): there at once wherever the film is, and nothing is read twice. Other kinds of file (MP4) are read once more by ffmpeg,
// from where the viewer is on, at a limited multiple of the video's own rate, and only while captions are on.
/** The file's caption tracks, described for the menu: from the file itself once its header went by, before that from what's known of it. */
function inFile(ref, raw, lang) {
  const seen = mkvsubs.tracks(ref);
  const list = (seen || (raw && raw.subTracks) || []).map((t) => ({ kind: /^(ass|ssa)$/.test(t.codec) ? 'ass' : 'text', ...t })).filter((t) => t.kind);
  return subpick.describe(list, lang).map(({ n, kind, lang: l, title, label, part, sounds, own, best, lines }) => ({ n, kind, lang: l || '', title, label, part, sounds, own, best, lines: lines || null }));
}
const otherSubs = new Map();   // "ref:n" -> { from, reached, list, had, stop, done, error }
let readrateOk = null;
async function supportsReadrate() {
  if (readrateOk == null) { const { stdout } = await run('ffmpeg', ['-hide_banner', '-h', 'full']); readrateOk = /-readrate\b/.test(String(stdout || '')); }
  return readrateOk;
}
const vttTime = (x) => x.split(':').reduce((a, b) => a * 60 + Number(b), 0);
/** The lines of a track in a file that isn't an MKV, around second `t`: what has been read so far, while the reading goes on. */
function otherRead(ref, n, t) {
  const key = `${ref}:${n}`;
  let job = otherSubs.get(key);
  if (!job) { job = { list: [], had: new Set(), run: 0, asked: 0 }; otherSubs.set(key, job); while (otherSubs.size > 6) { const [k, o] = otherSubs.entries().next().value; if (o.stop) o.stop(); otherSubs.delete(k); } }
  job.asked = Date.now();
  const within = job.from != null && t >= job.from - 5 && (job.done || t <= job.reached + 120);
  if (within || job.starting) return job;
  if (job.stop) job.stop();
  const my = ++job.run; job.starting = true; job.done = false; job.error = null; job.from = Math.max(0, Math.floor(t - 10)); job.reached = job.from;
  (async () => {
    const url = await checkedUrl(ref);
    const raw = probes.has(ref) ? await probes.get(ref).catch(() => null) : null, st = streamsByRef.get(ref) || {};
    const kbps = raw && raw.duration && st.size ? (st.size * 8) / raw.duration / 1000 : 0;
    const rate = kbps ? Math.max(2, Math.min(20, Math.round(25000 / kbps))) : 6;   // ~25 Mbit/s at most, never slower than twice the video
    const limit = (await supportsReadrate()) ? ['-readrate', String(rate)] : [];
    const end = diag.begin('subtitle-extract', { ref, rate: limit.length ? rate : null, from: job.from });
    const ff = spawn('ffmpeg', ['-v', 'error', '-nostdin', ...limit, ...(job.from ? ['-ss', String(job.from), '-copyts'] : []), '-i', url, '-map', `0:s:${n}`, '-flush_packets', '1', '-f', 'webvtt', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let rest = '';
    job.starting = false;
    job.stop = () => { job.stop = null; ff.kill('SIGKILL'); };
    // (captions switched off, or something else playing: no reason to go on reading)
    const watch = setInterval(() => { if (Date.now() - job.asked > 60000 && job.stop && job.run === my) { job.from = null; job.stop(); } }, 10000); watch.unref();
    ff.stdout.setEncoding('utf8');
    ff.stdout.on('data', (c) => {
      const parts = (rest + c).split('\n\n'); rest = parts.pop();
      if (job.run !== my) return;
      for (const p of parts) {
        const m = /^(?:.*\n)?([\d:.]+) --> ([\d:.]+)[^\n]*\n([\s\S]+)$/.exec(p); if (!m) continue;
        const x = { start: vttTime(m[1]), end: vttTime(m[2]), text: m[3] }, id = `${m[1]}|${m[3]}`;
        job.reached = Math.max(job.reached, x.start);
        if (!job.had.has(id)) { job.had.add(id); job.list.push(x); }
      }
    });
    const over = (ok, why) => { clearInterval(watch); end({ ok, lines: job.list.length }); if (job.run !== my) return; job.stop = null; job.done = ok && job.from != null; job.error = ok ? null : why; };
    ff.on('error', (e) => over(false, e.message));
    ff.on('close', (code) => over(code === 0, 'Couldn’t read the captions in this file.'));
  })().catch((e) => { job.starting = false; job.error = e.message; job.from = null; });
  return job;
}
/** The file's index, read on its own (well under a megabyte) when the player had no reason to ask for it. true: it's here now. */
const indexReads = new Set();
async function readIndex(ref) {
  const at = mkvsubs.indexAt(ref);
  if (!at || indexReads.has(ref)) return false;
  indexReads.add(ref); if (indexReads.size > 200) indexReads.clear();
  try {
    const r = await fetch(await checkedUrl(ref), { headers: { range: `bytes=${at}-${at + 16e6}` }, signal: AbortSignal.timeout(15000) });
    if (r.status !== 206) { r.body && r.body.cancel().catch(() => {}); return false; }
    const look = mkvsubs.tap(ref, at);
    for await (const b of r.body) { look(Buffer.from(b)); if (mkvsubs.hasIndex(ref)) break; }   // (leaving the loop ends the request)
  } catch { return false; }
  return mkvsubs.hasIndex(ref);
}
/** Fonts that stand in front of the film are passed over when it's opened (lib/source.js). Styled captions that are on want them: read once, beside the video, a moment after it began. */
function readFonts(ref) {
  const done = mkvsubs.wantsFonts(ref); if (!done) return;
  setTimeout(() => source.fonts(ref, (at) => mkvsubs.tapFonts(ref, at)).then(done, () => done(false)), 1500).unref();
}
/** Track `n` from its `after`th line on; `wait`: the file hasn't said yet what it holds. */
function captionsOf(ref, n, after, t) {
  const mkv = mkvsubs.isMkv(ref);
  if (mkv) {
    const r = mkvsubs.read(ref, n, after) || { kind: '', next: 0, list: [] };
    if (r.kind === 'ass' && source.hasFonts(ref)) { readFonts(ref); r.fontsWait = mkvsubs.awaitsFonts(ref) || undefined; }
    return r;
  }
  if (mkv === null) return { kind: '', next: 0, list: [], wait: true };
  const job = otherRead(ref, n, t);
  return { kind: 'text', next: job.list.length, list: job.list.slice(after), error: job.error && !job.list.length ? job.error : undefined };
}

/** In the desktop app: whether video decoding runs on the graphics chip, and which codecs it can decode there. */
async function gpuReport() {
  if (!host.desktop()) return null;
  try {
    const g = await host.gpu();
    if (!g) return { error: 'the app did not answer' };
    const { status, info } = g;
    // Electron's names for the decoder list vary between versions: report whatever decode-related entries it has
    const dec = [];
    const walk = (o, at, depth) => {
      if (!o || typeof o !== 'object' || depth > 4 || dec.length >= 40) return;
      for (const [k, v] of Object.entries(o)) {
        if (/decod/i.test(k) && !/jpeg/i.test(k)) dec.push(`${at}${k}: ${JSON.stringify(v).slice(0, 240)}`);
        else walk(v, `${at}${k}.`, depth + 1);
      }
    };
    walk(info, '', 0);
    const dev = ((info && info.gpuDevice) || []).map((g) => `${g.vendorString || g.vendorId} ${g.deviceString || g.deviceId}${g.active ? ' (active)' : ''}`);
    return { videoDecode: status.video_decode, gpuCompositing: status.gpu_compositing, devices: dev, hardwareDecodes: dec.slice(0, 40) };
  } catch (e) { return { error: String(e.message).slice(0, 120) }; }
}

let ffmpegVersion = null;
async function diagEnvironment() {
  if (ffmpegVersion == null) { const { stdout } = await run('ffmpeg', ['-hide_banner', '-version']); ffmpegVersion = String(stdout || '').split('\n')[0].slice(0, 120) || 'not installed'; }
  const cfg = config.loadConfig();
  let version = '';
  try { version = require('../package.json').version; } catch { /* unknown */ }
  return {
    app: version, node: process.versions.node, electron: process.versions.electron || null, chrome: process.versions.chrome || null,
    os: `${os.type()} ${os.release()} ${os.arch()}`, cpus: os.cpus().length, cpuModel: (os.cpus()[0] || {}).model, ramGB: Math.round(os.totalmem() / 1e9), ffmpeg: ffmpegVersion,
    display: { session: process.env.XDG_SESSION_TYPE || null, desktop: process.env.XDG_CURRENT_DESKTOP || null },
    players: player.available(), throughputKbps: Math.round(health.throughput()) || null, gpu: await gpuReport(), encoder: (await gpuenc.detect(), gpuenc.report()), vsr: vsr.report(),
    settings: { player: cfg.player, preferredResolution: cfg.preferredResolution, resolutions: cfg.resolutions, verifyAudio: cfg.verifyAudio, allowUncached: cfg.allowUncached, hdrPolicy: cfg.hdrPolicy, liveTv: !!cfg.xtreamUrl, animeAudio: cfg.animeAudio, customTorrentio: !!cfg.torrentioUrl, logins: secrets.report().status, videoEncoder: cfg.videoEncoder,
      live: { providers: providers.list(cfg).length, backup: cfg.liveBackup, format: cfg.liveFormat, delay: cfg.liveDelay, rewind: cfg.liveRewind, fps: cfg.liveFps, fpsCut: cfg.liveFpsCut, ai: cfg.liveVsr ? cfg.liveVsrMode : 'off' },
      drawing: { videoDecode: cfg.windowVideoDecode, compositing: cfg.windowCompositing, windowSystem: cfg.windowSystem } },
  };
}

let guarded = false;
function createServer(port) {
  // A failure in one request (a dead link, a dropped connection) must never take the whole app down.
  if (!guarded) { guarded = true; process.on('unhandledRejection', (e) => console.error('unhandled:', e && e.message ? e.message : e)); }
  gpuenc.detect();   // in the background: the first conversion waits for it only if it hasn't finished yet
  vsr.detect();      // the same (it waits for the encoder check, then loads NVIDIA's VFX SDK once if it's installed)
  sync.start(() => remote.send({ type: 'synced' }));
  if (config.loadConfig().remoteEnabled || config.loadConfig().syncEnabled) remote.start(() => selfPort || port).catch((e) => diag.log('remote.fail', { error: String(e.message).slice(0, 120) }));
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  // what a restart would cut short: a recording, or something playing
  const updater = updates.create({ busy: () => ([...offline.active.values()].some((a) => a.kind === 'rec') ? 'recording' : health.active() > 0 ? 'playing' : '') });
  const routes = {
    async 'GET /api/config'() { return redacted(config.loadConfig()); },
    async 'POST /api/config'(req) {
      const body = await readBody(req);
      if (body.realDebridKey === '' && body.keepKey) delete body.realDebridKey;
      if (body.tmdbKey === '' && !body.clearTmdbKey) delete body.tmdbKey; // blank means keep the saved key
      if (body.xtreamUrl === '') body.xtreamPass = '';                          // removing the server clears the login too
      else if (body.xtreamPass === '') delete body.xtreamPass;                  // blank means keep the saved password
      if (body.xtream2Url === '') body.xtream2Pass = '';                        // the same for the second provider
      else if (body.xtream2Pass === '') delete body.xtream2Pass;
      delete body.keepKey; delete body.clearTmdbKey;
      // (a saved username that can't be read now shows as blank: saving the form then must not erase it)
      const locked = config.loadConfig().locked || [];
      for (const [k, url] of [['xtreamUser', 'xtreamUrl'], ['xtream2User', 'xtream2Url'], ['torrentioUrl', '']]) if (body[k] === '' && locked.includes(k) && body[url] !== '') delete body[k];
      return redacted(config.saveConfig(body));
    },
    // RTX Video Super Resolution for Live TV: waits for the startup test (the player asks once, in the background)
    async 'GET /api/vsr'() { await vsr.detect(); return vsr.report(); },
    // check again (after bin/install-vsr.sh or a driver update), without restarting StreamSnap
    async 'POST /api/vsr/recheck'() { await vsr.recheck(); return vsr.report(); },
    // Settings' "Restart now" (drawing settings take effect on a restart): only in the app window
    async 'POST /api/app/restart'() {
      if (!host.desktop()) throw new HttpError(400, 'Restart StreamSnap yourself to apply this.');
      setTimeout(() => host.restart(), 300);
      return { ok: true };
    },
    // a newer StreamSnap (lib/updates.js): what's known, look now, get it, put it in place
    async 'GET /api/update'() { return updater.state(); },
    async 'POST /api/update/check'() { await updater.check(); return updater.state(); },
    async 'POST /api/update/install'() { try { await updater.install(); } catch (e) { throw new HttpError(400, e.message); } return updater.state(); },
    async 'GET /api/info'() {
      await gpuenc.detect();
      return { players: player.available(), encoder: gpuenc.report(), vsr: vsr.report(), desktop: { app: host.desktop(), linux: process.platform === 'linux', windows: process.platform === 'win32', wayland: !!process.env.WAYLAND_DISPLAY }, languages: Object.fromEntries(Object.entries(LANGS).map(([k, v]) => [k, v.name])) };
    },
    async 'GET /api/catalog'(req, q) {
      return cinemeta.catalog(q.get('type'), { search: q.get('q') || '', genre: q.get('genre') || '', skip: q.get('skip') || 0 });
    },
    async 'GET /api/meta'(req, q) {
      const meta = await metaFor(q.get('type'), q.get('id'));
      if (!meta) throw new HttpError(404, 'Not found');
      const data = config.loadData();
      meta.inLibrary = data.library.some((m) => titleOf(m.id) === meta.imdb_id);
      meta.inContinue = continueList(data).some((c) => c.id === meta.imdb_id);
      meta.watched = data.watched;
      // Most recently touched episode of this series, so the page can reopen where the user left off.
      const last = Object.values(data.progress).filter((p) => p.meta && titleOf(p.meta.id) === meta.imdb_id && p.meta.videoId).sort((a, b) => b.at - a.at)[0];
      if (last) meta.lastWatched = { videoId: last.meta.videoId, finished: last.dur > 0 && last.pos / last.dur > 0.9 };
      return meta;
    },
    // Everything a person is credited on. With a TMDB key it's their full filmography; without one (or if TMDB is down)
    // it falls back to Cinemeta's search, checked against each title's credits, which only finds the best-known work.
    async 'GET /api/person'(req, q) {
      const name = String(q.get('name') || '').trim(), from = q.get('from') || '';
      if (name.length < 2 || name.length > 80) throw new HttpError(400, 'bad name');
      const tmdbKey = config.loadConfig().tmdbKey;
      const key = `${people.norm(name)}|${from}|${tmdbKey ? 1 : 0}`, hit = personCache.get(key);
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.out;
      let out, notice = '';
      if (tmdbKey) {
        try {
          const f = await tmdb.filmography(name, tmdbKey, from);
          if (f.items.length) out = { ...f, other: [], source: 'tmdb' };
        } catch (e) { notice = e.message; }
      }
      if (!out) out = { ...(await people.find(name, { catalog: cinemeta.catalog, meta: cinemeta.meta })), source: 'cinemeta', needsKey: !tmdbKey, notice };
      if (out.items.length) { personCache.set(key, { at: Date.now(), out }); if (personCache.size > 100) personCache.delete(personCache.keys().next().value); }
      return out;
    },
    // Other films in the same franchise (needs a TMDB key); never an error page, just "nothing to show".
    async 'GET /api/collection'(req, q) {
      const key = config.loadConfig().tmdbKey;
      if (!key) return { needsKey: true };
      try { return (await tmdb.collectionFor(q.get('id'), key)) || { parts: [] }; }
      catch (e) { return { parts: [], error: e.message }; }
    },
    // ---- Live TV (Xtream Codes) ----
    async 'POST /api/live/test'(req) {
      const b = await readBody(req), cfg = config.loadConfig();
      try {
        return await new xtream.Xtream({ url: b.url, user: b.user, pass: b.pass || (b.second ? cfg.xtream2Pass : cfg.xtreamPass) }).account();
      } catch (e) { throw new HttpError(400, e.message); }
    },
    // Settings: each provider's account, how many of its connections are in use, and by whom (this app: a channel, a recording; else another device)
    async 'GET /api/live/connections'() {
      const cfg = config.loadConfig();
      return Promise.all(providers.list(cfg).map(async (p) => {
        const base = { idx: p.idx, label: p.label };
        let acc; try { acc = await p.client.account(); } catch (e) { return { ...base, error: e.message }; }
        const recs = [...offline.active.values()].filter((a) => a.kind === 'rec' && a.channelId != null && providers.providerOf(a.channelId) === p.idx);
        const playing = [...livesession._sessions.values()].filter((s) => s.active && !s.active.closed).map((s) => s.active.id)
          .find((id) => providers.providerOf(id) === p.idx);
        const ours = providers.holding(p.idx) + recs.length;
        return { ...base, status: acc.status, expires: acc.expires, max: acc.maxConnections, ours, used: Math.max(ours, acc.active || 0), playing: playing == null ? '' : providers.nameOf(playing), recording: recs.length };
      }));
    },
    async 'GET /api/live/browse'() {
      const cfg = config.loadConfig();
      if (!providers.configured(cfg)) return { configured: false };
      try {
        // both providers' channels as one list (lib/providers.js): a network's Lineup row gets copies from both
        const { categories, channels, providers: provs, errors } = await providers.catalog(cfg);
        const d = config.loadData();
        const { lineup: rows, kinds, localIds } = lineupOf(categories, channels);
        // event slots carry a different game every day: a favorite on one is gone (the Events view covers them)
        const slotIds = new Set(channels.filter((c) => kinds[c.cat] === 'events').map((c) => c.id));
        if ((d.liveFavorites || []).some((id) => slotIds.has(id))) {
          const keep = d.liveFavorites.filter((id) => !slotIds.has(id) || rows.some((r) => r.ids.includes(id)));
          if (keep.length !== d.liveFavorites.length) { diag.log('live.favorites.slots', { removed: d.liveFavorites.length - keep.length }); d.liveFavorites = keep; config.saveData(d); }
        }
        // (each network's own logo where the collection has a correct one: lib/netlogos.js)
        const withLogos = rows.map((r) => { const logo = netlogos.url(r.name); return logo ? { ...r, logo } : r; });
        return { configured: true, categories, channels, favorites: d.liveFavorites || [], hidden: d.liveHiddenCats || [], lineup: withLogos, kinds, localIds, providers: provs, errors };
      } catch (e) { throw new HttpError(502, e.message); }
    },
    // What's on now/next for a batch of channels (the page asks for the ones on screen).
    // An entry can name a Lineup row's copies, "45579~1921356~2151749": the first copy with listings answers for the row (keyed by
    // the first id). Most rows showed "No programme info" because only their first copy was asked, and one provider's group
    // (US| SPORTS NETWORK) had no listings where the other copies (MAX ESPN) had them.
    async 'GET /api/live/epg'(req, q) {
      const cfg = config.loadConfig();
      const entries = [...new Set((q.get('ids') || '').split(',').filter(Boolean))].slice(0, 30)
        .map((x) => [...new Set(String(x).split('~').map(Number).filter(Number.isInteger))].slice(0, 4)).filter((l) => l.length);
      const limit = Math.min(20, Math.max(2, Number(q.get('limit')) || 4));
      const out = {};
      if (!providers.configured(cfg) || !entries.length) return out;
      let next = 0;
      await Promise.all(Array.from({ length: 6 }, async () => {
        while (next < entries.length) {
          const list = entries[next++], key = list[0];
          out[key] = [];
          // copies known to have listings first, unknown next, known to have none last
          const order = list.map((id, i) => ({ id, i, r: epgHas.get(id) === true ? 0 : epgHas.get(id) === false ? 2 : 1 })).sort((a, b) => a.r - b.r || a.i - b.i);
          for (const { id } of order) {
            let got = []; try { got = await providers.epg(cfg, id, limit); } catch { /* none */ }
            epgHas.set(id, got.length > 0); if (epgHas.size > 20000) epgHas.delete(epgHas.keys().next().value);
            if (got.length) { out[key] = got; break; }
          }
        }
      }));
      return out;
    },
    // Live events from the provider's event slots, merged across slots, with start times checked against ESPN's schedules
    async 'GET /api/live/events'(req, q) {
      const cfg = config.loadConfig();
      if (!providers.configured(cfg)) return { configured: false, events: [] };
      // both providers' event slots: the same game on each becomes one event with feeds from both
      let categories, channels;
      try { ({ categories, channels } = await providers.catalog(cfg)); } catch (e) { throw new HttpError(502, e.message); }
      const now = Date.now();
      const sched = await Promise.race([schedules.all(now), new Promise((r) => setTimeout(() => r({}), 8000))]);   // ESPN slow: go without it
      const d = config.loadData();
      const stored = d.liveEventOffsets || {};
      const fresh = liveEvents.calibrate(categories, channels, sched, now);
      let changed = false;
      for (const [cat, v] of Object.entries(fresh)) {
        if (!stored[cat] || stored[cat].min !== v.min) { changed = true; diag.log('events.clock', { cat: (categories.find((c) => c.id === cat) || {}).name || cat, offsetMin: v.min, games: v.n }); }
        stored[cat] = { min: v.min, n: v.n, at: now };
      }
      if (changed) { d.liveEventOffsets = stored; config.saveData(d); }
      const offsets = Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, v.min]));
      const events = liveEvents.collect(categories, channels, { hidden: d.liveHiddenCats || [], all: q.get('all') === '1', offsets, schedules: sched, now });
      return { configured: true, now, events, checked: Object.keys(sched).filter((k) => sched[k]) };
    },
    // The playing tune's providers: which one is playing, and what's standing by (the player shows it)
    async 'GET /api/live/session'(req, q) {
      const ss = livesession.get(q.get('sid') || '');
      if (ss && q.get('behind') === '1') ss.keepUntil = Date.now() + 25000;   // paused, or in the past: the player may not be reading, and still be there
      if (ss && q.get('ahead') != null) ss.noteBuffer(Math.max(0, Math.min(300, Number(q.get('ahead')) || 0)));   // the player's buffer
      return ss ? ss.status() : { provider: '', standby: null };
    },
    // the viewer's audio delay for the channel playing (kept per channel; applied by a seamless rejoin)
    async 'POST /api/live/audiodelay'(req) {
      const b = await readBody(req), ss = livesession.get(String(b.sid || ''));
      if (!ss) throw new HttpError(404, 'Nothing is playing.');
      return { ms: ss.setAudioDelay(b.ms === null ? null : Number(b.ms) || 0) };
    },
    // which copy of a network, or feed of a game, to start with right now, and what each sends (lib/livecopies.js rank())
    async 'GET /api/live/rank'(req, q) {
      const ids = String(q.get('ids') || '').split(',').map(Number).filter((x) => Number.isInteger(x) && x > 0).slice(0, 24);
      return { copies: livecopies.rank(config.loadConfig(), ids) };
    },
    // While nothing can play: does the provider answer at all, and is one of its connections free? (Neither question takes one.)
    async 'GET /api/live/reachable'(req, q) { const cfg = config.loadConfig(); return { reachable: await livecopies.reachable(cfg, liveId(cfg, q.get('id'))) }; },
    async 'GET /api/live/free'(req, q) { const cfg = config.loadConfig(); return livecopies.connections(cfg, liveId(cfg, q.get('id'))); },
    // Switch to the stand-by now: the viewer's button, or the player seeing the stream stall over and over
    async 'POST /api/live/switch'(req) {
      const b = await readBody(req), ss = livesession.get(String(b.sid || ''));
      if (!ss) throw new HttpError(404, 'Nothing is playing.');
      const reason = ['manual', 'stalls'].includes(b.reason) ? b.reason : 'manual';
      // the player asking on its own (stalls) gets the same rule as the server's own switches; the viewer's button always switches
      if (reason === 'stalls' && homenet.down) throw new HttpError(409, homenet.say(homenet.where));
      if (reason === 'stalls' && ss.byHand()) throw new HttpError(409, 'The viewer has just chosen this one.');
      // (and only if it helps: it used to be enough that the other copy was connected. Dec 28: moved to one 20 s behind that was slow as well,
      // and back half a minute later, with a stop in between)
      const why = reason === 'stalls' && ss.active && ss.standby ? ss.staying(ss.active, ss.standby, true) : '';
      if (why) { diag.log('live.switch.no', { key: ss.active.key, standby: ss.standby.key, why }); throw new HttpError(409, 'The other stream has nothing more to show yet.'); }
      const more = reason === 'manual' ? ss.reach(ss.standby) : null;
      if (!ss.switchTo(reason, true)) throw new HttpError(409, ss.standby ? 'The other stream isn’t ready yet.' : 'There’s no other stream to switch to.');
      return { ...ss.status(), behind: more < -5 ? Math.round(-more) : 0 };
    },
    // Hide (or show again) categories the user doesn't want to see; with hundreds of them this is the main tidy-up.
    async 'POST /api/live/hide'(req) {
      const b = await readBody(req);
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter((x) => /^(\d+|\d:[\w-]{1,20})$/.test(x)).slice(0, 5000);
      const data = config.loadData();
      const hidden = new Set(data.liveHiddenCats || []);
      for (const id of ids) b.hide ? hidden.add(id) : hidden.delete(id);
      data.liveHiddenCats = [...hidden];
      config.saveData(data);
      return { hidden: data.liveHiddenCats };
    },
    // Is a running stream limited by the provider or by this computer? (see lib/health.js)
    async 'GET /api/health'(req, q) { return health.snapshot(q.get('key') || ''); },
    async 'POST /api/live/favorite'(req) {
      const id = Number((await readBody(req)).id);
      if (!Number.isInteger(id)) throw new HttpError(400, 'bad channel');
      const data = config.loadData();
      const favs = new Set(data.liveFavorites || []);
      favs.has(id) ? favs.delete(id) : favs.add(id);
      data.liveFavorites = [...favs];
      config.saveData(data);
      return { favorites: data.liveFavorites };
    },
    async 'GET /api/streams'(req, q) {
      const cfg = config.loadConfig();
      const type = q.get('type'), id = q.get('id');
      if (!/^(movie|series)$/.test(type) || !EPISODE_ID.test(id || '')) throw new HttpError(400, 'bad type or id');
      if (anime.isKitsuId(id)) { try { return await animeStreams(cfg, id, q.get('audio')); } catch (e) { throw new HttpError(502, e.message); } }
      const t0 = Date.now();
      let all;
      try { all = await torrentio.fetchStreams(cfg, type, id); } catch (e) { throw new HttpError(502, e.message); }
      const tFetch = Date.now() - t0;
      for (const s of all) remember(streamsByRef, s.ref, s, 6000);
      let { picks, hidden } = selectStreams(all, cfg, rankOpts(type));
      const t1 = Date.now();
      let verified = await verifyAudio(picks, cfg, hidden);
      const tVerify = Date.now() - t1;
      // Nothing in the user's language: better to offer every available stream (labelled) than an empty page.
      let languageFallback = false;
      if (!verified.length && all.length) {
        const any = selectStreams(all, cfg, { ...rankOpts(type), ignoreLanguage: true });
        if (any.picks.length) { verified = any.picks; hidden = { ...any.hidden, language: 0 }; languageFallback = true; }
      }
      diag.log('streams', { id, fetchMs: tFetch, verifyMs: tVerify, total: all.length });
      return {
        timings: { fetchMs: tFetch, verifyMs: tVerify, totalMs: Date.now() - t0 },
        languageFallback,
        total: all.length, hidden, language: LANGS[cfg.nativeLanguage]?.name || cfg.nativeLanguage,
        picks: verified.map((p) => ({ resolution: p.resolution, stream: publicStream(p.stream), alternatives: p.alternatives.map(publicStream) })),
      };
    },
    // Subtitles for a title; with `ref` (the release that's playing) they're asked for by that file's fingerprint and name, so ones timed
    // for this exact release come first
    async 'GET /api/subtitles'(req, q) {
      const cfg = config.loadConfig();
      if (!cfg.subtitles) return [];
      const type = q.get('type'), id = q.get('id'), ref = q.get('ref') || '';
      let file = null, hashed = false;
      const st = /^[0-9a-f]{20}$/.test(ref) ? streamsByRef.get(ref) : null;
      const t0 = Date.now();
      if (st) {
        file = { filename: st.filename || '', size: st.size || 0 };
        const k = releaseKey(st) || ref;
        let fp = fileHashes.get(k);
        if (!fp) { try { fp = await subtitles.fileHash(await checkedUrl(ref)); remember(fileHashes, k, fp, 500); } catch (e) { diag.log('subs.hash.fail', { reason: String(e.message).slice(0, 100) }); } }
        if (fp) { file.size = fp.size; file.hash = fp.hash; hashed = true; }
      }
      try {
        // (the caption service knows titles by their IMDb number; anime goes by another catalog's, which knows the IMDb one of nearly every episode)
        const known = anime.isKitsuId(id) ? await kitsu.imdb(id).catch(() => []) : [{ type, id }];
        let list = [], tries = 0; while (!list.length && tries < known.length) { const k = known[tries++]; list = await subtitles.listSubtitles(k.type, k.id, cfg.nativeLanguage, file); }
        if (st) diag.log('subs.list', { key: `vod:${ref}`, found: list.length, noImdb: known.length ? undefined : true, tries: tries > 1 ? tries : undefined, forFile: list.filter((x) => x.match === 'file').length, hashed, ms: Date.now() - t0 });
        return list;
      } catch (e) { diag.log('subs.list.fail', { reason: String(e.message).slice(0, 100) }); return []; }
    },
    // The caption tracks inside the file that's playing, as the file itself lists them (null until its header went by)
    async 'GET /api/insubs'(req, q) {
      const ref = q.get('ref') || ''; if (!/^[0-9a-f]{20}$/.test(ref)) throw new HttpError(400, 'bad ref');
      const mkv = mkvsubs.isMkv(ref);
      return { known: mkv !== null, tracks: mkv ? inFile(ref, null, config.loadConfig().nativeLanguage) : null };
    },
    // Lines of one of them: the ones after the `after`th; `t`: where the viewer is
    async 'GET /api/insub'(req, q) {
      const ref = q.get('ref') || '', n = Number(q.get('n')); if (!/^[0-9a-f]{20}$/.test(ref) || !Number.isInteger(n) || n < 0 || n > 99) throw new HttpError(400, 'bad request');
      return captionsOf(ref, n, Math.max(0, Number(q.get('after')) || 0), Math.max(0, Number(q.get('t')) || 0));
    },
    // When the lines of one of them start: what a downloaded caption is lined up with
    async 'GET /api/insub/starts'(req, q) {
      const ref = q.get('ref') || '', n = Number(q.get('n')); if (!/^[0-9a-f]{20}$/.test(ref) || !Number.isInteger(n) || n < 0) throw new HttpError(400, 'bad request');
      let s = mkvsubs.starts(ref, n);
      if (s && !s.whole && await readIndex(ref)) s = mkvsubs.starts(ref, n);
      return s || { whole: false, at: [] };
    },
    async 'GET /api/resume'(req, q) {
      const p = config.loadData().progress[q.get('key')];
      return { ...resumePoint(p), stream: (p && p.meta && p.meta.stream) || null };
    },
    async 'GET /api/probe'(req, q) {
      const ref = q.get('ref');
      if (!/^[0-9a-f]{20}$/.test(ref || '')) throw new HttpError(400, 'bad ref');
      const al = q.get('al');
      const info = await probe(ref, /^[a-z]{2,3}$/.test(al || '') ? al : undefined);
      // about to be converted: fetch the file's start and end now, both at once, so the converter finds them waiting
      if (info.mode === 'compat' && localSrc(ref)) source.warm(ref, srcOpts(ref)).catch(() => {});
      return info;
    },
    // Where a converted stream starting at t really starts (the keyframe at or before it), so the player can show the right time.
    // what is known of the sound of a show's opening (lib/tunes.js)
    async 'GET /api/tunes'(req, q) { return tunes.get(showId(q)); },
    async 'POST /api/tunes'(req, q) { return { ok: await tunes.set(showId(q), await readBody(req)) }; },
    async 'GET /api/keyframe'(req, q) {
      const ref = q.get('ref'), t = parseFloat(q.get('t'));
      if (!/^[0-9a-f]{20}$/.test(ref || '') || !Number.isFinite(t) || t < 0) throw new HttpError(400, 'bad request');
      if (!player.available().ffprobe) return { start: null };
      return { start: await keyframeBefore(ref, t).catch(() => null) };
    },
    // Why won't this stream play? Re-resolves it from scratch and asks the provider for its first bytes.
    async 'GET /api/stream-check'(req, q) {
      const ref = q.get('ref');
      if (!/^[0-9a-f]{20}$/.test(ref || '')) throw new HttpError(400, 'bad ref');
      resolved.delete(ref);
      try {
        const url = await resolveFinal(ref, { fresh: true });
        const r = await fetch(url, { headers: { range: 'bytes=0-1' }, signal: AbortSignal.timeout(20000) });
        r.body && r.body.cancel().catch(() => {});
        if (r.status >= 400) return { ok: false, reason: `The provider answered ${r.status} for this file. It may have been removed; pick another release.` };
        const type = r.headers.get('content-type') || '';
        if (/^(text\/html|application\/json)/i.test(type)) return { ok: false, reason: 'The provider returned a web page instead of the video. Pick another release.' };
        return { ok: true };
      } catch (e) { return { ok: false, reason: e.message }; }
    },
    // Hand a stream to an external player (mpv / VLC).
    async 'POST /api/play'(req) {
      const { ref, key, title, meta, subs = [] } = await readBody(req);
      const cfg = config.loadConfig();
      let choice = player.pickPlayer(cfg.player);
      if (choice === 'browser') choice = player.pickPlayer('auto');
      if (choice === 'browser') throw new HttpError(400, 'Neither mpv nor VLC is installed.');
      const url = await checkedUrl(ref);
      const files = [];
      for (const r of subs) { try { files.push(await subtitles.fetchToFile(r)); } catch { /* subtitle is optional */ } }
      const { pos } = resumePoint(config.loadData().progress[key]);
      player.launch(choice, { url, title: String(title || 'StreamSnap'), subs: files, start: pos, onProgress: (p, d) => recordProgress(key, p, d, meta) });
      return { player: choice, start: pos };
    },
    async 'POST /api/progress'(req) {
      const { key, pos, dur, meta } = await readBody(req);
      if (typeof key === 'string' && Number.isFinite(pos) && Number.isFinite(dur)) recordProgress(key, pos, dur, meta);
      return { ok: true };
    },
    // Series in the library or Continue watching that have aired episodes after the last one the user watched.
    async 'GET /api/new-episodes'() {
      const data = config.loadData();
      await knowShows(data);
      const ids = new Map();
      for (const m of [...data.library, ...(data.pinned || [])]) if (m.type === 'series') ids.set(titleOf(m.id), m);
      for (const p of Object.values(data.progress)) if (p.meta && p.meta.type === 'series') ids.set(titleOf(p.meta.id), p.meta);
      const out = {};
      await Promise.all([...ids.keys()].slice(0, 60).map(async (id) => {
        try { const n = newEpisodeCount(data, id, await metaFor('series', id)); if (n) out[id] = n; } catch { /* offline: no badge */ }
      }));
      return out;
    },
    // ---- Anime (Kitsu catalog; Torrentio's anime providers for the files) ----
    // The catalog lists every season as a title of its own; here each show is in it once. `next`: where the following page starts, null at the end.
    async 'GET /api/anime/catalog'(req, q) {
      const kind = ['trending', 'popular', 'airing', 'rating'].includes(q.get('kind')) ? q.get('kind') : 'trending', skip = Number(q.get('skip')) || 0, words = (q.get('q') || '').slice(0, 80);
      try {
        const list = await kitsu.catalog({ kind, genre: q.get('genre') || '', q: words, skip });
        await kitsu.ensure(list.map((m) => m.id), 2000);     // (the first time a show turns up; after that it's known)
        const items = AnimeShow.fold(list, kitsu.known);
        return { items: words ? AnimeShow.ranked(items, kitsu.known) : items, next: list.next };
      } catch (e) { throw new HttpError(502, e.message); }
    },
    // What belongs to a title besides its seasons: films, OVAs, specials, and the shows before and after it.
    async 'GET /api/anime/related'(req, q) {
      if (!isAnime(q.get('id'))) throw new HttpError(400, 'bad id');
      try { return await kitsu.related(q.get('id')); } catch (e) { throw new HttpError(502, e.message); }
    },
    // Which of these titles can be watched subbed / dubbed (looked up from the releases that exist; remembered for a day).
    async 'GET /api/anime/audio'(req, q) {
      const ids = [...new Set((q.get('ids') || '').split(',').filter((x) => /^kitsu:\d+$/.test(x)))].slice(0, 30);
      const cfg = config.loadConfig(), out = {};
      let i = 0;
      await Promise.all(Array.from({ length: 6 }, async () => {
        while (i < ids.length) {
          const id = ids[i++], hit = animeaudio.get(id);
          if (hit) { out[id] = hit; continue; }
          try {
            const list = (await animeStreamList(cfg, [`${id}:1`, id])).filter((x) => x.cached || cfg.allowUncached);
            const a = anime.availability(list);
            animeaudio.set(id, a); out[id] = a;
          } catch { out[id] = null; }           // couldn't look: leave it unmarked and try again next time
        }
      }));
      return out;
    },
    // ---- Sports tabs (NBA, NFL, college football and basketball, NHL, MLB, WNBA: lib/leagues.js) ----
    // the leagues there are, and the ones on the home bar
    async 'GET /api/sports/leagues'() { return { leagues: leagues.publicList(), tabs: config.loadConfig().sportsTabs || ['nba'] }; },
    // A day's games (the page sends its own midnight to midnight, so "today" is the user's), or a football week's (up to 8 days).
    // With none, the next day that has games.
    async 'GET /api/sports/today'(req, q) { return sportsToday(leagueOf(q), q); },
    async 'GET /api/sports/teams'(req, q) { const e = leagueOf(q); try { return await e.teams(); } catch (err) { throw new HttpError(502, err.message); } },
    async 'GET /api/sports/team'(req, q) {
      const e = leagueOf(q);
      try { return await e.teamSeason(q.get('id')); } catch (err) { throw new HttpError(err.status === 400 ? 400 : 502, err.message); }
    },
    async 'GET /api/sports/boxscore'(req, q) {
      const e = leagueOf(q);
      try { return await e.boxScore(q.get('id')); } catch (err) { throw new HttpError(err.status === 400 ? 400 : 502, err.message); }
    },
    // One game with fresh score/status and the best channels to watch it on (needs Live TV).
    async 'GET /api/sports/game'(req, q) { return sportsGame(leagueOf(q), q); },
    // (the NBA tab's own addresses, as before)
    async 'GET /api/nba/today'(req, q) { return sportsToday(sports.league('nba'), q); },
    async 'GET /api/nba/teams'() { try { return await nba.teams(); } catch (e) { throw new HttpError(502, e.message); } },
    async 'GET /api/nba/team'(req, q) {
      try { return await nba.teamSeason(q.get('id')); } catch (e) { throw new HttpError(e.status === 400 ? 400 : 502, e.message); }
    },
    async 'GET /api/nba/boxscore'(req, q) {
      try { return await nba.boxScore(q.get('id')); } catch (e) { throw new HttpError(e.status === 400 ? 400 : 502, e.message); }
    },
    async 'GET /api/nba/game'(req, q) { return sportsGame(sports.league('nba'), q); },
    // ---- Diagnostics ----
    // Events from the player (stalls, skips, re-syncs...). Each stall gets what the server knew at the time attached to it.
    async 'POST /api/diag'(req) {
      const b = await readBody(req);
      for (const e of (Array.isArray(b.events) ? b.events : []).slice(0, 300)) {
        if (!e || typeof e.type !== 'string' || !/^[a-z][\w.-]{0,39}$/.test(e.type)) continue;
        const f = {};
        for (const [k, v] of Object.entries(e)) if (k !== 'type' && k !== 't' && /^[a-zA-Z]\w{0,23}$/.test(k) && (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 200) || v === null)) f[k] = v;
        if (e.type === 'stall' && Number.isFinite(f.start)) Object.assign(f, diag.context(typeof f.key === 'string' ? f.key : '', f.start, f.start + (f.ms || 0)));
        // waiting at the very start (the cushion filling as a stream opens) when nothing else explains it
        if (e.type === 'stall' && f.atStart && (!f.verdict || f.verdict === 'unknown' || f.verdict === 'ok')) f.verdict = 'start';
        // a real stall on a live channel (not the start, not after a seek): that channel starts with a deeper cushion next time
        if (e.type === 'stall' && f.kind === 'live' && f.ms >= 1500 && !f.atStart && !f.afterSeek && /^live:\d+$/.test(f.key || '')) { const ch = livesession.playing(Number(f.key.slice(5))); livehistory.stall(ch); }
        diag.log(e.type, { src: 'player', ...f });
      }
      return { ok: true };
    },
    async 'POST /api/caps'(req) {
      const b = await readBody(req);
      clientCaps.hevc = b.hevc === true; clientCaps.hevc10 = b.hevc10 === true;
      const hw = b.hw && typeof b.hw === 'object' ? Object.fromEntries(Object.entries(b.hw).filter(([k, v]) => /^\w{1,12}$/.test(k) && typeof v === 'string').slice(0, 6).map(([k, v]) => [k, v.slice(0, 40)])) : undefined;
      diag.log('caps', { hevc: clientCaps.hevc, hevc10: clientCaps.hevc10, mse: b.mse === true, ...(b.reason === 'failed' ? { reason: 'HEVC failed to decode here' } : {}), ...(hw ? { hw } : {}) });
      return clientCaps;
    },
    async 'GET /api/diagnostics'() {
      const r = diag.recent();
      return { enabled: diag.enabled(), file: diag.file(), last24h: r };
    },
    async 'GET /api/diagnostics/report'(req, q) {
      const days = Math.min(30, Math.max(1, Number(q.get('days')) || 7));
      return diag.report({ days, environment: await diagEnvironment() });   // reads the log file in slices, never freezing playback
    },
    async 'POST /api/diagnostics/clear'() { diag.clear(); return { ok: true }; },
    // ---- Downloads and DVR ----
    async 'GET /api/offline'() { return offline.list(); },
    async 'POST /api/offline/download'(req) {
      const { ref, title, subtitle, meta } = await readBody(req);
      const st = streamsByRef.get(ref);
      if (!st) throw new HttpError(404, 'Stream expired, reload the stream list.');
      if (typeof title !== 'string' || !title) throw new HttpError(400, 'bad title');
      return offline.addDownload({ title, subtitle: String(subtitle || ''), resolution: st.resolution, size: st.size, filename: st.filename, meta, src: st.url });
    },
    async 'POST /api/offline/pause'(req) { offline.pauseDownload(String((await readBody(req)).id)); return { ok: true }; },
    async 'POST /api/offline/resume'(req) { offline.resumeDownload(String((await readBody(req)).id)); return { ok: true }; },
    async 'POST /api/offline/remove'(req) { offline.remove(String((await readBody(req)).id)); return { ok: true }; },
    // Make a finished download/recording playable by the normal player; returns a stream the client can open.
    async 'GET /api/offline/play'(req, q) {
      let j = offline.find(q.get('id'));
      if (j && j.channelId && j.status === 'done' && /\.ts$/i.test(j.file || '')) { await offline.remux(j.id); j = offline.find(j.id); }   // fix the timeline first, or seeking breaks
      if (!j || j.status !== 'done' || !j.file) throw new HttpError(404, 'That file isn\'t ready.');
      const ref = crypto.createHash('sha1').update('offline:' + j.id + ':' + path.basename(j.file)).digest('hex').slice(0, 20);
      const isRec = !!j.channelId;
      const st = { ref, url: `http://${req.headers.host}/api/file/${j.id}`, name: j.title, filename: path.basename(j.file), resolution: isRec ? 'Recording' : j.resolution, size: j.bytes || j.total || 0, seeders: 0, provider: 'Offline', languageLine: '', cached: true, hdr: false, source: '', codec: '', forceCompat: isRec };
      remember(streamsByRef, ref, st, 6000);
      resolved.delete(ref);
      return { stream: publicStream(st), meta: j.meta || {}, title: j.title, subtitle: j.subtitle || '', recording: isRec, id: j.id };
    },
    async 'POST /api/dvr/record'(req) {
      const b = await readBody(req), cfg = config.loadConfig();
      if (!providers.configured(cfg)) throw new HttpError(400, 'Live TV isn\'t set up.');
      if (!/^\d+$/.test(String(b.channelId))) throw new HttpError(400, 'bad channel');
      const now = Date.now();
      const start = Number.isFinite(b.start) ? b.start : now;
      const end = Number.isFinite(b.end) ? b.end : start + (Number(b.minutes) || 60) * 60000;
      try {
        const rec = offline.schedule({ channelId: b.channelId, name: String(b.name || 'Recording').slice(0, 120), start, end, padded: !!b.padded, alts: Array.isArray(b.alts) ? b.alts : [] });
        offline.tick({ pick: recordingPicker(cfg) });   // starts right away when it's due now
        return { ...rec, status: rec.start <= Date.now() + 1000 ? 'recording' : rec.status };
      }
      catch (e) { throw new HttpError(e.status || 400, e.message); }
    },
    // A title's cast with photos (TMDB, when a key is set): the cast cards on its page. Without a key: [] (initials are shown).
    async 'GET /api/cast'(req, q) {
      const id = q.get('id') || '', key = config.loadConfig().tmdbKey;
      if (!/^tt\d+$/.test(id) || !key) return [];
      try { return await tmdb.castOf(id, key); } catch { return []; }
    },
    // Get the picked stream ready while its page is open, so Play starts at once: the provider's link, what's inside the file (whether
    // it needs converting), and for converted files the file's start and end (lib/source.js). All three are cached anyway; this only
    // does them early. Never while something plays (it would compete for the connection), and once per stream.
    async 'POST /api/prepare'(req) {
      const ref = String((await readBody(req)).ref || '');
      if (!/^[0-9a-f]{20}$/.test(ref) || !streamsByRef.has(ref)) throw new HttpError(400, 'bad ref');
      if (health.active() > 0) return { skipped: 'playing' };
      if (!prepared.has(ref)) {
        const t0 = Date.now();
        prepared.set(ref, (async () => {
          await resolveFinal(ref);
          const info = await probe(ref);
          if (info.mode === 'compat' && localSrc(ref)) source.warm(ref, srcOpts(ref)).catch(() => {});
          diag.log('prepare', { ref, ms: Date.now() - t0, mode: info.mode });
          return info.mode;
        })().catch((e) => { prepared.delete(ref); diag.log('prepare', { ref, error: String(e.message || e).slice(0, 100) }); return null; }));
        if (prepared.size > 50) prepared.delete(prepared.keys().next().value);
      }
      return { mode: await prepared.get(ref) };
    },
    // ---- Phone remote (lib/remote.js) ----
    async 'GET /api/remote/info'() { return remote.info(); },
    async 'POST /api/remote/enable'(req) {
      const on = !!(await readBody(req)).on;
      config.saveConfig({ remoteEnabled: on });
      if (on) { try { await remote.start(() => selfPort || port); } catch (e) { throw new HttpError(500, `Couldn’t start the phone remote: ${e.message}`); } }
      else if (!config.loadConfig().syncEnabled) remote.stop();
      return remote.info();
    },
    // ---- Sync with the phone app (lib/sync.js), on the same server ----
    async 'POST /api/sync/enable'(req) {
      const on = !!(await readBody(req)).on;
      config.saveConfig({ syncEnabled: on });
      if (on) { try { await remote.start(() => selfPort || port); } catch (e) { config.saveConfig({ syncEnabled: false }); throw new HttpError(500, `Couldn’t start syncing: ${e.message}`); } }
      else if (!config.loadConfig().remoteEnabled) remote.stop();
      return remote.info();
    },
    async 'POST /api/sync/forget'(req) { sync.forget(String((await readBody(req)).id || '')); return remote.info(); },
    async 'POST /api/remote/forget'(req) { remote.forget(String((await readBody(req)).id || '')); return remote.info(); },
    // the app window reports what's playing (the phone shows it)
    async 'POST /api/remote/state'(req) { remote.setState(await readBody(req)); return NO_CONTENT; },
    async 'GET /api/dvr/active'() {
      const cfg = config.loadConfig(), recs = [...offline.active.values()].filter((a) => a.kind === 'rec');
      const p0 = recs.length ? await providers.maxConnections(cfg, 0) : null;
      // the same provider as what's being watched: that's when watching may buffer (with two providers it's kept apart where it can be)
      const live = livesession.activeProviders(), clash = recs.some((a) => live.has(providers.providerOf(a.channelId)));
      return { recording: recs.length, maxConnections: p0, providers: providers.list(cfg).length, clash };
    },
    async 'POST /api/dvr/stop'(req) { offline.stopRecording(String((await readBody(req)).id)); return { ok: true }; },
    async 'GET /api/library'() {
      const data = config.loadData();
      const cont = await continueWatching(data);
      await backfillGenres(data);
      const seen = new Set(), library = data.library.map(shownAs).filter((m) => !seen.has(m.id) && seen.add(m.id));   // (two seasons saved one by one: their show, once)
      return { library, continueWatching: cont, watched: data.watched };
    },
    // Idempotent add (the toggle above is for the details page); used by the "+" on cover art.
    async 'POST /api/library/add'(req) {
      const { id, type, name, poster, genres } = await readBody(req);
      if (!TITLE_ID.test(id || '') || !/^(movie|series)$/.test(type)) throw new HttpError(400, 'bad title');
      const data = config.loadData();
      if (!data.library.some((m) => titleOf(m.id) === titleOf(id))) {
        const clean = Array.isArray(genres) ? genres.filter((g) => typeof g === 'string').slice(0, 8) : [];
        data.library.unshift({ id, type, name: String(name || ''), poster: String(poster || ''), genres: clean });
        config.saveData(data);
      }
      return { inLibrary: true };
    },
    async 'POST /api/library/remove'(req) {
      const { id } = await readBody(req);
      const data = config.loadData();
      data.library = data.library.filter((m) => titleOf(m.id) !== titleOf(id));
      config.saveData(data);
      return { ok: true };
    },
    // "Continue watching" is derived from saved progress, so removing a title clears its progress entries.
    async 'POST /api/continue/add'(req) {
      const { id, type, name, poster } = await readBody(req);
      if (!TITLE_ID.test(id || '') || !/^(movie|series)$/.test(type)) throw new HttpError(400, 'bad title');
      const data = config.loadData();
      data.pinned = (data.pinned || []).filter((m) => titleOf(m.id) !== titleOf(id));
      data.pinned.unshift({ id, type, name: String(name || ''), poster: String(poster || ''), at: Date.now() });
      config.saveData(data);
      return { ok: true };
    },
    async 'POST /api/continue/remove'(req) {
      const { id } = await readBody(req);
      const data = config.loadData();
      data.pinned = (data.pinned || []).filter((m) => titleOf(m.id) !== titleOf(id));
      for (const [key, p] of Object.entries(data.progress)) if (p.meta && titleOf(p.meta.id) === titleOf(id)) delete data.progress[key];
      config.saveData(data);
      return { ok: true };
    },
    async 'POST /api/library'(req) {
      const { id, type, name, poster, genres } = await readBody(req);
      if (!TITLE_ID.test(id || '')) throw new HttpError(400, 'bad id');
      const data = config.loadData();
      const had = data.library.some((m) => titleOf(m.id) === titleOf(id));
      const clean = Array.isArray(genres) ? genres.filter((g) => typeof g === 'string').slice(0, 8) : [];
      if (had) data.library = data.library.filter((m) => titleOf(m.id) !== titleOf(id)); else data.library.unshift({ id, type, name, poster, genres: clean });
      config.saveData(data);
      return { inLibrary: !had };
    },
  };

  diag.start(() => health.active() > 0);
  diag.log('app.start', { port, pid: process.pid, ...(winTools.length ? { toolsFrom: winTools.join(' ; ').slice(0, 300) } : {}) });
  // the providers' channel lists, fetched once the app is up rather than when a game card or the guide first needs them
  setTimeout(() => { const cfg = config.loadConfig(); if (providers.configured(cfg)) providers.catalog(cfg).catch(() => {}); }, 3000).unref();
  if (host.desktop()) updater.start(() => config.loadConfig().updateCheck !== false);
  const sampler = setInterval(() => health.sample(), 5000);
  // while nothing plays or records: measure what the channels people choose between really send (lib/qualitysweep.js)
  qualitySweep.start({
    cfg: () => config.loadConfig(),
    // (anything playing counts, a movie too: the sweep's downloads and ffprobe runs ran under a whole episode)
    busy: () => checkers.size > 0 || livesession._sessions.size > 0 || health.activeKinds().length > 0 || [...offline.active.values()].some((a) => a.kind === 'rec'),
    // someone else watching on this provider (the provider's own count: the phone app, another device)
    othersOn: async (cfg, p) => (await providers.activeConnections(cfg, p)) - providers.holding(p),
    // (a one-connection account isn't checked in the background: the check would hold the only connection)
    maxOn: (cfg, p) => providers.maxConnections(cfg, p),
    wanted: async (cfg) => {
      const { categories, channels } = await providers.catalog(cfg);
      const now = Date.now(), d = config.loadData();
      // events on now or within three hours (on now first), then every Lineup network with more than one copy (sports first)
      const evs = liveEvents.collect(categories, channels, { now, schedules: {}, hidden: d.liveHiddenCats || [] })
        .filter((e) => e.start != null && e.start - now < 3 * 3600000 && (e.end == null || e.end > now))
        .sort((a, b) => (a.start > now) - (b.start > now) || a.start - b.start);
      const rows = lineupOf(categories, channels).lineup.filter((r) => r.ids.length > 1);
      const ids = [...evs.flatMap((e) => e.feeds), ...rows.flatMap((r) => r.ids)];
      return [...new Set(ids)].slice(0, 600);
    },
  });
  if (sampler.unref) sampler.unref();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!selfPort) selfPort = req.socket.localPort;
    try {
      // Guard against DNS rebinding and cross-site requests to this local API.
      if (!hosts.has(req.headers.host)) throw new HttpError(403, 'bad host');
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && !hosts.has(new URL(origin).host)) throw new HttpError(403, 'bad origin');
        if (!/application\/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'JSON only');
      }
      let m;
      if ((m = /^\/api\/stream\/([0-9a-f]{20})$/.exec(url.pathname)) && req.method === 'GET') return await proxyStream(req, res, m[1]);
      if (url.pathname === '/api/remote/events' && req.method === 'GET') return remote.attachApp(req, res);   // commands from the phone, to the app window
      // for ffmpeg / ffprobe on this computer only (they read the file from here, see lib/source.js)
      if ((m = /^\/api\/src\/([0-9a-f]{20})$/.exec(url.pathname)) && req.method === 'GET') {
        if (!streamsByRef.has(m[1])) throw new HttpError(404, 'Not found');
        const o = srcOpts(m[1]); if (url.searchParams.has('look')) o.tap = null;   // (somebody only looks at what's inside it: that's no reason to take captions from it)
        if (await source.serve(req, res, m[1], o)) return;
        return await proxyStream(req, res, m[1], { track: false });   // the provider doesn't do ranges: pass it through
      }
      if ((m = /^\/api\/file\/([0-9a-f]{16})$/.exec(url.pathname)) && req.method === 'GET') return offline.serveFile(req, res, m[1]);
      if ((m = /^\/api\/live\/stream\/(\d+)$/.exec(url.pathname)) && req.method === 'GET') {
        const cfg = config.loadConfig();
        if (!providers.configured(cfg) || !player.available().ffmpeg) throw new HttpError(400, player.available().ffmpeg ? 'Live TV isn\'t set up.' : 'Live TV needs ffmpeg (sudo dnf/apt install ffmpeg).');
        if (!providers.forId(cfg, m[1])) throw new HttpError(404, 'That channel’s provider isn’t set up any more.');
        const sp = url.searchParams;
        const opts = { delayMs: parseInt(sp.get('a'), 10) || 0, maxH: [1080, 720, 480].includes(Number(sp.get('q'))) ? Number(sp.get('q')) : 1080,
          backlog: Math.max(0, Math.min(60, Number(sp.get('backlog')) || 0)),   // seconds back from live (Live delay)
          maxFps: sp.get('fps') === '30' ? 30 : 0,                              // 50/60 fps channels converted to 25/30 (a computer that drops frames)
          vsr: ['ultra', 'streaming'].includes(sp.get('vsr')) ? sp.get('vsr') : '',   // RTX Video Super Resolution (lib/vsr.js), the buffered player only
          // channel formats ("720p60") the player found the card can't enlarge in real time: those play as they are
          vsrSkip: String(sp.get('vsrskip') || '').split(',').filter((k) => /^\d{3,4}[ip]\d{0,3}$/.test(k)).slice(0, 30) };
        // A session per tune (lib/livesession.js), with the same channel or game kept ready on the other provider (`alts`: the other
        // copies of a network, the other feeds of a game, the game card's other channels, best first)
        const sid = /^[\w-]{6,40}$/.test(sp.get('sid') || '') ? sp.get('sid') : `t${crypto.randomBytes(8).toString('hex')}`;
        const alts = (sp.get('alts') || '').split(',').map(Number).filter((x) => Number.isInteger(x) && x > 0).slice(0, 12);
        // ahead: the seconds the player still has buffered (a reconnect): how long a join may search
        return await livesession.serve(res, cfg, Number(m[1]), sid, { ...opts, alts, want: Number(sp.get('want')) || null, reencode: sp.get('reencode') === '1' }, { ahead: Math.max(0, Math.min(120, Number(sp.get('ahead')) || 0)),
          // from: a moment on the tape (ms); carry: on from where the last response ended, in the past; live: back to live
          from: Number(sp.get('from')) > 0 ? Number(sp.get('from')) : null, carry: sp.get('carry') === '1', live: sp.get('live') === '1',
          past: Number(sp.get('past')) > 0 ? Number(sp.get('past')) : null, convert: sp.get('convert') === '1' });
      }
      if ((m = /^\/api\/hear\/([0-9a-f]{20})$/.exec(url.pathname)) && req.method === 'GET') return await soundStream(req, res, m[1], Math.max(0, parseFloat(url.searchParams.get('t')) || 0), ['slow', 'fast'].find((x) => url.searchParams.get(x) === '1'));
      if ((m = /^\/api\/compat\/([0-9a-f]{20})$/.exec(url.pathname)) && req.method === 'GET') return await compatStream(req, res, m[1], parseFloat(url.searchParams.get('t')) || 0, parseFloat(url.searchParams.get('a')) || 0, [1080, 720, 480].includes(Number(url.searchParams.get('q'))) ? Number(url.searchParams.get('q')) : 1080, /^[a-z]{2,3}$/.test(url.searchParams.get('al') || '') ? url.searchParams.get('al') : undefined, url.searchParams.get('tx') === '1', url.searchParams.get('c') === '1');
      if ((m = /^\/api\/insub\/([0-9a-f]{20})\/(\d{1,2})\/(\d{1,6})$/.exec(url.pathname)) && req.method === 'GET') {   // one picture caption, as in the file
        const b = mkvsubs.picture(m[1], Number(m[2]), Number(m[3])); if (!b) throw new HttpError(404, 'Not found');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }); return res.end(b);
      }
      if ((m = /^\/api\/insub\/([0-9a-f]{20})\/font\/(\d{1,3})$/.exec(url.pathname)) && req.method === 'GET') {
        const b = mkvsubs.font(m[1], Number(m[2])); if (!b) throw new HttpError(404, 'Not found');
        res.writeHead(200, { 'content-type': 'font/ttf', 'cache-control': 'no-store' }); return res.end(b);
      }
      if ((m = /^\/api\/sub\/([0-9a-f]{20})\.vtt$/.exec(url.pathname)) && req.method === 'GET') {
        const vtt = await subtitles.fetchVtt(m[1]);
        res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8' });
        return res.end(vtt);
      }
      const handler = routes[`${req.method} ${url.pathname}`];
      if (handler) {
        const out = await handler(req, url.searchParams);
        // (nothing to say: no body at all, so the window has no response body to read or leave open)
        if (out === NO_CONTENT) { res.writeHead(204, { 'cache-control': 'no-store' }); return res.end(); }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(out));
      }
      if (req.method === 'GET') return serveStatic(url.pathname, res);
      throw new HttpError(404, 'Not found');
    } catch (e) {
      const status = e.status || 500;
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  // Scheduled recordings start on time; downloads run only while nothing is streaming, so they can never cause buffering.
  const timer = setInterval(() => {
    try {
      const cfg = config.loadConfig();
      offline.tick({ pick: recordingPicker(cfg) });
      offline.pumpDownloads(resolveDirect, health.active() > 0);
    } catch { /* try again next tick */ }
  }, 4000);
  timer.unref();
  server.on('close', () => { clearInterval(timer); clearInterval(sampler); for (const o of otherSubs.values()) if (o.stop) o.stop(); });
  return server;
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

async function proxyStream(req, res, ref, { track = true } = {}) {
  let url = await resolveFinal(ref);
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const headers = {};
  if (req.headers.range) headers.range = req.headers.range;
  const bad = (r) => r.status >= 400 || /^(text\/html|application\/json)/i.test(r.headers.get('content-type') || '');
  let up = await fetch(url, { headers, signal: ac.signal });
  if (bad(up)) {   // the link we remembered has gone stale (or never was one): ask for a fresh one once before giving up
    up.body && up.body.cancel().catch(() => {});
    diag.log('proxy.stale', { ref, status: up.status });
    resolved.delete(ref);
    url = await resolveFinal(ref, { fresh: true });
    up = await fetch(url, { headers, signal: ac.signal });
    if (bad(up)) { up.body && up.body.cancel().catch(() => {}); resolved.delete(ref); throw new HttpError(502, `The provider answered ${up.status} for this file.`); }
  }
  const out = {};
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = up.headers.get(h); if (v) out[h] = v;
  }
  res.writeHead(up.status, out);
  if (!up.body) return res.end();
  const subs = mkvsubs.tap(ref, up.status === 206 ? Number((/^bytes (\d+)-/.exec(out['content-range'] || '') || [])[1]) || 0 : 0);
  if (!track) { Readable.fromWeb(up.body).on('data', subs).on('error', () => res.destroy()).pipe(res); return; }
  // measure what the provider is delivering, compared with what this file needs to play without pauses
  const key = `vod:${ref}`;
  let e = health.entry(key);
  if (!e) {
    const total = Number((/\/(\d+)$/.exec(out['content-range'] || '') || [])[1]) || Number(out['content-length']) || 0;
    const raw = probes.has(ref) ? await probes.get(ref).catch(() => null) : null;
    e = health.track(key, { kind: 'vod', mode: 'direct', label: (streamsByRef.get(ref) || {}).filename || '', needKbps: raw && raw.duration && total ? (total * 8) / raw.duration / 1000 : 0 });
    e.refs = 0;
  }
  e.refs++;
  res.on('close', () => { if (--e.refs <= 0) health.untrack(e); });
  const body = Readable.fromWeb(up.body);
  body.on('data', (c) => { health.countIn(e, c.length); subs(c); }).on('error', () => res.destroy()).pipe(res);
}

module.exports = { createServer, newEpisodeCount, compatArgs, hearArgs, continueList, nextEpisode };
