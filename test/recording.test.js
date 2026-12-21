'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ssrec-'));
process.env.STREAMSNAP_REC_SILENT_MS = '300';
fs.writeFileSync(path.join(process.env.STREAMSNAP_HOME, 'config.json'), JSON.stringify({ downloadDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ssrecdl-')) }));
const offline = require('../src/lib/offline');
const until = async (f, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { if (f()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
const rec = (title) => offline.list().recordings.find((r) => r.title === title);

test('recording: a provider that goes silent is connected again', async (t) => {
  let n = 0;
  const srv = http.createServer((q, r) => { n++; r.writeHead(200); r.write(Buffer.alloc(200000)); });   // then nothing, the line left open
  await new Promise((r) => srv.listen(0, r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  offline.schedule({ channelId: 5, name: 'silent', start: Date.now(), end: Date.now() + 3600000 });
  offline.tick({ liveUrlFor: () => `http://127.0.0.1:${srv.address().port}/x.ts` });
  assert.ok(await until(() => n >= 2), 'it used to wait for the rest of the programme');
  offline.stopRecording(rec('silent').id);
  assert.ok(await until(() => !offline.active.size));
});

test('recording: a full disk ends the recording with its reason, not the whole server', { skip: !fs.existsSync('/dev/full') }, async (t) => {
  const srv = http.createServer((q, r) => { r.writeHead(200); const i = setInterval(() => r.write(Buffer.alloc(200000)), 20); r.on('close', () => clearInterval(i)); });
  await new Promise((r) => srv.listen(0, r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const real = fs.createWriteStream; fs.createWriteStream = () => real('/dev/full'); t.after(() => { fs.createWriteStream = real; });
  offline.schedule({ channelId: 6, name: 'full disk', start: Date.now(), end: Date.now() + 3600000 });
  offline.tick({ liveUrlFor: () => `http://127.0.0.1:${srv.address().port}/x.ts` });
  assert.ok(await until(() => rec('full disk').status === 'error'));
  assert.match(rec('full disk').error, /disk is full/);
  assert.equal(offline.active.size, 0);
});
