'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const xtream = require('../src/lib/xtream');
const providers = require('../src/lib/providers');

// two made-up providers: the same networks under their own names and ids, both numbering from 1
const fakes = {
  'http://one': { categories: async () => [{ id: '1', name: 'US| SPORTS' }], channels: async () => [{ id: 10, num: 1, name: 'US| ESPN HD', cat: '1' }, { id: 11, num: 2, name: 'US| CNN', cat: '1' }],
    liveUrl: (id, ext) => `one/${id}.${ext || 'ts'}`, epg: async (id) => [{ title: `one ${id}` }], account: async () => ({ maxConnections: 1 }) },
  'http://two': { categories: async () => [{ id: '1', name: 'US| SPORTS' }], channels: async () => [{ id: 10, num: 1, name: 'US: ESPN FHD', cat: '1' }],
    liveUrl: (id, ext) => `two/${id}.${ext || 'ts'}`, epg: async (id) => [{ title: `two ${id}` }], account: async () => ({ maxConnections: 2 }) },
};
const real = xtream.clientFor;
test.before(() => { xtream.clientFor = (c) => fakes[c.url]; });
test.after(() => { xtream.clientFor = real; });
const cfg = { xtreamUrl: 'http://one', xtreamUser: 'u', xtreamPass: 'p', xtream2Url: 'http://two', xtream2User: 'u', xtream2Pass: 'p', xtream2Name: 'Backup Co' };

test('providers: one list, ids that never collide, and back to each provider\'s own', async () => {
  const { categories, channels, providers: ps } = await providers.catalog(cfg);
  assert.deepEqual(ps.map((p) => p.label), ['Provider 1', 'Backup Co']);
  assert.deepEqual(channels.map((c) => c.id), [10, 11, providers.OFFSET + 10]);
  assert.equal(new Set(categories.map((c) => c.id)).size, 2, 'the two "US| SPORTS" stay apart');
  assert.match(categories[1].name, /· Backup Co$/);
  assert.equal(channels[2].num, 1001, 'numbers carry on after the first provider\'s');
  assert.equal(channels[2].cat, categories[1].id);
  assert.deepEqual(providers.route(providers.OFFSET + 10), { idx: 1, id: 10 });
  assert.equal(providers.liveUrl(cfg, providers.OFFSET + 10, 'm3u8'), 'two/10.m3u8');
  assert.equal(providers.liveUrl(cfg, 11), 'one/11.ts');
  assert.deepEqual(await providers.epg(cfg, providers.OFFSET + 10), [{ title: 'two 10' }]);
  assert.equal(await providers.maxConnections(cfg, 1), 2);
});

test('providers: one provider alone looks as before; a second that\'s down is left out', async () => {
  const one = await providers.catalog({ ...cfg, xtream2Url: '' });
  assert.equal(one.categories[0].name, 'US| SPORTS');
  assert.deepEqual(one.channels.map((c) => c.id), [10, 11]);
  fakes['http://two'].channels = async () => { throw new Error('down'); };
  const r = await providers.catalog(cfg);
  assert.equal(r.channels.length, 2); assert.equal(r.errors[0].label, 'Backup Co');
  assert.equal(providers.liveUrl({ ...cfg, xtream2Url: '' }, providers.OFFSET + 10), null, 'a provider that was removed');
});

test('lineup: a network\'s copies come from both providers', async () => {
  fakes['http://two'].channels = async () => [{ id: 10, num: 1, name: 'US: ESPN FHD', cat: '1' }];
  const lineup = require('../src/lib/lineup');
  const { categories, channels } = await providers.catalog(cfg);
  const espn = lineup.build(categories, channels).lineup.find((r) => r.name === 'ESPN');
  assert.deepEqual(espn.ids.sort(), [10, providers.OFFSET + 10].sort());
});
