'use strict';
// A local stand-in for a provider file, for ffmpeg and ffprobe. Opening a remote MKV at a position takes ffmpeg four requests to the
// provider (start of the file, the index at the end, the start again, then the position) and ~10 MB of reading before the first frame,
// and it did all of that again on every start, every skip outside what was loaded, every quality switch and every keyframe lookup:
// ~5 s each time. Here the start of the file and its end are kept in memory per release, fetched once (both at the same time), so
// opening it again costs one request to the provider: the one for the position actually wanted.
//
// An MKV can bring its fonts along, and they stand in front of the film: 13 to 46 MB of them in one season of a series. Whoever opened
// such a file read through all of that first, at every start, every skip and every play after a pause: 4 to 10 s before there was any picture. Now
// the fonts are passed over: ffmpeg is told that there's nothing there (an MKV has a mark for that: "void"), the film's first stretch behind them is kept
// in memory like the file's start, and the fonts are read once, on the side, when captions that use them are on (fonts()).
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const diag = require('./diag');

const HEAD = 8 * 1024 * 1024;        // header, track info and the first clusters ffmpeg reads to work out the streams
const TAIL = 4 * 1024 * 1024;        // the index (MKV cues) or an MP4 index at the end
const FONTS = 512 * 1024;            // attached files smaller than this are read along with the rest
const GONE_MS = 200;                 // (see serve(): before asking the provider for what comes after the part in memory)
const KEEP = 6, IDLE_MS = 30 * 60000;
const NOTHING = Buffer.alloc(64 * 1024);
const entries = new Map();           // key -> entry, most recently used last

/** Bytes of one range of the file as they arrive, readable by any number of requests while it fills. */
class Fill extends EventEmitter {
  constructor(start, want) { super(); this.setMaxListeners(50); this.start = start; this.want = want; this.open = Infinity; this.bufs = []; this.len = 0; this.done = false; this.error = null; }
  /** Where what's kept ends (what is planned, while it still fills). */
  get end() { return this.start + this.want; }
  push(b) { this.bufs.push(b); this.len += b.length; this.emit('more'); }
  finish(err) { this.done = true; this.error = err || null; this.emit('more'); }
  /** Yield the bytes of absolute offsets [from, to] as they become available, up to where this one ends. */
  async *read(from, to) {
    let pos = from;
    while (pos <= to && pos < this.end) {
      const have = this.start + Math.min(this.len, this.open, this.want);
      if (pos < have) {
        let off = 0;
        for (const b of this.bufs) {
          const a = this.start + off, z = Math.min(a + b.length, have);   // this piece covers [a, z)
          off += b.length;
          if (z <= pos) continue;
          if (a > to || a >= have) break;
          const piece = b.subarray(pos - a, Math.min(z - a, to - a + 1));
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
  /** Up to `n` bytes from `pos` on, of what is here by now. */
  peek(pos, n) {
    const out = []; let off = this.start, left = n;
    for (const b of this.bufs) { const a = off, z = a + b.length; off = z; if (z <= pos || !left) continue; const x = b.subarray(Math.max(0, pos - a), Math.max(0, pos - a) + left); out.push(x); left -= x.length; }
    return Buffer.concat(out);
  }
  /** Write over bytes that are here. */
  put(pos, bytes) {
    let off = this.start;
    for (const b of this.bufs) { for (let i = Math.max(0, off - pos); i < bytes.length && pos + i < off + b.length; i++) b[pos + i - off] = bytes[i]; off += b.length; }
  }
}

/** An MKV element's header: { id, size, len }. null: not all of it is here. undefined: this is none. */
function element(b) {
  const n = b.length ? Math.clz32(b[0]) - 23 : 0; if (n > 4) return undefined; if (!n || b.length <= n) return null;
  const m = Math.clz32(b[n]) - 23; if (m > 8) return undefined; if (b.length < n + m) return null;
  let size = b[n] & (0xff >> m), none = size === 0xff >> m; for (let k = 1; k < m; k++) { size = size * 256 + b[n + k]; none = none && b[n + k] === 0xff; }
  return { id: b.readUIntBE(0, n), size: none ? -1 : size, len: n + m };
}
/** The header of an element that says "nothing here", exactly as long as the one it takes the place of. */
function voidHeader(len, size) {
  const m = Math.min(8, len - 1), out = Buffer.alloc(len); let v = size + len - 1 - m; out[0] = 0xEC;
  for (let k = m; k > 0; k--) { out[k] = v % 256; v = Math.floor(v / 256); }
  out[1] |= 0x80 >> (m - 1);
  return out;
}
/** Follow the file's parts as its start comes in, looking for fonts in front of the film. Nobody is given bytes past the point where that stands:
 *  the header is changed before anyone has seen it. true: found, `e.skip` says where. */
function look(e) {
  const f = e.head;
  for (;;) {
    const x = element(f.peek(e.walk, 12));
    if (x === null) { if (f.done) f.open = Infinity; else f.open = Math.max(0, e.walk - f.start); return false; }
    if (x && (x.id === 0x18538067 || (x.size >= 0 && x.id !== 0x1F43B675))) {
      const body = e.walk + x.len;
      if (x.id === 0x1941A469 && x.size >= FONTS && body + x.size < e.size) {
        f.put(e.walk, voidHeader(x.len, x.size));
        e.skip = { at: e.walk, from: body, to: body + x.size }; f.want = body - f.start; f.open = Infinity; e.walk = -1;
        return true;
      }
      if (e.walk > 0 || x.id === 0x1A45DFA3) { e.walk = x.id === 0x18538067 ? body : body + x.size; continue; }
    }
    e.walk = -1; f.open = Infinity; return false;             // the film begins (or it is no MKV): nothing to pass over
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
async function pour(r, fill, e, seen = null) {
  try {
    for await (const c of Readable.fromWeb(r.body)) {
      const room = fill.want - fill.len;
      fill.push(c.length > room ? c.subarray(0, room) : c); e.onBytes(Math.min(c.length, room));
      if (seen) seen();
      if (fill.len >= fill.want) break;                       // (leaving the loop ends the request)
    }
    fill.finish();
  } catch (err) { fill.finish(fill.len >= fill.want ? null : err); }
  if (seen) seen();
}

/** Start fetching the start and the end of the file (if not already). Resolves when the size is known; null = can't be cached. */
function warm(key, { getUrl, onBytes = () => {}, label = '' }) {
  let e = lru(key);
  if (e) return e.ready;
  e = { key, getUrl, onBytes, size: 0, type: '', head: null, tail: null, film: null, skip: null, walk: 0, used: Date.now(), active: 0, aborts: new Set(), label };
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
    e.head = new Fill(0, Math.min(HEAD, total)); e.head.open = 0;
    const ts = Math.max(HEAD, total - TAIL);
    // a part of the file that is kept in memory, from the provider
    const keep = (from, to, name) => {
      const f = new Fill(from, to - from), t1 = Date.now();
      upstream(e, `bytes=${from}-${to >= total ? '' : to - 1}`, ac.signal)
        .then((t) => { if (t.status !== 206) { t.body && t.body.cancel().catch(() => {}); throw new Error(`answered ${t.status}`); } return pour(t, f, e); })
        .then(() => { if (!f.error) diag.log(name, { ref: key, ms: Date.now() - t1 }); }, (err) => f.finish(err));
      return f;
    };
    const seen = () => {
      if (e.walk < 0 || !look(e)) return;
      diag.log('src.fonts', { ref: key, mb: Math.round((e.skip.to - e.skip.from) / 1e5) / 10 });
      if (e.skip.to < ts) e.film = keep(e.skip.to, Math.min(ts, e.skip.to + HEAD), 'src.film');
    };
    pour(r, e.head, e, seen).then(() => { if (e.head.error) { if (entries.get(key) === e) entries.delete(key); } else diag.log('src.head', { ref: key, ms: Date.now() - t0, mb: Math.round(e.head.len / 1e5) / 10 }); });
    if (ts < total) e.tail = keep(ts, total, 'src.tail');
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
  const send = async (buf) => { if (closed) throw new Error('closed'); if (look) look(buf); if (!res.write(buf)) await new Promise((r) => { const on = () => { res.off('drain', on); res.off('close', on); r(); }; res.on('drain', on); res.on('close', on); }); };
  let pos = s, kept = false;
  try {
    while (pos <= end) {
      // the start of the file, the film's first stretch and the end of the file: from memory (filling now or already there)
      const parts = [e.head, e.film, e.tail].filter((f) => f && !f.error), f = parts.find((x) => pos >= x.start && pos < x.end);
      if (f) { for await (const b of f.read(pos, end)) { await send(b); pos += b.length; } kept = true; continue; }
      // the fonts: nothing to see
      if (e.skip && pos >= e.skip.from && pos < e.skip.to) { const b = NOTHING.subarray(0, Math.min(NOTHING.length, Math.min(end + 1, e.skip.to) - pos)); await send(b); pos += b.length; continue; }
      // the rest, from the provider: the one request a re-open costs. ffmpeg opens the file, looks at its start and goes elsewhere: whoever has
      // got all there is in memory is given a moment to leave before the provider is asked for what comes after it
      if (kept) { kept = false; await new Promise((r) => { const on = () => { clearTimeout(t); res.off('close', on); r(); }, t = setTimeout(on, GONE_MS); res.on('close', on); }); if (closed) throw new Error('closed'); }
      const next = Math.min(end + 1, ...parts.map((x) => x.start).filter((x) => x > pos), e.skip && e.skip.from > pos ? e.skip.from : Infinity), to = next - 1;
      const t0 = Date.now();
      const r = await upstream(e, `bytes=${pos}-${to === e.size - 1 ? '' : to}`, ac.signal);
      if (r.status !== 206) { r.body && r.body.cancel().catch(() => {}); throw new Error(`answered ${r.status}`); }
      diag.log('src.read', { ref: key, atMB: Math.round(pos / 1e6), ms: Date.now() - t0 });
      const from = pos;
      for await (const c of Readable.fromWeb(r.body)) {
        e.onBytes(c.length);
        const piece = c.length > to - pos + 1 ? c.subarray(0, to - pos + 1) : c;
        await send(piece); pos += piece.length;
        if (pos > to) break;
      }
      if (pos === from) break;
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

/** The fonts that were passed over, as they are in the file, handed to `see(bytes)`; `at`: where in the file they stand. true: all of them came. */
async function fonts(key, tap) {
  const e = entries.get(key), k = e && e.skip; if (!k) return false;
  const ac = new AbortController(), t0 = Date.now(); e.aborts.add(ac); e.active++;
  try {
    const r = await upstream(e, `bytes=${k.at}-${k.to - 1}`, ac.signal); if (r.status !== 206) { r.body && r.body.cancel().catch(() => {}); return false; }
    const see = tap(k.at);
    for await (const c of Readable.fromWeb(r.body)) { e.onBytes(c.length); see(c); }
    diag.log('src.fonts.read', { ref: key, ms: Date.now() - t0 });
    return true;
  } catch (err) { diag.log('src.fonts.fail', { ref: key, error: String(err.message || err).slice(0, 80) }); return false; }
  finally { e.active--; e.aborts.delete(ac); }
}
const hasFonts = (key) => { const e = entries.get(key); return !!(e && e.skip); };

const stats = () => [...entries.values()].map((e) => ({ ref: e.key, sizeMB: Math.round(e.size / 1e6), headMB: e.head ? Math.round(e.head.len / 1e5) / 10 : 0, tailMB: e.tail ? Math.round(e.tail.len / 1e5) / 10 : 0, active: e.active }));

module.exports = { warm, serve, fonts, hasFonts, drop, stats, parseRange, HEAD, TAIL, _entries: entries };
