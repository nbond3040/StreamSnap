'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

test('NBA tab API: today, teams, a team\'s season, box scores and the best channel for a game', async (t) => {
  const mock = spawn('node', [path.join(__dirname, 'devmock.js'), '7993'], { env: { ...process.env, MOCK_VIDEO_DIR: os.tmpdir() }, stdio: 'ignore' });
  t.after(() => mock.kill());
  await new Promise((r) => setTimeout(r, 700));
  process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-nba-'));
  process.env.STREAMSNAP_CINEMETA_URL = 'http://127.0.0.1:7993';
  process.env.STREAMSNAP_NBA_URL = 'http://127.0.0.1:7993/nba';
  const { createServer } = require('../src/server');
  const app = createServer(7994);
  await new Promise((r) => app.listen(7994, '127.0.0.1', r));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = 'http://127.0.0.1:7994';
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const get = async (p) => (await fetch(base + p)).json();

  // today: the page's own midnight to midnight; finished and live games stay listed with their scores
  const d0 = new Date(); d0.setHours(0, 0, 0, 0); const d1 = new Date(d0); d1.setDate(d0.getDate() + 1);
  assert.equal((await fetch(`${base}/api/nba/today?from=x&to=1`)).status, 400);
  const today = await get(`/api/nba/today?from=${+d0}&to=${+d1}`);
  assert.ok(today.games.every((g) => g.start >= +d0 && g.start < +d1));
  for (const g of today.games) if (g.state !== 'scheduled') assert.ok(Number.isFinite(g.home.score) && Number.isFinite(g.away.score), 'a started game carries its score');

  // all 30 teams, with colours and logos for the cards
  const teams = await get('/api/nba/teams');
  assert.equal(teams.length, 30);
  const gsw = teams.find((t) => t.abbr === 'GS');
  assert.deepEqual([gsw.id, gsw.name, gsw.color, gsw.alt], ['9', 'Golden State Warriors', '#fdb927', '#1d428a']);
  assert.match(gsw.logo, /^http:\/\/127\.0\.0\.1:7993\/nba\/logo\/GS\.svg$/);

  // a team's season: record and every game, oldest first, with scores (ESPN gives them as objects here)
  assert.equal((await fetch(`${base}/api/nba/team?id=abc`)).status, 400);
  const season = await get('/api/nba/team?id=9');
  assert.deepEqual([season.team.name, season.team.record, season.team.standing], ['Golden State Warriors', '8-8', '7th in Western Conference']);
  assert.equal(season.games.length, 20);
  assert.ok(season.games.every((g, i) => !i || g.start >= season.games[i - 1].start));
  const played = season.games.filter((g) => g.state === 'final');
  assert.equal(played.length, 16);
  assert.ok(played.every((g) => g.home.score === 112 || g.home.score === 99 || g.away.score === 112 || g.away.score === 99));

  // a played game's box score: line score and every player, away team first, starters marked, DNPs with their reason
  const box = await get(`/api/nba/boxscore?id=${played[0].id}`);
  assert.equal(box.state, 'final'); assert.equal(box.teams.length, 2);
  assert.equal(box.teams[0].homeAway, 'away');
  const homeT = box.teams[1];
  assert.deepEqual([homeT.score, homeT.winner, homeT.lines], [112, true, ['28', '30', '24', '30']]);
  assert.equal(homeT.labels[homeT.labels.length - 1], 'PTS');
  assert.equal(homeT.athletes.length, 12);
  assert.equal(homeT.athletes.filter((a) => a.starter).length, 5);
  const dnp = homeT.athletes.filter((a) => a.dnp);
  assert.equal(dnp.length, 2); assert.match(dnp[0].reason, /COACH/);
  assert.equal(homeT.athletes[0].stats[homeT.labels.indexOf('PTS')], '25');
  assert.equal((await fetch(`${base}/api/nba/boxscore?id=x1`)).status, 400);

  // the game card (where to watch) for one of the scoreboard's games
  const week = await get(`/api/nba/today?from=${+d0 - 3 * 86400000}&to=${+d0 - 86400000}`);   // (two days back: finished games)
  const final = week.games.find((g) => g.state === 'final');
  const ahead = await get(`/api/nba/today?from=${+d1 + 86400000}&to=${+d1 + 2 * 86400000}`);
  const next = ahead.games.find((g) => g.state === 'scheduled' && g.home.abbr === 'BOS');
  assert.ok(final && next);

  // no Live TV yet: the card still has the game, just nothing to watch it on
  let info = await get(`/api/nba/game?id=${next.id}&start=${next.start}`);
  assert.equal(info.game.id, next.id); assert.deepEqual(info.streams, []); assert.equal(info.hasLive, false);

  await post('/api/config', { xtreamUrl: '127.0.0.1:7993', xtreamUser: 'u', xtreamPass: 'p' });
  info = await get(`/api/nba/game?id=${next.id}&start=${next.start}`);
  assert.equal(info.hasLive, true);
  assert.ok(info.streams.length >= 2);
  assert.ok(info.streams.every((s) => !/ESPN2/.test(s.name)), 'ESPN2 does not carry this game');
  assert.match(info.streams[0].name, /Lakers vs Celtics/);   // the per-game channel is the surest match
  const espn = info.streams.filter((s) => /ESPN/.test(s.name));
  assert.deepEqual(espn.map((s) => s.quality), ['4K', 'HD']);  // higher quality first

  info = await get(`/api/nba/game?id=${final.id}&start=${final.start}`);
  assert.deepEqual(info.streams, []);                           // finished games have nothing to watch live
  assert.equal((await fetch(`${base}/api/nba/game?id=999&start=${final.start}`)).status, 404);
});
