'use strict';
// Downloads (a stream saved to disk for offline viewing) and DVR (live channels recorded now or on a schedule).
// Both are listed in data.json and play back through the normal player: a finished file is registered as a stream
// that points at /api/file/:id on this server.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const config = require('./config');
const secrets = require('./secrets');
const diag = require('./diag');

const PAD_BEFORE = 30 * 1000, PAD_AFTER = 2 * 60 * 1000;   // programme recordings start a little early and end a little late
const MAX_CONCURRENT_DOWNLOADS = 2;
const SILENT_MS = Number(process.env.STREAMSNAP_REC_SILENT_MS) || 20000;   // (the variable: testing)

const active = new Map();   // job id -> { abort(), kind }
const rates = new Map();    // job id -> [[t, bytes], ...]
const listeners = new Set();

function rootDir() {
  const d = config.loadConfig().downloadDir;
  return d && path.isAbsolute(d) ? d : path.join(os.homedir(), 'Videos', 'StreamSnap');
}
const sub = (name) => { const d = path.join(rootDir(), name); fs.mkdirSync(d, { recursive: true }); return d; };

const safeName = (s) => String(s || 'untitled').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'untitled';
const newId = () => crypto.randomBytes(8).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function load() { const d = config.loadData(); return { downloads: d.downloads || [], recordings: d.recordings || [] }; }
// Downloads and recordings change only through mutate(), so the 4-second check can skip reading the data file when nothing changed
// and nothing is due (it used to read it three times every tick, during playback too).
let dirty = true, dlDirty = true, nextDue = 0;
function mutate(fn) {
  dirty = true; dlDirty = true;
  const d = config.loadData();
  d.downloads = d.downloads || []; d.recordings = d.recordings || [];
  const out = fn(d);
  config.saveData(d);
  return out;
}
function patch(list, id, fields) {
  mutate((d) => { const j = d[list].find((x) => x.id === id); if (j) Object.assign(j, fields); });
}

function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

// ---------- shared: what the browser sees ----------
function publicJob(j, kind) {
  const { src, sealedSrc, file, ...rest } = j;
  const live = rates.get(j.id);
  let kbps = 0;
  if (live && live.length > 1) { const [t0, b0] = live[0], [t1, b1] = live[live.length - 1]; if (t1 > t0) kbps = Math.round(((b1 - b0) * 8) / (t1 - t0)); }
  let size = j.bytes || 0;
  if (live && live.length) size = live[live.length - 1][1];
  if (kind === 'rec' && j.status === 'recording' && file) { try { size = fs.statSync(file).size; } catch { /* not created yet */ } }
  if (kind === 'rec' && remuxing.has(j.id)) rest.status = 'processing';
  return { ...rest, kind, kbps: j.status === 'downloading' ? kbps : 0, bytes: size, playable: j.status === 'done' };
}

function list() {
  const { downloads, recordings } = load();
  return {
    downloads: downloads.map((j) => publicJob(j, 'dl')),
    recordings: recordings.map((j) => publicJob(j, 'rec')),
    dir: (fs.mkdirSync(rootDir(), { recursive: true }), rootDir()), freeBytes: Number.isFinite(freeBytes(rootDir())) ? freeBytes(rootDir()) : null,
  };
}

function find(id) {
  const { downloads, recordings } = load();
  return downloads.find((j) => j.id === id) || recordings.find((j) => j.id === id) || null;
}

// ---------- downloads ----------
// A download's address can hold the Real-Debrid key (Torrentio's do): sealed like the logins (lib/secrets.js), and forgotten once the
// file is here.
const hide = (id, src) => { const s = src && secrets.seal(`download:${id}`, src); return s ? { sealedSrc: s } : { src }; };
const srcOf = (j) => { const s = j.src || secrets.open(`download:${j.id}`, j.sealedSrc); if (!s) throw Object.assign(new Error('This download’s link is locked. It continues once your logins are unlocked.'), { fatal: true }); return s; };
/** The ones written down before that. */
function sealSources() {
  const todo = (j) => j.src && (j.status === 'done' || secrets.report().status === 'sealed');
  if (!load().downloads.some(todo)) return;
  mutate((d) => { for (const j of d.downloads.filter(todo)) { const src = j.src; delete j.src; if (j.status !== 'done') Object.assign(j, hide(j.id, src)); } });
}

/** Queue a download. `src` is the stream's URL on the provider; `resolve(src)` turns it into the direct link when needed. */
function addDownload({ title, subtitle, resolution, size, meta, src, filename }) {
  const id = newId();
  const ext = (/\.(mkv|mp4|avi|webm|mov|m4v|ts)$/i.exec(filename || '') || [, 'mkv'])[1].toLowerCase();
  const base = safeName(subtitle ? `${title} - ${subtitle}` : title);
  const file = path.join(sub('Downloads'), `${base} [${resolution}] ${id.slice(0, 4)}.${ext}`);
  const job = { id, title, subtitle: subtitle || '', resolution, total: size || 0, bytes: 0, meta: meta || {}, ...hide(id, src), file, status: 'queued', error: '', at: Date.now() };
  mutate((d) => { d.downloads.unshift(job); });
  return publicJob(job, 'dl');
}

async function downloadOne(job, resolve) {
  const ac = new AbortController();
  active.set(job.id, { abort: () => ac.abort(), kind: 'dl' });
  const done = diag.begin('download', { title: String(job.title || '').slice(0, 80) });
  patch('downloads', job.id, { status: 'downloading', error: '' });
  const part = job.file + '.part';
  try {
    let attempt = 0;
    for (;;) {
      let have = 0;
      try { have = fs.statSync(part).size; } catch { /* fresh */ }
      try {
        const url = await resolve(srcOf(job));
        const r = await fetch(url, { headers: have ? { range: `bytes=${have}-` } : {}, signal: ac.signal });
        if (!r.ok || !r.body) throw new Error(`The provider answered ${r.status}`);
        if (have && r.status !== 206) have = 0;                                        // server ignored Range: start over
        const total = r.status === 206 ? Number((/\/(\d+)$/.exec(r.headers.get('content-range') || '') || [])[1]) || 0 : Number(r.headers.get('content-length')) || 0;
        if (total && total !== job.total) { job.total = total; patch('downloads', job.id, { total }); }
        if (job.total && freeBytes(path.dirname(job.file)) < job.total - have + 512 * 1e6) throw Object.assign(new Error('Not enough free disk space.'), { fatal: true });
        const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
        let got = have; rates.set(job.id, [[Date.now(), got]]);
        const body = Readable.fromWeb(r.body);
        body.on('data', (c) => {
          got += c.length; job.bytes = got;
          const s = rates.get(job.id); if (s) { const now = Date.now(); s.push([now, got]); while (s.length > 2 && now - s[0][0] > 6000) s.shift(); }
        });
        await new Promise((ok, bad) => { body.on('error', bad); out.on('error', bad); out.on('finish', ok); body.pipe(out); });
        if (job.total && got < job.total) throw new Error('The connection dropped before the file finished.');
        fs.renameSync(part, job.file);
        patch('downloads', job.id, { status: 'done', bytes: got, total: job.total || got, error: '', src: undefined, sealedSrc: undefined });
        return;
      } catch (e) {
        if (ac.signal.aborted || e.fatal || ++attempt > 4) throw e;
        await sleep(1000 * 2 ** attempt);                                             // flaky link: resume from the bytes we have
      }
    }
  } catch (e) {
    if (ac.signal.aborted) return;                                                    // paused or cancelled: whoever aborted set the state
    patch('downloads', job.id, { status: 'error', error: e.message || String(e), bytes: job.bytes || 0 });
  } finally { active.delete(job.id); rates.delete(job.id); done({ mb: Math.round((job.bytes || 0) / 1e6) }); }
}

/** Start queued downloads (never while something is streaming, so a download can't cause buffering). */
function pumpDownloads(resolve, busy) {
  if (!dlDirty && ![...active.values()].some((a) => a.kind === 'dl')) return;   // nothing queued or running
  dlDirty = false;
  const { downloads } = load();
  if (downloads.some((j) => j.status === 'queued' || j.status === 'downloading')) dlDirty = true;
  if (busy) {
    for (const j of downloads) if (j.status === 'downloading' && active.has(j.id)) { active.get(j.id).abort(); patch('downloads', j.id, { status: 'queued', error: '', waiting: true }); }
    return;
  }
  for (const j of downloads) if (j.status === 'downloading' && !active.has(j.id)) patch('downloads', j.id, { status: 'paused' }); // left over from a previous run
  let running = downloads.filter((j) => j.status === 'downloading' && active.has(j.id)).length;
  for (const j of downloads.slice().reverse()) {
    if (running >= MAX_CONCURRENT_DOWNLOADS) break;
    if (j.status === 'queued') { running++; downloadOne(j, resolve); }
  }
}

function pauseDownload(id) {
  const a = active.get(id); if (a) a.abort();
  patch('downloads', id, { status: 'paused', waiting: false });
}
function resumeDownload(id) { patch('downloads', id, { status: 'queued', error: '', waiting: false }); }

// ---------- DVR ----------
/** @param alts  other copies of the same channel or game (another provider's), best first: when the recording starts it may use one
 *  of them instead, so it never takes the connection the channel being watched is using (lib/livesession.js) */
function schedule({ channelId, name, start, end, padded, alts = [] }) {
  const now = Date.now();
  if (padded) { start -= PAD_BEFORE; end += PAD_AFTER; }
  start = Math.max(start, now);
  if (!(end > start) || end - start > 12 * 3600 * 1000) throw Object.assign(new Error('That time range isn\'t valid (up to 12 hours).'), { status: 400 });
  const id = newId();
  const rec = { id, channelId: String(channelId), title: name, start, end, status: start <= now + 1000 ? 'scheduled' : 'scheduled', bytes: 0, error: '', at: now, file: '',
    alts: (Array.isArray(alts) ? alts : []).map(Number).filter((x) => Number.isInteger(x) && x > 0 && String(x) !== String(channelId)).slice(0, 12) };
  mutate((d) => { d.recordings.unshift(rec); });
  return publicJob(rec, 'rec');
}

async function recordOne(rec, liveUrl) {
  const ac = new AbortController();
  active.set(rec.id, { abort: () => ac.abort(), kind: 'rec', channelId: rec.channelId });   // (the channel actually recorded: see tick)
  const file = path.join(sub('Recordings'), `${safeName(rec.title)} ${new Date(Date.now()).toISOString().slice(0, 16).replace(/[T:]/g, '-')} ${rec.id.slice(0, 4)}.ts`);
  patch('recordings', rec.id, { status: 'recording', file, error: '' });
  rec.file = file;
  const out = fs.createWriteStream(file, { flags: 'a' });
  let bytes = 0, lastErr = '', diskErr = '';
  // (a full or unplugged disk: without a listener this error ended the whole server, and whatever was being watched with it)
  out.on('error', (e) => { diskErr = e.code === 'ENOSPC' ? 'The disk is full.' : `Couldn't write the recording (${e.code || e.message}).`; ac.abort(); });
  const stopAt = setTimeout(() => ac.abort(), Math.max(1000, rec.end - Date.now()));
  const done = diag.begin('recording', { channel: rec.channelId });
  let connects = 0, pause = 2000;
  try {
    while (!ac.signal.aborted && Date.now() < rec.end) {
      if (freeBytes(path.dirname(file)) < 300 * 1e6) { lastErr = 'The disk is nearly full.'; break; }
      try {
        if (connects++) diag.log('recording.reconnect', { channel: rec.channelId, attempt: connects - 1, error: lastErr.slice(0, 120) });
        // Nothing for 20 s: the provider went quiet without closing the line (the recording then waited to the end of the programme
        // for data that never came). Dropped, and connected again.
        const conn = new AbortController();
        const quiet = () => { clearTimeout(idle); idle = setTimeout(() => conn.abort(new Error('The provider went quiet')), SILENT_MS); };
        let idle; quiet();
        try {
          const r = await fetch(liveUrl, { signal: AbortSignal.any([ac.signal, conn.signal]), headers: { 'user-agent': require('./xtream').PROVIDER_UA } });
          if (!r.ok || !r.body) throw new Error(`The provider answered ${r.status}`);
          for await (const chunk of Readable.fromWeb(r.body)) {
            if (ac.signal.aborted) break;   // (stopped, or the disk failed: what was already on its way isn't waited on)
            quiet(); pause = 2000; bytes += chunk.length;
            if (!out.write(chunk)) await new Promise((ok) => { const on = () => { out.off('drain', on); ac.signal.removeEventListener('abort', on); ok(); }; out.on('drain', on); ac.signal.addEventListener('abort', on); });
          }
        } catch (e) { throw conn.signal.aborted ? conn.signal.reason : e; }
        finally { clearTimeout(idle); conn.abort(); }
      } catch (e) { if (!ac.signal.aborted) lastErr = e.message; }
      // the provider dropped us: reconnect and keep appending (refused again and again, every connection in use: up to 15 s apart)
      if (!ac.signal.aborted && Date.now() < rec.end) { await sleep(pause); pause = Math.min(15000, pause * 1.5); }
    }
  } finally {
    clearTimeout(stopAt); done({ mb: Math.round(bytes / 1e6) });
    if (!diskErr) await new Promise((ok) => { out.once('error', ok); out.end(ok); });
    active.delete(rec.id);
    if (diskErr) { lastErr = diskErr; diag.log('recording.disk', { channel: rec.channelId, error: diskErr }); }
    const size = (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
    const cur = (load().recordings.find((x) => x.id === rec.id) || {}).status;
    if (cur === 'cancelled') { try { fs.unlinkSync(file); } catch { /* gone */ } }
    else if (size > 1e5) patch('recordings', rec.id, { status: 'done', bytes: size, error: diskErr, end: Math.min(rec.end, Date.now()) });
    else patch('recordings', rec.id, { status: 'error', bytes: size, error: lastErr || 'Nothing was received from the channel.' });
  }
}

/** Start whatever is due. Called every few seconds. `pick(rec)` -> { url, channelId } (which copy to record: the caller knows which
 *  provider connections are free) or null; `liveUrlFor(channelId)` for just that channel. */
const starting = new Set();
function tick({ liveUrlFor, pick }) {
  const now = Date.now();
  if (!dirty && now < nextDue && ![...active.values()].some((a) => a.kind === 'rec')) return;
  dirty = false; nextDue = Infinity;
  const { recordings } = load();
  if (!remuxing.size) { const r = recordings.find((x) => x.status === 'done' && /\.ts$/i.test(x.file || '') && !x.remuxFailed && !active.has(x.id)); if (r) remux(r.id); }
  for (const r of recordings) {
    if (r.status === 'done' && /\.ts$/i.test(r.file || '') && !r.remuxFailed) dirty = true;   // more remuxing to do next time
    if (r.status === 'scheduled' && r.start > now) nextDue = Math.min(nextDue, r.start);
    if (r.status === 'recording' && !active.has(r.id)) patch('recordings', r.id, { status: 'done' });   // the app restarted mid-recording: keep what was saved
    if (r.status !== 'scheduled') continue;
    if (r.end <= now) { patch('recordings', r.id, { status: 'error', error: 'StreamSnap wasn\'t running at the scheduled time.' }); continue; }
    if (r.start > now || starting.has(r.id) || active.has(r.id)) continue;
    starting.add(r.id);
    (async () => {
      const c = pick ? await pick(r).catch(() => null) : (() => { const url = liveUrlFor(r.channelId); return url && { url, channelId: r.channelId }; })();
      if (!c) { patch('recordings', r.id, { status: 'error', error: 'Live TV isn\'t set up.' }); return; }
      if (String(c.channelId) !== String(r.channelId)) diag.log('recording.copy', { channel: r.channelId, using: c.channelId, why: c.why || '' });
      recordOne({ ...r, channelId: String(c.channelId) }, c.url);
    })().finally(() => starting.delete(r.id));
  }
}

// A recording is raw transport stream, appended across any reconnects. Its timestamps jump where the provider dropped us,
// so players see a wrong duration and seeking lands in empty space. Remuxing (no re-encoding) straightens the timeline
// and adds a seek index; it takes a couple of seconds per hour of video.
const remuxing = new Map();   // id -> Promise<boolean>
function remux(id) {
  if (remuxing.has(id)) return remuxing.get(id);
  const j = load().recordings.find((x) => x.id === id);
  if (!j || j.status !== 'done' || !j.file || !/\.ts$/i.test(j.file) || j.remuxFailed || !fs.existsSync(j.file)) return Promise.resolve(false);
  const out = j.file.replace(/\.ts$/i, '.mkv'), tmp = out + '.part';
  const finish = diag.begin('remux');
  const p = new Promise((resolve) => {
    const ff = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-fflags', '+genpts+discardcorrupt', '-i', j.file, '-map', '0:v:0?', '-map', '0:a?', '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-f', 'matroska', tmp], { stdio: 'ignore' });
    const fail = () => { try { fs.unlinkSync(tmp); } catch { /* none */ } patch('recordings', id, { remuxFailed: true }); resolve(false); };
    ff.on('error', fail);
    ff.on('close', (code) => {
      let size = 0; try { size = fs.statSync(tmp).size; } catch { /* none */ }
      if (code !== 0 || size < 1e5) return fail();
      try { fs.renameSync(tmp, out); fs.unlinkSync(j.file); } catch { return fail(); }
      patch('recordings', id, { file: out, bytes: size });
      resolve(true);
    });
  });
  remuxing.set(id, p);
  p.finally(() => { remuxing.delete(id); finish(); });
  return p;
}

function stopRecording(id) {
  patch('recordings', id, { status: 'done' });
  const a = active.get(id); if (a) a.abort();
}

// ---------- removal ----------
function remove(id) {
  const a = active.get(id); if (a) a.abort();
  const j = find(id); if (!j) return;
  const isRec = load().recordings.some((x) => x.id === id);
  if (isRec && j.status === 'recording') patch('recordings', id, { status: 'cancelled' });
  for (const f of [j.file, j.file && j.file + '.part']) { if (f) try { fs.unlinkSync(f); } catch { /* already gone */ } }
  mutate((d) => { d.downloads = d.downloads.filter((x) => x.id !== id); d.recordings = d.recordings.filter((x) => x.id !== id); });
}

/** Serve a finished file with Range support. */
function serveFile(req, res, id) {
  const j = find(id);
  const file = j && j.file && (j.status === 'done' || j.status === 'recording') ? j.file : null;
  if (!file) { res.writeHead(404); return res.end('{}'); }
  let st; try { st = fs.statSync(file); } catch { res.writeHead(404); return res.end('{}'); }
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = st.size - 1, status = 200;
  if (m) {
    if (m[1] !== '') { start = +m[1]; if (m[2] !== '') end = Math.min(+m[2], end); } else if (m[2] !== '') start = Math.max(0, st.size - +m[2]);
    if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    status = 206;
  }
  const type = /\.mkv$/i.test(file) ? 'video/x-matroska' : /\.mp4|\.m4v$/i.test(file) ? 'video/mp4' : /\.webm$/i.test(file) ? 'video/webm' : /\.ts$/i.test(file) ? 'video/mp2t' : 'application/octet-stream';
  const h = { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': end - start + 1 };
  if (status === 206) h['content-range'] = `bytes ${start}-${end}/${st.size}`;
  res.writeHead(status, h);
  const rs = fs.createReadStream(file, { start, end });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

module.exports = { sealSources, remux, list, find, addDownload, pumpDownloads, pauseDownload, resumeDownload, schedule, tick, stopRecording, remove, serveFile, rootDir, active };
