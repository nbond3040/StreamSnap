'use strict';
/* Playback health watcher, shared by the movie/show player and Live TV.
   The browser keeps picture and sound locked together, so "out of sync" in practice means the picture can't keep up:
   frames get dropped, playback keeps stalling, or the picture shown lags behind the playback clock (the usual result of a
   seek that left the decoder behind). We watch for all three and report them to the player.
   Drift is measured per displayed frame: playback clock minus the frame's own timestamp. In sync that sits within a few
   tens of milliseconds either side of zero; a lagging picture shows up as a steady positive number. */
function PlaybackWatch(video, opts) {
  const o = { warmupMs: 10000, windowMs: 6000, minFrames: 100, dropRatio: 0.08, unseenMs: 8000, stallCount: 3, stallSpanMs: 30000, driftMs: 200, driftSamples: 24, settleMs: 1200, ...opts };
  // diagnostics: who this watcher belongs to ({ key, kind }) is added to everything it logs
  const dlog = (type, f = {}) => { if (typeof Diag !== 'undefined') Diag.log(type, { ...(o.diag ? o.diag() : {}), ...f }); };
  let startedAt = 0, last = null, stalls = [], strikes = {}, lastStrikeAt = 0, timer = null, suspect = 0;

  const quality = () => {
    const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
    return { dropped: q ? q.droppedVideoFrames : 0, total: q ? q.totalVideoFrames : 0, at: Date.now() };
  };
  const healthy = () => !video.paused && !video.ended && video.readyState >= 3;

  // ---- is the window being drawn at all? ----
  // Behind another window, on another workspace or minimized, the pictures have nowhere to go and Chromium counts them as dropped: a
  // burst of 50 or more as the window goes, and some more as it comes back. One evening's report had nine such "dropped frames" alarms,
  // and one of them turned every 60 fps channel to 30 for good. Not every desktop tells the page it's hidden, so the window is also
  // asked to draw four times a second: no answer within 0.7 s means it isn't being drawn.
  let unseenAt = 0, askedAt = 0;
  const hidden = () => typeof document !== 'undefined' && !!document.hidden;
  function askDrawn() {
    if (hidden()) unseenAt = Date.now();
    if (askedAt || !healthy() || typeof requestAnimationFrame !== 'function') return;
    askedAt = Date.now();
    requestAnimationFrame(() => { if (Date.now() - askedAt > 700) unseenAt = Date.now(); askedAt = 0; });
  }
  /** Not drawn now, or so lately that the count of dropped frames still has that in it. */
  function unseen() {
    if (hidden() || (askedAt && Date.now() - askedAt > 700)) unseenAt = Date.now();
    return Date.now() - unseenAt < o.unseenMs;
  }

  /** Call whenever a (re)connection starts, so the warm-up and the counters begin again. */
  function reset(fresh) {
    startedAt = Date.now(); stalls = []; suspect = 0; last = quality(); if (typeof driftReset === 'function') driftReset(o.settleMs);
    if (fresh) strikes = {};
  }

  function report(reason) {
    // forget old problems after a long calm stretch, so one bad minute an hour ago doesn't escalate today
    if (Date.now() - lastStrikeAt > 5 * 60 * 1000) strikes = {};
    const n = strikes[reason] = (strikes[reason] || 0) + 1; lastStrikeAt = Date.now();   // (each problem counted by itself)
    reset(false);
    dlog('restart', { reason, strike: n });
    o.onBehind(reason, n);
  }

  /** One evaluation; runs on a timer, and is callable directly (the tests do). */
  function check() {
    if (!healthy() || Date.now() - startedAt < o.warmupMs) { last = quality(); suspect = 0; return; }
    const now = quality();
    if (unseen()) { last = now; suspect = 0; }
    // (told to the player one check later: a window that has just gone out of sight shows that by then)
    else if (suspect) { suspect = 0; return report('dropped'); }
    else if (now.at - last.at >= o.windowMs) {
      const frames = now.total - last.total, dropped = now.dropped - last.dropped;
      last = now;
      if (frames >= 50 && dropped / frames > 0.02) dlog('frames', { dropped, frames });
      if (frames >= o.minFrames && dropped / frames > o.dropRatio) suspect = now.at;
    }
    if (o.minStallMs) longEnough();   // (one still going counts once it's long enough)
    stalls = stalls.filter((t) => Date.now() - t < o.stallSpanMs);
    if (stalls.length >= o.stallCount) return report('stalls');
  }

  // ---- picture vs clock drift: checked after every seek and every few seconds while playing ----
  const drift = { samples: [], settleUntil: 0, strikes: 0, lastFixAt: 0, bad: 0 };
  const median = (a) => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
  function driftReset(settleMs) { drift.samples = []; drift.settleUntil = Date.now() + settleMs; }
  /** One evaluation of the drift samples; callable directly (the tests do). Returns the median drift in ms, or null if undecided. */
  function driftCheck() {
    if (!o.onDrift || !healthy() || Date.now() < drift.settleUntil || drift.samples.length < o.driftSamples) return null;
    const m = median(drift.samples);
    drift.samples = drift.samples.slice(-Math.floor(o.driftSamples / 2));
    if (m >= 100) dlog('drift', { ms: Math.round(m) });
    if (m < o.driftMs) { drift.bad = 0; if (Date.now() - drift.lastFixAt > 20000) drift.strikes = 0; return m; }   // in sync (and stayed that way): forget earlier fixes
    if (++drift.bad < 2) return m;                                 // act only on a lag seen in two checks in a row, never on one reading
    drift.bad = 0;
    drift.strikes++; drift.lastFixAt = Date.now();
    driftReset(o.settleMs + 1500);                                  // give the fix time to take effect before judging again
    dlog('drift.fix', { ms: Math.round(m), strike: drift.strikes });
    o.onDrift(m, drift.strikes);
    return m;
  }
  // ---- how evenly the pictures come, for the diagnostics log ----
  // A picture that stands still while playing goes on (a stretch the provider's copy lacks) is neither a stall nor a dropped frame, so a
  // stuttering evening left nothing in the report. Once a minute when it wasn't even, otherwise every 10 minutes: pictures shown a
  // second, how many stood for longer than a tenth of a second, the longest, and how far the picture was behind the clock.
  const even = { last: 0, count: 0, ms: 0, shown: 0, held: 0, heldMs: 0, worst: 0, toldAt: 0 };
  const evenBreak = () => { even.last = 0; };
  function evenFrame(now, md) {
    const gap = even.last ? now - even.last : 0, n = Number.isFinite(md.presentedFrames) ? md.presentedFrames - even.count : 1;
    even.last = now; even.count = md.presentedFrames;
    if (!(gap > 0) || n < 1 || unseen()) return;
    even.ms += gap; even.shown += n;
    if (n === 1 && gap > 100) { even.held++; even.heldMs += gap; even.worst = Math.max(even.worst, gap); }   // (more than one: the page was late, not the picture)
    if (even.ms < 60000) return;
    if (even.worst >= 250 || even.held >= 5 || Date.now() - even.toldAt > 600000) {
      even.toldAt = Date.now();
      dlog('smooth', { fps: Math.round(even.shown / even.ms * 10000) / 10, held: even.held, heldMs: Math.round(even.heldMs), worstMs: Math.round(even.worst), ...(drift.samples.length ? { lagMs: Math.round(median(drift.samples)) } : {}) });
    }
    Object.assign(even, { ms: 0, shown: 0, held: 0, heldMs: 0, worst: 0 });
  }
  for (const e of ['seeking', 'pause', 'waiting', 'emptied', 'playing']) video.addEventListener(e, evenBreak);
  if (video.requestVideoFrameCallback) {
    const onFrame = (now, md) => {
      if (md && !video.paused && !video.seeking) evenFrame(now, md); else evenBreak();
      if (!video.paused && !video.seeking && md && Number.isFinite(md.mediaTime)) {
        const d = (video.currentTime - md.mediaTime) * 1000;
        if (Math.abs(d) < 5000) { drift.samples.push(d); if (drift.samples.length > 90) drift.samples.shift(); }   // a loop or a jump isn't drift
      }
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }
  video.addEventListener('seeking', () => driftReset(o.settleMs));
  video.addEventListener('seeked', () => { driftReset(o.settleMs); setTimeout(driftCheck, o.settleMs + 1200); });   // every skip gets its own check, soon after it settles
  video.addEventListener('playing', () => driftReset(o.settleMs));
  video.addEventListener('ratechange', () => driftReset(o.settleMs));          // fast playback through a lead-in isn't drift

  // ---- stalls, for the diagnostics log: how long, and whether right after a skip or a (re)start ----
  let stallAt = 0, lastSeekAt = 0, played = false;
  const endStall = (extra) => {
    if (!stallAt) return;
    const ms = Date.now() - stallAt;
    if (ms >= 300) dlog('stall', { start: stallAt, ms, afterSeek: stallAt - lastSeekAt < 4000, atStart: !played, pos: Math.round(video.currentTime), ...extra });
    stallAt = 0;
  };
  video.addEventListener('waiting', () => { if (!stallAt) stallAt = Date.now(); });
  video.addEventListener('playing', () => { endStall(); played = true; });
  video.addEventListener('seeking', () => { lastSeekAt = Date.now(); });
  video.addEventListener('emptied', () => { endStall({ closed: true }); played = false; });
  // only stalls in the middle of playback count towards "keeps stalling": not the short waits right after a skip or a new stream.
  // With `minStallMs`, only ones that lasted that long (Live TV: a hitch the player stepped over in a third of a second isn't one;
  // three of those once restarted a channel, which cost three seconds of black for nothing)
  let countFrom = 0;
  video.addEventListener('waiting', () => {
    if (!(video.currentTime > 0 && played && Date.now() - lastSeekAt > 4000 && Date.now() - startedAt >= o.warmupMs)) return;
    if (!o.minStallMs) stalls.push(Date.now()); else countFrom = Date.now();
  });
  const longEnough = () => { if (countFrom && Date.now() - countFrom >= o.minStallMs) { stalls.push(countFrom); countFrom = 0; } };
  video.addEventListener('playing', () => { longEnough(); countFrom = 0; });
  video.addEventListener('seeking', () => { countFrom = 0; });   // (stepped over: not a stall of the stream)
  timer = setInterval(() => { check(); driftCheck(); }, 2000);
  const asking = typeof requestAnimationFrame === 'function' ? setInterval(askDrawn, 250) : null;
  reset(true);
  return { reset, check, driftCheck, _drift: drift, stop: () => { clearInterval(timer); clearInterval(asking); }, get strikes() { return Object.values(strikes).reduce((a, b) => a + b, 0); } };
}

/* The "Buffering…" overlay goes when the video says 'playing'. When playback picks up again by itself (stepping over a small gap
   between two loaded pieces, a refill that ended), Chromium doesn't always say so, and the overlay stayed on top of a picture that
   was playing. While it's up: once the picture has moved on, it is playing, whatever was or wasn't said. */
function ResumeWatch(video, resumed) {
  let timer = null, from = 0;
  const stop = () => { clearInterval(timer); timer = null; };
  const start = () => {
    from = video.currentTime;
    clearInterval(timer);
    timer = setInterval(() => {
      if (!video.paused && video.readyState >= 3 && video.currentTime - from > 0.3) { stop(); resumed(); }
    }, 500);
  };
  return { start, stop };
}

/* While a player is buffering, ask the server who is holding the stream up (the provider, or this computer's re-encoding)
   and report it. start() polls every 3 s until stop(); onResult gets { verdict, text, ... }. */
const BufferInfo = (() => {
  let timer = null, delay = null;
  const stop = () => { clearTimeout(delay); clearInterval(timer); delay = timer = null; };
  function start(getKey, onResult) {
    if (timer || delay) return;                       // already watching this stall
    delay = setTimeout(() => {                        // brief hiccups aren't worth a message
      delay = null;
      const poll = async () => {
        const key = getKey();
        if (!key) return;
        try { onResult(await (await fetch('/api/health?key=' + encodeURIComponent(key))).json()); } catch { /* ignore */ }
      };
      poll(); timer = setInterval(poll, 3000);
    }, 3000);
  }
  return { start, stop };
})();
if (typeof module !== 'undefined') module.exports = { PlaybackWatch, BufferInfo, ResumeWatch };
