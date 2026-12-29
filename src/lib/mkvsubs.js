'use strict';
/* The captions inside an MKV file, taken out of the video as it goes by.
   The player's requests for the file all pass through this server, and an MKV carries its caption lines right beside the pictures they
   belong to. So whatever the player has loaded, its captions are here too: at once after a jump to the middle of a film, and without
   asking the provider for a single byte more. (They used to be read by a second, throttled pass over the whole file from its beginning:
   an hour into a big film that took longer than anybody waits.)

   tap(ref, pos) gives a reader for one response that starts at byte `pos`; push() it the bytes. What it finds is kept per release:
     tracks   the caption tracks, with their language, name and flags
     events   their lines so far. Text: { start, end, text }. ass: the line's fields as in the file. Pictures (Blu-ray, DVD): the raw data
     index    when each line starts, for the whole film (most files list that at their end): what a downloaded caption is lined up with
     fonts    the fonts the file brings along for its styled captions */
const zlib = require('zlib');

const KINDS = { 'S_TEXT/UTF8': 'text', 'S_TEXT/ASCII': 'text', 'S_TEXT/ASS': 'ass', 'S_TEXT/SSA': 'ass', 'S_ASS': 'ass', 'S_SSA': 'ass', 'S_TEXT/WEBVTT': 'text', 'S_HDMV/PGS': 'pgs', 'S_VOBSUB': 'dvd' };
const FONT_ROOM = 64e6, PICTURE_ROOM = 60e6, FILES = 3;
const ID = { ebml: 0x1A45DFA3, segment: 0x18538067, seek: 0x114D9B74, info: 0x1549A966, tracks: 0x1654AE6B, cues: 0x1C53BB6B, attachments: 0x1941A469, file: 0x61A7, cluster: 0x1F43B675, time: 0xE7, simple: 0xA3, group: 0xA0, block: 0xA1, duration: 0x9B };
// everything else that can stand at the levels read here; anything not known means the place in the file was lost
const PASS = new Set([0x1043A770, 0x1254C367, 0xEC, 0xBF, 0xA7, 0xAB, 0x5854, 0x75A1, 0xFB, 0x75A2, 0xA4, 0xAF, 0x8E, 0xFA, 0xA2, 0xFD, 0xC8, 0x1941A469]);
const CLUSTER = Buffer.from([0x1F, 0x43, 0xB6, 0x75]);

/** An element's header at `i`: { id, size (-1: not given), len }. null: more bytes needed. */
function header(b, i) {
  if (i >= b.length) return null;
  const a = b[i]; const n = a >= 0x80 ? 1 : a >= 0x40 ? 2 : a >= 0x20 ? 3 : a >= 0x10 ? 4 : 0;
  if (!n) throw new Error('lost');
  if (i + n >= b.length) return null;
  const s = b[i + n]; const m = s ? Math.clz32(s) - 23 : 0;
  if (!m) throw new Error('lost');
  if (i + n + m > b.length) return null;
  let size = s & (0xff >> m), none = size === (0xff >> m);
  for (let k = 1; k < m; k++) { const c = b[i + n + k]; size = size * 256 + c; none = none && c === 0xff; }
  return { id: b.readUIntBE(i, n), size: none ? -1 : size, len: n + m };
}
/** The elements inside a piece that is here as a whole. */
function* inside(b) { let i = 0; while (i < b.length) { const h = header(b, i); if (!h || h.size < 0) return; i += h.len; yield [h.id, b.subarray(i, i + h.size)]; i += h.size; } }
const uint = (b) => { let v = 0; for (const c of b) v = v * 256 + c; return v; };
const text = (b) => b.toString('utf8').replace(/\0+$/, '');

function trackOf(b) {
  const t = { num: 0, type: 0, codec: '', lang: 'eng', bcp: '', title: '', default: true, forced: false, sdh: false, head: null, pack: null };
  for (const [id, x] of inside(b)) {
    if (id === 0xD7) t.num = uint(x); else if (id === 0x83) t.type = uint(x); else if (id === 0x86) t.codec = text(x);
    else if (id === 0x63A2) t.head = Buffer.from(x); else if (id === 0x22B59C) t.lang = text(x); else if (id === 0x22B59D) t.bcp = text(x);
    else if (id === 0x536E) t.title = text(x); else if (id === 0x88) t.default = uint(x) === 1; else if (id === 0x55AA) t.forced = uint(x) === 1; else if (id === 0x55AB) t.sdh = uint(x) === 1;
    else if (id === 0x6D80) for (const [e, y] of inside(x)) if (e === 0x6240) {
      const p = { scope: 1, algo: 0, strip: Buffer.alloc(0), locked: false };
      for (const [k, z] of inside(y)) { if (k === 0x5032) p.scope = uint(z); else if (k === 0x5035) p.locked = true; else if (k === 0x5034) for (const [c, w] of inside(z)) { if (c === 0x4254) p.algo = uint(w); else if (c === 0x4255) p.strip = Buffer.from(w); } }
      t.pack = p;
    }
  }
  return t;
}
const unpack = (p, b) => (!p || !(p.scope & 1) ? b : p.algo === 0 ? zlib.inflateSync(b, { maxOutputLength: 20e6 }) : p.algo === 3 ? Buffer.concat([p.strip, b]) : null);

/** What is known of one release. */
class Doc {
  constructor() { this.scale = 1e6; this.duration = 0; this.tracks = null; this.fonts = []; this.fontRoom = FONT_ROOM; this.index = null; this.start = 0; this.parts = []; this.indexAt = null; this.other = false; this.held = 0; this.inUse = -1; this.fontRead = 0; }
  setTracks(b) {
    if (this.tracks) return;
    const all = []; let n = 0;
    for (const [id, x] of inside(b)) if (id === 0xAE) { const t = trackOf(x); if (t.type === 0x11) all.push({ ...t, n: n++, kind: t.pack && t.pack.locked ? '' : KINDS[t.codec] || '', list: [], base: 0, bytes: 0, seen: new Set() }); }
    for (const t of all) if (t.head && t.pack && (t.pack.scope & 2)) { try { t.head = zlib.inflateSync(t.head); } catch { /* as it is */ } }
    this.tracks = all;
    this.byNum = new Map(all.map((t) => [t.num, t]));
    if (!all.some((t) => t.kind === 'ass')) { this.fonts = []; this.fontRoom = 0; }
  }
  /** Where the index and the fonts stand, when they aren't before the film: a player that jumps there asks for just that place. */
  setParts(b) {
    for (const [id, x] of inside(b)) if (id === 0x4DBB) {
      let what = 0, at = -1; for (const [k, y] of inside(x)) { if (k === 0x53AB) what = uint(y); else if (k === 0x53AC) at = uint(y); }
      if (at >= 0 && (what === ID.cues || what === ID.attachments || what === ID.tracks || what === ID.seek)) { this.parts.push(this.start + at); if (what === ID.cues) this.indexAt = this.start + at; }
    }
  }
  setIndex(b) {
    if (this.index) return;
    const out = new Map();
    for (const [id, p] of inside(b)) if (id === 0xBB) {
      let at = 0; const pos = [];
      for (const [k, x] of inside(p)) { if (k === 0xB3) at = uint(x); else if (k === 0xB7) { let tr = 0, d = 0; for (const [q, y] of inside(x)) { if (q === 0xF7) tr = uint(y); else if (q === 0xB2) d = uint(y); } pos.push([tr, d]); } }
      for (const [tr, d] of pos) { if (!out.has(tr)) out.set(tr, []); out.get(tr).push([at, d]); }
    }
    this.index = out;
  }
  addFont(b) {
    const f = { name: '', data: null };
    for (const [id, x] of inside(b)) { if (id === 0x466E) f.name = text(x); else if (id === 0x465C) f.data = x; }
    if (!f.data || !/\.(ttf|otf|ttc|woff2?)$/i.test(f.name) || f.data.length > this.fontRoom || this.fonts.some((x) => x.name === f.name)) return;
    this.fontRoom -= f.data.length; this.fonts.push({ name: f.name, data: Buffer.from(f.data) });
  }
  /** One caption as it stands in the file. `key`: its place there, so reading a stretch again adds nothing twice. */
  add(num, time, duration, data, key) {
    const t = this.byNum.get(num);
    if (!t || !t.kind || t.seen.has(key)) return;
    let b; try { b = unpack(t.pack, data); } catch { return; }
    if (!b) return;
    const s = this.scale / 1e9, sec = (v) => Math.round(v * s * 1e6) / 1e6, start = sec(time), end = duration == null || duration * s > 3600 ? null : sec(time + duration);
    let x;
    if (t.kind === 'text') { x = { start, end: end ?? start + 4, text: text(b) }; if (!x.text.trim()) return; }
    else if (t.kind === 'ass') { x = { start, end: end ?? start + 4, text: text(b) }; }
    else {
      x = { start, end, data: Buffer.from(b) };
      // (a Blu-ray caption is a picture that stays until the next set, which is often just "nothing")
      if (t.kind === 'pgs') { const p = pcs(b); if (!p) return; x.clear = p.objects === 0; x.fresh = p.state !== 0; }
      t.bytes += b.length; this.held += b.length;
    }
    x.key = key; t.seen.add(key); t.list.push(x);
    // (a disc can have thirty picture tracks: the ones nobody looks at make room first, oldest first)
    while (this.held > PICTURE_ROOM) {
      const from = this.tracks.filter((o) => o.bytes && o.list.length > 1).sort((p, q) => (p.n === this.inUse) - (q.n === this.inUse) || q.bytes - p.bytes)[0]; if (!from) break;
      const o = from.list.shift(); from.base++; from.bytes -= o.data.length; this.held -= o.data.length; from.seen.delete(o.key);
    }
  }
}
/** A Blu-ray set's first part: how many pictures it shows, and whether it stands on its own. */
function pcs(b) { return b.length >= 14 && b[0] === 0x16 ? { state: b[10], objects: b[13] } : null; }

/** Reads one response from byte `pos` on. */
class Reader {
  constructor(doc, pos) { this.doc = doc; this.pos = pos; this.lost = pos > 0; this.first = pos === 0; this.skip = 0; this.take = null; this.rest = null; this.time = null; this.group = null; this.off = false; }
  push(chunk) {
    if (this.off || !chunk.length) return;
    if (this.skip >= chunk.length && !this.rest) { this.skip -= chunk.length; this.pos += chunk.length; return; }   // (nearly always: the middle of a picture)
    let b = this.rest ? Buffer.concat([this.rest, chunk]) : chunk, i = 0;
    this.rest = null;
    const go = (n) => { i += n; this.pos += n; };
    while (!this.off) {
      if (this.skip) { const k = Math.min(this.skip, b.length - i); go(k); this.skip -= k; if (this.skip) return; }
      if (this.take) {
        const t = this.take, k = Math.min(t.left, b.length - i);
        t.parts.push(b.subarray(i, i + k)); t.left -= k; go(k);
        if (t.left) return;
        this.take = null;
        try { t.done(t.parts.length === 1 ? t.parts[0] : Buffer.concat(t.parts)); } catch { /* that one is damaged: on with the next */ }
        continue;
      }
      if (this.group && this.pos >= this.group.end) this.close();
      if (this.lost) {
        const at = this.find(b, i);
        if (at < 0) { const keep = Math.min(b.length - i, 32); go(b.length - i - keep); break; }
        go(at - i); this.lost = false; this.group = null;
      }
      let h;
      try {
        h = header(b, i);
        if (this.first && (h || b.length - i > 12)) { if (!h || h.id !== ID.ebml) return this.not(); this.first = false; }   // not an MKV
      } catch { if (this.first) return this.not(); this.lost = true; go(1); continue; }
      if (!h) break;
      go(h.len);
      if (!this.element(h)) { this.lost = true; }
    }
    if (i < b.length) this.rest = Buffer.from(b.subarray(i));
  }
  not() { this.off = true; this.doc.other = true; }
  /** Where the next stretch of the film begins, looking from `i`. */
  find(b, i) {
    const known = this.doc.parts.filter((x) => x >= this.pos && x < this.pos + b.length - i).sort((x, y) => x - y)[0];
    const at = this.cluster(b, i), part = known == null ? -1 : i + known - this.pos;
    return part >= 0 && (at < 0 || part < at) ? part : at;
  }
  cluster(b, i) {
    for (let at = b.indexOf(CLUSTER, i); at >= 0; at = b.indexOf(CLUSTER, at + 1)) {
      if (b.length - at < 32) return -1;                         // (not enough here to tell)
      let h, k; try { h = header(b, at); k = header(b, at + h.len); } catch { continue; }
      if (k && (k.id === ID.time ? k.size <= 8 : PASS.has(k.id) && k.size < 64)) return at;
    }
    return -1;
  }
  get(size, done) { if (size) this.take = { left: size, parts: [], done }; else done(Buffer.alloc(0)); }
  element({ id, size }) {
    const d = this.doc;
    if (id === ID.segment) { d.start = this.pos; return true; }
    if (id === ID.cluster) { this.time = null; return true; }
    if (size < 0) return false;
    if (id === ID.time && size <= 8) { this.get(size, (b) => { this.time = uint(b); }); return true; }
    if (id === ID.group) { this.group = { end: this.pos + size, key: this.pos, dur: null, block: null }; return true; }
    if (id === ID.simple || id === ID.block) { this.piece(size); return true; }
    if (id === ID.duration && size <= 8) { this.get(size, (b) => { if (this.group) this.group.dur = uint(b); }); return true; }
    if (id === ID.seek && size < 1e6) { this.get(size, (b) => d.setParts(b)); return true; }
    if (id === ID.tracks && size < 16e6) { this.get(size, (b) => d.setTracks(b)); return true; }
    if (id === ID.info && size < 1e6) { this.get(size, (b) => { for (const [k, x] of inside(b)) if (k === 0x2AD7B1) d.scale = uint(x) || 1e6; }); return true; }
    if (id === ID.cues && size < 16e6) { if (d.index) this.skip = size; else this.get(size, (b) => d.setIndex(b)); return true; }
    if (id === ID.attachments && d.fontRoom > 0) return true;     // (into it: one file after the other)
    if (id === ID.file) { if (d.fontRoom > 0 && size < d.fontRoom) this.get(size, (b) => d.addFont(b)); else this.skip = size; return true; }
    if (!PASS.has(id) && id !== ID.ebml && id !== ID.cues) return false;
    this.skip = size;
    return true;
  }
  /** A piece of a track: which one it belongs to is in its first bytes; only a caption's is read on. */
  piece(size) {
    const key = this.pos, peek = Math.min(size, 12);
    this.get(peek, (b) => {
      const n = b[0] ? Math.clz32(b[0]) - 23 : 9; if (n > 4 || b.length < n + 3) { this.skip = size - peek; return; }
      let num = b[0] & (0xff >> n); for (let k = 1; k < n; k++) num = num * 256 + b[k];
      const track = this.doc.byNum && this.doc.byNum.get(num);
      if (!track || !track.kind || this.time == null || (b[n + 2] & 6)) { this.skip = size - peek; return; }
      const time = this.time + b.readInt16BE(n), first = Buffer.from(b.subarray(n + 3));
      this.get(size - peek, (more) => {
        const data = more.length ? Buffer.concat([first, more]) : first;
        if (this.group) this.group.block = { num, time, data, key }; else this.doc.add(num, time, null, data, key);
      });
    });
  }
  close() { const g = this.group; this.group = null; if (g.block) this.doc.add(g.block.num, g.block.time, g.dur, g.block.data, g.block.key); }
}

const docs = new Map();   // release -> what is known of it, most recently used last
function doc(ref, make) {
  let d = docs.get(ref);
  if (!d) { if (!make) return null; d = new Doc(); }
  docs.delete(ref); docs.set(ref, d); 
  while (docs.size > FILES) docs.delete(docs.keys().next().value);
  return d;
}
/** A function to hand the bytes of a response that starts at byte `pos` to. It never throws: the video goes on whatever happens here. */
function tap(ref, pos = 0) {
  const r = new Reader(doc(ref, true), pos);
  return (b) => { if (r.off) return; try { r.push(b); } catch { r.off = true; } };
}

/** true: an MKV whose captions are taken from here. false: some other kind of file. null: nothing of it went by yet. */
const isMkv = (ref) => { const d = doc(ref); return !d ? null : d.other ? false : d.tracks ? true : null; };
/** The caption tracks as the player needs them; null while the file's header hasn't come by (or it's no MKV). */
function tracks(ref) {
  const d = doc(ref); if (!d || !d.tracks) return null;
  return d.tracks.map((t) => ({ n: t.n, kind: t.kind, codec: t.codec, lang: t.bcp || (t.lang === 'und' ? '' : t.lang), title: t.title, default: t.default, forced: t.forced, sdh: t.sdh, lines: (d.index && d.index.get(t.num) || []).length || null }));
}
/** Track `n` from its `after`th line on: { kind, next, list, head (styles), fonts }. Pictures come as { start, end, id, clear, fresh }. */
function read(ref, n, after = 0) {
  const d = doc(ref), t = d && d.tracks && d.tracks[n]; if (!t || !t.kind) return null;
  d.inUse = n;
  const from = Math.max(0, after - t.base);
  const list = t.list.slice(from).map((x, i) => (x.data ? { start: x.start, end: x.end, id: t.base + from + i, clear: x.clear, fresh: x.fresh } : { start: x.start, end: x.end, text: x.text }));
  return { kind: t.kind, next: t.base + t.list.length, list, ...(after ? {} : { head: t.head && t.kind !== 'pgs' ? text(t.head) : '' }), fonts: t.kind === 'ass' ? d.fonts.map((f) => f.name) : undefined };
}
function picture(ref, n, id) { const d = doc(ref), t = d && d.tracks && d.tracks[n], x = t && t.list[id - t.base]; return x && x.data ? x.data : null; }
function font(ref, i) { const d = doc(ref), f = d && d.fonts[i]; return f ? f.data : null; }
/** When the lines of track `n` start (seconds), for the whole film if the file lists it, else as far as it went by. */
function starts(ref, n) {
  const d = doc(ref), t = d && d.tracks && d.tracks[n]; if (!t) return null;
  const s = d.scale / 1e9, listed = d.index && d.index.get(t.num);
  // (of pictures only those that show something count: the file's list has no word on that, but the ones that end a caption last no time)
  if (listed && listed.length > 20) return { whole: true, at: (t.kind === 'pgs' ? listed.filter((x, i) => x[1] > 0 || !listed.some((y) => y[1] > 0) && i % 2 === 0) : listed).map((x) => x[0] * s).sort((a, b) => a - b) };
  return { whole: false, at: t.list.filter((x) => !x.clear).map((x) => x.start).sort((a, b) => a - b) };
}
/** Where the file's index stands, when it hasn't come by yet (a player that starts at the beginning may never ask for it). */
const indexAt = (ref) => { const d = doc(ref); return d && !d.index && d.tracks && d.indexAt ? d.indexAt : null; };
const hasIndex = (ref) => { const d = doc(ref); return !!(d && d.index); };
const forget = (ref) => docs.delete(ref);
/** Fonts the player's requests pass over (source.js): wanted by somebody, and not read yet? Asked once: whoever is told so reads them. `done(ok)` says how that went. */
function wantsFonts(ref) {
  const d = doc(ref); if (!d || d.fontRead > 2 || d.reading || !d.fontRoom) return null;
  d.reading = true;
  return (ok) => { d.reading = false; d.fontRead = ok ? 9 : d.fontRead + 1; };
}
/** Still to come, or being read. */
const awaitsFonts = (ref) => { const d = doc(ref); return !!(d && d.fontRoom && d.fontRead <= 2); };
/** A reader that starts at the fonts, which stand at byte `pos`. */
const tapFonts = (ref, pos) => { doc(ref, true).parts.push(pos); return tap(ref, pos); };

module.exports = { tap, isMkv, tracks, read, picture, font, starts, indexAt, hasIndex, forget, wantsFonts, awaitsFonts, tapFonts, Reader, Doc };
