'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../src/lib/broadcasts');
test.beforeEach(() => B._facts.clear());

test('what two copies have to do with each other follows from what they were compared with', () => {
  B.note(1, 2, true); B.note(3, 2, true); B.note(4, 1, false); B.note(5, 1, false);
  assert.equal(B.same(1, 3), true, 'the same as the same');
  assert.equal(B.same(4, 3), false, 'different from one of them');
  assert.equal(B.same(4, 5), null, 'two that each differ from a third: nothing known (they used to pass for the same broadcast)');
  assert.equal(B.same(1, 9), null);
  assert.equal(B.same(7, 7), true);
});

test('compared again counts: a local station joins the game later; and of findings that disagree, two sounds that match', (t) => {
  let now = 1_800_000_000_000; t.mock.method(Date, 'now', () => now);
  B.note(1, 2, true); now += 1000; B.note(3, 2, false);
  assert.equal(B.same(3, 1), false);
  now += 15 * 60000; B.note(3, 2, true);
  assert.equal(B.same(3, 1), true, 'measured again: it carries the game now');
  now += 60000; B.note(4, 3, false); now += 60000; B.note(4, 1, true);
  assert.equal(B.same(4, 2), true, 'one way says the same, another different');
  B._facts.clear(); B.note(5, 1, false); now += 21 * 60000;
  assert.equal(B.same(5, 1), null, '"different" is believed for 20 minutes, then it has to be heard again');
  B.note(5, 1, true); now += 2 * 3600000;
  assert.equal(B.same(5, 1), true);
});
