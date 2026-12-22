'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sslivecfg-'));
process.env.STREAMSNAP_HOME = home;
const config = require('../src/lib/config');

test('one way to play: the old Simple and Full choice is gone from a config that had it', () => {
  const f = path.join(config.dir, 'config.json');
  fs.writeFileSync(f, JSON.stringify({ livePlayback: 'simple', livePlaybackSet: true, liveBackup: 'on' }));
  assert.ok(!('livePlayback' in config.loadConfig()));
  config.saveConfig({ livePlayback: 'full', liveVsr: true });
  assert.ok(!/livePlayback/.test(fs.readFileSync(f, 'utf8')));
  assert.equal(config.loadConfig().liveVsr, true);
});

test('60 fps channels put at 30 by an earlier rule are back at 60; a cut by the present one stays', () => {
  const f = path.join(config.dir, 'config.json');
  fs.writeFileSync(f, JSON.stringify({ liveFpsCut: true, liveFpsCutAt: Date.now() }));
  assert.equal(config.loadConfig().liveFpsCut, false, 'one burst was enough then, also from a window out of sight');
  config.saveConfig({ liveFpsCut: true });
  assert.equal(config.loadConfig().liveFpsCut, true);
  config.saveConfig({ liveVsr: true });
  assert.equal(config.loadConfig().liveFpsCut, true);
  config.saveConfig({ liveFpsCut: false });
  assert.equal(config.loadConfig().liveFpsCut, false);
});
