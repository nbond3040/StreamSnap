'use strict';
/* What each StreamSnap process held, every 15 s, kept in a small file so that a crash that takes the whole app down still leaves
   the last few minutes behind. The Dec 13 crash was Chromium running out of memory in the main process (partition_alloc oom.cc,
   from the window's tile drawing) while every new stream failed: running out of memory, open files, memory maps or shared memory
   all end like that. These samples say which one was growing. Read back and reported at the next start (app.crumbs). */
const fs = require('fs');

const KEEP = 40;   // 10 minutes

/** One process: memory (RAM + swap), open files and memory maps, from /proc (Linux; elsewhere what Electron says). */
function proc(pid, type, fallbackKB = 0) {
  const out = { type, pid };
  try {
    const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = (k) => Number((new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(st) || [])[1] || 0);
    out.mb = Math.round((kb('VmRSS') + kb('VmSwap')) / 1024);
    out.vmGB = Math.round(kb('VmSize') / 1048576 * 10) / 10;
  } catch { out.mb = Math.round(fallbackKB / 1024); }
  try { out.fds = fs.readdirSync(`/proc/${pid}/fd`).length; } catch { /* not Linux, or gone */ }
  try {
    const maps = fs.readFileSync(`/proc/${pid}/maps`, 'utf8');
    let n = 0; for (let i = maps.indexOf('\n'); i >= 0; i = maps.indexOf('\n', i + 1)) n++;
    out.maps = n;
  } catch { /* not Linux, or gone */ }
  return out;
}

function shm() {
  try { const s = fs.statfsSync('/dev/shm'); return { usedMB: Math.round((s.blocks - s.bfree) * s.bsize / 1048576), sizeMB: Math.round(s.blocks * s.bsize / 1048576) }; } catch { return null; }
}

function limits() {
  const out = {};
  try { out.maxMaps = Number(fs.readFileSync('/proc/sys/vm/max_map_count', 'utf8')); } catch { /* not Linux */ }
  try { out.maxFds = Number((/^Max open files\s+(\d+)/m.exec(fs.readFileSync('/proc/self/limits', 'utf8')) || [])[1]) || undefined; } catch { /* not Linux */ }
  return out;
}

/**
 * Windows has no /proc: what stands in for open files there is each process's handle count (a socket, file or event each), asked
 * of PowerShell at most every 2 minutes, in the background. A window leaking connections shows as handles growing, as it showed as
 * open files on Linux. -> Map(pid -> handles), via `done`.
 */
let handles = new Map(), handlesAt = 0, asking = false;
function askHandles(pids, { platform = process.platform, now = Date.now(), run = require('child_process').execFile } = {}) {
  if (platform !== 'win32' || asking || now - handlesAt < 120000 || !pids.length) return;
  asking = true; handlesAt = now;
  const ids = pids.filter((p) => Number.isInteger(p) && p > 0).join(',');
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.HandleCount)" }`],
    { timeout: 20000, windowsHide: true }, (err, stdout) => {
      asking = false;
      if (err && !stdout) return;
      const m = new Map();
      for (const line of String(stdout || '').split(/\r?\n/)) { const [a, b] = line.trim().split(/\s+/).map(Number); if (a > 0 && b >= 0) m.set(a, b); }
      if (m.size) handles = m;
    });
}

/** metrics: Electron's app.getAppMetrics(). node: process.memoryUsage() of the server's process. */
function sample(metrics, node, extra = {}) {
  const procs = metrics.filter((p) => ['Browser', 'Tab', 'GPU', 'Utility'].includes(p.type))
    .map((p) => proc(p.pid, p.type !== 'Utility' ? p.type : /streamsnap/i.test(p.name || '') ? 'Server' : (p.serviceName || p.name || 'utility').replace(/^.*\./, ''), (p.memory && p.memory.workingSetSize) || 0))
    .map((p) => (handles.has(p.pid) ? { ...p, handles: handles.get(p.pid) } : p));
  return { t: Date.now(), procs, node: node && { rssMB: Math.round(node.rss / 1048576), heapMB: Math.round(node.heapUsed / 1048576),
    externalMB: Math.round(node.external / 1048576), buffersMB: Math.round((node.arrayBuffers || 0) / 1048576) }, shm: shm(), ...extra };
}

/** What grew over the samples, biggest first: "Browser fds 120 -> 9800", for the report. */
function trend(list) {
  if (!list || list.length < 2) return [];
  const a = list[0], b = list[list.length - 1], out = [];
  for (const p of b.procs) {
    const q = a.procs.find((x) => x.type === p.type && x.pid === p.pid);
    if (!q) continue;
    for (const k of ['mb', 'fds', 'maps', 'handles']) if (p[k] != null && q[k] != null && p[k] - q[k] > Math.max(50, q[k] * 0.25)) out.push({ what: `${p.type} ${k}`, from: q[k], to: p[k], grew: (p[k] - q[k]) / Math.max(1, q[k]) });
  }
  if (a.node && b.node) for (const k of ['buffersMB', 'externalMB', 'heapMB']) if (b.node[k] - a.node[k] > Math.max(100, a.node[k] * 0.5)) out.push({ what: `server ${k}`, from: a.node[k], to: b.node[k], grew: (b.node[k] - a.node[k]) / Math.max(1, a.node[k]) });
  if (a.shm && b.shm && b.shm.usedMB - a.shm.usedMB > 200) out.push({ what: 'shared memory MB', from: a.shm.usedMB, to: b.shm.usedMB, grew: (b.shm.usedMB - a.shm.usedMB) / Math.max(1, a.shm.usedMB) });
  return out.sort((x, y) => y.grew - x.grew).map(({ grew, ...r }) => r);
}

class Crumbs {
  constructor(file) { this.file = file; this.list = []; this.writing = false; }
  /** The previous run's samples (then cleared). */
  previous() {
    try { const v = JSON.parse(fs.readFileSync(this.file, 'utf8')); return Array.isArray(v.list) ? v : null; } catch { return null; }
  }
  add(s) {
    this.list.push(s);
    if (this.list.length > KEEP) this.list.shift();
    if (this.writing) return;
    this.writing = true;
    // (in the background: never holds up the window or a stream)
    fs.promises.writeFile(this.file, JSON.stringify({ limits: limits(), list: this.list })).catch(() => {}).finally(() => { this.writing = false; });
  }
}

module.exports = { Crumbs, sample, trend, proc, limits, askHandles, _setHandles(m) { handles = m; handlesAt = 0; asking = false; } };
