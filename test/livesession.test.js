'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const hls = require('../src/lib/hls');

// An event slot before its event: a finished playlist holding a few seconds of a "coming up" card
test('hls: a finished playlist is reported as complete (a placeholder, not a live channel)', async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('.m3u8')) { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end(req.url.includes('card') ? '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\ns0.ts\n#EXT-X-ENDLIST\n' : '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:4.0,\ns7.ts\n#EXTINF:4.0,\ns8.ts\n'); }
    res.writeHead(200); res.end(Buffer.alloc(188 * 4, 0x47));
  });
  await new Promise((r) => srv.listen(0, r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const ac = new AbortController(); t.after(() => ac.abort());
  assert.equal((await hls.open(`${base}/card.m3u8`, { signal: ac.signal })).complete, true);
  assert.equal((await hls.open(`${base}/live.m3u8`, { signal: ac.signal })).complete, false);
});
