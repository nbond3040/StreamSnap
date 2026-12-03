'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');

test('subtitles: the file fingerprint, and subtitles made for the file listed first', async (t) => {
  const file = crypto.randomBytes(300000);
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(decodeURIComponent(req.url));
    if (req.url === '/file.mkv') {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
      res.writeHead(206, { 'content-range': `bytes ${a}-${b}/${file.length}` });
      return res.end(file.subarray(+a, +b + 1));
    }
    if (req.url.startsWith('/subtitles/movie/tt0000001/')) {   // with the file's details
      return res.end(JSON.stringify({ subtitles: [{ id: '1', lang: 'eng', url: 'http://x/1.srt' }, { id: '2', lang: 'spa', url: 'http://x/2.srt', m: 'h' }, { id: '3', lang: 'eng', url: 'http://x/3.srt', m: 'h' }] }));
    }
    if (req.url === '/subtitles/movie/tt0000002/filename=b.mkv.json') { res.writeHead(400); return res.end(); }   // won't take the details
    if (req.url === '/subtitles/movie/tt0000002.json') return res.end(JSON.stringify({ subtitles: [{ id: '4', lang: 'eng', url: 'http://x/4.srt' }] }));
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  process.env.STREAMSNAP_SUBS_URL = base;
  delete require.cache[require.resolve('../src/lib/subtitles')];
  const subs = require('../src/lib/subtitles');

  // all zeros: the hash is just the size
  assert.equal(subs.hashOf(131072, Buffer.alloc(65536), Buffer.alloc(65536)), (131072).toString(16).padStart(16, '0'));
  // the sum wraps at 64 bits
  assert.equal(subs.hashOf(1, Buffer.alloc(65536, 0xff), Buffer.alloc(65536)), (1n + 8192n * 0xffffffffffffffffn & 0xffffffffffffffffn).toString(16).padStart(16, '0'));
  // independently: size + every 8-byte word of the first and last 64 KB
  let want = BigInt(file.length);
  for (const off of [0, file.length - 65536]) for (let i = 0; i < 65536; i += 8) want += new DataView(file.buffer, file.byteOffset + off + i, 8).getBigUint64(0, true);
  const fp = await subs.fileHash(`${base}/file.mkv`);
  assert.deepEqual(fp, { hash: (want & 0xffffffffffffffffn).toString(16).padStart(16, '0'), size: file.length });

  const list = await subs.listSubtitles('movie', 'tt0000001', 'en', { filename: 'Some.Movie.2020.1080p.WEB-DL.mkv', size: fp.size, hash: fp.hash });
  assert.ok(seen.includes(`/subtitles/movie/tt0000001/filename=Some.Movie.2020.1080p.WEB-DL.mkv&videoSize=${fp.size}&videoHash=${fp.hash}.json`), seen.join('\n'));
  assert.deepEqual(list.map((x) => [subs._refs.get(x.ref), x.match, x.url]), [['http://x/3.srt', 'file', undefined], ['http://x/1.srt', 'title', undefined]]);   // English only, the file's own first
  assert.match(list[0].label, /made for this file/);
  // an addon that refuses the details is asked by title alone
  const plain = await subs.listSubtitles('movie', 'tt0000002', 'en', { filename: 'b.mkv' });
  assert.deepEqual(plain.map((x) => subs._refs.get(x.ref)), ['http://x/4.srt']);
});
