'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { settings, providerList, browse } = require('../mobile/catalog');
const { indexChannels, networks, feedsFor, bufferOptions, behindLive, startOptions, library, changeProvider, progress, compact, rowsOf, channels, find,
  schedule } = require('../mobile/model');
const sports = require('../mobile/sportsdata');
const primary = { base: 'https://tv.example', user: 'a', pass: 'demo' };
const backup = { ...primary, base: 'https://backup.example' };

test('0.3 configuration and favorites migrate, and changing one login keeps the other library intact', () => {
  const cfg = settings(primary);
  assert.equal(cfg.buffer, 'stable');
  assert.equal(cfg.failover, true);
  const data = library(undefined, [42]);
  assert.deepEqual(data.favorites, ['0:42']);
  const dual = settings({ ...cfg, backup });
  data.favorites.push('1:42');
  data.recent.push('1:42', '0:42');
  data.saved.push({ id: 'tt123' });
  const next = changeProvider(data, dual, settings({ ...dual, user: 'next' }));
  assert.deepEqual(next.favorites, ['1:42']);
  assert.deepEqual(next.recent, ['1:42']);
  assert.deepEqual(next.saved, data.saved);
  assert.throws(() => settings({ ...cfg, backup: { ...backup, base: 'http://tv.example' } }), /HTTPS/);
});

test('combined lineup keeps stream and category IDs isolated, deduplicates provider rows and matches networks', async t => {
  t.mock.method(global, 'fetch', async url => {
    const u = new URL(url);
    const name = u.hostname === 'tv.example' ? 'US| ESPN HD' : 'US| ESPN 4K';
    if (u.searchParams.get('action') === 'get_live_categories')
      return Response.json([{ category_id: 3, category_name: 'US| Sports' }]);
    return Response.json([{ stream_id: 4, category_id: '3', name }, { stream_id: 4, name: 'bad duplicate' }]);
  });
  const rows = [...await providerList(primary, 0), ...await providerList(backup, 1)];
  const index = indexChannels(rows);
  assert.deepEqual(rows.map(c => [c.id, c.cat, c.stream]), [['0:4', '0:3', 4], ['1:4', '1:3', 4]]);
  assert.deepEqual(networks(index)[0].feeds, ['1:4', '0:4']);
  assert.deepEqual(feedsFor(index, rows[0]).map(c => c.id), ['0:4', '1:4']);
  assert.equal(feedsFor(index, { ...rows[0], category: 'CA| Sports' }).length, 1);
  const game = { id: '1', home: { name: 'Boston Celtics', nick: 'Celtics', abbr: 'BOS' },
    away: { name: 'Los Angeles Lakers', nick: 'Lakers', abbr: 'LAL' }, broadcasts: ['ESPN'] };
  const feeds = await sports.feeds({ ...game, league: 'nba', start: Date.now(), state: 'live' }, index, async () => []);
  assert.deepEqual(feeds.map(c => [c.id, c.why]).sort(), [['0:4', 'Carries ESPN'], ['1:4', 'Carries ESPN']]);
  // one row for the network, under the desktop Lineup's name and number, whichever copy was saved or is asked for
  assert.deepEqual(rowsOf(index, ['0:4', '1:4']).map(c => [c.num, c.label]), [[1, 'ESPN']]);
  assert.deepEqual(find(index, 'espn').map(c => c.label), ['ESPN']);
});

test('"All channels" leaves out event slots, local stations and other countries until every channel is asked for', () => {
  const row = (n, name, category) => ({ slot: 0, p: 0, num: n, id: '0:' + n, stream: n, cat: '0:' + category, category, name });
  const index = indexChannels([row(1, 'US| CNN HD', 'US| NEWS'), row(2, 'NBA 01: Celtics vs Lakers', 'US| NBA PACKAGE'), row(3, 'UK| BBC ONE', 'UK| ENTERTAINMENT')]);
  assert.deepEqual(channels(index).map(c => c.id).includes('0:2'), false);
  assert.equal(channels(index, { every: true }).length, 3);
  assert.equal(channels(index, { hidden: new Set(['US| NEWS']) }).some(c => c.id === '0:1'), false);
  // a provider from elsewhere, or one that names no countries: nothing to leave out
  assert.equal(channels(indexChannels([row(1, 'World News', 'News'), row(2, 'Buy Stuff', 'Shopping')])).length, 2);
});

test('event feeds with the same matchup appear together', async () => {
  const rows = [0, 1].map(slot => ({ slot, cat: slot + ':6', category: 'US| NBA PACKAGE',
    id: slot + ':9', name: 'Celtics vs. Spurs | all | 8K EXCLUSIVE | US: SOCCER PPV 69' }));
  const index = indexChannels(rows);
  const games = await schedule(index, Date.now());
  assert.equal(games.length, 1);
  assert.equal(feedsFor(index, games[0]).length, 2);
});

test('a live start plays after a second and a half, then builds the cushion the setting asks for', () => {
  assert.equal(startOptions('stable').minBufferForPlayback, 1.5);
  assert.equal(bufferOptions('stable').maxBufferBytes, 96 * 1024 * 1024);
  assert.ok(bufferOptions('stable').preferredForwardBufferDuration > bufferOptions('quick').preferredForwardBufferDuration);
  assert.equal(startOptions('stable').preferredForwardBufferDuration, bufferOptions('stable').preferredForwardBufferDuration);
  // how far behind live, as on the computer (Distance from live), and always room to load that much
  assert.deepEqual(['quick', 'balanced', 'stable'].map(behindLive), [30, 45, 55]);
  for (const x of ['quick', 'balanced', 'stable']) assert.ok(bufferOptions(x).preferredForwardBufferDuration >= behindLive(x));
});

test('resume is per episode, completed items stay watched and no stream secrets are stored', () => {
  const title = { id: 'tt1234', type: 'series', name: 'Example', source: { uri: 'https://secret.example' },
    logo: 'https://art.example/image?token=secret', episodes: [{ id: '1' }] };
  const first = { id: 'tt1234:1:1', name: 'First', season: 1, episode: 1, uri: 'secret' };
  const second = { ...first, episode: 2, id: 'tt1234:1:2' };
  let history = progress([], title, first, 80.5, 720);
  assert.equal(history[0].position, 80);
  history = progress(history, title, first, 0, 0, true);
  history = progress(history, title, second, 22, 720);
  assert.equal(history.length, 2);
  assert.equal(history[1].done, true);
  assert.equal(history[1].position, 0);
  assert.doesNotMatch(JSON.stringify([history, compact(title)]), /secret|episodes/);
  assert.equal(progress(history, title, first, NaN, 0), history);
});

test('genre pagination, ordered episodes, and Kitsu movie and series identifiers', async t => {
  t.mock.method(global, 'fetch', async url => {
    if (url.endsWith('/top/genre=Sci-Fi&skip=100.json')) return Response.json({ metas: [{ id: 'tt123', name: 'Example' }] });
    if (url.endsWith('/meta/anime/kitsu:15.json')) return Response.json({ meta: { videos: [{ number: 1 }, { number: 2 }] } });
    if (url.endsWith('/kitsu-anime-airing.json')) return Response.json({ metas: [{ kitsu_id: 15, subtype: 'movie' }] });
    return Response.json({ meta: { videos: [
      { id: 'tt123:2:1', season: 2, episode: 1, released: '2099-01-01' },
      { id: 'tt123:1:3', season: 1, episode: 3 }, { id: 'special', season: 0, episode: 5 }] } });
  });
  const [title] = await browse({}, { kind: 'series', genre: 'Sci-Fi', skip: 100 });
  const { episodes } = await browse({}, { ...title, kind: 'details' });
  assert.deepEqual(episodes.map(e => e.id), ['tt123:1:3', 'tt123:2:1']);
  assert.equal(episodes[1].upcoming, true);
  const [anime] = await browse({}, { kind: 'anime', sort: 'airing' });
  assert.equal(anime.type, 'movie');
  const show = await browse({}, { ...anime, type: 'series', kind: 'details' });
  assert.equal(show.episodes[1].id, 'kitsu:15:2');
});

test('language fallback never relaxes resolution or cache restrictions and dub filtering is explicit', async t => {
  t.mock.method(global, 'fetch', async () => Response.json({ streams: [
    { name: '[RD+] 4K', title: 'English.mp4', url: 'https://media.example/1' },
    { name: '[RD+] 720p', title: 'Spanish Dubbed.mp4', url: 'https://media.example/2' },
    { name: '720p', title: 'English.mp4', url: 'https://media.example/3' },
  ] }));
  const page = { kind: 'sources', type: 'movie', id: 'tt123' };
  const cfg = settings({ quality: '720p', realDebridKey: 'test' });
  const list = await browse(cfg, page);
  assert.equal(list.length, 1);
  assert.equal(list[0].fallback, true);
  assert.equal((await browse(cfg, { ...page, anime: true, audio: 'sub' })).length, 0);
  assert.equal((await browse(cfg, { ...page, anime: true, audio: 'dub' })).length, 1);
});

test('NBA teams, schedules and player stats use the same parsers as desktop', async t => {
  const team = { id: '2', displayName: 'Boston Celtics', abbreviation: 'BOS' };
  const competition = { competitors: [
    { team, homeAway: 'home', score: '110', linescores: [{ displayValue: '28' }] },
    { team: { id: '3', displayName: 'Away' }, homeAway: 'away', score: '101' },
  ] };
  t.mock.method(global, 'fetch', async url => {
    const u = new URL(url);
    if (u.pathname.endsWith('/teams')) return Response.json({ sports: [{ leagues: [{ teams: [{ team }] }] }] });
    if (u.pathname.endsWith('/standings')) return Response.json({ standings: { entries: [{ team, stats: [
      { name: 'wins', value: 8 }, { name: 'losses', value: 4 },
    ] }] } });
    if (u.pathname.endsWith('/schedule')) return Response.json({ team, events: u.searchParams.get('seasontype') === '2' ?
      [{ id: '56', date: '2026-02-02T00:00:00Z', competitions: [competition] }] : [] });
    return Response.json({ header: { competitions: [competition] }, boxscore: { players: [{ team, statistics: [
      { labels: ['PTS'], athletes: [{ athlete: { displayName: 'Player' }, stats: ['20'] }] },
    ] }] } });
  });
  const [club] = await sports.teams('nba');
  assert.deepEqual([club.conf, club.wins, club.losses], ['East', 8, 4]);
  const { games } = await sports.season('nba', club.id);
  assert.equal(games.length, 1);
  const { teams: [, home] } = await sports.boxScore('nba', games[0].id);
  assert.deepEqual(home.lines, ['28']);
  assert.deepEqual(home.athletes[0].stats, ['20']);
});
