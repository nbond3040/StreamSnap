'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { NextUp } = require('../public/nextup.js');
const ch = (...l) => l.map(([start, end, title]) => ({ start, end, title }));
const first = (chapters, duration = 1440, learned = 0) => NextUp.plan({ chapters, duration, learned })[0];

test('the ending is found by its chapter, whatever it is called', () => {
  for (const t of ['Credits', 'End Credits', 'ED', 'Ending', 'Outro', 'ED: Lost in Paradise', 'Ending 2', 'Closing Credits', 'credits start', 'Ending Theme', 'Générique de fin', 'The Ending'])
    assert.deepEqual(first(ch([0, 90, 'Opening'], [90, 1300, 'Episode'], [1300, 1390, t], [1390, 1440, 'Preview'])), { from: 1300, to: Infinity, why: 'chapter' }, t);
});
test('names that only sound like it, and credits at the start, are left alone', () => {
  for (const t of ['Edward arrives', 'An Ending for Two', 'Chapter 7', 'Credit where it is due', 'The End of the World'])
    assert.equal(first(ch([0, 1300, 'A'], [1300, 1440, t])).why, 'usual', t);
  assert.equal(first(ch([0, 60, 'Opening Credits'], [60, 1440, 'Episode'])).why, 'usual');
  assert.equal(first(ch([0, 900, 'A'], [900, 1440, 'Ending'])).why, 'usual', 'nine minutes before the end of 24: not the credits');
});
test('unnamed chapters: one of 90 seconds close to the end is an anime ending, others say nothing', () => {
  assert.deepEqual(first(ch([0, 90, 'Chapter 1'], [90, 1290, 'Chapter 2'], [1290, 1380, 'Chapter 3'], [1380, 1440, 'Chapter 4'])).why, 'chapter');
  assert.equal(first(ch([0, 700, ''], [700, 1440, ''])).why, 'usual');
  assert.equal(first(ch([0, 1050, '1'], [1050, 1140, '2'], [1140, 1440, '3'])).why, 'usual', 'too far from the end');
});
test('a story that goes on after the ending: the offer goes with the ending and comes back at the very end', () => {
  const w = NextUp.plan({ duration: 1440, chapters: ch([0, 1200, 'Part B'], [1200, 1290, 'Ending'], [1290, 1440, 'Part C']) });
  assert.deepEqual(w.map((x) => [x.from, x.to]), [[1200, 1290], [1420, Infinity]]);
  assert.equal(NextUp.at(w, 1199), null); assert.ok(NextUp.at(w, 1250)); assert.equal(NextUp.at(w, 1300), null); assert.ok(NextUp.at(w, 1441));
});
test('without anything to go by it is late rather than early', () => {
  assert.deepEqual([20, 24, 45, 60].map((m) => Math.round(NextUp.usual(m * 60))), [48, 58, 90, 90]);
  assert.deepEqual(NextUp.plan({ duration: 0 }), []); assert.deepEqual(NextUp.plan({ duration: 30 }), []);
  assert.deepEqual(NextUp.plan({ duration: NaN, chapters: null }), []);
});
test('it learns from where the viewer goes on, and giving up on an episode teaches it nothing', () => {
  let s = NextUp.learn(undefined, { left: 150, duration: 1440, offered: 0 });
  assert.deepEqual(first([], 1440, NextUp.learned(s)), { from: 1290, to: Infinity, why: 'learned' });
  assert.deepEqual(NextUp.learn(s, { left: 900, duration: 1440 }), s, 'nine minutes in: given up on');
  assert.deepEqual(NextUp.learn(s, { left: 2, duration: 1440 }), s);
  s = NextUp.learn(s, { left: 280, duration: 1440 });
  assert.equal(NextUp.learned(s), 150, 'one odd evening does not bring it up early');
});
test('pressing the offer itself does not push it later, episode after episode', () => {
  let s = NextUp.learn([], { left: 150, duration: 1440 });
  for (let i = 0; i < 12; i++) s = NextUp.learn(s, { left: NextUp.learned(s) - 6, duration: 1440, offered: NextUp.learned(s) });
  assert.equal(NextUp.learned(s), 150);
  for (let i = 0; i < 2; i++) s = NextUp.learn(s, { left: 90, duration: 1440, offered: NextUp.learned(s) });
  assert.equal(NextUp.learned(s), 90, 'left standing for a minute, twice: it came too early');
});
test('what is kept in the window can be anything', () => {
  assert.equal(NextUp.learned(null), 0); assert.equal(NextUp.learned(['x', null, 3]), 0); assert.deepEqual(NextUp.learn('x', { left: 60, duration: 1440 }), [60]);
});

test('the ending song, recognized by its sound, says when; what the file says goes first, a habit after it', () => {
  const d = 1420, song = { from: 1300, to: 1390 };
  assert.deepEqual(NextUp.plan({ duration: d, song, learned: 60 }), [{ from: 1300, to: Infinity, why: 'song' }]);
  assert.equal(NextUp.plan({ duration: d, song, chapters: [{ title: 'Ending', start: 1290, end: 1380 }] })[0].why, 'chapter');
  assert.deepEqual(NextUp.plan({ duration: d, song: { from: 1200, to: 1290 } }), [{ from: 1200, to: 1290, why: 'song' }, { from: 1400, to: Infinity, why: 'end' }], 'the story goes on after it');
  assert.equal(NextUp.plan({ duration: d, song: { from: 300, to: 390 }, learned: 60 })[0].why, 'learned', 'a song in the middle is no ending');
});
