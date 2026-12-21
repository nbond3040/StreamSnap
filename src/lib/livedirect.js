'use strict';
/* Simple mode (Settings > Live TV > Playback: Simple): a live channel played the way the phone app plays it. The window's own HLS
   player (public/vendor/hls.min.js) reads the provider's playlist and segments, and this only passes them on: no ffmpeg, no second
   copy on the other provider, no switching, no sound matching.

   Why: on the same provider, the phone played without a hitch while the desktop, with everything in between, stalled 16 times in a
   week, 6 of them at its own switches to the backup; it moved to the backup 47 times (50 of those joins by the clock), its own
   server froze for 100 ms or more 1810 times (each one held the picture up), and the conversions took half a processor core on
   average (Dec 13-20).

   Why pass through, not let the window fetch the provider itself: the provider's addresses carry the account's login (they never
   reach the window or a log: the window gets /api/live/direct/s/<sid>/<n>), the provider is asked as VLC (a browser can't set its
   own name), and a provider sends no CORS headers.

   One session per tune (the window sends its id), one at a time; it holds the provider's connection (providers.hold), so recordings,
   the quality sweep and the full player's backups see it in use, and it counts as a live stream for health (the sweep and downloads
   wait). It ends when the window says so or stops asking for 25 s. */
const providers = require('./providers');
const health = require('./health');
const diag = require('./diag');
const lines = require('./lines');
const livehistory = require('./livehistory');

const IDLE_MS = 25000, MAX_URLS = 3000, SEG_IDLE_MS = 15000, PLAYLIST_MS = 10000;
const REFUSED = new Set([401, 403, 429, 456, 458, 459, 460, 461, 462, 503, 509]);
const PLACEHOLDER = 'This event isn’t on yet: the provider is showing a placeholder.';
const sessions = new Map();   // sid -> session
// Tunes that are over (stopped by the window, or replaced by the next one): a request of theirs still on its way must not start them
// again, holding the provider's connection for another 25 s beside the channel now playing.
const over = new Set();
const lastAnswer = new Map(); // channel id -> { status, placeholder, error, at }: what the provider last said about its playlist

function end(s, why) {
  if (!sessions.has(s.sid)) return;
  sessions.delete(s.sid);
  if (why !== 'idle') { over.add(s.sid); if (over.size > 200) over.delete(over.values().next().value); }
  // Its downloads stop now, not when the window's cancelled requests are noticed: on a plan with one connection the next channel's
  // first request was refused (460) while the last one's segment was still coming in.
  s.ac.abort();
  clearInterval(s.rateTimer);
  s.release();
  if (![...sessions.values()].some((x) => x.p === s.p)) lines.letGo(s.p);
  health.untrack(s.entry);
  diag.log('live.direct.end', { key: `live:${s.id}`, why, secs: Math.round((Date.now() - s.started) / 1000), segs: s.segs, mb: Math.round(s.bytes / 1e5) / 10, segFails: s.segFails, playlistFails: s.playlistFails });
}

function session(sid, cfg, id) {
  let s = sessions.get(sid);
  if (s && s.id !== id) { end(s, 'retune'); s = null; }
  if (!s) {
    for (const o of [...sessions.values()]) end(o, 'another tune');
    const p = providers.providerOf(id);
    // (a quality check running, the background sweep's or a game card's, lets go of the provider at once)
    require('./chanquality').cancelChecks(); require('./qualitysweep').yieldNow().catch(() => {});
    s = { ac: new AbortController(), sid, cfg, id, p, urls: new Map(), byUrl: new Map(), n: 0, media: '', playlists: 0, failStreak: 0, okAt: Date.now(), last: Date.now(), started: Date.now(), bytes: 0, segs: 0, segFails: 0, playlistFails: 0,
      slowSegs: 0, window: { segs: 0, bytes: 0, ms: 0 }, release: providers.hold(p),
      entry: health.track(`live:${id}`, { kind: 'live', mode: 'direct', label: providers.nameOf(id) }) };
    sessions.set(sid, s);
    // once a minute: how the provider delivers (what the full player's live.rate says)
    s.rateTimer = setInterval(() => {
      const w = s.window;
      if (w.segs) diag.log('live.direct.rate', { key: `live:${id}`, segs: w.segs, mb: Math.round(w.bytes / 1e5) / 10, dlKbps: w.ms ? Math.round((w.bytes * 8) / w.ms) : null, slow: s.slowSegs });   // (dlKbps: how fast each segment downloads, not the channel's bitrate)
      s.window = { segs: 0, bytes: 0, ms: 0 }; s.slowSegs = 0;
    }, 60000);
    s.rateTimer.unref();
    diag.log('live.direct.start', { key: `live:${id}`, provider: p + 1, name: providers.nameOf(id).slice(0, 80) });
  }
  s.last = Date.now();
  return s;
}
const sweeper = setInterval(() => { const now = Date.now(); for (const s of [...sessions.values()]) if (now - s.last > IDLE_MS) end(s, 'idle'); }, 5000);
sweeper.unref();

/** An address of the provider's, as the window may ask for it. */
function ref(s, abs, kind) {
  let n = s.byUrl.get(abs);
  if (n == null) {
    n = ++s.n;
    s.byUrl.set(abs, n); s.urls.set(n, { url: abs, kind });
    if (s.urls.size > MAX_URLS) { const [old, v] = s.urls.entries().next().value; s.urls.delete(old); s.byUrl.delete(v.url); }
  }
  return `/api/live/direct/s/${s.sid}/${n}.${kind === 'playlist' ? 'm3u8' : 'ts'}`;
}

/** The playlist with every address in it pointing here instead. */
function rewrite(text, base, s) {
  let variantNext = false, dur = 0;
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      if (t.startsWith('#EXTINF:')) dur = parseFloat(t.slice(8)) || 0;
      variantNext = /^#EXT-X-(STREAM-INF|I-FRAME-STREAM-INF)/.test(t) && !/^#EXT-X-I-FRAME/.test(t);
      const kind = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF)/.test(t) ? 'playlist' : 'file';
      return t.replace(/URI="([^"]+)"/g, (m, u) => { try { return `URI="${ref(s, new URL(u, base).href, kind)}"`; } catch { return m; } });
    }
    const kind = variantNext ? 'playlist' : 'file';
    variantNext = false;
    try { const r = ref(s, new URL(t, base).href, kind); if (dur && kind === 'file') { const it = s.urls.get(s.byUrl.get(new URL(t, base).href)); if (it) it.dur = dur; dur = 0; } return r; } catch { return line; }
  }).join('\n');
}

const isMaster = (text) => /#EXT-X-STREAM-INF/.test(text);
/** Gives up after `ms`, when the window stops asking, or when the tune ends. */
const timeout = (ms, res, s) => { const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms); res.on('close', () => ac.abort()); return { signal: AbortSignal.any([ac.signal, s.ac.signal]), done: () => clearTimeout(t) }; };

async function fetchPlaylist(url, res, s) {
  const { signal, done } = timeout(PLAYLIST_MS, res, s);
  try {
    const r = await lines.get(s.p, url, { signal });
    const text = r.ok ? await r.text() : '';
    if (!r.ok && r.body) r.body.cancel().catch(() => {});
    return { status: r.status, ok: r.ok, final: r.url || url, text };
  } finally { done(); }
}

function sendPlaylist(res, text) {
  res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' });
  res.end(text);
}
function refuse(res, status, error, extra = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error, ...extra }));
}

/** GET /api/live/direct/ch/<id>.m3u8?sid=  the channel's playlist (its master playlist, or its media playlist, refreshed). */
async function channel(res, cfg, id, sid) {
  if (over.has(sid)) return refuse(res, 410, 'This stream has ended.');
  const s = session(sid, cfg, id);
  const original = providers.liveUrl(cfg, id, 'm3u8'), t0 = Date.now();
  let got;
  try {
    // (refreshed from where the provider sent it last time: asking the channel's own address again on every refresh, every few
    // seconds, would go through the redirect and a new token each time)
    got = await fetchPlaylist(s.media || original, res, s);
    if (!got.ok && s.media) { s.media = ''; got = await fetchPlaylist(original, res, s); }
  } catch (e) {
    if (res.destroyed) return;
    if (s.ac.signal.aborted) return refuse(res, 410, 'This stream has ended.');
    s.playlistFails++; s.failStreak++;
    lastAnswer.set(id, { error: 'network', at: Date.now() });
    diag.log('live.direct.playlist', { key: `live:${id}`, ok: false, error: String(e.name === 'AbortError' ? 'timed out' : e.message).slice(0, 80) });
    return refuse(res, 504, 'The provider didn’t answer.');
  }
  if (!got.ok) {
    s.playlistFails++; s.failStreak++;
    lastAnswer.set(id, { status: got.status, at: Date.now() });
    if (got.status === 404 || got.status === 410) require('./chanquality').failed(id, `answered ${got.status}`);   // (a dead copy: last in rank() for two hours)
    diag.log('live.direct.playlist', { key: `live:${id}`, ok: false, status: got.status, refused: REFUSED.has(got.status) });
    return refuse(res, got.status, `The provider answered ${got.status}.`);
  }
  if (!/^#EXTM3U/.test(got.text.trimStart())) {
    lastAnswer.set(id, { error: 'not-hls', at: Date.now() });
    diag.log('live.direct.playlist', { key: `live:${id}`, ok: false, error: 'not an HLS playlist' });
    return refuse(res, 415, 'The provider didn’t send an HLS playlist for this channel.', { notHls: true });
  }
  if (!isMaster(got.text)) {
    // a finished playlist is a "coming up" card, not the channel
    if (/#EXT-X-ENDLIST/.test(got.text) && !s.segs) {
      lastAnswer.set(id, { placeholder: true, at: Date.now() });
      diag.log('live.placeholder', { key: `live:${id}`, via: 'direct' });
      return refuse(res, 409, PLACEHOLDER, { placeholder: true });
    }
    s.media = got.final;
  }
  lastAnswer.set(id, { status: 200, at: Date.now() });
  s.failStreak = 0; s.okAt = Date.now();
  if (!s.playlists) livehistory.answered(s.p, Date.now() - t0);
  if (!s.playlists++) diag.log('live.direct.playlist', { key: `live:${id}`, ok: true, ms: Date.now() - t0, master: isMaster(got.text), redirected: got.final !== original,
    target: Number((/#EXT-X-TARGETDURATION:(\d+)/.exec(got.text) || [])[1]) || null, segments: (got.text.match(/#EXTINF/g) || []).length });
  return sendPlaylist(res, rewrite(got.text, got.final, s));
}

/** GET /api/live/direct/s/<sid>/<n>.(m3u8|ts)  a variant's playlist, a segment, a key. */
async function piece(res, sid, n) {
  const s = sessions.get(sid);
  if (!s) return refuse(res, 410, 'This stream has ended.');
  s.last = Date.now();
  const item = s.urls.get(n);
  if (!item) return refuse(res, 404, 'Not found');
  if (item.kind === 'playlist') {
    let got;
    try { got = await fetchPlaylist(item.url, res, s); } catch { if (s.ac.signal.aborted) refuse(res, 410, 'This stream has ended.'); else if (!res.destroyed) { s.playlistFails++; s.failStreak++; refuse(res, 504, 'The provider didn’t answer.'); } return; }
    if (!got.ok) { s.playlistFails++; s.failStreak++; diag.log('live.direct.playlist', { key: `live:${s.id}`, ok: false, status: got.status, variant: true }); return refuse(res, got.status, `The provider answered ${got.status}.`); }
    s.failStreak = 0; s.okAt = Date.now();
    return sendPlaylist(res, rewrite(got.text, got.final, s));
  }
  // a segment: passed on as it arrives (the window's player reads it while it downloads); given up after 15 s with nothing
  const ac = new AbortController();
  let idle = setTimeout(() => ac.abort(), SEG_IDLE_MS);
  res.on('close', () => ac.abort());
  s.ac.signal.addEventListener('abort', () => ac.abort(), { once: true, signal: ac.signal });
  const t0 = Date.now();
  let up;
  try { up = await lines.get(s.p, item.url, { signal: ac.signal }); }
  catch (e) {
    clearTimeout(idle);
    if (s.ac.signal.aborted) return refuse(res, 410, 'This stream has ended.');
    if (res.destroyed) return;
    s.segFails++; s.failStreak++;
    diag.log('live.direct.segment', { key: `live:${s.id}`, ok: false, error: String(e.name === 'AbortError' ? 'timed out' : e.message).slice(0, 80) });
    return refuse(res, 504, 'The provider didn’t send this part.');
  }
  if (!up.ok || !up.body) {
    clearTimeout(idle);
    if (up.body) up.body.cancel().catch(() => {});
    s.segFails++; s.failStreak++;
    diag.log('live.direct.segment', { key: `live:${s.id}`, ok: false, status: up.status });
    return refuse(res, up.status || 502, `The provider answered ${up.status}.`);
  }
  const head = { 'content-type': up.headers.get('content-type') || 'video/mp2t', 'cache-control': 'no-store' };
  if (up.headers.get('content-length')) head['content-length'] = up.headers.get('content-length');
  res.writeHead(200, head);
  let bytes = 0, cut = false;
  const ttfb = Date.now() - t0;   // (how long the provider took to begin)
  const reader = up.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      clearTimeout(idle); idle = setTimeout(() => ac.abort(), SEG_IDLE_MS);
      bytes += value.length; health.countIn(s.entry, value.length);
      if (!res.write(value)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
      if (res.destroyed) { reader.cancel().catch(() => {}); break; }
    }
  } catch (e) {
    // The provider dropped it part-way. The window has to see that as a failed download, and ask again: ended normally, a shorter
    // segment passed for a whole one (a jump in the picture), and one of a known length left the player waiting for the rest.
    if (!res.destroyed && !s.ac.signal.aborted) { cut = true; s.segFails++; s.failStreak++; diag.log('live.direct.segment', { key: `live:${s.id}`, ok: false, error: String(e.name === 'AbortError' ? 'stalled' : e.message).slice(0, 80), bytes }); }
  } finally { clearTimeout(idle); }
  if (cut || s.ac.signal.aborted) { res.destroy(); if (cut) return; }
  res.end();
  ac.abort();   // (done with it: nothing left listening to the tune)
  const ms = Date.now() - t0;
  if (bytes) { s.failStreak = 0; s.okAt = Date.now(); }
  // watched this long since the last segment (a paused player asks for none), for how dependable the provider has been
  if (s.segAt) livehistory.watched(s.p, Math.min(30000, Date.now() - s.segAt));
  s.segAt = Date.now();
  // the channel it moved from really was at fault, not the internet: this one, on the other provider, plays
  if (blame && blame.p !== s.p && Date.now() - blame.at < 60000) { livehistory.incident(blame.p, blame.kind); diag.log('live.provider.incident', { provider: blame.p + 1, kind: blame.kind }); }
  blame = null;
  if (!s.segs) require('./chanquality').played(s.id);
  if (!s.segs) diag.log('live.direct.segment', { key: `live:${s.id}`, ok: true, first: true, ttfbMs: ttfb, ms, mb: Math.round(bytes / 1e5) / 10 });
  s.playedSecs = (s.playedSecs || 0) + (item.dur || 0);
  s.segs++; s.bytes += bytes; s.window.segs++; s.window.bytes += bytes; s.window.ms += ms;
  if (ms > 6000) s.slowSegs++;
}

/** What to tell the viewer when the window's player gave up: from what the provider last said, and the account's connections now. */
async function why(cfg, id) {
  const a = lastAnswer.get(id) || {};
  const p = providers.providerOf(id);
  let active = null, max = null;
  try { [active, max] = await Promise.all([providers.activeConnections(cfg, p, 0), providers.maxConnections(cfg, p)]); } catch { /* unknown */ }
  const mine = [...sessions.values()].filter((s) => s.p === p).length;
  const full = max > 0 && active != null && active - mine >= max;
  if (a.placeholder) return { kind: 'placeholder', reason: PLACEHOLDER, active, max };
  // (every connection in use explains a dropped line too, but not a channel that answers with an error of its own: that one is
  // broken, and the count may just be this tune's own last connection, which providers go on counting for up to a minute)
  if ((a.status && REFUSED.has(a.status)) || (full && a.error === 'network')) {
    return { kind: 'refused', full, active, max, status: a.status || null,
      reason: `Your provider is refusing the stream${max ? ` (${active} of ${max} connection${max === 1 ? '' : 's'} in use)` : ''}. Another device, or StreamSnap on your phone, may be using it.` };
  }
  if (a.status === 404 || a.status === 410) return { kind: 'missing', reason: 'The provider doesn’t have this channel any more.', status: a.status };
  if (a.error === 'network') return { kind: 'network', reason: 'Couldn’t reach your provider. Check the connection.', reachable: active != null };
  return { kind: 'stopped', reason: 'The provider stopped sending this channel.', status: a.status || null };
}

/**
 * Cold failover (simple mode): the stream playing died, so which copy to tune to instead, from the player's list of alternatives
 * (a game's other feeds, the network's other copies in the Lineup, best first). The other provider comes first (when one provider
 * is down, its other copies usually are too). Left out: copies known to carry a different broadcast (found by sound in full mode,
 * kept for 3 hours), a "coming up" card, and copies whose provider refused or failed them in the last 3 minutes.
 * `other`: only a copy on the other provider will do (this one is refusing: its other copies would be refused the same).
 * -> { id } or { id: null, why }
 */
let blame = null;   // the provider just moved away from, until a copy on the other one plays: { p, kind, at }
function backup(cfg, { id, origin = id, alts = [], other = false, why = '' }) {
  const livesession = require('./livesession');
  const chanquality = require('./chanquality');
  const now = Date.now(), from = providers.providerOf(id);
  const different = (a, b) => { const v = livesession._pairs.get(a < b ? `${a}|${b}` : `${b}|${a}`); return !!v && v.same === false && now - v.at < 3 * 3600000; };
  // (the copy the viewer chose may be among them: a backup that died goes back to it, once it has had 5 minutes to recover)
  const ok = alts.filter((x) => x !== id && providers.forId(cfg, x)).filter((x) => {
    if (different(x, origin) || different(x, id)) return false;
    if (chanquality.placeholderSince(x, 3600000)) return false;
    const a = lastAnswer.get(x);
    return !(a && now - a.at < 180000 && (a.placeholder || a.error || (a.status && a.status !== 200)));
  });
  if (why) blame = { p: from, kind: why === 'frozen' ? 'silent' : why === 'refused' ? 'refused' : 'fail', at: now };
  const pick = ok.find((x) => providers.providerOf(x) !== from) ?? (other ? undefined : ok[0]);
  diag.log('live.direct.backup', { from: `live:${id}`, to: pick != null ? `live:${pick}` : null, offered: alts.length, usable: ok.length, otherProvider: pick != null && providers.providerOf(pick) !== from });
  return pick != null ? { id: pick } : { id: null, why: alts.length ? 'none of the other copies is usable right now' : 'no other copy of this channel' };
}

/** How the provider is answering this tune right now: failures in a row since the last good answer (the window's player retries
 *  these quietly; 2 or more while the picture has stopped: the provider is unreachable, not just late). */
function state(sid) { const s = sessions.get(sid); return s ? { failStreak: s.failStreak, sinceOkMs: Date.now() - s.okAt, answered: s.playlists > 0, refused: REFUSED.has((lastAnswer.get(s.id) || {}).status) } : { failStreak: 0, sinceOkMs: 0, gone: true }; }

/**
 * Which copy to start with, best first: called as a channel is tuned, so it goes by tonight, not by when the page was opened. Each copy
 * scores by what it was measured to send (or its name), less for a provider, or a channel, that has let the viewer down lately
 * (lib/livehistory.js), and a copy that just failed, was refused or shows a "coming up" card goes last. Neither provider is "the
 * main one": it's whichever is better for this channel.
 */
function rank(cfg, ids) {
  const lineup = require('./lineup'), chanquality = require('./chanquality');
  const now = Date.now();
  const list = ids.filter((id) => providers.forId(cfg, id)).map((id, i) => {
    const a = lastAnswer.get(id), bad = a && now - a.at < 180000 && (a.placeholder || a.error || (a.status && a.status !== 200));
    const s = lineup.copyScore({ id, name: providers.nameOf(id) }) - (bad ? 200 : 0) - (chanquality.placeholderSince(id, 600000) ? 150 : 0);
    return { id, i, s: Math.round(s * 10) / 10, q: chanquality.get(id) };
  }).sort((a, b) => b.s - a.s || a.i - b.i);
  return list.map(({ id, s, q }) => ({ id, score: s, provider: providers.providerOf(id), ...(q ? { height: q.height, fps: q.fps } : {}) }));
}

/** What a channel sends, as the window's player sees it while it plays (nothing else measures a one-connection account). */
function seen(id, { height, fps }) {
  const chanquality = require('./chanquality');
  const s = [...sessions.values()].find((x) => x.id === id);
  if (!s || !(height >= 100 && height <= 4400) || !(fps >= 10 && fps <= 130)) return;
  const steps = [24, 25, 30, 50, 60], near = steps.reduce((a, b) => (Math.abs(b - fps) < Math.abs(a - fps) ? b : a));
  const was = chanquality.get(id), secs = s.playedSecs || 0;
  chanquality.record(id, { height, fps: near, interlaced: false, video: 'h264', kbps: secs >= 20 ? Math.round((s.bytes * 8) / secs / 1000) : (was && was.kbps) || 0 }, 'watched');
}

/** Providers a channel is being watched from in simple mode (a recording that starts keeps off them: server.js recordingPicker). */
const activeProviders = () => new Set([...sessions.values()].map((s) => s.p));

/** Can the provider be asked anything at all right now? (Its account call: it takes no connection. The window asks while the internet
 *  or the provider is down, and starts the channel again the moment it answers.) */
async function reachable(cfg, id) { return { reachable: (await providers.activeConnections(cfg, providers.providerOf(id), 0)) != null }; }

function stop(sid) { const s = sessions.get(sid); if (s) end(s, 'closed'); }
function closeAll(why = 'full player') { for (const s of [...sessions.values()]) end(s, why); }

module.exports = { channel, piece, why, backup, rank, seen, state, reachable, activeProviders, stop, closeAll, rewrite, _sessions: sessions, _lastAnswer: lastAnswer, PLACEHOLDER };
