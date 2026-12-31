'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { browse, settings, liveSource } = require('../mobile/catalog');
const { buffering, fallback } = require('../mobile/recovery');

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

test('mobile films: a source that never starts, and one that dries up, are given up on in time', () => {
  const slow = buffering(0);
  assert.equal(slow(44000, true, false), null);
  assert.equal(slow(45000, true, false), 'It did not start');
  const check = buffering(0);
  assert.equal(check(2000, false, true), null);
  assert.equal(check(3000, true, false), null);
  assert.equal(check(42000, true, false), null, 'a film that played gets 40 seconds to refill');
  assert.equal(check(42500, false, true), null, 'recovering resets the clock');
  assert.equal(check(43000, true, false), null);
  assert.equal(check(82000, true, false), null);
  assert.equal(check(83000, true, false), 'Buffering for 40 seconds');
});

test('mobile on-demand moves to the next source when one will not start, and resumes one that played', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
  assert.deepEqual(fallback(rows, rows[0], { tried: 0 }), { action: 'next', row: rows[1] });
  assert.deepEqual(fallback(rows, rows[0], { tried: 0, played: true }), { action: 'resume' });
  assert.deepEqual(fallback(rows, rows[0], { tried: 0, played: true, resumed: true }), { action: 'next', row: rows[1] });
  assert.deepEqual(fallback(rows, rows[2], { tried: 0 }), { action: 'stop' });
  assert.deepEqual(fallback(rows, rows[1], { tried: 3 }), { action: 'stop' });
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
  assert.throws(() => settings(primary), /Provider 1.*Allow HTTP/);
  assert.throws(() => settings({ ...primary, allowHttp: true, backup }), /Provider 2.*Allow HTTP/);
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

test('mobile: Android ranking plays HEVC natively, keeps DTS/TrueHD and Dolby Vision-only files last', () => {
  const { selectStreams } = require('../src/lib/select');
  const { parseStream } = require('../src/lib/stream-options');
  const mk = (title) => parseStream({ name: 'Torrentio\n1080p [RD+]', title: `${title}\n👤 50 💾 4 GB ⚙️ X`, url: 'https://x.example/' + encodeURIComponent(title) });
  const files = ['Show.S01E01.1080p.WEB-DL.DTS-HD.MA.5.1.x265-A.mkv', 'Show.S01E01.1080p.WEB-DL.DV.x265.DDP5.1-B.mkv',
    'Show.S01E01.1080p.WEB-DL.DV.HDR10.x265.DDP5.1-C.mkv', 'Show.S01E01.1080p.WEB-DL.x265.10bit.AAC-D.mkv'].map(mk);
  assert.equal(files[1].dv, true); assert.equal(files[1].hdr10, false); assert.equal(files[2].hdr10, true);
  const rules = { nativeLanguage: 'en', includeMultiAudio: true, assumeUntaggedNative: true, hdrPolicy: 'allow', resolutions: ['1080p'] };
  const pick = selectStreams(files, rules, { ffmpeg: false, device: 'android' }).picks[0];
  const order = [pick.stream, ...pick.alternatives].map((s) => s.filename.slice(-5, -4));
  assert.deepEqual(order.slice(-2).sort(), ['A', 'B'], `DTS and DV-only last: ${order}`);
  assert.equal(order[0], 'D', 'HEVC 10-bit with AAC plays as it is on a phone');
});

test('mobile subtitles: same fingerprint as desktop, SRT/VTT parsing, legacy encodings, timing offset', async t => {
  const subs = require('../mobile/subtitles');
  const desk = require('../src/lib/subtitles');
  const head = Buffer.alloc(65536), tail = Buffer.alloc(65536);
  for (let i = 0; i < head.length; i++) { head[i] = (i * 31) & 255; tail[i] = (i * 7 + 3) & 255; }
  assert.equal(subs.hashOf(9e9, new Uint8Array(head), new Uint8Array(tail)), desk.hashOf(9e9, head, tail));
  const srt = '1\r\n00:00:01,000 --> 00:00:03,500\r\n<i>Hello</i> {\\an8}there\r\n\r\n2\r\n00:00:03,000 --> 00:00:05,000\r\nSecond &amp; line\r\n';
  const cues = subs.parse(srt);
  assert.deepEqual(cues, [{ start: 1, end: 3.5, text: 'Hello there' }, { start: 3, end: 5, text: 'Second & line' }]);
  assert.equal(subs.at(cues, 3.2), 'Hello there\nSecond & line');
  assert.equal(subs.at(cues, 0.5), '');
  assert.equal(subs.at(cues, 2.6, 1.5), 'Hello there', 'delay moves lines later');
  assert.equal(subs.at(cues, 1.2, 1.5), '');
  assert.equal(subs.parse('WEBVTT\n\n00:01.000 --> 00:02.000 align:start\nVTT line')[0].start, 1);
  assert.equal(subs.decode(new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x6f, 0x6b, 0x94])), 'Café “ok”');
  assert.equal(subs.decode(new Uint8Array(Buffer.from('﻿Música ✓'))), 'Música ✓');
  // Search: file fingerprint first, then title-only when the host refuses ranges.
  const seen = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    seen.push(String(url));
    if (String(url).startsWith('https://media.example')) return new Response('no', { status: 200 });
    return Response.json({ subtitles: [
      { id: 'a', url: 'https://subs.example/a.srt', lang: 'eng' },
      { id: 'b', url: 'https://subs.example/b.srt', lang: 'eng', m: 'h' },
      { id: 'c', url: 'https://subs.example/c.srt', lang: 'spa' },
      { id: 'd', url: 'http://subs.example/d.srt', lang: 'eng' },
    ] });
  });
  const found = await subs.search({ type: 'series', id: 'tt1:2:3', lang: 'en', source: { uri: 'https://media.example/f.mkv' }, filename: 'Show.S02E03.mkv' });
  assert.deepEqual(found.map(s => [s.id, s.match]), [['b', 'file'], ['a', 'title']]);
  assert.equal(seen.at(-1), 'https://opensubtitles-v3.strem.io/subtitles/series/tt1:2:3/filename=Show.S02E03.mkv.json');
});

test('mobile Home: resume what is unfinished, offer the next episode, flag new episodes in My list', () => {
  const { home } = require('../mobile/home-model');
  const { progress } = require('../mobile/model');
  const show = { id: 'tt9', type: 'series', name: 'Show', logo: '' };
  const film = { id: 'tt5', type: 'movie', name: 'Film', logo: '' };
  const ep = (season, episode, released, upcoming = false) => ({ id: 'tt9:' + season + ':' + episode, season, episode, name: 'E' + episode, released, upcoming });
  const now = Date.parse('2026-12-12T00:00:00Z');
  const episodes = [ep(1, 1, '2026-01-01'), ep(1, 2, '2026-01-08'), ep(1, 3, '2026-12-05'), ep(1, 4, '2027-01-01', true)];
  let history = progress([], show, episodes[0], 0, 0, true);
  history = progress(history, film, null, 1200, 6000);
  history = progress(history, show, episodes[1], 0, 0, true);
  const data = { history, saved: [show], dismissed: [] };
  assert.deepEqual(home.seriesToCheck(data).map(t => t.id), ['tt9', 'tt5']);
  const info = new Map([['tt9', { episodes, background: 'https://img.example/b.jpg' }]]);
  const { cont, saved, hero } = home.rows(data, info, now);
  assert.deepEqual(cont.map(c => [c.key, !!c.next, c.note]), [['tt9:1:3', true, 'Next up: season 1, episode 3'], ['tt5', false, '80 min left']]);
  assert.equal(cont[0].title.episodes.length, 4);
  assert.equal(saved[0].fresh, true);
  assert.equal(hero.label, 'Up next');
  // Dismissed, or nothing released after the last one watched: no up-next card.
  assert.equal(home.rows({ ...data, dismissed: ['tt9:1:3'] }, info, now).cont.length, 1);
  const caught = progress(history, show, episodes[2], 0, 0, true);
  const after = home.rows({ ...data, history: caught }, info, now);
  assert.deepEqual(after.cont.map(c => c.key), ['tt5']);
  assert.equal(after.saved[0].fresh, undefined, 'watched: not new');
});

test('mobile cast photos and franchises come from TMDB with a key, nothing without', async t => {
  const { cast, collection } = require('../mobile/catalog');
  assert.equal(await cast(settings({}), 'tt1'), null);
  const seen = [];
  t.mock.method(global, 'fetch', async url => {
    seen.push(new URL(url).pathname);
    if (/\/find\//.test(url)) return Response.json({ movie_results: [{ id: 5 }] });
    if (/\/movie\/5\/credits/.test(url)) return Response.json({ cast: [{ name: 'Jane Doe', character: 'Hero', profile_path: '/j.jpg' }] });
    if (/\/movie\/5$|\/movie\/5\?/.test(url)) return Response.json({ belongs_to_collection: null });
    return new Response('{}', { status: 404 });
  });
  const cfg = settings({ tmdbKey: 'k'.repeat(32) });
  assert.deepEqual(await cast(cfg, 'tt42'), [{ name: 'Jane Doe', character: 'Hero', photo: 'https://image.tmdb.org/t/p/w185/j.jpg' }]);
  assert.equal(await collection(cfg, 'tt42'), null);
  assert.ok(seen.every(p => p.startsWith('/3/')));
});

test('mobile Play picks the best source, or the release you were watching when resuming', () => {
  const { bestSource, progress } = require('../mobile/model');
  const rows = [{ id: 'a', subtitle: 'Film.2160p.mkv' }, { id: 'b', subtitle: 'Film.1080p.mkv' }];
  assert.equal(bestSource([], 'x'), null);
  assert.equal(bestSource(rows).id, 'a');
  assert.equal(bestSource(rows, 'Film.1080p.mkv').id, 'b');
  assert.equal(bestSource(rows, 'Gone.mkv').id, 'a', 'that release is no longer offered');
  // mobile data: 720p at most, the smallest there is when nothing is that small, and a release that fits
  const all = [['2160p-0', 'F.2160p.mkv'], ['1080p-0', 'F.1080p.mkv'], ['720p-0', 'F.720p.mkv'], ['720p-1', 'F.720p.B.mkv'], ['480p-0', 'F.480p.mkv']].map(([id, subtitle]) => ({ id, subtitle }));
  assert.equal(bestSource(all, null, '720p').id, '720p-0');
  assert.equal(bestSource(all, 'F.2160p.mkv', '720p').id, '720p-0');
  assert.equal(bestSource(all, 'F.720p.B.mkv', '720p').id, '720p-1');
  assert.equal(bestSource(all.slice(0, 2), null, '720p').id, '1080p-0');
  assert.equal(bestSource(all, 'F.2160p.mkv').id, '2160p-0');
  const film = { id: 'tt5', type: 'movie', name: 'Film', logo: '' };
  const h = progress([], film, null, 600, 6000, false, 'Film.1080p.mkv');
  assert.equal(h[0].release, 'Film.1080p.mkv');
  assert.equal(progress(h, film, null, 0, 0, true)[0].release, undefined, 'finished: start fresh next time');
});

test('mobile Torrentio config URL: stremio:// links work, HTTP is refused, the debrid key is added when missing', async t => {
  const { canStream } = require('../mobile/catalog');
  const url = 'stremio://torrentio.strem.fun/providers=yts,eztv|sort=qualitysize/manifest.json';
  const cfg = settings({ torrentioUrl: url });
  assert.equal(cfg.torrentioUrl, 'https://torrentio.strem.fun/providers=yts,eztv|sort=qualitysize/manifest.json');
  assert.equal(canStream(cfg), true);
  assert.equal(canStream(settings({})), false);
  assert.throws(() => settings({ torrentioUrl: 'http://torrentio.strem.fun/manifest.json' }), /https:\/\//);
  const seen = [];
  let answer = { streams: [{ name: '[AD+] 1080p', title: 'Film.1080p.mkv', url: 'https://media.example/a' }] };
  t.mock.method(global, 'fetch', async u => { seen.push(String(u)); return Response.json(answer); });
  const own = settings({ torrentioUrl: 'https://torrentio.strem.fun/sort=size|alldebrid=abc/manifest.json' });
  assert.equal((await browse(own, { kind: 'sources', type: 'movie', id: 'tt1' })).length, 1);
  assert.equal(seen.at(-1), 'https://torrentio.strem.fun/sort=size|alldebrid=abc/stream/movie/tt1.json');
  await browse(settings({ ...cfg, realDebridKey: 'KEY' }), { kind: 'sources', type: 'movie', id: 'tt1' });
  assert.equal(seen.at(-1), 'https://torrentio.strem.fun/providers=yts,eztv|sort=qualitysize|realdebrid=KEY/stream/movie/tt1.json');
  // No debrid service anywhere: torrents only, which cannot play here.
  answer = { streams: [{ name: 'Torrentio 1080p', title: 'Film.1080p.mkv', infoHash: 'abc' }] };
  await assert.rejects(browse(cfg, { kind: 'sources', type: 'movie', id: 'tt1' }), /no debrid service/);
});

test('mobile anime: a season\'s end leads to the next one, on Home, in the list and in what follows; records stay under their own season', async t => {
  const { home } = require('../mobile/home-model');
  const { progress, shown, once } = require('../mobile/model');
  const { browse, learn, showOf } = require('../mobile/catalog');
  const asked = [], DAY = 86400000, out = n => new Date(Date.now() + n * DAY).toISOString();
  const entry = (n, x = {}) => ({ id: 'kitsu:' + n, type: 'series', animeType: 'TV', imdb_id: 'tt60', name: 'Mage Season ' + (n - 60), releaseInfo: String(1960 + n), links: [], videos: [1, 2].map(e => ({ id: `kitsu:${n}:${e}`, title: 'E' + e, episode: e, released: out(-90) })), ...x });
  const film = entry(65, { type: 'movie', animeType: 'movie', imdb_id: 'tt65', name: 'Mage: The Film', videos: [{ id: 'kitsu:65' }] });
  t.mock.method(global, 'fetch', async url => {
    asked.push(String(url).replace(/.*strem\.fun/, ''));
    if (/kitsu-anime-trending\.json/.test(url)) return Response.json({ metas: [entry(62), film, entry(61)] });
    if (/kitsu-anime-popular\.json/.test(url)) return Response.json({ metas: [entry(62)] });
    if (/\/meta\/series\/tt60\.json/.test(url)) return Response.json({ meta: { id: 'tt60', name: 'Mage', poster: 'https://img.example/m.jpg', releaseInfo: '2021–', videos: [[1, 61], [2, 62]].flatMap(([season, n]) => [1, 2, 3].slice(0, n === 62 ? 3 : 2).map(e => ({ season, episode: e, kitsu_id: String(n), kitsuEpisode: e, name: `S${season} E${e}`, released: out(e === 3 ? 5 : -90) }))) } });
    const m = /\/meta\/anime\/kitsu:(\d+)\.json/.exec(url); if (m) return Response.json({ meta: +m[1] === 65 ? film : entry(+m[1]) });
    return new Response('{}', { status: 404 });
  });
  // the list: one title for both seasons, the film beside it
  const list = await browse({}, { kind: 'anime' });
  assert.deepEqual(list.map(m => [m.id, m.name, m.type]), [['kitsu:61', 'Mage', 'series'], ['kitsu:65', 'Mage: The Film', 'movie']]);
  assert.equal(list.next, 1000); assert.match(list[0].subtitle, /2 seasons/);
  const more = await browse({}, { kind: 'anime', skip: 1000 }); assert.deepEqual([more.map(m => m.id), more.next], [['kitsu:61'], 1001]);   // (trending is one page: what's popular follows)
  // the page: every episode, whichever season it was opened from
  const page = await browse({}, { id: 'kitsu:62', type: 'series', anime: true, kind: 'details' });
  assert.deepEqual([page.id, page.name], ['kitsu:61', 'Mage']);
  assert.deepEqual(page.episodes.map(e => [e.id, e.season, e.episode, e.upcoming]), [['kitsu:61:1', 1, 1, false], ['kitsu:61:2', 1, 2, false], ['kitsu:62:1', 2, 1, false], ['kitsu:62:2', 2, 2, false], ['kitsu:62:3', 2, 3, true]]);
  assert.equal((await browse({}, { id: 'kitsu:65', type: 'movie', anime: true, kind: 'details' })).type, 'movie');
  // history: kept under the season, shown as the show
  const info = new Map([['kitsu:61', page]]), now = Date.now(), rows = history => home.rows({ history, saved: [{ id: 'kitsu:62', type: 'series', anime: true, name: 'Mage Season 2' }, { id: 'kitsu:61', type: 'series', anime: true, name: 'Mage' }], dismissed: [] }, info, now, showOf);
  let history = progress([], page, page.episodes[1], 0, 0, true); assert.equal(history[0].id, 'kitsu:61');
  assert.deepEqual(rows(history).cont.map(c => [c.id, c.name, c.key, c.note]), [['kitsu:61', 'Mage', 'kitsu:62:1', 'Next up: season 2, episode 1']]);
  history = progress(history, page, page.episodes[2], 300, 1400); assert.equal(history[0].id, 'kitsu:62');
  assert.deepEqual(rows(history).cont.map(c => [c.id, c.note]), [['kitsu:61', 'Season 2, episode 1, 18 min left']]);
  history = progress(history, page, page.episodes[3], 0, 0, true);
  assert.deepEqual([rows(history).cont, rows(history).saved.map(m => m.name)], [[], ['Mage']]);   // caught up; two seasons saved: the show once
  assert.deepEqual(home.seriesToCheck({ history, saved: [] }, showOf).map(m => m.id), ['kitsu:61']);
  // a record of an older version, with its season counted as the first
  const old = { id: 'kitsu:62', key: 'kitsu:62:2', type: 'series', anime: true, name: 'Mage Season 2', episode: { id: 'kitsu:62:2', season: 1, episode: 2 } };
  assert.deepEqual([shown(old, showOf).name, shown(old, showOf).episode.season, shown(old, () => null)], ['Mage', 2, old]); assert.equal(once([shown(old, showOf), { id: 'kitsu:61' }]).length, 1);
  asked.length = 0; await learn(['kitsu:61', 'kitsu:62', 'tt1']); assert.deepEqual(asked, []);   // (known already)
});
