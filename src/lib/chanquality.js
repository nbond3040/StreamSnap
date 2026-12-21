'use strict';
// What a live channel really sends: resolution, frame rate and bitrate, measured from the stream itself, so the "best channel" for a
// game is the best feed rather than the one whose name sounds best. Providers carry the same game on several channels of very
// different quality (one user's provider: a 720p30 feed at 3.5 Mbit/s labelled "8K EXCLUSIVE", and a 1080p60 one at 10 Mbit/s
// called "NBA 02").
//
// The bitrate is bytes over the span of the video's own timestamps, not over wall-clock time: providers send a burst of backlog when
// a channel opens, which would make a time-based rate several times too high.
const { spawn } = require('child_process');
const player = require('./player');
const diag = require('./diag');

const store = require('./jsonstore').createStore('channel-quality', { max: 6000, ttl: 30 * 86400000 });   // (a month: with one-connection accounts only watching measures them again)

/** Inspect a piece of MPEG-TS: codecs, size, frame rate, interlacing, and (when there's enough of it) the bitrate. */
function analyze(buf) {
  return new Promise((resolve) => {
    const info = { video: '', audio: '', interlaced: false, width: 0, height: 0, fps: 0, rate: '', kbps: 0 };
    if (!player.available().ffprobe) return resolve(info);
    const ps = spawn('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_entries',
      'stream=index,codec_type,codec_name,width,height,field_order,avg_frame_rate,r_frame_rate:packet=stream_index,pts_time', '-i', 'pipe:0'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; const timer = setTimeout(() => ps.kill('SIGKILL'), 8000);
    ps.stdout.on('data', (d) => { out += d; });
    ps.stdin.on('error', () => {}); ps.stdin.end(buf);
    ps.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out || '{}');
        const st = j.streams || [];
        const v = st.find((x) => x.codec_type === 'video'), a = st.find((x) => x.codec_type === 'audio');
        info.video = v ? v.codec_name : ''; info.audio = a ? a.codec_name : '';
        info.interlaced = !!v && !!v.field_order && !/progressive|unknown/.test(v.field_order);
        info.height = (v && Number(v.height)) || 0;
        info.width = (v && Number(v.width)) || 0;
        const fr = String((v && (v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate)) || '').split('/');
        info.fps = fr.length === 2 && +fr[1] ? Math.round(+fr[0] / +fr[1]) : 0;
        if (info.fps) info.rate = `${+fr[0]}/${+fr[1]}`;   // exact (60000/1001), for converting at the channel's own steady rate
        if (v) {
          const pts = (j.packets || []).filter((p) => p.stream_index === v.index && p.pts_time != null).map((p) => Number(p.pts_time)).filter(Number.isFinite);
          const span = pts.length > 1 ? Math.max(...pts) - Math.min(...pts) : 0;
          if (span >= 1 && span < 120) info.kbps = Math.round((buf.length * 8) / span / 1000);   // whole stream (video + audio) per second of video
        }
      } catch { /* unknown codec: transcode to be safe */ }
      resolve(info);
    });
  });
}

const placeholders = new Map();   // id -> when it was last seen showing a "coming up" card
/** Was channel `id` showing a placeholder card within `ms`? */
const placeholderSince = (id, ms) => Date.now() - (placeholders.get(String(id)) || 0) < ms;
/** When channel `id` was last seen showing a placeholder card (0: never). */
const placeholderAt = (id) => placeholders.get(String(id)) || 0;
/** Keep what a channel was measured at (from watching it or from a quick check). */
function record(id, info, how) {
  if (!info || !info.height) return;
  // a "coming up" card before an event: a still picture at a couple of hundred kbit/s, sized like a real feed (one was stored as
  // "1080p30" and ranked like one): not what the channel will send, so nothing is kept
  if (info.kbps && info.kbps < 400 && info.height >= 540) { placeholders.set(String(id), Date.now()); diag.log('channel.placeholder', { key: String(id), height: info.height, kbps: info.kbps, how }); return; }
  const prev = store.get(String(id));
  const v = { height: info.height, fps: info.fps || 0, interlaced: !!info.interlaced, kbps: info.kbps || (prev && prev.kbps) || 0, video: info.video || '', at: Date.now(), how };
  store.set(String(id), v);
  diag.log('channel.quality', { key: String(id), ...v, how });
}
const get = (id) => store.get(String(id)) || null;

/** Ranking points for a measured channel, on the same scale as the name-based guess in nba.js (SD 0 … 4K 40). */
function points(q) {
  const h = q.interlaced ? q.height * 0.8 : q.height;     // 1080i has 1080 lines but shows about 900 lines' worth of detail
  let p = h >= 2000 ? 40 : h >= 1000 ? 30 : h >= 840 ? 24 : h >= 700 ? 18 : h >= 540 ? 8 : 0;
  if (q.fps >= 48) p += 6;                                // sport at 50/60 frames a second against 25/30
  if (q.kbps) p += Math.min(10, q.kbps / 1500);            // more bits: fewer smears and blocks at the same size
  return Math.round(p * 10) / 10;
}
/** "1080p60 · 10 Mbit/s" */
const label = (q) => `${q.height}${q.interlaced ? 'i' : 'p'}${q.fps ? q.fps : ''}${q.kbps ? ` · ${q.kbps >= 1000 ? (q.kbps / 1000).toFixed(q.kbps >= 10000 ? 0 : 1) : (q.kbps / 1000).toFixed(1)} Mbit/s` : ''}`;

// ---- channels that just failed to play: kept for two hours, so the game card stops suggesting them first ----
const failures = new Map();   // id -> { at, reason }
function failed(id, reason) { failures.set(String(id), { at: Date.now(), reason: String(reason || '').slice(0, 120) }); if (failures.size > 500) failures.delete(failures.keys().next().value); }
const failedRecently = (id) => { const f = failures.get(String(id)); return f && Date.now() - f.at < 2 * 3600 * 1000 ? f : null; };
const played = (id) => failures.delete(String(id));

// A quality check holds a connection to the provider, and a plan may allow only one: watching a channel cancels any check at once.
const checks = new Set();
function cancelChecks() { for (const ac of checks) ac.abort(); checks.clear(); }
const checking = () => checks.size > 0;

/** Check one channel without watching it: read its first couple of megabytes (or 6 s), then let go of the connection. */
async function measure(id, url, { maxBytes = 2.5e6, maxMs = 6000, signal, why = {} } = {}) {
  const ac = new AbortController();
  if (signal) { if (signal.aborted) return null; signal.addEventListener('abort', () => ac.abort(), { once: true }); }
  checks.add(ac);
  const timer = setTimeout(() => ac.abort(), maxMs);
  const chunks = []; let size = 0;
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { 'user-agent': require('./xtream').PROVIDER_UA } });
    if (!r.ok || !r.body) throw new Error(`answered ${r.status}`);
    const reader = r.body.getReader();
    while (size < maxBytes) { const { value, done } = await reader.read(); if (done) break; chunks.push(Buffer.from(value)); size += value.length; }
    reader.cancel().catch(() => {});
  } catch (e) { if (!size) { why.error = String(e.message || e).slice(0, 80); diag.log('channel.measure', { key: String(id), ok: false, error: why.error }); return null; } }
  finally { clearTimeout(timer); ac.abort(); checks.delete(ac); }
  const info = await analyze(Buffer.concat(chunks));
  diag.log('channel.measure', { key: String(id), ok: !!info.height, ms: Date.now() - t0, mb: Math.round(size / 1e5) / 10 });
  if (info.height) record(id, info, 'check');
  return info.height ? get(id) : null;
}

module.exports = { analyze, record, get, placeholderSince, placeholderAt, points, label, measure, cancelChecks, checking, failed, failedRecently, played, _store: store };
