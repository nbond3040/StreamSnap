'use strict';
/* Feeds a converted (fragmented MP4) stream into the video element through Media Source Extensions instead of handing the browser the
   URL. Handed a URL, the browser keeps only ~2.5 s of a stream like this ready, can't seek inside it, and may drop and re-request it;
   fed this way, the player decides: it keeps up to `ahead` seconds ready (so a slow patch at the provider or a busy moment here doesn't
   reach the screen), seeking inside what's loaded is instant, and when the connection ends early it carries on from the end of the
   buffer by itself.

   MseFeed(video, {
     url(at): string            stream URL from the keyframe before `at` seconds on. It carries the film's own times, CLOCK_LEAD s added
                                (server.js, compatArgs), so what arrives lands in its place whichever keyframe it begins with
     start: number              where to begin playing
     duration: number           length of the whole title, for knowing when an ending is the real end
     mime: string               e.g. 'video/mp4; codecs="avc1.640028,opus"'
     onOpen(), onBytes(u)       a stream begins, and its bytes as they come (hearing.js takes the sound out of them)
     onFatal(err)               the browser refused the stream: the caller falls back to plain playback
     onShort(at)                the video ends here, sooner than `duration` says
   })                           -> { stop(), hold(), go(), buffered(at) }   timeline inside the element: the film's */
function MseFeed(video, o) {
  const CLOCK_LEAD = 10;
  const ahead = o.ahead || 120, behind = o.behind || 30;
  // The browser also caps how much a video buffer may hold: 150 MB, or 320 in the app's own window on a computer with 8 GB or more
  // (desktop/main.cjs). So "ahead" is limited by size too, by what is really loaded. 240 MB are two minutes of a good Blu-ray copy: an opening of
  // 90 seconds is loaded to its end when Skip intro is pressed. With 100 MB it hardly ever was, and every skip opened the stream anew.
  // (`room`: this browser was full with less than that once.)
  const BUDGET = () => o.budget || Math.min(MseFeed.room, (typeof navigator !== 'undefined' && navigator.deviceMemory >= 8 ? 240 : 100) * 1024 * 1024);
  let appended = 0, appendedSecs = 0, marks = [];           // marks: [loaded up to here, bytes that brought it there], oldest first
  const bytesPerSec = () => (appendedSecs > 5 ? appended / appendedSecs : 0);
  /** Bytes of what's loaded now. */
  const held = () => { const b = sb.buffered; if (!b.length) return 0; const from = b.start(0); while (marks.length && marks[0][0] <= from) marks.shift(); return marks.reduce((n, m) => n + m[1], 0); };
  const enough = () => { const s = bufEnd() - video.currentTime; return s > ahead || (s > 15 && held() > BUDGET()); };
  const ms = new MediaSource();
  let holding = null, letOn = null;                         // while nobody wants more of it (hold)
  let feedStarted = 0, sb = null, stopped = false, ac = null, objectUrl = URL.createObjectURL(ms), restarts = 0;
  const sleep = (ms2) => new Promise((r) => setTimeout(r, ms2));
  let rouse = null;                                         // (enough is loaded, so it rests: a jump may change that)
  const nap = (ms2) => new Promise((r) => { const t = setTimeout(r, ms2); rouse = () => { clearTimeout(t); r(); }; });
  const jumped = () => { if (rouse) rouse(); };
  if (video.addEventListener) video.addEventListener('seeking', jumped);
  const dlog = (type, f) => { if (typeof Diag !== 'undefined') Diag.log(type, f); };

  let keys = [];                                            // when the whole pictures loaded so far are shown (MseFeed.pictures), in order
  const key = (t) => { t -= CLOCK_LEAD; let i = keys.length; while (i && keys[i - 1] > t + 0.001) i--; if (!i || Math.abs(keys[i - 1] - t) > 0.001) keys.splice(i, 0, t); };
  const bufEnd = () => { const b = sb && sb.buffered; return b && b.length ? b.end(b.length - 1) : 0; };
  const waitIdle = () => (sb && sb.updating ? new Promise((r) => sb.addEventListener('updateend', r, { once: true })) : Promise.resolve());

  async function append(buf) {
    for (let tries = 0; ; tries++) {
      await waitIdle();
      if (stopped) return;
      if (holding) throw new Error('held');
      const before = sb.buffered.length ? bufEnd() : null;
      try {
        sb.appendBuffer(buf); await waitIdle(); appended += buf.length;
        if (sb.buffered.length) { const first = sb.buffered.start(0); appendedSecs += Math.max(0, bufEnd() - (before == null ? first : before)); if (before == null) begin(first); }
        marks.push([bufEnd(), buf.length]);
        return;
      }
      catch (e) {
        if (e.name !== 'QuotaExceededError') throw e;
        // The browser's memory for this is full. What was watched makes room, and until it does the piece waits here: left out, as it was after
        // three tries, it took the pictures around it along, and the browser gave up on the video for it a moment later.
        if (!tries) { MseFeed.room = Math.min(MseFeed.room, held() * 0.8); dlog('mse.full', { mb: Math.round(held() / 1e6), ahead: Math.round(bufEnd() - video.currentTime), at: Math.round(video.currentTime) }); }
        if (tries > 40 && !video.paused && video.readyState < 3) throw new Error('No room for the stream.');
        await evict(tries ? 2 : 5);
        await sleep(tries ? 500 : 50);
      }
    }
  }
  /** Some files' times begin later than 0, others have nothing at the very spot: begin where there is something, instead of waiting for what never comes. */
  function begin(first) {
    const gap = first - video.currentTime;
    if (gap > (video.currentTime > 1 ? 0.04 : 0.5) && gap < 30) { dlog('mse.begin', { at: Math.round(video.currentTime), first: Math.round(first * 100) / 100 }); video.currentTime = first + 0.01; }
  }
  /**
   * Let go of what was watched, up to `keep` seconds ago. A browser doesn't stop at the time it is given: pictures that build on one it removes
   * are of no use, so it removes on to the next whole picture. Those are 10.4 s apart in many releases, so "all but the last 10 s" took the
   * next 0.4 s along with it, now and then: a picture stood still for that long, and the ones after it were never shown. So it is given the time of
   * a whole picture that has gone by. And one that is loaded stays, for what is still to come builds on it.
   */
  async function evict(keep = behind) {
    if (!sb || !sb.buffered.length) return;
    const blind = !keys.length, cut = Math.min(video.currentTime - (blind && keep >= 10 ? 30 : keep), bufEnd() - 1);
    const to = blind ? cut : keys.filter((k) => k <= cut).pop();
    if (!(to > 1) || sb.buffered.start(0) >= to - 0.05) return;
    await waitIdle();
    try { sb.remove(0, blind ? to : to - 0.02); await waitIdle(); keys = keys.filter((k) => k >= to); } catch { /* nothing to remove */ }
  }

  /** Read one HTTP stream into the buffer; true when it reached the real end of the title. */
  async function feedFrom(at) {
    ac = new AbortController();
    const res = await fetch(o.url(at), { signal: ac.signal });
    if (!res.ok || !res.body) { if (res.body) res.body.cancel().catch(() => {}); throw new Error(`The stream answered ${res.status}`); }
    const reader = res.body.getReader();
    if (o.onOpen) o.onOpen();
    feedStarted = Date.now();
    let pending = [], size = 0, look = MseFeed.pictures(key);
    const flush = async () => { if (!size) return; const b = new Uint8Array(size); let p = 0; for (const c of pending) { b.set(c, p); p += c.length; } pending = []; size = 0; await append(b); };
    for (;;) {
      const { value, done } = await reader.read();
      if (stopped) { reader.cancel().catch(() => {}); return true; }
      if (done) { await flush(); dlog('mse.streamEnd', { from: Math.round(at), loadedTo: Math.round(bufEnd()), mbPerMin: Math.round(bytesPerSec() * 60 / 1e6) }); break; }
      if (o.onBytes) o.onBytes(value);
      if (look) try { look(value); } catch { look = null; }
      pending.push(value); size += value.length;
      if (size >= 512 * 1024) await flush();          // append in ~0.5 MB pieces
      // enough is ready: stop reading (the server and ffmpeg wait with us) until the viewer catches up
      while (!stopped && !holding && enough()) { await flush(); await evict(held() > BUDGET() ? 10 : behind); await nap(500); }
    }
    const reached = bufEnd();
    return !o.duration || reached >= o.duration - Math.min(Math.max(30, o.duration * 0.02), o.duration * 0.1);
  }

  async function run() {
    let at = o.start, was = null;                           // was: where the answer before this one came to its end ('none': nothing in it)
    for (;;) {
      let done = false, whole = false;
      try { done = await feedFrom(at); whole = true; }
      catch (e) {
        if (stopped) return;
        if (holding) {                                      // (let go of on purpose: on from the end of what's loaded, when it's wanted again)
          await holding; if (stopped) return;
          await waitIdle(); try { sb.abort(); } catch { /* nothing half-read */ }
          if (sb.buffered.length) at = Math.max(0, bufEnd() - 1);
          continue;
        }
        if (!sb || !sb.buffered.length) { stopped = true; o.onFatal && o.onFatal(e); return; }   // nothing played yet: let the caller decide
        dlog('mse.error', { error: String(e.message || e).slice(0, 120) });
      }
      if (stopped) return;
      // Some files say they are longer than their video is (captions or an attachment that go on). Asked for the rest, it ends at the same spot
      // again: that is the end. It was taken for a dropped connection, and an episode stood still there, or began again, instead of ending.
      if (whole && !done) {
        await waitIdle(); const end = sb.buffered.length ? bufEnd() : 'none';
        if (end !== 'none' && (was === 'none' || Math.abs(end - was) < 0.5) && end >= o.duration * 0.9) { done = true; dlog('mse.short', { at: Math.round(end), said: Math.round(o.duration) }); if (o.onShort) o.onShort(end); }
        was = end;
      }
      if (done) { await waitIdle(); try { if (ms.readyState === 'open') ms.endOfStream(); } catch { /* already ended */ } return; }
      // The connection ended early (the provider dropped it, a link expired, the converter stopped): carry on from the end of the buffer.
      // The new stream starts at a keyframe a little before that point; its frames replace the same ones already there.
      if (++restarts > 8) { stopped = true; o.onFatal && o.onFatal(new Error('The stream keeps stopping.')); return; }
      // Nothing in it (asked for a place behind the end, perhaps): from a minute earlier.
      at = Math.max(0, sb.buffered.length ? bufEnd() - 1 : at - 60);
      dlog('mse.resume', { from: Math.round(at), attempt: restarts });
      await waitIdle();
      try { sb.abort(); } catch { /* nothing half-read */ }   // the cut-off stream left a half-read piece: drop it before starting the next one
      await sleep(Math.min(4000, 400 * restarts));
    }
  }

  ms.addEventListener('sourceopen', () => {
    if (stopped) return;
    try {
      sb = ms.addSourceBuffer(o.mime);
      sb.mode = 'segments'; sb.timestampOffset = -CLOCK_LEAD;
      if (o.duration) ms.duration = Math.max(1, o.duration);
    } catch (e) { stopped = true; o.onFatal && o.onFatal(e); return; }
    run();
  }, { once: true });
  video.src = objectUrl;
  // Kept until something is loaded, then playing begins there. Also when it's 0: the browser still has the place asked of the last video if that
  // one never got to load. Next episode pressed right after a skip to the credits, and the new one waited for ever where the credits had been.
  video.currentTime = o.start || 0;

  return {
    /** Let go of the connection and keep what's loaded: playing can go on at once. go(): the rest is fetched again, from the end of that. */
    hold() { if (stopped || holding || ms.readyState !== 'open') return; holding = new Promise((r) => { letOn = r; }); if (ac) ac.abort(); },
    go() { if (!holding) return; const on = letOn; holding = letOn = null; on(); },
    stop() { stopped = true; if (letOn) letOn(); if (ac) ac.abort(); jumped(); if (video.removeEventListener) video.removeEventListener('seeking', jumped); try { URL.revokeObjectURL(objectUrl); } catch { /* fine */ } },
    /** True when element time `t` is already loaded, so a seek there needs no new stream. Or as good as loaded: up to `soon` seconds on from the
     *  end of what is, while more of it comes in. That is there before a new stream would be. */
    buffered(t, soon = 0) { const b = sb && sb.buffered; if (!b) return false; if (soon && b.length && !stopped && !holding && ms.readyState === 'open' && t >= b.start(b.length - 1) && t < bufEnd() + soon) return true; for (let i = 0; i < b.length; i++) if (t >= b.start(i) && t < b.end(i) - 0.5) return true; return false; },
  };
}

MseFeed.room = Infinity;                                    // bytes this browser is known to have room for
/**
 * When the whole pictures (the ones that build on no other) of a fragmented MP4 are shown: found(seconds), as the pieces come, wherever they are cut.
 */
MseFeed.pictures = (found) => {
  let head = [], box = null, left = 0, skip = 0, track = null;
  const u32 = (b, i) => (b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) >>> 0, name = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  const inside = (b, at) => { const out = []; for (let i = at.from; i + 8 <= at.to;) { const n = u32(b, i); if (n < 8 || i + n > at.to) break; out.push({ type: name(b, i + 4), from: i + 8, to: i + n }); i += n; } return out; };
  const find = (b, at, ...path) => path.reduce((f, p) => f && inside(b, f).find((x) => x.type === p), at);
  function moov(b, all) {
    for (const t of inside(b, all)) {
      const h = t.type === 'trak' && find(b, t, 'mdia', 'hdlr'); if (!h || name(b, h.from + 8) !== 'vide') continue;
      const tk = find(b, t, 'tkhd'), md = find(b, t, 'mdia', 'mdhd'), id = u32(b, tk.from + (b[tk.from] ? 20 : 12)); track = { id, rate: u32(b, md.from + (b[md.from] ? 20 : 12)), dur: 0, flags: 0 };
      for (const x of inside(b, find(b, all, 'mvex') || { from: 0, to: 0 })) if (x.type === 'trex' && u32(b, x.from + 4) === id) { track.dur = u32(b, x.from + 12); track.flags = u32(b, x.from + 20); }
      return;
    }
  }
  function moof(b, all) {
    for (const t of inside(b, all)) {
      const h = track && t.type === 'traf' && find(b, t, 'tfhd'), td = h && find(b, t, 'tfdt'); if (!td || u32(b, h.from + 4) !== track.id) continue;
      const hf = u32(b, h.from) & 0xffffff; let i = h.from + 8, { dur, flags } = track; if (hf & 1) i += 8; if (hf & 2) i += 4; if (hf & 8) { dur = u32(b, i); i += 4; } if (hf & 16) i += 4; if (hf & 32) flags = u32(b, i);
      let time = b[td.from] ? u32(b, td.from + 4) * 4294967296 + u32(b, td.from + 8) : u32(b, td.from + 4);
      for (const r of inside(b, t)) {
        if (r.type !== 'trun') continue;
        const f = u32(b, r.from) & 0xffffff, n = u32(b, r.from + 4); let k = r.from + 8, first = null; if (f & 1) k += 4; if (f & 4) { first = u32(b, k); k += 4; }
        for (let j = 0; j < n; j++) {
          let d = dur, how = first !== null && !j ? first : flags, later = 0; if (f & 0x100) { d = u32(b, k); k += 4; } if (f & 0x200) k += 4; if (f & 0x400) { how = u32(b, k); k += 4; } if (f & 0x800) { later = u32(b, k) | 0; k += 4; }
          if (!(how & 0x10000)) found((time + later) / track.rate);
          time += d;
        }
      }
    }
  }
  return (u) => {
    for (let i = 0; i < u.length;) {
      if (skip) { const n = Math.min(skip, u.length - i); skip -= n; i += n; continue; }
      if (left) { const n = Math.min(left, u.length - i); box.data.set(u.subarray(i, i + n), box.data.length - left); left -= n; i += n; if (!left) (box.type === 'moov' ? moov : moof)(box.data, { from: 0, to: box.data.length }); continue; }
      head.push(u[i++]); if (head.length < 8) continue;
      let n = u32(head, 0); if (n === 1) { if (head.length < 16) continue; n = u32(head, 8) * 4294967296 + u32(head, 12); }
      const type = name(head, 4), rest = n - head.length; head = []; if (!(rest >= 0)) throw new Error('not an MP4');
      if ((type === 'moov' || type === 'moof') && rest < 2 ** 26) { box = { type, data: new Uint8Array(rest) }; left = rest; } else skip = rest;
    }
  };
};

/** The MSE type for a converted stream, from what the server reported about the file. */
MseFeed.mimeFor = (info) => {
  const v = info.copyVideo ? ({ h264: 'avc1.640028', vp9: 'vp09.00.40.08', av1: 'av01.0.08M.08', hevc: info.eightBit === false ? 'hvc1.2.4.L153.90' : 'hvc1.1.6.L153.90' }[info.video] || null) : 'avc1.640028';
  if (!v) return null;
  const hasAudio = (info.audioTracks || []).length > 0;
  return `video/mp4; codecs="${v}${hasAudio ? ',opus' : ''}"`;
};
MseFeed.supported = (mime) => !!(mime && window.MediaSource && MediaSource.isTypeSupported(mime));

/* Live TV through Media Source Extensions. Handed the URL, the browser sometimes dropped and re-requested an endless stream by itself,
   which restarted the channel (a fresh connection to the provider, a burst of dropped frames, then an automatic restart on top).
   Fed this way, the connection stays ours: when it ends (the provider dropped it and the server gave up reconnecting), a new one is
   opened and appended straight after what's already loaded, so the picture carries on. The player also keeps near the live edge.

   LiveFeed(video, {
     url(): string                a fresh stream URL
     onReconnect(n)               a dropped connection was replaced
     onFatal(err)                 err.mse: this browser can't take the stream this way (play it plainly); err.body: the server's reason;
                                  err.dead: the video element itself gave up on a picture it couldn't decode. Nothing plays in it any
                                  more, however much arrives: a new one has to take over ({ at: when that picture was broadcast,
                                  behind, paused })
   })                             -> { stop() } */
function LiveFeed(video, o) {
  // A live stream arrives at the pace it's broadcast, so what's loaded ahead is only what came before playback started. Start (and
  // resume after running dry) with a few seconds in hand, so a provider hiccup or a reconnect is absorbed instead of shown.
  // `cushion` is Settings > Distance from live: 30 s by default, 45 for Extra stable, about what TV services on the internet keep. (On
  // Dec 23 the providers' gaps were up to 24 s long, and 20 to 28 s in hand left no time to find out what was wrong. Changing rooms costs
  // a laptop 5 to 15 s of its connection.) It comes from the backlog the provider sends, or that the HLS playlist lists, when a channel
  // opens. Playing doesn't wait for all of it: a few seconds are enough while the rest arrives faster than it plays (filling()).
  // A segmented (HLS) channel delivers in whole segments, a new one every few seconds (10-12 s at one provider): the cushion must hold
  // at least two of them plus a little, or playback that caught up with the newest segment runs dry before the next is published.
  let CUSHION, BEHIND, MAX_LAG, HOLD_MAX_MS, REFILL_TO;
  // FAR: from here on it does jump up to live (more than a browser holds of a good channel). Up to there it goes on where it is, and catches
  // up by playing 4% faster: jumping skipped a minute and a half of a game once, for having moved to a copy that was further on (Dec 28)
  const REFILL_MAX_MS = 8000, START_WITH = 5, MOST = 60, BUILD_TO = 25, FAR = 240;
  function setCushion(c) {
    CUSHION = Math.max(3, Math.min(MOST, c));
    // (what was watched is kept for going back 15 s at once; the hours before are on the server's disk. The browser holds 150 MB of video,
    // about two minutes of a good channel: what's ahead matters more)
    BEHIND = 20; MAX_LAG = Math.max(24, Math.min(CUSHION * 2 + 8, CUSHION + 40));
    HOLD_MAX_MS = CUSHION >= 40 ? 8000 : CUSHION >= 15 ? 4000 : 3000;
    REFILL_TO = Math.min(CUSHION, 8);   // after running dry, resume once this much is back (the slow-down rebuilds the rest)
  }
  setCushion(o.cushion || 8);
  // A deeper cushion while this tune is having trouble. On a bad night the providers went quiet for 19-25 s at a time and kept
  // falling behind real time; every freeze came with 2-5 s left in hand (Dec 14). Two signs of trouble within 10 minutes (a
  // dropped or switched connection, running low, a refill) raise the target by 20 s; it is built up by playing 4% slower, which
  // nobody notices, so the viewer drifts a little further behind live only on nights that need it. 15 calm minutes: back to the
  // usual target, drifting back toward live at 4% faster.
  const BOOST = 20, TROUBLE_MS = 10 * 60000, CALM_MS = 15 * 60000;
  let troubles = [], boosted = 0, unwinding = false;
  function trouble(why) {
    const now = Date.now();
    troubles = troubles.filter((t) => now - t < TROUBLE_MS); troubles.push(now);
    if (!boosted && troubles.length >= 2 && CUSHION < MOST) {
      boosted = CUSHION; unwinding = false;
      setCushion(CUSHION + BOOST); keepRefill();
      dlog('live.boost', { on: true, from: boosted, to: CUSHION, why, events: troubles.length });
    }
  }
  function calmCheck() {
    if (!boosted || Date.now() - (troubles[troubles.length - 1] || 0) < CALM_MS) return;
    dlog('live.boost', { on: false, from: CUSHION, to: boosted, calmMin: Math.round(CALM_MS / 60000) });
    setCushion(boosted); keepRefill(); boosted = 0; unwinding = true;
  }
  /** What the cushion is built back up to by playing 4% slower. A channel that opens with less than the cushion (a continuous stream sends
   *  no backlog) isn't slowed down for a quarter of an hour because of that, only up to BUILD_TO; after trouble, a segment more. (Not all of a deep
   *  cushion: 45 s took a quarter of an hour at a speed at which 60 pictures a second don't come out even on the screen.) */
  const target = () => Math.min(CUSHION, Math.max(BUILD_TO, segSecs ? segSecs * (Date.now() - (troubles[troubles.length - 1] || 0) < CALM_MS ? 3 : 2) + 3 : 0));
  // (setCushion resets the refill target: a segmented channel keeps a segment's worth and more, see connect())
  const keepRefill = () => { if (segSecs > 0) REFILL_TO = Math.min(CUSHION, Math.max(REFILL_TO, Math.ceil(segSecs + 4))); };
  // The past (Settings > Live TV > Rewind): the server keeps the last hours of the channel on disk (lib/livetape.js), so the viewer can
  // pause and go back. There's no live edge to stay near then, and no cushion to build: it is loaded as it's needed, half a minute ahead,
  // and what isn't read waits on the disk.
  let tape = false;                       // the server keeps one for this channel
  let behind = false;                     // the viewer paused or went back
  let held = false;                       // ... and reading has stopped since: what comes next is no longer what's live
  let went = false;                       // (they went back, rather than paused)
  let stay = !!o.paused;                  // paused by the viewer: nothing starts playing by itself
  let want = o.from > 0 ? { at: o.from } : null, landing = null;   // a moment asked for ({ at: null }: live); where it goes in the element
  const PAST_START = 1.5; let pastAhead = 30, room = Infinity;   // (room: the seconds ahead that fit in the browser, once that was found out)
  const times = [];                       // { el, at }: where each response starts in the element, and when that was broadcast (ms)
  const timeAt = (el) => { let x = null; for (const t of times) if (!x || t.el <= el + 0.01) x = t; return x ? x.at + (el - x.el) * 1000 : null; };
  /** Where the server closed up stretches the provider's copy lacks ({ at: the response it was in, list: [[s into it, s missing]] }): from
   *  there on, what's on screen was broadcast that much later. */
  function cuts(c) {
    const i = c ? times.findIndex((t) => t.at && t.at === c.at && !t.cut) : -1; if (i < 0) return;
    let k = i + 1, gone = 0; while (times[k] && times[k].cut) k++;
    c.list.forEach(([out, gap], n) => { gone += gap; if (n >= k - i - 1) times.splice(i + 1 + n, 0, { el: times[i].el + out, at: c.at + (out + gone) * 1000, cut: true }); });
  }
  /** Where a moment is in the element, if it's loaded. */
  function loaded(at) {
    const b = sb && sb.buffered; if (!b || !b.length) return null;
    for (let i = times.length - 1; i >= 0; i--) {
      const el = times[i].el + (at - times[i].at) / 1000; if (el < times[i].el - 0.01 || (times[i + 1] && el >= times[i + 1].el)) continue;
      for (let j = 0; j < b.length; j++) if (el >= b.start(j) && el < b.end(j) - 0.5) return el;
      if (el > times[i].el - 0.01 && el < b.start(0) && b.start(0) - el < 1.5) return b.start(0) + 0.01;
    }
    return null;
  }
  let holding = true, holdSince = 0, holdMax = HOLD_MAX_MS, started = false, stuckAt = -1, stuckTicks = 0;
  const ms = new MediaSource();
  const objectUrl = URL.createObjectURL(ms);
  let segSecs = 0;
  let sb = null, stopped = false, ac = null, reconnects = 0, refusals = 0, appendedSince = 0, timer = null;
  let join = { overlap: 0, lead: 0 }, joinBase = null, curMime = '', lastDataAt = Date.now();
  const sleep = (t) => new Promise((r) => setTimeout(r, t));
  const dlog = (type, f) => { if (typeof Diag !== 'undefined') Diag.log(type, f); };
  // What's loaded. Once the element has failed, the browser takes the buffer away and asking about it throws: then it's what there was.
  const NONE = { length: 0, start: () => 0, end: () => 0 };
  const loadedNow = () => { try { return (sb && sb.buffered) || NONE; } catch { return NONE; } };
  let lastEnd = 0;
  const bufEnd = () => { const b = loadedNow(); return b.length ? (lastEnd = b.end(b.length - 1)) : video.error ? lastEnd : 0; };
  const waitIdle = () => (sb && sb.updating ? new Promise((r) => sb.addEventListener('updateend', r, { once: true })) : Promise.resolve());
  let silence = null, nudge = null;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer); clearInterval(silence); clearTimeout(holeTimer); clearTimeout(nudge);
    video.playbackRate = 1;
    video.removeEventListener('playing', onPlaying);
    video.removeEventListener('waiting', onWaiting);
    video.removeEventListener('pause', onPause);
    video.removeEventListener('play', onPlay);
    video.removeEventListener('error', onDead);
    ms.removeEventListener('sourceopen', open);
    if (ac) ac.abort();
    URL.revokeObjectURL(objectUrl);
  }
  function fatal(e) {
    if (stopped) return;
    stop();
    o.onFatal?.(e);
  }

  /** The element failed. (Reconnecting used to go on "successfully" into the dead element: for over five minutes once, as a paused viewer's
   *  loading waits anyway.) */
  function onDead() {
    if (stopped || !video.error) return false;
    const e = video.error, said = Number((/timestamp=(\d+)/.exec(e.message || '') || [])[1]) / 1e6, now = video.currentTime;
    const el = said >= now - 5 && said <= bufEnd() + 5 ? said : now;   // (it says which picture, on the element's clock)
    const from = times.filter((x) => x.el <= el + 0.01).pop();          // (into: how far into a response: a join, or the stream itself)
    fatal(Object.assign(new Error(`${e.message || 'The player stopped'} (${e.code})`), { dead: true, code: e.code, at: timeAt(el), el: Math.round(el * 10) / 10, into: from ? Math.round((el - from.el) * 10) / 10 : 0, ahead: Math.round((bufEnd() - now) * 10) / 10, behind, paused: stay }));
    return true;
  }

  // Keep only a short rewind window. While paused the viewer can fall arbitrarily
  // far behind, so the live edge must also advance the eviction point.
  async function trim(keep = BEHIND, pressure = false) {
    await waitIdle();
    if (stopped || !sb || !loadedNow().length) return;
    const end = bufEnd();
    if (behind) {   // (what was just watched stays a little longer: going back 15 seconds is instant)
      const cut = video.currentTime - (pressure ? 3 : 45);
      if (cut > 1 && loadedNow().start(0) < cut) { sb.remove(0, cut); await waitIdle(); }
      return;
    }
    // (short of room while it plays: only what has been watched goes. Moving ahead to make some would skip what's in hand, and that's the
    // point of having it: it waits at the server instead, see append())
    const idle = video.paused && !holding;
    const cut = pressure && !idle ? video.currentTime - keep : Math.max(video.currentTime - keep, end - (pressure ? CUSHION + 3 : (idle ? MAX_LAG : FAR) + keep));
    if (cut <= 1 || loadedNow().start(0) >= cut) return;
    if (cut >= video.currentTime) video.currentTime = Math.max(0, end - CUSHION);
    sb.remove(0, cut);
    await waitIdle();
  }
  async function append(buf) {
    for (let i = 0; ; i++) {
      await waitIdle();
      if (stopped) return;
      try { sb.appendBuffer(buf); await waitIdle(); return; }
      catch (e) {
        // A chunk may end halfway through an MP4 box. Never silently skip bytes.
        if (e.name !== 'QuotaExceededError') throw e;
        await trim(3, true);
        if (!behind) {
          if (i > (video.paused && !holding ? 1 : 200)) throw e;   // (paused: nothing gets watched, so no room comes)
          // the browser is full (a 4K channel fills it with less than a minute): the rest stays with the server until some has been watched
          const have = bufEnd() - video.currentTime;
          if (i === 1) { room = Math.max(10, have - 5); dlog('live.full', { ahead: Math.round(have) }); }
          if (i) { release(true); lastDataAt = Date.now(); await sleep(500); if (want) return; }
          continue;
        }
        // (in the past there's no hurry: less of it at once, and the rest when what's loaded has been watched)
        if (behind) { pastAhead = Math.max(8, Math.min(pastAhead, bufEnd() - video.currentTime) - 5); await sleep(500); if (want) return; }
        await sleep(200);
      }
    }
  }

  /** @param to  the moment asked for ({ at }), when it isn't just more of the same */
  async function connect(to) {
    ac = new AbortController();
    // (a reconnect says how much is still buffered: the server never searches for a join point longer than that lasts)
    const res = await fetch(o.url(to ? (to.at == null ? { live: true } : { from: Math.round(to.at) }) : { ahead: sb ? Math.max(0, bufEnd() - video.currentTime) : 0, carry: behind }), { signal: ac.signal });
    if (stopped) return null;
    if (!res.ok || !res.body) {
      let body = null; try { body = await res.json(); } catch { /* not JSON */ }
      const err = new Error((body && body.error) || `The channel answered ${res.status}`); err.body = body; err.status = res.status;
      throw err;
    }
    const hd = (k) => { const v = res.headers.get(k); try { return v ? decodeURIComponent(v) : ''; } catch { return v || ''; } };
    // a session's response says which provider it comes from, what stands by, whether it's a switch, and how much of its start
    // repeats what's already loaded (the server lined the two up by their sound: lib/align.js)
    join = { overlap: Number(res.headers.get('x-join-overlap')) || 0, lead: Number(res.headers.get('x-lead')) || 0, how: hd('x-join'), switched: hd('x-switched') };
    // (a move to a better picture or a fuller copy, the viewer's choice or making room for a recording isn't trouble)
    join.at = Number(res.headers.get('x-at')) || 0;
    const kept = hd('x-tape'); tape = !!kept;
    if (behind && kept !== 'past') { behind = false; held = false; }   // (it isn't on the tape, or no longer: live it is)
    else if (kept === 'past') { behind = true; held = true; }
    if (sb && !to && !behind && !['better', 'manual', 'recording', 'right', 'holes'].includes(join.switched)) trouble(join.switched ? 'switch: ' + join.switched : 'reconnect');
    if (join.switched) reconnects = 0;   // a planned move to the other stream, not a drop
    o.onInfo && o.onInfo({ fps: Number(res.headers.get('x-source-fps')) || 0, capped: res.headers.get('x-fps-capped') === '1',
      provider: hd('x-provider'), providerIdx: Number(res.headers.get('x-provider-idx')) || 0, channel: Number(res.headers.get('x-channel')) || 0,
      standby: hd('x-standby'), switched: join.switched, join: join.how, standIn: hd('x-stand-in') === '1',
      mode: hd('x-mode'), vsr: hd('x-vsr'), source: hd('x-source') });   // RTX Video Super Resolution: "720>1080" when enlarging, "no" when asked but not needed
    const seg = Number(res.headers.get('x-segment-seconds'));
    segSecs = seg > 0 ? seg : 0;
    if (seg > 0 && CUSHION < seg * 2 + 3) { dlog('live.cushion', { segment: seg, from: CUSHION, to: Math.ceil(seg * 2 + 3) }); setCushion(Math.ceil(seg * 2 + 3)); holdMax = HOLD_MAX_MS; }
    // After running dry, resume only with a segment more than one in hand. Resuming on the first one to arrive (8 s was the rule)
    // played it out before the next was published: a 3 s stall every 13 s, over and over, once a provider fell behind.
    // a channel that has stalled again and again lately: the server starts it further back, and the player keeps that much more
    const extra = Number(res.headers.get('x-cushion')) || 0;
    if (seg > 0 && !started) holdMax = Math.max(holdMax, 8000);   // (its backlog is on its way: filling() ends the wait)
    const want = Math.min(MOST, Math.max(o.cushion || 8, seg > 0 ? Math.ceil(seg * 2 + 3) : 0) + extra);
    if (extra && CUSHION < want) { dlog('live.cushion', { extra, from: CUSHION, to: want, why: 'stalls here lately' }); setCushion(want); holdMax = HOLD_MAX_MS; }
    // setCushion(extra) can change the refill target too.
    if (seg > 0) REFILL_TO = Math.min(CUSHION, Math.max(REFILL_TO, Math.ceil(seg + 4)));
    return res.body.getReader();
  }

  async function run() {
    while (!stopped) {
      let reader;
      const to = want; want = null;
      try { reader = await connect(to); if (stopped) return; }
      catch (e) {
        if (stopped) return;
        if (want) continue;      // (asked to go somewhere else meanwhile)
        want = to;
        // No copy can be had right now (the server has asked them all). Asked again every 3 s while there's picture in hand: what comes
        // back in time carries on without a hitch, and with the last seconds the server takes whatever there is, if need be another
        // broadcast. (Two refusals used to end it for some reasons, with 15 s still to play.)
        const ahead = sb ? bufEnd() - video.currentTime : 0;
        if (e.body && e.body.kind && !e.body.retry && ahead > 1) { dlog('live.mse.waiting', { kind: e.body.kind, ahead: Math.round(ahead) }); await sleep(Math.max(500, Math.min(3000, (ahead - 1) * 1000))); continue; }
        // nothing played yet, or the server says to tune again differently : the player handles it.
        // Otherwise it's a reconnect: the provider may refuse for a moment after dropping us, so keep trying while there's picture left.
        // the server answering with an error twice running means the channel is gone at the provider: let the player move on
        if (!sb || (e.body && e.body.retry) || ++reconnects > 5 || (e.status && ++refusals >= 2)) return fatal(e);
        dlog('live.mse.retry', { error: String(e.message || e).slice(0, 120), status: e.status || null, attempt: reconnects });
        await sleep(800 * reconnects); continue;
      }
      let pending = [], size = 0, initDone = false;
      if (sb && (to || join.how === 'cut')) {
        // somewhere else (or another broadcast altogether): what's loaded goes, and this comes after it on the element's clock
        const top = Math.max(bufEnd(), video.currentTime) + 2;
        await waitIdle();
        try { sb.abort(); sb.remove(0, Infinity); await waitIdle(); sb.timestampOffset = top; } catch (e) { return fatal(Object.assign(e, { mse: true })); }
        landing = top + join.lead; joinBase = null;   // (lead: it begins that much earlier than the moment asked for, at a picture that can be started from)
        lastTrim = 0; lags = []; ends = [];
        times.push({ el: top, at: join.at });
      } else if (sb) {
        // carrying on: lay the new response's start over the end of what's loaded by as much as it repeats (so the picture carries
        // straight on), unless that would reach back to what's on screen now (then it goes after the end: a moment repeats)
        const base = joinBase != null ? joinBase : bufEnd();
        const lay = join.overlap > 0 && base - join.overlap > video.currentTime + 0.5;
        try { sb.timestampOffset = lay ? base - join.overlap : base; } catch { /* closed */ }
        times.push({ el: lay ? base - join.overlap : base, at: join.at }); if (times.length > 60) times.shift();
        if (join.how) dlog('live.joined', { how: join.how, overlap: lay ? join.overlap : 0, wanted: join.overlap || undefined, switched: join.switched || undefined, ahead: Math.round((base - video.currentTime) * 10) / 10 });
        joinBase = null;
      } else { times.push({ el: 0, at: join.at }); if (join.lead) landing = join.lead; }
      // No data at all for a while on an open connection: the provider has stopped sending this channel. End this connection (the
      // reconnect below asks the server again, which then fails if the channel is gone, and the player moves on). Waiting it out
      // froze the picture for 2 minutes once, because pausing to refill kept resetting the player's own "nothing is arriving" timer.
      let lastData = Date.now();
      // (segmented channels deliver a whole segment every 10-12 s, so they get a segment's length plus 8 s; a continuous stream 12 s)
      const quietMs = segSecs > 0 ? (segSecs + 8) * 1000 : 12000;
      // Whether a provider has gone quiet is the server's to say: it sees the connection, knows what else there is, and ends this response
      // when it's time to go on elsewhere. This is only for a response that hangs: nothing arrives and the picture is about to run out,
      // or nothing for a minute whatever is in hand. (It used to hang up after 19 s with 20-25 s still to play. That closed a connection
      // that was fine, the new one had nothing newer to give, and so it went on: five times in a row on Dec 23, a little less each time.)
      silence = setInterval(() => {
        const quiet = Date.now() - lastData, inHand = bufEnd() - video.currentTime;
        if (stopped || quiet <= quietMs || (sb && inHand > 3 && quiet < 60000)) return;
        dlog('live.silent', { secs: Math.round(quiet / 1000), ahead: Math.round(inHand * 10) / 10 }); clearInterval(silence); reader.cancel().catch(() => {});
      }, 2000);
      try {
        for (;;) {
          while (behind && !want && !stopped && bufEnd() - video.currentTime > pastAhead) { held = true; lastData = lastDataAt = Date.now(); await sleep(250); }
          while (!behind && !want && !stopped && bufEnd() - video.currentTime > room) { lastData = lastDataAt = Date.now(); await sleep(250); }
          if (want) break;
          const { value, done } = await reader.read();
          lastData = lastDataAt = Date.now();
          if (stopped) { clearInterval(silence); reader.cancel().catch(() => {}); return; }
          if (done) break;
          pending.push(value); size += value.length;
          if (!initDone) {                                   // the codecs come from the stream's own header
            const head = LiveFeed.concat(pending, size);
            const mime = LiveFeed.mimeOf(head);
            if (!mime) { if (size > 4 * 1024 * 1024) throw Object.assign(new Error('No stream header'), { mse: true }); continue; }
            if (!window.MediaSource || !MediaSource.isTypeSupported(mime)) return fatal(Object.assign(new Error(`Unsupported: ${mime}`), { mse: true }));
            if (!sb) { try { sb = ms.addSourceBuffer(mime); sb.mode = 'segments'; } catch (e) { return fatal(Object.assign(e, { mse: true })); } }
            // the other provider's copy may be another H.264 profile (or codec): tell the buffer before appending it
            else if (mime !== curMime && sb.changeType) { try { sb.changeType(mime); dlog('live.mime', { from: curMime, to: mime }); } catch (e) { dlog('live.mime.fail', { error: String(e.message || e).slice(0, 80) }); } }
            curMime = mime;
            initDone = true;
          }
          if (!initDone) continue;
          if (size >= 64 * 1024 || pending.length > 8) {     // live: append small pieces quickly
            const b = LiveFeed.concat(pending, size); pending = []; size = 0;
            await append(b);
            if (stopped) return;
            if (want) break;
            land();
            if (bufEnd() - lastTrim >= 3) { await trim(); lastTrim = bufEnd(); }
            if (stopped) return;
            appendedSince += b.length;
            if (appendedSince > 512 * 1024) { reconnects = 0; refusals = 0; } // it's flowing again: forget earlier drops
            if (video.paused && video.readyState < 3 && loadedNow().length && video.currentTime < loadedNow().start(0)) video.currentTime = loadedNow().start(0);
            release();
          }
        }
        if (size && sb && initDone && !want) await append(LiveFeed.concat(pending, size));
        if (!want) land(true);
      } catch (e) {
        if (stopped) { clearInterval(silence); return; }
        clearInterval(silence);
        if (onDead()) return;
        if (want) { ac.abort(); reconnects = 0; continue; }
        if (e.name === 'QuotaExceededError') return fatal(e);
        if (e.mse || !sb || !loadedNow().length) return fatal(e.mse ? e : Object.assign(e, { mse: e.name === 'NotSupportedError' }));
        dlog('live.mse.error', { error: String(e.message || e).slice(0, 120) });
      }
      clearInterval(silence);
      ac.abort();
      if (stopped) return;
      if (want) { reconnects = 0; continue; }
      // The connection ended: open another and append it right after what's loaded (the gap in between is skipped, as live should be).
      if (++reconnects > 5) return fatal(new Error('The channel keeps dropping its connection.'));
      dlog('live.mse.reconnect', { attempt: reconnects, ahead: Math.round((bufEnd() - video.currentTime) * 10) / 10 });
      await waitIdle();
      try { sb.abort(); } catch { /* nothing half-read */ }
      // (Trimming whichever track ran past the other before joining was tried: it added a short hitch at every join. A stuck join is
      // stepped over quickly instead, see onWaiting.)
      joinBase = bufEnd();   // (the next response is placed against this once its headers say how: see above)
      appendedSince = 0;
      o.onReconnect && o.onReconnect(reconnects);
      await sleep(reconnects > 1 ? 600 * reconnects : 0);
    }
  }

  /** To the moment asked for, once it's loaded (last: that was all there is). */
  function land(last = false) {
    const b = loadedNow(); if (landing == null || !b.length || !(last || bufEnd() > landing + 0.05)) return;
    video.currentTime = Math.max(Math.min(landing, Math.max(0, bufEnd() - 0.1)), b.start(0)) + 0.01; landing = null;
  }
  /** Let playback go once the cushion is there (or it has waited long enough: then play what there is). */
  function release(full = false) {
    if (!holding || !sb || !loadedNow().length) return;
    if (!holdSince) holdSince = Date.now();
    if (landing != null) return;
    if (bufEnd() - video.currentTime >= enough() || filling() || full || Date.now() - holdSince > holdMax) {
      holding = false; holdSince = 0; o.onPlay && o.onPlay();
      if (behind) started = true;
      // the provider's opening burst can hold half a minute of backlog: start near the live edge rather than jumping there later
      if (!started && (started = true) && bufEnd() - video.currentTime > CUSHION + 3) { dlog('live.edge', { skipped: Math.round(bufEnd() - CUSHION - video.currentTime) }); video.currentTime = bufEnd() - CUSHION; }
      if (stay) { o.onReady && o.onReady(); return; }   // (paused by the viewer: there, and still)
      video.play().catch(() => {});
    }
  }
  /** What has to be in hand (s) before it plays. */
  const enough = () => (behind ? PAST_START : started ? REFILL_TO : CUSHION);
  /** The first start: a few seconds in hand, and the rest of the cushion coming in clearly faster than it plays. */
  const filling = () => { const have = bufEnd() - video.currentTime, s = (Date.now() - holdSince) / 1000; return !started && !behind && CUSHION > START_WITH * 2 && have >= START_WITH && s > 0.3 && have / s >= 1.6; };
  // while holding, the player's own play() mustn't start it early
  const onPlaying = () => { if (holding && !stopped && bufEnd() - video.currentTime < enough() && !filling()) video.pause(); };
  // paused by the viewer (the button, a media key, the small window): what comes in from here waits on the server's disk. Carrying on after
  // a moment is as good as live still; after longer it goes on from where it was
  const onPause = () => { if (stopped || holding || !video.paused) return; stay = true; if (tape && started && !behind) { behind = true; held = false; setRate(1); } };
  const onPlay = () => { stay = false; if (behind && !held && !went && sb && bufEnd() - video.currentTime <= MAX_LAG) behind = false; };
  // Waiting: if it ran dry, hold until the cushion has refilled. If picture is loaded ahead it isn't dry but stuck (a gap, or a join):
  // step over it straight away. Holding there just looped (release, still stuck, hold...), and every loop counted as a stall.
  const onWaiting = () => {
    if (stopped || video.seeking || holding || !sb) return;
    if (bufEnd() - video.currentTime >= 0.5) {
      const at = video.currentTime;
      const step = () => { const to = nextPlayable(at); dlog('live.nudge', { at: Math.round(at * 10) / 10, to: Math.round(to * 10) / 10, quick: true, gap: inGap(at), ranges: loadedNow().length, ...rangeAround(at) }); video.currentTime = to; };
      // sitting in a hole between two loaded pieces: nothing will ever fill it (live data only arrives at the end), so step over now
      if (inGap(at)) { step(); return; }
      clearTimeout(nudge);
      nudge = setTimeout(() => { if (!stopped && !video.seeking && video.currentTime === at && video.readyState < 3) step(); }, 300);
      return;
    }
    // (a segmented channel delivers a segment every 10-12 s: give it time for two before playing on with whatever there is)
    holding = true; holdSince = Date.now(); holdMax = segSecs ? Math.max(REFILL_MAX_MS, (segSecs * 2 + 2) * 1000) : REFILL_MAX_MS;
    if (behind) { holdMax = 4000; dlog('live.refill', { at: Math.round(video.currentTime), behind: true }); video.pause(); return; }
    if (started) trouble('refill');
    dlog('live.refill', { at: Math.round(video.currentTime) }); video.pause();
    o.onDry && o.onDry();
  };
  video.addEventListener('playing', onPlaying);
  video.addEventListener('waiting', onWaiting);
  video.addEventListener('pause', onPause);
  video.addEventListener('play', onPlay);
  video.addEventListener('error', onDead);

  // Stay near the live edge: after a burst (a provider sending its backlog after a hiccup) play a little faster instead of drifting behind.
  timer = setInterval(() => {
    // Stuck with picture loaded ahead (a tiny gap or a timestamp hiccup where two connections were joined): step over it, as live
    // players do, instead of waiting forever or restarting the channel.
    const t = video.currentTime;
    if (sb && started && !holding && !video.paused && !video.seeking && bufEnd() - t > 1 && video.readyState < 3 && t === stuckAt) {
      if (++stuckTicks >= 2) { stuckTicks = 0; const to = nextPlayable(t); dlog('live.nudge', { at: Math.round(t * 10) / 10, to: Math.round(to * 10) / 10 }); video.currentTime = to; video.play().catch(() => {}); return; }
    } else stuckTicks = 0;
    stuckAt = t;
    if (holding) { release(); return; }
    if (stopped || !sb || video.paused || sb.updating) return;
    const lag = bufEnd() - video.currentTime;
    aheadOfHole(t);
    if (behind) { setRate(1); return; }
    // getting low and the provider has gone quiet (a segment's length and more with nothing new): say so now, while there's still
    // picture in hand, so the player can move to the other provider's copy before this one runs dry (not after: that's a stall)
    // (said with a segment's worth still in hand, not 6 s: the switch to the other copy needs a few seconds to start)
    const quiet = Date.now() - lastDataAt, lowAt = segSecs ? Math.max(6, segSecs * 0.9) : 4;
    if (lag < lowAt && quiet > (segSecs ? segSecs * 1000 + 2000 : 4000) && Date.now() - lowSaid > 20000) { lowSaid = Date.now(); dlog('live.low', { ahead: Math.round(lag * 10) / 10, quietS: Math.round(quiet / 1000) }); trouble('low'); o.onLow && o.onLow(); }
    // ... or it still arrives, but slower than it plays (0.2 to 0.8 of real time for over a minute once, down to an empty buffer, with
    // nothing done until then, as it was never quiet): loaded over the last 25 s, against the time that took
    ends.push({ at: Date.now(), end: bufEnd() }); while (ends.length > 1 && Date.now() - ends[1].at >= 25000) ends.shift();
    const span = (Date.now() - ends[0].at) / 1000, got = bufEnd() - ends[0].end;
    if (lag < lowAt && span >= 25 && got < span * 0.8 && Date.now() - lowSaid > 20000) { lowSaid = Date.now(); dlog('live.low', { ahead: Math.round(lag * 10) / 10, arriving: Math.round(got / span * 100) / 100 }); trouble('low'); o.onLow && o.onLow({ slow: true }); }
    calmCheck();
    // A segmented channel's cushion is a sawtooth: a whole segment lands every 10-12 s, then drains. Judged on the raw figure, the
    // speed flipped between 0.96 and 1 every few seconds forever (800 changes in a week, a hitch at some). Judge it on the top of
    // the last tooth instead: what was in hand when the latest segment arrived.
    lags.push(lag); if (lags.length > 30) lags.shift();
    // (A continuous stream comes in bursts of its own: judged on the raw figure, over a hundred changes in half an hour.)
    const level = Math.max(...lags.slice(-(Math.max(segSecs, 8) + 2)));
    const settled = Date.now() - rateAt > 15000;   // and never change it more often than every 15 s
    if (lag > FAR) { dlog('live.catchup', { lag: Math.round(lag) }); video.currentTime = bufEnd() - CUSHION; lags = []; setRate(1); }
    // Rebuild the cushion slowly after a reconnect cost some of it (a few % slower is not noticeable, pitch is kept), and drift
    // back toward the live edge the same way after a burst, rather than stalling or jumping.
    // (not while the first cushion is still coming in)
    else if (level < target() - 1.5 && (settled || rate > 1) && Date.now() - beganAt > 20000) setRate(0.96);
    else if (level > Math.min(CUSHION * 2, CUSHION + 25) && (settled || rate < 1)) setRate(1.04);
    // after a deeper cushion is let go: back toward the live edge at 4% faster, down to the usual target (and a segment's tooth)
    else if (unwinding && level > CUSHION + (segSecs || 0) + 2 && (settled || rate < 1)) setRate(1.04);
    else if ((rate < 1 && level >= target()) || (rate > 1 && level <= CUSHION + 1) || (unwinding && rate > 1 && level <= CUSHION + (segSecs || 0) + 2)) {
      if (unwinding && level <= CUSHION + (segSecs || 0) + 2) unwinding = false;
      setRate(1);
    }
  }, 1000);
  let beganAt = Date.now(), rate = 1, lastTrim = 0, rateAt = 0, lags = [], ends = [], lowSaid = 0, holeTimer = null;
  /** The loaded piece `t` is in, and the hole after it (for the log). */
  function rangeAround(t) {
    const b = loadedNow();
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.05 && t <= b.end(i) + 0.05) return { left: Math.round((b.end(i) - t) * 100) / 100, hole: i < b.length - 1 ? Math.round((b.start(i + 1) - b.end(i)) * 100) / 100 : null };
    return {};
  }
  /** A small hole coming up within a second (the joins between a provider's segments leave some): step over it just before it, to
   *  the start of the next piece (a keyframe: quick), instead of running into it and waiting. */
  function aheadOfHole(t) {
    if (holeTimer) return;
    const b = loadedNow();
    for (let i = 0; i < b.length - 1; i++) {
      if (!(t >= b.start(i) && t < b.end(i))) continue;
      const left = b.end(i) - t, hole = b.start(i + 1) - b.end(i);
      if (left < 1.2 && hole > 0 && hole < 3) {
        holeTimer = setTimeout(() => {
          holeTimer = null;
          const bb = loadedNow(), now = video.currentTime;
          if (stopped || !bb || video.paused || video.seeking) return;
          for (let j = 0; j < bb.length - 1; j++) if (now >= bb.start(j) && now < bb.end(j) && bb.end(j) - now < 0.3) { dlog('live.hole', { at: Math.round(now * 10) / 10, hole: Math.round((bb.start(j + 1) - bb.end(j)) * 100) / 100 }); video.currentTime = bb.start(j + 1) + 0.01; return; }
        }, Math.max(0, (left - 0.12) * 1000 / (video.playbackRate || 1)));
      }
      return;
    }
  }
  /** True when `t` sits in a hole: past the end of one loaded piece (or in its last moment) with another one later on. */
  function inGap(t) {
    const b = loadedNow();
    // (in its last half second counts too: waiting there is waiting for the hole; the old 300 ms wait + small step cost ~0.36 s a time)
    for (let i = 0; i < b.length - 1; i++) if (t >= b.end(i) - 0.5 && t < b.start(i + 1)) return true;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) && t < b.end(i) - 0.05) return false;
    return b.length > 0 && t < b.start(0);
  }
  /** Where to resume when stuck at `t`: the start of the next loaded range if `t` sits in a gap, else a little further on. */
  function nextPlayable(t) {
    const b = loadedNow();
    for (let i = 0; i < b.length; i++) { if (t < b.start(i)) return b.start(i) + 0.05; if (t < b.end(i) - (i < b.length - 1 ? 0.5 : 0.3)) return t + 0.25; }
    return t + 0.25;
  }
  function setRate(r) { if (r === rate) return; rate = r; rateAt = Date.now(); video.preservesPitch = true; video.playbackRate = r; dlog('live.rate', { rate: r, ahead: Math.round((bufEnd() - video.currentTime) * 10) / 10 }); }

  /** Go to a moment (ms), or back to live (null). What's loaded is just moved to; the rest is asked for. */
  function go(at) {
    if (stopped || !sb || (at != null && !tape)) return;
    const live = at == null, el = live ? (behind && held ? null : Math.max(loadedNow().length ? loadedNow().start(0) : 0, bufEnd() - CUSHION)) : loaded(at);
    if (el != null && landing == null && !want) {
      dlog('live.rewind', { to: live ? 'live' : Math.round((at - timeAt(video.currentTime)) / 1000), loaded: true });
      // (moving up to where live plays is being live again; from behind, only a move forward is)
      if (live || (!held && bufEnd() - el <= CUSHION + 3 && el > video.currentTime + (behind ? 0.5 : -2))) behind = went = false; else { went = true; if (!behind) { behind = true; held = false; } }
      if (live) stay = false;
      setRate(1); video.currentTime = el; if (!stay && !holding) video.play().catch(() => {});
      return;
    }
    dlog('live.rewind', { to: live ? 'live' : Math.round((at - (timeAt(video.currentTime) || at)) / 1000), loaded: false });
    want = { at }; behind = went = held = !live; if (live) { stay = false; started = false; }
    holding = true; holdSince = 0; holdMax = live ? HOLD_MAX_MS : 6000; landing = landing == null ? -1 : landing;   // (nothing plays before it's there)
    clearTimeout(nudge); setRate(1); video.pause();
    o.onSeek && o.onSeek();
    if (ac) ac.abort();
  }
  const open = () => run().catch(fatal);
  ms.addEventListener('sourceopen', open, { once: true });
  video.src = objectUrl;
  return { stop, go, cuts, get cushion() { return CUSHION; }, get boosted() { return !!boosted; },
    get tape() { return tape; }, get behind() { return behind; }, get paused() { return stay; },
    pause() { stay = true; if (!holding) video.pause(); }, play() { stay = false; if (!holding) video.play().catch(() => {}); },
    /** When what's on screen was broadcast (ms; on its way somewhere else: there), and the newest that's loaded. */
    get at() { return want && want.at ? want.at : landing != null && times.length ? times[times.length - 1].at + join.lead * 1000 : timeAt(video.currentTime); }, get newest() { return loadedNow().length && !held ? timeAt(bufEnd()) : null; } };
}
LiveFeed.concat = (list, size) => { if (list.length === 1) return list[0]; const b = new Uint8Array(size); let p = 0; for (const c of list) { b.set(c, p); p += c.length; } return b; };
/** The MSE type of a fragmented MP4 from its header (ftyp + moov); null until the whole moov is there. */
LiveFeed.mimeOf = (b) => {
  const u32 = (i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const type = (i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  let i = 0, moov = null;
  while (i + 8 <= b.length) {
    const n = u32(i), t = type(i + 4);
    if (n < 8) return null;
    if (t === 'moov') { if (i + n > b.length) return null; moov = [i, i + n]; break; }
    i += n;
  }
  if (!moov) return null;
  const find = (s, from = moov[0]) => { for (let j = from; j + 4 <= moov[1]; j++) if (b[j] === s.charCodeAt(0) && type(j) === s) return j; return -1; };
  const hex = (x) => x.toString(16).padStart(2, '0');
  let v = null;
  const avcC = find('avcC');
  if (avcC > 0) v = `avc1.${hex(b[avcC + 5])}${hex(b[avcC + 6])}${hex(b[avcC + 7])}`;
  else if (find('hvc1') > 0 || find('hev1') > 0) v = 'hvc1.1.6.L153.90';
  else if (find('av01') > 0) v = 'av01.0.08M.08';
  else if (find('vp09') > 0) v = 'vp09.00.40.08';
  const a = find('Opus') > 0 ? 'opus' : find('mp4a') > 0 ? 'mp4a.40.2' : null;
  const codecs = [v, a].filter(Boolean);
  return codecs.length ? `${v ? 'video' : 'audio'}/mp4; codecs="${codecs.join(',')}"` : null;
};
if (typeof module !== 'undefined') module.exports = { LiveFeed, MseFeed };
