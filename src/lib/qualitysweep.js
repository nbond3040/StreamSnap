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
// A provider someone else is watching on (the phone app, another device: the provider counts their connection) is left alone for a
// while. Each check takes the account's connection for a few seconds, every 15 s: a provider that drops the oldest connection when
// a new one comes cut the phone's stream off again and again (it "almost never" opened), one that refuses answered 460 to each
// check instead (20 times in a row on Dec 18).
const YIELD_MS = 3 * 60000;
const yieldUntil = new Map();   // provider index -> until when
const REFUSED = /answered (401|403|429|45[6-9]|46[0-2]|509|503)\b/;
// An account that allows one connection isn't checked in the background at all: each check (a playlist, a couple of megabytes
// of stream) holds the only connection, and the provider goes on counting it for up to a minute after. The phone app was refused
// (460, "1 of 1 connections in use") again and again, 50 s after it had let go, while this ran up to 120 checks an hour (Dec 20).
const solo = new Set();   // providers skipped for that, logged once
const skipSolo = (p) => { if (!solo.has(p)) { solo.add(p); diag.log('quality.sweep.skip', { provider: p + 1, why: 'the account allows one connection: a check would lock out the phone and other devices' }); } };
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
    // Working out the queue goes through every channel the providers have (0.5-3.7 s of the server for 110 000 of them), so at most
    // every 10 minutes, an empty one too: leaving out one-connection accounts emptied it at once, and it was worked out again every
    // 15-30 s, 1356 times in 16 hours (Dec 21). With only such accounts there's nothing to work out.
    if (now - builtAt > 10 * 60000) {
      builtAt = now;
      if (o.maxOn && !(await Promise.all(providers.list(cfg).map((x) => o.maxOn(cfg, x.idx).catch(() => 1)))).some((m) => m > 1)) {
        for (const x of providers.list(cfg)) skipSolo(x.idx);
        queue = []; return;
      }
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
    const p = providers.providerOf(id);
    const max = o.maxOn ? await o.maxOn(cfg, p).catch(() => 1) : Infinity;
    if (max <= 1) {
      queue = queue.filter((x) => providers.providerOf(x) !== p);
      skipSolo(p);
      return;
    }
    if ((yieldUntil.get(p) || 0) > now) { queue.push(id); return; }
    // (somebody else on this account right now: not now)
    const others = o.othersOn ? await o.othersOn(cfg, p).catch(() => 0) : 0;
    if (others > 0) { yieldUntil.set(p, now + YIELD_MS); queue.push(id); diag.log('quality.sweep.yield', { provider: p + 1, active: others, why: 'in use elsewhere' }); return; }
    done.push(now);
    await one(cfg, id, o);
  } finally { running = false; }
}

/**
 * One channel, told as quickly as it can be: its playlist first (a few kilobytes: a finished one is a "coming up" placeholder, and
 * some providers list each version's resolution and bitrate), then a couple of megabytes of the stream when the playlist doesn't say.
 * A placeholder used to take a whole stream check to find (4-6 s: a still card at 193 kbit/s never fills the 2.5 MB it waits for).
 * -> { how: 'placeholder' | 'playlist' | 'measured' | 'nothing' | 'stopped', q }
 */
async function check(cfg, id, { signal } = {}) {
  if (cfg.liveFormat !== 'ts') {
    const info = await hls.inspect(providers.liveUrl(cfg, id, 'm3u8'), { signal, ua: PROVIDER_UA, key: String(id) }).catch(() => null);
    if (signal && signal.aborted) return { how: 'stopped' };
    if (info && info.complete) { notOn.set(Number(id), Date.now()); return { how: 'placeholder' }; }
    if (info && info.height && info.kbps) { chanquality.record(id, info, 'playlist'); return { how: 'playlist', q: chanquality.get(id) }; }
  }
  const why = {};
  const q = await chanquality.measure(id, providers.liveUrl(cfg, id), { signal, why });
  if (q) return { how: 'measured', q };
  if (REFUSED.test(why.error || '')) return { how: 'refused', error: why.error };   // (the account's connections are in use)
  if (signal && signal.aborted) return { how: 'stopped' };
  if (chanquality.placeholderSince(id, 60000)) { notOn.set(Number(id), Date.now()); return { how: 'placeholder' }; }
  return { how: 'nothing' };
}

let current = null;   // the check running now: { ac, done }
/** Stop the check running now and wait for it to let go of its connection (a game card's own checks go first). */
async function yieldNow() { const c = current; if (c) { c.ac.abort(); await c.done.catch(() => {}); } }

async function one(cfg, id, o) {
  const ac = new AbortController();
  const stopIfBusy = setInterval(() => { if (o.busy()) ac.abort(); }, 500);
  let r;
  const done = check(cfg, id, { signal: ac.signal });
  current = { ac, done };
  try { r = await done; } finally { clearInterval(stopIfBusy); current = null; }
  if (r.how === 'placeholder') stats.placeholders++;
  else if (r.how === 'playlist') stats.playlist++;
  else if (r.how === 'measured') stats.measured++;
  else if (r.how === 'refused') { const p = providers.providerOf(id); yieldUntil.set(p, Date.now() + YIELD_MS); diag.log('quality.sweep.yield', { provider: p + 1, why: r.error }); }
  else if (r.how === 'nothing' && !o.busy()) { gaveNothing.set(id, Date.now()); stats.failed++; }   // (not when it was cut short for something starting to play)
}

/** Is this slot showing a placeholder (its playlist was finished, within the last hour)? */
const placeholder = (id, ms = NOT_ON_MS) => Date.now() - (notOn.get(Number(id)) || 0) < ms;
/** When this channel's playlist was last seen finished (0: never). */
const placeholderAt = (id) => notOn.get(Number(id)) || 0;

module.exports = { start, stop, check, yieldNow, _yieldUntil: yieldUntil, placeholder, placeholderAt, _step: step, _stats: stats, _notOn: notOn, _reset() { queue = []; builtAt = 0; done = []; startedAt = 0; running = false; notOn.clear(); gaveNothing.clear(); yieldUntil.clear(); solo.clear(); Object.assign(stats, { playlist: 0, measured: 0, placeholders: 0, failed: 0 }); } };
