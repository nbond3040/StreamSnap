'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const source = require('../src/lib/source');

const SIZE = source.HEAD + 20 * 1024 * 1024;
const file = crypto.randomBytes(SIZE);

function provider() {
  const log = [];
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (req.url.includes('dead')) { res.writeHead(403); return res.end(); }
    const a = m ? +m[1] : 0, b = m && m[2] ? Math.min(+m[2], SIZE - 1) : SIZE - 1;
    log.push(a);
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/x-matroska', 'content-length': b - a + 1, ...(m ? { 'content-range': `bytes ${a}-${b}/${SIZE}` } : {}) });
    res.end(file.subarray(a, b + 1));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, log, url: `http://127.0.0.1:${srv.address().port}/f` })));
}
function local(key, opts) {
  const srv = http.createServer((req, res) => source.serve(req, res, key, opts));
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}/` })));
}
async function get(url, range) {
  const r = await fetch(url, { headers: range ? { range } : {} });
  return { status: r.status, cr: r.headers.get('content-range'), body: Buffer.from(await r.arrayBuffer()) };
}

test('local source: every range comes back byte-exact, and the start and end of the file are fetched only once', async () => {
  const p = await provider();
  let fresh = 0;
  const opts = { getUrl: async (f) => { if (f) fresh++; return p.url; } };
  const l = await local('k1', opts);
  try {
    const cases = [[0, 999], [100, source.HEAD + 5000], [source.HEAD + 1234, source.HEAD + 99999], [SIZE - 300, null], [SIZE - source.TAIL - 10, null], [5, null]];
    for (const [a, b] of cases) {
      const r = await get(l.url, `bytes=${a}-${b == null ? '' : b}`);
      const end = b == null ? SIZE - 1 : b;
      assert.equal(r.status, 206);
      assert.equal(r.cr, `bytes ${a}-${end}/${SIZE}`);
      assert.ok(r.body.equals(file.subarray(a, end + 1)), `bytes ${a}-${end} match`);
    }
    const before = p.log.length;
    // an ffmpeg re-open: start of the file, the index at the end, the start again, then the position wanted
    await get(l.url, 'bytes=0-300000');
    await get(l.url, `bytes=${SIZE - 2000}-`);
    await get(l.url, 'bytes=500000-600000');
    await get(l.url, `bytes=${source.HEAD + 7 * 1024 * 1024}-${source.HEAD + 8 * 1024 * 1024}`);
    assert.equal(p.log.length - before, 1, 'only the position itself went to the provider');
    assert.equal(fresh, 0);
    assert.equal((await get(l.url, `bytes=${SIZE + 5}-`)).status, 416);
  } finally { source.drop('k1'); p.srv.close(); l.srv.close(); }
});

test('local source: a stale provider link is replaced with a fresh one', async () => {
  const p = await provider();
  let fresh = 0;
  const l = await local('k2', { getUrl: async (f) => { if (f) { fresh++; return p.url; } return p.url + 'dead'; } });
  try {
    const r = await get(l.url, 'bytes=10-20');
    assert.ok(r.body.equals(file.subarray(10, 21)));
    assert.ok(fresh >= 1);
  } finally { source.drop('k2'); p.srv.close(); l.srv.close(); }
});

test('local source: a provider without range support is not cached (the caller passes it through)', async () => {
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-length': 10 }); res.end('0123456789'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const e = await source.warm('k3', { getUrl: async () => `http://127.0.0.1:${srv.address().port}/` });
    assert.equal(e, null);
  } finally { srv.close(); }
});

test('range header parsing', () => {
  assert.deepEqual(source.parseRange('bytes=0-'), { s: 0, e: null });
  assert.deepEqual(source.parseRange('bytes=5-9'), { s: 5, e: 9 });
  assert.deepEqual(source.parseRange('bytes=-500'), { suffix: 500 });
  assert.equal(source.parseRange('bytes=1-2,5-6'), null);
  assert.equal(source.parseRange(undefined), null);
});
