'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const lines = require('../src/lib/lines');

const serve = async (t, handler) => {
  let conns = 0;
  const srv = http.createServer(handler);
  srv.on('connection', () => conns++);
  srv.keepAliveTimeout = 60000;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}/`, srv, conns: () => conns };
};

test('one line per provider, used again', async (t) => {
  let ua = '';
  const s = await serve(t, (req, res) => { ua = req.headers['user-agent']; res.end('ok'); });
  for (let i = 0; i < 4; i++) { assert.equal(await (await lines.get(0, s.url)).text(), 'ok'); await new Promise((r) => setTimeout(r, 20)); }
  assert.equal(s.conns(), 1);
  assert.match(ua, /VLC/);
  lines.letGo(0);
  assert.ok(lines._lines.get(0).timer, 'let go in a few seconds');
  await (await lines.get(0, s.url)).text();
  assert.equal(lines._lines.get(0).timer, null, 'unless the next channel uses it');
});

test('a line the provider closed meanwhile: asked once more on a fresh one; a stopped request is not', async (t) => {
  let n = 0;
  const s = await serve(t, (req, res) => { n++; if (n === 2) return req.socket.destroy(); res.end(String(n)); });
  assert.equal(await (await lines.get(1, s.url)).text(), '1');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await (await lines.get(1, s.url)).text(), '3');
  const ac = new AbortController(); ac.abort();
  await assert.rejects(lines.get(1, s.url, { signal: ac.signal }));
  assert.equal(n, 3);
});
