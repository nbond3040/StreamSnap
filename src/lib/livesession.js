'use strict';
/* A live channel playing in the buffered player, with the same channel (or game) kept connected on the other provider, ready.

   Session      one per tune (the player sends its id with every request for that tune, `sid`). It owns:
     active     the provider connection being watched (a Source)
     standby    the best other copy, on a provider with a connection to spare: with two one-connection plans, the other provider
                (Settings > Live TV > Backup stream). It downloads all the time, so it is ready the moment it's needed.
     pipe       the response the player is reading: ffmpeg fed from the active source

   The player's feed (public/msefeed.js) already carries on by itself when a response ends: it asks again with the same sid and
   appends what comes after what it has. So switching is: make the standby the active source, end the response, and when the
   player asks again, start it from the right place in the new source.

   The right place: the two providers send the same broadcast with different delays, segment cuts and timestamps. lib/align.js finds
   where the sound the player last got from the old source sits in the new one, and the new response starts at a keyframe just
   before that point. The response says how many seconds of it the player already has (x-join-overlap): the player lays them over
   the end of its buffer, and the picture carries straight on. With no clear match (a different broadcast of the game: the other
   team's feed, another commentary), it joins at the same moment by the clock instead.

   Switching happens when the active source stops sending, ends and won't reconnect, when the viewer asks (the player's switch
   button, or its own stall detection), or once, to move to a clearly better picture when the standby has one and lines up. */
const { spawn } = require('child_process');
const live = require('./live');
const hls = require('./hls');
const align = require('./align');
const providers = require('./providers');
const chanquality = require('./chanquality');
const health = require('./health');
const diag = require('./diag');
const gpuenc = require('./gpu');
const { PROVIDER_UA } = require('./xtream');

// what each source keeps of what it received (the join is searched in this): 45 s, at most 150 MB. (Cut to 64 MB once while looking
// for a memory leak; the app process holding these stayed at ~250-290 MB in the reports, the leak was in the window: put back.)
const RING_MS = 45000, RING_MAX = 150e6;
const TAIL_MS = 25000, TAIL_MAX = 60e6;     // what a response remembers of what it sent (A's side of the join)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sessions = new Map();
const PLACEHOLDER = 'This event isn’t on yet: the provider is showing a placeholder.';

// ---------------------------------------------------------------------------------------------------------------------------
/** One connection to a provider for one channel, read into a ring of what arrived lately. */
class Source {
  constructor(cfg, id, { backlog = 0, role = 'active' } = {}) {
    this.cfg = cfg; this.id = Number(id); this.key = String(id); this.p = providers.providerOf(id);
    this.label = (providers.list(cfg).find((x) => x.idx === this.p) || {}).label || `Provider ${this.p + 1}`;
    this.backlog = backlog; this.role = role;
    this.ring = []; this.ringBytes = 0; this.n = 0;   // entries { n, t, buf, epoch }
    this.epoch = 0; this.state = 'idle'; this.lastData = 0; this.firstData = 0; this.via = ''; this.target = 0;
    this.waiters = []; this.ac = null; this.release = null; this.error = null; this.closed = false; this.since = Date.now();
  }
  get base() { return this.ring.length ? this.ring[0].n : this.n; }
  wake() { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); }
  wait(ms = 1000) { return new Promise((r) => { this.waiters.push(r); setTimeout(r, ms); }); }
  push(buf) {
    const now = Date.now();
    if (!this.firstData) this.firstData = now;
    this.lastData = now;
    this.ring.push({ n: this.n++, t: now, buf, epoch: this.epoch }); this.ringBytes += buf.length;
    while (this.ring.length > 2 && (now - this.ring[0].t > RING_MS || this.ringBytes > RING_MAX)) this.ringBytes -= this.ring.shift().buf.length;
    this.wake();
  }
  /** Sending lately: data within a segment's length (plus a little) of now. */
  healthy() {
    if (this.state !== 'live' || !this.lastData) return false;
    return Date.now() - this.lastData < (this.via === 'hls' && this.target ? this.target * 1000 + 5000 : 5000);
  }
  silentMs() { return this.via === 'hls' && this.target ? (this.target + 6) * 1000 : 6000; }
  epochBytes() { const e = this.ring.filter((x) => x.epoch === this.epoch); return { first: e.length ? e[0].n : this.n, buf: Buffer.concat(e.map((x) => x.buf)) }; }
  /** Entry number and offset of byte `pos` counted from entry `first`. */
  locate(first, pos) {
    let i = Math.max(0, first - this.base), at = 0;
    for (; i < this.ring.length; i++) { const b = this.ring[i].buf; if (at + b.length > pos) return { n: this.ring[i].n, off: pos - at }; at += b.length; }
    return { n: this.n, off: 0 };
  }

  /** Connect (HLS first where it works, else .ts, retried a little like before) and read until it ends. Resolves when data
   *  flows (true) or it failed to start (false, with this.error = { code, reason }). */
  open() {
    if (this.closed) return Promise.resolve(false);
    this.epoch++; this.state = 'connecting'; this.error = null;
    const ac = this.ac = new AbortController();
    if (!this.release) this.release = providers.hold(this.p);
    chanquality.cancelChecks();
    const tc = Date.now(), key = this.key;
    let resolveReady; const ready = new Promise((r) => { resolveReady = r; });
    const fail = (code, reason) => {
      if (this.state === 'failed' || this.closed) return;
      this.state = 'failed'; this.error = { code, reason };
      if (!this.firstData) chanquality.failed(this.id, reason);
      diag.log('live.fail', { key, code, reason: String(reason || '').slice(0, 160), role: this.role, provider: this.p + 1 });
      if (this.role === 'active') live.failures.set(this.id, { reason, at: Date.now() });
      ac.abort(); this.dropConnection(); resolveReady(false); this.wake();
    };
    (async () => {
      let reader = null, silent = false;
      const hlsUrl = this.cfg.liveFormat === 'ts' ? '' : providers.liveUrl(this.cfg, this.id, 'm3u8');
      if (hlsUrl && live.hlsWorth(key)) {
        try { reader = await hls.open(hlsUrl, { signal: ac.signal, backlog: this.backlog, key, ua: PROVIDER_UA }); this.via = 'hls'; this.target = reader.target || 0; diag.log('live.connect', { key, ms: Date.now() - tc, via: 'hls', role: this.role }); }
        catch (e) {
          if (this.closed || ac.signal.aborted) return;
          live.hlsState.bad.set(key, Date.now()); if (!live.hlsState.worked) live.hlsState.failedChannels++;
          diag.log('hls.unavailable', { key, status: e.status || null, error: String(e.message || e).slice(0, 100) });
        }
      }
      // a finished playlist is a placeholder clip, not the channel (it played, ended and was reconnected every 2 s, for good)
      if (reader && reader.complete) { reader.cancel(); this.placeholder = true; diag.log('live.placeholder', { key, role: this.role, how: 'finished playlist' }); fail(504, PLACEHOLDER); return; }
      if (!reader) {
        this.via = 'ts'; this.target = 0;
        let resp;
        for (let attempt = 0; ; attempt++) {
          const timer = setTimeout(() => { silent = true; ac.abort(); }, live.FIRST_BYTE_MS());
          try { resp = await fetch(providers.liveUrl(this.cfg, this.id), { signal: ac.signal, headers: { 'user-agent': PROVIDER_UA } }); clearTimeout(timer); diag.log('live.connect', { key, ms: Date.now() - tc, status: resp.status, attempt, via: 'ts', role: this.role }); }
          catch (e) { clearTimeout(timer); if (!this.closed) fail(silent ? 504 : 502, silent ? live.reasonFrom('') : live.reasonFrom(String(e.cause?.code || e.message))); return; }
          if (resp.ok || attempt >= 3 || this.closed || resp.status === 404) break;
          resp.body && resp.body.cancel().catch(() => {});
          await sleep(1500 * (attempt + 1));
          if (this.closed) return;
        }
        if (!resp.ok) { fail(502, live.reasonFrom(String(resp.status))); return; }
        reader = resp.body.getReader();
      }
      // first data within the deadline, or the channel is off air
      let got = false;
      try {
        for (;;) {
          const r = got ? await reader.read() : await Promise.race([reader.read(), sleep(live.FIRST_BYTE_MS()).then(() => ({ timeout: true }))]);
          if (r.timeout) { fail(504, "This channel isn't broadcasting right now. Event and pay-per-view channels only work while the event is on."); return; }
          if (r.done) break;
          if (this.closed) return;
          if (!got) { got = true; this.state = 'live'; resolveReady(true); }
          this.push(Buffer.from(r.value));
        }
      } catch { /* dropped */ }
      if (this.closed) return;
      if (!got) { fail(504, live.reasonFrom('')); return; }
      if (this.via === 'hls') live.noteHlsEnd(key, Date.now() - tc);
      // ended within seconds of connecting, again and again: a short clip on a loop (a placeholder), not a live channel
      this.quickEnds = Date.now() - tc < 15000 ? (this.quickEnds || 0) + 1 : 0;
      if (this.quickEnds >= 3) { this.placeholder = true; diag.log('live.placeholder', { key, role: this.role, how: 'keeps ending', times: this.quickEnds }); }
      this.state = 'ended'; this.dropConnection();
      diag.log('live.source.ended', { key, role: this.role, via: this.via, secs: Math.round((Date.now() - tc) / 1000) });
      this.wake();
    })().catch((e) => fail(502, live.reasonFrom(String(e.message || e))));
    return ready;
  }
  dropConnection() { if (this.release) { this.release(); this.release = null; } }
  /** Hang up this connection (it stopped sending); open() connects again. */
  drop() { if (this.ac) this.ac.abort(); this.dropConnection(); if (this.state !== 'failed') this.state = 'ended'; this.wake(); }
  close() { this.closed = true; this.state = 'closed'; if (this.ac) this.ac.abort(); this.dropConnection(); this.wake(); }

  /** What's inside (codecs, size, frame rate), from the first bytes of the current connection (remembered per channel). */
  async info() {
    const cached = live.probes.get(this.key);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.info;
    const t0 = Date.now();
    while (!this.closed) {
      const { buf } = this.epochBytes();
      if (buf.length >= 1_200_000 || (Date.now() - t0 >= 3500 && buf.length >= 64_000) || Date.now() - t0 >= 12_000 || this.state !== 'live') {
        const info = await live.probeBuffer(buf.subarray(0, 4_000_000));
        if (info.video || info.audio) { live.probes.set(this.key, { at: Date.now(), info }); chanquality.record(this.id, info, 'watched'); }
        return info;
      }
      await this.wait(500);
    }
    return {};
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
class Session {
  constructor(sid, cfg, id, { alts = [], backlog = 0, delayMs = 0, maxH = 1080, maxFps = 0 } = {}) {
    this.sid = sid; this.cfg = cfg; this.primary = Number(id); this.alts = alts.filter((x) => x !== this.primary);
    this.opts = { backlog, delayMs, maxH, maxFps };
    this.active = null; this.standby = null; this.pipe = null; this.lastPipe = null; this.switchNote = null;
    this.bad = new Map();            // channel id -> when it failed as a standby here (not tried again for a while)
    this.upgraded = false; this.detachedAt = 0; this.closed = false; this.standbyAt = 0;
    this.timer = setInterval(() => this.tick().catch(() => {}), 1000);
  }
  close() {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    if (this.pipe) this.pipe.kill();
    for (const s of [this.active, this.standby]) if (s) s.close();
    sessions.delete(this.sid);
  }
  status() {
    const a = this.active, s = this.standby;
    const offline = require('./offline'), recs = new Set([...offline.active.values()].filter((x) => x.kind === 'rec' && x.channelId != null).map((x) => providers.providerOf(x.channelId)));
    const recording = providers.list(this.cfg).filter((p) => recs.has(p.idx)).map((p) => p.label);
    return { provider: a ? a.label : '', providerIdx: a ? a.p : 0, channel: a ? a.id : this.primary, via: a ? a.via : '', recording,
      standby: s ? { label: s.label, channel: s.id, state: s.healthy() ? 'ready' : s.state } : null, providers: providers.list(this.cfg).length };
  }

  /** The player asks for (more of) this tune's stream. */
  async serve(res) {
    this.detachedAt = 0;
    if (this.pipe) { this.pipe.kill(); this.pipe = null; }
    // first request: connect the channel the player picked
    if (!this.active) {
      const start = await this.pickStart();
      if (start !== this.primary) diag.log('live.avoid', { key: `live:${this.primary}`, using: `live:${start}`, why: 'recording' });
      this.active = new Source(this.cfg, start, { backlog: this.opts.backlog });
      const ok = await this.active.open();
      if (this.closed) return res.destroy();
      if (!ok) return this.refuse(res, this.active.error);
      return this.startPipe(res, this.active, { n: this.active.epochBytes().first, off: 0, overlap: 0 });
    }
    // a later request: the player carrying on after a response ended (a switch, the provider dropping the connection, a hiccup)
    let src = this.active;
    if (!src.healthy() && src.state !== 'connecting') {
      // a backup still connecting is worth a few seconds' wait when this one is only showing a placeholder
      if (src.placeholder && this.standby && this.standby.state === 'connecting') { const t0 = Date.now(); while (this.standby && this.standby.state === 'connecting' && Date.now() - t0 < 8000) await this.standby.wait(1000); }
      if (this.standby && this.standby.healthy()) this.promote(src.placeholder ? 'placeholder' : 'ended');
      // only a placeholder here, and nothing else ready: say so (the player moves on to the game's next feed)
      else if (src.placeholder) { diag.log('live.placeholder.giveup', { key: src.key }); return this.refuse(res, { code: 504, reason: PLACEHOLDER }); }
      else { diag.log('live.reopen', { key: src.key, was: src.state }); if (!(await src.open())) return this.refuse(res, src.error); }
      src = this.active;
    }
    if (src.state === 'connecting') await src.wait(live.FIRST_BYTE_MS());
    const at = await this.joinAt(src);
    if (this.closed) return res.destroy();
    return this.startPipe(res, src, at);
  }
  refuse(res, err) {
    const { code = 502, reason = 'Couldn’t play this channel.' } = err || {};
    if (!res.headersSent) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: reason })); } else res.end();
  }

  /** Where in `src` the next response should start: lined up by sound with what the player got last, else by the clock. */
  async joinAt(src) {
    const prev = this.lastPipe;
    const tail = prev && prev.tailBytes();
    if (!tail || tail.length < 200_000) return { n: src.epochBytes().first, off: 0, overlap: 0, how: 'start' };
    const t0 = Date.now();
    let alignMs = 0, tries = 0;
    for (; tries < 6 && !this.closed; tries++) {
      const { first, buf } = src.epochBytes();
      const ta = Date.now();
      const j = buf.length > 400_000 ? await align.joinPoint(tail, buf).catch(() => null) : null;
      alignMs += Date.now() - ta;
      if (j && j.aheadBy >= 0.5) {
        const at = src.locate(first, j.pos);
        diag.log('live.join', { key: src.key, how: 'sound', overlap: j.overlap, score: j.score, aheadBy: j.aheadBy, ms: Date.now() - t0, alignMs, tries, tailMB: Math.round(tail.length / 1e5) / 10, mb: Math.round(buf.length / 1e5) / 10, sameSource: prev.src === src });
        return { ...at, overlap: j.overlap, how: 'sound' };
      }
      // the new source hasn't reached where the old one left off yet (it runs further behind live): wait for it to
      if (j && Date.now() - t0 < 20000) { await src.wait(Math.min(5000, (0.6 - j.aheadBy) * 1000 + 500)); continue; }
      if (!j && tries < 1 && src.state === 'live' && buf.length < 2_000_000) { await src.wait(3000); continue; }   // too little yet
      break;
    }
    // No match: the same connection carries on from the byte after the last one sent; another source joins by the clock.
    if (prev.src === src && prev.epoch === src.epoch && prev.cursor.n >= src.base) {
      diag.log('live.join', { key: src.key, how: 'continue', ms: Date.now() - t0 });
      return { ...prev.cursor, overlap: 0, how: 'continue' };
    }
    const lastSent = prev.lastSentAt || Date.now();
    const e = src.ring.find((x) => x.epoch === src.epoch && x.t >= lastSent - 1000) || src.ring.filter((x) => x.epoch === src.epoch).slice(-1)[0];
    diag.log('live.join', { key: src.key, how: 'clock', ms: Date.now() - t0 });
    return { n: e ? e.n : src.n, off: 0, overlap: 0, how: 'clock' };
  }

  startPipe(res, src, at) {
    const note = this.switchNote; this.switchNote = null;
    this.pipe = new Pipe(this, res, src, at, note);
    this.lastPipe = this.pipe;
    res.on('close', () => { if (this.pipe === null || this.pipe.res === res) this.detachedAt = Date.now(); });
  }

  /** Make the standby the active source. keepOld: the old one still works (a better picture, or the viewer's choice): it stays
   *  connected as the new standby. */
  promote(reason, keepOld = false) {
    const old = this.active, next = this.standby;
    this.active = next; this.active.role = 'active'; this.standby = null;
    if (keepOld && old.healthy()) { old.role = 'standby'; this.standby = old; }
    else { old.close(); if (reason !== 'recording') this.bad.set(old.id, Date.now()); }   // (moved off for a recording: nothing wrong with it)
    this.standbyAt = Date.now();
    this.switchNote = { reason, from: old.label, to: next.label };
    diag.log('live.switch', { reason, from: `live:${old.id}`, to: `live:${next.id}`, fromProvider: old.p + 1, toProvider: next.p + 1, oldWas: old.state });
  }
  /** Switch now (ending the response; the player asks again and is joined onto the new source). */
  switchTo(reason, keepOld) {
    if (!this.standby || !this.standby.healthy()) return false;
    this.promote(reason, keepOld);
    if (this.pipe) this.pipe.finish();
    return true;
  }

  /** Where to start: the channel asked for, unless a recording holds its provider's connections and another copy's provider has one. */
  async pickStart() {
    const busy = await this.recordingLoad();
    const room = async (p) => (await providers.maxConnections(this.cfg, p)) - (busy.get(p) || 0) - providers.holding(p);
    if ((await room(providers.providerOf(this.primary))) >= 1) return this.primary;
    for (const id of this.alts) if (providers.forId(this.cfg, id) && (await room(providers.providerOf(id))) >= 1) return id;
    return this.primary;
  }
  async recordingLoad() {
    const offline = require('./offline'), m = new Map();
    for (const a of offline.active.values()) if (a.kind === 'rec' && a.channelId != null) { const p = providers.providerOf(a.channelId); m.set(p, (m.get(p) || 0) + 1); }
    return m;
  }
  /** The best copy to keep ready: the player's alternatives in its order (then this channel again), on a provider with a
   *  connection to spare, the other provider first. */
  async pickStandby() {
    if (this.cfg.liveBackup === 'off') return null;
    const offline = require('./offline');
    const recs = [...offline.active.values()].filter((a) => a.kind === 'rec' && a.channelId != null).map((a) => providers.providerOf(a.channelId));
    const free = async (p) => (await providers.maxConnections(this.cfg, p)) - providers.holding(p) - recs.filter((x) => x === p).length;
    const configured = new Set(providers.list(this.cfg).map((p) => p.idx));
    const cands = [...this.alts, this.primary].filter((id, i, a) => a.indexOf(id) === i && id !== this.active.id && configured.has(providers.providerOf(id)) && providers.providerOf(id) !== this.avoid
      && (this.avoid != null || (!(Date.now() - (this.bad.get(id) || 0) < 3 * 60000) && !chanquality.failedRecently(id))));   // (making room for a recording: a copy that failed a minute ago is still worth a try)
    const other = cands.filter((id) => providers.providerOf(id) !== this.active.p), same = cands.filter((id) => providers.providerOf(id) === this.active.p);
    for (const id of other) if ((await free(providers.providerOf(id))) >= 1) return id;
    if (same.length && (await free(this.active.p)) >= 1) return same[0];
    // the same channel on its own provider, on a plan with a connection to spare: covers a dropped connection, not an outage
    if (!same.length && (await free(this.active.p)) >= 1 && this.active.id === this.primary) return this.primary;
    return null;
  }
  async startStandby() {
    const id = await this.pickStandby();
    if (id == null || this.closed || this.standby) return;
    const s = this.standby = new Source(this.cfg, id, { backlog: this.opts.backlog, role: 'standby' });
    const t0 = Date.now();
    const ok = await s.open();
    if (this.closed) { s.close(); return; }
    diag.log('live.standby', { key: s.key, ok, provider: s.p + 1, ms: Date.now() - t0, via: s.via, for: this.active ? `live:${this.active.id}` : '', error: ok ? undefined : String((s.error || {}).reason || '').slice(0, 80) });
    if (!ok && this.standby === s) { this.standby = null; this.bad.set(id, Date.now()); s.close(); this.standbyAt = Date.now() - 6000; }   // the next one in 2 s
    else if (ok) s.info().catch(() => {});   // measures its picture (for the "better picture" check) from its own data
  }

  async tick() {
    if (this.closed) return;
    const now = Date.now();
    if (this.detachedAt && now - this.detachedAt > 10000) { diag.log('live.session.end', { key: `live:${this.primary}`, why: 'player gone' }); return this.close(); }
    const a = this.active;
    if (!a || !this.pipe || this.busy) return;
    this.busy = true;
    try {
      // the active source stopped sending, or ended: move to the standby if it's ready; else end the response, and the player's
      // next request reconnects this one (and joins on where it left off)
      if (a.state === 'live' && now - a.lastData > a.silentMs()) {
        diag.log('live.source.silent', { key: a.key, secs: Math.round((now - a.lastData) / 1000), via: a.via, standby: this.standby ? this.standby.healthy() : null });
        if (!this.switchTo('silent')) { a.drop(); this.pipe.finish(); }
      } else if ((a.state === 'ended' || a.state === 'failed') && this.pipe && !this.pipe.finishing) {
        if (!this.switchTo(a.state)) this.pipe.finish();
      }
      // keep a standby ready (not in the first seconds of a channel, and not straight after one failed)
      const s = this.standby;
      if (s && (s.state === 'ended' || s.state === 'failed' || (s.state === 'live' && now - s.lastData > s.silentMs() + 10000))) {
        diag.log('live.standby.lost', { key: s.key, state: s.state }); this.bad.set(s.id, now); s.close(); this.standby = null; this.standbyAt = now;
      }
      if (!this.standby && a.firstData && now - a.firstData > 4000 && now - this.standbyAt > 8000) { this.standbyAt = now; this.startStandby().catch(() => {}); }
      // once per tune: a clearly better picture on the standby (measured from its own data) that lines up with this one
      if (!this.upgraded && this.standby && this.standby.healthy() && now - this.standby.firstData > 20000) {
        const qa = chanquality.get(a.id), qs = chanquality.get(this.standby.id);
        if (qa && qs && chanquality.points(qs) - chanquality.points(qa) >= 15) {
          this.upgraded = true;
          const tail = this.pipe.tailBytes(), { buf } = this.standby.epochBytes();
          const j = tail && tail.length > 200_000 ? await align.joinPoint(tail, buf).catch(() => null) : null;
          diag.log('live.upgrade', { from: `live:${a.id}`, to: `live:${this.standby.id}`, from_q: chanquality.label(qa), to_q: chanquality.label(qs), lines_up: !!j });
          if (j) this.switchTo('better', true);
        }
      }
    } finally { this.busy = false; }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
/** One response: ffmpeg fed from a source, starting at `at` ({ n, off }: an entry of its ring and an offset into it). */
class Pipe {
  constructor(session, res, src, at, note) {
    this.session = session; this.res = res; this.src = src; this.epoch = src.epoch;
    this.cursor = { n: at.n, off: at.off }; this.tail = []; this.tailSize = 0; this.lastSentAt = 0;
    this.stopped = false; this.finishing = false;
    this.start(at, note).catch(() => this.kill());
  }
  tailBytes() { return this.tail.length ? Buffer.concat(this.tail.map((x) => x.buf)) : null; }
  remember(buf) {
    const now = Date.now();
    this.tail.push({ t: now, buf }); this.tailSize += buf.length; this.lastSentAt = now;
    while (this.tail.length > 1 && (now - this.tail[0].t > TAIL_MS || this.tailSize > TAIL_MAX)) this.tailSize -= this.tail.shift().buf.length;
  }
  async start(at, note) {
    const { src, res, session } = this, { delayMs, maxH, maxFps } = session.opts;
    const info = await src.info();
    if (this.stopped) return;
    await gpuenc.detect();
    const copy = live.copiesVideo(info, maxFps);
    const encoder = !copy && gpuenc.useGpu() ? 'nvenc' : 'cpu';
    const entry = this.entry = health.track(`live:${src.id}`, { kind: 'live', mode: copy ? 'copy' : encoder === 'nvenc' ? 'gpu' : 'transcode' });
    const ff = this.ff = spawn('ffmpeg', live.ffmpegArgs('pipe:0', info, delayMs, maxH, encoder, maxFps), { stdio: ['pipe', 'pipe', 'pipe'] });
    health.watchFfmpeg(entry, ff);
    ff.stdin.on('error', () => {});
    let got = false;
    const tf = Date.now();
    const deadline = setTimeout(() => { if (!got) { this.kill(); session.refuse(res, { code: 504, reason: "This channel's video couldn't be read. It may use a format StreamSnap can't convert." }); } }, 25000);
    ff.stdout.once('data', (first) => {
      got = true; clearTimeout(deadline);
      if (encoder === 'nvenc') gpuenc.worked();
      if (src.via === 'hls') { live.hlsState.worked = true; live.hlsState.bad.delete(src.key); }
      chanquality.played(src.id);
      diag.log('live.firstbyte', { key: src.key, ms: Date.now() - tf, mode: entry.mode, via: src.via, video: info.video || '', audio: info.audio || '', fps: info.fps || null, provider: src.p + 1, join: at.how || 'start', ...(maxFps && !copy ? { fpsCap: maxFps } : {}) });
      if (this.stopped || res.destroyed) return;
      const st = session.status();
      res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store',
        'x-segment-seconds': src.via === 'hls' && src.target ? String(src.target) : '',
        'x-source-fps': String(info.fps || ''), 'x-fps-capped': maxFps && !copy && info.fps > maxFps + 1 ? '1' : '',
        'x-join-overlap': at.overlap ? String(at.overlap) : '', 'x-join': at.how || '',
        'x-provider': encodeURIComponent(src.label), 'x-provider-idx': String(src.p), 'x-channel': String(src.id),
        'x-switched': note ? encodeURIComponent(note.reason) : '', 'x-standby': st.standby ? encodeURIComponent(st.standby.label) : '' });
      res.write(first); ff.stdout.pipe(res);
    });
    ff.on('close', () => {
      clearTimeout(deadline);
      if (!got && encoder === 'nvenc' && gpuenc.gpuError(entry.errors)) {
        gpuenc.failed(entry.errors.trim().split('\n').slice(-1)[0], { key: src.key, live: true });
        return session.refuse(res, { code: 502, reason: 'The graphics card couldn’t convert this channel. Try it again: it will be converted on the processor.' });
      }
      if (!got) session.refuse(res, { code: 502, reason: live.reasonFrom(entry.errors) });
      else if (!res.writableEnded) res.end();
      health.untrack(entry);
    });
    res.on('close', () => this.kill());
    // feed: from the starting point, then whatever arrives, until stopped or the connection behind it is replaced
    const write = async (buf) => {
      if (ff.stdin.write(buf)) return;
      const tw = Date.now();
      await new Promise((r) => ff.stdin.once('drain', r));
      health.blocked(entry, Date.now() - tw);
    };
    try {
      while (!this.stopped) {
        if (this.cursor.n < src.base) this.cursor = { n: src.base, off: 0 };   // fell more than the ring behind: skip ahead
        const i = this.cursor.n - src.base;
        if (i < src.ring.length) {
          const e = src.ring[i];
          if (e.epoch !== this.epoch) break;            // a new connection: its timestamps needn't carry on; end, the player rejoins
          const buf = this.cursor.off ? e.buf.subarray(this.cursor.off) : e.buf;
          this.cursor = { n: e.n + 1, off: 0 };
          health.countIn(entry, buf.length); this.remember(buf);
          await write(buf);
          continue;
        }
        if (src.state !== 'live' || src.closed) break;
        await src.wait(1000);
      }
    } catch { /* ffmpeg went away */ }
    try { ff.stdin.end(); } catch { /* closed */ }
  }
  /** End cleanly: ffmpeg gets the end of its input, sends what it has, and the response ends. */
  finish() { this.finishing = true; this.stopped = true; this.src.wake(); }
  kill() { this.stopped = true; if (this.ff) { try { this.ff.kill('SIGKILL'); } catch { /* gone */ } } if (this.entry) health.untrack(this.entry); this.src.wake(); if (this.session.pipe === this) this.session.pipe = null; }
}

// ---------------------------------------------------------------------------------------------------------------------------
/** GET /api/live/stream/:id?sid=…&mse=1 — the buffered player's stream for this tune. A new tune ends every other one first
 *  (their connections are freed for it: plans often allow one each). */
async function serve(res, cfg, id, sid, opts) {
  let s = sessions.get(sid);
  if (!s) {
    for (const o of [...sessions.values()]) o.close();
    s = new Session(sid, cfg, id, opts);
    sessions.set(sid, s);
    diag.log('live.session', { key: `live:${id}`, alts: s.alts.length, providers: providers.list(cfg).length, backup: cfg.liveBackup !== 'off' });
  }
  return s.serve(res);
}
const get = (sid) => sessions.get(sid) || null;
function closeAll() { for (const s of [...sessions.values()]) s.close(); }

// ---- recordings: a provider's one connection goes to the recording, the playing stream keeps off it ----
/** The providers the channel being watched is coming from (not its standby, which gives way). */
const activeProviders = () => new Set([...sessions.values()].filter((s) => s.active && !s.active.closed).map((s) => s.active.p));
/** A recording is about to use provider `p`: a standby there gives way (the session won't take one there while it records). */
function reserve(p) {
  for (const s of sessions.values()) if (s.standby && s.standby.p === p) { diag.log('live.standby.yield', { key: s.standby.key, provider: p + 1, for: 'recording' }); s.standby.close(); s.standby = null; s.standbyAt = Date.now(); }
}
/** A recording can only use provider `p`: move what's playing from there to its copy on the other provider (seamlessly, like any
 *  switch), bringing that copy up first if it isn't standing by. True when nothing playing uses `p` any more. */
async function moveOff(p) {
  for (const s of [...sessions.values()]) {
    if (!s.active || s.active.p !== p || s.closed) continue;
    if (!(s.standby && s.standby.p !== p && s.standby.healthy())) {
      if (s.standby) { s.standby.close(); s.standby = null; }
      s.avoid = p; await s.startStandby(); s.avoid = null;
      const t0 = Date.now();
      while (s.standby && !s.standby.healthy() && Date.now() - t0 < 12000) await s.standby.wait(1000);
    }
    if (!(s.standby && s.standby.p !== p && s.standby.healthy() && s.switchTo('recording', false))) { diag.log('live.moveoff', { provider: p + 1, ok: false }); return false; }
    diag.log('live.moveoff', { provider: p + 1, ok: true, to: s.active.p + 1 });
    await sleep(1500);   // (providers count a closed connection for a moment)
  }
  return true;
}

module.exports = { serve, get, closeAll, activeProviders, reserve, moveOff, Source, Session, _sessions: sessions };
