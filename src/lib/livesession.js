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
const homenet = require('./homenet');
const netwatch = require('./netwatch');
const livecopies = require('./livecopies');
const lines = require('./lines');
const livetape = require('./livetape');
const broadcasts = require('./broadcasts');
const { TsGuard, places } = require('./tsguard');
const { TsHoles, since } = require('./tsholes');
const { PROVIDER_UA } = require('./xtream');

// what each source keeps of what it received (the join is searched in this): a minute, at most 150 MB. (Cut to 64 MB once while looking
// for a memory leak; the app process holding these stayed at ~250-290 MB in the reports, the leak was in the window: put back.)
const RING_MS = 60000, RING_MAX = 150e6, RING_WATCHED = 240e6;   // (the one being watched: a minute of a 4K channel)
const JOIN_MS = 32000;   // what a join or an upgrade searches of the new copy (lib/align.js compares the last 20-25 s)
const TAIL_MS = 25000, TAIL_MAX = 60e6;     // what a response remembers of what it sent (A's side of the join)
// how long a segmented channel goes on asking for its next piece when nothing gets through: about what the player has in hand
const GIVE_UP_MS = 45000;
// the backlog a standby starts with: enough to compare its sound with what plays. The rest of the line is for the copy being watched
const STANDBY_S = 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Trouble that counts against a provider: not while this computer's own internet is away, or has just come back, or its Wi-Fi is weak. */
const blame = (p, what) => { if (!homenet.recent() && !homenet.weak) livehistory.incident(p, what); };
const sessions = new Map();
const PLACEHOLDER = 'This event isn’t on yet: the provider is showing a placeholder.';
const CLOSED = 'The provider closed this stream.';
// Channels that were sending lately (id -> when they last ended): one of these with a finished playlist was closed, whichever tune asks
const livedAt = new Map();
const livedLately = (id) => Date.now() - (livedAt.get(id) || 0) < 5 * 60000;
const lived = (id) => { livedAt.delete(id); livedAt.set(id, Date.now()); if (livedAt.size > 200) livedAt.delete(livedAt.keys().next().value); };
// With nothing to play for this long, any copy of the game beats a dead picture, even one not known to carry the same broadcast (and
// it's left again as soon as one that does can be had: see goBack)
const DRY_MS = 60000;
// The player's last seconds. With less than this in hand, a copy that may or may not carry the same broadcast is better than none; and with
// next to nothing, so is one that is known to carry another: it says so, and playing goes back as soon as the right one answers (goBack)
const LAST_S = 6, NOTHING_S = 2.5;
// After the viewer has moved by hand, nothing but a copy that stops altogether moves playing off it for this long
const BY_HAND_MS = 120000;
// how long a copy that let the viewer down is passed over, by what happened
const SHUN_MS = { revert: 60000, silent: 20000, ended: 20000, lost: 30000, stalls: 60000, slow: 60000, failed: 180000, placeholder: 3600000 };
// falling behind real time: the provider still sends, but less broadcast than time passes (seconds lost over the last 2 minutes)
const SLOW_LAG = 6, SLOW_FOR_MS = 20000;
// How much more of the broadcast than the player was sent a standby must hold to be worth moving to whatever its line is doing (s); and
// what the player must have in hand for a copy that is merely slow to be left alone (a move is quick once the other one holds more).
// Dec 28: moved off a slow copy with 63 s in hand, onto one that needed 9 s for its first picture and was slower still; and back and
// forth three times in 80 s, once onto a copy known to be 20 s behind, as the player's own request only asked whether it was connected
const MORE_S = 8, PLENTY_S = 20;
/** Seconds from moment `b` to moment `a` on one copy's clock; null: not known, or the clock began anew in between. */
const apart = (a, b) => { if (a == null || b == null) return null; const s = since(a, b) / 90000; return Math.abs(s) < 900 ? s : null; };
/** The same between two copies: each has a clock of its own, which may stand hours from the other's. */
const across = (a, b) => (a == null || b == null ? null : since(a, b) / 90000);

// ---------------------------------------------------------------------------------------------------------------------------
/** One connection to a provider for one channel, read into a ring of what arrived lately. */
let connections = 0;
class Source {
  constructor(cfg, id, { backlog = 0, extra = 0, role = 'active' } = {}) {
    this.cfg = cfg; this.id = Number(id); this.key = String(id); this.p = providers.providerOf(id); this.uid = ++connections;
    this.label = (providers.list(cfg).find((x) => x.idx === this.p) || {}).label || `Provider ${this.p + 1}`;
    this.backlog = role === 'standby' ? Math.min(backlog, STANDBY_S) : backlog; this.extra = role === 'standby' ? 0 : extra; this.role = role;
    this.ring = []; this.ringBytes = 0; this.n = 0;   // entries { n, t, buf, epoch }
    this.epoch = 0; this.state = 'idle'; this.lastData = 0; this.firstData = 0; this.via = ''; this.target = 0;
    this.waiters = new Set(); this.ac = null; this.release = null; this.error = null; this.closed = false; this.since = Date.now();
    this.media = null; this.lag = 0; this.pushed = 0;   // pushed: bytes of this connection so far
    this.patience = 3;   // how often a refusal is asked again (providers count a just-closed connection for a moment); 1 with other copies to go to
  }
  /** A segment of `dur` seconds arrived (HLS). Keeps `lag`: how many seconds of broadcast the provider has fallen behind the clock
   *  over the last 2 minutes (what the player's cushion has lost). Measured right after each arrival, against the best moment of
   *  the last 2 minutes, so the sawtooth of whole segments and the burst of backlog at the start don't count. */
  noteMedia(dur, seq = null) {
    const now = Date.now(), whole = this.via === 'hls';
    if (whole) this.lastSeg = seq == null ? null : { seq, at: now, n: this.n };   // (n: what comes after it in the ring)
    if (!this.media) this.media = { t0: now, sum: 0, marks: [], slowSince: 0 };
    const m = this.media;
    m.sum += dur; m.bytes = this.pushed; if (whole) this.lastSegDur = dur;
    const lead = m.sum - (now - m.t0) / 1000;
    m.marks.push({ t: now, lead });
    while (m.marks.length > 1 && now - m.marks[0].t > 120000) m.marks.shift();
    this.lag = Math.round((Math.max(...m.marks.map((x) => x.lead)) - lead) * 10) / 10;
    if (this.lag >= 4) m.slowSince = m.slowSince || now; else if (this.lag < 2) m.slowSince = 0;
  }
  /** Seconds of broadcast received per second over the last 45 s or so (1: it keeps up); null: not known yet. */
  pace(now = Date.now()) {
    const l = this.media ? this.media.marks : []; if (l.length < 2) return null;
    const end = l[l.length - 1], from = l.filter((x) => now - x.t >= 45000).pop() || l[0], s = (end.t - from.t) / 1000;
    if (s < 15) return null;
    const late = now - end.t > ((this.lastSegDur || 0) + 3) * 1000 ? (now - end.t) / 1000 : 0;   // (the next piece is overdue: that counts)
    return Math.round((end.lead - from.lead + s) / (s + late) * 100) / 100;
  }
  /** How far on it is, on the stream's own clock: the last it received of this connection. */
  get clock() { for (let i = this.ring.length - 1; i >= 0 && this.ring[i].epoch === this.epoch; i--) if (this.ring[i].c != null) return this.ring[i].c; return null; }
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
  /** What this copy lacks: looked for in everything that comes in, whether it plays or stands by (lib/tsholes.js). */
  watchHoles(buf) {
    if (!this.holes || this.holes.epoch !== this.epoch) { this.tellHoles(); this.holes = Object.assign(new TsHoles({ onHole: (h) => { const t = this.holes.told; t.n++; t.s += h.gap; } }), { epoch: this.epoch, told: { n: 0, s: 0, at: 0 } }); }
    this.holes.push(buf);
    // (a continuous stream has no segments to go by: how much broadcast came in is read off its clock. It was never seen to fall behind)
    if (this.via !== 'hls') { const s = this.holes.span - (this.holes.counted || 0); if (s >= 2) { this.holes.counted = this.holes.span; this.noteMedia(s); } }
    const t = this.holes.told;
    if (t.n && Date.now() - t.at > 60000) this.tellHoles();
  }
  /** For the report: the first hole at once, then once a minute at most; and at the end, pictures missing one or a few at a time. */
  tellHoles(last = false) {
    const h = this.holes, t = h && h.told; if (!h || !(t.n || (last && !t.pics && h.lost > h.span * 0.3))) return;
    diag.log('live.holes', { key: this.key, role: this.role, holes: t.n, missingS: Math.round(t.s * 10) / 10, share: Math.round(h.rate() * 100), ofS: Math.round(h.span), ...(h.lost > h.span * 0.3 ? { pics: h.lost } : {}) });
    Object.assign(t, { n: 0, s: 0, at: Date.now(), pics: true });
  }
  /** The share of the last two minutes that is missing (0 to 1); null: not enough seen yet. */
  missing() { return this.holes && this.holes.epoch === this.epoch && this.holes.span >= 40 ? this.holes.rate() : null; }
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
    homenet.alive();
    if (this.heldSince) {   // a quiet copy the session waited for, and it came back: how long it was quiet (the reports tune the wait)
      diag.log('live.quiet.resumed', { key: this.key, quietS: Math.round((now - this.lastData) / 100) / 10, heldS: Math.round((now - this.heldSince) / 100) / 10 });
      this.heldSince = 0;
    }
    this.lastData = now; this.quietWaitLogged = false;
    this.pushed += buf.length;
    const e = { n: this.n++, t: now, mt: Number.isFinite(mt) ? mt : now, buf, epoch: this.epoch, end: this.pushed };
    this.ring.push(e); this.ringBytes += buf.length;
    this.watchHoles(buf); e.c = this.holes.clock;
    // (the one standing by keeps what the viewer hasn't been sent yet for longer: with the copy playing a minute behind, half a minute of
    // the game was gone when playing moved here)
    const old = (x) => now - x.t > RING_MS && !(this.need != null && (apart(x.c, this.need) ?? -Infinity) > -22);
    while (this.ring.length > 2 && (old(this.ring[0]) || this.ringBytes > (this.role === 'active' ? RING_WATCHED : RING_MAX))) this.ringBytes -= this.ring.shift().buf.length;
    if (this.onData) this.onData(this, e);
    this.wake();
  }
  /** How long nothing has come in, by its own doing: the time this computer was without internet isn't. */
  quiet(now = Date.now()) { return homenet.down ? 0 : now - Math.max(this.lastData, homenet.upSince); }
  /** Quiet for longer than it should be: worth a look at whether it's this computer's own internet. */
  overdue() { return this.state === 'live' && !!this.lastData && Date.now() - this.lastData > (this.via === 'hls' ? ((this.lastSegDur || this.target || 6) + 3) * 1000 : 3000); }
  /** Its opening backlog is in. */
  get settled() { return this.via !== 'hls' || !!(this.reader && this.reader.edge) || Date.now() - this.firstData > 20000; }
  /** This computer's network changed: the line this came over is most likely dead. A segmented channel asks again at once, where it was;
   *  the continuous stream is given a moment to show that it's alive, then connected again. */
  kick() {
    if (this.closed || !['live', 'connecting'].includes(this.state)) return;
    if (this.via === 'hls' && this.reader) return this.reader.kick();
    if (this.state !== 'live') return;
    const n = this.n, ep = this.epoch;
    setTimeout(() => { if (this.n === n && this.epoch === ep && this.state === 'live') { diag.log('live.kicked', { key: this.key }); this.drop(); } }, 1500);
  }
  /** Sending lately: data within a segment's length (plus a little) of now. */
  healthy() {
    if (this.state !== 'live' || !this.lastData) return false;
    return this.quiet() < (this.via === 'hls' && this.target ? this.target * 1000 + 5000 : 5000);
  }
  silentMs() { return this.via === 'hls' && this.target ? (this.target + 6) * 1000 : 6000; }
  /** This connection's data as one buffer (from entry `first`). recentMs: only the last that many ms of it: the matching compares
   *  25 s of what the viewer got, and copying all 45 s for each of up to six tries made hundreds of MB of copies per join. */
  epochBytes(recentMs = 0) {
    const now = Date.now(), e = this.ring.filter((x) => x.epoch === this.epoch && (!recentMs || now - x.t <= recentMs));
    return { first: e.length ? e[0].n : this.n, buf: Buffer.concat(e.map((x) => x.buf)) };
  }
  /** The same for the stretch around a moment on its clock: what a join is looked for in, when it's known about where that is. */
  bytesNear(clock) {
    const e = this.ring.filter((x) => { const s = x.epoch === this.epoch ? apart(x.c, clock) : null; return s != null && s > -20 && s < 12; });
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
    // the last whole segment had from here a moment ago: a new connection goes on with the next (lib/hls.js), rather than fetching the
    // last half minute again over a line that is already struggling, and then looking for where it was in it
    const had = this.lastSeg && Date.now() - this.lastSeg.at < 90000 && this.ring.length ? this.lastSeg : null; this.lastSeg = null; this.after = null;
    const ep = ++this.epoch; this.reader = null; this.state = 'connecting'; this.error = null; this.media = null; this.lag = 0; this.pushed = 0;
    const ac = this.ac = new AbortController();
    const mine = () => ep === this.epoch && !this.closed;
    if (!this.release) this.release = providers.hold(this.p);
    chanquality.cancelChecks();
    const tc = Date.now(), key = this.key;
    let resolveReady; const ready = new Promise((r) => { resolveReady = r; });
    // (home: it couldn't be reached as this computer has no internet: that says nothing about the copy or its provider)
    const fail = (kind, reason, status, home = '') => {
      if (this.state === 'failed' || !mine()) { resolveReady(false); return; }
      this.state = 'failed'; this.error = { code: ['off', 'placeholder'].includes(kind) ? 504 : 502, reason, kind, id: this.id, ...(home ? { home } : {}) };
      // (only what says something about the channel. One that couldn't be reached during a moment without internet, or was refused as the
      // account's connection was still counted, used to be passed over for two hours: one evening that left no copy to go to at all)
      if (!this.firstData && ['off', 'missing', 'stopped'].includes(kind)) chanquality.failed(this.id, reason);
      if (!home) livecopies.note(this.id, { kind, status });
      diag.log('live.fail', { key, kind, status, reason: String(reason || '').slice(0, 160), role: this.role, provider: this.p + 1, ...(home ? { home } : {}) });
      // (no answer at all may as well be this computer's internet: the provider is only blamed once another one plays, see connect())
      if (this.role === 'active' && kind !== 'network' && (!['off', 'placeholder'].includes(kind) || this.firstData)) blame(this.p, 'fail');
      ac.abort(); this.dropConnection(); resolveReady(false); this.wake();
    };
    const unreachable = async () => { const h = await homenet.check(); if (h.down) fail('network', homenet.say(h.where), undefined, h.where); else fail('network', live.reasonFrom('fetch failed')); };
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
        try { reader = await hls.open(hlsUrl, { signal: ac.signal, backlog: this.backlog, extra: this.extra, key, tries: this.patience, after: had && had.seq, get: (u, signal, headers) => lines.get(this.p, u, { signal, headers }), onDead: () => lines.renew(this.p), busy: livecopies.LIMIT, giveUpMs: GIVE_UP_MS, home: homenet.wait, onSegment: (d, seq) => { if (mine()) this.noteMedia(d, seq); } }); this.via = 'hls'; if (mine()) this.reader = reader;
          if (reader.resumed && mine()) this.after = { n: had.n, epoch: ep }; this.target = reader.target || 0; diag.log('live.connect', { key, ms: Date.now() - tc, via: 'hls', role: this.role }); if (mine()) livehistory.answered(this.p, Date.now() - tc); }
        catch (e) {
          if (!mine() || ac.signal.aborted) return resolveReady(false);
          diag.log('hls.unavailable', { key, status: e.status || null, error: String(e.message || e).slice(0, 100) });
          // every connection in use, or no answer at all: the continuous stream would get the same, and it says nothing about this
          // channel's HLS (an outage used to put every channel tried during it on the continuous stream for six hours)
          if (livecopies.LIMIT.has(e.status)) return fail('refused', live.reasonFrom(String(e.status)), e.status);
          if (!e.status && !e.notHls && (this.patience < 3 || !/timeout|aborted|nothing for/i.test(`${e.name} ${e.message}`))) return unreachable();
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
          catch (e) { clearTimeout(timer); if (this.closed) return; const h = await homenet.check(); if (h.down || !silent) return unreachable(); return fail('off', live.reasonFrom('')); }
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
      if (this.via === 'hls' && !homenet.recent()) live.noteHlsEnd(key, Date.now() - tc);
      // ended within seconds of connecting, again and again: a short clip on a loop (a placeholder), not a live channel
      this.quickEnds = Date.now() - tc < 15000 ? (this.quickEnds || 0) + 1 : 0;
      if (!this.quickEnds) lived(this.id);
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
  drop() { this.remember(); if (this.ac) this.ac.abort(); this.dropConnection(); if (this.state !== 'failed') this.state = 'ended'; this.wake(); }
  /** A copy hung up by us was a live channel too: its finished playlist, a minute later, isn't an event that hasn't begun (Dec 23: the
   *  only copy left on the other provider was passed over as one for half an hour). */
  remember() { if (this.firstData && !this.placeholder && Date.now() - this.firstData > 15000 && this.state === 'live') lived(this.id); }
  close() { this.remember(); this.tellHoles(true); this.closed = true; this.state = 'closed'; if (this.ac) this.ac.abort(); this.dropConnection(); this.wake(); }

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
  constructor(sid, cfg, id, { alts = [], want = null, backlog = 0, delayMs = 0, maxH = 1080, maxFps = 0, vsr = '', vsrSkip = [], reencode = false } = {}) {
    this.sid = sid; this.cfg = cfg; this.primary = Number(id); this.alts = alts.filter((x) => x !== this.primary);
    this.want = Number(want) || this.primary;   // the copy the viewer picked: its broadcast is the one to show, whatever plays meanwhile
    // a channel that has stalled again and again this week starts further behind live (lib/livehistory.js)
    this.extra = livehistory.cushion(this.primary);
    this.opts = { backlog, delayMs, maxH, maxFps, vsr, vsrSkip, reencode };   // vsr: '' | 'ultra' | 'streaming' (RTX Video Super Resolution, lib/vsr.js)
    this.active = null; this.standby = null; this.pipe = null; this.lastPipe = null; this.switchNote = null;
    this.bad = new Map();            // channel id -> until when it's passed over here (SHUN_MS)
    // the latest comparison per standby (what they say about each other is kept in lib/broadcasts.js): { vs, at, same, aheadBy }
    this.lines = new Map(); this.differs = new Map(); this.lining = false;
    this.clocks = new Map();         // "x|y" -> how far copy x's clock stands from copy y's at the same moment of the broadcast (s)
    this.all = new Set();            // every connection of this tune, so none is ever left running unseen
    this.slowAt = 0; this.rotatedAt = 0; this.switchedAt = 0;
    this.handAt = 0; this.backAt = 0; this.standIn = null;   // when the viewer last moved by hand; the last way back from a stand-in, and from which
    // lip-sync between copies: av = standby id -> { vs, rel, at } (how much later its sound sits against its picture than the active's,
    // s; align.avOffset), autoDelay = channel id -> ms, set at a switch so the sound keeps its place against the picture
    this.av = new Map(); this.autoDelay = new Map();
    this.leftFor = new Map();        // channel id -> when playing moved off it because it was in trouble (not "better" back onto it)
    this.upgrades = 0; this.upgradeTried = 0; this.detachedAt = 0; this.closed = false; this.standbyAt = 0;
    this.dryFrom = 0;                // when playing last had nothing it was allowed to move to (0: it has been receiving since)
    this.tape = livetape.open(cfg, [this.primary, ...this.alts]);   // null: rewinding is off, or there's no room for it
    this.timer = setInterval(() => this.tick().catch(() => {}), 1000);
    this.unwatch = [homenet.watch(), netwatch.onChange((e) => {
      diag.log('net.change', { key: `live:${this.primary}`, ...e, buffered: Math.round(this.playerBuffer() || 0) });
      lines.renew();
      for (const s of [this.active, this.standby]) if (s) s.kick();
    })];
  }
  /** A connection to one of the copies. What the one being watched sends goes on the tape too (lib/livetape.js). */
  source(id, role = 'active') {
    const s = new Source(this.cfg, id, { backlog: this.opts.backlog, extra: this.extra, role }); this.all.add(s);
    s.onData = (src, e) => { if (src === this.active && this.tape && !this.closed) { this.tape.add(src, e); if (this.tape.failed) this.tape = null; } };
    return s;
  }
  /** What copy `id` is to the viewer:
   *    0  the broadcast they picked: that copy itself, or one found by sound to carry the same
   *    1  the same event by its long name ("...Raptors vs Golden State Warriors @ Dec 18 7:00 PM :NBA 03") on the other provider
   *    2  not known: a copy by the lineup or the game card, never compared ("Indiana Pacers", a local station, another feed)
   *    3  found by sound to carry something else */
  tier(id) {
    const same = broadcasts.same(id, this.want);
    if (same != null) return same ? 0 : 3;
    return this.twin(id) ? 1 : 2;
  }
  /** Does `id` carry the broadcast the viewer picked, as far as anyone can tell? */
  right(id) { return this.tier(id) <= 1; }
  twin(id) {
    const k = providers.nameKey(providers.nameOf(id));
    return k.split(' ').length >= 4 && providers.nameKey(providers.nameOf(this.want)) === k;
  }
  /** May playing move to copy `id` on its own? To one with the right broadcast. When what plays is a stand-in: to one that carries the
   *  same as it. After a minute with nothing to play: to anything. */
  canTake(id, now = Date.now()) {
    if (id === this.standIn && now - this.backAt < 60000) return true;   // (just left for the right one, which then didn't start)
    if (this.right(id) || (this.active && !this.right(this.active.id) && this.sameAsActive(id) === true)) return true;
    return !!this.dryFrom && now - this.dryFrom > DRY_MS;
  }
  /** The viewer has just moved by hand: their choice stands. */
  byHand(now = Date.now()) { return now - (this.handAt || 0) < BY_HAND_MS; }
  /** Nothing allowed to move to right now: noted (once per outage) and counted towards DRY_MS. */
  hold(a, why) {
    const sb = this.standby;
    if (!this.dryFrom) { this.dryFrom = Date.now(); diag.log('live.hold', { key: a.key, why, standby: sb ? sb.key : null, tier: sb ? this.tier(sb.id) : null, name: sb ? providers.nameOf(sb.id).slice(0, 80) : '' }); }
  }
  shun(id, why) { if (SHUN_MS[why] && !(homenet.recent() && !['revert', 'placeholder'].includes(why))) this.bad.set(id, Math.max(this.bad.get(id) || 0, Date.now() + SHUN_MS[why])); }
  shunned(id) { return (this.bad.get(id) || 0) > Date.now(); }
  /** A connection that is neither what plays nor what stands by is hung up. (Dec 28: the player asked to move just as its copy was being
   *  reconnected, both were done, and the copy moved to went on downloading for five minutes with nobody watching. Its provider then
   *  counted two connections, refused both by turns, and what did play stalled for as long.) */
  sweep(now = Date.now()) {
    for (const s of this.all) {
      if (s.closed) this.all.delete(s);
      else if (s === this.active || s === this.standby) s.strayAt = 0;
      else if (!s.strayAt) s.strayAt = now;
      else if (now - s.strayAt > 3000) { diag.log('live.stray', { key: s.key, state: s.state }); s.close(); this.all.delete(s); }
    }
  }
  /** How far copy x's clock stands from copy y's at the same moment (s); null: never compared. */
  clockGap(x, y) { if (x === y) return 0; const d = this.clocks.get(`${x}|${y}`), r = this.clocks.get(`${y}|${x}`); return d != null ? d : r != null ? -r : null; }
  noteClocks(x, y, d) { if (x === y || !Number.isFinite(d)) return; this.clocks.delete(`${y}|${x}`); this.clocks.set(`${x}|${y}`, d); }
  /** Where copy `s` shows what the player was sent last, on its own clock; null: not known. */
  spotOn(s, prev = this.pipe || this.lastPipe) {
    const d = s && prev && prev.lastC != null && !prev.run ? this.clockGap(s.id, prev.src.id) : null;
    return d == null ? null : (((prev.lastC + Math.round(d * 90000)) % 2 ** 33) + 2 ** 33) % 2 ** 33;
  }
  /** How many seconds of the broadcast copy `s` holds beyond what the player was sent last (below 0: it isn't there yet); null: not known. */
  reach(s) { const at = this.spotOn(s), r = at == null ? null : apart(s.clock, at); return r == null ? null : Math.round(r * 10) / 10; }
  /** Worth moving to when the copy playing has stopped: it's receiving right now, or holds more than the player was sent anyway. */
  useful(s) { return !!s && (s.fresh() || (s.healthy() && (this.reach(s) ?? 0) >= MORE_S)); }
  /** Why moving to the standby wouldn't pay, with the copy playing slow but alive; '' when it would.
   *  @param low  the player is about to run out */
  staying(a, s, low = false) {
    if (!s) return 'no standby';
    if (!s.healthy()) return 'standby not receiving';
    if (!this.canTake(s.id)) return this.sameAsActive(s.id) === false ? 'standby is a different broadcast' : 'standby not compared yet';
    const more = this.reach(s), steady = s.fresh() && s.lag < 2;
    if (more == null) return steady ? '' : !s.fresh() ? 'standby not receiving' : `standby behind too (${s.lag} s)`;
    if (more >= MORE_S || (more >= 2 && (steady || (s.pace ? s.pace() : 0) >= 0.9))) return '';
    // It's no further on: what was seen would come again. Only where the alternative is a picture that stops, and this one does keep up
    if (low && steady && more > -30 && (a.state !== 'live' || a.quiet() > a.silentMs() || (a.pace() ?? 1) < 0.8)) return '';
    return more < 2 ? `standby not ahead (${more} s)` : `standby behind too (${s.lag} s)`;
  }
  /** Does channel `id` carry the same broadcast as what's playing? true / false / null (not known). */
  sameAsActive(id) { return this.active ? this.sameAs(id, this.active.id) : null; }
  sameAs(x, y) { return broadcasts.same(x, y); }
  lineUp(x, y, same) { broadcasts.note(x, y, same); }
  close() {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer); for (const f of this.unwatch) f();
    if (this.pipe) this.pipe.kill();
    for (const s of new Set([this.active, this.standby, ...this.all])) if (s) s.close();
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
      want: this.want, standIn: !!a && this.tier(a.id) === 3,   // (another broadcast plays until the one picked can be had again)
      standby: s ? { label: s.label, channel: s.id, state: s.healthy() ? 'ready' : s.state, same: this.sameAsActive(s.id) } : null, providers: providers.list(this.cfg).length,
      tape: this.tape && this.tape.start != null ? { start: Math.round(this.tape.start), end: Math.round(this.tape.end) } : null,   // how far back it goes, and up to when
      home: homenet.down ? { where: homenet.where, text: homenet.say(homenet.where).replace(/\.$/, '') } : null, wifi: this.weakAt && Date.now() - this.weakAt < 60000 ? homenet.lastSignal : null,
      // (how much of what comes in is missing, in %, and where it was closed up in the response being played)
      missing: a && a.missing ? Math.round((a.missing() || 0) * 100) : 0, cuts: this.pipe && this.pipe.cuts && this.pipe.cuts.length ? { at: Math.round(this.pipe.at), list: this.pipe.cuts } : null,
      lag: a ? a.lag : 0, cushion: this.extra, audioDelay: a ? this.effectiveDelay(a.id) : 0, audioDelayAuto: !!a && !livehistory.hasAudioDelay(a.id) && this.autoDelay.has(a.id) };
  }

  /** Quiet, but the player still has plenty to play (it reports its buffer): one more segment's time, for one that is only late (six
   *  switches in five minutes once, each at 17-18 s of quiet with 24-27 s still buffered). Not longer, and not below 20 s left: a
   *  switch is seamless and cheap, and one made with a good cushion left rides out a hiccup on the other copy too. Whether waiting
   *  pays is logged (live.quiet.resumed / live.quiet.gaveup), to tune it from what the providers actually do. */
  holdQuiet(a, now) {
    const left = this.playerBuffer(), seg = (a.lastSegDur || a.target || 6) * 1000, sb = this.standby;
    // (no other copy ready: a segmented channel goes on asking by itself, from where it broke off, and a new connection does no better)
    const alone = a.via === 'hls' && !(this.useful(sb) && this.canTake(sb.id));
    if (!(left != null && (alone ? left > 12 && a.quiet(now) < GIVE_UP_MS : left > 20 && a.quiet(now) < a.silentMs() + seg))) return false;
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
    if (fresh(o) && o.vs === next) return o.rel == null ? null : -o.rel;
    return null;
  }
  /** The player asks for (more of) this tune's stream. */
  async serve(res, req = {}) {
    // (req.from: a moment on the tape to go to; req.carry: the viewer is in the past and wants what comes next there; req.live: back to live;
    // req.past: the player broke down at this moment (ms): from the next keyframe after it, so it isn't given the same picture again;
    // req.convert: and this copy is to be converted from now on, as the window can't get over the way it's made)
    // Track disconnects before awaiting provider startup, probing or audio alignment.
    // A late close from the previous response must never expire its replacement.
    this.response = res;
    this.detachedAt = 0; this.ahead0 = req.ahead || 0;
    if (req.convert && this.active) {
      // (it began with a picture that isn't whole in itself, for want of time, and there are others: with one of those it plays. Tried once in
      // five minutes)
      const p = this.lastPipe, end = this.active.ring[this.active.ring.length - 1];
      if (p && p.guard && p.guard.began === 'between' && !(Date.now() - this.beganAnew < 5 * 60000) && (p.run ? p.run.marks.some((m) => m.whole) : end && ((this.around(this.active, end.end - 1) || { l: [] }).l.some((x) => x.whole)))) { this.beganAnew = Date.now(); diag.log('live.begin', { key: p.src.key, was: 'between' }); }
      else { live.brittle.set(this.active.key, Date.now()); diag.log('live.convert', { key: this.active.key }); }
    }
    res.once('close', () => {
      if (this.response === res) { this.response = null; this.detachedAt = Date.now(); }
    });
    if (this.pipe) { this.pipe.kill(); this.pipe = null; }
    if (this.tape && (req.from != null || req.carry)) {
      const at = req.from != null ? this.tape.find(req.from, req.past != null, this.passes()) : await this.carryOn(req.ahead);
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
      if (this.standby && (this.useful(this.standby) || (src.placeholder && this.standby.healthy())) && (src.placeholder || this.canTake(this.standby.id))) this.promote(src.placeholder ? 'placeholder' : 'ended');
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
    const at = (req.live && this.liveEdge(src, req.past)) || this.cutTo(src) || await this.joinAt(src, req.ahead);
    if (this.closed) return res.destroy();
    return this.startPipe(res, src, at);
  }
  /** Is this copy passed on as it's sent? Then a response has to begin with a picture that is whole in itself, or the window's decoder dies
   *  of what follows (lib/tsguard.js). What is converted can begin anywhere: ffmpeg gets over it. */
  passes(src = this.active) {
    const o = this.opts, info = src && (live.probes.get(src.key) || {}).info;
    if (!info || !info.video) return true;
    if (o.reencode || live.isBrittle(src.key) || !live.copiesVideo(info, o.maxFps)) return false;
    return !(o.vsr && !this.vsrOff && vsr.plan(info, { mode: o.vsr, maxH: o.maxH, maxFps: o.maxFps, skip: o.vsrSkip }));
  }
  /** The pictures around byte `pos` of a connection, 25 s back and 5 s on (its ring may hold minutes): { l: [{ at, t (s), key, whole }], next } */
  around(src, pos) {
    const all = src.ring.filter((x) => x.epoch === src.epoch), here = all.find((x) => x.end > pos); if (!here) return null;
    const e = all.filter((x) => x.mt >= here.mt - 25000 && x.mt <= here.mt + 5000), begin = e[0].end - e[0].buf.length;
    const l = places(Buffer.concat(e.map((x) => x.buf)), true).filter((x) => x.pts != null).map((x) => ({ at: begin + x.pos, t: x.pts / 90000, key: x.key, whole: x.whole }));
    return { l, next: l.findIndex((x) => x.at >= pos), locate: (x) => src.locate(e[0].n, x.at - begin) };
  }
  /** Going on at byte `pos` of a connection: from the last picture before it that is whole in itself, as far as the player has the seconds
   *  in between in hand, to lay them over (`ahead`, s); else from the next one, if that comes soon. { n, off, overlap }, or null: from
   *  `pos` on, then. */
  stepBack(src, pos, ahead) {
    const near = this.passes(src) ? this.around(src, pos) : null; if (!near || near.next < 0) return null;
    const { l, next } = near, now = l[next].t, room = Math.min(20, (ahead || 0) - 3), later = l.slice(next).find((x) => x.whole), wait = later ? later.t - now : Infinity;
    if (wait >= 0 && wait < 0.5) return null;   // (it begins with that one anyway)
    const w = l.slice(0, next).filter((x) => x.whole).pop(), over = w ? now - w.t : 0;
    if (over > 0 && over <= room) return { ...near.locate(w), overlap: Math.round(over * 1000) / 1000 };
    return wait > 0 && wait <= 2.5 ? { ...near.locate(later), overlap: 0 } : null;
  }
  /** The channel's connection for a tune that starts on the tape. */
  async startSource() {
    const start = await this.pickStart();
    if (this.closed || this.active) return;
    this.active = this.source(start); this.switchNote = null;
    await this.connect();
  }
  /** A move to another broadcast than the one the player has in hand, back to the one picked or by the viewer's own choice: nothing to
   *  line up, and no reason to play out half a minute of the other one first. The player drops it and starts here at once. */
  cutTo(src) {
    const prev = this.lastPipe, n = this.switchNote;
    if (!n || !['right', 'manual'].includes(n.reason) || !prev || prev.src === src || this.sameAs(src.id, prev.src.id) !== false) return null;
    const at = this.liveEdge(src); if (!at) return null;
    diag.log('live.join', { key: src.key, how: 'cut', ms: 0 });
    return { ...at, how: 'cut' };
  }
  /** Back to live: from a cushion before the newest of what the connection sent (the player starts further on if that's more than it wants). */
  liveEdge(src, past = null) {
    const r = src.ring.filter((x) => x.epoch === src.epoch); if (!r.length || src.state !== 'live') return null;
    const back = Math.max(this.opts.backlog, src.via === 'hls' && src.target ? src.target * 2 + 4 : 0) + this.extra, run = this.tape && this.tape.runOf(src, src.epoch, src.pushed);
    if (run && run.t1 != null) { const t = run.t1 - back * 1000, w = this.passes(src), later = past != null && past > t, pos = later ? run.keyAfter(past, w) : run.posAt(t, w), e = r.find((x) => x.end > pos) || r[0], off = Math.max(0, pos - (e.end - e.buf.length)), at = run.timeAt(e.end - e.buf.length + off); return { n: e.n, off, overlap: 0, how: 'live', lead: later || at == null ? 0 : Math.max(0, t - at) / 1000 }; }
    const e = r.find((x) => x.mt >= Math.max(r[r.length - 1].mt - back * 1000, past || 0)) || r[r.length - 1], near = this.passes(src) ? this.around(src, e.end - e.buf.length) : null;
    const w = near && near.next >= 0 ? (past != null ? near.l.slice(near.next).find((x) => x.whole) : near.l.slice(0, near.next + 1).filter((x) => x.whole).pop()) : null;
    if (w) return { ...near.locate(w), overlap: 0, how: 'live', lead: Math.max(0, near.l[near.next].t - w.t) };
    return { n: e.n, off: 0, overlap: 0, how: 'live' };
  }
  /** The viewer is in the past and the response ended: what comes next on the tape. The same connection goes on at the next byte; at
   *  its end the next one is joined where its sound matches what the viewer got last, else at the moment that comes next. */
  async carryOn(ahead) {
    const prev = this.lastPipe, tape = this.tape; if (!prev || !prev.firstAt) return null;
    const run = prev.run || (prev.sentTo != null ? tape.runOf(prev.src, prev.epoch, prev.sentTo) : null), t = prev.lastMt;
    const whole = this.passes(run || undefined);
    // (a little earlier, laid over what the player has in hand, where a picture is whole in itself)
    const from = (r, pos, how) => { const at = r.timeAt(pos), w = whole && at != null ? r.posAt(at, true) : pos, over = w < pos ? (at - r.timeAt(w)) / 1000 : 0; return over > 0 && over <= Math.min(20, (ahead || 0) - 3) ? { run: r, pos: w, overlap: Math.round(over * 1000) / 1000, how } : { run: r, pos, how }; };
    if (run && tape.runs.includes(run) && prev.sentTo != null && (prev.sentTo < run.end || !run.over)) return from(run, prev.sentTo, 'continue');
    let next = run && tape.runs.includes(run) ? tape.after(run) : null;
    if (!next && run === tape.runs[tape.runs.length - 1]) {   // (nothing after it yet: the channel is being reconnected)
      const t0 = Date.now();
      while (!this.closed && !next && Date.now() - t0 < 20000) { await sleep(300); next = tape.after(run); }
    }
    if (!next) { const f = t != null ? tape.find(t) : null; return f && from(f.run, f.pos, 'clock'); }
    const tail = prev.tailBytes(), wait = Date.now();
    while (next.t1 != null && !next.over && next.t1 < (t || 0) && Date.now() - wait < Math.min(15000, Math.max(1500, (ahead - 4) * 1000 || 0))) await next.wait(500);
    if (tail && tail.length > 200_000) {
      const buf = await next.read(next.start, 40e6), t0 = Date.now(), j = buf && buf.length > 400_000 ? await align.joinPoint(tail, buf, { room: whole ? Math.min(20, (ahead || 0) - (Date.now() - wait) / 1000 - 3) : 0 }).catch(() => null) : null;
      if (j && j.aheadBy >= 0.5) { diag.log('live.join', { key: next.key, how: 'sound', tape: true, overlap: j.overlap, score: j.score, ms: Date.now() - t0 }); return { run: next, pos: next.start + j.pos, overlap: j.overlap, how: 'sound' }; }
    }
    diag.log('live.join', { key: next.key, how: 'clock', tape: true });
    return from(next, t != null && next.t0 != null && next.t0 < t ? next.posAt(t) : next.start, 'clock');
  }
  /** The copy playing has been quiet for a segment and 2 s, the player's cushion is getting short, and the standby is receiving
   *  the same broadcast now: move to it while there's still picture in hand. Waiting for the full silence (a segment and 6 s) left
   *  2-5 s on Dec 14, and the switch then needed 8-16 s: a freeze every time. With plenty buffered, waiting is still better (the
   *  copy usually comes back). */
  earlySwitch(a, now) {
    const sb = this.standby, buf = this.playerBuffer(), quiet = now - a.lastData;
    const after = a.via === 'hls' && a.target ? (a.target + 2) * 1000 : 4000;
    if (!this.useful(sb) || quiet < after || buf == null || buf >= 15 || now - this.switchedAt < 30000 || this.byHand(now) || !this.canTake(sb.id)) return false;
    diag.log('live.early', { key: a.key, quietS: Math.round(quiet / 1000), buffered: Math.round(buf), said: Math.round(this.buffered.s), saidS: Math.round((now - this.buffered.at) / 1000), standby: sb.key });
    blame(a.p, 'silent');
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
    const { code = 502, reason = 'Couldn’t play this channel.', kind = 'stopped', id, down, retry, home } = err || {};
    // kind: what the player can do about it (lib/livecopies.js); channel: the copy it's about; down: one copy on each provider that
    // doesn't answer at all; retry: tune again at once (e.g. without RTX Video Super Resolution after it failed to start)
    if (!res.headersSent) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: reason, kind, ...(home ? { home } : {}), ...(id ? { channel: id } : {}), ...(down && down.length ? { down } : {}), ...(retry ? { retry: true } : {}) })); } else res.end();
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
    const began = Date.now(), left = () => ahead - (Date.now() - began) / 1000;
    const tried = new Map();   // channel id -> how it failed
    let again = false;
    this.error = null;
    for (;;) {
      const src = this.active;
      // Playing went to another copy while this one was being asked (the player ran low, or the viewer asked): that one stands, and it is
      // the one to wait for. (Going on here put a third copy in its place, and left it running: see sweep())
      const moved = async () => {
        if (this.active === src || this.closed) return false;
        const s = this.active; diag.log('live.connect.moved', { from: src.key, to: s.key, state: s.state });
        if (s.state === 'connecting') await s.wait(live.FIRST_BYTE_MS());
        return true;
      };
      const others = (await this.nextCopies(src, tried, left())).length;
      if (await moved()) { if (this.active.state === 'live') return true; continue; }
      src.patience = again || !others ? 3 : 1;   // (nothing else to go to: this one is asked patiently)
      if (again) src.patience = 2;
      if (await src.open()) {
        for (const e of tried.values()) if (e.kind === 'network' && providers.providerOf(e.id) !== src.p) blame(providers.providerOf(e.id), 'fail');
        return true;
      }
      if (this.closed) return false;
      if (await moved()) { if (this.active.state === 'live') return true; continue; }
      // this computer has no internet: no copy can be had, and none is to blame. The same one is asked again as soon as it's back, for as
      // long as the player has a picture to show
      if (src.error && src.error.home) {
        const ms = this.played ? (left() - 1.5) * 1000 : 0;
        if (ms > 0 && await homenet.back(ms) && !this.closed) { lines.renew(); continue; }
        if (this.closed) return false;
        this.error = { ...src.error, down: providers.list(this.cfg).map((p) => [src.id, this.primary, ...this.alts].find((id) => providers.providerOf(id) === p.idx)).filter((id) => id != null) };
        return false;
      }
      tried.set(src.id, src.error || { kind: 'stopped', id: src.id, code: 502, reason: live.reasonFrom('') });
      const errors = [...tried.values()], e = tried.get(src.id);
      let next = e.kind === 'closed' && ahead > 8 ? undefined : (await this.nextCopies(src, tried, left()))[0];
      if (this.closed) return false;
      if (await moved()) { if (this.active.state === 'live') return true; continue; }
      if (next == null && !again && errors.length > 1 && errors.every((x) => x.kind === 'refused')) { again = true; tried.clear(); next = errors[0].id; }
      if (next == null) {
        if (this.played) this.hold(src, `no copy of it can be had (${e.kind})`);
        const down = errors.filter((x) => x.kind === 'network').map((x) => x.id);
        this.error = { ...livecopies.worst(errors), down: down.filter((id, i) => down.findIndex((x) => providers.providerOf(x) === providers.providerOf(id)) === i) };
        return false;
      }
      const sb = this.standby;
      diag.log('live.failover', { from: `live:${src.id}`, to: `live:${next}`, why: e.kind, standby: !!sb && sb.id === next, played: this.played, tier: this.tier(next), otherProvider: providers.providerOf(next) !== src.p });
      if (sb && sb.id === next && this.useful(sb)) { this.promote(e.kind); return true; }
      if (sb && (sb.id === next || sb.p === providers.providerOf(next))) { sb.close(); this.standby = null; }   // (its connection is wanted)
      src.close(); this.shun(src.id, e.kind === 'placeholder' ? 'placeholder' : 'failed');
      this.active = this.source(next);
      this.switchedAt = Date.now(); this.leftId = src.id;
      // (said only when a picture was lost: a copy that never started is nobody's business)
      if (this.lastPipe && this.lastPipe.firstAt) this.switchNote = { reason: e.kind, from: this.lastPipe.src.label, to: this.active.label };
    }
  }
  /** Something of this tune has been on screen. */
  get played() { return !!(this.lastPipe && this.lastPipe.firstAt); }
  /**
   * The copies that could play now, best first. The one rule for every move: at the start of a tune, when a copy fails or goes quiet,
   * and for the one kept standing by. (There used to be four, which disagreed: when a provider couldn't be reached one evening, the copy
   * that happened to be connected beat the game itself, and stayed for eight minutes.)
   *    1. the right broadcast before one not known to be, and that before another one
   *    2. one that hasn't just let the viewer down
   *    3. one standing by and receiving: no wait
   *    4. on the provider that isn't in trouble
   *    5. found by sound before found by name, then the player's order (the better picture and the more dependable provider first)
   * @param from   the copy in trouble (left out)
   * @param tried  copies not to ask again
   * @param frees  our connections that would be given up for it: they count as free
   * -> [{ id, tier, ready, bad }]
   */
  async copies({ from = this.active, tried = new Map(), frees = [this.active, this.standby] } = {}) {
    const busy = await this.recordingLoad(), rooms = new Map(), configured = new Set(providers.list(this.cfg).map((p) => p.idx));
    const room = async (p) => {
      if (!rooms.has(p)) { const ours = frees.filter((s) => s && s.p === p && s.release).length; rooms.set(p, (await providers.maxConnections(this.cfg, p)) - (busy.get(p) || 0) - providers.holding(p) + ours); }
      return rooms.get(p);
    };
    const out = [];
    for (const [i, id] of [...new Set([this.want, this.primary, ...this.alts])].entries()) {
      const p = providers.providerOf(id);
      if ((from && id === from.id) || tried.has(id) || !configured.has(p) || p === this.avoid) continue;
      const ready = !!this.standby && this.standby.id === id && this.useful(this.standby), tier = this.tier(id);
      // (a "coming up" card seen a moment ago; not for a channel that was playing until a moment ago: that one was closed by mistake)
      if (!ready && chanquality.placeholderSince(id, 600000) && !livedLately(id)) continue;
      if (!ready && (await room(p)) < 1) continue;
      const bad = !ready && (this.shunned(id) || !!livecopies.failing(id) || !!chanquality.failedRecently(id));
      out.push({ id, tier, ready, bad, k: [Math.max(1, tier), bad, !ready, !!from && p === from.p, tier, i].map(Number) });
    }
    return out.sort((a, b) => { const j = a.k.findIndex((x, n) => x !== b.k[n]); return j < 0 ? 0 : a.k[j] - b.k[j]; });
  }
  /** The copies to go to when `from` can't be had, best first. Until something of this tune has played, any copy will do. After that what
   *  playing may move to by itself (canTake), and as the picture runs out (`ahead`: the seconds the player has left) whatever there is. */
  async nextCopies(from, tried, ahead = 0) {
    return (await this.copies({ from, tried })).filter((c) => !this.played || this.canTake(c.id) || ahead <= (c.tier === 2 ? LAST_S : NOTHING_S)).map((c) => c.id);
  }

  /** Where in `src` the next response should start: lined up by sound with what the player got last, else by the clock. */
  async joinAt(src, ahead) {
    const prev = this.lastPipe;
    // never search longer than the player's cushion lasts (it said how much it has left): a search waiting for a standby that had
    // stopped too took 8.7 s while the cushion went from 11 s to under 1
    const budget = ahead > 0 ? Math.max(1500, (ahead - 5) * 1000) : 20000;
    const tail = prev && prev.tailBytes();
    if (!tail || tail.length < 200_000) return { n: src.epochStart, off: 0, overlap: 0, how: 'start' };
    // the same channel, reconnected, going on with the next segment: straight on if all of the ones before were sent
    if (prev.src === src && src.after && src.after.epoch === src.epoch && prev.epoch === src.epoch - 1 && !prev.run && prev.cursor.n === src.after.n && src.epochStart === src.after.n) {
      diag.log('live.join', { key: src.key, how: 'next', ms: 0 });
      return { n: src.epochStart, off: 0, overlap: 0, how: 'next' };
    }
    const t0 = Date.now();
    let alignMs = 0, tries = 0, looked = false;   // (looked: around where it should be)
    // known to carry a different broadcast: searching would only cost seconds of the player's cushion (7.7 s once)
    const known = prev.src !== src ? this.sameAs(src.id, prev.src.id) : null;
    // About where it is in the new copy, by the two clocks. The sound is looked for around there: a copy that was 40 s ahead had the place
    // further back than the half minute looked at, and was joined by the clock, 15 s early or late
    const spot = this.spotOn(src, prev), near = () => (spot != null && (apart(src.clock, spot) ?? -1) > 1 ? src.bytesNear(spot) : null);
    for (; tries < 6 && !this.closed && known !== false && Date.now() - t0 < budget; tries++) {
      const n0 = near(), at0 = n0 && n0.buf.length > 400_000 ? n0 : null, { first, buf } = at0 || src.epochBytes(JOIN_MS), end = src.ring.filter((x) => x.epoch === src.epoch && x.c != null && (!at0 || apart(x.c, spot) < 12)).pop(); looked = !!at0;
      const ta = Date.now();
      const j = buf.length > 400_000 ? await align.joinPoint(tail, buf, { room: this.passes(src) ? Math.min(20, (ahead || 0) - (Date.now() - t0) / 1000 - 3) : 0 }).catch(() => null) : null;
      alignMs += Date.now() - ta;
      if (j && j.aheadBy >= 0.5) {
        const at = src.locate(first, j.pos);
        if (prev.src !== src) { this.lineUp(src.id, prev.src.id, true); const c = end ? across(end.c, prev.lastC) : null; if (c != null) this.noteClocks(src.id, prev.src.id, c - j.aheadBy); }
        diag.log('live.join', { key: src.key, how: 'sound', overlap: j.overlap, score: j.score, aheadBy: j.aheadBy, ms: Date.now() - t0, alignMs, tries, tailMB: Math.round(tail.length / 1e5) / 10, mb: Math.round(buf.length / 1e5) / 10, sameSource: prev.src === src });
        return { ...at, overlap: j.overlap, how: 'sound' };
      }
      // the new source hasn't reached where the old one left off yet (it runs further behind live): wait for it to
      // (only while it's receiving: one that has stopped never gets there)
      const left = budget - (Date.now() - t0);
      if (j && left > 500 && src.fresh()) { await src.wait(Math.min(5000, left, (0.6 - j.aheadBy) * 1000 + 500)); continue; }
      if (!j && !looked && tries < 1 && src.state === 'live' && buf.length < 2_000_000 && left > 3000) { await src.wait(3000); continue; }   // too little yet
      break;
    }
    // Not there. With nothing to say where to look: the half minute before the newest one, once. Where the clocks said it and were wrong
    // (one began anew in the meantime): the newest half minute after all
    if ((looked || spot == null) && known !== false && !this.closed && Date.now() - t0 < budget) {
      const now = Date.now(), e = src.ring.filter((x) => x.epoch === src.epoch && now - x.t < (looked ? JOIN_MS : 2 * JOIN_MS) && (looked || now - x.t > JOIN_MS - 12000)), buf = Buffer.concat(e.map((x) => x.buf));
      const j = buf.length > 400_000 && (looked || now - e[0].t > JOIN_MS) ? await align.joinPoint(tail, buf, { room: this.passes(src) ? Math.min(20, (ahead || 0) - (now - t0) / 1000 - 3) : 0 }).catch(() => null) : null;
      if (j && j.aheadBy >= 0.5) {
        if (prev.src !== src) { this.lineUp(src.id, prev.src.id, true); const c = across(e[e.length - 1].c, prev.lastC); if (c != null) this.noteClocks(src.id, prev.src.id, c - j.aheadBy); }
        diag.log('live.join', { key: src.key, how: 'sound', again: looked ? 'newest' : 'older', overlap: j.overlap, score: j.score, aheadBy: j.aheadBy, ms: Date.now() - t0 });
        return { ...src.locate(e[0].n, j.pos), overlap: j.overlap, how: 'sound' };
      }
    }
    // No match: the same connection carries on from the byte after the last one sent; another source joins by the clock.
    if (prev.src === src && prev.epoch === src.epoch && prev.cursor.n >= src.base) {
      const back = prev.sentTo != null ? this.stepBack(src, prev.sentTo, ahead) : null;
      diag.log('live.join', { key: src.key, how: 'continue', ms: Date.now() - t0, ...(back ? { overlap: back.overlap } : {}) });
      return back ? { ...back, how: 'continue' } : { ...prev.cursor, overlap: 0, how: 'continue' };
    }
    // By the clock: the streams' own, where the two copies have been compared; else by when each piece was broadcast, as the playlists say.
    // (Not by when it arrived: a reconnected copy's first 30 s arrive in one burst, and joining by arrival started at the burst's
    // beginning, replaying 10-20 s the viewer had seen, again at every reconnect)
    const lastMt = prev.lastMt != null ? prev.lastMt : prev.lastSentAt || Date.now();
    const mine = (x) => x.epoch === src.epoch, after = (x) => { const s = spot != null ? apart(x.c, spot) : null; return s != null ? s : (x.mt - lastMt) / 1000; };   // (s past where the old one ended)
    // the copy hasn't reached that moment yet (it runs further behind): wait for it while the player's cushion allows, rather than
    // start it earlier and repeat
    for (;;) {
      const newest = src.ring.filter(mine).slice(-1)[0];
      const left = budget - (Date.now() - t0);
      if (!newest || after(newest) >= -0.5 || left < 1000 || !src.fresh() || this.closed) break;
      await src.wait(Math.min(left - 500, -after(newest) * 1000 + 500, 5000));
    }
    const e = src.ring.find((x) => mine(x) && after(x) >= -0.5) || src.ring.filter(mine).slice(-1)[0];
    const back = e ? this.stepBack(src, e.end - e.buf.length, (ahead || 0) - (Date.now() - t0) / 1000) : null;
    diag.log('live.join', { key: src.key, how: 'clock', ms: Date.now() - t0, ...(back ? { overlap: back.overlap } : {}), ...(known === false ? { known: 'different broadcast' } : {}), ...(spot != null ? { compared: true } : {}),
      ...(e ? { gapS: Math.round(after(e) * 10) / 10 } : {}) });
    return back ? { ...back, how: 'clock' } : { n: e ? e.n : src.n, off: 0, overlap: 0, how: 'clock' };
  }

  startPipe(res, src, at, carried) {
    if (this.closed || res.destroyed || this.response !== res) return res.destroy();
    const note = carried !== undefined ? carried : this.switchNote; this.switchNote = null;
    this.past = !!at.run;
    const before = this.lastPipe, p = this.pipe = this.lastPipe = new Pipe(this, res, src, at, note);
    p.unheard = () => { if (this.lastPipe === p) { this.lastPipe = before; if (note && !this.switchNote) this.switchNote = note; } };
  }

  /** Make the standby the active source. keepOld: the old one still works (a better picture, or the viewer's choice): it stays
   *  connected as the new standby. */
  promote(reason, keepOld = false) {
    const old = this.active, next = this.standby;
    this.active = next; this.active.role = 'active'; this.standby = null; this.switchedAt = Date.now(); this.leftId = old.id;
    if (['stalls', 'slow', 'silent', 'ended', 'failed', 'placeholder', 'holes'].includes(reason)) this.leftFor.set(old.id, Date.now());
    if (keepOld && old.healthy()) { old.role = 'standby'; this.standby = old; }
    else { old.close(); this.shun(old.id, reason === 'ended' && old.state === 'failed' ? 'failed' : reason); }   // (moved off for a recording: nothing wrong with it)
    this.standbyAt = Date.now() - 6000;   // a new standby in ~2 s (tick), not 8
    this.chose(reason, next.id);
    this.carrySync(old, next);
    this.switchNote = { reason, from: old.label, to: next.label };
    diag.log('live.switch', { reason, from: `live:${old.id}`, to: `live:${next.id}`, fromProvider: old.p + 1, toProvider: next.p + 1, oldWas: old.state, tier: this.tier(next.id), name: providers.nameOf(next.id).slice(0, 80) });
  }
  /** The viewer moved by hand: it stands (byHand), and if that copy carries something else, that's what they want to see now. */
  chose(reason, id) {
    if (reason !== 'manual') return;
    this.handAt = Date.now();
    if (!this.right(id)) { diag.log('live.want', { was: `live:${this.want}`, now: `live:${id}` }); this.want = id; }
  }
  /** Switch now (ending the response; the player asks again and is joined onto the new source). */
  switchTo(reason, keepOld) {
    if (!this.standby || !this.standby.healthy()) return false;
    if (reason === 'stalls') blame(this.active.p, 'stalls');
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
    const all = await this.copies({ from: null }), first = all.find((c) => c.id === this.primary);
    if (first && !livecopies.failing(this.primary)) return this.primary;
    const next = all.find((c) => c.id !== this.primary && !c.bad && (!first || c.tier < 3));   // (first: it could be asked, it only failed lately)
    return next ? next.id : this.primary;
  }
  async recordingLoad() {
    const offline = require('./offline'), m = new Map();
    for (const a of offline.active.values()) if (a.kind === 'rec' && a.channelId != null) { const p = providers.providerOf(a.channelId); m.set(p, (m.get(p) || 0) + 1); }
    return m;
  }
  /** The best copy to keep ready, on a provider with a connection to spare. @param instead  the standby it would replace */
  async pickStandby({ instead = null } = {}) {
    if (this.cfg.liveBackup === 'off') return null;
    const list = await this.copies({ frees: instead ? [instead] : [] });
    // (making room for a recording: a copy that failed a minute ago is still worth a try)
    const c = list.find((x) => (!x.bad || this.avoid != null) && !(instead && (x.id === instead.id || x.tier === 3)));
    if (c) return c.id;
    // the same channel on its own provider, on a plan with a connection to spare: covers a dropped connection, not an outage
    const a = this.active;
    if (a.id !== this.primary || list.some((x) => providers.providerOf(x.id) === a.p)) return null;
    return (await providers.maxConnections(this.cfg, a.p)) - ((await this.recordingLoad()).get(a.p) || 0) - providers.holding(a.p) >= 1 ? a.id : null;
  }
  async startStandby(which = null) {
    const id = which != null ? which : await this.pickStandby();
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
    this.sweep(now);
    const a = this.active;
    if (!a || !(this.pipe || this.past || now < (this.keepUntil || 0)) || this.busy) return;
    // Nothing comes in when it should: is it this computer's own internet? While it is, everything stays as it stands. The connections go
    // on asking by themselves, nobody is blamed, and there is nothing better to move to.
    const late = [a, this.standby].some((s) => s && s.overdue());
    if (late && now - (this.askedAt || 0) > 4000) { this.askedAt = now; homenet.check().then(() => { if (homenet.weak && !homenet.down) this.weakAt = Date.now(); }).catch(() => {}); }
    if (homenet.down) { this.dryFrom = 0; return; }
    this.busy = true;
    try {
      // the viewer is in the past (or paused), so nobody asks for the channel when its connection ends: it's opened again here, for the tape
      const alone = this.past || (now < (this.keepUntil || 0) && (!this.pipe || this.pipe.finishing));
      if (alone && ['ended', 'failed'].includes(a.state) && !(this.useful(this.standby) && this.canTake(this.standby.id))) {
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
      if (a.state === 'live' && a.quiet(now) > a.silentMs() && !this.holdQuiet(a, now)) {
        if (a.heldSince) { diag.log('live.quiet.gaveup', { key: a.key, quietS: Math.round((now - a.lastData) / 1000), heldS: Math.round((now - a.heldSince) / 1000), buffered: Math.round(this.playerBuffer() || 0) }); a.heldSince = 0; }
        const sb = this.standby, fresh = this.useful(sb);
        diag.log('live.source.silent', { key: a.key, secs: Math.round((now - a.lastData) / 1000), via: a.via, standby: sb ? (fresh ? 'receiving' : sb.healthy() ? 'quiet too' : sb.state) : null });
        blame(a.p, 'silent');
        if (!homenet.recent()) live.noteQuiet(a.key, a.via);
        if (fresh && this.canTake(sb.id)) this.switchTo('silent');
        else if (!(await this.rescue(a))) { if (fresh) this.hold(a, 'standby not known to carry this broadcast'); a.drop(); this.endPipe(); }
      } else if (a.state === 'live' && this.earlySwitch(a, now)) {
        // switched before the player's cushion ran low (earlySwitch)
      } else if ((a.state === 'ended' || a.state === 'failed') && (this.past || (this.pipe && !this.pipe.finishing))) {
        if (a.state === 'ended') blame(a.p, 'silent');
        const sb = this.standby;
        if (!(sb && this.canTake(sb.id) && this.switchTo(a.state))) { if (sb) this.hold(a, 'standby not known to carry this broadcast'); this.endPipe(); }
      } else if (a.slow() && !this.byHand(now) && (now - this.slowAt > 90000 || (this.slowSoon && now - this.slowLook > 5000))) {
        // still sending, but slower than the broadcast plays: move to the standby (the slow one stays, as the standby), but only when it
        // pays: that one holds more of the broadcast than the player has, or keeps up where this one doesn't (staying()), and the player's
        // cushion is getting short. A switch is a join, and joins are where streams died: 18 slow switches started two of the four
        // reconnect storms in one report, mostly at a lag of about 6 s with 20+ s buffered.
        const s = this.standby, buf = this.playerBuffer(), more = s ? this.reach(s) : null;
        const why = this.staying(a, s) || (buf != null && buf >= PLENTY_S ? `player has ${Math.round(buf)} s buffered` : '');
        const ok = !why, first = now - this.slowAt > 90000;
        // (not worth moving for yet: looked at again every 5 s, as the player's cushion drains. It was 90 s, and ran out in between)
        this.slowLook = now; this.slowSoon = !ok && !!s;
        if (first || ok) this.slowAt = now;
        if (first || ok) diag.log('live.slow', { key: a.key, lag: a.lag, via: a.via, standby: s ? s.key : null, switching: ok, ...(why && s ? { why } : {}), ...(more != null ? { ahead: more } : {}), ...(buf != null ? { buffered: Math.round(buf) } : {}) });
        if (first) blame(a.p, 'slow');
        if (ok) this.switchTo('slow', true);
      }
      if (this.active === a) this.leaveHoles(a, now);
      if (this.active === a && !this.right(a.id)) await this.goBack(a, now);
      // keep a standby ready (not in the first seconds of a channel, and not straight after one failed)
      const s = this.standby;
      if (s && (s.state === 'ended' || s.state === 'failed' || (s.state === 'live' && s.quiet(now) > s.silentMs() + 10000))) {
        diag.log('live.standby.lost', { key: s.key, state: s.state }); this.shun(s.id, s.state === 'failed' ? (s.placeholder ? 'placeholder' : 'failed') : 'lost'); s.close(); this.standby = null; this.standbyAt = now - 4000;
      }
      // how long the standby has been receiving steadily (keeping up): a copy left in trouble is only gone back to once it has for a while
      if (this.standby) { const sb2 = this.standby; if (sb2.fresh() && sb2.lag < 2) sb2.goodSince = sb2.goodSince || now; else sb2.goodSince = 0; }
      if (this.standby) this.standby.need = this.past ? null : this.spotOn(this.standby, this.pipe);
      if (now - (this.toldAt || 0) > 60000) { this.toldAt = now; this.tell(a, this.standby).catch(() => {}); }
      // compare the standby with what the viewer gets, in the background (its own pace: it decodes sound)
      if (this.standby && !this.lining) this.checkLineup().catch(() => {});
      if (!this.standby && a.firstData && now - a.firstData > 4000 && a.settled && now - this.standbyAt > 8000) { this.standbyAt = now; this.startStandby().catch(() => {}); }
      // A clearly better picture on the standby (measured from its own data) that lines up with this one: moved to, seamlessly. That
      // includes going back to a better copy that was left in trouble (a switch to a 720p30 backup used to stick for the whole
      // tune), but only once it has been receiving steadily for 2 minutes, and at least 3 minutes after it was left: never straight
      // back (the player asked to leave a stalling 1080p feed for a 720p one once, and was moved straight back the same second).
      // A minute apart at most, four times a tune.
      const sb = this.standby, left = this.leftFor.get(sb ? sb.id : -1) || 0;
      const steady = sb && sb.goodSince ? now - sb.goodSince : 0;
      if (sb && this.pipe && !this.past && !this.byHand(now) && this.right(sb.id) === this.right(a.id) && (this.upgrades || 0) < 4 && now - (this.upgradeTried || 0) > 60000 && now - this.switchedAt > 60000 && sb.healthy()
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

  /** For the report, once a minute: how each copy is doing, what the player has in hand, and how well the Wi-Fi comes in. (Both slow at
   *  once points at this end, or at where both get it from; one alone, at that provider.) */
  async tell(a, s) {
    const of = (x) => ({ via: x.via, pace: x.pace ? x.pace() : null, lag: x.lag, quietS: Math.round((Date.now() - x.lastData) / 1000) });
    const now = { key: a.key, provider: a.p + 1, ...of(a), ...(s ? { standby: s.key, standbyProvider: s.p + 1, standbyIs: s.state === 'live' ? of(s) : s.state, more: this.reach(s) } : {}), buffered: this.past ? null : Math.round(this.playerBuffer() ?? -1) };
    const wifi = await homenet.signal().catch(() => null);
    if (!this.closed) diag.log('live.copies', { ...now, ...(wifi != null ? { wifi } : {}) });
  }

  /** The copy playing keeps lacking stretches: over to the standby, if that one has clearly more of the broadcast. (Both often come from the
   *  same place, but what gets lost on the way to each isn't the same.) At most once a minute; the one left stays as the standby. */
  leaveHoles(a, now) {
    const s = this.standby, ra = a.missing ? a.missing() : 0;
    if (!(ra >= 0.03) || a.holes.found.length < 2 || !s || !this.pipe || this.past || this.byHand(now) || now - (this.holesAt || 0) < 60000) return;
    const rs = s.missing(), why = !s.fresh() ? 'standby not receiving' : rs == null ? 'standby not looked at for long enough' : !this.canTake(s.id) ? 'standby not known to carry this broadcast' : rs > ra / 2 ? 'standby lacks as much' : '';
    if (why && now - (this.holesSaid || 0) < 60000) return;
    this.holesSaid = now;
    diag.log('live.holes.look', { key: a.key, share: Math.round(ra * 100), standby: s.key, standbyShare: rs == null ? null : Math.round(rs * 100), switching: !why, ...(why ? { why } : {}) });
    if (!why && this.switchTo('holes', true)) this.holesAt = now;
  }
  /** A stand-in plays (another broadcast, as the one picked couldn't be had): back to the right one as soon as it can be had. Its
   *  playlist is looked at every ten seconds, which takes no connection. When it answers again, and moves on, it's connected as the
   *  standby and playing goes over to it once it has been receiving for a few seconds; or straight to it, when it needs the stand-in's
   *  own connection. */
  async goBack(a, now) {
    const sb = this.standby;
    if (sb && this.right(sb.id)) {   // (one that was left in trouble has to show first that it's over: a new segment or two)
      const steady = sb.goodSince ? now - sb.goodSince : 0;
      if (sb.fresh() && sb.firstData && now - sb.firstData > 4000 && (!this.leftFor.has(sb.id) || steady > 15000)) this.switchTo('right');
      return;
    }
    if (!a.firstData || now - a.firstData < 5000 || now - (this.lookedAt || 0) < 10000) return;
    this.lookedAt = now;
    const c = (await this.copies()).find((x) => x.tier <= 1);   // (one that failed a minute ago included: that's what this is about)
    if (!c || this.closed || this.active !== a) return;
    const list = this.cfg.liveFormat !== 'ts' && live.hlsWorth(`live:${c.id}`) ? providers.liveUrl(this.cfg, c.id, 'm3u8') : '';
    if (!list) {   // (no playlist to look at: it's tried out beside what plays, twice a minute, if it has a provider of its own)
      if (providers.providerOf(c.id) === a.p || now - (this.triedBack || 0) < 30000) return;
      this.triedBack = now; this.bad.delete(c.id); this.leftFor.delete(c.id);
      if (this.standby) { this.standby.close(); this.standby = null; }
      this.standbyAt = now; this.startStandby(c.id).catch(() => {});
      return;
    }
    const look = await hls.inspect(list, { ua: PROVIDER_UA, key: String(c.id) }).catch(() => null);
    if (this.closed || this.active !== a) return;
    const was = this.looked && this.looked.id === c.id ? this.looked : null, seq = look && !look.complete && look.segments ? look.seq : null;
    this.looked = { id: c.id, seq };
    if (!was || (was.seq == null) !== (seq == null)) diag.log('live.back.look', { key: String(c.id), answers: !!look, segments: look ? look.segments : 0 });
    if (!was || seq == null || seq === was.seq) return;   // (still the same last segment: it answers, but it has stopped)
    this.looked = null; this.bad.delete(c.id); this.leftFor.delete(c.id);
    if (providers.providerOf(c.id) === a.p) { this.standIn = a.id; this.backAt = now; return this.moveTo(a, c.id, 'right'); }
    if (this.standby) { this.standby.close(); this.standby = null; }
    this.standbyAt = now;
    this.startStandby(c.id).catch(() => {});
  }
  /** The copy playing went quiet and the standby isn't receiving either: the feed both providers carry stalled at its source.
   *  Another feed of the channel or game (another network's broadcast of the game, another slot) plays instead: on the playing
   *  copy's provider, whose connection is freed for it, or one with a connection to spare; at most once a minute. */
  async rescue(a) {
    if (Date.now() - (this.rescuedAt || 0) < 60000) return false;
    const c = (await this.copies({ from: a, frees: [a] })).find((x) => !x.bad && !(this.standby && x.id === this.standby.id) && this.canTake(x.id));
    if (!c || this.closed) return false;
    this.rescuedAt = Date.now();
    diag.log('live.rescue', { from: a.key, to: String(c.id), standby: this.standby ? this.standby.key : null, tier: c.tier, name: providers.nameOf(c.id).slice(0, 80) });
    this.shun(a.id, 'silent'); this.leftFor.set(a.id, Date.now());
    this.moveTo(a, c.id, 'rescue');
    return true;
  }
  /** Playing moves from `a` to a copy that isn't connected yet, on a connection of its own. */
  moveTo(a, id, reason) {
    if (this.standby && this.standby.p === providers.providerOf(id) && this.standby.p !== a.p) { this.standby.close(); this.standby = null; }   // (its connection is wanted)
    a.close();
    const next = this.active = this.source(id);
    this.switchedAt = Date.now();
    this.switchNote = { reason, from: a.label, to: next.label };
    diag.log('live.switch', { reason, from: `live:${a.id}`, to: `live:${id}`, fromProvider: a.p + 1, toProvider: next.p + 1, oldWas: 'closed', tier: this.tier(id) });
    // opened at once, before anything can wait: the player's reconnect found it not yet opened and opened it too. (A provider still
    // counting the just-closed connection is ridden out by the connect's own retries.)
    next.open().catch(() => {});      // the player's next request waits for it to connect (serve)
    this.endPipe();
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
  /** Lip-sync between the active copy and a standby carrying the same broadcast: measured once, then every 5 minutes. More than a quarter of
   *  a second counts once it has been measured twice: copies hardly ever differ by that much, and a wrong figure puts the sound out of step
   *  for as long as the channel is on. */
  async measureSync(a, s, tail) {
    const prev = this.av.get(s.id);
    if (prev && prev.vs === a.id && Date.now() - prev.at < 5 * 60000) return;
    const why = {}, t0 = Date.now(), r = await align.avOffset(tail, s.epochBytes().buf, why).catch((e) => { why.why = String(e.message || e).slice(0, 80); return null; });
    if (this.closed || this.standby !== s || this.active !== a) return;
    const sure = !!r && (Math.abs(r.rel) <= 0.25 || (!!prev && prev.vs === a.id && Math.abs(prev.once - r.rel) < 0.06));
    if (r) this.av.set(s.id, { vs: a.id, rel: sure ? r.rel : null, once: r.rel, at: Date.now() - (sure ? 0 : 4.5 * 60000) });   // (unclear: tried again at the next check, not in 5 minutes)
    if (r) diag.log('live.avsync', { key: a.key, standby: s.key, relMs: Math.round(r.rel * 1000), audioScore: r.audioScore, videoScore: r.videoScore, ...(sure ? {} : { once: true }), ms: Date.now() - t0 });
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
      const t0 = Date.now(), between = across(s.clock, pipe.lastC), r = await align.lineup(tail, s.epochBytes().buf).catch(() => null);
      if (this.closed || this.standby !== s || this.active !== a) return;
      // a standby falling behind real time can drift out of reach of the comparison: not a sign of another broadcast
      if (r && !r.same && (s.lag >= 4 || a.lag >= 4)) { diag.log('live.lineup', { key: a.key, standby: s.key, same: null, why: s.lag >= 4 ? 'standby behind' : 'behind itself', lag: Math.max(s.lag, a.lag) }); return this.lines.set(s.id, { vs: a.id, at: Date.now(), same: null }); }
      if (!r) { this.lines.set(s.id, { vs: a.id, at: Date.now(), same: null }); return; }
      const prevLn = this.lines.get(s.id);
      if (r.same) {
        this.differs.delete(s.id);
        if (between != null) this.noteClocks(s.id, a.id, between - r.aheadBy);
        this.lines.set(s.id, { vs: a.id, at: Date.now(), same: true, aheadBy: r.aheadBy });
        this.lineUp(s.id, a.id, true);
        await this.measureSync(a, s, tail);
      } else {
        // twice in a row; three times for a copy that lined up before (broadcasts rarely change under a channel)
        const n = (this.differs.get(s.id) || 0) + 1, need = this.sameAs(s.id, a.id) ? 3 : 2; this.differs.set(s.id, n);
        this.lines.set(s.id, { vs: a.id, at: Date.now(), same: n >= need ? false : null });
        if (n >= need) this.lineUp(s.id, a.id, false);
      }
      if (!prevLn || prevLn.same !== this.lines.get(s.id).same) diag.log('live.lineup', { key: a.key, standby: s.key, same: this.lines.get(s.id).same, score: r.score, aheadBy: r.aheadBy, ms: Date.now() - t0 });
      // (while a stand-in plays, the one that differs from it is the one to go back to)
      if (this.sameAsActive(s.id) === false && this.right(a.id) && this.tier(s.id) > 1 && Date.now() - this.rotatedAt > 60000) await this.rotateStandby(s);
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
    this.ahead0 = Math.max(0, (session.ahead0 || 0) - (at.overlap || 0)); this.cuts = [];   // (what the player had in hand as this began; where holes were closed up)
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
  /** A hole of `gap` s after `out` s of this response: closed up (the picture goes straight on) as long as the player keeps enough in hand
   *  without those seconds. Otherwise the last picture stays for that long, and the reserve with it. */
  maySkip(gap, out) {
    if (this.run || this.session.past) return true;
    const { src } = this, now = Date.now(), t = this.firstAt ? (now - this.firstAt) / 1000 : 0;
    const said = t > 20 ? this.session.playerBuffer() : null, have = said != null ? said : this.ahead0 + out - t;
    const coming = this.lastMt ? Math.max(0, (now - this.lastMt) / 1000 - (src.target || 0)) : 0;   // (the opening backlog, still on its way)
    return have + coming - gap >= (src.via === 'hls' && src.target ? Math.max(12, src.target * 1.5) : 5);
  }
  async start(at, note) {
    const { src, res, session } = this, { maxH, maxFps, vsr: vsrMode, vsrSkip } = session.opts;
    const delayMs = (session.opts.delayMs || 0) + session.effectiveDelay(src.id);   // (the viewer's audio delay for this channel, or the switch's)
    const seen = await src.info(), info = session.opts.reencode || live.isBrittle(src.key) ? { ...seen, noCopy: true } : seen;   // (the window can't show it as it's sent)
    if (!this.stopped) await gpuenc.detect();
    if (vsrMode && !this.stopped) await vsr.detect();
    // (stopped before it began: nothing else will answer on this response, and a player left without an answer waits for minutes)
    if (this.stopped || session.closed || res.destroyed) { if (!res.headersSent) res.destroy(); return; }
    // RTX Video Super Resolution (lib/vsr.js), when the player asks for it and this channel has fewer lines than it can be enlarged to
    const up = vsrMode && !session.vsrOff ? vsr.plan(info, { mode: vsrMode, maxH, maxFps, skip: vsrSkip }) : null;
    const copy = !up && live.copiesVideo(info, maxFps);
    const encoder = up || (!copy && gpuenc.useGpu()) ? 'nvenc' : 'cpu';
    // passed on as it is: without the pictures the window's decoder would give up on (lib/tsguard.js)
    const guard = copy && info.video === 'h264' ? new TsGuard({ onDrop: (x) => { if (x.gaveUp || guard.times <= 20) diag.log('live.damaged', { key: src.key, ...x, times: guard.times }); } }) : null;
    this.guard = guard;
    const holes = new TsHoles({ skip: (gap, out) => this.maySkip(gap, out), onHole: (h) => { if (h.skipped && this.cuts.length < 600) this.cuts.push([Math.round(h.out * 10) / 10, Math.round(h.gap * 10) / 10]); } });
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
      diag.log('live.firstbyte', { key: src.key, ms: Date.now() - tf, mode: entry.mode, via: src.via, video: info.video || '', audio: info.audio || '', fps: info.fps || null, provider: src.p + 1, join: at.how || 'start', ...(guard && guard.began ? { begins: guard.began } : {}), ...(maxFps && !copy ? { fpsCap: maxFps } : {}), ...(up ? { vsr: `${up.mode} ${info.height}>${up.outH}` } : {}) });
      if ((this.stopped && !this.finishing) || res.destroyed) return;
      const st = session.status();
      res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store',
        'x-at': this.at != null ? String(Math.round(this.at)) : '', 'x-tape': session.tape ? (this.run ? 'past' : '1') : '',
        'x-segment-seconds': src.via === 'hls' && src.target ? String(src.target) : '',
        'x-source-fps': String(info.fps || ''), 'x-fps-capped': maxFps && !copy && info.fps > maxFps + 1 ? '1' : '',
        'x-join-overlap': at.overlap ? String(at.overlap) : '', 'x-lead': at.lead > 0.3 ? at.lead.toFixed(2) : '', 'x-join': at.how || '',
        'x-provider': encodeURIComponent(src.label), 'x-provider-idx': String(src.p), 'x-channel': String(src.id), 'x-mode': entry.mode,
        'x-switched': note ? encodeURIComponent(note.reason) : '', 'x-standby': st.standby ? encodeURIComponent(st.standby.label) : '',
        'x-stand-in': st.standIn ? '1' : '',   // (another broadcast than the one picked, which can't be had right now)
        'x-cushion': session.extra ? String(session.extra) : '',
        // RTX Video Super Resolution: what it does with this channel ("720>1080"), or "no" when it was asked for and the channel doesn't need it
        'x-vsr': up ? `${info.height}>${up.outH}` : vsrMode && session.vsrOff ? 'off' : vsrMode ? 'no' : '', 'x-source': vsr.formatKey(info) });
      this.unheard = null;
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
    const write = async (raw) => {
      const whole = holes.push(raw), buf = guard ? guard.push(whole) : whole;
      if (!buf.length || ff.stdin.write(buf)) return;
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
          if (this.run) { this.lastC = null; entry.past = true; if (session.pipe === this) session.past = true; diag.log('live.tape', { key: src.key, behindS: Math.round((Date.now() - this.lastMt) / 1000) }); continue; }
          this.cursor = { n: src.base, off: 0 };
        }
        const i = this.cursor.n - src.base;
        if (i < src.ring.length) {
          const e = src.ring[i];
          if (e.epoch !== this.epoch) break;            // a new connection: its timestamps needn't carry on; end, the player rejoins
          const buf = this.cursor.off ? e.buf.subarray(this.cursor.off) : e.buf;
          this.cursor = { n: e.n + 1, off: 0 }; this.lastMt = e.mt; if (e.c != null) this.lastC = e.c;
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
    try { const last = holes.end(); if (guard) { ff.stdin.write(guard.push(last)); ff.stdin.write(guard.end()); } else ff.stdin.write(last); ff.stdin.end(); } catch { /* closed */ }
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
  /** (One that ends before the player got anything of it: what the player has is still from the one before, so the next one is lined up with
   *  that, and says what this one was to say: which provider it is on now, and why.) */
  kill() { this.stopped = true; if (this.unheard) { this.unheard(); this.unheard = null; } if (this.ff) { try { this.ff.kill('SIGKILL'); } catch { /* gone */ } } if (this.entry) health.untrack(this.entry); this.src.wake(); if (this.session.pipe === this) this.session.pipe = null; }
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

module.exports = { Pipe, serve, get, playing, closeAll, activeProviders, reserve, moveOff, Source, Session, _sessions: sessions, _pairs: broadcasts._facts, _livedAt: livedAt, DRY_MS };
