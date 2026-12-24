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
const { places } = require('./tsguard');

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

// A copy can lack whole stretches (lib/tsholes.js). Its sound is decoded with silence in their place, so that what comes after stays where
// it belongs: counted without them, everything after three holes of 4 s sat 12 s too early, and a switch replayed those 12 s (Dec 24).
const FILL = 'aresample=async=1:min_hard_comp=0.1';

/** Loudness every 10 ms (log RMS) from 16-bit mono PCM. NaN: nothing there (not a sound, not even noise, for 0.3 s or longer). */
function envelopeOf(pcm) {
  const n = Math.floor(pcm.length / 2 / HOP), env = new Float64Array(n);
  let none = 0;
  for (let i = 0; i <= n; i++) {
    let s = 0;
    if (i < n) for (let j = 0; j < HOP; j++) { const v = pcm.readInt16LE((i * HOP + j) * 2) / 32768; s += v * v; }
    if (i < n && !s) { none++; env[i] = -4; continue; }
    if (none >= RATE * 0.3) env.fill(NaN, i - none, i);
    none = 0;
    if (i < n) env[i] = Math.log10(Math.sqrt(s / HOP) + 1e-4);
  }
  return env;
}

/** The sound of an MPEG-TS stretch as a loudness pattern (starting at its first decodable audio frame). */
async function envelope(ts) {
  const pcm = await run('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'mpegts', '-i', 'pipe:0', '-vn', '-sn', '-af', FILL, '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'], ts);
  return pcm && pcm.length >= HOP * 2 * RATE ? envelopeOf(pcm) : null;
}

/** Where the audio and video packets of an MPEG-TS stretch are: [{ v: bool, pts, pos, key }] in file order. */
async function packets(ts) {
  const out = await run('ffprobe', ['-v', 'error', '-f', 'mpegts', '-i', 'pipe:0', '-show_entries', 'stream=index,codec_type:packet=stream_index,pts_time,pos,flags', '-of', 'csv=p=0'], ts);
  return out ? parsePackets(out.toString()) : null;
}
/** ffprobe's packet list (csv) -> [{ v, pts, pos, key }]. (Windows' ffprobe ends its lines with \r\n: "video\r" matched no stream,
 *  so no packet was found there and every switch between copies was joined by the clock instead of by sound.) */
function parsePackets(text) {
  const types = {}, list = [], lines = String(text).split(/\r?\n/).map((l) => l.split(',').map((x) => x.trim()));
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
 * commentary team, the other team's feed), silence, or too little in common. Where either has nothing (NaN), nothing is compared.
 */
function match(a, b, { minOverlap = 6 * RATE, minScore = 0.6, margin = 0.08, why = {} } = {}) {
  const n = a.length, m = b.length;
  if (n < minOverlap || m < minOverlap) return null;
  let best = { lag: 0, score: -2 };
  const scores = new Map(), holes = a.some(Number.isNaN) || b.some(Number.isNaN);
  for (let lag = -(n - minOverlap); lag <= m - minOverlap; lag++) {
    const i0 = Math.max(0, -lag), i1 = Math.min(n, m - lag);
    let len = i1 - i0;
    if (len < minOverlap) continue;
    let sa = 0, sb = 0;
    if (holes) {
      len = 0;
      for (let i = i0; i < i1; i++) { const x = a[i], y = b[i + lag]; if (x === x && y === y) { sa += x; sb += y; len++; } }
      if (len < minOverlap) continue;
      const ma = sa / len, mb = sb / len; let num = 0, da = 0, db = 0;
      for (let i = i0; i < i1; i++) { const x = a[i] - ma, y = b[i + lag] - mb; if (x === x && y === y) { num += x * y; da += x * x; db += y * y; } }
      const score = da && db ? num / Math.sqrt(da * db) : 0;
      scores.set(lag, score); if (score > best.score) best = { lag, score };
      continue;
    }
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
  if (best.score - second < margin) { why.alike = true; return null; }
  return best;
}
/** Hardly any louder or softer from one moment to the next (a tone, a hum, silence): nothing to recognize a broadcast by. (The loudest
 *  and softest twentieth don't count: a stretch that starts in the middle of a stream has a click there.) */
function steady(e) {
  const l = Float64Array.from(e).filter((x) => x === x).sort(); return !l.length || l[Math.floor(l.length * 0.95)] - l[Math.floor(l.length * 0.05)] < 0.05;
}

/**
 * Where to start B so it carries on from the end of A.
 * @param aTail  the last stretch (bytes) of what the viewer was sent from A
 * @param bBuf   what B has (bytes), oldest first
 * @param room   up to this many seconds may repeat, to start at a picture that is whole in itself (lib/tsguard.js); 0: any keyframe will do
 * @returns { pos, overlap, score, shift } pos: the byte of bBuf to start from (a keyframe), overlap: seconds at the start of what B
 *          will send that the viewer already has; or null (no clear match: join at the end of B's buffer as before)
 */
async function joinPoint(aTail, bBuf, { lead = 1.5, room = 0 } = {}) {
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
  let k = keys[keys.length - 1];
  if (!k) return null;
  if (room > 0) { const own = new Set(places(bBuf).filter((x) => x.whole).map((x) => x.pos)), w = keys.filter((p) => endPts - p.pts <= room && own.has(Math.floor(p.pos / 188) * 188)).pop(); if (w) k = w; }
  const pos = Math.floor(k.pos / 188) * 188;
  // what the converter will stamp as 0: the earliest packet from that byte on (audio is often muxed a little ahead of video)
  let t0 = k.pts;
  for (const p of pk) if (p.pos >= pos && p.pts < t0 && p.pts > k.pts - 2) t0 = p.pts;
  return { pos, overlap: Math.round((endPts - t0) * 1000) / 1000, score: Math.round(hit.score * 100) / 100, aheadBy: Math.round(((eb.length - hit.lag - a.length) / RATE) * 10) / 10 };
}

/**
 * Do A and B carry the same broadcast (checked in the background while both play, so a switch already knows)? Sound only, no
 * packet list: cheaper than joinPoint. { same: true, score, aheadBy } (aheadBy: seconds B has past where A's tail ends; negative:
 * B is behind), { same: false } when both have enough sound and nothing lines up, null when there's too little to tell: too short, or a
 * sound that fits everywhere (a steady one, a loop), which says nothing against B.
 */
async function lineup(aTail, bBuf) {
  const [ea, eb] = await Promise.all([envelope(aTail), envelope(bBuf)]);
  if (!ea || !eb || ea.length < 12 * RATE || eb.length < 15 * RATE) return null;
  // all of A's tail (up to 30 s), not just its last 20 s: a B running well behind A still overlaps it
  const a = ea.length > 30 * RATE ? ea.subarray(ea.length - 30 * RATE) : ea;
  if (steady(a) && steady(eb)) return null;
  const why = {}, hit = match(a, eb, { why });
  if (!hit) return why.alike ? null : { same: false };
  return { same: true, score: Math.round(hit.score * 100) / 100, aheadBy: Math.round(((eb.length - hit.lag - a.length) / RATE) * 10) / 10 };
}

// ---- picture and sound offsets between two copies ----------------------------------------------------------------------------
// Copies of a channel (another provider, another relay) can carry the sound at a different offset from the picture. A switch lined
// up by sound keeps the sound seamless, and the picture then jumps by the difference: lip-sync changes with every switch. Lining
// the two copies up by their pictures too says by how much.

/** ffmpeg's output and its log (the showinfo filters print each frame's timestamp there). */
function runLog(args, input, { maxMs = 20000, maxOut = 64e6 } = {}) {
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; let size = 0, log = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), maxMs);
    p.stdout.on('data', (c) => { size += c.length; if (size > maxOut) p.kill('SIGKILL'); else out.push(c); });
    p.stderr.on('data', (c) => { if (log.length < 4e6) log += c; });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('close', () => { clearTimeout(timer); resolve({ out: Buffer.concat(out), log }); });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}
const times = (log) => [...log.matchAll(/pts_time:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));

/** The loudness pattern, and the stream timestamp of its first value (the copy's own clock). */
async function timedEnvelope(ts) {
  const r = await runLog(['-v', 'info', '-nostdin', '-copyts', '-f', 'mpegts', '-i', 'pipe:0', '-vn', '-sn', '-af', `${FILL},ashowinfo`, '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'], ts);
  const t = r && times(r.log);
  if (!r || !t.length || r.out.length < HOP * 2 * RATE * 6) return null;
  return { env: envelopeOf(r.out), t0: t[0], rate: RATE };
}

const VRATE = 100, VWIN = 0.1;   // picture-change values per second, and the stretch each one covers (s)
/** How much the picture changes, 100 times a second (each value: the change over the last 100 ms, on a 32x18 grey thumbnail: a
 *  span of several frames, so 30 and 60 fps copies, and samples falling anywhere between frames, give the same pattern; a 40 ms
 *  span at 25 a second put the match 0.13 s out), and the stream timestamp of the first value. */
async function motion(ts) {
  const W = 32, H = 18, F = W * H;
  const r = await runLog(['-v', 'info', '-nostdin', '-copyts', '-skip_loop_filter', 'all', '-threads', '2', '-f', 'mpegts', '-i', 'pipe:0', '-an', '-sn',
    '-vf', `scale=${W}:${H}:flags=area,format=gray,showinfo`, '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'], ts, { maxMs: 30000 });
  if (!r) return null;
  const t = times(r.log), n = Math.min(t.length, Math.floor(r.out.length / F));
  if (n < VRATE * 6) return null;
  const frameAt = (time) => { let lo = 0, hi = n - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (t[m] <= time) lo = m; else hi = m - 1; } return lo; };
  const t0 = t[0] + VWIN, len = Math.floor((t[n - 1] - t0) * VRATE);
  if (len < VRATE * 6) return null;
  const sig = new Float64Array(len);
  for (let k = 0; k < len; k++) {
    const i = frameAt(t0 + k / VRATE), j = frameAt(t0 + k / VRATE - VWIN);
    if (t0 + k / VRATE - t[i] > 0.3 || t[i] - t[j] > VWIN + 0.3) { sig[k] = NaN; continue; }   // (in a stretch the copy lacks, or across one)
    let d = 0; for (let x = 0; x < F; x++) d += Math.abs(r.out[i * F + x] - r.out[j * F + x]);
    sig[k] = Math.sqrt(d / F);
  }
  return { env: sig, t0, rate: VRATE };
}

/** Where moment M sits in B minus where it sits in A, seconds of their own clocks (from A's last `secs`). */
function shift(a, b, secs) {
  const s0 = Math.max(0, a.env.length - secs * a.rate);
  const hit = match(a.env.subarray(s0), b.env, { minOverlap: 6 * a.rate });
  return hit && { d: b.t0 + hit.lag / a.rate - (a.t0 + s0 / a.rate), score: Math.round(hit.score * 100) / 100 };
}

/**
 * How much later B carries its sound, relative to its picture, than A does (seconds): rel > 0 means B's sound comes that much later
 * against the picture. null when either can't be lined up (too little, too alike throughout, another broadcast).
 */
async function avOffset(aBuf, bBuf, why = {}) {
  const [ea, eb, va, vb] = await Promise.all([timedEnvelope(aBuf), timedEnvelope(bBuf), motion(aBuf), motion(bBuf)]);
  if (!ea || !eb || !va || !vb) { why.why = `too little: sound ${!!ea}/${!!eb}, picture ${!!va}/${!!vb}`; return null; }
  const sa = shift(ea, eb, 20), sv = shift(va, vb, 20);
  if (!sa || !sv) { why.why = !sa ? 'the sound has no clear match' : 'the picture has no clear match'; return null; }
  // (no copy is out of step by seconds: one of the two matched somewhere it only looks alike)
  if (Math.abs(sa.d - sv.d) > 3) { why.why = `sound and picture match ${Math.round(Math.abs(sa.d - sv.d))} s apart`; return null; }
  return { rel: Math.round((sa.d - sv.d) * 1000) / 1000, audioScore: sa.score, videoScore: sv.score, audioShift: Math.round(sa.d * 1000) / 1000, videoShift: Math.round(sv.d * 1000) / 1000 };
}

module.exports = { joinPoint, lineup, avOffset, motion, timedEnvelope, match, envelope, envelopeOf, packets, parsePackets, RATE };
