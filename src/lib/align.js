'use strict';
/* Lining two live streams of the same broadcast up by their sound, so switching from one to the other joins at the very moment
   the first left off: no skipped play, no replayed seconds.

   Two providers carrying the same channel deliver it with different delays (a few seconds, sometimes half a minute), cut into
   segments at different points, and stamp it with unrelated timestamps. What they share is the picture and sound themselves.
   Sound is the cheap one to compare: decoded to 8 kHz mono and boiled down to its loudness every 10 ms, a commentator's voice and
   the crowd make a pattern that's the same in both streams and different from one moment to the next.

   tail(a)      the loudness pattern of the last stretch the viewer was sent (stream A)
   scan(b)      the loudness pattern of what the other stream has (stream B), and where its keyframes are in its bytes
   match()      where A's tail sits in B (normalised cross-correlation)
   joinPoint()  which byte of B to start from (a keyframe a little before the match), and how much of what it sends repeats what
                the viewer already has: the player lays that part over the end of its buffer, so the picture carries straight on */
const { spawn } = require('child_process');

const RATE = 100;           // loudness values per second
const SR = 8000, HOP = SR / RATE;

function run(cmd, args, input, { maxMs = 15000, maxOut = 64e6 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const out = []; let size = 0;
    const timer = setTimeout(() => p.kill('SIGKILL'), maxMs);
    p.stdout.on('data', (c) => { size += c.length; if (size > maxOut) p.kill('SIGKILL'); else out.push(c); });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('close', (code) => { clearTimeout(timer); resolve(code === 0 || size ? Buffer.concat(out) : null); });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

/** Loudness every 10 ms (log RMS) from 16-bit mono PCM. */
function envelopeOf(pcm) {
  const n = Math.floor(pcm.length / 2 / HOP), env = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < HOP; j++) { const v = pcm.readInt16LE((i * HOP + j) * 2) / 32768; s += v * v; }
    env[i] = Math.log10(Math.sqrt(s / HOP) + 1e-4);
  }
  return env;
}

/** The sound of an MPEG-TS stretch as a loudness pattern (starting at its first decodable audio frame). */
async function envelope(ts) {
  const pcm = await run('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'mpegts', '-i', 'pipe:0', '-vn', '-sn', '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'], ts);
  return pcm && pcm.length >= HOP * 2 * RATE ? envelopeOf(pcm) : null;
}

/** Where the audio and video packets of an MPEG-TS stretch are: [{ v: bool, pts, pos, key }] in file order. */
async function packets(ts) {
  const out = await run('ffprobe', ['-v', 'error', '-f', 'mpegts', '-i', 'pipe:0', '-show_entries', 'stream=index,codec_type:packet=stream_index,pts_time,pos,flags', '-of', 'csv=p=0'], ts);
  if (!out) return null;
  const types = {}, list = [], lines = out.toString().split('\n').map((l) => l.split(','));
  for (const f of lines) if (f.length === 2 && /^(video|audio|subtitle|data)$/.test(f[1])) types[f[0]] = f[1];   // (listed after the packets)
  for (const f of lines) {
    if (f.length < 4) continue;
    const pts = parseFloat(f[1]), pos = Number(f[2]);
    if (!Number.isFinite(pts) || !Number.isFinite(pos)) continue;
    const t = types[f[0]];
    if (t === 'video' || t === 'audio') list.push({ v: t === 'video', pts, pos, key: f[3].startsWith('K') });
  }
  return list;
}

/**
 * Where `a` (A's tail) best lines up inside `b`: { lag, score } with b[lag + i] ~ a[i]. The lag may run past either end of `b`
 * (B behind or ahead of A) as long as `minOverlap` values overlap. null when nothing stands out: a different broadcast (another
 * commentary team, the other team's feed), silence, or too little in common.
 */
function match(a, b, { minOverlap = 6 * RATE, minScore = 0.6, margin = 0.08 } = {}) {
  const n = a.length, m = b.length;
  if (n < minOverlap || m < minOverlap) return null;
  let best = { lag: 0, score: -2 };
  const scores = new Map();
  for (let lag = -(n - minOverlap); lag <= m - minOverlap; lag++) {
    const i0 = Math.max(0, -lag), i1 = Math.min(n, m - lag);
    const len = i1 - i0;
    if (len < minOverlap) continue;
    let sa = 0, sb = 0;
    for (let i = i0; i < i1; i++) { sa += a[i]; sb += b[i + lag]; }
    const ma = sa / len, mb = sb / len;
    let num = 0, da = 0, db = 0;
    for (let i = i0; i < i1; i++) { const x = a[i] - ma, y = b[i + lag] - mb; num += x * y; da += x * x; db += y * y; }
    const score = da && db ? num / Math.sqrt(da * db) : 0;
    scores.set(lag, score);
    if (score > best.score) best = { lag, score };
  }
  if (best.score < minScore) return null;
  // the runner-up away from the peak: a pattern that repeats (music, a test tone) matches several places equally well
  let second = -2;
  for (const [lag, s] of scores) if (Math.abs(lag - best.lag) > RATE / 2 && s > second) second = s;
  if (best.score - second < margin) return null;
  return best;
}

/**
 * Where to start B so it carries on from the end of A.
 * @param aTail  the last stretch (bytes) of what the viewer was sent from A
 * @param bBuf   what B has (bytes), oldest first
 * @returns { pos, overlap, score, shift } pos: the byte of bBuf to start from (a keyframe), overlap: seconds at the start of what B
 *          will send that the viewer already has; or null (no clear match: join at the end of B's buffer as before)
 */
async function joinPoint(aTail, bBuf, { lead = 1.5 } = {}) {
  const [ea, eb, pk] = await Promise.all([envelope(aTail), envelope(bBuf), packets(bBuf)]);
  if (!ea || !eb || !pk || !pk.length) return null;
  const a = ea.length > 20 * RATE ? ea.subarray(ea.length - 20 * RATE) : ea;   // its last 20 s at most
  const hit = match(a, eb);
  if (!hit) return null;
  const firstAudio = pk.find((p) => !p.v);
  if (!firstAudio) return null;
  const endPts = firstAudio.pts + (hit.lag + a.length) / RATE;   // B's time for "where A left off"
  // the last keyframe at least `lead` s before that point (the player needs a keyframe to start from)
  const keys = pk.filter((p) => p.v && p.key && p.pts <= endPts - lead);
  const k = keys[keys.length - 1];
  if (!k) return null;
  const pos = Math.floor(k.pos / 188) * 188;
  // what the converter will stamp as 0: the earliest packet from that byte on (audio is often muxed a little ahead of video)
  let t0 = k.pts;
  for (const p of pk) if (p.pos >= pos && p.pts < t0 && p.pts > k.pts - 2) t0 = p.pts;
  return { pos, overlap: Math.round((endPts - t0) * 1000) / 1000, score: Math.round(hit.score * 100) / 100, aheadBy: Math.round(((eb.length - hit.lag - a.length) / RATE) * 10) / 10 };
}

/**
 * Do A and B carry the same broadcast (checked in the background while both play, so a switch already knows)? Sound only, no
 * packet list: cheaper than joinPoint. { same: true, score, aheadBy } (aheadBy: seconds B has past where A's tail ends; negative:
 * B is behind), { same: false } when both have enough sound and nothing lines up, null when there's too little to tell.
 */
async function lineup(aTail, bBuf) {
  const [ea, eb] = await Promise.all([envelope(aTail), envelope(bBuf)]);
  if (!ea || !eb || ea.length < 12 * RATE || eb.length < 15 * RATE) return null;
  // all of A's tail (up to 30 s), not just its last 20 s: a B running well behind A still overlaps it
  const a = ea.length > 30 * RATE ? ea.subarray(ea.length - 30 * RATE) : ea;
  const hit = match(a, eb);
  if (!hit) return { same: false };
  return { same: true, score: Math.round(hit.score * 100) / 100, aheadBy: Math.round(((eb.length - hit.lag - a.length) / RATE) * 10) / 10 };
}

module.exports = { joinPoint, lineup, match, envelope, envelopeOf, packets, RATE };
