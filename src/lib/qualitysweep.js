'use strict';
/* While nothing plays or records (a movie or show playing counts: no checks competing with it for the computer): find out what the channels people choose between really send.

   Which copy of a network, which feed of a game, plays first is decided by measured quality (lib/chanquality.js) where it's known,
   and by the channel's name ("FHD", "4K") where it isn't, which is often wrong both ways. Measuring means connecting, and a plan
   may allow one connection: so only when the app isn't using the provider, one channel at a time, and anything that starts
   playing cancels a check at once (chanquality.cancelChecks).

   Each channel: its playlist first (a few kilobytes: some providers list each version's resolution and bitrate there; a finished
   playlist is a "coming up" placeholder, so the slot isn't on yet), then, if the playlist doesn't say, a couple of megabytes of
   the stream itself. What's measured stays three days and is re-checked after one.

   What: today's events, live or starting soon, then the copies of every Lineup network that has more than one, sports first. */
const chanquality = require('./chanquality');
const providers = require('./providers');
const hls = require('./hls');
const diag = require('./diag');
const { PROVIDER_UA } = require('./xtream');

const TICK_MS = 15000, FRESH_MS = 24 * 3600000, NOT_ON_MS = 60 * 60000, PER_HOUR = 120, START_AFTER_MS = 2 * 60000;
const notOn = new Map();     // channel id -> when its playlist was a placeholder
const gaveNothing = new Map();   // channel id -> when a check got nothing usable (off air, refused): not tried again for 6 hours
let queue = [], builtAt = 0, timer = null, running = false, done = [], startedAt = 0;
const stats = { playlist: 0, measured: 0, placeholders: 0, failed: 0 };

/**
 * @param o.cfg()       the settings
 * @param o.busy()      true while the app is using a provider (live, a recording, a game card's own checks)
 * @param o.wanted(cfg) -> Promise<[channel ids]> in the order to measure them
 */
function start(o) {
  if (timer || process.env.STREAMSNAP_NO_SWEEP) return;
  startedAt = Date.now();
  timer = setInterval(() => step(o).catch(() => {}), TICK_MS);
  timer.unref();
}
function stop() { clearInterval(timer); timer = null; }

async function step(o) {
  if (running || Date.now() - startedAt < START_AFTER_MS) return;
  const cfg = o.cfg();
  if (!providers.configured(cfg) || o.busy() || chanquality.checking()) return;
  const now = Date.now();
  done = done.filter((t) => now - t < 3600000);
  if (done.length >= PER_HOUR) return;
  running = true;
  try {
    if (!queue.length || now - builtAt > 10 * 60000) {
      builtAt = now;
      queue = (await o.wanted(cfg)).filter((id) => {
        const q = chanquality.get(id);
        // (a placeholder found by a stream check counts too: the same "coming up" slots were measured every 9 minutes, all day)
        return !(q && q.at && now - q.at < FRESH_MS) && !(now - (notOn.get(id) || 0) < NOT_ON_MS) && !chanquality.placeholderSince(id, NOT_ON_MS)
          && !(now - (gaveNothing.get(id) || 0) < 6 * 3600000) && !chanquality.failedRecently(id);
      });
      if (queue.length) diag.log('quality.sweep', { queued: queue.length, ...stats });
    }
    const id = queue.shift();
    if (id == null || o.busy()) return;
    done.push(now);
    await one(cfg, id, o);
  } finally { running = false; }
}

async function one(cfg, id, o) {
  // 1) the playlist: free of video
  if (cfg.liveFormat !== 'ts') {
    const ac = new AbortController();
    const stopIfBusy = setInterval(() => { if (o.busy()) ac.abort(); }, 500);
    const info = await hls.inspect(providers.liveUrl(cfg, id, 'm3u8'), { signal: ac.signal, ua: PROVIDER_UA, key: String(id) }).catch(() => null);
    clearInterval(stopIfBusy);
    if (o.busy()) return;
    if (info && info.complete) { notOn.set(id, Date.now()); stats.placeholders++; return; }
    if (info && info.height && info.kbps) { chanquality.record(id, info, 'playlist'); stats.playlist++; return; }
  }
  // 2) the stream itself, briefly
  const q = await chanquality.measure(id, providers.liveUrl(cfg, id));
  if (q) stats.measured++;
  else if (chanquality.placeholderSince(id, 60000)) { notOn.set(id, Date.now()); stats.placeholders++; }
  else if (!o.busy()) { gaveNothing.set(id, Date.now()); stats.failed++; }   // (not when it was cut short for something starting to play)
}

/** Is this slot showing a placeholder (its playlist was finished, within the last hour)? */
const placeholder = (id) => Date.now() - (notOn.get(Number(id)) || 0) < NOT_ON_MS;

module.exports = { start, stop, placeholder, _step: step, _stats: stats, _notOn: notOn, _reset() { queue = []; builtAt = 0; done = []; startedAt = 0; running = false; notOn.clear(); gaveNothing.clear(); Object.assign(stats, { playlist: 0, measured: 0, placeholders: 0, failed: 0 }); } };
