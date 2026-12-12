'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { browse, settings, liveSource } = require('../mobile/catalog');
const { monitor, retryDelay } = require('../mobile/recovery');

test('native Live TV uses the provider directly and preserves special characters', async t => {
  const cfg = settings({ base: 'tv.example:8443/player_api.php', user: 'viewer', pass: 'a/b+c' });
  assert.throws(() => settings({ ...cfg, base: 'http://tv.example' }), /HTTPS/);
  t.mock.method(global, 'fetch', async url => {
    const query = new URL(url).searchParams;
    assert.equal(query.get('password'), cfg.pass);
    assert.equal(query.get('action'), 'get_live_streams');
    return Response.json([{ stream_id: 8, num: 2 }, { stream_id: 4, num: 1 }, { stream_id: 'broken' }]);
  });
  assert.deepEqual((await browse(cfg, { kind: 'live' })).map(c => c.id), [4, 8]);
  assert.equal(liveSource(cfg, 8).uri, 'https://tv.example:8443/live/viewer/a%2Fb%2Bc/8.m3u8');
  assert.equal(liveSource(cfg, 8, true).contentType, 'progressive');
});

test('native movie and series sources use the desktop parser and quality rules', async t => {
  t.mock.method(global, 'fetch', async url => {
    assert.match(url, /\/stream\/series\/tt123:2:1.json$/);
    return Response.json({ streams: [
      { name: '[RD+] 720p', title: 'video.h264.mp4', url: 'https://media.example/1' },
      { name: '[RD+] 1080p', title: 'show.aac.mp4', url: 'https://media.example/2' },
      { name: '4k', title: 'uncached.mp4', url: 'https://media.example/3' },
    ] });
  });
  const rows = await browse(settings({ realDebridKey: 'fixture' }), { kind: 'sources', type: 'series', id: 'tt123:2:1' });
  assert.deepEqual(rows.map(r => r.source.uri), ['https://media.example/2', 'https://media.example/1']);
});

test('mobile playback tolerates segment bursts, detects a freeze and bounds retries', () => {
  const check = monitor(0);
  for (let i = 0; i <= 36000; i++) {
    const result = check(i * 1000, i);
    assert.equal(result, i < 61 ? 'waiting' : 'stable');
  }
  assert.equal(check(36029000, 36000), 'stable');
  assert.equal(check(36030000, 36000), 'retry');
  assert.deepEqual([0, 1, 2, 3, 4].map(retryDelay), [1500, 3000, 6000, 12000, null]);
});

test('phone programme guide removes expired listings and decodes UTF-8 titles', async t => {
  const { guide } = require('../mobile/catalog');
  t.mock.method(global, 'fetch', async () => Response.json({ epg_listings: [
    { title: 'Next show', start_timestamp: 100, stop_timestamp: 200 },
    { title: Buffer.from('Música').toString('base64'), start_timestamp: 50, stop_timestamp: 100 },
    { title: 'Expired', start_timestamp: 10, stop_timestamp: 45 },
  ] }));
  const rows = await guide(settings({ base: 'tv.example', user: 'test', pass: 'fixture' }), 8, undefined, 65000);
  assert.deepEqual(rows.map(r => r.title), ['Música', 'Next show']);
});

test('HTTP requires explicit per-provider consent and keeps the supplied scheme after restart', async t => {
  const primary = { base: 'http://tv.example', user: 'viewer', pass: 'a/b+c' };
  const backup = { ...primary, base: 'http://backup.example:8080' };
  assert.throws(() => settings(primary), /Primary provider.*Allow HTTP/);
  assert.throws(() => settings({ ...primary, allowHttp: true, backup }), /Second provider.*Allow HTTP/);
  const cfg = settings({ ...primary, allowHttp: true, backup: { ...backup, allowHttp: true } });
  assert.deepEqual(settings(JSON.parse(JSON.stringify(cfg))), cfg);
  assert.equal(liveSource(cfg, 7).uri, 'http://tv.example/live/viewer/a%2Fb%2Bc/7.m3u8');
  assert.equal(liveSource(cfg.backup, 8, true).uri, 'http://backup.example:8080/live/viewer/a%2Fb%2Bc/8.ts');

  const calls = [];
  t.mock.method(global, 'fetch', async url => {
    const u = new URL(url);
    calls.push(u.origin + u.pathname);
    assert.equal(u.searchParams.get('password'), 'a/b+c');
    return Response.json([{ stream_id: 7 }]);
  });
  assert.throws(() => liveSource(primary, 7), /Allow HTTP/);
  await assert.rejects(browse(primary, { kind: 'live' }), /Allow HTTP/);
  assert.equal(calls.length, 0);
  await browse(cfg, { kind: 'live' });
  assert.deepEqual(calls, ['http://tv.example/player_api.php']);
});

test('HTTPS remains the default and validation errors never echo a pasted login', () => {
  const input = { user: 'viewer', pass: 'fixture', allowHttp: true };
  const cfg = settings({ ...input, base: 'stream.example:8443' });
  assert.equal(cfg.base, 'https://stream.example:8443');
  assert.equal(cfg.allowHttp, false);
  assert.equal(settings({ ...input, base: 'https://stream.example' }).allowHttp, false);
  for (const base of ['http://viewer:fixture@stream.example', 'http://stream.example?password=fixture',
    'ftp://stream.example', 'http://stream.example:99999']) {
    assert.throws(() => settings({ ...input, base }), e => !/viewer|fixture|stream\.example/.test(e.message));
  }
});
