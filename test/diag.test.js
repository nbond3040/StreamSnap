'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-diag-'));
const diag = require('../src/lib/diag');
const health = require('../src/lib/health');
const { whenIdle } = require('../src/lib/idle');

test('nothing that looks like an address (or an IPTV login) is ever written', async () => {
  diag.log('live.fail', { key: 'live:5', reason: 'http://iptv.example:8080/live/myuser/mypass/5.ts: Server returned 403 Forbidden' });
  diag.log('stream.end', { errors: 'https://abc.download.real-debrid.com/d/TOKEN/file.mkv: Connection reset' });
  await new Promise((r) => setTimeout(r, 1800));                      // written in batches
  const text = fs.readFileSync(diag.file(), 'utf8');
  assert.ok(!/myuser|mypass|TOKEN|real-debrid|iptv\.example/.test(text), text);
  assert.match(text, /Server returned 403/);
});

test('a stall carries the background work and provider speed of its moment', () => {
  const end = diag.begin('subtitle-extract', { ref: 'abc' });
  diag.log('health', { key: 'vod:abc', inKbps: 3000, needKbps: 8000, verdict: 'provider' });
  const start = Date.now();
  end();
  const ctx = diag.context('vod:abc', start - 100, Date.now() + 10);
  assert.deepEqual(ctx.busy, ['subtitle-extract']);
  assert.equal(ctx.verdict, 'provider'); assert.equal(ctx.inKbps, 3000);
  const later = diag.context('vod:abc', Date.now() + 60000, Date.now() + 61000);
  assert.deepEqual(later.busy, []);                                     // finished long before
});

test('the summary turns events into findings', () => {
  const t = Date.now();
  const ev = [
    { t, type: 'stall', ms: 4000, verdict: 'provider', busy: [] },
    { t, type: 'stall', ms: 6000, verdict: 'provider', busy: ['download'] },
    { t, type: 'stall', ms: 900, afterSeek: true },
    { t, type: 'stall', ms: 1200, atStart: true },
    { t, type: 'loop', max: 240, p99: 30 },
    { t, type: 'health', inKbps: 3000, needKbps: 8000 }, { t, type: 'health', inKbps: 9000, needKbps: 8000 },
    { t, type: 'drift.fix' }, { t, type: 'live.reconnect' },
    { t, type: 'slow', name: 'save anime-franchise', ms: 44 },
    // a first strike restarts; the strikes after it only show the warning
    { t, type: 'restart', reason: 'dropped', strike: 1 }, { t, type: 'restart', reason: 'dropped', strike: 2 }, { t, type: 'restart', reason: 'dropped', strike: 3 },
    // crashes and freezes reported by the desktop shell
    { t, type: 'app.crash', proc: 'window', reason: 'crashed' }, { t, type: 'app.crash', proc: 'GPU', reason: 'crashed' }, { t, type: 'app.crash', proc: 'GPU', reason: 'crashed' },
    { t, type: 'app.hang' }, { t, type: 'app.unclean', dumps: 1 },
  ];
  const s = diag.summarize(ev, t - 1000);
  assert.deepEqual(s.stalls, { count: 2, seconds: 10, byCause: { provider: 2 }, afterSkips: 1, atStart: 1, atStartByCause: { unknown: 1 } });
  assert.equal(s.provider.belowNeeded, 1);
  assert.equal(s.serverFreezes.over100ms, 1);
  const text = s.findings.join('\n');
  assert.match(text, /Most stalls \(2 of 2\).*provider/);
  assert.match(text, /download ×1/);
  assert.match(text, /froze for 100 ms or more 1 time/);
  assert.match(text, /re-sync acted 1/);
  assert.match(text, /dropped the connection 1/);
  assert.match(text, /restarted automatically 1 time/);
  assert.match(text, /warning was shown 2 time/);
  assert.match(text, /crashed 3 time\(s\): the window \(crashed\) ×1, GPU \(crashed\) ×2/);
  assert.match(text, /window froze 1 time/);
  assert.match(text, /ended without being closed 1 time/);
  assert.deepEqual(s.slowWork, [{ name: 'save anime-franchise', worstMs: 44 }]);
});

test('cache saves wait while something is playing', async () => {
  let ran = 0;
  const e = health.track('vod:playing', { kind: 'vod', mode: 'direct' });
  whenIdle('test-save', () => ran++, 10);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(ran, 0);                                                  // a stream is running: not now
  health.untrack(e);
  whenIdle('test-save-2', () => ran++, 10);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(ran, 1);                                                  // nothing playing: right away
});

test('the report includes the environment and the period\'s events', async () => {
  const r = await diag.report({ days: 1, environment: { app: 'x' } });
  assert.equal(r.environment.app, 'x');
  assert.ok(r.events.some((e) => e.type === 'busy.start'));
  assert.ok(Array.isArray(r.summary.findings));
});

test('diag: caption findings', () => {
  const { summarize } = require('../src/lib/diag');
  const now = Date.now();
  const s = summarize([
    { t: now - 5000, type: 'subs.list', key: 'vod:a', found: 3, forFile: 1, hashed: true },
    { t: now - 4000, type: 'subs.list', key: 'vod:b', found: 2, forFile: 0, hashed: false },
    { t: now - 3000, type: 'subs.delay', key: 'vod:b', delay: 1, source: 'download', forFile: false },
    { t: now - 2000, type: 'subs.delay', key: 'vod:b', delay: 2.5, source: 'download', forFile: false },
  ], now - 60000);
  assert.ok(s.findings.some((f) => /looked up for 2 video\(s\); 1 had a track made for that exact file \(1 couldn’t be fingerprinted\)/.test(f)), s.findings.join('\n'));
  assert.ok(s.findings.some((f) => /adjusted by hand for 1 video\(s\): \+2.5 s \(download\)/.test(f)), s.findings.join('\n'));
});

test('a live stall right after a switch, a quiet provider or a reconnect gets that cause, not "unknown"', () => {
  const diag = require('../src/lib/diag');
  diag.clear && diag.clear();
  const t = Date.now();
  diag.log('live.switch', { reason: 'slow', from: 'live:1', to: 'live:2' });
  const c = diag.context('live:2', t + 2000, t + 5000);
  assert.equal(c.verdict, 'switch');
  assert.equal(diag.context('movie:tt1', t + 2000, t + 5000).verdict, undefined, 'not for on-demand');
});

test('findings: the whole computer, when something else bogged it down', () => {
  const t = Date.now();
  const pc = require('../src/lib/cpuload').pc();
  assert.ok(pc.freeMB > 0, 'measured here too');
  const { findings } = diag.summarize([
    { t, type: 'appcpu', window: 2, gpu: 5, app: 20, ffmpeg: 12, cores: 16, total: 39, load: 10, pc: { cpuPct: 97, mhz: 800, freeMB: 412, waitCpu: 61, waitMem: 12, waitDisk: 40 } },
    { t, type: 'loop', p99: 25, max: 2300, mem: 380, pc: { cpuPct: 70, mhz: 3100, freeMB: 900, waitCpu: 3, waitMem: 0, waitDisk: 88 } }], 0);
  const line = findings.find((f) => /whole computer/.test(f));
  assert.match(line, /97% busy, clock 800-3100 MHz, at least 412 MB of memory free; programs waiting for the processor up to 61% of the time, for memory 12%, for the disk 88%/);
});

test('the report: processor figures on one scale, and what the computer was doing while pictures were left out', () => {
  const t = Date.now(), min = 60000, pc = (cpuPct, mhz) => ({ cpuPct, mhz, freeMB: 5000 });
  const { findings } = diag.summarize([
    { t: t - 20 * min, type: 'appcpu', window: 3, gpu: 0, app: 0, other: 0, ffmpeg: 16, cores: 16, total: 19, pc: pc(5, 2400) },                      // (as it was written before: shares of the whole)
    { t: t - 10 * min, type: 'appcpu', window: 48, gpu: 0, app: 0, other: 0, ffmpeg: 16, cores: 16, total: 64, each: 'core', pc: pc(5, 2400) },
    { t, type: 'appcpu', window: 80, gpu: 0, app: 0, other: 0, ffmpeg: 16, cores: 16, total: 96, each: 'core', pc: pc(18, 1500) },
    { t: t + 5000, type: 'frames', dropped: 22, frames: 145 }, { t: t - 10 * min, type: 'frames', dropped: 3, frames: 145 },
    { t: t + 6000, type: 'player.ease', from: 2160 }, { t, type: 'compat.mended', leftOut: false }, { t, type: 'decode.again' }], 0);
  const say = (re) => findings.find((f) => re.test(f)) || '';
  assert.match(say(/Processor use/), /window avg 59 \/ peak 80/);
  assert.match(say(/left out \(5%/), /in 1 stretch\(es\).*15% at the worst.*about 1500 MHz then \(otherwise 2400\), and other programs used 12% of it \(otherwise 1%\)/);
  assert.match(say(/at 1080p/), /1 time/); assert.match(say(/Damaged pictures/), /1 mended on the way, 0 left out/); assert.match(say(/couldn’t take a picture/), /opened again 1 time\(s\), converted 0/);
});
