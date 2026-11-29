'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');

test('live feed: the MSE type is read from the stream header, with the real H.264 profile', (t) => {
  global.window = global.window || {};
  const { LiveFeed } = require('../public/msefeed.js');
  let mp4;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssmime-'));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx264', '-profile:v', 'main', '-level', '3.0', '-c:a', 'libopus', '-strict', '-2',
      '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', path.join(dir, 'a.mp4')]);
    mp4 = fs.readFileSync(path.join(dir, 'a.mp4'));
  } catch { return t.skip('ffmpeg with libx264 not available'); }
  assert.equal(LiveFeed.mimeOf(mp4), 'video/mp4; codecs="avc1.4d401e,opus"');
  assert.equal(LiveFeed.mimeOf(mp4.subarray(0, 200)), null, 'not until the whole header is there');
});
