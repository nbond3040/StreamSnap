'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Crumbs, sample, trend } = require('../src/lib/crumbs');
const diag = require('../src/lib/diag');

test('crash breadcrumbs: this process is sampled, the file survives, the trend names what grew', async () => {
  const s = sample([{ type: 'Browser', pid: process.pid, memory: { workingSetSize: 1000 } }], process.memoryUsage(), { live: 1 });
  assert.equal(s.procs.length, 1);
  if (process.platform === 'linux') { assert.ok(s.procs[0].mb > 0); assert.ok(s.procs[0].fds > 0); assert.ok(s.procs[0].maps > 0); }
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crumbs-')), 'c.json');
  const c = new Crumbs(file);
  for (let i = 0; i < 45; i++) c.add({ ...s, t: i });
  await new Promise((r) => setTimeout(r, 50));
  c.add({ ...s, t: 99 });
  await new Promise((r) => setTimeout(r, 50));
  const back = new Crumbs(file).previous();
  assert.ok(back.list.length <= 40);
  const a = { t: 0, procs: [{ type: 'Browser', pid: 1, mb: 400, fds: 300, maps: 4000 }], node: { buffersMB: 50, externalMB: 60, heapMB: 30 }, shm: { usedMB: 100, sizeMB: 8000 } };
  const b = { t: 1, procs: [{ type: 'Browser', pid: 1, mb: 420, fds: 9000, maps: 4100 }], node: { buffersMB: 900, externalMB: 60, heapMB: 31 }, shm: { usedMB: 2100, sizeMB: 8000 } };
  assert.deepEqual(trend([a, b]).map((x) => x.what), ['Browser fds', 'shared memory MB', 'server buffersMB']);
  const f = diag.summarize([{ t: Date.now(), type: 'app.crumbs', lastSampleAgoS: 9, last: { procs: b.procs, shm: b.shm }, grew: trend([a, b]) }], 0).findings.join('\n');
  assert.match(f, /Browser 420 MB, 9000 files, 4100 maps/);
  assert.match(f, /growing: Browser fds 300 → 9000/);
});
