'use strict';
/* How busy the computer is, as Linux's load average says it (about how many cores' worth of work is waiting or running): health.js
   blames "this computer" for a slow conversion when it's above 90% of the cores. On Windows os.loadavg() is always 0, so that never
   happened there and StreamSnap never lowered the quality of a conversion the processor couldn't keep up with. There it's worked
   out from how much of each core's time went to work since the last look (os.cpus()), smoothed over about half a minute. */
const os = require('os');
const fs = require('fs');

let prev = null, value = 0, busyNow = null, mhz = null;

const totals = (cpus) => cpus.reduce((a, c) => { const t = c.times; a.idle += t.idle; a.all += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, all: 0 });

/** Take a reading (every few seconds: health.sample). */
function tick(cpus = os.cpus()) {
  const t = totals(cpus);
  if (prev && t.all > prev.all) {
    const busy = Math.min(1, Math.max(0, 1 - (t.idle - prev.idle) / (t.all - prev.all)));
    value = value * 0.8 + busy * cpus.length * 0.2;
    busyNow = busy;
  }
  mhz = cpus.length ? Math.round(cpus.reduce((n, c) => n + (c.speed || 0), 0) / cpus.length) : null;
  prev = t;
  return value;
}

/** The load: the system's own where it has one, else the readings'. */
function load(platform = process.platform) {
  if (platform !== 'win32') return os.loadavg()[0];
  return value;
}

/**
 * The whole computer, for the diagnostics: StreamSnap's own processor use said nothing about an evening on which everything on the
 * computer slowed to a crawl while StreamSnap took a third of one core. How busy the processor is and its clock speed (a laptop too hot
 * or on battery runs at a fraction of it), the memory left, and on Linux how much of the last 10 s programs spent waiting for the
 * processor, for memory and for the disk (/proc/pressure). Figures only: no program is named.
 */
function pc() {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const free = /^MemAvailable:\s+(\d+) kB/m.exec(process.platform === 'linux' ? read('/proc/meminfo') : '');
  const wait = (k) => { const m = /^some avg10=([\d.]+)/m.exec(process.platform === 'linux' ? read(`/proc/pressure/${k}`) : ''); return m ? Math.round(Number(m[1])) : undefined; };
  return { cpuPct: busyNow == null ? undefined : Math.round(busyNow * 100), mhz: mhz || undefined, freeMB: Math.round(free ? Number(free[1]) / 1024 : os.freemem() / 1048576),
    waitCpu: wait('cpu'), waitMem: wait('memory'), waitDisk: wait('io') };
}

module.exports = { tick, load, pc, _reset() { prev = null; value = 0; busyNow = null; mhz = null; } };
