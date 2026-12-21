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
