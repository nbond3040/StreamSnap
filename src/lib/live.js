'use strict';
// IPTV gives MPEG-TS, which browsers can't play. ffmpeg remuxes it to fragmented MP4 on the fly: video is copied when
// it's already H.264 (transcoded otherwise), audio goes to Opus, which every Chromium build can decode.
const { spawn, execFile } = require('child_process');
const player = require('./player');
const health = require('./health');
const diag = require('./diag');
const gpuenc = require('./gpu');
const chanquality = require('./chanquality');
const { PROVIDER_UA } = require('./xtream');
const hls = require('./hls');

const probes = new Map();   // channel -> { at, info } so a channel we've seen before starts without waiting to inspect it
const COPYABLE = new Set(['h264', 'vp9', 'av1']);
const FIRST_BYTE_MS = () => Number(process.env.STREAMSNAP_LIVE_DEADLINE) || 10000;   // how long a channel may stay silent before we call it off air

/** Work out the codecs (and size, frame rate, bitrate) from the first bytes of the stream itself (no second connection to the provider). */
const probeBuffer = (buf) => chanquality.analyze(buf);

/**
 * @param {number} delayMs  audio offset: positive plays the sound later, negative earlier (user's A/V sync setting)
 */
/** Whether the picture can go through untouched: a codec the browser plays, and no lower frame rate asked for. */
const copiesVideo = (info, maxFps = 0) => COPYABLE.has(info.video) && !(maxFps && info.fps > maxFps + 1);

const LIVE_THREADS = Math.max(2, Math.min(4, Math.floor(require('os').cpus().length / 4)));

function ffmpegArgs(url, info, delayMs = 0, maxH = 1080, encoder = 'cpu', maxFps = 0) {
  // Re-encoding is a live job, so it must run faster than real time or the picture falls behind the sound:
  // cap at 1080p and use the lightest preset for 4K/8K sources.
  const big = info.height > 1080 || maxH <= 480;
  // maxFps: 50/60 frames a second halved, for a computer that drops frames showing them (an even 30 looks smoother than 60 with gaps)
  const filters = [...(info.interlaced || !info.video ? ['yadif=0:-1:1'] : []), ...(info.height > maxH || !info.height ? [`scale=-2:'min(${maxH},ih)'`] : []),
    ...(maxFps && info.fps > maxFps + 1 ? [`fps=${info.fps >= 55 ? maxFps : Math.round(info.fps / 2)}`] : [])];
  const copy = copiesVideo(info, maxFps);
  const video = copy
    ? ['-c:v', 'copy']
    : encoder === 'nvenc' ? ['-vf', [...filters, 'format=yuv420p'].join(','), ...gpuenc.nvencArgs(maxH)]
    : ['-c:v', 'libx264', '-preset', big ? 'ultrafast' : 'veryfast', '-tune', 'zerolatency', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', String(LIVE_THREADS), ...(filters.length ? ['-vf', filters.join(',')] : [])];
  // A converted channel only has to keep up with real time, but a segmented one arrives a whole segment (10-12 s) at a time, and
  // ffmpeg went through each at full speed on every core: the processor jumped to 100% every few seconds. Decode on the graphics
  // card when converting there, and keep the processor's share to a few threads either way.
  const dec = copy ? [] : [...(encoder === 'nvenc' ? gpuenc.decodeArgs() : []), '-threads', String(LIVE_THREADS)];
  // keep the sound locked to the stream's timestamps (fills gaps, trims overlaps), then apply the user's offset
  const d = Math.max(-5000, Math.min(5000, Math.round(delayMs) || 0));
  const afilters = ['aresample=async=1000:first_pts=0', ...(d > 0 ? [`adelay=${d}:all=1`] : d < 0 ? [`atrim=start=${(-d / 1000).toFixed(3)}`, 'asetpts=PTS-STARTPTS'] : [])];
  const audio = info.audio === 'opus' && !d ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', '128k', '-ac', '2', '-strict', '-2', '-af', afilters.join(',')];
  const input = /^https?:/.test(url)
    ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4', '-rw_timeout', '15000000', '-user_agent', PROVIDER_UA, ...dec, '-i', url]
    // the server feeds the stream in itself (url is 'pipe:0'). Up to 5 s / 5 MB to find each stream's set-up: a channel joined between
    // two keyframes has no picture parameters (SPS/PPS) or audio format yet, and with half a second ffmpeg gave up ("non-existing PPS",
    // "Error while filtering: Invalid argument") and the channel "didn't play". It stops looking as soon as it has them.
    : ['-probesize', '5000000', '-analyzeduration', '5000000', '-f', 'mpegts', ...dec, '-i', url];
  return ['-v', 'error', '-nostats', '-progress', 'pipe:2', '-fflags', '+genpts+discardcorrupt', ...input, '-map', '0:v:0?', '-map', '0:a:0?', '-sn', ...video, ...audio,
    '-avoid_negative_ts', 'make_zero', '-flush_packets', '1', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', 'pipe:1'];
}

const failures = new Map(); // channel id -> why the last attempt failed (the page asks, since a <video> can't read error bodies)

function reasonFrom(text) {
  if (/non-existing (PPS|SPS)|Error while filtering|no frame!|Invalid data found/i.test(text)) return 'The channel’s stream couldn’t be read when it started. Trying again usually works.';
  if (/\b404\b|Not Found/i.test(text)) return "The provider says this channel isn't available right now.";
  if (/\b40[13]\b|\b429\b|Forbidden|Unauthorized|Too Many/i.test(text)) return 'The provider refused the stream. Check your subscription, or whether you\'re at your connection limit.';
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|Connection refused|timed out|Network is unreachable|Could not resolve|fetch failed/i.test(text)) return "Couldn't reach the provider.";
  return "This channel isn't broadcasting right now. Event and pay-per-view channels only work while the event is on.";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Pipe one channel to the response.
 * The server downloads the stream itself and feeds ffmpeg, so it knows exactly what the provider is sending: a channel
 * that sends nothing is off air (reported within seconds), one that sends slowly is the provider's problem (and measured
 * as such), and the whole thing uses a single connection to the provider. Closing the response ends everything.
 */
// Which channels' HLS works: a channel whose playlist failed is fetched as .ts for a while, and after five channels fail with none
// working this session, the provider is taken not to offer HLS at all (no point trying a playlist first every time).
const hlsState = { bad: new Map(), worked: false, failedChannels: 0, short: new Map() };
// HLS that plays but keeps dropping out (a playlist that half-answers): two connections in three minutes that each lasted 5-90 s,
// and the channel's next connection uses the continuous stream instead. Shorter ones don't count: those are the player turning
// down a picture it can't decode (.ts carries the same picture, so it would only cost the channel its HLS for nothing) or
// someone flipping past the channel. (Real drop-outs seen so far lasted about 11 s.)
function noteHlsEnd(key, ms) {
  if (ms < 5000 || ms >= 90000) return;
  const k = String(key), now = Date.now(), ends = (hlsState.short.get(k) || []).filter((t) => now - t < 180000);
  ends.push(now);
  if (ends.length >= 2) { hlsState.short.delete(k); hlsState.bad.set(k, now); diag.log('hls.fellback', { key, reason: 'kept dropping out' }); }
  else hlsState.short.set(k, ends);
}
const hlsWorth = (key) => {
  if (!hlsState.worked && hlsState.failedChannels >= 5) return false;
  const b = hlsState.bad.get(String(key));
  return !(b && Date.now() - b < 6 * 3600 * 1000);
};

/**
 * @param opts.hlsUrl     the channel's .m3u8 address: tried first (see lib/hls.js), .ts (`url`) when it doesn't work
 * @param opts.backlog    seconds of the provider's backlog to start with (HLS; the player's Live delay setting)
 */
async function streamLive(res, url, key, delayMs = 0, maxH = 1080, { clientJoins = false, hlsUrl = '', backlog = 0, maxFps = 0 } = {}) {
  failures.delete(key);
  const ac = new AbortController();
  let ff = null, over = false, gotData = false, via = 'ts';
  const entry = health.track(`live:${key}`, { kind: 'live', mode: 'copy' });
  const errText = () => entry.errors;
  const fail = (code, reason, extra = {}) => {
    if (over) return; over = true;
    if (!gotData) chanquality.failed(key, reason);   // the game card stops suggesting it first for a while
    // nothing came through over HLS: the next try of this channel (the player retries by itself) uses the continuous stream, so a
    // problem with a provider's HLS can only ever cost a slower start, never the channel
    if (!gotData && via === 'hls') { hlsState.bad.set(String(key), Date.now()); diag.log('hls.fellback', { key, reason: String(reason || '').slice(0, 100) }); }
    diag.log('live.fail', { key, code, reason: String(reason || '').slice(0, 160) });
    failures.set(key, { reason, at: Date.now(), ...extra });
    ac.abort(); if (ff) ff.kill('SIGKILL'); health.untrack(entry);
    if (!res.headersSent) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: reason, ...extra })); } else res.end();
  };
  const opened = Date.now();
  res.on('close', () => {
    if (!over && gotData && via === 'hls') noteHlsEnd(key, Date.now() - opened);
    over = true; ac.abort(); if (ff) ff.kill('SIGKILL'); health.untrack(entry);
  });

  let silent = false;   // true when we gave up because the provider said nothing at all
  const connect = async () => {
    const timer = setTimeout(() => { silent = true; ac.abort(); }, FIRST_BYTE_MS());
    try {
      const r = await fetch(url, { signal: ac.signal, headers: { 'user-agent': PROVIDER_UA } });
      clearTimeout(timer);
      return r;
    } catch (e) { clearTimeout(timer); throw e; }
  };

  // Free the provider connection a quality check may be holding (one-connection plans), then connect: HLS first when the channel
  // offers it, otherwise (or if its playlist doesn't work) the continuous .ts stream. A .ts refusal is tried three more times after a
  // pause: providers often still count the previous channel's connection for a moment after it closes (fast channel flipping).
  chanquality.cancelChecks();
  const tc = Date.now();
  const openHls = async () => {
    if (!hlsUrl || !hlsWorth(key)) return null;
    try {
      const r = await hls.open(hlsUrl, { signal: ac.signal, backlog, key, ua: PROVIDER_UA });
      diag.log('live.connect', { key, ms: Date.now() - tc, via: 'hls' });
      return r;
    } catch (e) {
      if (over) return null;
      hlsState.bad.set(String(key), Date.now()); if (!hlsState.worked) hlsState.failedChannels++;
      diag.log('hls.unavailable', { key, status: e.status || null, error: String(e.message || e).slice(0, 100) });
      return null;
    }
  };
  const openTs = async () => {
    let resp;
    for (let attempt = 0; ; attempt++) {
      try { resp = await connect(); diag.log('live.connect', { key, ms: Date.now() - tc, status: resp.status, attempt, via: 'ts' }); }
      catch (e) { fail(silent ? 504 : 502, silent ? reasonFrom('') : over ? '' : reasonFrom(String(e.cause?.code || e.message))); return null; }
      if (resp.ok || attempt >= 3 || over || resp.status === 404) break;
      resp.body && resp.body.cancel().catch(() => {});
      await sleep(1500 * (attempt + 1));
      if (over) return null;
    }
    if (!resp.ok) { fail(502, reasonFrom(String(resp.status))); return null; }
    return resp.body.getReader();
  };
  const openSource = async () => {
    const h = await openHls();
    if (h) { via = 'hls'; return h; }
    if (over) return null;
    via = 'ts';
    return openTs();
  };

  // 1) read the opening bytes: enough to see what's inside, but never wait long on a slow provider
  let reader = await openSource();
  if (!reader || over) return;
  const head = []; let size = 0; const t0 = Date.now(); const cached = probes.get(key);
  const known = cached && Date.now() - cached.at < 10 * 60 * 1000;
  const readOne = async () => {
    const r = await Promise.race([reader.read(), sleep(FIRST_BYTE_MS()).then(() => ({ timeout: true }))]);
    if (r.timeout) throw new Error('silent');
    return r;
  };
  try {
    while (!over) {
      const r = await readOne();
      if (r.done) break;
      head.push(Buffer.from(r.value)); size += r.value.length; health.countIn(entry, r.value.length);
      const waited = Date.now() - t0;
      if (known || size >= 1_200_000 || (waited >= 3500 && size >= 64_000) || waited >= 12_000) break;
    }
  } catch { return fail(504, "This channel isn't broadcasting right now. Event and pay-per-view channels only work while the event is on."); }
  if (over) return;
  if (!size) return fail(504, reasonFrom(''));

  const info = known ? cached.info : await probeBuffer(Buffer.concat(head));
  if (over) return;
  if (!known && (info.video || info.audio)) { probes.set(key, { at: Date.now(), info }); chanquality.record(key, info, 'watched'); }
  await gpuenc.detect();
  const copy = copiesVideo(info, maxFps);
  const encoder = !copy && gpuenc.useGpu() ? 'nvenc' : 'cpu';
  entry.mode = copy ? 'copy' : encoder === 'nvenc' ? 'gpu' : 'transcode';

  // 2) hand everything to ffmpeg, then keep feeding it as the provider delivers
  ff = spawn('ffmpeg', ffmpegArgs('pipe:0', info, delayMs, maxH, encoder, maxFps), { stdio: ['pipe', 'pipe', 'pipe'] });
  health.watchFfmpeg(entry, ff);
  ff.stdin.on('error', () => {});
  const deadline = setTimeout(() => { if (!gotData) fail(504, "This channel's video couldn't be read. It may use a format StreamSnap can't convert."); }, 25000);
  const tf = Date.now();
  ff.stdout.once('data', (first) => {
    if (encoder === 'nvenc') gpuenc.worked();
    if (via === 'hls') { hlsState.worked = true; hlsState.bad.delete(String(key)); }
    diag.log('live.firstbyte', { key, ms: Date.now() - tf, sinceConnectMs: Date.now() - tc, mode: entry.mode, via, video: info.video || '', audio: info.audio || '', fps: info.fps || null, ...(maxFps && !copy ? { fpsCap: maxFps } : {}) });
    if (over) return;
    gotData = true; clearTimeout(deadline); chanquality.played(key);
    res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'x-segment-seconds': via === 'hls' && reader.target ? String(reader.target) : '',
      'x-source-fps': String(info.fps || ''), 'x-fps-capped': maxFps && !copy && info.fps > maxFps + 1 ? '1' : '' });
    res.write(first); ff.stdout.pipe(res);
  });
  ff.on('close', () => {
    clearTimeout(deadline);
    if (!gotData && encoder === 'nvenc' && gpuenc.gpuError(errText())) {   // the card failed: the next try of this channel uses the processor
      gpuenc.failed(errText().trim().split('\n').slice(-1)[0], { key, live: true });
      return fail(502, 'The graphics card couldn’t convert this channel. Try it again: it will be converted on the processor.');
    }
    if (!gotData) fail(502, reasonFrom(errText())); else if (!res.writableEnded) res.end();
  });
  ff.on('error', () => fail(500, "Couldn't start ffmpeg."));

  const write = async (buf) => {
    if (ff.stdin.write(buf)) return;
    const tw = Date.now();
    await new Promise((r) => ff.stdin.once('drain', r));
    health.blocked(entry, Date.now() - tw);
  };
  (async () => {
    try {
      for (const c of head) await write(c);
      let retries = 0;
      while (!over) {
        let r;
        try { r = await reader.read(); } catch { r = { done: true, error: true }; }
        if (r.done) {                      // the provider closed or dropped the connection: reconnect a few times
          // The buffered player joins a fresh stream on cleanly by itself. Feeding a new connection into the same ffmpeg instead
          // breaks when its timestamps don't carry on from the old one (an encoder restart at the provider): the picture froze there.
          if (clientJoins) { if (!over) diag.log('live.ended', { key, handedTo: 'player' }); break; }
          if (over || ++retries > 3) { if (!over) diag.log('live.gaveup', { key }); break; }
          diag.log('live.reconnect', { key, attempt: retries, error: !!r.error });
          await sleep(800 * retries);
          try { reader = await openSource(); if (!reader) break; } catch { break; }
          continue;
        }
        retries = 0;
        health.countIn(entry, r.value.length);
        await write(Buffer.from(r.value));
      }
    } catch { /* ffmpeg went away */ }
    try { ff.stdin.end(); } catch { /* already closed */ }
  })();
}

const why = (key) => (failures.get(String(key)) || {}).reason || null;

module.exports = { streamLive, ffmpegArgs, why, _hlsState: hlsState, _noteHlsEnd: noteHlsEnd,
  // for lib/livesession.js (the buffered player's sessions, with a stand-by on the other provider)
  hlsState, hlsWorth, noteHlsEnd, reasonFrom, failures, probes, copiesVideo, probeBuffer, FIRST_BYTE_MS };
