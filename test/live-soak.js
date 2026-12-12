'use strict';
// Optional real browser test. Requires Playwright, Chromium and ffmpeg on PATH.
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const sleep = require('node:timers/promises').setTimeout;
const dir = process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ss-soak-'));
const sessions = require('../src/lib/livesession');
const { createServer } = require('../src/server');
async function run() {
  const provider = http.createServer((req, res) => {
    const name = path.basename(req.url);
    if (!/^(101\.m3u8|101\d+\.ts)$/.test(name)) return res.writeHead(404).end();
    fs.createReadStream(path.join(dir, name)).on('error', () => res.writeHead(404).end()).pipe(res);
  });
  const port = 18787, server = createServer(port);
  const ff = spawn('ffmpeg', ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25',
    '-f', 'lavfi', '-i', 'sine=f=500', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50',
    '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '12', '-hls_flags', 'delete_segments+temp_file', '101.m3u8'],
  { cwd: dir, stdio: 'ignore' });
  let browser;
  try {
    await once(provider.listen(0, '127.0.0.1'), 'listening');
    await once(server.listen(port, '127.0.0.1'), 'listening');
    const base = 'http://127.0.0.1:' + port;
    const config = await fetch(base + '/api/config', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ xtreamUrl: '127.0.0.1:' + provider.address().port, xtreamUser: 'local', xtreamPass: 'fixture' }) });
    assert.equal(config.status, 200);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' });
    const page = await browser.newPage();
    await page.goto(base + '/msefeed.js');
    await page.setContent('<video muted autoplay></video>');
    await page.addScriptTag({ url: base + '/msefeed.js' });
    await sleep(8000);
    await page.evaluate(() => {
      window.v = document.querySelector('video');
      window.stats = { reconnects: 0 };
      window.feed = LiveFeed(v, { url: () => '/api/live/stream/101?mse=1&sid=soak101&backlog=12',
        onFatal: e => stats.error = e.message, onReconnect: () => stats.reconnects++ });
    });
    let last = 0;
    for (let t = 10; t <= 180; t += 10) {
      await sleep(10000);
      const state = await page.evaluate(() => ({ ...stats, time: v.currentTime, paused: v.paused,
        span: v.buffered.length ? v.buffered.end(v.buffered.length - 1) - v.buffered.start(0) : 0 }));
      console.log(t, state);
      assert.ok(!state.error && state.span < 65);
      if (t >= 20 && (t <= 30 || t >= 110)) assert.ok(state.time > last + 3, 'playback stalled');
      if (t === 30) await page.evaluate(() => v.pause());
      if (t > 30 && t <= 100) assert.ok(state.paused, 'watchdog broke an intentional pause');
      if (t === 100) await page.evaluate(() => v.play());
      if (t === 130) sessions.get('soak101').pipe.finish();
      if (t === 180) assert.ok(state.reconnects > 0 && state.reconnects <= 2);
      last = state.time;
    }
    await page.evaluate(() => feed.stop());
    await sleep(12500);
    assert.equal(sessions.get('soak101'), null);
  } finally {
    await browser?.close();
    sessions.closeAll();
    for (const s of [server, provider]) { s.close(); s.closeAllConnections(); }
    ff.kill();
    if (ff.exitCode === null && !ff.signalCode) await once(ff, 'exit');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
