'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sslivecfg-'));
process.env.STREAMSNAP_HOME = home;
const config = require('../src/lib/config');

test('playback goes back to simple once, and stays where the viewer puts it after that', () => {
  fs.writeFileSync(path.join(config.dir, 'config.json'), JSON.stringify({ livePlayback: 'full', liveFpsCut: true }));
  assert.equal(config.loadConfig().livePlayback, 'simple');
  assert.equal(config.loadConfig().liveFpsCut, false, 'the 30 fps note from before is measured afresh');
  config.saveConfig({ liveVsr: true });
  assert.equal(config.loadConfig().livePlayback, 'simple');
  config.saveConfig({ livePlayback: 'full' });
  assert.equal(config.loadConfig().livePlayback, 'full');
  config.saveConfig({ liveFpsCut: true });
  assert.equal(config.loadConfig().liveFpsCut, true);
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
