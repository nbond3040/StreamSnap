'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ResumeWatch } = require('../public/watch');

test('the Buffering overlay goes once the picture moves on, even when the video never says "playing"', async () => {
  const video = { paused: false, readyState: 2, currentTime: 100 };
  let cleared = 0;
  const w = ResumeWatch(video, () => cleared++);
  w.start();                                   // 'waiting': the overlay is up
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(cleared, 0, 'still waiting: stays up');
  video.readyState = 4; video.currentTime = 100.1;
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(cleared, 0, 'not moved on yet');
  video.currentTime = 101.2;                   // playing again (stepped over a gap), no event
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(cleared, 1);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(cleared, 1, 'once');
  // paused by the viewer while it was up: not "playing again"
  video.paused = true; w.start(); video.currentTime = 105;
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(cleared, 1);
  w.stop();
});
