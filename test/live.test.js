'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { decodeText, normalizeBase } = require('../src/lib/xtream');

test('Xtream helpers', () => {
  assert.equal(normalizeBase('host:8080/'), 'http://host:8080');
  assert.equal(normalizeBase('https://h.example/player_api.php?username=a'), 'https://h.example');
  assert.throws(() => normalizeBase(''), /server URL/);
  assert.equal(decodeText(Buffer.from('Évening News').toString('base64')), 'Évening News');
  assert.equal(decodeText('News'), 'News'); // plain text that happens to look like base64
  assert.equal(decodeText('Plain title with spaces'), 'Plain title with spaces');
});

const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('Live TV end to end against a mock Xtream server', { skip: !haveFfmpeg && 'ffmpeg not installed' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-live-'));
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=d=6:s=320x180:r=25', '-f', 'lavfi', '-i', 'sine=f=500:d=6', '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpegts', path.join(dir, 'live.ts')]);
  // H.264 with a keyframe only every 6 s, joined a third of the way in: the stream's set-up only arrives with the next keyframe
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=d=12:s=640x360:r=30', '-f', 'lavfi', '-i', 'sine=d=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '3M', '-g', '180', '-keyint_min', '180', '-sc_threshold', '0', '-c:a', 'aac', '-f', 'mpegts', path.join(dir, 'full.ts')]);
  if (fs.existsSync(path.join(dir, 'full.ts'))) { const b = fs.readFileSync(path.join(dir, 'full.ts')); fs.writeFileSync(path.join(dir, 'midgop.ts'), b.subarray(Math.floor(b.length / 3 / 188) * 188)); }
  // HLS for the ordinary channels: 2 s segments of an H.264 clip (the special channels 115-120 have none and use .ts)
  fs.mkdirSync(path.join(dir, 'hls'));
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=d=30:s=320x180:r=25', '-f', 'lavfi', '-i', 'sine=f=400:d=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-c:a', 'aac',
    '-f', 'segment', '-segment_time', '2', '-segment_format', 'mpegts', path.join(dir, 'hls', 's%03d.ts')]);
  const mock = spawn('node', [path.join(__dirname, 'devmock.js'), '7991'], { env: { ...process.env, MOCK_VIDEO_DIR: dir, MOCK_EPG_NONE: '120' }, stdio: 'ignore' });
  process.env.STREAMSNAP_LIVE_DEADLINE = '4000';
  t.after(() => mock.kill());
  await new Promise((r) => setTimeout(r, 700));

  process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-home-'));
  const { createServer } = require('../src/server');
  const port = 7992, app = createServer(port);
  await new Promise((r) => app.listen(port, '127.0.0.1', r));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${port}`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

  assert.deepEqual(await (await fetch(base + '/api/live/browse')).json(), { configured: false });
  assert.equal((await post('/api/live/test', { url: '127.0.0.1:7991', user: 'u', pass: 'wrong' })).status, 400);
  const ok = await (await post('/api/live/test', { url: '127.0.0.1:7991', user: 'u', pass: 'p' })).json();
  assert.equal(ok.status, 'Active'); assert.equal(ok.maxConnections, 2);

  const cfg = await (await post('/api/config', { xtreamUrl: '127.0.0.1:7991', xtreamUser: 'u', xtreamPass: 'p' })).json();
  assert.equal(cfg.xtreamPass, undefined); assert.equal(cfg.hasXtreamPass, true);   // the password never leaves the server
  await post('/api/config', { xtreamPass: '' });                                    // blank keeps it
  assert.equal((await (await fetch(base + '/api/config')).json()).hasXtreamPass, true);

  const b = await (await fetch(base + '/api/live/browse')).json();
  assert.equal(b.channels.length, 22);assert.deepEqual(b.categories.map((c) => c.name), ['US| NEWS NETWORK', 'US| SPORTS NETWORK', 'UK| MOVIES', 'WORLD LIVE SPORTS']);
  assert.deepEqual((await (await post('/api/live/hide', { ids: ['4', 'x'], hide: true })).json()).hidden, ['4']);
  assert.deepEqual((await (await fetch(base + '/api/live/browse')).json()).hidden, ['4']);
  assert.deepEqual((await (await post('/api/live/hide', { ids: ['4'], hide: false })).json()).hidden, []);
  const epg = await (await fetch(base + '/api/live/epg?ids=101,102')).json();
  assert.equal(epg[101][0].title, 'Morning Show 101'); assert.equal(epg[102].length, 3);
  assert.ok(epg[101][0].start < Date.now() && epg[101][0].end > Date.now(), 'first programme is on now');
  // a Lineup row asks with all its copies: the first copy (120) has no listings at its provider, the next one (121) answers for the row
  const row = await (await fetch(base + '/api/live/epg?ids=120~121,101')).json();
  assert.equal(row[120][0].title, 'Morning Show 121');
  assert.equal(row[101][0].title, 'Morning Show 101');
  const esp = b.lineup.find((r) => r.name === 'ESPN');
  assert.match(esp.logo, /^https:\/\/raw\.githubusercontent\.com\/tv-logo\/tv-logos\/[0-9a-f]{40}\/countries\/united-states\/espn-us\.png$/);

  assert.deepEqual((await (await post('/api/live/favorite', { id: 103 })).json()).favorites, [103]);
  assert.deepEqual((await (await post('/api/live/favorite', { id: 103 })).json()).favorites, []);

  // a channel the provider offers as HLS is fetched that way (segments, through the token redirect), and plays
  const viaHls = await fetch(base + '/api/live/stream/102');
  assert.equal(viaHls.status, 200);
  { let n = 0; for await (const c of viaHls.body) { n += c.length; if (n > 100000) break; } }
  assert.equal(require('../src/lib/live')._hlsState.worked, true, 'played over HLS');

  // a channel whose HLS segments never come: the same request goes on to the .ts stream
  const viaTs = await fetch(base + '/api/live/stream/112');
  assert.equal(viaTs.status, 200, 'played, over the continuous stream');
  await viaTs.body.cancel();
  // the connection closes while the app is still finding out what's in the stream (a slow computer): it plays what came, then ends
  { const cq = require('../src/lib/chanquality'), analyze = cq.analyze; cq.analyze = async (b) => { await new Promise((r) => setTimeout(r, 2500)); return analyze(b); };
    require('../src/lib/live').probes.clear();
    const slow = await fetch(base + '/api/live/stream/112', { signal: AbortSignal.timeout(15000) }).finally(() => { cq.analyze = analyze; });
    assert.equal(slow.status, 200); assert.ok((await slow.arrayBuffer()).byteLength > 100000); }

  // HLS that plays but keeps dropping out: two connections in three minutes that each lasted 5-90 s send the channel's next
  // connection to the continuous stream. Ones over within a few seconds (the player turning down a picture it can't decode, or
  // someone flipping past) don't count: the 102 connection above was one, and so is this one.
  const hlsState = require('../src/lib/live')._hlsState, noteHlsEnd = require('../src/lib/live')._noteHlsEnd;
  const again = await fetch(base + '/api/live/stream/102');
  assert.equal(again.status, 200);
  { let n = 0; for await (const c of again.body) { n += c.length; if (n > 100000) break; } }
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!hlsState.bad.has('102'), 'quick ends are not drop-outs');
  noteHlsEnd('102', 11000);
  assert.ok(!hlsState.bad.has('102'), 'one drop-out is not enough');
  noteHlsEnd('102', 12000);
  assert.ok(hlsState.bad.has('102'), 'two drop-outs: .ts next time');
  hlsState.bad.delete('102');

  // a channel that isn't live fails with a clear message instead of buffering forever
  const gone = await fetch(base + '/api/live/stream/116');
  assert.equal(gone.status, 502); assert.match((await gone.json()).error, /isn't available/);
  const quiet = await fetch(base + '/api/live/stream/115');         // connects but never sends data
  assert.equal(quiet.status, 504); const said = await quiet.json();
  assert.match(said.error, /isn't broadcasting/); assert.deepEqual([said.kind, said.channel], ['off', 115]);

  // a provider that refuses at first (still counting an earlier connection) is tried again by itself, and the channel plays
  const t0 = Date.now();
  const busy = await fetch(base + '/api/live/stream/119');
  assert.equal(busy.status, 200, 'played after the provider refused twice');
  assert.ok(Date.now() - t0 >= 4000, 'with a pause between attempts');
  await busy.body.cancel();
  const cq = require('../src/lib/chanquality');
  assert.ok(cq.failedRecently(115), 'a channel that didn\'t play is remembered (the game card puts it last)');
  assert.ok(!cq.failedRecently(119), 'one that played is not');

  // a channel joined between keyframes still plays: ffmpeg waits for the picture set-up instead of giving up
  if (fs.existsSync(path.join(dir, 'midgop.ts'))) {
    const mid = await fetch(base + '/api/live/stream/120');
    assert.equal(mid.status, 200, 'joined mid-GOP: played');
    const parts = []; let got = 0;
    for await (const c of mid.body) { parts.push(c); got += c.length; if (got > 200000) break; }
    global.window = global.window || {};
    const { LiveFeed } = require('../public/msefeed.js');
    assert.match(String(LiveFeed.mimeOf(new Uint8Array(Buffer.concat(parts)))), /avc1\.\w{6},opus/, 'with a stream header the player accepts');
  }

  // a provider that sends too slowly is reported as the provider's problem, never ours
  const slow = await fetch(base + '/api/live/stream/117');
  const reader = slow.body.getReader(); let got = 0; const until = Date.now() + 9500;
  while (Date.now() < until) { const r = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ timeout: true }), 1500))]); if (r.done) break; if (r.value) got += r.value.length; }
  const h = await (await fetch(base + '/api/health?key=live:117')).json();
  await reader.cancel().catch(() => {});
  assert.equal(h.active, true);
  assert.equal(h.verdict, 'provider', JSON.stringify(h));
  assert.match(h.text, /provider/);
  assert.ok(h.speed < 0.97, `speed ${h.speed}`);
  assert.equal((await (await fetch(base + '/api/health?key=live:nope')).json()).active, false);

  // the stream: MPEG-2/MP2 in, browser-playable fragmented MP4 (H.264 + Opus) out
  const res = await fetch(base + '/api/live/stream/101');
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  const chunks = []; let size = 0;
  for await (const c of res.body) { chunks.push(c); size += c.length; if (size > 150000) break; }
  const out = path.join(dir, 'out.mp4'); fs.writeFileSync(out, Buffer.concat(chunks));
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out]).stdout.toString();
  assert.match(probe, /h264/); assert.match(probe, /opus/);
});

test('live ffmpeg arguments: heavy video is capped and lightened, audio is locked and offset', () => {
  const { ffmpegArgs } = require('../src/lib/live');
  const flat = (a) => a.join(' ');
  const hevc4k = flat(ffmpegArgs('http://x/1.ts', { video: 'hevc', audio: 'ac3', interlaced: false, height: 2160 }));
  assert.match(hevc4k, /libx264 -preset ultrafast/); assert.match(hevc4k, /scale=-2:'min\(1080,ih\)'/); assert.match(hevc4k, /aresample=async=1000/);
  assert.match(flat(ffmpegArgs('http://x/1.ts', { video: 'mpeg2video', audio: 'mp2', interlaced: true, height: 576 })), /yadif=0:-1:1/);
  const h264 = flat(ffmpegArgs('http://x/1.ts', { video: 'h264', audio: 'aac', height: 1080 }));
  assert.match(h264, /-c:v copy/); assert.doesNotMatch(h264, /scale=/);
  assert.match(flat(ffmpegArgs('http://x/1.ts', { video: 'h264', audio: 'aac', height: 1080 }, 300)), /adelay=300:all=1/);
  assert.match(flat(ffmpegArgs('http://x/1.ts', { video: 'h264', audio: 'aac', height: 1080 }, -250)), /atrim=start=0\.250,asetpts=PTS-STARTPTS/);
  assert.match(flat(ffmpegArgs('http://x/1.ts', { video: 'h264', audio: 'opus', height: 1080 })), /-c:a copy/);
});

test('live: a 60 fps channel is converted to 30 when asked, a 30 fps one still copied', () => {
  const { ffmpegArgs } = require('../src/lib/live');
  const flat = (a) => a.join(' ');
  const sixty = flat(ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 1080, fps: 60 }, 0, 1080, 'cpu', 30));
  assert.match(sixty, /fps=30/); assert.doesNotMatch(sixty, /-c:v copy/);
  assert.match(flat(ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 1080, fps: 50 }, 0, 1080, 'nvenc', 30)), /fps=25.*h264_nvenc/);
  assert.match(flat(ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 1080, fps: 30 }, 0, 1080, 'cpu', 30)), /-c:v copy/);
  assert.match(flat(ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 1080, fps: 60 })), /-c:v copy/);
});

test('live: a conversion keeps to a few threads (segments arrive in bursts)', () => {
  const { ffmpegArgs } = require('../src/lib/live');
  const a = ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 1080, fps: 60 }, 0, 1080, 'cpu', 30);
  const t = a.indexOf('-threads');
  assert.ok(t > 0 && t < a.indexOf('-i') && +a[t + 1] >= 2 && +a[t + 1] <= 4, 'decoder threads capped');
  assert.ok(a.lastIndexOf('-threads') > a.indexOf('libx264'), 'encoder threads capped');
  assert.ok(!ffmpegArgs('pipe:0', { video: 'h264', audio: 'aac', height: 1080, fps: 30 }, 0, 1080, 'cpu', 30).includes('-threads'), 'a copied channel untouched');
});
