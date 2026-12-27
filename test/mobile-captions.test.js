'use strict';
// The phone app's captions (mobile/captions.js): which track comes on by itself, what is remembered, when one is looked for to download, and lining it up.
const test = require('node:test');
const assert = require('node:assert/strict');
const { filmCaptions, tracksOf, fitted } = require('../mobile/captions');
const { imdbOf } = require('../src/lib/anime');
const subtitles = require('../mobile/subtitles');

const T = (id, language, name, more = {}) => ({ id, language, label: language ? 'x' : undefined, name, codec: 'text/x-ssa', ...more });
const player = (subs, audio, known = {}, starts = {}) => ({ availableSubtitleTracks: subs, availableAudioTracks: audio.map((language, i) => ({ id: 'a' + i, language })), subtitleTrack: undefined, duration: 1500,
  captionInfo: () => ({ tracks: known }), captionTimes: (id) => starts[id] || { whole: false, at: [] } });
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const cues = (from, n = 40, step = 7) => Array.from({ length: n }, (_, i) => ({ start: from + i * step + (i % 5) * 0.7, end: from + i * step + (i % 5) * 0.7 + 2, text: 'Line ' + i }));

function make({ store = {}, found = [], files = {} } = {}) {
  const events = [], asked = []; let changes = 0;
  const caps = filmCaptions({ log: (type, f) => events.push({ type, ...f }), changed: () => changes++, wait: () => new Promise((r) => setImmediate(r)),
    storage: { getItem: async (k) => store[k] ?? null, setItem: async (k, v) => { store[k] = v; } },
    subtitles: { search: async (q) => { asked.push(q); if (found instanceof Error) throw found; return found; }, load: async (url) => { if (!files[url]) throw Error('gone'); return files[url]; } } });
  return { caps, events, asked, store, get changes() { return changes; } };
}
const anime = (audio = 'sub') => ({ title: { id: 'kitsu:7', type: 'series', anime: true, name: 'Show' }, episode: { id: 'kitsu:7:3' }, audio, row: { source: { uri: 'https://media.example/a' }, subtitle: 'a.mkv' } });
const film = (id = 'tt1') => ({ title: { id, type: 'movie', name: 'Film' }, row: { source: { uri: 'https://media.example/f' }, subtitle: 'f.mkv' } });
const cfg = { nativeLanguage: 'en' };

test('subbed anime: the whole dialogue comes on by itself, not the signs before it, and nothing is looked for', async () => {
  const { caps, asked, events } = make(), p = player([T('3', 'en', 'Signs & Songs'), T('4', 'en', 'Full Subtitles'), T('5', 'es', 'Español')], ['ja'], { 3: { lines: 40, kind: 'ass' }, 4: { lines: 300, kind: 'ass' } });
  caps.open(anime(), cfg); await caps.attach(p); await flush();
  assert.equal(p.subtitleTrack.id, '4');
  assert.equal(caps.state.on.label, 'English · Full Subtitles');
  assert.deepEqual(caps.state.list.map((t) => t.id), ['4', '3', '5']);
  assert.equal(asked.length, 0);
  assert.deepEqual([events[0].type, events[0].kind, events[0].foreign], ['caps.on', 'ass', true]);
});

test('without names the one with the lines is taken, and one without a language counts when none is yours', async () => {
  const { caps } = make(), p = player([T('3', 'en'), T('4', 'en')], ['ja'], { 3: { lines: 30 }, 4: { lines: 320 } });
  caps.open(anime(), cfg); await caps.attach(p); assert.equal(p.subtitleTrack.id, '4');
  const b = make(), q = player([T('2', undefined)], ['ja']);
  b.caps.open(anime(), cfg); await b.caps.attach(q); assert.equal(q.subtitleTrack.id, '2');
  assert.equal(tracksOf(player([T('2', 'en', undefined, { codec: 'application/pgs' })], []), 'en')[0].label, 'English (picture)');
});

test('off in your own language until they are switched on, and that is remembered; turned off for foreign sound apart from that', async () => {
  const store = {}, a = make({ store }), p = player([T('3', 'en', 'English')], ['en']);
  a.caps.open(film(), cfg); await a.caps.attach(p); await flush();
  assert.equal(p.subtitleTrack, null); assert.equal(a.asked.length, 0);
  a.caps.pick(a.caps.state.list[0]); assert.equal(p.subtitleTrack.id, '3'); await flush();
  const b = make({ store }), q = player([T('3', 'en', 'English')], ['en']);
  b.caps.open(film('tt2'), cfg); await b.caps.attach(q); assert.equal(q.subtitleTrack.id, '3');
  // foreign sound: on by itself, and Off there leaves the other choice alone
  const f = player([T('3', 'en')], ['fr']); b.caps.open(film('tt3'), cfg); await b.caps.attach(f); assert.equal(f.subtitleTrack.id, '3');
  b.caps.pick(null); assert.equal(f.subtitleTrack, null); await flush();
  assert.deepEqual([store['streamsnap.captions'], store['streamsnap.captionsForeign']], ['on', 'off']);
  const c = make({ store }), g = player([T('3', 'en')], ['fr']); c.caps.open(film('tt4'), cfg); await c.caps.attach(g); assert.equal(g.subtitleTrack, null);
});

test('a choice by hand holds for the next source and the next episode', async () => {
  const { caps } = make(), p = player([T('3', 'en', 'Full'), T('4', 'en', 'SDH')], ['ja']);
  caps.open(anime(), cfg); await caps.attach(p); caps.pick(caps.state.list.find((t) => /SDH/.test(t.label)));
  const q = player([T('6', 'en', 'SDH'), T('7', 'en', 'Full')], ['ja']);
  caps.detach(p); caps.open({ ...anime(), row: {} }, cfg); await caps.attach(q); assert.equal(q.subtitleTrack.id, '6');
  const r = player([T('8', 'en', 'Full'), T('9', 'en', 'SDH')], ['ja']);
  caps.detach(q); caps.open({ ...anime(), episode: { id: 'kitsu:7:4' } }, cfg); await caps.attach(r); assert.equal(r.subtitleTrack.id, '9');
});

test('none in the file: a downloaded one comes on, the next one when that can’t be had, lined up with the lines of another language', async () => {
  const mine = cues(10, 200), late = mine.map((c) => ({ ...c, start: c.start + 2.7, end: c.end + 2.7 }));
  const s = make({ found: [{ id: 'a', url: 'x' }, { id: 'b', url: 'y' }], files: { y: late } });
  const p = player([T('3', 'es', 'Español', { codec: 'application/x-subrip' })], ['ja'], {}, { 3: { whole: true, at: mine.map((c) => c.start) } });
  s.caps.open(anime(), cfg); await s.caps.attach(p); await flush();
  assert.equal(s.asked[0].id, 'kitsu:7:3');
  assert.equal(s.caps.state.on.id, 'b'); assert.equal(p.subtitleTrack, null);
  assert.ok(Math.abs(s.caps.state.cues[5].start - mine[5].start) < 0.05, 'moved to where this video has them');
  assert.match(fitted(s.caps.state.fit), /moved 2\.7 s earlier/);
  assert.deepEqual(s.events.map((e) => e.type), ['caps.on', 'caps.fail', 'caps.sync']);
  // a delay set by hand is kept for the show
  s.caps.setDelay(0.5); await flush();
  assert.equal(JSON.parse(s.store['streamsnap.captionDelays'])['kitsu:7'], 0.5);
});

test('a file with only a scrap of the captions is passed over, unless there is nothing else', async () => {
  const bit = cues(5, 11, 9), whole = cues(10, 200);
  const s = make({ found: [{ id: 'a', url: 'x' }, { id: 'b', url: 'y' }], files: { x: bit, y: whole } }), p = player([], ['ja']);
  s.caps.open(anime(), cfg); await s.caps.attach(p); await flush();
  assert.equal(s.caps.state.on.id, 'b'); assert.equal(s.caps.state.cues.length, 200);
  s.caps.pick(s.caps.state.list.find((t) => t.id === 'a')); await flush();
  assert.equal(s.caps.state.on.id, 'a', 'chosen by hand it stays');
  const only = make({ found: [{ id: 'a', url: 'x' }, { id: 'b', url: 'x' }], files: { x: bit } }), q = player([], ['ja']);
  only.caps.open(anime(), cfg); await only.caps.attach(q); await flush();
  assert.equal(only.caps.state.on.id, 'a'); assert.equal(only.caps.state.cues.length, 11);
});

test('nothing anywhere: said in the report, and a search that failed can be tried again', async () => {
  const s = make({ found: Error('HTTP 503') }), p = player([], ['ja']);
  s.caps.open(anime(), cfg); await s.caps.attach(p); await flush();
  assert.equal(s.caps.state.error, 'HTTP 503'); assert.equal(s.caps.state.on, null);
  assert.deepEqual(s.events.map((e) => e.type), ['caps.none']);
  await s.caps.look(); assert.equal(s.asked.length, 2);
  const { findings } = require('../mobile/diaglog');
  assert.match(findings([{ type: 'caps.on', src: 'in-file', kind: 'ass' }, { type: 'caps.none' }, { type: 'caps.styled.fail', reason: 'no library' }]).join('\n'), /on 1 time.*ass ×1.*none found 1 time.*couldn’t be drawn 1 time/);
});

test('anime is looked up under its IMDb number', async (t) => {
  const meta = { type: 'series', imdb_id: 'tt9', videos: [{ id: 'kitsu:7:1', imdbSeason: 2, imdbEpisode: 13, imdb_id: 'tt9' }, { id: 'kitsu:7:2', imdbSeason: 2, imdbEpisode: 14 }] };
  assert.deepEqual(imdbOf(meta, 'kitsu:7:2'), [{ type: 'series', id: 'tt9:2:14' }]);   // (this entry starts in the middle of a season: its own count is no running number)
  assert.deepEqual(imdbOf({ type: 'movie', imdb_id: 'tt8' }, 'kitsu:8'), [{ type: 'movie', id: 'tt8' }]);
  // a film has an episode 1 in that catalog: looked for as a film first
  assert.deepEqual(imdbOf({ type: 'movie', imdb_id: 'tt8', videos: [{ id: 'kitsu:8', episode: 1, imdb_id: 'tt8', imdbSeason: 1, imdbEpisode: 1 }] }, 'kitsu:8'), [{ type: 'movie', id: 'tt8' }, { type: 'series', id: 'tt8:1:1' }]);
  // a show that never stops: by season, then by its running number
  const long = { type: 'series', imdb_id: 'tt5', videos: [{ id: 'kitsu:5:1', episode: 1, imdbSeason: 1, imdbEpisode: 1 }, { id: 'kitsu:5:70', episode: 70, imdbSeason: 4, imdbEpisode: 3 }] };
  assert.deepEqual(imdbOf(long, 'kitsu:5:70').map((x) => x.id), ['tt5:4:3', 'tt5:1:70']);
  assert.deepEqual(imdbOf({ videos: [{ id: 'kitsu:1:1' }, { id: 'kitsu:1:2' }] }, 'kitsu:1:2'), []);
  const urls = [];
  t.mock.method(global, 'fetch', async (url) => { urls.push(String(url)); return Response.json(/kitsu/.test(url) ? { meta } : { subtitles: [{ id: 's', url: 'https://subs.example/s.srt', lang: 'eng' }] }); });
  const list = await subtitles.search({ type: 'series', id: 'kitsu:7:2', lang: 'en' });
  assert.equal(list.length, 1);
  assert.match(urls.at(-1), /\/subtitles\/series\/tt9:2:14\.json$/);
});
