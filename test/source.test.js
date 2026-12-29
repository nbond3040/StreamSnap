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

// ---- fonts in front of the film (an MKV made by hand: header, tracks, fonts, then the film) ----
const size = (n) => { const b = Buffer.alloc(8); b.writeUIntBE(n, 2, 6); b[0] = 0x01; return b; };
const el = (id, ...body) => { const b = Buffer.concat(body.map((x) => (Buffer.isBuffer(x) ? x : Buffer.from(x)))); return Buffer.concat([Buffer.from(id, 'hex'), size(b.length), b]); };
function withFonts(fontBytes, { film = 12e6, lead = 300 } = {}) {
  const font = crypto.randomBytes(fontBytes), attachments = el('1941A469', el('61A7', el('466E', 'Hand.ttf'), el('4660', 'font/ttf'), el('465C', font)));
  const track = el('1654AE6B', el('AE', el('D7', [1]), el('83', [0x11]), el('86', 'S_TEXT/ASS'), el('63A2', '[Script Info]\n')));
  const front = Buffer.concat([el('EC', Buffer.alloc(lead)), track, attachments]), clusters = Buffer.concat([0, 1, 2, 3].map((n) => el('1F43B675', el('E7', [n]), el('EC', crypto.randomBytes(Math.round(film / 4))))));
  const head = el('1A45DFA3', el('4282', 'matroska')), all = Buffer.concat([head, Buffer.from('18538067', 'hex'), size(front.length + clusters.length), front, clusters]);
  return { all, font, at: all.indexOf(attachments), end: all.indexOf(attachments) + attachments.length };
}
/** A provider of `bytes`, in pieces of `piece`; `log`: what was asked for, and how much of it went out. */
async function providerOf(bytes, piece = 65536) {
  const log = [];
  const srv = http.createServer(async (req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range), a = +m[1], b = m[2] ? Math.min(+m[2], bytes.length - 1) : bytes.length - 1, me = { a, b, sent: 0 }; log.push(me);
    let gone = false; res.on('close', () => { gone = true; });
    res.writeHead(206, { 'content-type': 'video/x-matroska', 'content-length': b - a + 1, 'content-range': `bytes ${a}-${b}/${bytes.length}` });
    for (let i = a; i <= b && !gone; i += piece) { const x = bytes.subarray(i, Math.min(b + 1, i + piece)); me.sent += x.length; if (!res.write(x)) await new Promise((r) => { res.once('drain', r); res.once('close', r); }); else if (piece < 100) await new Promise((r) => setImmediate(r)); }
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, log, url: `http://127.0.0.1:${srv.address().port}/f` };
}

test('local source: fonts in front of the film are passed over, the film behind them is there at once, and they can be had on the side', async () => {
  const f = withFonts(20e6), p = await providerOf(f.all), l = await local('f1', { getUrl: async () => p.url });
  try {
    const head = (await get(l.url, `bytes=0-${f.at + 11}`)).body;
    assert.ok(head.subarray(0, f.at).equals(f.all.subarray(0, f.at)), 'the start of the file as it is');
    const h = head.subarray(f.at); assert.equal(h[0], 0xEC, 'where the fonts begin it says: nothing here');
    const n = Math.clz32(h[1]) - 23; let v = h[1] & (0xff >> n); for (let k = 1; k < n; k++) v = v * 256 + h[1 + k];
    assert.equal(f.at + 1 + n + v, f.end, 'and that this goes on to the first picture');
    assert.ok((await get(l.url, `bytes=${f.end - 1}-${f.end + 5e6}`)).body.subarray(1).equals(f.all.subarray(f.end, f.end + 5e6 + 1)), 'the film as it is');
    assert.ok((await get(l.url, `bytes=${f.end - 3000}-${f.end - 1}`)).body.every((x) => !x), 'of the fonts there is nothing to see');
    const inside = p.log.filter((x) => x.a > f.at && x.a < f.end).length, wasted = p.log[0].sent;
    assert.equal(inside, 0); assert.ok(wasted < 6e6, `${wasted} bytes of the start were sent`);
    const before = p.log.length; await get(l.url, 'bytes=0-1000'); await get(l.url, `bytes=${f.end - 1}-${f.end + 4e6}`); await get(l.url, `bytes=${f.all.length - 500}-`);
    assert.equal(p.log.length, before, 'opened again, nothing of that is asked for twice');
    // the fonts, as they are in the file
    const got = []; let from = 0;
    assert.equal(source.hasFonts('f1'), true);
    assert.equal(await source.fonts('f1', (at) => { from = at; return (b) => got.push(Buffer.from(b)); }), true);
    assert.equal(from, f.at); assert.ok(Buffer.concat(got).equals(f.all.subarray(f.at, f.end)));
  } finally { source.drop('f1'); p.srv.close(); l.srv.close(); }
});

test('local source: the captions reader gets those fonts too, whichever way the file is read', async () => {
  const mkvsubs = require('../src/lib/mkvsubs'), f = withFonts(3e6), p = await providerOf(f.all), l = await local('f2', { getUrl: async () => p.url, tap: (pos) => mkvsubs.tap('f2', pos) });
  try {
    await get(l.url, `bytes=0-${f.end + 1000}`);
    assert.equal(mkvsubs.tracks('f2').length, 1); assert.equal(mkvsubs.font('f2', 0), null);
    const done = mkvsubs.wantsFonts('f2'); assert.ok(done); assert.equal(mkvsubs.wantsFonts('f2'), null, 'one at a time'); assert.equal(mkvsubs.awaitsFonts('f2'), true);
    done(await source.fonts('f2', (at) => mkvsubs.tapFonts('f2', at)));
    assert.ok(mkvsubs.font('f2', 0).equals(f.font)); assert.equal(mkvsubs.awaitsFonts('f2'), false); assert.equal(mkvsubs.wantsFonts('f2'), null);
  } finally { source.drop('f2'); mkvsubs.forget('f2'); p.srv.close(); l.srv.close(); }
});

test('local source: nobody sees the fonts’ header half changed, and small attachments stay', async () => {
  const f = withFonts(700e3, { film: 200e3, lead: 40 }), p = await providerOf(f.all, 7), l = await local('f3', { getUrl: async () => p.url });
  const g = withFonts(100e3, { film: 400e3 }), q = await providerOf(g.all), k = await local('f4', { getUrl: async () => q.url });
  try {
    const r = (await get(l.url, `bytes=0-${f.at + 11}`)).body;           // (asked for while it comes in, seven bytes at a time)
    assert.equal(r[f.at], 0xEC); assert.ok(r.subarray(0, f.at).equals(f.all.subarray(0, f.at)));
    assert.ok((await get(k.url)).body.equals(g.all), 'read as a whole it is the file itself'); assert.equal(source.hasFonts('f4'), false);
  } finally { source.drop('f3'); source.drop('f4'); p.srv.closeAllConnections(); p.srv.close(); l.srv.close(); q.srv.close(); k.srv.close(); }
});

test('waiting for a slow reader leaves nothing behind on the connection', async () => {
  const p = await provider(); let res, most = 0;
  const srv = http.createServer((req, r) => { res = r; source.serve(req, r, 'slow', { getUrl: async () => p.url }); }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    const r = await new Promise((ok, no) => http.get({ port: srv.address().port, host: '127.0.0.1', headers: { range: 'bytes=0-7999999' } }, ok).on('error', no));
    let n = 0; for await (const b of r) { n += b.length; most = Math.max(most, res.listenerCount('close')); if (n % 5 === 0) await new Promise((x) => setTimeout(x, 1)); }
    assert.equal(n, 8e6);
    assert.ok(most <= 5, `${most} listeners`);
  } finally { srv.closeAllConnections(); srv.close(); p.srv.closeAllConnections(); p.srv.close(); }
});
