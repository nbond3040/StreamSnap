'use strict';
// One anime, one show: seasons that are separate titles in the catalog, joined (public/animeshow.js, src/lib/animeshows.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'ss-show-'));
const AnimeShow = require('../public/animeshow');
const { connect } = require('../src/lib/animeshows');
const { continueList, nextEpisode, newEpisodeCount } = require('../src/server');
const syncdoc = require('../src/lib/syncdoc');

const DAY = 86400000, day = (n) => new Date(Date.now() + n * DAY).toISOString();
const eps = (n, count, from = -900, more = {}) => Array.from({ length: count }, (_, i) => ({ id: `kitsu:${n}:${i + 1}`, title: `Title ${n}.${i + 1}`, season: 1, episode: i + 1, released: day(from + i * 7), ...more }));
const link = (what, n) => ({ category: 'Franchise', name: `${what}: x`, url: `stremio:///detail/series/kitsu:${n}` });
const entry = (n, name, tt, count, x = {}) => ({ id: `kitsu:${n}`, type: 'series', animeType: 'TV', name, ...(tt ? { imdb_id: tt } : {}), releaseInfo: String(2010 + n % 10), poster: `https://a/${n}.jpg`, videos: eps(n, count, x.from), links: [], ...x });
// season 3 is in two halves, each an entry; the OVA is season 0; season 5 is announced (no entry behind it)
const listing = (tt, name, seasons) => ({ id: tt, type: 'series', name, poster: `https://b/${tt}.jpg`, releaseInfo: '2013–', genres: ['Action'], videos: seasons.flatMap(([season, first, n, count, from = -900]) => Array.from({ length: count }, (_, i) => ({ id: `${tt}:${season}:${first + i}`, season, episode: first + i, name: `S${season} E${first + i}`, released: day(from + i * 7), overview: 'o', ...(n ? { kitsu_id: String(n), kitsuEpisode: i + 1 } : {}) }))) });
const titan = listing('tt1', 'Titan', [[0, 1, 90, 2], [1, 1, 11, 25], [2, 1, 12, 12], [3, 1, 13, 12], [3, 13, 14, 10], [5, 1, 0, 3, 200]]);

/** A catalog in memory; `asked` counts what it was asked for. */
function catalog(entries, wholes) {
  const asked = [], by = new Map(entries.map((e) => [e.id, e]));
  const shows = connect({ entry: async (id) => { asked.push(id); return by.get(id) || null; }, whole: async (tt) => { asked.push(tt); if (wholes[tt] instanceof Error) throw wholes[tt]; return wholes[tt] || null; } });
  shows._forget(); try { fs.unlinkSync(path.join(process.env.STREAMSNAP_HOME, 'anime-shows.json')); } catch { /* none */ }
  return { ...shows, asked };
}
const titanEntries = () => [entry(11, 'Titan', 'tt1', 25), entry(12, 'Titan Season 2', 'tt1', 12), entry(13, 'Titan Season 3', 'tt1', 12), entry(14, 'Titan Season 3 Part 2', 'tt1', 10), entry(90, 'Titan OVA', 'tt1', 2, { animeType: 'OVA' }), entry(95, 'Titan: The Film', 'tt95', 1, { type: 'movie', animeType: 'movie' })];
const numbers = (show) => show.videos.map((v) => `${v.season}x${v.episode}=${v.id.slice(6)}`);

test('whichever season is asked for, the whole show: real season numbers, halves of a season joined, announced seasons and OVAs left out', async () => {
  for (const id of ['kitsu:11', 'kitsu:14']) {
    const c = catalog(titanEntries(), { tt1: titan }), show = await c.load(id), n = numbers(show);
    assert.deepEqual([show.id, show.name, show.type, show.videos.length], ['kitsu:11', 'Titan', 'series', 59]);
    assert.deepEqual([n[24], n[25], n[48], n[49], n[58]], ['1x25=11:25', '2x1=12:1', '3x12=13:12', '3x13=14:1', '3x22=14:10']);
    assert.deepEqual([show.entries, show.extras], [['kitsu:11', 'kitsu:12', 'kitsu:13', 'kitsu:14'], ['kitsu:90']]);
    assert.equal(c.known('kitsu:12').id, 'kitsu:11'); assert.equal(c.known('kitsu:90'), null); assert.equal(c.known('kitsu:777'), undefined);
  }
});

test('a season that has just begun is found through its links, also past a film; one that comes later is known, and shown once it airs', async () => {
  const make = (from) => { const e = titanEntries(); e[3].links = [link('Sequel', 95)]; e[5].links = [link('Prequel', 14), link('Sequel', 15)]; return [...e, entry(15, 'Titan Final Season', null, 6, { from, links: [link('Prequel', 95)] })]; };
  for (const id of ['kitsu:15', 'kitsu:11']) { const c = catalog(make(-10), { tt1: titan }), show = await c.load(id); assert.deepEqual([show.id, numbers(show).slice(-7)], ['kitsu:11', ['3x22=14:10', '4x1=15:1', '4x2=15:2', '4x3=15:3', '4x4=15:4', '4x5=15:5', '4x6=15:6']]); }
  const c = catalog(make(120), { tt1: titan }), show = await c.load('kitsu:15');
  assert.deepEqual([show.id, show.videos.length, show.entries.includes('kitsu:15')], ['kitsu:11', 59, true]);   // announced: the show as it is so far
  // "Part 2" goes on where part 1 ended; a sequel with a listing of its own is another show
  const d = catalog([entry(21, 'Punch', 'tt2', 12, { links: [link('Sequel', 22)] }), entry(22, 'Punch Part 2', null, 3, { from: -20, links: [link('Prequel', 21), link('Sequel', 23)] }), entry(23, 'Punch Z', 'tt3', 5)], { tt2: listing('tt2', 'Punch', [[1, 1, 21, 12]]), tt3: listing('tt3', 'Punch Z', [[1, 1, 23, 5]]) });
  assert.deepEqual(numbers(await d.load('kitsu:21')).slice(-4), ['1x12=21:12', '1x13=22:1', '1x14=22:2', '1x15=22:3']); assert.equal((await d.load('kitsu:23')).id, 'kitsu:23');
  assert.deepEqual((await d.related('kitsu:21')).map((m) => [m.id, m.kind]), [['kitsu:23', 'show']]);
});

test('seasons nobody lists under an IMDb number are joined by their links alone; a film, an OVA and a single season stay as they are', async () => {
  const c = catalog([entry(31, 'New', null, 12, { links: [link('Sequel', 32)] }), entry(32, 'New Season 2', null, 4, { from: -20, links: [link('Prequel', 31)] }), entry(33, 'Alone', null, 12), ...titanEntries()], { tt1: titan });
  assert.deepEqual([(await c.load('kitsu:32')).id, numbers(await c.load('kitsu:32')).slice(11, 13)], ['kitsu:31', ['1x12=31:12', '2x1=32:1']]);
  for (const id of ['kitsu:33', 'kitsu:90', 'kitsu:95']) assert.equal(await c.load(id), null, id);
});

test('an endless show: episodes its listing doesn\'t have yet are added, the placeholders after them aren\'t', async () => {
  const own = entry(41, 'Endless', 'tt4', 10); own.videos = [...own.videos, { id: 'kitsu:41:11', title: 'A new one', episode: 11, released: day(-1) }, ...[12, 13, 14].map((n) => ({ id: `kitsu:41:${n}`, title: `Episode ${n}`, episode: n, released: day(-1) }))];
  const show = await catalog([own], { tt4: listing('tt4', 'Endless', [[1, 1, 41, 6]]) }).load('kitsu:41');
  assert.equal(show.videos.length, 11);
  const two = { ...listing('tt4', 'Endless', [[1, 1, 41, 6]]) }; two.videos.push(...[7, 8, 9, 10].map((n) => ({ season: 2, episode: n - 6, kitsu_id: '41', kitsuEpisode: n, name: `x${n}`, released: day(-900 + n * 7) })));
  assert.deepEqual(numbers(await catalog([own], { tt4: two }).load('kitsu:41')).slice(-3), ['2x3=41:9', '2x4=41:10', '2x5=41:11']);
});

test('what was learned is kept: lists ask once a show, and a show looked at today only for its listing again', async () => {
  const c = catalog(titanEntries(), { tt1: titan });
  await c.ensure(titanEntries().slice(0, 4).map((e) => ({ id: e.id, imdb: e.imdb_id, kind: e.animeType, type: 'series' })));
  assert.deepEqual(c.asked, ['tt1']);                        // four seasons in the list: one question
  await c.load('kitsu:12'); c.asked.length = 0;
  const later = connect({ entry: async (id) => { c.asked.push(id); return titanEntries().find((e) => e.id === id); }, whole: async (tt) => { c.asked.push(tt); return titan; } });   // (the few minutes are over)
  assert.equal((await later.load('kitsu:13')).videos.length, 59); assert.deepEqual(c.asked.sort(), ['kitsu:14', 'tt1']);
  c.asked.length = 0; await later.ensure(['kitsu:11', 'kitsu:90']); assert.deepEqual(c.asked, []);
  // the catalog can't be reached: an answer isn't made up, and nothing wrong is remembered
  const down = catalog(titanEntries(), { tt1: new Error('down') });
  await assert.rejects(down.load('kitsu:12')); await down.ensure(['kitsu:12']); assert.equal(down.known('kitsu:12'), undefined);
});

test('a list has every show once, where its first season stood; films stay, OVAs only go behind a show that\'s there', async () => {
  const item = (n, name, x = {}) => ({ id: `kitsu:${n}`, type: 'series', kind: 'TV', name, imdb: 'tt1', releaseInfo: String(2000 + n), poster: `p${n}`, ...x });
  const list = [item(14, 'Titan 3 Part 2'), item(33, 'Alone', { imdb: '' }), item(11, 'Titan'), item(90, 'Titan OVA', { kind: 'OVA' }), item(95, 'Titan: The Film', { type: 'movie', kind: 'movie', imdb: 'tt95' }), item(12, 'Titan 2')];
  // nobody looked yet: the IMDb number says which belong together, and the earliest stands for them
  assert.deepEqual(AnimeShow.fold(list).map((m) => m.id), ['kitsu:11', 'kitsu:33', 'kitsu:95']);
  const c = catalog(titanEntries(), { tt1: titan }); await c.load('kitsu:12');
  const known = AnimeShow.fold(list, c.known);
  assert.deepEqual(known.map((m) => [m.id, m.name, m.seasons]), [['kitsu:11', 'Titan', 3], ['kitsu:33', 'Alone', undefined], ['kitsu:95', 'Titan: The Film', undefined]]);
  assert.deepEqual([known[0].poster, known[0].cover], ['https://b/tt1.jpg', 'p11']);
  assert.deepEqual(AnimeShow.fold([item(90, 'OVA 1', { kind: 'OVA' }), item(91, 'OVA 2', { kind: 'special' })], c.known).map((m) => m.id), ['kitsu:90', 'kitsu:91']);
  assert.deepEqual(AnimeShow.fold([...known, item(13, 'Titan 3')], c.known).map((m) => m.id), ['kitsu:11', 'kitsu:33', 'kitsu:95']);   // (the next page has another season)
});

test('trending is one page, then comes what is popular; the other lists go on by themselves', () => {
  const { listAt, nextAt } = require('../src/lib/animeshows');
  assert.deepEqual([listAt('trending', 0), nextAt('trending', 0, 50)], [{ kind: 'trending', skip: 0 }, 1000]);
  assert.deepEqual([listAt('trending', 1000), nextAt('trending', 1000, 20)], [{ kind: 'popular', skip: 0 }, 1020]);
  assert.deepEqual([listAt('trending', 1020), nextAt('trending', 1020, 0)], [{ kind: 'popular', skip: 20 }, null]);
  assert.deepEqual([listAt('airing', 40), nextAt('airing', 40, 20)], [{ kind: 'airing', skip: 40 }, 60]);
});

test('a search has the shows first, then films, OVAs, and last what no film site lists', () => {
  const it = (id, kind, imdb, type = 'series') => ({ id: `kitsu:${id}`, kind, imdb, type });
  const list = [it(1, 'ONA', ''), it(2, 'movie', 'tt2', 'movie'), it(3, 'special', 'tt3'), it(4, 'TV', 'tt4'), it(5, 'movie', '', 'movie'), it(6, 'TV', ''), it(7, 'ONA', 'tt7')];
  assert.deepEqual(AnimeShow.ranked(list).map((m) => +m.id.slice(6)), [4, 6, 7, 2, 3, 1, 5]);
  assert.equal(AnimeShow.ranked(list, (id) => (id === 'kitsu:1' ? {} : undefined))[0].id, 'kitsu:1');   // (known to be a show)
});

test('Continue watching goes from one season to the next, and history from before is shown under the right season', async () => {
  const c = catalog(titanEntries(), { tt1: titan }), show = await c.load('kitsu:11'), meta = { videos: show.videos };
  const seen = (n, e, pos, hour, x = {}) => [`series:kitsu:${n}:${e}`, { pos, dur: 1400, at: hour, meta: { id: `kitsu:${n}`, type: 'series', name: `Titan Season ${n - 10}`, poster: 'old', videoId: `kitsu:${n}:${e}`, season: 1, episode: e, ...x } }];
  const list = (progress, watched = {}, pinned = []) => { const data = { progress: Object.fromEntries(progress), watched, pinned }; return continueList(data, (m) => nextEpisode(meta, m, data), c.known).map((x) => [x.id, x.name, x.season, x.episode, x.videoId, x.pos, !!x.upNext]); };
  assert.deepEqual(list([seen(11, 25, 1390, 1)]), [['kitsu:11', 'Titan', 2, 1, 'kitsu:12:1', 0, true]]);          // season 1 finished
  assert.deepEqual(list([seen(13, 12, 1390, 1)]), [['kitsu:11', 'Titan', 3, 13, 'kitsu:14:1', 0, true]]);         // half of season 3
  assert.deepEqual(list([seen(14, 4, 700, 2), seen(11, 3, 500, 1)]), [['kitsu:11', 'Titan', 3, 16, 'kitsu:14:4', 700, false]]);   // two of its seasons begun: the show once, where it was watched last
  assert.deepEqual(list([seen(11, 25, 1390, 1)], { 'series:kitsu:12:1': true }), [['kitsu:11', 'Titan', 2, 2, 'kitsu:12:2', 0, true]]);
  assert.deepEqual(list([seen(14, 10, 1390, 1)]), []);          // the last one there is
  assert.deepEqual(list([seen(12, 40, 1390, 1)]), [['kitsu:11', 'Titan', 3, 1, 'kitsu:13:1', 0, true]]);          // an episode the listing doesn't have: on from the season it was in
  assert.deepEqual(list([seen(12, 2, 700, 2)], {}, [{ id: 'kitsu:14', type: 'series', name: 'Titan Season 3 Part 2', at: 1 }, { id: 'kitsu:33', type: 'series', name: 'Alone', at: 1 }]).map((x) => x[1]), ['Titan', 'Alone']);
  // nobody knows the show (offline from the start): each entry as it was stored
  assert.equal(continueList({ progress: Object.fromEntries([seen(12, 2, 700, 1)]), watched: {}, pinned: [] }, () => null, () => undefined)[0].name, 'Titan Season 2');
  // new episodes: counted on across the seasons
  const data = { watched: Object.fromEntries([...Array(25)].map((_, i) => [`series:kitsu:11:${i + 1}`, true])) };
  assert.equal(newEpisodeCount(data, 'kitsu:11', meta), 34);
});

test('what\'s stored is what other versions understand: an episode under its own season\'s entry', () => {
  const t = { id: AnimeShow.entryOf('kitsu:12:3'), type: 'series', name: 'Titan', art: '', year: '', anime: true };
  const clean = syncdoc.clean({ v: 1, list: {}, seen: { 'kitsu:12:3': { t, pos: 50, dur: 1400, at: 5, ep: { season: 2, episode: 3, name: '' } } }, favs: {}, prefs: {} });
  assert.deepEqual([Object.keys(clean.seen), clean.seen['kitsu:12:3'].ep.season], [['kitsu:12:3'], 2]);
});

test('names with coded characters are shown as they are written', () => {
  const own = { id: 'kitsu:9', name: 'X', cast: ['Jun&apos;ya Enoki', 'A &amp; B'], director: ['Jun&#39;ya'], videos: [{ id: 'kitsu:9:1', episode: 1 }] };
  const show = AnimeShow.combine({ whole: { id: 'tt9', name: 'X', videos: [{ season: 1, episode: 1, kitsu_id: '9', kitsuEpisode: 1 }], cast: own.cast, director: own.director }, own });
  assert.deepEqual([show.cast, show.director], [["Jun'ya Enoki", 'A & B'], ["Jun'ya"]]);
});
