'use strict';
// A local stand-in for a provider file, for ffmpeg and ffprobe. Opening a remote MKV at a position takes ffmpeg four requests to the
// provider (start of the file, the index at the end, the start again, then the position) and ~10 MB of reading before the first frame,
// and it did all of that again on every start, every skip outside what was loaded, every quality switch and every keyframe lookup:
// ~5 s each time. Here the start of the file and its end are kept in memory per release, fetched once (both at the same time), so
// opening it again costs one request to the provider: the one for the position actually wanted.
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const diag = require('./diag');

const HEAD = 8 * 1024 * 1024;        // header, track info and the first clusters ffmpeg reads to work out the streams
const TAIL = 4 * 1024 * 1024;        // the index (MKV cues) or an MP4 index at the end
const KEEP = 6, IDLE_MS = 30 * 60000;
const entries = new Map();           // key -> entry, most recently used last

/** Bytes of one range of the file as they arrive, readable by any number of requests while it fills. */
class Fill extends EventEmitter {
  constructor(start) { super(); this.setMaxListeners(50); this.start = start; this.bufs = []; this.len = 0; this.done = false; this.error = null; }
  push(b) { this.bufs.push(b); this.len += b.length; this.emit('more'); }
  finish(err) { this.done = true; this.error = err || null; this.emit('more'); }
  /** Yield the bytes of absolute offsets [from, to] as they become available. */
  async *read(from, to) {
    let pos = from;
    while (pos <= to) {
      if (pos - this.start < this.len) {
        let off = 0;
        for (const b of this.bufs) {
          const a = this.start + off, z = a + b.length;   // this piece covers [a, z)
          off += b.length;
          if (z <= pos) continue;
          if (a > to) break;
          const piece = b.subarray(pos - a, Math.min(b.length, to - a + 1));
          pos += piece.length;
          yield piece;
          if (pos > to) return;
        }
        continue;
      }
      if (this.done) { if (this.error) throw this.error; throw new Error('The provider sent less than expected.'); }
      await new Promise((r) => this.once('more', r));
    }
  }
}

function lru(key) { const e = entries.get(key); if (e) { entries.delete(key); entries.set(key, e); e.used = Date.now(); } return e; }
function trim() {
  for (const [k, e] of entries) if (entries.size > KEEP || Date.now() - e.used > IDLE_MS) { if (!e.active) drop(k); }
}
function drop(key) { const e = entries.get(key); if (!e) return; entries.delete(key); for (const ac of e.aborts) ac.abort(); }

/** Ask the provider for a range; a link that has gone stale is swapped for a fresh one once. */
async function upstream(e, range, signal) {
  const bad = (r) => r.status >= 400 || /^(text\/html|application\/json)/i.test(r.headers.get('content-type') || '');
  let url = await e.getUrl(false);
  let r = await fetch(url, { headers: { range }, signal });
  if (bad(r)) {
    r.body && r.body.cancel().catch(() => {});
    url = await e.getUrl(true);
    r = await fetch(url, { headers: { range }, signal });
    if (bad(r)) { r.body && r.body.cancel().catch(() => {}); throw new Error(`The provider answered ${r.status}`); }
  }
  return r;
}

/** Pour a response body into a Fill, never more than `max` bytes (a server that ignored the range's end would otherwise have the
 *  whole file poured into memory). */
async function pour(r, fill, e, max = HEAD) {
  try {
    for await (const c of Readable.fromWeb(r.body)) {
      const room = max - fill.len;
      fill.push(c.length > room ? c.subarray(0, room) : c); e.onBytes(Math.min(c.length, room));
      if (fill.len >= max) { r.body.cancel().catch(() => {}); break; }
    }
    fill.finish();
  } catch (err) { fill.finish(err); }
}

/** Start fetching the start and the end of the file (if not already). Resolves when the size is known; null = can't be cached. */
function warm(key, { getUrl, onBytes = () => {}, label = '' }) {
  let e = lru(key);
  if (e) return e.ready;
  e = { key, getUrl, onBytes, size: 0, type: '', head: null, tail: null, used: Date.now(), active: 0, aborts: new Set(), label };
  entries.set(key, e); trim();
  const ac = new AbortController(); e.aborts.add(ac);
  const t0 = Date.now();
  e.ready = (async () => {
    let r;
    try { r = await upstream(e, `bytes=0-${HEAD - 1}`, ac.signal); }
    catch (err) { entries.delete(key); diag.log('src.fail', { ref: key, error: String(err.message || err).slice(0, 120) }); return null; }
    const total = Number((/\/(\d+)\s*$/.exec(r.headers.get('content-range') || '') || [])[1]);
    if (r.status !== 206 || !total) { r.body && r.body.cancel().catch(() => {}); entries.delete(key); diag.log('src.norange', { ref: key, status: r.status }); return null; }
    e.size = total; e.type = r.headers.get('content-type') || 'application/octet-stream';
    e.head = new Fill(0);
    pour(r, e.head, e).then(() => { if (e.head.error) { if (entries.get(key) === e) entries.delete(key); } else diag.log('src.head', { ref: key, ms: Date.now() - t0, mb: Math.round(e.head.len / 1e5) / 10 }); });
    const ts = Math.max(HEAD, total - TAIL);
    if (ts < total) {
      e.tail = new Fill(ts);
      const tt = Date.now();
      upstream(e, `bytes=${ts}-`, ac.signal)
        .then((t) => { if (t.status !== 206) { t.body && t.body.cancel().catch(() => {}); throw new Error(`answered ${t.status}`); } return pour(t, e.tail, e, total - ts); })
        .then(() => { if (!e.tail.error) diag.log('src.tail', { ref: key, ms: Date.now() - tt }); }, (err) => e.tail.finish(err));
    }
    diag.log('src.open', { ref: key, ms: Date.now() - t0, mb: Math.round(total / 1e6) });
    return e;
  })();
  return e.ready;
}

const parseRange = (h) => { const m = /^bytes=(\d*)-(\d*)$/.exec(String(h || '').trim()); if (!m || (!m[1] && !m[2])) return null; return m[1] ? { s: +m[1], e: m[2] ? +m[2] : null } : { suffix: +m[2] }; };

/** Serve one request from ffmpeg / ffprobe. Returns false when this file can't be served this way (the caller passes it through). */
async function serve(req, res, key, opts) {
  const e = await warm(key, opts);
  if (!e) return false;
  lru(key);
  const want = parseRange(req.headers.range);
  let s = 0, end = e.size - 1;
  if (want && want.suffix != null) s = Math.max(0, e.size - want.suffix);
  else if (want) { s = want.s; if (want.e != null) end = Math.min(want.e, e.size - 1); }
  if (s >= e.size || s > end) { res.writeHead(416, { 'content-range': `bytes */${e.size}` }); res.end(); return true; }
  res.writeHead(want ? 206 : 200, { 'content-type': e.type, 'accept-ranges': 'bytes', 'content-length': end - s + 1, ...(want ? { 'content-range': `bytes ${s}-${end}/${e.size}` } : {}) });

  const ac = new AbortController(); e.aborts.add(ac); e.active++;
  let closed = false;
  res.on('close', () => { closed = true; ac.abort(); });
  const look = opts.tap ? opts.tap(s) : null;   // (whoever wants to see the bytes that go by: the captions are among them)
  const send = async (buf) => { if (closed) throw new Error('closed'); if (look) look(buf); if (!res.write(buf)) await new Promise((r) => { res.once('drain', r); res.once('close', r); }); };
  let pos = s;
  try {
    const tailStart = e.tail && !e.tail.error ? e.tail.start : Infinity;
    // 1) the start of the file, from memory (filling now or already there)
    if (pos < HEAD && e.head && !e.head.error) {
      for await (const b of e.head.read(pos, Math.min(end, HEAD - 1))) { await send(b); pos += b.length; }
    }
    // 2) the middle, from the provider: the one request a re-open costs
    if (pos <= end && pos < tailStart) {
      const to = Math.min(end, tailStart - 1);
      const t0 = Date.now();
      const r = await upstream(e, `bytes=${pos}-${to === e.size - 1 ? '' : to}`, ac.signal);
      if (r.status !== 206) { r.body && r.body.cancel().catch(() => {}); throw new Error(`answered ${r.status}`); }
      diag.log('src.read', { ref: key, atMB: Math.round(pos / 1e6), ms: Date.now() - t0 });
      for await (const c of Readable.fromWeb(r.body)) {
        e.onBytes(c.length);
        const piece = c.length > to - pos + 1 ? c.subarray(0, to - pos + 1) : c;
        await send(piece); pos += piece.length;
        if (pos > to) break;
      }
    }
    // 3) the end of the file, from memory
    if (pos <= end && e.tail && !e.tail.error && pos >= e.tail.start) {
      for await (const b of e.tail.read(pos, end)) { await send(b); pos += b.length; }
    }
    if (pos <= end) throw new Error('short');
    res.end();
  } catch {
    res.destroy();             // ffmpeg reconnects from where it got to
  } finally {
    e.active--; e.aborts.delete(ac);
  }
  return true;
}

const stats = () => [...entries.values()].map((e) => ({ ref: e.key, sizeMB: Math.round(e.size / 1e6), headMB: e.head ? Math.round(e.head.len / 1e5) / 10 : 0, tailMB: e.tail ? Math.round(e.tail.len / 1e5) / 10 : 0, active: e.active }));

module.exports = { warm, serve, drop, stats, parseRange, HEAD, TAIL, _entries: entries };
