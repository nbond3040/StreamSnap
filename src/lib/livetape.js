'use strict';
/* The last hours of the channel being watched, on disk, for pausing and going back (Settings > Live TV > Rewind).

   What is kept is what the provider sent (MPEG-TS), byte for byte: a Tape is a list of runs, one per connection it came over (a
   reconnect or a move to the other provider starts a new one). Going back is then the same as playing live, only read from here
   instead of from the connection (lib/livesession.js Pipe): the same conversion, the same way of joining two runs by their sound.

   A run is cut into files of up to a minute, so the oldest minute can go as a new one comes. Its index says when each moment was
   broadcast: read from the stream's own clock (PCR), as a provider's opening burst holds half a minute that arrives in one second;
   and where the pictures that can be started from (keyframes) are, and which of those are whole in themselves (lib/tsguard.js).

   A tape belongs to a channel, not to one tune of it: starting the channel again, or coming back within half an hour, carries on with
   it. They're deleted after that, and with the app (what a crash leaves behind goes at the next start). */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const diag = require('./diag');
const { says } = require('./tsguard');

const CHUNK_BYTES = 32e6, CHUNK_MS = 60000;
const KEEP_CLOSED_MS = 30 * 60000;       // a tape nobody is adding to any more
const QUEUE_MAX = 250e6;                 // waiting to be written: a disk this far behind can't do it (the ring's half minute goes in at once)
const LEAVE_FREE = 3e9;                  // never fill the disk further than this
const PACKET = 188;
const WHOLE_WITHIN = 20000;              // how much earlier to start for a picture that is whole in itself (a provider's piece is 6-17 s)
const HOURS = { '30m': 0.5, '1h': 1, '2h': 2, '4h': 4 };
/** How long is kept (ms), from the setting; 0: off. */
const keepMs = (cfg) => (HOURS[cfg && cfg.liveRewind] || 0) * 3600000;

function cacheRoot(env = process.env, platform = process.platform) {
  if (env.STREAMSNAP_HOME) return path.join(env.STREAMSNAP_HOME, 'rewind');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'StreamSnap', 'rewind');
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'streamsnap', 'rewind');   // (not /tmp: that is memory on many Linux systems)
}
const freeBytes = (dir) => { try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; } };

let home = null;
/** This run of the app's own folder. What earlier ones left behind (a crash, a power cut) is removed first. */
function folder() {
  if (home) return home;
  const root = cacheRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  sweep(root);
  home = path.join(root, `${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(home, { mode: 0o700 });
  return home;
}
/** What one run of the server kept (the window's process, once it has stopped it: a process that is stopped can't tidy up after itself). */
function removeOf(pid, root = cacheRoot()) {
  let names; try { names = fs.readdirSync(root); } catch { return; }
  for (const n of names) if (new RegExp(`^${Number(pid)}-[0-9a-f]{8}$`).test(n)) try { fs.rmSync(path.join(root, n), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* the next start removes it */ }
}
function sweep(root = cacheRoot()) {
  let names; try { names = fs.readdirSync(root); } catch { return; }
  for (const n of names) {
    const m = /^(\d+)-[0-9a-f]{8}$/.exec(n);
    if (!m || (home && path.basename(home) === n)) continue;
    let running = Number(m[1]) !== process.pid;
    if (running) try { process.kill(Number(m[1]), 0); } catch (e) { running = e.code === 'EPERM'; }
    if (!running) fs.rmSync(path.join(root, n), { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
/** One connection's worth. Positions are bytes of that connection, as Source counts them (`end` of its ring's entries). */
class Run {
  constructor(tape, src, at) {
    this.tape = tape; this.id = src.id; this.key = src.key; this.p = src.p; this.label = src.label; this.via = src.via; this.target = 0; this.epoch = src.epoch; this.uid = src.uid;
    this.start = at; this.end = at; this.written = at;     // kept from, received up to, on disk up to
    this.chunks = [];                                      // { file, fh, from, to, t }
    this.marks = [];                                       // { pos, c, key, whole }: the clock at a position, whether a picture starts there, and whether it's whole in itself
    this.rest = null; this.open = null;                    // the piece of a packet a write ended with; the keyframe whose slices haven't come yet
    this.clock = null; this.last = 0; this.shift = null; this.first = 0;
    this.psi = []; this.pmtPid = -1; this.over = false; this.waiters = new Set(); this.known = null;
  }
  // ---- as the pipe sees a source ----
  get state() { return this.over ? 'ended' : 'live'; }
  wake() { for (const done of this.waiters) done(); }
  wait(ms = 1000) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, ms); this.waiters.add(done);
    });
  }
  /** Codecs, size and frame rate: what the source found, else read from the start of the run. */
  async info() {
    if (this.known) return this.known;
    const bytes = await this.read(this.start, 4e6), live = require('./live');
    const info = bytes ? await live.probeBuffer(bytes) : {};
    if (info.video || info.audio) this.known = info;
    return info;
  }

  // ---- time ----
  get t0() { const m = this.marks[0]; return m && this.shift != null ? m.c + this.shift : null; }
  get t1() { return this.clock != null && this.shift != null ? this.clock + this.shift : null; }
  /** When position `pos` was broadcast (ms). */
  timeAt(pos) {
    const m = this.marks; if (!m.length || this.shift == null) return null;
    let a = 0, b = m.length - 1;
    while (a < b) { const mid = (a + b + 1) >> 1; if (m[mid].pos <= pos) a = mid; else b = mid - 1; }
    const x = m[a], y = m[a + 1] || { pos: this.end, c: this.clock };
    return x.c + this.shift + (y.pos > x.pos ? Math.max(0, Math.min(1, (pos - x.pos) / (y.pos - x.pos))) * (y.c - x.c) : 0);
  }
  /** Where to start for the moment `t`: the last picture that can be started from at or before it. whole: the last one that is whole in
   *  itself, if there is one within WHOLE_WITHIN (the window's decoder dies of the others: lib/tsguard.js). */
  posAt(t, whole = false) {
    const m = this.marks; let at = null;
    for (let a = 0, b = m.length - 1; a <= b;) { const mid = (a + b) >> 1; if (m[mid].c + this.shift <= t) { at = mid; a = mid + 1; } else b = mid - 1; }
    if (at == null) return this.start;
    if (whole) for (let i = at; i >= 0 && m[at].c - m[i].c <= WHOLE_WITHIN; i--) if (m[i].whole && m[i].pos >= this.start) return m[i].pos;
    for (let i = at; i >= 0 && at - i < 60; i--) if (m[i].key) return Math.max(this.start, m[i].pos);
    return Math.max(this.start, m[at].pos);
  }
  /** Where the first picture after the moment `t` is that can be started from (none yet: the end of what's there). */
  keyAfter(t, whole = false) {
    const late = this.shift == null ? [] : this.marks.filter((x) => x.key && x.c + this.shift > t), m = (whole && late.find((x) => x.whole && x.c - late[0].c <= WHOLE_WITHIN)) || late[0];
    return m ? Math.max(this.start, m.pos) : this.end;
  }
  /** The stream's tables (which stream is the picture, which the sound) as they stood at `pos`: a start at a keyframe comes just after
   *  them, and without them ffmpeg would throw that keyframe away. */
  tables(pos) { let r = null; for (const x of this.psi) if (!r || x.pos <= pos) r = x; return r ? r.buf : null; }

  /** Goes through the packets of a new piece for the clock, the tables and the keyframes. */
  scan(buf, pos, now, mt) {
    if (this.rest) { pos -= this.rest.length; buf = Buffer.concat([this.rest, buf]); this.rest = null; }
    let i = (PACKET - (pos - (this.phase ?? pos)) % PACKET) % PACKET;
    const lined = (k) => buf[k] === 0x47 && (k + PACKET >= buf.length || buf[k + PACKET] === 0x47);
    if (this.phase == null || (i < buf.length && !lined(i))) {
      for (i = 0; i < Math.min(buf.length, PACKET * 2) && !(lined(i) && (i + 2 * PACKET >= buf.length || buf[i + 2 * PACKET] === 0x47)); i++);
      if (i >= Math.min(buf.length, PACKET * 2)) return;
      this.phase = pos + i;
    }
    for (; i + PACKET <= buf.length; i += PACKET) {
      if (buf[i] !== 0x47) { this.phase = null; this.open = null; return; }
      const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2], begins = buf[i + 1] & 0x40, afc = (buf[i + 3] >> 4) & 3;
      let p = i + 4, random = false;
      if (afc & 2) {
        const len = buf[p], flags = len ? buf[p + 1] : 0;
        random = !!(flags & 0x40);
        if (len >= 7 && flags & 0x10 && (this.pcrPid === pid || this.pcrPid == null || now - this.pcrAt > 3000)) { this.pcrPid = pid; this.pcrAt = now; this.tick((buf[p + 2] * 2 ** 25 + buf[p + 3] * 2 ** 17 + buf[p + 4] * 512 + buf[p + 5] * 2 + (buf[p + 6] >> 7)) / 90, pos + i, now, mt); }
        p += len + 1;
      }
      if (!(afc & 1) || p >= i + PACKET) continue;
      if (pid === 0) { if (begins) this.table(buf.subarray(i, i + PACKET), pos + i, p - i); continue; }
      if (pid === this.pmtPid) { this.pmt(buf.subarray(i, i + PACKET), pos + i, begins); continue; }
      if (begins && buf[p] === 0 && buf[p + 1] === 0 && buf[p + 2] === 1 && (buf[p + 3] & 0xf0) === 0xe0 && (random || opens(buf, p + 9 + buf[p + 8], i + PACKET))) { this.mark(pos + i, true); this.open = { m: this.marks[this.marks.length - 1], pid, n: 0, b: Buffer.alloc(0) }; p += 9 + buf[p + 8]; }
      else if (!this.open || this.open.pid !== pid) continue; else if (begins) { this.open = null; continue; }
      // (its first slice says whether it's whole in itself: often some packets on, after the headers and the captions)
      const o = this.open; if (p < i + PACKET) o.b = Buffer.concat([o.b, buf.subarray(p, i + PACKET)]);
      const w = o.m ? says(o.b) : false; if (w != null || ++o.n > 24) { if (w && o.m) o.m.whole = true; this.open = null; }
    }
    if (i < buf.length) this.rest = Buffer.from(buf.subarray(i));
  }
  table(pkt, pos, at) {
    const s = at + pkt[at] + 1;   // (past the pointer field: table id, length, stream id, version, section numbers, then program -> pid)
    for (let k = s + 8; k + 4 <= Math.min(PACKET, s + 3 + (((pkt[s + 1] & 0x0f) << 8) | pkt[s + 2]) - 4); k += 4) if ((pkt[k] << 8) | pkt[k + 1]) { this.pmtPid = ((pkt[k + 2] & 0x1f) << 8) | pkt[k + 3]; break; }
    this.pat = Buffer.from(pkt);
  }
  pmt(pkt, pos, begins) {
    this.pmtParts = begins ? [Buffer.from(pkt)] : this.pmtParts && this.pmtParts.length < 4 ? [...this.pmtParts, Buffer.from(pkt)] : null;
    if (!this.pmtParts || !this.pat) return;
    // (kept when it says something new: the packets' running number differs every time)
    const id = crypto.createHash('md5'); for (const x of this.pmtParts) id.update(x.subarray(4)); const h = id.digest('hex'), was = this.psi[this.psi.length - 1];
    if (!was || was.h !== h) { if (was && was.pos === pos) this.psi.pop(); this.psi.push({ pos, h, buf: Buffer.concat([this.pat, ...this.pmtParts]) }); if (this.psi.length > 40) this.psi.shift(); }
  }
  tick(pcr, pos, now, mt) {
    const d = this.clock == null ? 0 : pcr - this.last; this.last = pcr;
    if (this.clock == null) { this.clock = 0; this.first = now; this.shift = Number.isFinite(mt) && this.via === 'hls' ? mt : now; }
    else if (d >= 0 && d < 10000) this.clock += d;
    // the clock starts again (the provider's encoder was restarted, or it ran over): on from the time it is now
    else this.clock = Math.max(this.clock + 40, (this.via === 'hls' && Number.isFinite(mt) ? mt : now) - this.shift);
    // A continuous stream begins with a burst of what was already broadcast: the piece that came least late says what "now" is
    if (this.via !== 'hls' && now - this.first < 15000) this.shift = Math.min(this.shift, now - this.clock);
    const m = this.marks[this.marks.length - 1];
    if (!m || this.clock - m.c >= 1000) this.mark(pos, false);
  }
  mark(pos, key) {
    if (this.clock == null) return;
    const m = this.marks[this.marks.length - 1];
    if (m && m.pos === pos) m.key = m.key || key; else this.marks.push({ pos, c: this.clock, key });
  }

  // ---- the files ----
  write(buf, now, mt) {
    const pos = this.end; this.end += buf.length;
    this.scan(buf, pos, now, mt);
    if (this.clock == null) { this.clock = 0; this.first = now; this.shift = Number.isFinite(mt) ? mt : now; this.marks.push({ pos, c: 0, key: true }); this.noClock = true; }
    if (this.noClock && this.last === 0) { const t = (Number.isFinite(mt) ? mt : now) - this.shift; if (t - this.clock >= 0) this.clock = t; const m = this.marks[this.marks.length - 1]; if (this.clock - m.c >= 1000) this.marks.push({ pos, c: this.clock, key: true }); }
    this.tape.put(this, buf, pos);
  }
  /** Up to `max` bytes from `pos`, as far as they're on disk; null: nothing there (yet). */
  async read(pos, max) {
    const out = []; let got = 0;
    while (got < max) {
      const c = this.chunks.find((x) => pos >= x.from && pos < x.to); if (!c) break;
      const n = Math.min(max - got, Math.min(c.to, this.written) - pos); if (n <= 0) break;
      const b = Buffer.allocUnsafe(n);
      let r; try { r = await c.fh.read(b, 0, n, pos - c.from); } catch { break; }   // (its minute has just been let go)
      if (!r.bytesRead) break;
      out.push(b.subarray(0, r.bytesRead)); got += r.bytesRead; pos += r.bytesRead;
    }
    return got ? (out.length === 1 ? out[0] : Buffer.concat(out)) : null;
  }
  get bytes() { return this.chunks.reduce((n, c) => n + c.to - c.from, 0); }
  /** Let the oldest file go. */
  shorten() {
    const c = this.chunks.shift(); if (!c) return 0;
    this.start = this.chunks.length ? this.chunks[0].from : c.to;
    let n = 0; while (n < this.marks.length - 1 && this.marks[n + 1].pos <= this.start) n++;
    if (n) this.marks.splice(0, n);
    this.tape.queue.then(() => c.fh && c.fh.close()).catch(() => {}).then(() => fs.promises.unlink(c.file)).catch(() => {});
    return c.to - c.from;
  }
}
/** Does a picture that can be started from begin here? For streams that don't flag it: a sequence header near the start of the frame
 *  (H.264 SPS, HEVC VPS/SPS, MPEG-2 sequence). */
function opens(b, from, to) {
  for (let i = from; i + 3 < to; i++) if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) { const x = b[i + 3]; if ((x & 0x9f) === 7 || x === 0x40 || x === 0x42 || x === 0xb3) return true; }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------------
const tapes = new Set();
/** Is `r` the run of this connection? (The backup may be the same channel over a second connection: the channel alone doesn't say.) */
const of = (r, src, epoch) => r.uid === src.uid && r.key === src.key && r.epoch === epoch;
class Tape {
  constructor(ids, ms) {
    this.ids = new Set(ids); this.ms = ms; this.runs = []; this.queue = Promise.resolve(); this.queued = 0; this.dir = path.join(folder(), crypto.randomBytes(5).toString('hex'));
    fs.mkdirSync(this.dir, { mode: 0o700 }); this.n = 0; this.closedAt = 0; this.failed = ''; this.checkedAt = 0; this.room = Infinity;
    tapes.add(this);
  }
  get current() { const r = this.runs[this.runs.length - 1]; return r && !r.over ? r : null; }
  get start() { const r = this.runs.find((x) => x.t0 != null); return r ? r.t0 : null; }
  get end() { for (let i = this.runs.length - 1; i >= 0; i--) if (this.runs[i].t1 != null) return this.runs[i].t1; return null; }
  get bytes() { return this.runs.reduce((n, r) => n + r.bytes, 0); }

  /** A piece from the connection being watched. The first of a connection brings what its ring still holds of it: the end of the run
   *  before is in there too, which is how the two are joined. */
  add(src, e) {
    if (this.failed) return;
    let r = this.current;
    if (r && !of(r, src, src.epoch)) { r.over = true; r.wake(); r = null; }
    if (r) return r.write(e.buf, e.t, e.mt);
    const from = src.ring.filter((x) => x.epoch === src.epoch && (!this.runs.length || e.mt - x.mt < 32000));
    r = new Run(this, src, from.length ? from[0].end - from[0].buf.length : e.end - e.buf.length);
    this.runs.push(r); this.closedAt = 0;
    Promise.resolve(src.info()).then((i) => { if (i && (i.video || i.audio)) r.known = i; }).catch(() => {});
    for (const x of from.length ? from : [e]) r.write(x.buf, x.t, x.mt);
  }
  /** The run of a connection, while its bytes from `pos` on are still kept. */
  runOf(src, epoch, pos) { return this.failed ? null : this.runs.find((r) => of(r, src, epoch) && pos >= r.start && pos <= r.end) || null; }
  /** Where the moment `t` is: { run, pos }, at a picture that can be started from (the one before it, or with `after` the next one).
   *  Before all of it: the oldest there is. */
  find(t, after = false, whole = false) {
    if (this.failed) return null;
    const r = this.runs.find((x) => x.t1 != null && x.t1 > t && x.bytes > 0); if (!r) return null;
    if (after) return { run: r, pos: r.keyAfter(t, whole) };
    const pos = r.posAt(Math.max(t, r.t0), whole), at = r.timeAt(pos);
    return { run: r, pos, lead: at == null ? 0 : Math.max(0, Math.min(WHOLE_WITHIN, t - at)) / 1000 };   // (lead: how much of what's sent comes before that moment, s)
  }
  after(run) { const i = this.runs.indexOf(run); return i < 0 ? this.runs.find((r) => r.bytes) || null : this.runs[i + 1] || null; }

  put(run, buf, pos) {
    let c = run.chunks[run.chunks.length - 1];
    if (!c || c.to - c.from >= CHUNK_BYTES || Date.now() - c.t >= CHUNK_MS) {
      c = { file: path.join(this.dir, `${++this.n}.ts`), fh: null, from: pos, to: pos, t: Date.now() }; run.chunks.push(c); this.trim();
    }
    const at = pos - c.from; c.to = pos + buf.length; this.queued += buf.length;
    if (this.queued > QUEUE_MAX) return this.fail('the disk can’t keep up');
    this.queue = this.queue.then(async () => {
      if (this.failed) return;
      if (!c.fh) c.fh = await fs.promises.open(c.file, 'w+', 0o600);
      await c.fh.write(buf, 0, buf.length, at);
      run.written = pos + buf.length; this.queued -= buf.length; run.wake();
    }).catch((e) => { if (run.chunks.includes(c)) this.fail(e.code === 'ENOSPC' ? 'the disk is full' : String(e.code || e.message)); else this.queued -= buf.length; });
  }
  /** As long as asked for, and never more of the disk than leaves it LEAVE_FREE. */
  trim() {
    const now = Date.now(), end = this.end;
    if (now - this.checkedAt > 20000) { this.checkedAt = now; const used = this.bytes; this.room = used + freeBytes(this.dir) - LEAVE_FREE; closedFirst(this, used); }
    if (this.room < 300e6) return this.fail('the disk is nearly full');
    for (;;) {
      const r = this.runs[0]; if (!r || (r === this.current && r.chunks.length < 2)) break;
      if (!r.chunks.length) { this.runs.shift(); continue; }
      const next = r.chunks[1], oldest = next ? r.timeAt(next.from) : r.t1;   // (the last moment of its oldest file)
      if (!(end != null && oldest != null && end - oldest > this.ms) && this.bytes <= this.room) break;
      r.shorten();
    }
  }
  fail(why) { if (this.failed) return; this.failed = why; diag.log('live.tape.off', { why, mb: Math.round(this.bytes / 1e6) }); this.remove(); }
  /** Nobody is watching the channel any more. */
  close() { const r = this.current; if (r) { r.over = true; r.wake(); } this.closedAt = Date.now(); }
  remove() {
    tapes.delete(this);
    for (const r of this.runs) { r.over = true; r.wake(); }
    const runs = this.runs; this.runs = [];
    return this.queue.then(async () => { for (const r of runs) for (const c of r.chunks) if (c.fh) await c.fh.close().catch(() => {}); await fs.promises.rm(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); });
  }
}
/** Room is made from the tapes nobody is adding to before the one being watched is cut short. */
function closedFirst(tape) {
  const now = Date.now();
  for (const t of [...tapes]) if (t !== tape && t.closedAt && (now - t.closedAt > KEEP_CLOSED_MS || tape.room < tape.bytes + 2e9)) { tape.room += t.bytes; t.remove(); }
}

/** The tape for a channel (any of its copies): the one it already has, else a new one. Only the last channel before it is kept besides.
 *  null: turned off, or no room for it. */
function open(cfg, ids) {
  const ms = keepMs(cfg); if (!ms) return null;
  try {
    let t = [...tapes].find((x) => x.closedAt && ids.some((id) => x.ids.has(id)));
    const others = [...tapes].filter((x) => x !== t && x.closedAt).sort((a, b) => b.closedAt - a.closedAt);
    for (const [i, x] of others.entries()) if (i || Date.now() - x.closedAt > KEEP_CLOSED_MS) x.remove();
    if (t && Date.now() - t.closedAt > KEEP_CLOSED_MS) { t.remove(); t = null; }
    if (t) { t.closedAt = 0; t.ms = ms; for (const id of ids) t.ids.add(id); return t; }
    if (freeBytes(folder()) < LEAVE_FREE + 1e9) { diag.log('live.tape.off', { why: 'no room', freeMB: Math.round(freeBytes(folder()) / 1e6) }); return null; }
    return new Tape(ids, ms);
  } catch (e) { diag.log('live.tape.off', { why: String(e.code || e.message) }); return null; }
}
setInterval(() => { for (const t of [...tapes]) if (t.closedAt && Date.now() - t.closedAt > KEEP_CLOSED_MS) t.remove(); }, 60000).unref();
/** Everything, at once: the app is closing. */
function wipe() { for (const t of tapes) t.failed = 'closing'; tapes.clear(); if (home) { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* the next start removes it */ } home = null; } }
process.once('exit', wipe);

module.exports = { open, wipe, sweep, removeOf, keepMs, cacheRoot, Tape, Run, _tapes: tapes };
