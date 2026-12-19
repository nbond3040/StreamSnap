'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'ss-sports-'));
const nba = require('../src/lib/nba');
const sports = require('../src/lib/sports');
const leagues = require('../src/lib/leagues');

const ch = (id, name, cat = '') => ({ id, num: id, name, cat });
const pro = (name, nick, abbr) => ({ name, nick, abbr });
const school = (location, mascot, abbr) => ({ name: `${location} ${mascot}`, nick: location, abbr, location, mascot });
const ids = (r) => r.map((c) => c.id);

test('periods are named for the sport', () => {
  assert.deepEqual(leagues.periodNames('quarters', 6), ['Q1', 'Q2', 'Q3', 'Q4', 'OT', '2OT']);
  assert.deepEqual(leagues.periodNames('halves', 3), ['1H', '2H', 'OT']);
  assert.deepEqual(leagues.periodNames('periods', 4), ['P1', 'P2', 'P3', 'OT']);
  assert.deepEqual(leagues.periodNames('innings', 10).slice(-2), ['9', '10']);
  assert.deepEqual(leagues.ORDER.map((k) => !!leagues.get(k)), leagues.ORDER.map(() => true));
});

test('NFL: the game\'s own channel first; CBS/FOX are local stations (another game may be on); college or other sports are not it', () => {
  const g = { league: 'nfl', home: pro('Atlanta Falcons', 'Falcons', 'ATL'), away: pro('Detroit Lions', 'Lions', 'DET'), tv: { national: ['FOX'], home: [], away: [] }, broadcasts: ['FOX'], start: Date.now() };
  const r = nba.matchChannels(g, [ch(1, 'NFL  | 02 - 1pm Lions at Falcons'), ch(2, 'US| FOX HD'), ch(3, 'NFL  | 03 - 1pm Jaguars at Bears'), ch(4, 'US| FOX SPORTS 1 HD'),
    ch(5, 'NCAAF: Detroit Mercy vs Atlanta'), ch(6, 'US| NFL NETWORK HD')]);
  assert.deepEqual(ids(r), [1, 2, 6]);
  assert.match(r[1].why, /local station/);
  assert.ok(r[1].match < 100, 'a local station ranks below a sure match');
});

test('college: a school inside a longer one\'s name is another school ("Texas" in "Texas Tech", "Texas Southern")', () => {
  const g = { league: 'ncaaf', home: school('Texas', 'Longhorns', 'TEX'), away: school('Oklahoma', 'Sooners', 'OU'), tv: { national: ['ABC'], home: [], away: [] }, broadcasts: ['ABC'], start: Date.now() };
  const list = [ch(1, 'NCAAF: Oklahoma vs Texas'), ch(2, 'NCAAF: Oklahoma State vs Texas Tech'), ch(3, 'NCAAF: Texas Southern vs Oklahoma'), ch(4, 'NCAAF 04: ABC', '9')];
  assert.deepEqual(ids(nba.matchChannels(g, list, 12, { catName: () => 'US| NCAAF PACKAGE' })), [1, 4]);
  // with the league's school list, the same without the word lists
  assert.deepEqual(ids(nba.matchChannels(g, list, 12, { catName: () => 'US| NCAAF PACKAGE', schools: ['Texas', 'Texas Tech', 'Texas Southern', 'Oklahoma', 'Oklahoma State'] })), [1, 4]);
});

test('college basketball: "St." and apostrophes, another game of the day left out, other sports and the women\'s game too', () => {
  const g = { league: 'ncaam', home: school('Manhattan', 'Jaspers', 'MAN'), away: school("Saint Peter's", 'Peacocks', 'SPU'), tv: { national: ['ESPN+'], home: [], away: [] }, broadcasts: ['ESPN+'], start: Date.parse('2026-12-03T00:00Z') };
  const list = [ch(1, 'NCAAM: Saint Peters vs Manhattan @ Dec 2 7:00 PM :NCAAB  12'), ch(2, 'NCAAM: UMBC vs Army @ Dec 2 11:00 AM :NCAAB  01'),
    ch(3, "US (ESPN+ 297) | NCAA Men`s Basketball: Manhattan vs. Fairfield"), ch(4, 'US| ESPN HD'), ch(5, "Women's College Basketball: Saint Peter's at Manhattan"),
    ch(6, 'BTN+ | Tennis (M): Saint Peters vs Manhattan')];
  assert.deepEqual(ids(nba.matchChannels(g, list)), [1], 'ESPN+ is a streaming service: the ESPN channel doesn\'t show it');
  const w = { league: 'ncaaw', home: school('Ohio State', 'Buckeyes', 'OSU'), away: school('Ole Miss', 'Rebels', 'MISS'), tv: { national: [], home: [], away: [] }, broadcasts: [], start: Date.parse('2026-11-19T05:00Z') };
  const wl = [ch(1, "Women's College Basketball - Big Ten Women's: Ole Miss at Ohio St. @ Nov 19 05:00 :FOX ONE  03"), ch(2, 'NCAAM: Ole Miss vs Ohio State @ Nov 19 05:00 :NCAAB 03')];
  assert.deepEqual(ids(nba.matchChannels(w, wl)), [1]);
});

test('NHL and the others use their own league words; a slot of the league is found by its guide', async () => {
  const g = { league: 'nhl', home: pro('Montreal Canadiens', 'Canadiens', 'MTL'), away: pro('Tampa Bay Lightning', 'Lightning', 'TB'), tv: { national: [], home: [], away: ['Sportsnet'] }, broadcasts: ['Sportsnet'], start: Date.now() };
  const r = nba.matchChannels(g, [ch(1, 'NHL | 01 - Lightning @ Canadiens'), ch(2, 'NHL | 02 - Penguins @ Blues'), ch(3, 'NBA: Lightning vs Canadiens'), ch(4, 'CA| SPORTSNET ONE FHD')]);
  assert.deepEqual(ids(r), [1, 4]);
  const slots = nba.slotChannels(g, [ch(7, 'NHL 07', 'c'), ch(8, 'NBA 08', 'c'), ch(9, 'NHL | 01 - Lightning @ Canadiens', 'c')], { catName: () => 'US| NHL PACKAGE' });
  assert.deepEqual(ids(slots), [7]);
  const kept = await nba.confirmWithGuide(g, slots, async () => [{ title: 'NHL Hockey: Lightning at Canadiens', start: g.start, end: g.start + 3 * 3600000 }]);
  assert.equal(kept[0].why, 'Guide lists this game');
});

test('ESPN shapes: a college team\'s school and rank, standings by conference and division, a football box score\'s groups', () => {
  const g = sports.normalize({ id: '1', date: '2026-12-05T21:00Z', status: { type: { state: 'pre' } }, competitions: [{ notes: [{ headline: 'SEC Championship' }], competitors: [
    { homeAway: 'home', team: { id: '61', displayName: 'Georgia Bulldogs', shortDisplayName: 'Georgia', name: 'Bulldogs', location: 'Georgia', abbreviation: 'UGA' }, curatedRank: { current: 2 } },
    { homeAway: 'away', team: { id: '333', displayName: 'Alabama Crimson Tide', shortDisplayName: 'Alabama', name: 'Crimson Tide', location: 'Alabama', abbreviation: 'ALA' }, curatedRank: { current: 99 } }] }] });
  assert.deepEqual([g.home.location, g.home.mascot, g.home.rank, g.away.rank, g.note], ['Georgia', 'Bulldogs', 2, undefined, 'SEC Championship']);
  const nfl = leagues.get('nfl');
  const st = sports.parseStandings({ children: [{ name: 'National Football Conference', children: [{ name: 'NFC North', standings: { entries: [{ team: { id: '8' }, stats: [{ name: 'wins', value: 10 }, { name: 'losses', value: 2 }, { name: 'ties', value: 1 }] }] } }] }] }, nfl);
  assert.deepEqual(st.get('8'), { wins: 10, losses: 2, ties: 1, seed: null, streak: '', conf: 'National Football Conference', div: 'NFC North' });
  const box = sports.parseBoxScore('5', { header: { competitions: [{ status: { type: { state: 'post' } }, competitors: [{ homeAway: 'home', team: { id: '8' }, linescores: [1, 2, 3, 4, 5].map((v) => ({ displayValue: String(v) })) }] }] },
    boxscore: { players: [{ team: { id: '8' }, statistics: [{ name: 'passing', text: 'Detroit Passing', labels: ['C/ATT', 'YDS'], athletes: [{ athlete: { displayName: 'QB' }, stats: ['20/30', '250'] }] }, { name: 'rushing', labels: ['CAR'], athletes: [] }] }] } }, nfl);
  assert.deepEqual(box.periods, ['Q1', 'Q2', 'Q3', 'Q4', 'OT']);
  assert.deepEqual(box.teams[0].groups.map((x) => x.name), ['Detroit Passing', 'Rushing']);
  assert.deepEqual(box.teams[0].labels, ['C/ATT', 'YDS'], 'the first group also flat, as the phone app reads it');
});

test('the sports on the home bar: only leagues there are, each once', () => {
  const config = require('../src/lib/config');
  config.saveConfig({ sportsTabs: ['nfl', 'bogus', 'ncaaf', 'nfl'] });
  assert.deepEqual(config.loadConfig().sportsTabs, ['nfl', 'ncaaf']);
  config.saveConfig({ sportsTabs: ['nba'] });
});

test('sports API: the NFL\'s week, college football with only FBS teams, team pages, a football box score', async (t) => {
  const mock = spawn('node', [path.join(__dirname, 'devmock.js'), '7995'], { env: { ...process.env, MOCK_VIDEO_DIR: os.tmpdir() }, stdio: 'ignore' });
  t.after(() => mock.kill());
  await new Promise((r) => setTimeout(r, 700));
  process.env.STREAMSNAP_ESPN_URL = 'http://127.0.0.1:7995/espn';
  process.env.STREAMSNAP_NO_SWEEP = '1';
  const { createServer } = require('../src/server');
  const app = createServer(7996);
  await new Promise((r) => app.listen(7996, '127.0.0.1', r));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = 'http://127.0.0.1:7996';
  const get = async (p) => { const r = await fetch(base + p); assert.equal(r.status, 200, `${p}: ${r.status}`); return r.json(); };

  const L = await get('/api/sports/leagues');
  assert.deepEqual(L.leagues.map((l) => l.key), leagues.ORDER);
  assert.ok(L.tabs.includes('nba'));
  assert.equal((await fetch(`${base}/api/sports/teams?league=cricket`)).status, 400);

  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const day = await get(`/api/sports/today?league=nfl&from=${+d0}&to=${+d0 + 86400000}`);
  // (the mock's games are an hour ago, in 3 hours and in 3 days: which fall on "today" depends on the time it runs)
  assert.ok(day.games.length >= 1 && day.games.every((g) => ['DET@CHI', 'KC@LAR'].includes(`${g.away.abbr}@${g.home.abbr}`)));
  assert.ok(day.games.every((g) => g.league === 'nfl'));
  const week = await get(`/api/sports/today?league=nfl&from=${+d0}&to=${+d0 + 7 * 86400000}`);
  assert.ok(week.games.length >= 2 && week.games.some((g) => g.away.abbr === 'GB'), 'a football week: the game in three days too');
  assert.equal((await fetch(`${base}/api/sports/today?league=nfl&from=${+d0}&to=${+d0 + 9 * 86400000}`)).status, 400);

  const nflTeams = await get('/api/sports/teams?league=nfl');
  assert.deepEqual([...new Set(nflTeams.map((x) => x.div))].sort(), ['AFC West', 'NFC North', 'NFC West']);
  const det = nflTeams.find((x) => x.abbr === 'DET');
  assert.equal(det.conf, 'National Football Conference'); assert.equal(det.wins, 10);

  const cfb = await get('/api/sports/teams?league=ncaaf');
  assert.ok(!cfb.some((x) => x.abbr === 'TXSO'), 'an FCS school stays out of the FBS grid');
  assert.deepEqual([...new Set(cfb.map((x) => x.conf))].sort(), ['Big 12 Conference', 'Big Ten Conference', 'Southeastern Conference']);
  const cweek = await get(`/api/sports/today?league=ncaaf&from=${+d0}&to=${+d0 + 7 * 86400000}`);
  const big = (await get(`/api/sports/today?league=ncaaf&from=${Date.now() - 86400000}&to=${Date.now() + 86400000}`)).games.find((g) => g.home.abbr === 'MICH');
  assert.deepEqual([big.home.rank, big.away.rank, big.state], [3, 1, 'live']);
  assert.ok(cweek.games.some((g) => g.note === 'SEC Championship'));

  const season = await get(`/api/sports/team?league=ncaaf&id=194`);
  assert.equal(season.team.name, 'Ohio State Buckeyes'); assert.equal(season.games.length, 12);
  assert.equal((await fetch(`${base}/api/sports/team?league=ncaaf&id=x`)).status, 400);

  const box = await get(`/api/sports/boxscore?league=nfl&id=${day.games[0].id}`);
  assert.deepEqual(box.periods, ['Q1', 'Q2', 'Q3']);
  assert.deepEqual(box.teams[0].groups.map((x) => x.name.replace(/^.* /, '')), ['Passing', 'Rushing', 'Receiving']);

  // the game card without Live TV set up: the game, nothing to watch it on
  const g = day.games[0];
  const card = await get(`/api/sports/game?league=nfl&id=${g.id}&start=${g.start}`);
  assert.equal(card.game.id, g.id); assert.equal(card.hasLive, false); assert.ok(card.ends - g.start > 3 * 3600000, 'a football game\'s window');
});

test('real ESPN standings: college football gives wins and the overall record only; the NHL\'s divisions sit under its conferences', () => {
  const cfb = sports.parseStandings({ name: 'FBS', children: [{ name: 'American Conference', standings: { entries: [{ team: { id: '2636' },
    stats: [{ name: 'wins', type: 'wins', value: 11 }, { name: 'overall', type: 'total', displayValue: '11-2' }, { name: 'streak', type: 'streak', displayValue: 'W4' }] }] } }] }, leagues.get('ncaaf'));
  assert.deepEqual([cfb.get('2636').wins, cfb.get('2636').losses, cfb.get('2636').conf, cfb.get('2636').streak], [11, 2, 'American Conference', 'W4']);
  const nhl = sports.parseStandings({ name: 'National Hockey League', children: [{ name: 'Eastern Conference', children: [{ name: 'Atlantic Division', standings: { entries: [{ team: { id: '1' },
    stats: [{ name: 'wins', value: 20 }, { name: 'losses', value: 10 }, { name: 'otLosses', value: 4 }] }] } }] }] }, leagues.get('nhl'));
  assert.deepEqual(nhl.get('1'), { wins: 20, losses: 10, otl: 4, seed: null, streak: '', conf: 'Eastern Conference', div: 'Atlantic Division' });
  assert.equal(leagues.get('nhl').standings, '?level=3');
});
