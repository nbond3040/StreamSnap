'use strict';
// Stream health: tells apart "the provider isn't sending data fast enough" from "this computer can't keep up".
//  - copy / direct streams are limited only by the provider (nothing here is slower than the network)
//  - transcode streams are limited by whichever is slower: the provider or the CPU running ffmpeg
const fs = require('fs');
const os = require('os');
const diag = require('./diag');
const cpuload = require('./cpuload');

const streams = new Map();            // key -> entry, for streams that are running right now
const TICK = 100;                     // Linux clock ticks per second (USER_HZ)
const PROGRESS = /^(frame|fps|stream_\d+_\d+_q|bitrate|total_size|out_time(_us|_ms)?|dup_frames|drop_frames|speed|progress)=/;

function cpuTicks(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return Number(f[11]) + Number(f[12]);   // utime + stime
  } catch { return null; }
}

/** Start tracking a stream. mode: 'copy' | 'transcode' | 'direct'. */
function track(key, { kind, mode, needKbps = 0, label = '' }) {
  const e = { key, kind, mode, needKbps, label, startedAt: Date.now(), speed: null, speedNow: null, cpuPct: null, inBytes: 0, samples: [], blockedMs: 0, blockSamples: [], errors: '', stop: null };
  streams.set(key, e);
  diag.log('stream.start', { key, kind, mode, needKbps: Math.round(needKbps) || null, label: String(label).slice(0, 120) });
  return e;
}

// Best sustained download rate seen from the provider while something played: what we rank bitrates against.
let measuredKbps = 0;
const throughput = () => measuredKbps;
function untrack(e) {
  const k = e.samples && e.samples.length > 3 ? inKbps(e) : null;
  if (k && e.kind !== 'live' && e.mode === 'direct') measuredKbps = Math.max(k, measuredKbps * 0.9);
  if (streams.get(e.key) === e) {
    streams.delete(e.key);
    const secs = (Date.now() - e.startedAt) / 1000;
    diag.log('stream.end', { key: e.key, kind: e.kind, mode: e.mode, secs: Math.round(secs), mb: Math.round(e.inBytes / 1e5) / 10, avgKbps: secs > 0 && e.inBytes ? Math.round((e.inBytes * 8) / secs / 1000) : null, errors: e.errors ? e.errors.trim().split('\n').slice(-3).join(' | ').slice(0, 300) : undefined });
  }
  if (e.stop) e.stop();
}

/** Watch an ffmpeg child: parse -progress lines from stderr (keeping real errors apart) and sample its CPU use. */
function watchFfmpeg(e, ff) {
  let buf = '';
  ff.stderr.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      const m = /^speed=\s*([\d.]+)x/.exec(line);
      const o = /^out_time_us=(\d+)/.exec(line);
      if (m) e.speed = parseFloat(m[1]);
      else if (o) {   // ffmpeg's speed= is an average since the start (a catch-up burst flatters it for minutes): also keep the recent rate
        const now = Date.now(), us = Number(o[1]);
        (e.outSamples = e.outSamples || []).push([now, us]);
        while (e.outSamples.length > 2 && now - e.outSamples[0][0] > 8000) e.outSamples.shift();
        const [t0, u0] = e.outSamples[0];
        if (now - t0 >= 3000) e.speedNow = Math.round(((us - u0) / 1000 / (now - t0)) * 100) / 100;
      }
      else if (line && !PROGRESS.test(line)) e.errors = (e.errors + line + '\n').slice(-800);
    }
  });
  let prev = null;
  const timer = setInterval(() => {
    const t = cpuTicks(ff.pid), now = Date.now();
    if (t != null && prev) e.cpuPct = ((t - prev.t) / TICK) / ((now - prev.at) / 1000) * 100;
    if (t != null) prev = { t, at: now };
  }, 2000);
  e.stop = () => clearInterval(timer);
  ff.on('close', () => untrack(e));
}

/** Count bytes arriving from the provider on a direct (proxied) stream. */
function countIn(e, n) {
  const now = Date.now();
  e.inBytes += n;
  e.samples.push([now, e.inBytes]);
  while (e.samples.length > 2 && now - e.samples[0][0] > 8000) e.samples.shift();
}
/** Time spent waiting for ffmpeg to take more input (live: the server feeds it). Mostly waiting = ffmpeg is what's slow. */
function blocked(e, ms) {
  const now = Date.now();
  e.blockedMs += ms;
  e.blockSamples.push([now, e.blockedMs]);
  while (e.blockSamples.length > 2 && now - e.blockSamples[0][0] > 8000) e.blockSamples.shift();
}
function blockedFrac(e) {
  const s = e.blockSamples; if (!s.length) return 0;
  const [t0, b0] = s[0], now = Date.now();
  if (now - t0 < 3000) return 0;
  return Math.min(1, (e.blockedMs - b0) / (now - t0));
}
function inKbps(e) {
  if (e.samples.length < 2) return null;
  const [t0, b0] = e.samples[0], [t1, b1] = e.samples[e.samples.length - 1];
  return t1 > t0 ? ((b1 - b0) * 8) / (t1 - t0) : null;   // bytes*8 / ms == kbit/s
}

/** 'ok' | 'provider' | 'local' | 'unknown' */
function verdict(e, cores = os.cpus().length, load = cpuload.load()) {
  if (Date.now() - e.startedAt < 5000) return 'unknown';
  if (e.past) return 'ok';   // (from the tape: as fast as the player takes it, and it stops reading when it has enough)
  if (e.mode === 'direct') {
    const k = inKbps(e);
    return e.needKbps && k != null && k < e.needKbps * 1.1 ? 'provider' : 'ok';
  }
  // Live conversion: the server feeds ffmpeg as the provider delivers. If it's mostly waiting for ffmpeg to take more, ffmpeg (this
  // computer: processor or graphics card, whichever does the work) is the bottleneck. Checked before anything CPU-based, since work
  // on the graphics card leaves the processor looking idle.
  if (e.kind === 'live' && e.mode !== 'copy' && Date.now() - e.startedAt > 12000) {
    // (a segmented channel hands ffmpeg a whole segment at once, so it's often waited on while still well ahead of real time:
    // only blame this computer when it's also falling behind)
    if (blockedFrac(e) > 0.5 && (e.speedNow == null || e.speedNow < 1)) return 'local';
    if (e.speedNow != null && e.speedNow < 0.95) return 'provider';
    return 'ok';
  }
  if (e.speed == null || e.speed >= 0.97) return 'ok';
  if (e.mode === 'copy') return 'provider';           // nothing to compute, so slow output means slow input
  const busy = (e.cpuPct || 0) >= Math.min(160, cores * 60) || load / cores > 0.9;
  return busy ? 'local' : 'provider';
}

const TEXT = {
  ok: '',
  unknown: '',
  provider: 'Your provider isn’t sending this stream fast enough right now. Nothing in StreamSnap or on your computer is slowing it down.',
  local: 'Your computer is too busy converting this stream. StreamSnap will lower the quality automatically.',
};

function snapshot(key) {
  const e = streams.get(key);
  if (!e) return { active: false, verdict: 'unknown', text: '' };
  const v = verdict(e);
  return { active: true, mode: e.mode, kind: e.kind, speed: e.speed, cpuPct: e.cpuPct == null ? null : Math.round(e.cpuPct), inKbps: inKbps(e) == null ? null : Math.round(inKbps(e)), needKbps: e.needKbps || null, verdict: v, text: TEXT[v] };
}

const active = () => streams.size;
const activeKinds = () => [...streams.values()].map((e) => e.kind);
/** One health line per running stream, for the diagnostics log. */
let ticks = 0;
/**
 * The app's own processes (the window, its graphics process, the server), as % of one core like ffmpeg's figure: a stream's health
 * line only covered ffmpeg, so a busy window never showed up in the diagnostics. Logged every 15 s while something plays, and
 * whenever the total is high.
 */
function appCpu() {
  const list = require('./host').appMetrics();
  if (!list) return null;
  try {
    const by = { window: 0, gpu: 0, app: 0, other: 0 }, cores = os.cpus().length || 1;
    // (the server's own utility process counts as the app, with Chromium's main process)
    const kind = (p) => ({ Tab: 'window', GPU: 'gpu', Browser: 'app' })[p.type] || (p.type === 'Utility' && /streamsnap/i.test(p.serviceName || p.name || '') ? 'app' : 'other');
    for (const p of list) by[kind(p)] += ((p.cpu && (p.cpu.percentCPUUsage ?? p.cpu.percentUsage)) || 0) * cores;   // (Electron gives it as a share of the whole processor)
    const ff = [...streams.values()].reduce((n, e) => n + (e.cpuPct || 0), 0);
    return { window: Math.round(by.window), gpu: Math.round(by.gpu), app: Math.round(by.app), other: Math.round(by.other), ffmpeg: Math.round(ff), cores, each: 'core' };
  } catch { return null; }
}
function sample() {
  cpuload.tick();
  const load = Math.round(cpuload.load() * 10) / 10;
  const a = appCpu();
  if (a) { const total = a.window + a.gpu + a.app + a.other + a.ffmpeg; if ((streams.size && ++ticks % 3 === 0) || total >= 400) diag.log('appcpu', { ...a, total, load, pc: cpuload.pc() }); }
  for (const e of streams.values()) {
    const k = inKbps(e);
    diag.log('health', { key: e.key, kind: e.kind, mode: e.mode, inKbps: k == null ? null : Math.round(k), needKbps: e.needKbps ? Math.round(e.needKbps) : null, speed: e.speed, speedNow: e.speedNow == null ? undefined : e.speedNow, blocked: e.blockSamples.length ? Math.round(blockedFrac(e) * 100) / 100 : undefined, cpuPct: e.cpuPct == null ? null : Math.round(e.cpuPct), load, verdict: verdict(e) });
  }
}
const entry = (key) => streams.get(key) || null;

module.exports = { activeKinds, sample, throughput, track, untrack, entry, watchFfmpeg, countIn, blocked, blockedFrac, inKbps, verdict, snapshot, active, PROGRESS };
