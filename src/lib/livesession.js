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

   Switching happens when the active source stops sending, ends and won't reconnect, falls behind real time (it still sends, but
   slower than the broadcast plays: the player's cushion drains), when the viewer asks (the player's switch button, or its own stall
   detection), or once, to move to a clearly better picture when the standby has one and lines up.

   While both play, the standby is compared with what the viewer gets every 20-60 s (by sound, like a join): a standby carrying a
   different broadcast (the other team's feed, another commentary) is swapped for another copy that carries the same one, where
   there is one, and a switch to one known not to line up joins by the clock straight away instead of searching first.
   A copy that let the viewer down is passed over for a while, how long depending on what happened: 20 s after a moment of silence
   (often the whole broadcast, not the copy), 3 min after a failed connection, an hour for a placeholder.

   A copy that can't be had at all (refused, gone, a "coming up" card, no answer) gives way to the next one, at the start of a tune as
   in the middle of it, each asked once (connect()): the player only hears of it when every copy has said no, and why. */
const { spawn } = require('child_process');
const live = require('./live');
const hls = require('./hls');
const align = require('./align');
const providers = require('./providers');
const chanquality = require('./chanquality');
const health = require('./health');
const diag = require('./diag');
const gpuenc = require('./gpu');
const vsr = require('./vsr');
const livehistory = require('./livehistory');
const livecopies = require('./livecopies');
const lines = require('./lines');
const livetape = require('./livetape');
const { PROVIDER_UA } = require('./xtream');

// what each source keeps of what it received (the join is searched in this): 45 s, at most 150 MB. (Cut to 64 MB once while looking
// for a memory leak; the app process holding these stayed at ~250-290 MB in the reports, the leak was in the window: put back.)
const RING_MS = 45000, RING_MAX = 150e6;
const JOIN_MS = 32000;   // what a join or an upgrade searches of the new copy (lib/align.js compares the last 20-25 s)
const TAIL_MS = 25000, TAIL_MAX = 60e6;     // what a response remembers of what it sent (A's side of the join)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sessions = new Map();
const PLACEHOLDER = 'This event isn’t on yet: the provider is showing a placeholder.';
const CLOSED = 'The provider closed this stream.';
// Channels that were sending lately (id -> when they last ended): one of these with a finished playlist was closed, whichever tune asks
const livedAt = new Map();
const livedLately = (id) => Date.now() - (livedAt.get(id) || 0) < 5 * 60000;
// how long a copy that let the viewer down is passed over, by what happened
// Which copies carry the same broadcast, as found by sound, kept past the tune (a re-tune used to forget that a copy was another
// broadcast, and moved onto it again 12 minutes later): "x|y" -> { same, at }
const pairs = new Map(), PAIR_MS = 3 * 3600000;
// With nothing to play for this long, any copy of the game beats a dead picture, even one not known to carry the same broadcast
const DRY_MS = 60000;
const SHUN_MS = { revert: 60000, silent: 20000, ended: 20000, lost: 30000, stalls: 60000, slow: 60000, failed: 180000, placeholder: 3600000 };
// falling behind real time: the provider still sends, but less broadcast than time passes (seconds lost over the last 2 minutes)
const SLOW_LAG = 6, SLOW_FOR_MS = 20000;

// ---------------------------------------------------------------------------------------------------------------------------
/** One connection to a provider for one channel, read into a ring of what arrived lately. */
let connections = 0;
class Source {
  constructor(cfg, id, { backlog = 0, extra = 0, role = 'active' } = {}) {
    this.cfg = cfg; this.id = Number(id); this.key = String(id); this.p = providers.providerOf(id); this.uid = ++connections;
    this.label = (providers.list(cfg).find((x) => x.idx === this.p) || {}).label || `Provider ${this.p + 1}`;
    this.backlog = backlog; this.extra = extra; this.role = role;
    this.ring = []; this.ringBytes = 0; this.n = 0;   // entries { n, t, buf, epoch }
    this.epoch = 0; this.state = 'idle'; this.lastData = 0; this.firstData = 0; this.via = ''; this.target = 0;
    this.waiters = new Set(); this.ac = null; this.release = null; this.error = null; this.closed = false; this.since = Date.now();
    this.media = null; this.lag = 0; this.pushed = 0;   // pushed: bytes of this connection so far
    this.patience = 3;   // how often a refusal is asked again (providers count a just-closed connection for a moment); 1 with other copies to go to
  }
  /** A segment of `dur` seconds arrived (HLS). Keeps `lag`: how many seconds of broadcast the provider has fallen behind the clock
   *  over the last 2 minutes (what the player's cushion has lost). Measured right after each arrival, against the best moment of
   *  the last 2 minutes, so the sawtooth of whole segments and the burst of backlog at the start don't count. */
  noteMedia(dur) {
    const now = Date.now();
    if (!this.media) this.media = { t0: now, sum: 0, marks: [], slowSince: 0 };
    const m = this.media;
    m.sum += dur; m.bytes = this.pushed; this.lastSegDur = dur;
    const lead = m.sum - (now - m.t0) / 1000;
    m.marks.push({ t: now, lead });
    while (m.marks.length > 1 && now - m.marks[0].t > 120000) m.marks.shift();
    this.lag = Math.round((Math.max(...m.marks.map((x) => x.lead)) - lead) * 10) / 10;
    if (this.lag >= 4) m.slowSince = m.slowSince || now; else if (this.lag < 2) m.slowSince = 0;
  }
  /** Receiving right now, not just lately: the next HLS segment isn't overdue (one whose last segment came 15 s ago, with 11 s
   *  segments, has stopped too), it isn't falling behind real time, and a .ts stream sent something in the last 4 s. When the
   *  playing copy goes quiet, a standby that is only "healthy" (data within a segment and 5 s) may be going quiet with it: both
   *  providers carry the same feed, and it twice stalled at its source on both at once. */
  fresh() {
    if (this.state !== 'live' || !this.lastData) return false;
    const quiet = Date.now() - this.lastData;
    if (this.via !== 'hls') return quiet < 4000;
    return quiet < ((this.lastSegDur || this.target || 6) + 3) * 1000 && this.lag < 4;
  }
  /** Bytes of this connection per second of broadcast (null: not known yet). */
  rate() {
    if (this.via === 'hls') return this.media && this.media.sum > 0 ? this.media.bytes / this.media.sum : null;
    const e = this.ring.find((x) => x.epoch === this.epoch), s = e ? (Date.now() - e.t) / 1000 : 0;
    return s > 10 ? (this.pushed - e.end + e.buf.length) / s : null;
  }
  /** Falling behind real time for a while now (not a single late segment). */
  slow() { return this.state === 'live' && !!this.media && this.lag >= SLOW_LAG && !!this.media.slowSince && Date.now() - this.media.slowSince >= SLOW_FOR_MS; }
  get base() { return this.ring.length ? this.ring[0].n : this.n; }
  wake() { for (const done of this.waiters) done(); }
  wait(ms = 1000) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }
  get epochStart() { return this.ring.find((x) => x.epoch === this.epoch)?.n ?? this.n; }
  /** mt: when this was broadcast (HLS, from the playlist); a continuous .ts stream starts at the live edge, so its arrival time. */
  push(buf, mt) {
    const now = Date.now();
    if (!this.firstData) this.firstData = now;
    if (this.heldSince) {   // a quiet copy the session waited for, and it came back: how long it was quiet (the reports tune the wait)
      diag.log('live.quiet.resumed', { key: this.key, quietS: Math.round((now - this.lastData) / 100) / 10, heldS: Math.round((now - this.heldSince) / 100) / 10 });
      this.heldSince = 0;
    }
    this.lastData = now; this.quietWaitLogged = false;
    this.pushed += buf.length;
    const e = { n: this.n++, t: now, mt: Number.isFinite(mt) ? mt : now, buf, epoch: this.epoch, end: this.pushed };
    this.ring.push(e); this.ringBytes += buf.length;
    while (this.ring.length > 2 && (now - this.ring[0].t > RING_MS || this.ringBytes > RING_MAX)) this.ringBytes -= this.ring.shift().buf.length;
    if (this.onData) this.onData(this, e);
    this.wake();
  }
  /** Sending lately: data within a segment's length (plus a little) of now. */
  healthy() {
    if (this.state !== 'live' || !this.lastData) return false;
    return Date.now() - this.lastData < (this.via === 'hls' && this.target ? this.target * 1000 + 5000 : 5000);
  }
  silentMs() { return this.via === 'hls' && this.target ? (this.target + 6) * 1000 : 6000; }
  /** This connection's data as one buffer (from entry `first`). recentMs: only the last that many ms of it: the matching compares
   *  25 s of what the viewer got, and copying all 45 s for each of up to six tries made hundreds of MB of copies per join. */
  epochBytes(recentMs = 0) {
    const now = Date.now(), e = this.ring.filter((x) => x.epoch === this.epoch && (!recentMs || now - x.t <= recentMs));
    return { first: e.length ? e[0].n : this.n, buf: Buffer.concat(e.map((x) => x.buf)) };
  }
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
    // One connection at a time: a second open() (the rescue and the player's reconnect both opened the same source once) aborts
    // the first, whose reader then stops touching this source (`ep`). The provider counted both, answered 509 (too many
    // connections) to every playlist after, and the first went on polling for minutes after the player had moved on.
    if (this.ac) this.ac.abort();
    const ep = ++this.epoch; this.state = 'connecting'; this.error = null; this.media = null; this.lag = 0; this.pushed = 0;
    const ac = this.ac = new AbortController();
    const mine = () => ep === this.epoch && !this.closed;
    if (!this.release) this.release = providers.hold(this.p);
    chanquality.cancelChecks();
    const tc = Date.now(), key = this.key;
    let resolveReady; const ready = new Promise((r) => { resolveReady = r; });
    const fail = (kind, reason, status) => {
      if (this.state === 'failed' || !mine()) { resolveReady(false); return; }
      this.state = 'failed'; this.error = { code: ['off', 'placeholder'].includes(kind) ? 504 : 502, reason, kind, id: this.id };
      if (!this.firstData) chanquality.failed(this.id, reason);
      livecopies.note(this.id, { kind, status });
      diag.log('live.fail', { key, kind, status, reason: String(reason || '').slice(0, 160), role: this.role, provider: this.p + 1 });
      // (no answer at all may as well be this computer's internet: the provider is only blamed once another one plays, see connect())
      if (this.role === 'active' && kind !== 'network' && (!['off', 'placeholder'].includes(kind) || this.firstData)) livehistory.incident(this.p, 'fail');
      ac.abort(); this.dropConnection(); resolveReady(false); this.wake();
    };
    // It answered, and then sent nothing. A playlist whose segments never come: the continuous stream next (at once, with no other
    // copy to go to), so a problem with a provider's HLS costs a slower start, never the channel.
    const nothing = () => {
      if (this.via !== 'hls' || !mine()) return fail('off', live.reasonFrom(''));
      live.hlsState.bad.set(key, Date.now()); diag.log('hls.fellback', { key, reason: 'no segments' });
      if (this.patience < 3) return fail('off', live.reasonFrom(''));
      resolveReady(this.open());
    };
    (async () => {
      let reader = null, silent = false, noHls = false;
      const hlsUrl = this.cfg.liveFormat === 'ts' ? '' : providers.liveUrl(this.cfg, this.id, 'm3u8');
      if (hlsUrl && live.hlsWorth(key)) {
        try { reader = await hls.open(hlsUrl, { signal: ac.signal, backlog: this.backlog, extra: this.extra, key, tries: this.patience, get: (u, signal) => lines.get(this.p, u, { signal }), onSegment: (d) => { if (mine()) this.noteMedia(d); } }); this.via = 'hls'; this.target = reader.target || 0; diag.log('live.connect', { key, ms: Date.now() - tc, via: 'hls', role: this.role }); if (mine()) livehistory.answered(this.p, Date.now() - tc); }
        catch (e) {
          if (!mine() || ac.signal.aborted) return resolveReady(false);
          diag.log('hls.unavailable', { key, status: e.status || null, error: String(e.message || e).slice(0, 100) });
          // every connection in use, or no answer at all: the continuous stream would get the same, and it says nothing about this
          // channel's HLS (an outage used to put every channel tried during it on the continuous stream for six hours)
          if (livecopies.LIMIT.has(e.status)) return fail('refused', live.reasonFrom(String(e.status)), e.status);
          if (!e.status && !e.notHls && (this.patience < 3 || !/timeout|aborted/i.test(`${e.name} ${e.message}`))) return fail('network', live.reasonFrom('fetch failed'));
          noHls = true;
        }
      }
      // a finished playlist is a placeholder clip, not the channel (it played, ended and was reconnected every 2 s, for good)
      if (!mine()) { if (reader) reader.cancel(); return resolveReady(false); }
      // (one that had been playing isn't: the provider closed it, now and then by mistake, and is back a minute later. It was called an
      // event that hadn't started, on a news channel)
      if (reader && reader.complete && livedLately(this.id)) { reader.cancel(); diag.log('live.closed', { key, role: this.role }); return fail('closed', CLOSED); }
      if (reader && reader.complete) { reader.cancel(); this.placeholder = true; diag.log('live.placeholder', { key, role: this.role, how: 'finished playlist' }); return fail('placeholder', PLACEHOLDER); }
      if (!reader) {
        this.via = 'ts'; this.target = 0;
        let resp;
        for (let attempt = 0; ; attempt++) {
          const timer = setTimeout(() => { silent = true; ac.abort(); }, this.firstByteMs());
          try { resp = await fetch(providers.liveUrl(this.cfg, this.id), { signal: ac.signal, headers: { 'user-agent': PROVIDER_UA } }); clearTimeout(timer); diag.log('live.connect', { key, ms: Date.now() - tc, status: resp.status, attempt, via: 'ts', role: this.role }); }
          catch (e) { clearTimeout(timer); if (!this.closed) fail(silent ? 'off' : 'network', live.reasonFrom(silent ? '' : 'fetch failed')); return; }
          if (resp.ok || attempt >= this.patience || this.closed || resp.status === 404) break;
          resp.body && resp.body.cancel().catch(() => {});
          await sleep(1500 * (attempt + 1));
          if (!mine()) return resolveReady(false);
        }
        if (!resp.ok) return fail(livecopies.kindOf(resp.status), live.reasonFrom(String(resp.status)), resp.status);
        reader = resp.body.getReader();
      }
      // first data within the deadline, or the channel is off air
      let got = false;
      try {
        for (;;) {
          const r = got ? await reader.read() : await Promise.race([reader.read(), sleep(this.firstByteMs()).then(() => ({ timeout: true }))]);
          if (r.timeout) return nothing();
          if (r.done) break;
          if (!mine()) { try { reader.cancel(); } catch { /* gone */ } return resolveReady(false); }
          if (!got) {
            got = true; this.state = 'live'; livecopies.note(this.id, null); resolveReady(true);
            // (the continuous stream works where the playlist didn't: remembered. A channel that is gone altogether proves nothing about HLS)
            if (noHls) { live.hlsState.bad.set(key, Date.now()); if (!live.hlsState.worked) live.hlsState.failedChannels++; }
          }
          this.push(Buffer.from(r.value), r.mt);
        }
      } catch { /* dropped */ }
      if (!mine()) return resolveReady(false);
      if (!got) return nothing();
      if (this.via === 'hls') live.noteHlsEnd(key, Date.now() - tc);
      // ended within seconds of connecting, again and again: a short clip on a loop (a placeholder), not a live channel
      this.quickEnds = Date.now() - tc < 15000 ? (this.quickEnds || 0) + 1 : 0;
      if (!this.quickEnds) { livedAt.delete(this.id); livedAt.set(this.id, Date.now()); if (livedAt.size > 200) livedAt.delete(livedAt.keys().next().value); }
      if (this.quickEnds >= 3) { this.placeholder = true; diag.log('live.placeholder', { key, role: this.role, how: 'keeps ending', times: this.quickEnds }); }
      this.state = 'ended'; this.dropConnection();
      diag.log('live.source.ended', { key, role: this.role, via: this.via, secs: Math.round((Date.now() - tc) / 1000) });
      this.wake();
    })().catch((e) => fail('stopped', live.reasonFrom(String(e.message || e))));
    return ready;
  }
  /** How long the channel may stay silent before it's called off air (less with other copies waiting to be asked). */
  firstByteMs() { return this.patience < 3 ? Math.min(7000, live.FIRST_BYTE_MS()) : live.FIRST_BYTE_MS(); }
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
      // Probe only the prefix, even if this source has a full 150 MB standby ring.
      const pieces = [];
      let size = 0;
      for (const { buf, epoch } of this.ring) {
        if (epoch !== this.epoch) continue;
        pieces.push(buf);
        size += buf.length;
        if (size >= 4_000_000) break;
      }
      if (size >= 1_200_000 || (Date.now() - t0 >= 3500 && size >= 64_000) || Date.now() - t0 >= 12_000 || this.state !== 'live') {
        const info = await live.probeBuffer(Buffer.concat(pieces, Math.min(size, 4_000_000)));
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
  constructor(sid, cfg, id, { alts = [], backlog = 0, delayMs = 0, maxH = 1080, maxFps = 0, vsr = '', vsrSkip = [], reencode = false } = {}) {
    this.sid = sid; this.cfg = cfg; this.primary = Number(id); this.alts = alts.filter((x) => x !== this.primary);
    // a channel that has stalled again and again this week starts further behind live (lib/livehistory.js)
    this.extra = livehistory.cushion(this.primary);
    this.opts = { backlog, delayMs, maxH, maxFps, vsr, vsrSkip, reencode };   // vsr: '' | 'ultra' | 'streaming' (RTX Video Super Resolution, lib/vsr.js)
    this.active = null; this.standby = null; this.pipe = null; this.lastPipe = null; this.switchNote = null;
    this.bad = new Map();            // channel id -> until when it's passed over here (SHUN_MS)
    // which copies carry the broadcast being watched (compared by sound while both play): channel id -> group (true: the one the
    // viewer started on). `lines` keeps the latest check per standby: { vs, at, same, delta } (delta: how much later the standby
    // receives the same moment, ms, used to join by the clock more precisely when the sound can't be matched at the switch)
    this.group = new Map([[this.primary, true]]); this.lines = new Map(); this.differs = new Map(); this.lining = false;
    this.slowAt = 0; this.rotatedAt = 0; this.switchedAt = 0;
    // lip-sync between copies: av = standby id -> { vs, rel, at } (how much later its sound sits against its picture than the active's,
    // s; align.avOffset), autoDelay = channel id -> ms, set at a switch so the sound keeps its place against the picture
    this.av = new Map(); this.autoDelay = new Map();
    this.leftFor = new Map();        // channel id -> when playing moved off it because it was in trouble (not "better" back onto it)
    this.upgrades = 0; this.upgradeTried = 0; this.detachedAt = 0; this.closed = false; this.standbyAt = 0;
    this.dryFrom = 0;                // when playing last had nothing it was allowed to move to (0: it has been receiving since)
    this.tape = livetape.open(cfg, [this.primary, ...this.alts]);   // null: rewinding is off, or there's no room for it
    this.seedLineups();
    this.timer = setInterval(() => this.tick().catch(() => {}), 1000);
  }
  /** A connection to one of the copies. What the one being watched sends goes on the tape too (lib/livetape.js). */
  source(id, role = 'active') {
    const s = new Source(this.cfg, id, { backlog: this.opts.backlog, extra: this.extra, role });
    s.onData = (src, e) => { if (src === this.active && this.tape && !this.closed) { this.tape.add(src, e); if (this.tape.failed) this.tape = null; } };
    return s;
  }
  /** What earlier tunes found by sound about these copies (the last 3 hours). */
  seedLineups() {
    const now = Date.now(), known = [...pairs.entries()].filter(([, v]) => now - v.at < PAIR_MS).map(([k, v]) => [...k.split('|').map(Number), v.same]);
    for (let changed = true; changed;) {
      changed = false;
      for (const [x, y, same] of known) if (this.group.has(x) !== this.group.has(y)) { this.lineUp(x, y, same); changed = true; }
    }
  }
  /** The same channel as the one chosen (or the one playing) on the other provider, by its name: long names only ("…Raptors vs
   *  Golden State Warriors @ Dec 18 7:00 PM :NBA 03"), not "Indiana Pacers" or "ESPN", which can carry another feed. */
  twin(id) {
    const k = providers.nameKey(providers.nameOf(id));
    if (k.split(' ').length < 4) return false;
    return [this.primary, this.active && this.active.id].some((x) => x != null && x !== id && providers.nameKey(providers.nameOf(x)) === k);
  }
  /** May playing move to copy `id` on its own? To one found by sound to carry the broadcast the viewer chose (or the one playing), or
   *  the same channel on the other provider; after a minute with nothing else to play, to anything. Moves onto a backup that was
   *  another channel or another game altogether happened three times on Dec 18: two not yet compared, one known to differ. */
  canTake(id, now = Date.now()) {
    if (id === this.primary || this.group.get(id) === true || this.sameAsActive(id) === true) return true;   // (group true: the chosen one's)
    if (this.sameAsActive(id) == null && this.twin(id)) return true;
    return !!this.dryFrom && now - this.dryFrom > DRY_MS;
  }
  /** Nothing allowed to move to right now: noted (once per outage) and counted towards DRY_MS. */
  hold(a, why) {
    const sb = this.standby;
    if (!this.dryFrom) { this.dryFrom = Date.now(); diag.log('live.hold', { key: a.key, why, standby: sb ? sb.key : null, same: sb ? this.sameAsActive(sb.id) : null, name: sb ? providers.nameOf(sb.id).slice(0, 80) : '' }); }
  }
  shun(id, why) { if (SHUN_MS[why]) this.bad.set(id, Math.max(this.bad.get(id) || 0, Date.now() + SHUN_MS[why])); }
  shunned(id) { return (this.bad.get(id) || 0) > Date.now(); }
  /** Does channel `id` carry the same broadcast as what's playing? true / false / null (not known). */
  sameAsActive(id) { return this.active ? this.sameAs(id, this.active.id) : null; }
  sameAs(x, y) { return this.group.has(x) && this.group.has(y) ? this.group.get(x) === this.group.get(y) : null; }
  /** Record that x and y carry the same broadcast (or not). */
  lineUp(x, y, same) {
    if (x !== y) { pairs.set(x < y ? `${x}|${y}` : `${y}|${x}`, { same, at: Date.now() }); if (pairs.size > 500) pairs.delete(pairs.keys().next().value); }
    if (this.group.has(y)) this.group.set(x, same ? this.group.get(y) : !this.group.get(y));
    else if (this.group.has(x)) this.group.set(y, same ? this.group.get(x) : !this.group.get(x));
    else { this.group.set(y, true); this.group.set(x, same); }
  }
  close() {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    if (this.pipe) this.pipe.kill();
    for (const s of [this.active, this.standby]) if (s) s.close();
    if (this.tape) this.tape.close();
    sessions.delete(this.sid);
    const busy = new Set([...sessions.values()].flatMap((x) => [x.active, x.standby]).filter(Boolean).map((x) => x.p));
    for (const p of providers.list(this.cfg)) if (!busy.has(p.idx)) lines.letGo(p.idx);
  }
  status() {
    const a = this.active, s = this.standby;
    const offline = require('./offline'), recs = new Set([...offline.active.values()].filter((x) => x.kind === 'rec' && x.channelId != null).map((x) => providers.providerOf(x.channelId)));
    const recording = providers.list(this.cfg).filter((p) => recs.has(p.idx)).map((p) => p.label);
    return { provider: a ? a.label : '', providerIdx: a ? a.p : 0, channel: a ? a.id : this.primary, via: a ? a.via : '', recording,
      standby: s ? { label: s.label, channel: s.id, state: s.healthy() ? 'ready' : s.state, same: this.sameAsActive(s.id) } : null, providers: providers.list(this.cfg).length,
      tape: this.tape && this.tape.start != null ? { start: Math.round(this.tape.start), end: Math.round(this.tape.end) } : null,   // how far back it goes, and up to when
      lag: a ? a.lag : 0, cushion: this.extra, audioDelay: a ? this.effectiveDelay(a.id) : 0, audioDelayAuto: !!a && !livehistory.hasAudioDelay(a.id) && this.autoDelay.has(a.id) };
  }

  /** Quiet, but the player still has plenty to play (it reports its buffer): one more segment's time, for one that is only late (six
   *  switches in five minutes once, each at 17-18 s of quiet with 24-27 s still buffered). Not longer, and not below 20 s left: a
   *  switch is seamless and cheap, and one made with a good cushion left rides out a hiccup on the other copy too. Whether waiting
   *  pays is logged (live.quiet.resumed / live.quiet.gaveup), to tune it from what the providers actually do. */
  holdQuiet(a, now) {
    const left = this.playerBuffer(), seg = (a.lastSegDur || a.target || 6) * 1000;
    if (!(left != null && left > 20 && now - a.lastData < a.silentMs() + seg)) return false;
    if (!a.heldSince) { a.heldSince = now; diag.log('live.quiet.wait', { key: a.key, secs: Math.round((now - a.lastData) / 1000), buffered: Math.round(left) }); }
    return true;
  }
  /** The player says how much it has buffered (with each status poll, every 8 s). */
  noteBuffer(s) {
    if (!(s >= 0)) return;
    const p = this.pipe, a = this.active;
    if (this.past) { this.buffered = null; return; }   // (watching the tape: what's in hand there says nothing about the connection)
    this.buffered = { s, at: Date.now(), src: a, epoch: a && a.epoch, sent: p && p.src === a && p.epoch === a.epoch ? p.sentTo : null };
  }
  /** What it has left now (s): what it said, less the time since, plus what was on its way to it then or has arrived since. (Without
   *  that it came out 14 to 23 s too low: a segment is 11 s, and enlarging takes most of one to get through. Four moves to the other
   *  provider in one evening were made for a player "about to run dry" that had 21 to 37 s in hand.) */
  playerBuffer() {
    const b = this.buffered;
    if (!b || Date.now() - b.at > 70000) return null;
    const a = b.src, rate = a && a === this.active && a.epoch === b.epoch && b.sent != null && a.rate ? a.rate() : null;
    return Math.max(0, b.s - (Date.now() - b.at) / 1000 + (rate ? Math.max(0, a.pushed - b.sent) / rate : 0));
  }
  /** The audio delay a channel plays with: the viewer's for it, else the one a switch worked out, else none. */
  effectiveDelay(id) { return livehistory.hasAudioDelay(id) ? livehistory.audioDelay(id) : (this.autoDelay.get(id) || 0); }
  /** The viewer moved the sound on the channel playing (null: back to automatic): applied by rejoining on the same connection. */
  setAudioDelay(ms) {
    const a = this.active; if (!a) return null;
    livehistory.setAudioDelay(a.id, ms);
    diag.log('live.audiodelay', { key: a.key, ms: ms == null ? 'automatic' : livehistory.audioDelay(a.id), now: this.effectiveDelay(a.id) });
    if (this.pipe) this.pipe.finish();
    return this.effectiveDelay(a.id);
  }
  /** How much later `next` carries its sound against its picture than `old` (s), when measured lately. */
  relOf(next, old) {
    const n = this.av.get(next), o = this.av.get(old), fresh = (x) => x && Date.now() - x.at < 15 * 60000;
    if (fresh(n) && n.vs === old) return n.rel;
    if (fresh(o) && o.vs === next) return -o.rel;
    return null;
  }
  /** The player asks for (more of) this tune's stream. */
  async serve(res, req = {}) {
    // (req.from: a moment on the tape to go to; req.carry: the viewer is in the past and wants what comes next there; req.live: back to live)
    // Track disconnects before awaiting provider startup, probing or audio alignment.
    // A late close from the previous response must never expire its replacement.
    this.response = res;
    this.detachedAt = 0;
    res.once('close', () => {
      if (this.response === res) { this.response = null; this.detachedAt = Date.now(); }
    });
    if (this.pipe) { this.pipe.kill(); this.pipe = null; }
    if (this.tape && (req.from != null || req.carry)) {
      const at = req.from != null ? this.tape.find(req.from) : await this.carryOn(req.ahead);
      if (this.closed || this.response !== res) return res.destroy();
      if (at) {
        if (!this.active) this.startSource().catch(() => {});   // (a new tune that starts in the past: the channel itself is opened meanwhile)
        return this.startPipe(res, at.run, at, null);
      }
    }
    if (this.past || req.from != null) { this.past = false; this.switchNote = null; this.quick = 0; req.live = true; }
    // first request: connect the channel the player picked
    if (!this.active) {
      const start = await this.pickStart();
      if (this.closed || this.response !== res) return res.destroy();
      if (start !== this.primary) diag.log('live.avoid', { key: `live:${this.primary}`, using: `live:${start}`, why: (livecopies.failing(this.primary) || {}).kind || 'recording' });
      this.active = this.source(start);
      const ok = await this.connect();
      if (this.closed) return res.destroy();
      if (!ok) return this.refuse(res, this.error);
      return this.startPipe(res, this.active, { n: this.active.epochStart, off: 0, overlap: 0 });
    }
    // a later request: the player carrying on after a response ended (a switch, the provider dropping the connection, a hiccup)
    let src = this.active;
    if (!src.healthy() && src.state !== 'connecting') {
      // a backup still connecting is worth a few seconds' wait when this one is only showing a placeholder
      if (src.placeholder && this.standby && this.standby.state === 'connecting') { const t0 = Date.now(); while (this.standby && this.standby.state === 'connecting' && Date.now() - t0 < 8000) await this.standby.wait(1000); }
      // (receiving now, not only lately: one going quiet with it would just stop too; reconnecting this one is the better bet then)
      // (only onto a copy known to carry this broadcast: else this one is reconnected, and the standby waits for DRY_MS)
      if (this.standby && (this.standby.fresh() || (src.placeholder && this.standby.healthy())) && (src.placeholder || this.canTake(this.standby.id))) this.promote(src.placeholder ? 'placeholder' : 'ended');
      // only a placeholder here, and nothing else ready: say so (the player moves on to the game's next feed)
      else {
        if (this.standby && this.standby.fresh()) this.hold(src, 'standby not known to carry this broadcast');
        diag.log('live.reopen', { key: src.key, was: src.state });
        if (!(await this.connect(req.ahead))) return this.closed ? res.destroy() : this.refuse(res, this.error);
      }
      src = this.active;
    }
    if (this.revert) {
      this.revert = false;
      if (this.standby && this.standby.fresh()) { diag.log('live.revert', { from: `live:${src.id}`, to: `live:${this.standby.id}` }); this.promote('revert'); src = this.active; this.quick = 0; }
    }
    if (src.state === 'connecting') await src.wait(live.FIRST_BYTE_MS());
    // Two responses in a row that died within 3 s of their first byte (the Dec 13 storms: 1 s and 5.5 MB each, over and over):
    // joining this connection again only repeats it. A fresh connection to the provider, from its start, is what recovered.
    if (this.quick >= 2 && src.state === 'live') {
      diag.log('live.fresh', { key: src.key, quick: this.quick });
      this.quick = 0;
      const ok = await this.connect(req.ahead);
      if (this.closed) return res.destroy();
      if (!ok) return this.refuse(res, this.error);
      if (this.active === src) return this.startPipe(res, src, { n: src.epochStart, off: 0, overlap: 0, how: 'fresh' });
      src = this.active;   // (another copy took over: joined onto like any switch)
    }
    const at = (req.live && this.liveEdge(src)) || await this.joinAt(src, req.ahead);
    if (this.closed) return res.destroy();
    return this.startPipe(res, src, at);
  }
  /** The channel's connection for a tune that starts on the tape. */
  async startSource() {
    const start = await this.pickStart();
    if (this.closed || this.active) return;
    this.active = this.source(start); this.switchNote = null;
    await this.connect();
  }
  /** Back to live: from a cushion before the newest of what the connection sent (the player starts further on if that's more than it wants). */
  liveEdge(src) {
    const r = src.ring.filter((x) => x.epoch === src.epoch); if (!r.length || src.state !== 'live') return null;
    const back = Math.max(this.opts.backlog, src.via === 'hls' && src.target ? src.target * 2 + 4 : 0) + this.extra, run = this.tape && this.tape.runOf(src, src.epoch, src.pushed);
    if (run && run.t1 != null) { const pos = run.posAt(run.t1 - back * 1000), e = r.find((x) => x.end > pos) || r[0]; return { n: e.n, off: Math.max(0, pos - (e.end - e.buf.length)), overlap: 0, how: 'live' }; }
    const e = r.find((x) => x.mt >= r[r.length - 1].mt - back * 1000) || r[0];
    return { n: e.n, off: 0, overlap: 0, how: 'live' };
  }
  /** The viewer is in the past and the response ended: what comes next on the tape. The same connection goes on at the next byte; at
   *  its end the next one is joined where its sound matches what the viewer got last, else at the moment that comes next. */
  async carryOn(ahead) {
    const prev = this.lastPipe, tape = this.tape; if (!prev || !prev.firstAt) return null;
    const run = prev.run || (prev.sentTo != null ? tape.runOf(prev.src, prev.epoch, prev.sentTo) : null), t = prev.lastMt;
    if (run && tape.runs.includes(run) && prev.sentTo != null && (prev.sentTo < run.end || !run.over)) return { run, pos: prev.sentTo, how: 'continue' };
    let next = run && tape.runs.includes(run) ? tape.after(run) : null;
    if (!next && run === tape.runs[tape.runs.length - 1]) {   // (nothing after it yet: the channel is being reconnected)
      const t0 = Date.now();
      while (!this.closed && !next && Date.now() - t0 < 20000) { await sleep(300); next = tape.after(run); }
    }
    if (!next) return t != null ? tape.find(t) : null;
    const tail = prev.tailBytes(), wait = Date.now();
    while (next.t1 != null && !next.over && next.t1 < (t || 0) && Date.now() - wait < Math.min(15000, Math.max(1500, (ahead - 4) * 1000 || 0))) await next.wait(500);
    if (tail && tail.length > 200_000) {
      const buf = await next.read(next.start, 40e6), t0 = Date.now(), j = buf && buf.length > 400_000 ? await align.joinPoint(tail, buf).catch(() => null) : null;
      if (j && j.aheadBy >= 0.5) { diag.log('live.join', { key: next.key, how: 'sound', tape: true, overlap: j.overlap, score: j.score, ms: Date.now() - t0 }); return { run: next, pos: next.start + j.pos, overlap: j.overlap, how: 'sound' }; }
    }
    diag.log('live.join', { key: next.key, how: 'clock', tape: true });
    return { run: next, pos: t != null && next.t0 != null && next.t0 < t ? next.posAt(t) : next.start, how: 'clock' };
  }
  /** The copy playing has been quiet for a segment and 2 s, the player's cushion is getting short, and the standby is receiving
   *  the same broadcast now: move to it while there's still picture in hand. Waiting for the full silence (a segment and 6 s) left
   *  2-5 s on Dec 14, and the switch then needed 8-16 s: a freeze every time. With plenty buffered, waiting is still better (the
   *  copy usually comes back). */
  earlySwitch(a, now) {
    const sb = this.standby, buf = this.playerBuffer(), quiet = now - a.lastData;
    const after = a.via === 'hls' && a.target ? (a.target + 2) * 1000 : 4000;
    if (!sb || !sb.fresh() || quiet < after || buf == null || buf >= 15 || now - this.switchedAt < 30000 || !this.canTake(sb.id)) return false;
    diag.log('live.early', { key: a.key, quietS: Math.round(quiet / 1000), buffered: Math.round(buf), said: Math.round(this.buffered.s), saidS: Math.round((now - this.buffered.at) / 1000), standby: sb.key });
    livehistory.incident(a.p, 'silent');
    return this.switchTo('silent');
  }
  /** A response ended: one that lasted under 3 s after its first byte counts towards a fresh start (serve). */
  pipeEnded(p) {
    if (!p.firstAt || p.run) return;
    const life = Date.now() - p.firstAt;
    this.quick = life < 3000 ? (this.quick || 0) + 1 : 0;
    if (life >= 3000) return;
    // (a join failing, not the provider: it doesn't count against the provider's record)
    diag.log('live.short', { key: p.src.key, ms: life, how: p.how || '' });
    // the first response after a switch died at once, and the copy it left is still standing by and receiving: go back to it
    // (the next request joins the known-good one, rather than the one that just failed)
    const sb = this.standby;
    if (p.src === this.active && this.switchedAt && Date.now() - this.switchedAt < 20000 && sb && sb.id === this.leftId && sb.fresh()) this.revert = true;
  }
  refuse(res, err) {
    const { code = 502, reason = 'Couldn’t play this channel.', kind = 'stopped', id, down, retry } = err || {};
    // kind: what the player can do about it (lib/livecopies.js); channel: the copy it's about; down: one copy on each provider that
    // doesn't answer at all; retry: tune again at once (e.g. without RTX Video Super Resolution after it failed to start)
    if (!res.headersSent) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: reason, kind, ...(id ? { channel: id } : {}), ...(down && down.length ? { down } : {}), ...(retry ? { retry: true } : {}) })); } else res.end();
  }

  /**
   * Connect what's to play. A copy that can't be had gives way to the next, each asked once, until one sends (true) or none is left
   * (false, with this.error: the reason worth telling). When all it came to was refusals, they're asked once more: that is mostly the
   * provider still counting the channel watched a moment ago.
   * @param ahead  the seconds of picture the player still has. A channel the provider closed is often back within the minute: with
   *               plenty in hand the player asks again (public/msefeed.js) rather than moving off it at once.
   */
  connect(ahead = 0) {   // (one at a time: the player asking, and the tick reopening it for the tape)
    if (!this.connecting) this.connecting = this.connectOne(ahead).finally(() => { this.connecting = null; });
    return this.connecting;
  }
  async connectOne(ahead) {
    const tried = new Map();   // channel id -> how it failed
    let again = false;
    this.error = null;
    for (;;) {
      const src = this.active;
      src.patience = again || !(await this.nextCopies(src, tried)).length ? 3 : 1;
      if (again) src.patience = 2;
      if (await src.open()) {
        for (const e of tried.values()) if (e.kind === 'network' && providers.providerOf(e.id) !== src.p) livehistory.incident(providers.providerOf(e.id), 'fail');
        return true;
      }
      if (this.closed) return false;
      tried.set(src.id, src.error || { kind: 'stopped', id: src.id, code: 502, reason: live.reasonFrom('') });
      const errors = [...tried.values()], e = tried.get(src.id);
      let next = e.kind === 'closed' && ahead > 8 ? undefined : (await this.nextCopies(src, tried))[0];
      if (this.closed) return false;
      if (next == null && !again && errors.length > 1 && errors.every((x) => x.kind === 'refused')) { again = true; tried.clear(); next = errors[0].id; }
      if (next == null) {
        const down = errors.filter((x) => x.kind === 'network').map((x) => x.id);
        this.error = { ...livecopies.worst(errors), down: down.filter((id, i) => down.findIndex((x) => providers.providerOf(x) === providers.providerOf(id)) === i) };
        return false;
      }
      const sb = this.standby;
      diag.log('live.failover', { from: `live:${src.id}`, to: `live:${next}`, why: e.kind, standby: !!sb && sb.id === next, played: !!(this.lastPipe && this.lastPipe.firstAt), same: this.sameAs(next, src.id), otherProvider: providers.providerOf(next) !== src.p });
      if (sb && sb.id === next && sb.fresh()) { this.promote(e.kind); return true; }
      if (sb && (sb.id === next || sb.p === providers.providerOf(next))) { sb.close(); this.standby = null; }   // (its connection is wanted)
      src.close(); this.shun(src.id, e.kind === 'placeholder' ? 'placeholder' : 'failed');
      this.active = this.source(next);
      this.switchedAt = Date.now(); this.leftId = src.id;
      // (said only when a picture was lost: a copy that never started is nobody's business)
      if (this.lastPipe && this.lastPipe.firstAt) this.switchNote = { reason: e.kind, from: this.lastPipe.src.label, to: this.active.label };
    }
  }
  /** The copies to go to when `from` can't be had, best first: one standing by and receiving, then what's known to carry the same
   *  broadcast, then the other provider's; those that failed lately after the rest, one known to carry something else last of all. */
  async nextCopies(from, tried) {
    const busy = await this.recordingLoad(), rooms = new Map();
    const room = async (p) => {   // (this tune's own connections are free to take: nothing is playing)
      if (!rooms.has(p)) { const ours = [this.active, this.standby].filter((s) => s && s.p === p && s.release).length; rooms.set(p, (await providers.maxConnections(this.cfg, p)) - (busy.get(p) || 0) - providers.holding(p) + ours); }
      return rooms.get(p);
    };
    const out = [];
    for (const [i, id] of [this.primary, ...this.alts].entries()) {
      if (id === from.id || tried.has(id) || !providers.forId(this.cfg, id) || out.some((x) => x.id === id) || chanquality.placeholderSince(id, 600000)) continue;
      const p = providers.providerOf(id), ready = !!this.standby && this.standby.id === id && this.standby.fresh();
      if (!ready && (await room(p)) < 1) continue;
      const same = this.sameAs(id, this.primary) ?? this.sameAs(id, from.id);
      out.push({ id, k: [same === false, !ready && !!livecopies.failing(id), !ready, same !== true, p === from.p, i].map(Number) });
    }
    return out.sort((a, b) => { const j = a.k.findIndex((x, n) => x !== b.k[n]); return j < 0 ? 0 : a.k[j] - b.k[j]; }).map((x) => x.id);
  }

  /** Where in `src` the next response should start: lined up by sound with what the player got last, else by the clock. */
  async joinAt(src, ahead) {
    const prev = this.lastPipe;
    // never search longer than the player's cushion lasts (it said how much it has left): a search waiting for a standby that had
    // stopped too took 8.7 s while the cushion went from 11 s to under 1
    const budget = ahead > 0 ? Math.max(1500, (ahead - 5) * 1000) : 20000;
    const tail = prev && prev.tailBytes();
    if (!tail || tail.length < 200_000) return { n: src.epochStart, off: 0, overlap: 0, how: 'start' };
    const t0 = Date.now();
    let alignMs = 0, tries = 0;
    // known to carry a different broadcast: searching would only cost seconds of the player's cushion (7.7 s once)
    const known = prev.src !== src ? this.sameAs(src.id, prev.src.id) : null;
    for (; tries < 6 && !this.closed && known !== false && Date.now() - t0 < budget; tries++) {
      const { first, buf } = src.epochBytes(JOIN_MS);
      const ta = Date.now();
      const j = buf.length > 400_000 ? await align.joinPoint(tail, buf).catch(() => null) : null;
      alignMs += Date.now() - ta;
      if (j && j.aheadBy >= 0.5) {
        const at = src.locate(first, j.pos);
        if (prev.src !== src) this.lineUp(src.id, prev.src.id, true);
        diag.log('live.join', { key: src.key, how: 'sound', overlap: j.overlap, score: j.score, aheadBy: j.aheadBy, ms: Date.now() - t0, alignMs, tries, tailMB: Math.round(tail.length / 1e5) / 10, mb: Math.round(buf.length / 1e5) / 10, sameSource: prev.src === src });
        return { ...at, overlap: j.overlap, how: 'sound' };
      }
      // the new source hasn't reached where the old one left off yet (it runs further behind live): wait for it to
      // (only while it's receiving: one that has stopped never gets there)
      const left = budget - (Date.now() - t0);
      if (j && left > 500 && src.fresh()) { await src.wait(Math.min(5000, left, (0.6 - j.aheadBy) * 1000 + 500)); continue; }
      if (!j && tries < 1 && src.state === 'live' && buf.length < 2_000_000 && left > 3000) { await src.wait(3000); continue; }   // too little yet
      break;
    }
    // No match: the same connection carries on from the byte after the last one sent; another source joins by the clock.
    if (prev.src === src && prev.epoch === src.epoch && prev.cursor.n >= src.base) {
      diag.log('live.join', { key: src.key, how: 'continue', ms: Date.now() - t0 });
      return { ...prev.cursor, overlap: 0, how: 'continue' };
    }
    // by the clock: what arrived when the last of the old one was sent, shifted by how much later this copy gets the same moment
    // when the background check measured it (the same broadcast, lately)
    const ln = this.lines.get(src.id), shift = ln && ln.same && ln.vs === prev.src.id && Date.now() - ln.at < 180000 && Number.isFinite(ln.delta) ? ln.delta : 0;
    // (by when each piece was broadcast, not when it arrived: a reconnected copy's first 30 s arrive in one burst, and joining by
    // arrival started at the burst's beginning, replaying 10-20 s the viewer had seen, again at every reconnect)
    const lastMt = (prev.lastMt != null ? prev.lastMt : prev.lastSentAt || Date.now()) + shift;
    const mine = (x) => x.epoch === src.epoch;
    // the copy hasn't reached that moment yet (it runs further behind): wait for it while the player's cushion allows, rather than
    // start it earlier and repeat
    for (;;) {
      const newest = src.ring.filter(mine).slice(-1)[0];
      const left = budget - (Date.now() - t0);
      if (!newest || newest.mt >= lastMt - 500 || left < 1000 || !src.fresh() || this.closed) break;
      await src.wait(Math.min(left - 500, lastMt - newest.mt + 500, 5000));
    }
    const e = src.ring.find((x) => mine(x) && x.mt >= lastMt - 500) || src.ring.filter(mine).slice(-1)[0];
    diag.log('live.join', { key: src.key, how: 'clock', ms: Date.now() - t0, ...(known === false ? { known: 'different broadcast' } : {}), ...(shift ? { shiftMs: Math.round(shift) } : {}),
      ...(e ? { gapS: Math.round((e.mt - lastMt) / 100) / 10 } : {}) });
    return { n: e ? e.n : src.n, off: 0, overlap: 0, how: 'clock' };
  }

  startPipe(res, src, at, carried) {
    if (this.closed || res.destroyed || this.response !== res) return res.destroy();
    const note = carried !== undefined ? carried : this.switchNote; this.switchNote = null;
    this.past = !!at.run;
    this.pipe = new Pipe(this, res, src, at, note);
    this.lastPipe = this.pipe;
  }

  /** Make the standby the active source. keepOld: the old one still works (a better picture, or the viewer's choice): it stays
   *  connected as the new standby. */
  promote(reason, keepOld = false) {
    const old = this.active, next = this.standby;
    this.active = next; this.active.role = 'active'; this.standby = null; this.switchedAt = Date.now(); this.leftId = old.id;
    if (['stalls', 'slow', 'silent', 'ended', 'failed', 'placeholder'].includes(reason)) this.leftFor.set(old.id, Date.now());
    if (keepOld && old.healthy()) { old.role = 'standby'; this.standby = old; }
    else { old.close(); this.shun(old.id, reason === 'ended' && old.state === 'failed' ? 'failed' : reason); }   // (moved off for a recording: nothing wrong with it)
    this.standbyAt = Date.now() - 6000;   // a new standby in ~2 s (tick), not 8
    this.carrySync(old, next);
    this.switchNote = { reason, from: old.label, to: next.label };
    diag.log('live.switch', { reason, from: `live:${old.id}`, to: `live:${next.id}`, fromProvider: old.p + 1, toProvider: next.p + 1, oldWas: old.state, same: this.sameAs(next.id, old.id), name: providers.nameOf(next.id).slice(0, 80) });
  }
  /** Switch now (ending the response; the player asks again and is joined onto the new source). */
  switchTo(reason, keepOld) {
    if (!this.standby || !this.standby.healthy()) return false;
    if (reason === 'stalls') livehistory.incident(this.active.p, 'stalls');
    this.promote(reason, keepOld);
    this.endPipe();
    return true;
  }
  /** The player is to ask again (and be joined onto what plays now). Not when the viewer is in the past: the tape goes on. */
  endPipe() { if (this.pipe && !this.past) this.pipe.finish(); }

  /** When a place in a connection's ring was broadcast (by the tape's reading of the stream's clock, else by its arrival). */
  timeOf(src, n, off = 0) {
    const e = src.ring && (src.ring.find((x) => x.n >= n) || src.ring[src.ring.length - 1]); if (!e) return null;
    const pos = e.end - e.buf.length + off, run = this.tape && this.tape.runOf(src, e.epoch, pos), t = run ? run.timeAt(pos) : null;
    return t != null ? t : e.mt;
  }
  /** Where to start: the channel asked for, unless a recording holds its provider's connections, or it couldn't be had a moment ago,
   *  and another copy is free. */
  async pickStart() {
    const busy = await this.recordingLoad();
    const room = async (p) => (await providers.maxConnections(this.cfg, p)) - (busy.get(p) || 0) - providers.holding(p);
    const ok = (await room(providers.providerOf(this.primary))) >= 1, failed = !!livecopies.failing(this.primary);
    if (ok && !failed) return this.primary;
    for (const id of this.alts) if (providers.forId(this.cfg, id) && (!failed || (!livecopies.failing(id) && this.sameAs(id, this.primary) !== false && !chanquality.placeholderSince(id, 600000))) && (await room(providers.providerOf(id))) >= 1) return id;
    return this.primary;
  }
  async recordingLoad() {
    const offline = require('./offline'), m = new Map();
    for (const a of offline.active.values()) if (a.kind === 'rec' && a.channelId != null) { const p = providers.providerOf(a.channelId); m.set(p, (m.get(p) || 0) + 1); }
    return m;
  }
  /** The best copy to keep ready: the player's alternatives in its order (then this channel again), on a provider with a
   *  connection to spare, the other provider first. */
  async pickStandby({ instead = null } = {}) {
    if (this.cfg.liveBackup === 'off') return null;
    const offline = require('./offline');
    const recs = [...offline.active.values()].filter((a) => a.kind === 'rec' && a.channelId != null).map((a) => providers.providerOf(a.channelId));
    // (replacing a standby: its connection is about to be free)
    const free = async (p) => (await providers.maxConnections(this.cfg, p)) - providers.holding(p) - recs.filter((x) => x === p).length + (instead && instead.p === p && instead.release ? 1 : 0);
    const configured = new Set(providers.list(this.cfg).map((p) => p.idx));
    // the same broadcast (or the same channel on the other provider) first, then unknown ones, then a different one
    const rank = (id) => (this.sameAsActive(id) === false ? 2 : this.canTake(id) ? 0 : 1);
    const cands = [...this.alts, this.primary].filter((id, i, a) => a.indexOf(id) === i && id !== this.active.id && configured.has(providers.providerOf(id)) && providers.providerOf(id) !== this.avoid
      && !(instead && (id === instead.id || rank(id) === 2))
      && (this.avoid != null || (!this.shunned(id) && !chanquality.failedRecently(id) && !chanquality.placeholderSince(id, 30 * 60000))))   // (making room for a recording: a copy that failed a minute ago is still worth a try)
      .map((id, i) => ({ id, i })).sort((x, y) => rank(x.id) - rank(y.id) || x.i - y.i).map((x) => x.id);
    // within each rank the other provider first (it covers an outage of this one); a copy playing can switch to beats one it can't
    const other = cands.filter((id) => providers.providerOf(id) !== this.active.p), same = cands.filter((id) => providers.providerOf(id) === this.active.p);
    const sameFree = same.length && (await free(this.active.p)) >= 1;
    for (const r of [0, 1, 2]) {
      for (const id of other) if (rank(id) === r && (await free(providers.providerOf(id))) >= 1) return id;
      if (sameFree) { const id = same.find((x) => rank(x) === r); if (id != null) return id; }
    }
    // the same channel on its own provider, on a plan with a connection to spare: covers a dropped connection, not an outage
    if (!same.length && (await free(this.active.p)) >= 1 && this.active.id === this.primary) return this.primary;
    return null;
  }
  async startStandby() {
    const id = await this.pickStandby();
    if (id == null || this.closed || this.standby) return;
    this.differs.delete(id);
    const s = this.standby = this.source(id, 'standby');
    const t0 = Date.now();
    const ok = await s.open();
    if (this.closed) { s.close(); return; }
    diag.log('live.standby', { key: s.key, name: providers.nameOf(id).slice(0, 80), ok, provider: s.p + 1, ms: Date.now() - t0, via: s.via, for: this.active ? `live:${this.active.id}` : '', error: ok ? undefined : String((s.error || {}).reason || '').slice(0, 80) });
    if (!ok && this.standby === s) { this.standby = null; this.shun(id, s.placeholder ? 'placeholder' : 'failed'); s.close(); this.standbyAt = Date.now() - 6000; }   // the next one in 2 s
    else if (ok) s.info().catch(() => {});   // measures its picture (for the "better picture" check) from its own data
  }

  async tick() {
    if (this.closed) return;
    const now = Date.now();
    if (this.detachedAt && now - this.detachedAt > 10000 && now > (this.keepUntil || 0)) { diag.log('live.session.end', { key: `live:${this.primary}`, why: 'player gone' }); return this.close(); }
    const a = this.active;
    if (!a || !(this.pipe || this.past || now < (this.keepUntil || 0)) || this.busy) return;
    this.busy = true;
    try {
      // the viewer is in the past (or paused), so nobody asks for the channel when its connection ends: it's opened again here, for the tape
      const alone = this.past || (now < (this.keepUntil || 0) && (!this.pipe || this.pipe.finishing));
      if (alone && ['ended', 'failed'].includes(a.state) && !(this.standby && this.standby.fresh() && this.canTake(this.standby.id))) {
        if (now < (this.reopenAt || 0)) return;
        this.reopens = now - (this.reopenAt || 0) < 60000 ? (this.reopens || 0) + 1 : 0; this.reopenAt = now + Math.min(30000, 3000 * 2 ** this.reopens);
        diag.log('live.reopen', { key: a.key, was: a.state, tape: true });
        await this.connect(); this.switchNote = null;
        return;
      }
      // the active source stopped sending, or ended: move to the standby if it's ready; else end the response, and the player's
      // next request reconnects this one (and joins on where it left off)
      if (a.state === 'live') livehistory.watched(a.p, 1000);
      if (this.dryFrom && a.state === 'live' && now - a.lastData < 1500) this.dryFrom = 0;
      if (a.state === 'live' && now - a.lastData > a.silentMs() && !this.holdQuiet(a, now)) {
        if (a.heldSince) { diag.log('live.quiet.gaveup', { key: a.key, quietS: Math.round((now - a.lastData) / 1000), heldS: Math.round((now - a.heldSince) / 1000), buffered: Math.round(this.playerBuffer() || 0) }); a.heldSince = 0; }
        const sb = this.standby, fresh = !!(sb && sb.fresh());
        diag.log('live.source.silent', { key: a.key, secs: Math.round((now - a.lastData) / 1000), via: a.via, standby: sb ? (fresh ? 'receiving' : sb.healthy() ? 'quiet too' : sb.state) : null });
        livehistory.incident(a.p, 'silent');
        if (fresh && this.canTake(sb.id)) this.switchTo('silent');
        else if (!(await this.rescue(a))) { if (fresh) this.hold(a, 'standby not known to carry this broadcast'); a.drop(); this.endPipe(); }
      } else if (a.state === 'live' && this.earlySwitch(a, now)) {
        // switched before the player's cushion ran low (earlySwitch)
      } else if ((a.state === 'ended' || a.state === 'failed') && (this.past || (this.pipe && !this.pipe.finishing))) {
        if (a.state === 'ended') livehistory.incident(a.p, 'silent');
        const sb = this.standby;
        if (!(sb && this.canTake(sb.id) && this.switchTo(a.state))) { if (sb) this.hold(a, 'standby not known to carry this broadcast'); this.endPipe(); }
      } else if (a.slow() && (now - this.slowAt > 90000 || (this.slowSoon && now - this.slowLook > 5000))) {
        // still sending, but slower than the broadcast plays: move to a standby that keeps up (the slow one stays as the standby).
        // A standby known to carry a different broadcast only once it's getting serious (the jump in the game is worth it then).
        // Only when it pays: the standby is receiving now and keeping up, isn't behind what the viewer has (when measured), and the
        // player's cushion is getting short (or the lag serious). A switch is a join, and joins are where streams died: 18 slow
        // switches started two of the four reconnect storms in the Dec 13 report, mostly at a lag of about 6 s with 20+ s buffered.
        const s = this.standby, ln = s && this.lines.get(s.id), buf = this.playerBuffer();
        const ahead = ln && ln.vs === a.id && now - ln.at < 180000 && Number.isFinite(ln.aheadBy) ? ln.aheadBy : null;
        const why = !s ? 'no standby' : !s.fresh() ? 'standby not receiving' : s.lag >= 2 ? `standby behind too (${s.lag} s)`
          : !this.canTake(s.id) ? (this.sameAsActive(s.id) === false ? 'standby is a different broadcast' : 'standby not compared yet')
          : ahead != null && ahead < 1 ? `standby not ahead (${ahead} s)`
          : buf != null && buf >= 15 && a.lag < 10 ? `player has ${Math.round(buf)} s buffered` : '';
        const ok = !why, first = now - this.slowAt > 90000;
        // (not worth moving for yet: looked at again every 5 s, as the player's cushion drains. It was 90 s, and ran out in between)
        this.slowLook = now; this.slowSoon = !ok && !!s;
        if (first || ok) this.slowAt = now;
        if (first || ok) diag.log('live.slow', { key: a.key, lag: a.lag, via: a.via, standby: s ? s.key : null, switching: ok, ...(why && s ? { why } : {}), ...(ahead != null ? { ahead } : {}) });
        if (first) livehistory.incident(a.p, 'slow');
        if (ok) this.switchTo('slow', true);
      }
      // keep a standby ready (not in the first seconds of a channel, and not straight after one failed)
      const s = this.standby;
      if (s && (s.state === 'ended' || s.state === 'failed' || (s.state === 'live' && now - s.lastData > s.silentMs() + 10000))) {
        diag.log('live.standby.lost', { key: s.key, state: s.state }); this.shun(s.id, s.state === 'failed' ? (s.placeholder ? 'placeholder' : 'failed') : 'lost'); s.close(); this.standby = null; this.standbyAt = now - 4000;
      }
      // how long the standby has been receiving steadily (keeping up): a copy left in trouble is only gone back to once it has for a while
      if (this.standby) { const sb2 = this.standby; if (sb2.fresh() && sb2.lag < 2) sb2.goodSince = sb2.goodSince || now; else sb2.goodSince = 0; }
      // compare the standby with what the viewer gets, in the background (its own pace: it decodes sound)
      if (this.standby && !this.lining) this.checkLineup().catch(() => {});
      if (!this.standby && a.firstData && now - a.firstData > 4000 && now - this.standbyAt > 8000) { this.standbyAt = now; this.startStandby().catch(() => {}); }
      // A clearly better picture on the standby (measured from its own data) that lines up with this one: moved to, seamlessly. That
      // includes going back to a better copy that was left in trouble (a switch to a 720p30 backup used to stick for the whole
      // tune), but only once it has been receiving steadily for 2 minutes, and at least 3 minutes after it was left: never straight
      // back (the player asked to leave a stalling 1080p feed for a 720p one once, and was moved straight back the same second).
      // A minute apart at most, four times a tune.
      const sb = this.standby, left = this.leftFor.get(sb ? sb.id : -1) || 0;
      const steady = sb && sb.goodSince ? now - sb.goodSince : 0;
      if (sb && this.pipe && !this.past && (this.upgrades || 0) < 4 && now - (this.upgradeTried || 0) > 60000 && now - this.switchedAt > 60000 && sb.healthy()
        && (left ? now - left > 3 * 60000 && steady > 120000 : steady > 20000)) {
        const qa = chanquality.get(a.id), qs = chanquality.get(sb.id);
        if (qa && qs && chanquality.points(qs) - chanquality.points(qa) >= 15 && this.sameAsActive(sb.id) !== false) {
          this.upgradeTried = now;
          const tail = this.pipe.tailBytes(), { buf } = sb.epochBytes(JOIN_MS);
          const j = tail && tail.length > 200_000 ? await align.joinPoint(tail, buf).catch(() => null) : null;
          diag.log('live.upgrade', { from: `live:${a.id}`, to: `live:${sb.id}`, from_q: chanquality.label(qa), to_q: chanquality.label(qs), lines_up: !!j, ...(left ? { back: true, steadyS: Math.round(steady / 1000) } : {}) });
          if (j && this.standby === sb && this.switchTo('better', true)) { this.upgrades = (this.upgrades || 0) + 1; this.leftFor.delete(sb.id); }
        }
      }
    } finally { this.busy = false; }
  }

  /** The copy playing went quiet and the standby isn't receiving either: the feed both providers carry stalled at its source.
   *  Another feed of the channel or game (another network's broadcast of the game, another slot) plays instead: on the playing
   *  copy's provider, whose connection is freed for it, or one with a connection to spare; at most once a minute. The player joins it
   *  by the clock. Only copies known to carry the same broadcast, or the same channel on the other provider (a rescue used to take
   *  a different broadcast first, as it doesn't share the stalled source: on Dec 18 that was another channel); others only once
   *  there has been nothing to play for DRY_MS. */
  async rescue(a) {
    if (Date.now() - (this.rescuedAt || 0) < 60000) return false;
    const configured = new Set(providers.list(this.cfg).map((p) => p.idx));
    const offline = require('./offline');
    const recs = [...offline.active.values()].filter((x) => x.kind === 'rec' && x.channelId != null).map((x) => providers.providerOf(x.channelId));
    const spare = async (p) => (await providers.maxConnections(this.cfg, p)) - providers.holding(p) - recs.filter((x) => x === p).length + (p === a.p && a.release ? 1 : 0);
    const rank = (id) => ({ true: 0, null: 1, false: 2 })[String(this.sameAs(id, a.id))];   // (known-same first; the rest only when dry)
    const cands = [...this.alts, this.primary].filter((id, i, l) => l.indexOf(id) === i && id !== a.id && !(this.standby && id === this.standby.id) && this.canTake(id)
      && configured.has(providers.providerOf(id)) && !this.shunned(id) && !chanquality.failedRecently(id)
      // (not a feed the background check saw showing a "coming up" card lately: a rescue once moved straight onto one)
      && !chanquality.placeholderSince(id, 30 * 60000))
      .map((id, i) => ({ id, i })).sort((x, y) => rank(x.id) - rank(y.id) || x.i - y.i).map((x) => x.id);
    let id = null;
    for (const c of cands) if ((await spare(providers.providerOf(c))) >= 1) { id = c; break; }
    if (id == null || this.closed) return false;
    this.rescuedAt = Date.now();
    diag.log('live.rescue', { from: a.key, to: String(id), standby: this.standby ? this.standby.key : null, same: this.sameAs(id, a.id), name: providers.nameOf(id).slice(0, 80) });
        a.close(); this.shun(a.id, 'silent'); this.leftFor.set(a.id, Date.now());
    const next = this.active = this.source(id);
    this.switchedAt = Date.now();
    this.switchNote = { reason: 'rescue', from: a.label, to: next.label };
    diag.log('live.switch', { reason: 'rescue', from: `live:${a.id}`, to: `live:${id}`, fromProvider: a.p + 1, toProvider: next.p + 1, oldWas: 'closed' });
    // opened at once, before anything can wait: the player's reconnect found it not yet opened and opened it too. (A provider still
    // counting the just-closed connection is ridden out by the connect's own retries.)
    next.open().catch(() => {});      // the player's next request waits for it to connect (serve)
    this.endPipe();
    return true;
  }

  /** A switch from `old` to `next`: next's sound set so it keeps its place against the picture, when the two were measured (a
   *  channel with the viewer's own delay keeps that). */
  carrySync(old, next) {
    if (livehistory.hasAudioDelay(next.id)) return;
    const rel = this.relOf(next.id, old.id);
    if (rel == null || Math.abs(rel) > 3) return;
    const ms = Math.max(-3000, Math.min(3000, Math.round(this.effectiveDelay(old.id) - rel * 1000)));
    this.autoDelay.set(next.id, ms);
    diag.log('live.avsync.apply', { from: old.key, to: next.key, relMs: Math.round(rel * 1000), ms });
  }
  /** Lip-sync between the active copy and a standby carrying the same broadcast: measured once, then every 5 minutes. */
  async measureSync(a, s, tail) {
    const prev = this.av.get(s.id);
    if (prev && prev.vs === a.id && Date.now() - prev.at < 5 * 60000) return;
    const why = {}, t0 = Date.now(), r = await align.avOffset(tail, s.epochBytes().buf, why).catch((e) => { why.why = String(e.message || e).slice(0, 80); return null; });
    if (this.closed || this.standby !== s || this.active !== a) return;
    if (r) this.av.set(s.id, { vs: a.id, rel: r.rel, at: Date.now() });   // (unclear: tried again at the next check, not in 5 minutes)
    if (r) diag.log('live.avsync', { key: a.key, standby: s.key, relMs: Math.round(r.rel * 1000), audioScore: r.audioScore, videoScore: r.videoScore, ms: Date.now() - t0 });
    else if (!prev) diag.log('live.avsync', { key: a.key, standby: s.key, unclear: why.why || '?', tailMB: Math.round(tail.length / 1e5) / 10, ms: Date.now() - t0 });
  }

  /** Does the standby carry the same broadcast as what the viewer gets? Checked every 20 s until known, then every minute. A
   *  standby found twice in a row to carry a different one is swapped for another copy (one not known to differ), if there is one. */
  async checkLineup() {
    const a = this.active, s = this.standby, pipe = this.pipe, now = Date.now();
    if (!a || !s || !pipe || this.past || !s.healthy() || now - s.firstData < 15000 || pipe.src !== a) return;
    const ln = this.lines.get(s.id);
    if (ln && ln.vs === a.id && now - ln.at < (ln.same === null ? 20000 : 60000)) return;
    const tail = pipe.tailBytes();
    if (!tail || tail.length < 1_000_000) return;
    this.lining = true;
    try {
      const t0 = Date.now(), r = await align.lineup(tail, s.epochBytes().buf).catch(() => null);
      if (this.closed || this.standby !== s || this.active !== a) return;
      // a standby falling behind real time can drift out of reach of the comparison: not a sign of another broadcast
      if (r && !r.same && s.lag >= 4) { diag.log('live.lineup', { key: a.key, standby: s.key, same: null, why: 'standby behind', lag: s.lag }); return this.lines.set(s.id, { vs: a.id, at: Date.now(), same: null }); }
      if (!r) { this.lines.set(s.id, { vs: a.id, at: Date.now(), same: null }); return; }
      const prevLn = this.lines.get(s.id);
      if (r.same) {
        this.differs.delete(s.id);
        // the standby receives the moment the viewer just got (sent at pipe.lastSentAt) about `aheadBy` s before its newest data
        const delta = (s.lastData - r.aheadBy * 1000) - pipe.lastSentAt;
        const d = prevLn && prevLn.same && prevLn.vs === a.id && Number.isFinite(prevLn.delta) ? prevLn.delta * 0.5 + delta * 0.5 : delta;
        this.lines.set(s.id, { vs: a.id, at: Date.now(), same: true, delta: d, aheadBy: r.aheadBy });
        this.lineUp(s.id, a.id, true);
        await this.measureSync(a, s, tail);
      } else {
        // twice in a row; three times for a copy that lined up before (broadcasts rarely change under a channel)
        const n = (this.differs.get(s.id) || 0) + 1, need = this.sameAs(s.id, a.id) ? 3 : 2; this.differs.set(s.id, n);
        this.lines.set(s.id, { vs: a.id, at: Date.now(), same: n >= need ? false : null });
        if (n >= need) this.lineUp(s.id, a.id, false);
      }
      if (!prevLn || prevLn.same !== this.lines.get(s.id).same) diag.log('live.lineup', { key: a.key, standby: s.key, same: this.lines.get(s.id).same, score: r.score, aheadBy: r.aheadBy, ms: Date.now() - t0 });
      if (this.sameAsActive(s.id) === false && Date.now() - this.rotatedAt > 60000) await this.rotateStandby(s);
    } finally { this.lining = false; }
  }
  /** Swap a standby that carries a different broadcast for another copy, if one is free and not known to differ too. */
  async rotateStandby(s) {
    this.rotatedAt = Date.now();
    const id = await this.pickStandby({ instead: s });
    if (id == null || this.closed || this.standby !== s) return;
    diag.log('live.standby.rotate', { from: s.key, to: String(id), why: 'different broadcast' });
    s.close(); this.standby = null;
    await sleep(1000);   // (providers count a just-closed connection for a moment)
    if (!this.closed && !this.standby) { this.standbyAt = Date.now(); await this.startStandby(); }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
/** One response: ffmpeg fed from a source, starting at `at` ({ n, off }: an entry of its ring and an offset into it). */
class Pipe {
  constructor(session, res, src, at, note) {
    this.session = session; this.res = res; this.src = src; this.epoch = src.epoch;
    this.cursor = { n: at.n, off: at.off }; this.tail = []; this.tailSize = 0; this.lastSentAt = 0; this.how = at.how || 'start';
    this.stopped = false; this.finishing = false; this.sentTo = null;   // bytes of the connection handed to the converter so far
    // from the tape: src is one of its runs then, read from `sentTo` on. A pipe that started live goes over to it when the player stops
    // reading for longer than the ring lasts (paused)
    this.run = at.run || null; if (this.run) this.sentTo = at.pos;
    this.at = at.run ? at.run.timeAt(at.pos) : session.timeOf(src, at.n, at.off);   // when what it starts with was broadcast
    res.once('close', () => { session.pipeEnded(this); this.kill(); });
    this.start(at, note).catch(() => {
      this.kill();
      if (!res.destroyed) session.refuse(res, { code: 502, reason: 'Live conversion failed.' });
    });
  }
  tailBytes() { return this.tail.length ? Buffer.concat(this.tail.map((x) => x.buf)) : null; }
  remember(buf) {
    const now = Date.now();
    this.tail.push({ t: now, buf }); this.tailSize += buf.length; this.lastSentAt = now;
    while (this.tail.length > 1 && (now - this.tail[0].t > TAIL_MS || this.tailSize > TAIL_MAX)) this.tailSize -= this.tail.shift().buf.length;
  }
  async start(at, note) {
    const { src, res, session } = this, { maxH, maxFps, vsr: vsrMode, vsrSkip } = session.opts;
    const delayMs = (session.opts.delayMs || 0) + session.effectiveDelay(src.id);   // (the viewer's audio delay for this channel, or the switch's)
    const seen = await src.info(), info = session.opts.reencode ? { ...seen, noCopy: true } : seen;   // (reencode: the window can't show it as it's sent)
    if (!this.stopped) await gpuenc.detect();
    if (vsrMode && !this.stopped) await vsr.detect();
    // (stopped before it began: nothing else will answer on this response, and a player left without an answer waits for minutes)
    if (this.stopped || session.closed || res.destroyed) { if (!res.headersSent) res.destroy(); return; }
    // RTX Video Super Resolution (lib/vsr.js), when the player asks for it and this channel has fewer lines than it can be enlarged to
    const up = vsrMode && !session.vsrOff ? vsr.plan(info, { mode: vsrMode, maxH, maxFps, skip: vsrSkip }) : null;
    const copy = !up && live.copiesVideo(info, maxFps);
    const encoder = up || (!copy && gpuenc.useGpu()) ? 'nvenc' : 'cpu';
    const entry = this.entry = health.track(`live:${src.id}`, { kind: 'live', mode: up ? 'vsr' : copy ? 'copy' : encoder === 'nvenc' ? 'gpu' : 'transcode' });
    if (this.run) entry.past = true;
    if (up) diag.log('vsr.start', { key: src.key, from: `${info.width}x${info.height}`, to: `${up.outW}x${up.outH}`, rate: up.rate, mode: up.mode, video: info.video, interlaced: info.interlaced });
    const ff = this.ff = up
      ? vsr.chain((io) => live.vsrArgs('pipe:0', info, delayMs, up, io), up, (ev) => {
        // the worker's reports: the model it started with, each step down because the card fell behind, and the end
        if (ev.vsr === 'step') {
          this.vsrQuality = ev.quality; diag.log('vsr.step', { key: src.key, ...ev });
          // a frame taking several times its budget (283 ms of 33 once): the card is in trouble, not just busy. The picture comes first:
          // the rest of this tune plays without it, from where it is (the player rejoins on the same connection)
          if (ev.ms > (ev.budget_ms || 33) * 3 && !session.vsrOff) this.vsrGiveUp(`a frame took ${Math.round(ev.ms)} ms (budget ${Math.round(ev.budget_ms || 33)})`, true);
        }
        else if (ev.vsr === 'start') this.vsrQuality = ev.quality;
        else if (ev.vsr === 'end') diag.log('vsr.end', { key: src.key, frames: ev.frames, quality: ev.quality });
      })
      : spawn('ffmpeg', live.ffmpegArgs('pipe:0', info, delayMs, maxH, encoder, maxFps), { stdio: ['pipe', 'pipe', 'pipe'] });
    health.watchFfmpeg(entry, ff);
    ff.stdin.on('error', () => {});
    ff.once('error', () => {
      this.kill();
      if (!res.destroyed && !res.writableEnded) session.refuse(res, { code: 502, reason: 'Could not start live conversion.' });
    });
    let got = false;
    const tf = Date.now();
    const deadline = setTimeout(() => { if (!got) { this.kill(); session.refuse(res, { code: 504, reason: "This channel's video couldn't be read. It may use a format StreamSnap can't convert." }); } }, 25000);
    // RTX Video Super Resolution normally has its first picture out in under a second; with the card in trouble it took 5-12 s, every
    // time, while the player waited with nothing left (stalls of 50 and 85 s). 5 s without one: this response carries on without it.
    const vsrSlow = up && setTimeout(() => { if (!got && !this.stopped) this.vsrGiveUp('no picture after 5 s', false, at, note); }, 5000);
    ff.stdout.once('data', (first) => {
      got = true; clearTimeout(deadline); clearTimeout(vsrSlow); this.firstAt = Date.now();
      if (encoder === 'nvenc') gpuenc.worked();
      if (src.via === 'hls') { live.hlsState.worked = true; live.hlsState.bad.delete(src.key); }
      chanquality.played(src.id);
      diag.log('live.firstbyte', { key: src.key, ms: Date.now() - tf, mode: entry.mode, via: src.via, video: info.video || '', audio: info.audio || '', fps: info.fps || null, provider: src.p + 1, join: at.how || 'start', ...(maxFps && !copy ? { fpsCap: maxFps } : {}), ...(up ? { vsr: `${up.mode} ${info.height}>${up.outH}` } : {}) });
      if ((this.stopped && !this.finishing) || res.destroyed) return;
      const st = session.status();
      res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store',
        'x-at': this.at != null ? String(Math.round(this.at)) : '', 'x-tape': session.tape ? (this.run ? 'past' : '1') : '',
        'x-segment-seconds': src.via === 'hls' && src.target ? String(src.target) : '',
        'x-source-fps': String(info.fps || ''), 'x-fps-capped': maxFps && !copy && info.fps > maxFps + 1 ? '1' : '',
        'x-join-overlap': at.overlap ? String(at.overlap) : '', 'x-join': at.how || '',
        'x-provider': encodeURIComponent(src.label), 'x-provider-idx': String(src.p), 'x-channel': String(src.id), 'x-mode': entry.mode,
        'x-switched': note ? encodeURIComponent(note.reason) : '', 'x-standby': st.standby ? encodeURIComponent(st.standby.label) : '',
        'x-cushion': session.extra ? String(session.extra) : '',
        // RTX Video Super Resolution: what it does with this channel ("720>1080"), or "no" when it was asked for and the channel doesn't need it
        'x-vsr': up ? `${info.height}>${up.outH}` : vsrMode && session.vsrOff ? 'off' : vsrMode ? 'no' : '', 'x-source': vsr.formatKey(info) });
      res.write(first); ff.stdout.pipe(res);
    });
    ff.on('close', () => {
      clearTimeout(deadline); clearTimeout(vsrSlow);
      if (this.replaced || res.destroyed || res.writableEnded) { health.untrack(entry); return; }   // (the response carries on in the pipe that replaced this one)
      if (!got && up && !this.stopped && vsr.vsrError(entry.errors)) {   // VSR itself failed: off until the app restarts, the player tunes again without it
        vsr.broke(entry.errors.trim().split('\n').filter((l) => /^vsr:|Error|error/.test(l)).slice(-1)[0] || entry.errors.trim().split('\n').slice(-1)[0]);
        health.untrack(entry);
        return session.refuse(res, { code: 502, reason: 'RTX Video Super Resolution couldn’t start on this computer, so it has been turned off.', retry: true });
      }
      if (!got && encoder === 'nvenc' && gpuenc.gpuError(entry.errors)) {
        gpuenc.failed(entry.errors.trim().split('\n').slice(-1)[0], { key: src.key, live: true });
        return session.refuse(res, { code: 502, reason: 'The graphics card couldn’t convert this channel. Try it again: it will be converted on the processor.' });
      }
      if (!got) session.refuse(res, { code: 502, reason: live.reasonFrom(entry.errors) });
      else if (!res.writableEnded) res.end();
      health.untrack(entry);
    });
    // feed: from the starting point, then whatever arrives, until stopped or the connection behind it is replaced
    const write = async (buf) => {
      if (ff.stdin.write(buf)) return;
      const tw = Date.now();
      await live.waitForDrain(ff.stdin);
      health.blocked(entry, Date.now() - tw);
    };
    try {
      if (this.run) { const t = this.run.tables(at.pos); if (t) await write(t); }
      while (!this.stopped) {
        if (this.run) {
          const run = this.run;
          if (this.sentTo < run.start) this.sentTo = run.start;   // (paused for longer than the tape is)
          const buf = await run.read(this.sentTo, 512 * 1024);
          if (this.stopped) break;
          if (!buf) { if (run.over) break; await run.wait(1000); continue; }
          this.sentTo += buf.length; this.lastMt = run.timeAt(this.sentTo);
          health.countIn(entry, buf.length); this.remember(buf);
          await write(buf);
          continue;
        }
        if (this.cursor.n < src.base) {   // fell more than the ring behind: on from the tape, else skip ahead
          this.run = session.tape && this.sentTo != null ? session.tape.runOf(src, this.epoch, this.sentTo) : null;
          if (this.run) { entry.past = true; if (session.pipe === this) session.past = true; diag.log('live.tape', { key: src.key, behindS: Math.round((Date.now() - this.lastMt) / 1000) }); continue; }
          this.cursor = { n: src.base, off: 0 };
        }
        const i = this.cursor.n - src.base;
        if (i < src.ring.length) {
          const e = src.ring[i];
          if (e.epoch !== this.epoch) break;            // a new connection: its timestamps needn't carry on; end, the player rejoins
          const buf = this.cursor.off ? e.buf.subarray(this.cursor.off) : e.buf;
          this.cursor = { n: e.n + 1, off: 0 }; this.lastMt = e.mt;
          health.countIn(entry, buf.length); this.remember(buf);
          if (this.sentTo == null) this.sentTo = e.end - buf.length;
          await write(buf);
          this.sentTo = e.end;
          continue;
        }
        if (src.state !== 'live' || src.closed || this.finishing) break;
        await src.wait(1000);
      }
    } catch { /* ffmpeg went away */ }
    try { ff.stdin.end(); } catch { /* closed */ }
  }
  /** RTX Video Super Resolution off for the rest of this tune. started: end this response (the player rejoins, without it);
   *  else, before anything was sent: carry on in a new pipe on the same response, from the same point, without it. */
  vsrGiveUp(why, started, at, note) {
    const session = this.session;
    session.vsrOff = why;
    diag.log('vsr.giveup', { key: this.src.key, why, started });
    if (started) { this.finish(); setTimeout(() => this.kill(), 3000); return; }
    this.replaced = true;
    this.kill();
    if (session.closed || this.res.destroyed) return;
    session.startPipe(this.res, this.src, at, note);   // (`at` says whether it's on the tape)
  }
  /** End cleanly: ffmpeg gets the end of its input, sends what it has, and the response ends. One that is still finding out what's in the
   *  stream starts first, and ends after what there is (a connection that closed that early left the player without any answer). */
  finish() { this.finishing = true; if (this.ff) this.stopped = true; this.src.wake(); }
  kill() { this.stopped = true; if (this.ff) { try { this.ff.kill('SIGKILL'); } catch { /* gone */ } } if (this.entry) health.untrack(this.entry); this.src.wake(); if (this.session.pipe === this) this.session.pipe = null; }
}

// ---------------------------------------------------------------------------------------------------------------------------
/** GET /api/live/stream/:id?sid=…&mse=1 — the buffered player's stream for this tune. A new tune ends every other one first
 *  (their connections are freed for it: plans often allow one each). */
async function serve(res, cfg, id, sid, opts, req = {}) {
  let s = sessions.get(sid);
  if (!s) {
    for (const o of [...sessions.values()]) o.close();
    s = new Session(sid, cfg, id, opts);
    sessions.set(sid, s);
    diag.log('live.session', { key: `live:${id}`, alts: s.alts.length, providers: providers.list(cfg).length, backup: cfg.liveBackup !== 'off', ...(s.extra ? { cushion: s.extra } : {}),
      // how dependable each provider has been lately: trouble per hour watched (lib/livehistory.js)
      reliability: providers.list(cfg).map((p) => { const r = livehistory.reliability(p.idx); return `${p.label}: ${r.perHour == null ? 'new' : `${r.perHour}/h over ${r.hours} h`}${livehistory.penalty(p.idx, providers.list(cfg).map((x) => x.idx)) ? ' (ranked lower)' : ''}`; }).join('; ') });
  }
  else { const { vsr, vsrSkip, maxFps, maxH } = opts; Object.assign(s.opts, { vsr, vsrSkip, maxFps, maxH }); }   // (changed in the player since)
  return s.serve(res, req);
}
const get = (sid) => sessions.get(sid) || null;
/** The channel actually playing for a tune of channel `id` (the player names the channel it tuned; a switch may have moved it). */
function playing(id) { for (const s of sessions.values()) if (s.primary === Number(id) && s.active) return s.active.id; return Number(id); }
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

module.exports = { Pipe, serve, get, playing, closeAll, activeProviders, reserve, moveOff, Source, Session, _sessions: sessions, _pairs: pairs, _livedAt: livedAt, DRY_MS };
