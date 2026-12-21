'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Xtream } = require('../src/lib/xtream');

test('xtream: the same channel list fetched again is the same array (nothing worked out from it is worked out again); a changed one isn\'t', async (t) => {
  let name = 'US| ESPN';
  t.mock.method(global, 'fetch', async (u) => Response.json(String(u).includes('categories') ? [{ category_id: '1', category_name: 'US| SPORTS' }] : [{ num: 1, stream_id: 5, name, category_id: '1' }]));
  const x = new Xtream({ url: 'http://a.example', user: 'u', pass: 'p' });
  const [a, ca] = [await x.channels(), await x.categories()]; x.cache.clear();
  assert.equal(await x.channels(), a); assert.equal(await x.categories(), ca);
  name = 'US| ESPN FHD'; x.cache.clear();
  const b = await x.channels();
  assert.notEqual(b, a); assert.equal(b[0].name, 'US| ESPN FHD');
});
