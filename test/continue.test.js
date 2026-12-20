'use strict';
// Continue watching: what it offers for a show you're partway through.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'ss-cont-'));
const { continueList, nextEpisode } = require('../src/server');

const show = 'tt6226232', at = (h) => Date.parse('2026-12-17T00:00Z') + h * 3600000;
const ep = (s, e, pos, dur, hour) => [`series:${show}:${s}:${e}`, { pos, dur, at: at(hour), meta: { id: show, type: 'series', name: 'Young Sheldon', videoId: `${show}:${s}:${e}`, season: s, episode: e } }];
const videos = [];
for (let s = 1; s <= 3; s++) for (let e = 1; e <= 22; e++) videos.push({ season: s, episode: e, name: `Ep ${s}.${e}`, released: '2020-01-01' });
videos.push({ season: 0, episode: 1, name: 'Special', released: '2020-01-01' }, { season: 3, episode: 23, name: 'Not out yet', released: '2099-01-01' });
const meta = { videos };

test('a finished episode is followed by the next one, not an older episode left half-watched (S1 E18 after S3 E7, Dec 17)', () => {
  const data = { progress: Object.fromEntries([ep(1, 18, 600, 1300, -900), ep(3, 5, 1290, 1300, 1), ep(3, 6, 1295, 1300, 2), ep(3, 7, 1280, 1300, 3)]), watched: {}, pinned: [] };
  for (const [k, p] of Object.entries(data.progress)) if (p.pos / p.dur > 0.9) data.watched[k] = true;
  const [c] = continueList(data, (m) => nextEpisode(meta, m, data));
  assert.deepEqual([c.season, c.episode, c.pos, c.upNext], [3, 8, 0, true]);
  assert.equal(c.videoId, `${show}:3:8`);
});

test('the most recent episode decides: one left partway is resumed; one opened for a moment starts from the top', () => {
  const data = { progress: Object.fromEntries([ep(3, 7, 1280, 1300, 3), ep(3, 8, 400, 1300, 4)]), watched: {}, pinned: [] };
  const [c] = continueList(data, (m) => nextEpisode(meta, m, data));
  assert.deepEqual([c.episode, c.pos, !!c.upNext], [8, 400, false]);
  const brief = { progress: Object.fromEntries([ep(3, 7, 1280, 1300, 3), ep(3, 8, 4, 1300, 4)]), watched: {}, pinned: [] };
  const [b] = continueList(brief, (m) => nextEpisode(meta, m, brief));
  assert.deepEqual([b.episode, b.pos], [8, 0]);
});

test('the next episode skips ones already watched and specials; a show that\'s caught up (or whose next isn\'t out) leaves the row', () => {
  const data = { progress: Object.fromEntries([ep(3, 7, 1280, 1300, 3)]), watched: { [`series:${show}:3:8`]: true, [`series:${show}:3:9`]: true }, pinned: [] };
  assert.equal(nextEpisode(meta, { id: show, videoId: `${show}:3:7` }, data).episode, 10);
  assert.deepEqual(nextEpisode(meta, { id: show, videoId: `${show}:1:22` }, { watched: {} }).season, 2, 'the next season, not the special');
  assert.equal(nextEpisode(meta, { id: show, videoId: `${show}:3:22` }, { watched: {} }), null, 'E23 isn\'t out yet');
  const caught = { progress: Object.fromEntries([ep(3, 22, 1290, 1300, 3)]), watched: {}, pinned: [] };
  assert.equal(continueList(caught, (m) => nextEpisode(meta, m, caught)).length, 0);
  // a film watched to the end isn't offered again
  const film = { progress: { 'movie:tt1': { pos: 6900, dur: 7000, at: at(1), meta: { id: 'tt1', type: 'movie', name: 'A film' } } }, watched: {}, pinned: [] };
  assert.equal(continueList(film).length, 0);
});

test('the next episode started some time before and left partway is picked up where it was left', () => {
  const data = { progress: Object.fromEntries([ep(3, 8, 500, 1300, -100), ep(3, 7, 1280, 1300, 3)]), watched: {}, pinned: [] };
  const [c] = continueList(data, (m) => nextEpisode(meta, m, data));
  assert.deepEqual([c.episode, c.pos, c.upNext], [8, 500, false]);
});
