'use strict';
// Diagnostics: a rolling log of what happened around playback (stalls, what the provider delivered, what this computer was busy
// with), kept in memory and in <config>/logs/diagnostics.jsonl, and a report the user can save from Settings and send back.
// Nothing here records a URL, a key or a password: only names, sizes, timings and rates.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');
const config = require('./config');

const RING = 25000, FILE_MAX = 5 * 1024 * 1024;
const ring = [];
let pending = [], flushTimer = null, enabledCache = { at: 0, on: true };
const busy = new Map();                  // background activity name -> how many are running

const dir = () => path.join(config.dir, 'logs');
const file = () => path.join(dir(), 'diagnostics.jsonl');

function enabled() {
  if (Date.now() - enabledCache.at > 10000) enabledCache = { at: Date.now(), on: config.loadConfig().diagnostics !== false };
  return enabledCache.on;
}

function flush() {
  flushTimer = null;
  if (!pending.length) return;
  const lines = pending.join('\n') + '\n'; pending = [];
  fs.mkdir(dir(), { recursive: true, mode: 0o700 }, () => {
    fs.stat(file(), (err, st) => {
      const write = () => fs.appendFile(file(), lines, { mode: 0o600 }, () => {});
      if (!err && st.size > FILE_MAX) fs.rename(file(), file() + '.1', write); else write();
    });
  });
}

/** Record one event. `fields` must be plain data: never put a URL or a secret in here. */
// Error text from ffmpeg or a provider can quote the address it was reading, and an IPTV address carries the account's username and
// password: every string is cleaned before it's kept.
const scrub = (v) => (typeof v === 'string'
  ? v.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, '<address>').replace(/\/(live|movie|series)\/[^/\s]+\/[^/\s]+\//gi, '/$1/<login>/')
  : Array.isArray(v) ? v.map(scrub) : v);
function log(type, fields = {}) {
  if (!enabled()) return;
  const clean = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) clean[k] = scrub(v);
  const e = { t: Date.now(), type, ...clean };
  e.t = Date.now(); e.type = type;   // a field called t or type must never replace the event's own time and kind (it once did, and those events vanished)
  ring.push(e); if (ring.length > RING) ring.shift();
  pending.push(JSON.stringify(e));
  if (!flushTimer) { flushTimer = setTimeout(flush, 1500); if (flushTimer.unref) flushTimer.unref(); }
}

/** Mark a background job as running (it's attached to any stall that happens meanwhile). Returns the function that ends it. */
function begin(name, fields = {}) {
  busy.set(name, (busy.get(name) || 0) + 1);
  const t0 = Date.now();
  log('busy.start', { name, ...fields });
  let done = false;
  return (more = {}) => {
    if (done) return; done = true;
    busy.set(name, Math.max(0, (busy.get(name) || 1) - 1));
    log('busy.end', { name, ms: Date.now() - t0, ...more });
  };
}
const busyNow = () => [...busy.entries()].filter(([, n]) => n > 0).map(([k]) => k);

/** Time a synchronous piece of work and log it when it's slow enough to matter (it holds up every stream while it runs). */
function timeSync(name, fn, minMs = 15) {
  const t0 = process.hrtime.bigint();
  try { return fn(); } finally {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (ms >= minMs) log('slow', { name, ms: Math.round(ms) });
  }
}

// ---- how long the server's event loop was blocked: every stream byte passes through it ----
let loopMon = null, loopTimer = null, isPlaying = () => false;
function start(playing) {
  if (loopMon) return;
  isPlaying = playing || isPlaying;
  loopMon = monitorEventLoopDelay({ resolution: 20 }); loopMon.enable();
  loopTimer = setInterval(() => {
    const max = loopMon.max / 1e6, p99 = loopMon.percentile(99) / 1e6;
    loopMon.reset();
    if (isPlaying() || max > 150) log('loop', { p99: Math.round(p99), max: Math.round(max), mem: Math.round(process.memoryUsage().rss / 1e6), ...(max >= 300 ? { pc: require('./cpuload').pc() } : {}) });   // (held up that long: was it the whole computer?)
  }, 10000);
  if (loopTimer.unref) loopTimer.unref();
}

// ---- the report ----
// Reading the log back used to parse up to 10 MB in one go, which froze the whole app (and every stream) for 1.5-6 seconds whenever
// Settings opened or a report was saved. Now it reads in the background and parses in slices, letting streams through in between.
const tick = () => new Promise((r) => setImmediate(r));
async function readAll() {
  const out = [];
  for (const f of [file() + '.1', file()]) {
    let text = '';
    try { text = await fs.promises.readFile(f, 'utf8'); } catch { continue; }
    const lines = text.split('\n'); text = '';
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) { try { out.push(JSON.parse(lines[i])); } catch { /* torn line */ } }
      if (i % 2000 === 1999) await tick();
    }
  }
  const seen = new Set(out.map((e) => `${e.t}|${e.type}`));
  for (const e of ring) if (!seen.has(`${e.t}|${e.type}`)) out.push(e);
  await tick();
  return out.sort((a, b) => a.t - b.t);
}

function summarize(events, sinceMs) {
  const ev = events.filter((e) => e.t >= sinceMs);
  const stalls = ev.filter((e) => e.type === 'stall');
  const real = stalls.filter((s) => !s.afterSeek && !s.atStart);
  const secs = (list) => Math.round(list.reduce((n, s) => n + (s.ms || 0), 0) / 1000);
  const by = {};
  for (const s of real) { const k = s.verdict || 'unknown'; by[k] = (by[k] || 0) + 1; }
  const health = ev.filter((e) => e.type === 'health' && e.inKbps != null);
  const starved = health.filter((h) => h.needKbps && h.inKbps < h.needKbps);
  const loops = ev.filter((e) => e.type === 'loop');
  const loopBad = loops.filter((l) => l.max >= 100);
  const slow = ev.filter((e) => e.type === 'slow');
  const withBusy = real.filter((s) => s.busy && s.busy.length);
  const counts = (type) => ev.filter((e) => e.type === type).length;
  const findings = [];
  if (real.length && by.provider >= real.length / 2) findings.push(`Most stalls (${by.provider} of ${real.length}) happened while the provider was delivering less than the stream needs: the provider or the network is the bottleneck.`);
  if (by.local) findings.push(`${by.local} stall(s) happened while this computer was the bottleneck (converting video too slowly).`);
  if (withBusy.length) {
    const tally = {}; withBusy.forEach((s) => s.busy.forEach((b) => { tally[b] = (tally[b] || 0) + 1; }));
    findings.push(`${withBusy.length} stall(s) overlapped background work: ${Object.entries(tally).map(([k, n]) => `${k} ×${n}`).join(', ')}.`);
  }
  if (loopBad.length) findings.push(`The app's server froze for 100 ms or more ${loopBad.length} time(s) (worst ${Math.max(...loopBad.map((l) => l.max))} ms).`);
  if (counts('drift.fix')) findings.push(`Automatic re-sync acted ${counts('drift.fix')} time(s).`);
  // only a first strike restarts the stream; later ones show the "keeps dropping frames / stalling" warning instead
  const restarts = ev.filter((e) => e.type === 'restart' && (e.strike || 1) === 1).length, warned = counts('restart') - restarts;
  if (restarts) findings.push(`Playback was restarted automatically ${restarts} time(s) because it fell behind.`);
  const blank = stalls.filter((s) => s.kind === 'vod' && s.atStart && s.closed && s.ms >= 8000).length;
  if (blank) findings.push(`${blank} time(s) a film or episode showed no picture for 8 s or more before it was closed or opened again.`);
  if (counts('mse.short')) findings.push(`${counts('mse.short')} time(s) a video ended sooner than its file says: taken as the end.`);
  const outside = ev.filter((e) => e.type === 'seek.outside'), old = outside.filter((e) => !e.taken).length;
  if (outside.length) findings.push(`Something outside the player (media keys, the desktop's media controls) moved the video ${outside.length} time(s)${old ? `, ${old} of them to the place of the episode before: not followed` : ''}.`);
  if (warned > 0) findings.push(`The "keeps dropping frames / stalling" warning was shown ${warned} time(s).`);
  if (counts('live.reconnect')) findings.push(`The live provider dropped the connection ${counts('live.reconnect')} time(s) (reconnected).`);
  if (counts('gpu.fallback')) findings.push(`A conversion failed on the graphics card and was redone on the processor ${counts('gpu.fallback')} time(s).`);
  const crashes = ev.filter((e) => e.type === 'app.crash');
  if (crashes.length) {
    const tally = {}; crashes.forEach((c) => { const k = `${c.proc === 'window' ? 'the window' : c.proc} (${c.reason})`; tally[k] = (tally[k] || 0) + 1; });
    findings.push(`Something crashed ${crashes.length} time(s): ${Object.entries(tally).map(([k, n]) => `${k} ×${n}`).join(', ')}.`);
  }
  // the window's memory (RAM + swap): how large it got, and whether it had to be reloaded for it (desktop/main.cjs, watchMemory)
  const mem = ev.filter((e) => e.type === 'app.mem' || e.type === 'app.mem.high');
  if (mem.some((e) => e.type === 'app.mem.high') || counts('app.mem.reload')) {
    const top = mem.reduce((a, e) => ((e.windowMB || 0) > (a.windowMB || 0) ? e : a), {});
    findings.push(`The window's memory grew large: up to ${top.windowMB} MB (JS ${top.heapMB ?? '?'} MB, ${top.nodes ?? '?'} page elements, on ${top.view || '?'}${top.video ? `, video ${top.paused ? 'paused' : 'playing'}, ${top.bufferedS} s loaded, ${top.cues} caption lines` : ''})${counts('app.mem.reload') ? `; reloaded ${counts('app.mem.reload')} time(s) to keep the computer from running out` : ''}.`);
  }
  // captions: how often a file-matched track was found, and how often timing had to be fixed by hand (the last delay set per video)
  const lists = ev.filter((e) => e.type === 'subs.list');
  if (lists.length) findings.push(`Captions were looked up for ${lists.length} video(s); ${lists.filter((e) => e.forFile > 0).length} had a track made for that exact file${lists.some((e) => !e.hashed) ? ` (${lists.filter((e) => !e.hashed).length} couldn’t be fingerprinted)` : ''}.`);
  const capsOn = ev.filter((e) => e.type === 'subs.on'), capsShown = ev.filter((e) => e.type === 'subs.lines');
  if (capsOn.length) {
    const inside = capsOn.filter((e) => e.source === 'in-file'), of = (k) => inside.filter((e) => e.kind === k).length, wait = capsShown.map((e) => e.ms).sort((a, b) => a - b);
    findings.push(`Captions were on ${capsOn.length} time(s): ${inside.length} from inside the file (${of('ass')} styled, ${of('pgs') + of('dvd')} pictures), ${capsOn.length - inside.length} downloaded.${wait.length ? ` The file’s own lines were there after ${(wait[wait.length >> 1] / 1000).toFixed(1)} s (slowest ${(wait[wait.length - 1] / 1000).toFixed(1)} s).` : ''}${inside.length > capsShown.length ? ` ${inside.length - capsShown.length} time(s) none had come by before it was changed or closed.` : ''}${counts('subs.styled.fail') ? ` Styled ones couldn’t be drawn ${counts('subs.styled.fail')} time(s) (plain text instead).` : ''}${counts('subs.get.fail') ? ` ${counts('subs.get.fail')} download(s) failed.` : ''}`);
  }
  const auto = ev.filter((e) => e.type === 'subs.autosync');
  if (auto.length) {
    const n = (f) => auto.filter(f).length;
    findings.push(`Downloaded captions were checked against the video ${auto.length} time(s): ${n((e) => e.how === 'track' && !e.already)} lined up using the file’s own subtitles, ${n((e) => e.how === 'length')} by the video’s length, ${n((e) => e.already)} already in time, ${n((e) => e.how === 'none')} couldn’t be checked${n((e) => e.how === 'none' && e.ref === 'none') ? ` (${n((e) => e.how === 'none' && e.ref === 'none')} had no subtitles in the file to compare with)` : ''}.`);
  }
  const heard = ev.filter((e) => e.type === 'subs.heard');
  if (heard.length) {
    const sure = heard.filter((e) => e.sure), moved = sure.filter((e) => Math.abs(e.by) >= 0.4);
    findings.push(`Downloaded captions were compared with the voices ${heard.length} time(s): ${moved.length} moved${moved.length ? ` (by ${moved.slice(-6).map((e) => `${e.by > 0 ? '+' : ''}${e.by}`).join(', ')} s)` : ''}, ${sure.length - moved.length} right as they were, ${heard.length - sure.length} not clear enough to say.`);
  }
  // who was using the processor: the window, its graphics process, the server, the converters (each as % of one core)
  // (before Dec 29 all but the converters' was a share of the whole processor)
  const cpu = ev.filter((e) => e.type === 'appcpu').map((e) => { if (e.each === 'core') return e; const k = e.cores || 1, o = { ...e }; for (const n of ['window', 'gpu', 'app', 'other']) o[n] = (e[n] || 0) * k; o.total = o.window + o.gpu + o.app + o.other + (e.ffmpeg || 0); return o; });
  if (cpu.length) {
    const peak = (k) => Math.max(...cpu.map((e) => e[k] || 0)), avg = (k) => Math.round(cpu.reduce((n, e) => n + (e[k] || 0), 0) / cpu.length);
    findings.push(`Processor use by StreamSnap (% of one core; ${cpu[cpu.length - 1].cores || '?'} cores): window avg ${avg('window')} / peak ${peak('window')}, graphics avg ${avg('gpu')} / peak ${peak('gpu')}, app avg ${avg('app')} / peak ${peak('app')}, converters avg ${avg('ffmpeg')} / peak ${peak('ffmpeg')}.`);
  }
  // the whole computer at those moments (and whenever the server was held up): a computer bogged down by something else shows here
  const pcs = ev.filter((e) => (e.type === 'appcpu' || e.type === 'loop') && e.pc).map((e) => e.pc);
  if (pcs.length) {
    const nums = (k) => pcs.map((p) => p[k]).filter(Number.isFinite), hi = (k) => (nums(k).length ? Math.max(...nums(k)) : null), lo = (k) => (nums(k).length ? Math.min(...nums(k)) : null);
    findings.push(`The whole computer meanwhile: processor up to ${hi('cpuPct') ?? '?'}% busy${lo('mhz') ? `, clock ${lo('mhz')}-${hi('mhz')} MHz` : ''}, at least ${lo('freeMB') ?? '?'} MB of memory free${hi('waitCpu') != null ? `; programs waiting for the processor up to ${hi('waitCpu')}% of the time, for memory ${hi('waitMem') ?? 0}%, for the disk ${hi('waitDisk') ?? 0}%` : ''}.`);
  }
  // pictures left out, and what the processor was doing right then: slowed down to save power, or busy with other programs?
  const left = ev.filter((e) => e.type === 'frames' && e.frames && e.dropped / e.frames >= 0.05);
  if (left.length) {
    const near = new Set(), mid = (l) => { const s = l.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
    for (const e of left) for (const c of cpu) if (Math.abs(c.t - e.t) < 30000) near.add(c);
    const then = [...near], rest = cpu.filter((c) => !near.has(c) && c.window >= 20), mhz = (l) => mid(l.map((c) => c.pc && c.pc.mhz)), others = (l) => mid(l.map((c) => (c.pc && Number.isFinite(c.pc.cpuPct) ? Math.max(0, c.pc.cpuPct - c.total / (c.cores || 1)) : NaN)));
    findings.push(`Pictures were left out (5% or more) in ${left.length} stretch(es) of a few seconds, ${Math.round(100 * Math.max(...left.map((e) => e.dropped / e.frames)))}% at the worst.${mhz(then) ? ` The processor ran at about ${mhz(then)} MHz then${mhz(rest) ? ` (otherwise ${mhz(rest)})` : ''}${others(then) != null ? `, and other programs used ${Math.round(others(then))}% of it${others(rest) != null ? ` (otherwise ${Math.round(others(rest))}%)` : ''}` : ''}.` : ''}`);
  }
  // a processor held at a fraction of its speed: playing goes on badly then, whatever the connection does
  const crawl = cpu.filter((e) => e.window + (e.ffmpeg || 0) >= 20 && e.pc && e.pc.mhz && e.pc.mhz < 900);
  if (crawl.length) {
    const last = crawl[crawl.length - 1].pc, times = crawl.filter((e, i) => !i || e.t - crawl[i - 1].t > 120000).map((e) => new Date(e.t).toISOString().slice(5, 16).replace('T', ' '));
    findings.push(`The computer held its processor at under 900 MHz while something was playing: from ${times.slice(-4).join(', ')} UTC.${last.onBattery != null ? ` The last time it was ${last.onBattery ? 'on battery' : 'plugged in'}${last.battery ? ` (${last.battery}%)` : ''}${last.mode ? `, power mode ${last.mode}` : ''}${last.maxMhz ? `, allowed up to ${last.maxMhz} MHz` : ''}${last.tempC ? `, ${last.tempC} °C` : ''}.` : ''}`);
  }
  const jumps = ev.filter((e) => e.type === 'seek' && typeof e.loaded === 'boolean');
  if (jumps.length) findings.push(`Skips in films: ${jumps.filter((e) => e.loaded).length} to a part that was loaded, ${jumps.filter((e) => !e.loaded).length} where the stream had to be opened there.`);
  if (counts('player.ease')) findings.push(`4K was played at 1080p ${counts('player.ease')} time(s) because this computer couldn’t keep up.`);
  const mended = ev.filter((e) => e.type === 'compat.mended');
  if (mended.length) findings.push(`Damaged pictures in the files: ${mended.filter((e) => !e.leftOut).length} mended on the way, ${mended.filter((e) => e.leftOut).length} left out.`);
  if (counts('decode.again') || counts('decode.fallback')) findings.push(`The window couldn’t take a picture of a film ${counts('decode.again') + counts('decode.fallback')} time(s): the stream was opened again ${counts('decode.again')} time(s), converted ${counts('decode.fallback')} time(s).`);
  // crash dumps read at start (desktop/main.cjs): which process, the signal, and where (symbolized with Electron's debug symbols)
  const crumbs = ev.filter((e) => e.type === 'app.crumbs');
  for (const c of crumbs.slice(-2)) {
    const procs = ((c.last && c.last.procs) || []).map((p) => `${p.type} ${p.mb} MB${p.fds != null ? `, ${p.fds} files` : ''}${p.maps != null ? `, ${p.maps} maps` : ''}`).join('; ');
    findings.push(`Before the app went down (last sample ${c.lastSampleAgoS} s earlier): ${procs || 'no process data'}${c.last && c.last.shm ? `; shared memory ${c.last.shm.usedMB} of ${c.last.shm.sizeMB} MB` : ''}${(c.grew || []).length ? `; growing: ${c.grew.map((g) => `${g.what} ${g.from} → ${g.to}`).join(', ')}` : '; nothing was growing'}.`);
  }
  const away = events.filter((e) => e.type === 'net.home'), back = events.filter((e) => e.type === 'net.home.back'), wk = events.filter((e) => e.type === 'live.wifi.weak');
  if (away.length) {
    const at = {}; for (const e of away) at[e.where] = (at[e.where] || 0) + 1; const say = { link: 'off the network', router: 'the router didn’t answer', internet: 'the router answered, the internet didn’t' };
    findings.push(`This computer’s own internet was gone ${away.length} time(s) while Live TV played (${Object.entries(at).map(([k, n]) => `${say[k] || k} ×${n}`).join(', ')})${back.length ? `, ${Math.round(Math.max(...back.map((e) => e.secs)))} s at the longest` : ''}: not the providers’ doing.`);
  }
  if (wk.length) findings.push(`The Wi-Fi was weak when Live TV had trouble ${wk.length} time(s) (down to ${Math.min(...wk.map((e) => e.signal))}%).`);
  const holds = ev.filter((e) => e.type === 'live.hold');
  const still = ev.filter((e) => e.type === 'smooth' && e.worstMs >= 250);
  if (still.length) findings.push(`The picture stood still while playing went on: ${still.reduce((n, e) => n + e.held, 0)} times in ${still.length} minute(s), the longest ${Math.round(Math.max(...still.map((e) => e.worstMs)) / 100) / 10} s.`);
  const moved = ev.filter((e) => e.type === 'live.avsync.apply' && Math.abs(e.ms) >= 250);
  if (moved.length) findings.push(`Live TV: the sound was moved by ${moved.map((e) => `${e.ms} ms`).slice(0, 6).join(', ')} at a switch, as measured between the two copies.`);
  const lacks = ev.filter((e) => e.type === 'live.holes' && e.holes);
  if (lacks.length) {
    const by = {}; for (const e of lacks) { const x = by[e.key] = by[e.key] || { n: 0, s: 0 }; x.n += e.holes; x.s += e.missingS; }
    findings.push(`Live TV: copies that came from the provider with stretches missing: ${Object.entries(by).sort((a, b) => b[1].s - a[1].s).slice(0, 5).map(([k, x]) => `${k} (${x.n}, ${Math.round(x.s)} s in all)`).join(', ')}. The picture jumps or stands still there.`);
  }
  if (holds.length) findings.push(`Live TV: stayed on (reconnected) the channel playing ${holds.length} time(s) rather than move to a backup not known to carry the same broadcast.`);
  const cards = ev.filter((e) => e.type === 'nba.card'), nchecks = ev.filter((e) => e.type === 'nba.check');
  if (cards.length || nchecks.length) {
    const med = (a) => { const v = a.filter(Number.isFinite).sort((x, y) => x - y); return v.length ? v[v.length >> 1] : 0; };
    const by = {}; for (const e of nchecks) (by[e.how] = by[e.how] || []).push(e.ms);
    findings.push(`NBA game cards: opened ${cards.length} time(s); channel list ${med(cards.map((e) => e.listMs))} ms, matching ${med(cards.map((e) => e.matchMs))} ms and guide ${med(cards.map((e) => e.guideMs))} ms (medians); channel checks: ${Object.entries(by).map(([k, v]) => `${v.length} ${k} (~${med(v)} ms)`).join(', ') || 'none'}.`);
  }
  const boosts = ev.filter((e) => e.type === 'live.boost' && e.on), early = ev.filter((e) => e.type === 'live.early');
  if (boosts.length || early.length) findings.push(`Live TV: a deeper cushion was built ${boosts.length} time(s) while a tune was having trouble${boosts.length ? ` (${[...new Set(boosts.map((e) => e.why))].join(', ')})` : ''}; moved to the standby early, with picture still in hand, ${early.length} time(s)${early.length ? ` (at ${Math.min(...early.map((e) => e.buffered))}-${Math.max(...early.map((e) => e.buffered))} s buffered)` : ''}.`);
  const leaks = ev.filter((e) => e.type === 'app.leak');
  if (leaks.length) findings.push(`The window was reloaded ${leaks.length} time(s) because it was running out of open files or memory maps (worst ${Math.max(...leaks.map((e) => e.fds || 0))} files, ${Math.max(...leaks.map((e) => e.maps || 0))} maps).`);
  const nerr = ev.filter((e) => e.type === 'net.error');
  if (nerr.length) { const by = {}; for (const e of nerr) by[e.error] = (by[e.error] || 0) + 1; findings.push(`The window's requests to the app failed ${nerr.length} time(s): ${Object.entries(by).map(([k, n]) => `${k} ×${n}`).join(', ')}.`); }
  const selfc = ev.filter((e) => e.type === 'gpu.selfcheck');
  if (selfc.length) findings.push(`The drawing self-check acted ${selfc.length} time(s): ${[...new Set(selfc.map((e) => e.step))].join('; ')}.`);
  const dumps = ev.filter((e) => e.type === 'app.crashdump');
  if (dumps.length) findings.push(`Crash dumps: ${dumps.length} (${[...new Set(dumps.map((e) => `${e.proc} ${e.signal} at ${e.at}`))].slice(0, 4).join('; ')}).`);
  // how the window is drawn (desktop session, graphics driver, what Chromium turned on): flicker and white patches come from here
  const gi = ev.filter((e) => e.type === 'gpu.info').slice(-1)[0];
  if (gi) findings.push(`Window drawing: ${gi.session || 'unknown'} session${gi.wayland && gi.ozone.startsWith('x11') ? ' (the window runs through XWayland)' : ''}${gi.desktop ? `, ${gi.desktop}` : ''}; graphics ${gi.vendor === '0x10de' ? 'NVIDIA' : gi.vendor === '0x1002' ? 'AMD' : gi.vendor === '0x8086' ? 'Intel' : gi.vendor || 'unknown'} ${gi.driver || ''}; compositing ${gi.compositing}, rasterization ${gi.rasterization}, video decoding ${gi.video}${gi.videoDecodeIn ? ` (in the window: ${gi.videoDecodeIn})` : ''}${gi.renderNode ? `; pinned to ${gi.renderNode}` : ''}${gi.stripped ? `; removed ${gi.stripped}` : ''}.`);
  // two providers: how often the stand-by was there, how often playback moved to it and why, and how the joins lined up
  const sess = ev.filter((e) => e.type === 'live.session'), sw = ev.filter((e) => e.type === 'live.switch'), joins = ev.filter((e) => e.type === 'live.join');
  if (sess.some((e) => e.providers > 1) || sw.length) {
    const sb = ev.filter((e) => e.type === 'live.standby'), why = {};
    for (const e of sw) why[e.reason] = (why[e.reason] || 0) + 1;
    const how = {}; for (const e of joins) how[e.how] = (how[e.how] || 0) + 1;
    findings.push(`Live TV with two providers: ${sess.length} channel(s) played; a backup came up ${sb.filter((e) => e.ok).length} time(s) (${sb.filter((e) => !e.ok).length} failed); moved to the backup ${sw.length} time(s)${sw.length ? ` (${Object.entries(why).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}; streams joined ${Object.entries(how).map(([k, v]) => `by ${k} ${v}`).join(', ') || 'never'}.`);
  }
  // backups checked against what's playing (by sound), swapped when they carried a different broadcast; providers falling behind
  // real time; channels given a deeper cushion for stalling often
  const lu = ev.filter((e) => e.type === 'live.lineup'), behind = ev.filter((e) => e.type === 'live.slow'), deep = ev.filter((e) => e.type === 'live.session' && e.cushion);
  if (lu.length || behind.length || deep.length) {
    findings.push(`Live TV backups: lined up with what was playing ${lu.filter((e) => e.same === true).length} time(s), a different broadcast ${lu.filter((e) => e.same === false).length} time(s), swapped for another copy ${counts('live.standby.rotate')} time(s); a provider fell behind real time ${behind.length} time(s)${behind.length ? ` (worst ${Math.max(...behind.map((e) => e.lag || 0))} s, switched ${behind.filter((e) => e.switching).length})` : ''}; ${deep.length} channel(s) started with a deeper cushion for stalling often.`);
  }
  // both copies slow in the same minute points at this end (or at where both get it from); one alone, at that provider
  const pairs = ev.filter((e) => e.type === 'live.copies' && e.pace != null && e.standbyIs && e.standbyIs.pace != null), late = (x) => x.pace < 0.85;
  const both = pairs.filter((e) => late(e) && late(e.standbyIs)), lone = pairs.filter((e) => late(e) !== late(e.standbyIs));
  if (both.length || lone.length) {
    const by = {}; for (const e of lone) { const p = late(e) ? e.provider : e.standbyProvider; by[p] = (by[p] || 0) + 1; }
    const w = (l) => { const v = l.map((e) => e.wifi).filter((x) => x != null).sort((a, b) => a - b); return v.length ? `, Wi-Fi around ${v[v.length >> 1]}%` : ''; };
    findings.push(`Live TV, minute by minute with two copies coming in (${pairs.length}): both slower than real time in ${both.length}${w(both)}; one alone in ${lone.length}${lone.length ? ` (${Object.entries(by).map(([p, n]) => `provider ${p}: ${n}`).join(', ')})${w(lone)}` : ''}; both on time in ${pairs.length - both.length - lone.length}${w(pairs.filter((e) => !late(e) && !late(e.standbyIs)))}.`);
  }
  if (counts('live.stray')) findings.push(`Live TV: a connection nothing was using was found and closed ${counts('live.stray')} time(s).`);
  if (counts('live.switch.no')) findings.push(`Live TV: the player ran low and the backup had nothing more to show ${counts('live.switch.no')} time(s) (stayed).`);
  // channel quality: how it was found out (watching, a game card's check, the idle sweep's playlist or sample), and whether the
  // providers' playlists say what they carry
  const cqs = ev.filter((e) => e.type === 'channel.quality'), masters = ev.filter((e) => e.type === 'hls.master');
  if (cqs.length || masters.length) {
    const how = {}; for (const e of cqs) how[e.how] = (how[e.how] || 0) + 1;
    findings.push(`Channel quality measured ${cqs.length} time(s) (${Object.entries(how).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}); ${counts('channel.placeholder')} placeholder card(s) ignored; playlists listing their versions: ${masters.length}${masters.length ? ` (${masters.filter((e) => e.height).length} with resolution, ${masters.filter((e) => e.kbps).length} with bitrate)` : ''}.`);
  }
  // live: 60 fps channels this computer couldn't show without dropping frames
  const cut = ev.filter((e) => e.type === 'live.fps30');
  if (cut.length) findings.push(`Live TV switched 60 fps channels to 30 fps after dropped frames (${cut.length} time(s)).`);
  const delays = new Map(); ev.filter((e) => e.type === 'subs.delay').forEach((e) => delays.set(e.key, e));
  const fixed = [...delays.values()].filter((e) => e.delay);
  if (fixed.length) findings.push(`Caption timing was adjusted by hand for ${fixed.length} video(s): ${fixed.slice(0, 6).map((e) => `${e.delay > 0 ? '+' : ''}${e.delay} s (${e.source}${e.forFile ? ', made for the file' : ''})`).join(', ')}.`);
  if (counts('app.hang')) findings.push(`The window froze ${counts('app.hang')} time(s).`);
  if (counts('app.unclean')) findings.push(`The app ended without being closed ${counts('app.unclean')} time(s) (crashed, was killed, or the computer went down).`);
  if (!real.length) findings.push('No stalls recorded in this period.');
  return {
    period: { from: new Date(sinceMs).toISOString(), to: new Date().toISOString() },
    stalls: { count: real.length, seconds: secs(real), byCause: by, afterSkips: stalls.filter((s) => s.afterSeek).length, atStart: stalls.filter((s) => s.atStart).length,
      atStartByCause: stalls.filter((s) => s.atStart).reduce((m, s) => { const k = s.verdict || 'unknown'; m[k] = (m[k] || 0) + 1; return m; }, {}) },
    provider: { samples: health.length, belowNeeded: starved.length, medianKbps: median(health.map((h) => h.inKbps)) },
    serverFreezes: { over100ms: loopBad.length, worstMs: loops.length ? Math.max(...loops.map((l) => l.max)) : 0 },
    slowWork: Object.entries(slow.reduce((m, s) => { m[s.name] = Math.max(m[s.name] || 0, s.ms); return m; }, {})).map(([name, worstMs]) => ({ name, worstMs })),
    findings,
  };
}
const median = (a) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); return Math.round(b[b.length >> 1]); };

async function report({ days = 7, environment = {} } = {}) {
  const events = await readAll();
  const since = Date.now() - days * 86400000;
  return { generatedAt: new Date().toISOString(), environment, summary: summarize(events, since), events: events.filter((e) => e.t >= since).slice(-20000) };
}

function clear() {
  ring.length = 0; pending = [];
  for (const f of [file(), file() + '.1']) { try { fs.unlinkSync(f); } catch { /* none */ } }
}

/** What else was going on during [from, to]: background jobs running and the provider rate for `key` (from the log itself). */
function context(key, from, to) {
  const running = new Map(), overlapping = new Set();
  let last = null;
  for (const e of ring) {
    if (e.t > to) break;
    if (e.type === 'busy.start') { running.set(e.name, (running.get(e.name) || 0) + 1); if (e.t >= from) overlapping.add(e.name); }
    else if (e.type === 'busy.end') { if (e.t >= from && (running.get(e.name) || 0) > 0) overlapping.add(e.name); running.set(e.name, Math.max(0, (running.get(e.name) || 1) - 1)); }
    else if (e.type === 'health' && (!key || e.key === key) && e.t >= from - 6000) last = e;
  }
  for (const [k, n] of running) if (n > 0) overlapping.add(k);
  let verdict = last ? last.verdict : undefined;
  // Live: the stream's own verdict needs 5 s of it, and most live stalls come right after a switch or a join (a new stream).
  // What the live session did around the stall says more.
  if (/^live:/.test(key) && (!verdict || verdict === 'unknown' || verdict === 'ok')) verdict = liveCause(from, to) || verdict;
  return { busy: [...overlapping], verdict, inKbps: last ? last.inKbps : undefined, needKbps: last ? last.needKbps : undefined };
}
const LIVE_CAUSES = [
  ['switch', ['live.switch', 'live.rescue', 'live.failover']],
  ['provider', ['live.source.silent', 'live.slow', 'live.source.ended', 'live.quiet.wait', 'live.silent']],
  ['reconnect', ['live.mse.reconnect', 'live.mse.retry', 'live.reopen', 'live.fresh']],
  ['join', ['live.join', 'live.short']],
];
function liveCause(from, to) {
  const seen = new Set();
  for (const e of ring) { if (e.t > to) break; if (e.t >= from - 15000) seen.add(e.type); }
  const hit = LIVE_CAUSES.find(([, types]) => types.some((x) => seen.has(x)));
  return hit ? hit[0] : null;
}

/** The last day, from memory only: cheap enough for the Settings page to ask any time. */
const recent = () => summarize(ring, Date.now() - 86400000);

module.exports = { recent, scrub, context, log, flush, begin, busyNow, timeSync, start, report, summarize, clear, file, enabled };
