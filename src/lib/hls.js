'use strict';
// Live TV over the provider's HLS output (…/live/<user>/<pass>/<id>.m3u8) instead of one endless .ts connection. HLS cuts the channel
// into numbered few-second segments listed in a playlist. Fetched one request at a time (still a single connection, for one-connection
// plans), that changes what a hiccup at the provider costs:
//   - a dropped request resumes at exactly the next segment: nothing is skipped and the stream needn't be re-joined
//   - a segment that fails is fetched again; one that keeps failing is skipped (a moment of picture lost, not the channel)
//   - the playlist lists the provider's last 20-60 s, so playback can start that far back (Settings > Live delay)
// The bytes handed on are plain MPEG-TS, exactly like the .ts stream, so the rest of Live TV doesn't know the difference.
// A provider (or channel) whose HLS doesn't work is detected on the first playlist, and the caller falls back to .ts.
const diag = require('./diag');

// timers/promises removes the abort listener on normal completion too. A tune can poll for hours.
const { setTimeout: delay } = require('node:timers/promises');
async function sleep(ms, signal) {
  try { await delay(ms, undefined, { signal }); }
  catch (e) { if (e.name !== 'AbortError') throw e; }
}

/** What went wrong, with the cause `fetch` hides behind "fetch failed" (a reset line, a name that didn't resolve, no route...). */
const why = (e) => { const c = e && e.cause; return `${String((e && e.message) || e)}${c && (c.code || c.message) ? ` (${c.code || c.message})` : ''}`.slice(0, 100); };

/** Parse a playlist. null when it isn't one. Master playlists give `variants`, media playlists `segments`. */
function parse(text, base) {
  if (!/^﻿?#EXTM3U/.test(String(text).trim())) return null;
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = { variants: [], segments: [], seq: 0, target: 6, end: false, map: false, encrypted: false };
  let dur = 0, seqSet = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('#EXT-X-STREAM-INF')) {
      const next = lines[i + 1];
      if (next && !next.startsWith('#')) {
        const res = /RESOLUTION=(\d+)x(\d+)/i.exec(l), fr = /FRAME-RATE=([\d.]+)/i.exec(l), codecs = (/CODECS="([^"]*)"/i.exec(l) || [])[1] || '';
        out.variants.push({ bw: Number((/[^-]BANDWIDTH=(\d+)/i.exec(',' + l) || [])[1]) || 0, width: res ? +res[1] : 0, height: res ? +res[2] : 0, fps: fr ? Math.round(+fr[1]) : 0,
          video: /avc1/i.test(codecs) ? 'h264' : /hvc1|hev1/i.test(codecs) ? 'hevc' : '', url: new URL(next, base).href });
        i++;
      }
    } else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) { out.seq = Number(l.split(':')[1]) || 0; seqSet = true; }
    else if (l.startsWith('#EXT-X-TARGETDURATION:')) out.target = Number(l.split(':')[1]) || 6;
    else if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8)) || 0;
    else if (l.startsWith('#EXT-X-MAP')) out.map = true;
    else if (l.startsWith('#EXT-X-ENDLIST')) out.end = true;
    else if (l.startsWith('#EXT-X-KEY') && !/METHOD=NONE/i.test(l)) out.encrypted = true;
    else if (!l.startsWith('#')) { out.segments.push({ seq: out.seq + out.segments.length, url: new URL(l, base).href, dur }); dur = 0; }
  }
  out.hasSeq = seqSet;
  return out;
}

/**
 * Open a channel's HLS stream. Resolves once the first playlist has been read, with { read(), cancel() } like a stream reader
 * (read() -> { value: Uint8Array, done }), or rejects: err.notHls when this channel has no usable HLS (fall back to .ts), err.status
 * when the provider refused it.
 * @param backlog  seconds of the provider's backlog to start with (0: the usual 2-3 segments from the live edge)
 * @param extra    seconds more than that (a channel that keeps stalling starts further back)
 * @param tries    how often a refused first playlist is asked for again
 * @param get(url, signal)  fetches for it (the provider's kept line, lib/lines.js; plain fetch otherwise)
 * @param onSegment(seconds, seq)  called as each segment has been handed on, with its length (how fast the provider delivers, in
 *                 broadcast time) and its number
 * @param after    the number of the last segment had from this channel a moment ago: carry on with the next one, if the playlist still
 *                 has it (`resumed` in the result), instead of asking for its last half minute again
 */
async function open(url, { signal, backlog = 0, key = '', ua = '', giveUpMs = 20000, onSegment = null, after = null, extra = 0, tries = 3, get: ask = null } = {}) {
  const controller = new AbortController();
  signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let media = null;   // the media playlist's address (after redirects and the master playlist)
  // (whole milliseconds: segment lengths are fractional, like 10.0101 s, and a fractional timeout threw for every segment)
  const until = (ms) => AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(Math.ceil(ms))]);
  const get = (u, ms) => (ask ? ask(u, until(ms)) : fetch(u, { signal: until(ms), headers: { 'user-agent': ua }, redirect: 'follow' }));

  async function playlist() {
    let u = media || url;
    for (let hop = 0; hop < 4; hop++) {
      const r = await get(u, 6000);
      if (!r.ok) { r.body && r.body.cancel().catch(() => {}); throw Object.assign(new Error(`The provider answered ${r.status} for the playlist`), { status: r.status }); }
      const text = await r.text();
      const p = parse(text, r.url || u);
      if (!p) throw Object.assign(new Error('Not an HLS playlist'), { notHls: true });
      if (p.variants.length) {   // master playlist: the best variant (and what the provider says it is: worth knowing whether they say)
        const top = p.variants.sort((a, b) => b.bw - a.bw)[0];
        if (!masterSeen.has(key)) { masterSeen.add(key); diag.log('hls.master', { key, variants: p.variants.length, height: top.height || null, fps: top.fps || null, kbps: Math.round(top.bw / 1000) || null }); }
        u = top.url; continue;
      }
      media = r.url || u;
      p.at = Date.now();   // (when it was read: its last segment ends about now, at the live edge)
      return p;
    }
    throw Object.assign(new Error('Playlist redirects in a loop'), { notHls: true });
  }

  // first playlist: a refusal is retried like a .ts connect is (providers still count a just-closed connection for a moment)
  let first;
  for (let attempt = 0; ; attempt++) {
    try { first = await playlist(); break; }
    catch (e) {
      if (e.notHls || !e.status || e.status === 404 || attempt >= tries || (signal && signal.aborted)) throw e;
      await sleep(1500 * (attempt + 1), signal);
    }
  }
  if (first.map || first.encrypted) throw Object.assign(new Error(first.map ? 'fMP4 segments' : 'encrypted segments'), { notHls: true });
  if (!first.segments.length && first.end) throw Object.assign(new Error('Empty playlist'), { notHls: true });

  // When each piece was broadcast (ms, this computer's clock), worked out from the playlist: its last segment ends at the live edge
  // as it was read, and each segment before it that much earlier. Arrival time says nothing for the burst a new connection opens
  // with (30 s of backlog arriving in a second), and joining by it replayed what the viewer had already seen, once per reconnect.
  const where = { mt: null };
  // (the number of the next one is in the playlist, or is the one that comes next: the provider's list has just run on)
  const seqs = first.segments, resumed = after != null && first.hasSeq && seqs.length > 0 && seqs[0].seq <= after + 1 && seqs[seqs.length - 1].seq >= after;
  const startOf = (pl, s) => { let acc = 0; for (let k = pl.segments.length - 1; k >= 0 && pl.segments[k].seq >= s.seq; k--) acc += pl.segments[k].dur || pl.target; return pl.at - acc * 1000; };
  async function* segments() {
    let p = first, last = null, playlistFails = 0, segFails = 0, failingSince = 0, lastNew = Date.now(), seen = 0, due = 0, asks = 0;
    if (resumed) { last = after; diag.log('hls.resume', { key, after, waiting: seqs.filter((s) => s.seq > after).length }); }
    for (;;) {
      let list = p.segments;
      if (last == null && list.length) {
        // where to start: `backlog` seconds back from the live edge (at least two target durations, like any HLS player)
        let acc = 0, i = list.length;
        const want = Math.max(backlog, p.target * 2) + extra;
        while (i > 0 && acc < want) { i--; acc += list[i].dur || p.target; }
        list = list.slice(i);
        diag.log('hls.start', { key, segments: p.segments.length, startAt: i, behindLive: Math.round(acc), target: p.target });
      } else if (last != null) {
        if (list.length && list[0].seq > last + 1) diag.log('hls.behind', { key, skipped: list[0].seq - last - 1 });   // fell out of the provider's window
        list = list.filter((s) => s.seq > last);
      }
      for (const s of list) {
        if (signal && signal.aborted) return;
        // Handed on as it downloads (in pieces of 128 KB or more): waiting for each 11 s segment whole held every channel's start
        // up by its whole download (1.5 s typical) when the converter needs the first megabyte or two. A segment that fails before
        // anything of it was passed on is fetched again; one that fails partway is not (that would repeat what was sent): the rest
        // of it is skipped, and the next segment starts cleanly on its own keyframe.
        let sent = 0, cut = false, got = false, total = 0;
        const t0 = startOf(p, s), dur = (s.dur || p.target) * 1000;
        for (let a = 0; a < 3 && !got && !cut; a++) {
          let reader = null, parts = [], size = 0;
          try {
            const r = await get(s.url, Math.max(15000, (s.dur || p.target) * 3000));
            if (!r.ok) { r.body && r.body.cancel().catch(() => {}); throw new Error(`segment answered ${r.status}`); }
            reader = r.body.getReader();
            total = Number(r.headers.get('content-length')) || total;
            for (;;) {
              const { value, done } = await reader.read();
              if (value && value.length) { parts.push(value); size += value.length; }
              if (size && (size >= 128 * 1024 || done)) {
                const piece = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
                parts = []; size = 0;
                for (let o = 0; o < piece.length; o += 256 * 1024) {
                  const sub = piece.subarray(o, Math.min(piece.length, o + 256 * 1024));
                  where.mt = t0 + (total ? Math.min(1, sent / total) : 0) * dur;   // (where in the segment this piece starts)
                  sent += sub.length; yield sub;
                }
              }
              if (done) break;
            }
            reader = null;
            if (!sent) throw new Error('Empty HLS segment');
            got = true;
          } catch (e) {
            if (reader) reader.cancel().catch(() => {});
            if (signal && signal.aborted) return;
            // what had arrived before it broke is good data: passed on, not dropped (only once something was already passed on:
            // otherwise the whole segment is fetched again)
            if (sent && size) { const piece = Buffer.concat(parts, size); parts = []; size = 0; where.mt = t0 + (total ? Math.min(1, sent / total) : 0) * dur; sent += piece.length; yield piece; }
            if (sent) { cut = true; diag.log('hls.cut', { key, seq: s.seq, sentKB: Math.round(sent / 1024), error: why(e) }); break; }
            diag.log('hls.retry', { key, seq: s.seq, attempt: a + 1, error: why(e) });
            await sleep(400 * (a + 1), signal);
            if (/out of range|must be an integer|is not a function|undefined/i.test(String(e.message))) throw e;   // a bug here, not the provider: don't hide it as a skip
          }
        }
        last = s.seq;
        if (!sent) { diag.log('hls.skip', { key, seq: s.seq }); if (++segFails >= 6) { diag.log('hls.gaveup', { key, why: 'segments' }); return; } continue; }
        segFails = 0;
        if (onSegment) onSegment(s.dur || p.target, s.seq);
      }
      if (p.end) return;
      // The next one is due a segment's length after this one appeared, which was after the look before this one (`seen`; on the first
      // look nobody can say). From then on it's asked for every second and a half. (It was half a segment between looks: with 11 s ones a
      // new one was found up to 5.5 s late, at 16.5 s, just as the copy was called silent. On Dec 23 that made 15 of 21 "dropouts", and
      // a provider that was on time looked 5 s behind.)
      // One that came late doesn't move the ones after it: the next is due when it would have been (and half a second later each time the
      // provider stays behind, or it would be asked for early for good).
      if (list.length) {
        const one = (list[list.length - 1].dur || p.target) * 1000, all = list.reduce((s, x) => s + (x.dur || p.target) * 1000, 0);
        lastNew = Date.now(); asks = 0;
        due = seen ? Math.min(seen + one, Math.max(due ? due + all + 500 : seen + one, seen + one / 2)) : 0;
      }
      // a playlist that still answers but stopped getting new segments: the feed has stalled at the provider, end like above
      else if (Date.now() - lastNew > Math.max(giveUpMs, p.target * 3000)) { diag.log('hls.gaveup', { key, why: 'no new segments', secs: Math.round((Date.now() - lastNew) / 1000) }); return; }
      seen = p.at;
      if (!list.length || due > Date.now()) await sleep(Math.max(1000, due - Date.now(), Math.min(3000, p.target * 140) * (++asks > 12 ? 2 : 1)), signal);   // caught up with the live edge
      if (signal && signal.aborted) return;
      try { p = await playlist(); playlistFails = 0; failingSince = 0; }
      catch (e) {
        if (signal && signal.aborted) return;
        // Give up after ~20 s of a playlist that won't answer: by then the player's cushion is about gone, and ending here lets it
        // reconnect, then try the game's next channel. (8 tries took ~100 s once: a 2-minute freeze on a feed the provider had dropped.)
        failingSince = failingSince || Date.now(); playlistFails++;
        if (Date.now() - failingSince > giveUpMs) { diag.log('hls.gaveup', { key, why: why(e), tries: playlistFails }); return; }
        media = null;   // the playlist address may carry a token that expired, or point at a server that's gone: start again from the channel's own
        diag.log('hls.playlist', { key, attempt: playlistFails, error: why(e) });
        p = { ...p, segments: [], end: false };
        await sleep(Math.min(5000, 700 * playlistFails), signal);
      }
    }
  }

  const it = segments();
  // `target`: the provider's segment length; the player keeps at least two of them ready (a new one only appears every `target` s)
  // `complete`: the playlist says it's finished (#EXT-X-ENDLIST) on the first look: a fixed clip, not a live channel. Event slots do
  // this before the event: a few seconds of a "coming up" card, at a couple of hundred kbit/s, that ends and starts over.
  return { target: first.target, complete: !!first.end, resumed, read: () => it.next().then((r) => (r.done ? { done: true } : { done: false, value: r.value, mt: where.mt })), cancel: () => { controller.abort(); return it.return().catch(() => {}); } };
}

const masterSeen = new Set();

/**
 * What a channel's playlist says without fetching any video: { height, fps, kbps, video } from a master playlist's best variant
 * (when the provider lists them), whether it's finished (`complete`: a placeholder before an event), and whether it's a live list
 * at all. A few kilobytes; null when the channel has no usable playlist.
 */
async function inspect(url, { signal, ua = '', key = '' } = {}) {
  const get = (u) => fetch(u, { signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(6000)]), headers: { 'user-agent': ua }, redirect: 'follow' });
  let u = url, best = null;
  for (let hop = 0; hop < 3; hop++) {
    const r = await get(u).catch(() => null);
    if (!r || !r.ok) { r && r.body && r.body.cancel().catch(() => {}); return null; }
    const p = parse(await r.text(), r.url || u);
    if (!p) return null;
    if (p.variants.length) {
      best = p.variants.sort((a, b) => b.bw - a.bw)[0];
      if (key && !masterSeen.has(key)) { masterSeen.add(key); diag.log('hls.master', { key, variants: p.variants.length, height: best.height || null, fps: best.fps || null, kbps: Math.round(best.bw / 1000) || null }); }
      u = best.url; continue;
    }
    return { complete: p.end, segments: p.segments.length, seq: p.segments.length ? p.segments[p.segments.length - 1].seq : null, target: p.target, height: best ? best.height : 0, fps: best ? best.fps : 0, kbps: best ? Math.round(best.bw / 1000) : 0, video: best ? best.video : '' };
  }
  return null;
}

module.exports = { open, parse, inspect, why };
