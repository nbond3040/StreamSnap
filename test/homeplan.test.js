'use strict';
// What Home shows and the order of the menu's icons: the lists the viewer makes by dragging (public/homeplan.js, rail.js, dragsort.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-homeplan-'));
const HomePlan = require('../public/homeplan'), Rail = require('../public/rail'), DragSort = require('../public/dragsort');
const config = require('../src/lib/config');
const page = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('Home as it comes: the carousel, Continue watching, popular TV shows, popular movies', () => {
  assert.deepEqual(config.loadConfig().homeSections, ['popular', 'continue', 'series', 'movies']);
  assert.deepEqual(HomePlan.DEFAULT.map((id) => HomePlan.get(id).name), ['Popular carousel', 'Continue watching', 'Popular TV shows', 'Popular movies']);
});

test('sections: every one there is can be drawn, and has what the editor shows of it', () => {
  const home = page('home.js'), drawn = home.slice(home.indexOf('const DRAW = {'), home.indexOf('const drawerOf'));
  for (const s of HomePlan.SECTIONS) {
    assert.match(drawn, new RegExp(`(^|[\\s,])(async )?${s.id}(\\(|:)`, 'm'), `home.js draws ${s.id}`);
    assert.ok(s.name && s.about && HomePlan.GROUPS.some(([g]) => g === s.group), s.id);
    if (s.maybe) assert.ok(s.none, `${s.id} says when it is there`);
    assert.match(page('homeedit.js'), new RegExp(`\\b${s.look}: `), `a drawing for ${s.look}`);
  }
  assert.equal(HomePlan.get('movies:Comedy').name, 'Comedy movies'); assert.equal(HomePlan.get('series:Sci-Fi').name, 'Sci-Fi TV shows');
  for (const bad of ['nope', 'movies:Nope', 'anime:Comedy', 'movies:Comedy:x', '', null, 7]) assert.equal(HomePlan.get(bad), null, String(bad));
});

test('a list of sections: only ones there are, each once; empty is a choice, no list is the default', () => {
  assert.deepEqual(HomePlan.clean(['movies', 'bogus', 'movies', 'series:Crime', 3]), ['movies', 'series:Crime']);
  assert.deepEqual(HomePlan.clean([]), []);
  assert.deepEqual(HomePlan.clean(undefined), HomePlan.DEFAULT); assert.notEqual(HomePlan.clean(null), HomePlan.DEFAULT, 'a list of its own');
  const all = [...HomePlan.SECTIONS.map((s) => s.id), ...HomePlan.GENRES.map((g) => `movies:${g}`)];
  assert.equal(HomePlan.clean(all).length, HomePlan.MAX);
});

test('putting a section somewhere: added, moved, and never past either end', () => {
  const l = ['popular', 'continue', 'series', 'movies'];
  assert.deepEqual(HomePlan.put(l, 'games', 1), ['popular', 'games', 'continue', 'series', 'movies']);
  assert.deepEqual(HomePlan.put(l, 'movies', 0), ['movies', 'popular', 'continue', 'series']);
  assert.deepEqual(HomePlan.put(l, 'popular', 99), ['continue', 'series', 'movies', 'popular']);
  assert.deepEqual(HomePlan.put(l, 'series', -3), ['series', 'popular', 'continue', 'movies']);
  assert.deepEqual(l, ['popular', 'continue', 'series', 'movies'], 'the list it was given stays as it was');
});

test('where something held belongs among the others: the nearest place', () => {
  const s = [50, 50, 50];
  assert.deepEqual([-20, 0, 24, 26, 74, 76, 124, 126, 900].map((y) => DragSort.placeAt(s, y)), [0, 0, 0, 1, 1, 2, 2, 3, 3]);
  assert.equal(DragSort.placeAt([50, 50], 80, 10), 1, 'the gaps count'); assert.equal(DragSort.placeAt([50, 50], 86, 10), 2);
  assert.equal(DragSort.placeAt([], 40), 0);
});

test('the menu: the viewer\'s order, and a place for what they haven\'t placed', () => {
  const own = ['home', 'live', 'sports-nba', 'sports-nfl', 'discover', 'library', 'downloads'];
  assert.deepEqual(Rail.order(own, []), own);
  assert.deepEqual(Rail.order(own, ['downloads', 'live', 'sports-nba', 'discover', 'library', 'home']), ['downloads', 'live', 'sports-nba', 'sports-nfl', 'discover', 'library', 'home'], 'a sport just chosen: after the one it follows');
  assert.deepEqual(Rail.order(['home', 'live', 'discover', 'library', 'downloads'], ['sports-nba', 'library', 'home', 'live', 'discover', 'downloads']), ['library', 'home', 'live', 'discover', 'downloads'], 'a sport no longer chosen');
  assert.deepEqual(Rail.order(own, ['library']).sort(), [...own].sort(), 'nothing is ever lost');
  assert.deepEqual(Rail.clean(['home', '*', 'settings', 'sports-nba', 'home', 'sports-<x>', 5]), ['home', 'sports-nba']); assert.deepEqual(Rail.clean('home'), []);
});

test('both are saved with the settings, cleaned', () => {
  config.saveConfig({ homeSections: ['channels', 'x', 'channels', 'movies:Horror'], railOrder: ['live', 'x', 'home', 'live'] });
  let c = config.loadConfig(); assert.deepEqual([c.homeSections, c.railOrder], [['channels', 'movies:Horror'], ['live', 'home']]);
  config.saveConfig({ homeSections: [], subtitles: false }); assert.deepEqual(config.loadConfig().homeSections, [], 'an empty Home stays empty');
  config.saveConfig({ homeSections: 'popular' }); assert.deepEqual(config.loadConfig().homeSections, [], 'not a list: nothing changes');
  config.saveConfig({ autoplayNext: false }); c = config.loadConfig(); assert.deepEqual(c.railOrder, ['live', 'home'], 'another setting leaves them alone');
});
