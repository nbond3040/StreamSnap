'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sscq-'));
const cq = require('../src/lib/chanquality');
const nba = require('../src/lib/nba');

function ts(size, fps, kbps, secs = 3) {
  const f = path.join(process.env.STREAMSNAP_HOME, `${size}-${fps}.ts`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=${fps}:d=${secs}`, '-f', 'lavfi', '-i', `sine=d=${secs}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps}k`, '-c:a', 'aac', '-f', 'mpegts', f]);
  return fs.readFileSync(f);
}

test('a channel is measured from its own stream: size, frame rate and bitrate (from the video timestamps, not arrival time)', async (t) => {
  let a, b;
  try { a = ts('1280x720', 30, 3500); b = ts('1920x1080', 60, 9000); } catch { return t.skip('ffmpeg with libx264 not available'); }
  const qa = await cq.analyze(a), qb = await cq.analyze(b);
  assert.deepEqual([qa.height, qa.fps, qa.video], [720, 30, 'h264']);
  assert.deepEqual([qb.height, qb.fps], [1080, 60]);
  assert.ok(qa.kbps > 2500 && qa.kbps < 5000, `720p measured at ${qa.kbps} kbit/s`);
  assert.ok(qb.kbps > 6500 && qb.kbps < 12000, `1080p measured at ${qb.kbps} kbit/s`);
});

test('ranking points and labels: 1080p60 at 10 Mbit/s well ahead of 720p30 at 3.5 Mbit/s; 1080i counts for less than 1080p', () => {
  const p1080 = cq.points({ height: 1080, fps: 60, kbps: 10000 }), p720 = cq.points({ height: 720, fps: 30, kbps: 3500 });
  assert.ok(p1080 - p720 > 15, `${p1080} vs ${p720}`);
  assert.ok(cq.points({ height: 1080, fps: 30, interlaced: true, kbps: 8000 }) < cq.points({ height: 1080, fps: 30, kbps: 8000 }));
  assert.ok(cq.points({ height: 2160, fps: 60, kbps: 40000 }) <= 56, 'quality can never outweigh what a channel carries (the match tiers are 35-140)');
  assert.equal(cq.label({ height: 1080, fps: 60, kbps: 10000 }), '1080p60 · 10 Mbit/s');
  assert.equal(cq.label({ height: 720, fps: 30, kbps: 3500 }), '720p30 · 3.5 Mbit/s');
  assert.equal(cq.label({ height: 1080, fps: 30, interlaced: true, kbps: 0 }), '1080i30');
});

test('the game card ranks the same game\'s channels by what they really send', () => {
  const team = (name, nick, abbr) => ({ name, nick, abbr });
  const game = { home: team('Brooklyn Nets', 'Nets', 'BKN'), away: team('Charlotte Hornets', 'Hornets', 'CHA'), broadcasts: [], start: Date.UTC(2026, 10, 28, 22, 0) };   // (the date the slots below are named for)
  const list = [{ id: 1955374, num: 1, name: 'CHA - HORNETS VS BKN - NETS | Sat 28 Nov 17:00 EST (US) | 8K EXCLUSIVE | US: NBA' },
    { id: 836372, num: 2, name: 'Charlotte Hornets vs Brooklyn Nets @ Nov 28 6:00 PM :NBA  02' }];
  const before = nba.matchChannels(game, list);
  assert.equal(before[0].id, 1955374, 'by name alone the first listed wins');
  cq.record(1955374, { height: 720, fps: 30, kbps: 3500, video: 'h264' }, 'test');
  cq.record(836372, { height: 1080, fps: 60, kbps: 10000, video: 'h264' }, 'test');
  const after = nba.rankByQuality(nba.matchChannels(game, list), cq);
  assert.deepEqual(after.map((c) => c.id), [836372, 1955374]);
  assert.equal(after[0].quality, '1080p60 · 10 Mbit/s');
  // the network listed for the game carries it as surely as the game's own channel: between those the picture decides (on Dec 18 a
  // 720p game channel at 4.9 Mbit/s ranked over a 1080p60 copy at 9.5); a channel that is only NBA-ish never jumps above them
  cq.record(77, { height: 2160, fps: 60, kbps: 40000 }, 'test');
  cq.record(78, { height: 2160, fps: 60, kbps: 40000 }, 'test');
  const net = nba.rankByQuality(nba.matchChannels({ ...game, broadcasts: ['ESPN'] }, [...list, { id: 77, num: 3, name: 'US| ESPN 4K' }, { id: 78, num: 4, name: 'US| NBA LEAGUE 4K' }]), cq);
  assert.deepEqual(net.map((c) => c.id), [77, 836372, 1955374, 78]);
});
