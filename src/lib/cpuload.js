'use strict';
/* How busy the computer is, as Linux's load average says it (about how many cores' worth of work is waiting or running): health.js
   blames "this computer" for a slow conversion when it's above 90% of the cores. On Windows os.loadavg() is always 0, so that never
   happened there and StreamSnap never lowered the quality of a conversion the processor couldn't keep up with. There it's worked
   out from how much of each core's time went to work since the last look (os.cpus()), smoothed over about half a minute. */
const os = require('os');

let prev = null, value = 0;

const totals = (cpus) => cpus.reduce((a, c) => { const t = c.times; a.idle += t.idle; a.all += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, all: 0 });

/** Take a reading (every few seconds: health.sample). */
function tick(cpus = os.cpus()) {
  const t = totals(cpus);
  if (prev && t.all > prev.all) {
    const busy = Math.min(1, Math.max(0, 1 - (t.idle - prev.idle) / (t.all - prev.all)));
    value = value * 0.8 + busy * cpus.length * 0.2;
  }
  prev = t;
  return value;
}

/** The load: the system's own where it has one, else the readings'. */
function load(platform = process.platform) {
  if (platform !== 'win32') return os.loadavg()[0];
  return value;
}

module.exports = { tick, load, _reset() { prev = null; value = 0; } };
