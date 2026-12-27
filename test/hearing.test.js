'use strict';
// Lining downloaded captions up by the voices: taking the sound out of a stream, and finding where the captions belong.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Mp4Sound } = require('../public/hearing');
const { Speech } = require('../public/speech');
const { compatArgs, hearArgs } = require('../src/server');

const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-hear-')), src = path.join(dir, 'src.mkv'), out = path.join(dir, 'out.mp4');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const film = () => { if (!fs.existsSync(src)) assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=192x108:r=24', '-f', 'lavfi', '-i', 'sine=f=300:sample_rate=48000', '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '120', '-bf', '3', '-c:a', 'ac3', src]).status, 0); };
const packets = (bytes, piece) => { const got = []; let config = null; const read = Mp4Sound({ config: (c) => { config = c; }, packet: (t, d) => got.push([t, d.length]) }); for (let i = 0; i < bytes.length; i += piece) read(bytes.subarray(i, i + piece)); return { got, config }; };

test('the sound comes out of a converted stream whole, with the film’s times, wherever the pieces are cut', { skip: !haveFfmpeg && 'ffmpeg not installed' }, () => {
  film();
  const { args } = compatArgs(src, { video: 'h264', eightBit: true, audio: 'ac3', audioIndex: 0, height: 108 }, { t: 12, clock: true }); args[args.length - 1] = out;
  assert.equal(spawnSync('ffmpeg', ['-y', ...args]).status, 0);
  const want = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'packet=pts_time,size', '-of', 'csv=p=0', out]).stdout.toString().trim().split('\n').map((l) => l.split(',').map(Number));
  const bytes = new Uint8Array(fs.readFileSync(out));
  for (const piece of [7, 4099, 1 << 20]) {
    const { got, config } = packets(bytes, piece);
    assert.equal(got.length, want.length); assert.equal(config.codec, 'opus'); assert.equal(config.numberOfChannels, 2);
    assert.ok(got.every(([t, n], i) => n === want[i][1] && Math.abs(t + 10 - want[i][0]) < 0.001), `pieces of ${piece}`);
  }
});

test('the sound asked for by itself says which moment of the film it is', { skip: !haveFfmpeg && 'ffmpeg not installed' }, () => {
  film();
  for (const t of [0, 25]) {
    const args = hearArgs(src, { audioIndex: 0 }, t); args[args.length - 1] = out;
    assert.equal(spawnSync('ffmpeg', ['-y', ...args]).status, 0);
    const { got } = packets(new Uint8Array(fs.readFileSync(out)), 65536);
    assert.ok(Math.abs(got[0][0] - t) < 0.06, `asked for ${t}, says ${got[0][0]}`); assert.ok(Math.abs(got[got.length - 1][0] - 40) < 0.1);
  }
});

// A made-up film: a voice (120-200 Hz with its overtones, four syllables a second) says the lines, over a hum and noise.
let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const script = (secs) => { const l = []; for (let t = 2 + rnd() * 4; t < secs - 4;) { const n = 12 + Math.floor(rnd() * 40); l.push({ start: t, end: t + 0.6 + n * 0.075, text: 'x'.repeat(n) }); t += 0.6 + n * 0.075 + (rnd() < 0.3 ? 4 + rnd() * 9 : 0.4 + rnd() * 1.5); } return l; };
function heard(lines, from, to) {
  const ear = Speech.Ear(), SR = Speech.SR;
  for (let s = from; s < to; s++) {
    const x = new Float32Array(SR);
    for (let i = 0; i < SR; i++) {
      const t = s + i / SR; let v = (rnd() - 0.5) * 0.03 + 0.01 * Math.sin(2 * Math.PI * 330 * t);
      const l = lines.find((c) => t >= c.start && t < c.start + c.text.length * 0.065);
      if (l) { const f = 120 + (l.text.length % 5) * 16; let w = 0; for (let k = 2; k < 9; k++) w += Math.sin(2 * Math.PI * f * k * t) / k; v += w * 0.16 * Math.max(0, Math.sin(2 * Math.PI * 4 * (t - l.start))); }
      x[i] = v;
    }
    ear.add(x, s);
  }
  return ear;
}
test('captions that are off are found by the voices; ones that belong to something else are not', () => {
  const lines = script(900), ear = heard(lines, 300, 560), moved = (by, k = 1) => lines.map((c) => ({ ...c, start: c.start / k + by, end: c.end / k + by }));
  assert.ok(Math.abs(ear.secs - 260) < 1);
  for (const by of [0, -0.75, 1.75, -21]) { const r = ear.lineUp(moved(by), 440); assert.ok(Math.abs(r.offset + by) < 0.3 && r.margin > 2.5 && r.agree === 3 && Speech.sure(r), `${by}: ${JSON.stringify(r)}`); }
  // made for a film at another speed: the speed is found too (lines near the moment land where they belong)
  const k = 23.976 / 25, r = ear.lineUp(moved(0, k), 440, { scales: [1, k, 1 / k] }), x = lines.find((c) => c.start > 440).start; assert.ok(Math.abs(x / k * r.scale + r.offset - x) < 0.35 && r.margin > 2.5, JSON.stringify(r));
  for (let i = 0; i < 5; i++) { const w = ear.lineUp(script(900), 440); assert.ok(!Speech.sure(w), `someone else's captions: ${JSON.stringify(w)}`); }
  // lines in one corner of the sound only: however well they fit there, that is no proof
  const corner = ear.lineUp(moved(1.75).filter((c) => c.start < 385), 440); assert.ok(corner.margin > 2.5 && corner.lines >= 10 && !Speech.sure(corner), JSON.stringify(corner));
  assert.equal(Speech.Ear().lineUp(lines, 440), null); assert.equal(Speech.sure(null), false);
});

test('sound that arrives after a jump, or twice, is put where it belongs and counted once', () => {
  const ear = Speech.Ear(), tone = new Float32Array(8000 * 10).map((_, i) => Math.sin(i / 5) * 0.2);
  ear.add(tone, 0); ear.add(tone, 100); const once = ear.secs; ear.add(tone, 100);
  assert.ok(Math.abs(once - 20) < 0.3); assert.equal(ear.secs, once);
});
