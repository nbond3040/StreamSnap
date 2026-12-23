'use strict';
// IPTV gives MPEG-TS, which browsers can't play. ffmpeg remuxes it to fragmented MP4 on the fly: video is copied when
// it's already H.264 (transcoded otherwise), audio goes to Opus, which every Chromium build can decode.
const diag = require('./diag');
const gpuenc = require('./gpu');
const chanquality = require('./chanquality');
const { PROVIDER_UA } = require('./xtream');

const probes = new Map();   // channel -> { at, info } so a channel we've seen before starts without waiting to inspect it
const COPYABLE = new Set(['h264', 'vp9', 'av1']);
// drain may never fire when ffmpeg exits while its input pipe is full.
function waitForDrain(input) {
  if (input.destroyed || !input.writable) return Promise.reject(new Error('Converter closed'));
  return new Promise((resolve, reject) => {
    function cleanup() {
      input.off('drain', drained);
      input.off('close', closed);
      input.off('error', closed);
    }
    function drained() { cleanup(); resolve(); }
    function closed() { cleanup(); reject(new Error('Converter closed')); }
    input.once('drain', drained);
    input.once('close', closed);
    input.once('error', closed);
  });
}
const FIRST_BYTE_MS = () => Number(process.env.STREAMSNAP_LIVE_DEADLINE) || 10000;   // how long a channel may stay silent before we call it off air

/** Work out the codecs (and size, frame rate, bitrate) from the first bytes of the stream itself (no second connection to the provider). */
const probeBuffer = (buf) => chanquality.analyze(buf);

/**
 * @param {number} delayMs  audio offset: positive plays the sound later, negative earlier (user's A/V sync setting)
 */
/** Whether the picture can go through untouched: a codec the browser plays, and no lower frame rate asked for. */
const copiesVideo = (info, maxFps = 0) => COPYABLE.has(info.video) && !info.noCopy && !(maxFps && info.fps > maxFps + 1);

// Copies whose pictures the window's decoder gave up on although nothing was missing (channel -> when): converted for the next few hours
const brittle = new Map(), isBrittle = (key) => Date.now() - (brittle.get(String(key)) || 0) < 3 * 3600000;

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
  const d = Math.max(-5000, Math.min(5000, Math.round(delayMs) || 0));
  const audio = info.audio === 'opus' && !d ? ['-c:a', 'copy'] : opusArgs(delayMs);
  return ['-v', 'error', '-nostats', '-progress', 'pipe:2', '-fflags', '+genpts+discardcorrupt', ...inputArgs(url, dec), '-map', '0:v:0?', '-map', '0:a:0?', '-sn', ...video, ...audio, ...MP4_OUT];
}

/** The sound as Opus, locked to the stream's timestamps (fills gaps, trims overlaps, starts at 0), with the user's offset applied. */
function opusArgs(delayMs = 0) {
  const d = Math.max(-5000, Math.min(5000, Math.round(delayMs) || 0));
  const afilters = ['aresample=async=1000:first_pts=0', ...(d > 0 ? [`adelay=${d}:all=1`] : d < 0 ? [`atrim=start=${(-d / 1000).toFixed(3)}`, 'asetpts=PTS-STARTPTS'] : [])];
  // (48 kHz whatever comes in: the window refuses the whole stream over sound at 16 or 24 kHz, as some radio and small channels send)
  return ['-c:a', 'libopus', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-strict', '-2', '-af', afilters.join(',')];
}

/** ffmpeg's input options for the provider's stream (`dec`: decoding options, which go before -i). */
const inputArgs = (url, dec = []) => (/^https?:/.test(url)
  ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4', '-rw_timeout', '15000000', '-user_agent', PROVIDER_UA, ...dec, '-i', url]
  // the server feeds the stream in itself (url is 'pipe:0'). Up to 5 s / 5 MB to find each stream's set-up: a channel joined between
  // two keyframes has no picture parameters (SPS/PPS) or audio format yet, and with half a second ffmpeg gave up ("non-existing PPS",
  // "Error while filtering: Invalid argument") and the channel "didn't play". It stops looking as soon as it has them.
  : ['-probesize', '5000000', '-analyzeduration', '5000000', '-f', 'mpegts', ...dec, '-i', url]);

/** What the player gets: fragmented MP4, a fragment a second, on stdout. */
const MP4_OUT = ['-avoid_negative_ts', 'make_zero', '-flush_packets', '1', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', 'pipe:1'];

/**
 * RTX Video Super Resolution (lib/vsr.js): the conversion in two ffmpeg runs with the AI model (src/vsr/worker.py) between them.
 *   decode: the channel -> its picture at a steady frame rate from 0, as NV12 (the decoder's own YUV: the worker converts it on the
 *           card), and its sound as Opus in NUT (straight to encode; NUT passes each packet on at once, Matroska held it back for seconds)
 *   encode: the enlarged picture (NV12 from the worker, which NVENC takes as it is) + the sound -> NVENC -> fragmented MP4 (stdout)
 * (Colour conversions in ffmpeg, to RGB on the processor and back with scale_cuda, took about six processor cores at 720p60.)
 * The picture loses its timestamps on the way through the model, so both halves start at 0 (`fps=...:start_time=0` repeats the first
 * frame over any gap before it, the sound's aresample first_pts=0 pads with silence) and the encoder counts frames at the same rate.
 * @param plan  from vsr.plan(): { inW, inH, outW, outH, rate }
 * @param io    the links between the parts (named pipes, lib/vsr.js chain): rgbOut/audioOut written by decode, rgbIn/audioIn read by encode
 */
function vsrArgs(url, info, delayMs, plan, io = { rgbOut: 'pipe:1', audioOut: 'pipe:3', rgbIn: 'pipe:3', audioIn: 'pipe:4' }) {
  const deint = info.interlaced ? ['yadif=0:-1:1'] : [];
  const decode = ['-v', 'error', '-nostats', '-fflags', '+genpts+discardcorrupt', ...inputArgs(url, [...gpuenc.decodeArgs(), '-threads', String(LIVE_THREADS)]),
    '-map', '0:v:0', '-sn', '-an', '-vf', [...deint, `fps=fps=${plan.rate}:start_time=0`, `scale=${plan.inW}:${plan.inH}`, 'format=nv12'].join(','), '-y', '-f', 'rawvideo', io.rgbOut,
    ...(info.audio ? ['-map', '0:a:0', '-vn', '-sn', ...opusArgs(delayMs), '-flush_packets', '1', '-y', '-f', 'nut', io.audioOut] : [])];
  const encode = ['-v', 'error', '-nostats', '-progress', 'pipe:2',
    '-f', 'rawvideo', '-pix_fmt', 'nv12', '-video_size', `${plan.outW}x${plan.outH}`, '-framerate', plan.rate, '-i', io.rgbIn,
    ...(info.audio ? ['-f', 'nut', '-i', io.audioIn, '-map', '1:a', '-c:a', 'copy'] : []), '-map', '0:v',
    // the worker writes BT.709: labelled as such on the frames (as output options instead, ffmpeg slipped in a whole-picture
    // conversion from "unknown" that cost more than a processor core)
    '-vf', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv', ...gpuenc.nvencArgs(plan.outH), ...MP4_OUT];
  return { decode, encode };
}

function reasonFrom(text) {
  if (/non-existing (PPS|SPS)|Error while filtering|no frame!|Invalid data found/i.test(text)) return 'The channel’s stream couldn’t be read when it started. Trying again usually works.';
  if (/\b404\b|Not Found/i.test(text)) return "The provider says this channel isn't available right now.";
  if (/\b40[13]\b|\b429\b|\b45[689]\b|\b46[0-2]\b|\b50[39]\b|Forbidden|Unauthorized|Too Many/i.test(text)) return 'The provider refused the stream. Check your subscription, or whether you\'re at your connection limit.';
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|Connection refused|timed out|Network is unreachable|Could not resolve|fetch failed/i.test(text)) return "Couldn't reach the provider.";
  return "This channel isn't broadcasting right now. Event and pay-per-view channels only work while the event is on.";
}

// Which channels' HLS works: a channel whose playlist failed is fetched as .ts for a while, and after five channels fail with none
// working this session, the provider is taken not to offer HLS at all (no point trying a playlist first every time).
const hlsState = { bad: new Map(), worked: false, failedChannels: 0, short: new Map(), quiet: new Map() };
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
// A copy that stopped sending while it was watched. Its playlist not moving on, three times in ten minutes, while the provider's own
// stream usually still does (Dec 23: an hour of that, then the continuous stream of the same channel ran without a single gap): the
// continuous stream for the next hour. If that goes quiet too, the playlist is as good.
function noteQuiet(key, via) {
  const k = String(key), now = Date.now();
  if (via !== 'hls') { if (hlsState.quiet.delete(k)) hlsState.bad.delete(k); return; }
  const at = (hlsState.quiet.get(k) || []).filter((t) => now - t < 600000); at.push(now); hlsState.quiet.set(k, at);
  if (at.length >= 3) { hlsState.bad.set(k, now - 5 * 3600 * 1000); diag.log('hls.fellback', { key, reason: 'kept going quiet' }); }
}
const hlsWorth = (key) => {
  if (!hlsState.worked && hlsState.failedChannels >= 5) return false;
  const b = hlsState.bad.get(String(key));
  return !(b && Date.now() - b < 6 * 3600 * 1000);
};

module.exports = { waitForDrain, ffmpegArgs, _hlsState: hlsState, _noteHlsEnd: noteHlsEnd,
  // for lib/livesession.js, which plays the channels
  brittle, isBrittle, hlsState, hlsWorth, noteHlsEnd, noteQuiet, reasonFrom, probes, copiesVideo, probeBuffer, FIRST_BYTE_MS, vsrArgs };
