'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const mkv = require('../src/lib/mkvsubs');
const { SubPics } = require('../public/subpics');

// ---- a small MKV written by hand: every kind of caption track, with a filler video track around them ----
const size = (n) => { const b = Buffer.alloc(8); b.writeUInt32BE(0x01000000 + Math.floor(n / 2 ** 32), 0); b.writeUInt32BE(n >>> 0, 4); return b; };
const el = (id, ...body) => { const b = Buffer.concat(body.map((x) => (Buffer.isBuffer(x) ? x : typeof x === 'string' ? Buffer.from(x) : num(x)))); return Buffer.concat([Buffer.from(id, 'hex'), size(b.length), b]); };
const num = (n) => { let h = n.toString(16); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex'); };
const block = (track, rel, data) => { const h = Buffer.alloc(4); h[0] = 0x80 | track; h.writeInt16BE(rel, 1); return Buffer.concat([h, data]); };
const track = (n, type, codec, lang, extra = []) => el('AE', el('D7', n), el('83', type), el('86', codec), ...(lang ? [el('22B59C', lang)] : []), ...extra);
const pgsSet = (state, objects) => { const p = Buffer.from([0x16, 0, 11, 7, 128, 4, 56, 0x10, 0, 0, state, 0, 0, objects]); return p; };

function build({ clusters = 40, unknown = false } = {}) {
  const zlibbed = el('6D80', el('6240', el('5031', 0), el('5032', 1), el('5033', 0), el('5034', el('4254', 0))));
  const tracks = el('1654AE6B', track(1, 1, 'V_MPEG4/ISO/AVC', ''), track(2, 0x11, 'S_TEXT/UTF8', 'eng', [el('536E', 'Plain')]), track(3, 0x11, 'S_TEXT/ASS', 'und', [el('63A2', '[Script Info]\n[V4+ Styles]\nStyle: Default,Arial,20\n'), el('88', 0), zlibbed]),
    track(4, 0x11, 'S_HDMV/PGS', 'fre', [el('55AA', 1)]), track(5, 0x11, 'S_DVBSUB', 'ger'));
  const parts = [], list = [];
  let filler = 7;
  for (let c = 0; c < clusters; c++) {
    const t = c * 2000, junk = Buffer.alloc(3000 + (c * 977) % 5000); for (let i = 0; i < junk.length; i++) junk[i] = (filler = (filler * 1103515245 + 12345) & 0x7fffffff) & 255;
    // (a stretch of picture that looks like the start of a cluster: must not be taken for one)
    Buffer.from('1F43B675', 'hex').copy(junk, 100);
    parts.push(el('1F43B675', el('E7', t), el('A3', Buffer.concat([block(1, 0, junk)])), el('A0', el('A1', block(2, 250, Buffer.from(`line ${c}`))), el('9B', 1500)),
      el('A0', el('A1', block(3, 500, zlib.deflateSync(Buffer.from(`${c},0,Default,,0,0,0,,styled ${c}, with a comma`)))), el('9B', 1000)), el('A3', block(4, 700, c % 2 ? pgsSet(0, 0) : pgsSet(0x80, 1))), el('A3', block(1, 900, junk))));
    list.push(t);
  }
  const body = Buffer.concat([el('1549A966', el('2AD7B1', 1000000)), tracks, el('1941A469', el('61A7', el('466E', 'Shown.ttf'), el('465C', Buffer.alloc(500, 5))), el('61A7', el('466E', 'cover.jpg'), el('465C', Buffer.alloc(900, 6)))), ...parts,
    el('1C53BB6B', ...list.map((t) => el('BB', el('B3', t + 250), el('B7', el('F7', 2), el('F1', 0)))))]);
  const seg = unknown ? Buffer.concat([Buffer.from('18538067', 'hex'), Buffer.from('01FFFFFFFFFFFFFF', 'hex'), body]) : el('18538067', body);
  return Buffer.concat([el('1A45DFA3', el('4282', 'matroska')), seg]);
}
const feed = (ref, buf, from, to, step) => { const t = mkv.tap(ref, from); for (let i = from; i < to;) { const n = Math.min(to - i, step()); t(buf.subarray(i, i + n)); i += n; } };

test('captions from the passing video: every kind of track, in pieces of any size', () => {
  for (const [name, step, unknown] of [['big', () => 1 << 20], ['one by one', () => 1], ['odd', () => 1 + Math.floor(Math.random() * 700)], ['length not given', () => 4096, true]]) {
    const f = build({ unknown }); mkv.forget('r'); feed('r', f, 0, f.length, step);
    const t = mkv.tracks('r');
    assert.deepEqual(t.map((x) => [x.kind, x.lang, x.title, x.default, x.forced]), [['text', 'eng', 'Plain', true, false], ['ass', '', '', false, false], ['pgs', 'fre', '', true, true], ['', 'ger', '', true, false]], name);
    const a = mkv.read('r', 0), b = mkv.read('r', 1), c = mkv.read('r', 2);
    assert.equal(a.next, 40, name); assert.deepEqual(a.list[7], { start: 14.25, end: 15.75, text: 'line 7' });
    assert.deepEqual(b.list[3], { start: 6.5, end: 7.5, text: '3,0,Default,,0,0,0,,styled 3, with a comma' }); assert.match(b.head, /V4\+ Styles/); assert.deepEqual(b.fonts, ['Shown.ttf']);
    assert.deepEqual(c.list.slice(0, 2), [{ start: 0.7, end: null, id: 0, clear: false, fresh: true }, { start: 2.7, end: null, id: 1, clear: true, fresh: false }]);
    assert.equal(mkv.font('r', 0).length, 500); assert.equal(mkv.picture('r', 2, 1)[0], 0x16); assert.equal(mkv.read('r', 3), null);
    assert.deepEqual(mkv.starts('r', 0).at.slice(0, 2), [0.25, 2.25]); assert.equal(mkv.starts('r', 0).whole, true);
    assert.deepEqual(mkv.read('r', 0, 39).list.map((x) => x.text), ['line 39']);
  }
});

test('captions after a jump: found from any byte on, nothing twice, nothing made up', () => {
  const f = build();
  for (let k = 0; k < 60; k++) {
    const ref = 'j' + k, head = f.indexOf(Buffer.from('1F43B675', 'hex'));
    feed(ref, f, 0, head, () => 5000);
    const from = head + Math.floor(Math.random() * (f.length - head - 20000)); feed(ref, f, from, f.length, () => 1 + Math.floor(Math.random() * 9000));
    const got = mkv.read(ref, 0).list, first = got.length ? Number(got[0].text.slice(5)) : 40;
    assert.deepEqual(got.map((x) => [x.text, x.start]), Array.from({ length: 40 - first }, (_, i) => [`line ${first + i}`, (first + i) * 2 + 0.25]), `from byte ${from}`);
    const mark = f.lastIndexOf(Buffer.from(`line ${first - 1}`), from + 1); assert.ok(first === 0 || mark < from || first * 1 === 0 || f.indexOf(Buffer.from(`line ${first - 1}`)) - from < 9000, 'at most the stretch it landed in is missed');
    feed(ref, f, from, f.length, () => 4000);                                    // the same part once more
    assert.equal(mkv.read(ref, 0).list.length, got.length);
    mkv.forget(ref);
  }
});

test('captions: a file that is no MKV, and damaged ones, never get in the way of the video', () => {
  mkv.tap('mp4', 0)(Buffer.from('000000206674797069736f6d0000020069736f6d69736f32', 'hex'));
  assert.equal(mkv.isMkv('mp4'), false); assert.equal(mkv.isMkv('never'), null);
  const f = build();
  for (let k = 0; k < 40; k++) {
    const g = Buffer.from(f); for (let i = 0; i < 30; i++) g[60 + Math.floor(Math.random() * (g.length - 60))] = Math.floor(Math.random() * 256);
    assert.doesNotThrow(() => { feed('d' + k, g, 0, g.length, () => 3000); mkv.tracks('d' + k); mkv.starts('d' + k, 0); }); mkv.forget('d' + k);
  }
});

test('captions: with ffmpeg, the same lines as in the file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-mkvsubs-'));
  const srt = Array.from({ length: 12 }, (_, i) => `${i + 1}\n00:00:${String(i).padStart(2, '0')},100 --> 00:00:${String(i).padStart(2, '0')},900\nLine ${i}\n`).join('\n');
  fs.writeFileSync(path.join(dir, 's.srt'), srt);
  try { execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=d=12:s=160x90:r=24', '-i', path.join(dir, 's.srt'), '-map', '0', '-map', '1', '-map', '1', '-c:v', 'mpeg4', '-c:s:0', 'srt', '-c:s:1', 'ass', '-metadata:s:s:0', 'language=eng', path.join(dir, 'x.mkv')]); } catch { return t.skip('ffmpeg not available'); }
  const f = fs.readFileSync(path.join(dir, 'x.mkv')); feed('ff', f, 0, f.length, () => 7777);
  assert.deepEqual(mkv.read('ff', 0).list.map((x) => [x.start, x.end, x.text]), Array.from({ length: 12 }, (_, i) => [i + 0.1, i + 0.9, `Line ${i}`]).map(([a, b, c]) => [Math.round(a * 1000) / 1000, Math.round(b * 1000) / 1000, c]));
  assert.match(mkv.read('ff', 1).list[4].text, /,Line 4$/);
});

test('picture captions: Blu-ray and DVD are decoded to the dots in the file', () => {
  const seg = (type, ...b) => { const d = Buffer.from(b); return Buffer.concat([Buffer.from([type, d.length >> 8, d.length & 255]), d]); };
  // 4x2: white white - - / black (a run of three) white
  const rle = [1, 1, 0, 2, 0, 0, 0, 0x83, 2, 1, 0, 0], n = rle.length + 4;
  const set = Buffer.concat([seg(0x16, 7, 128, 4, 56, 0x10, 0, 0, 0x80, 0, 0, 1, 0, 0, 0, 0, 0, 100, 3, 0), seg(0x14, 0, 0, 1, 235, 128, 128, 255, 2, 16, 128, 128, 200), seg(0x15, 0, 0, 0, 0xc0, 0, n >> 8, n & 255, 0, 4, 0, 2, ...rle), seg(0x80)]);
  const p = SubPics.pgs([set]); assert.deepEqual([p.w, p.h, p.pics.length], [1920, 1080, 1]);
  const q = p.pics[0], dot = (x, y) => [...q.rgba.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4)];
  assert.deepEqual([q.x, q.y, q.w, q.h], [100, 768, 4, 2]);
  assert.deepEqual([dot(0, 0), dot(2, 0)[3], dot(0, 1), dot(3, 1)], [[255, 255, 255, 255], 0, [0, 0, 0, 200], [255, 255, 255, 255]]);
  assert.equal(SubPics.pgs([Buffer.from([0x16, 0])]), null);
  // DVD: 4x2, first line color 1 all along, second line two of color 2 then nothing
  const row1 = [0x11], row2 = [0x0a, 0x00, 0x00];
  const ctl = [0, 0, 0, 0, 0x01, 0x03, 0x32, 0x10, 0x04, 0x0f, 0xf0, 0x05, 0x00, 0xa0, 0x0d, 0x01, 0x40, 0x15, 0x06, 0, 4, 0, 5, 0xff], at = 4 + row1.length + row2.length;
  ctl[2] = 0; ctl[3] = at + ctl.length; const end = [0, 176, 0, at + ctl.length, 0x02, 0xff];
  const all = Buffer.from([0, 0, 0, at, ...row1, ...row2, ...ctl, ...end]);
  const d = SubPics.dvd(all, 'size: 720x480\npalette: 000000, ffffff, ff0000, 00ff00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0\n');
  assert.deepEqual([d.pics[0].x, d.pics[0].y, d.pics[0].w, d.pics[0].h, Math.round(d.stop)], [10, 20, 4, 2, 2]);
  assert.deepEqual([...d.pics[0].rgba.subarray(0, 4)], [255, 255, 255, 255]);
});
