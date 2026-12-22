'use strict';
// The phone's colors are the desktop's: the same presets, partner hues and formulas (public/app.js, public/style.css).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const look = require('../mobile/palette');
const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8'), css = fs.readFileSync(path.join(__dirname, '../public/style.css'), 'utf8');
const from = (a, b) => app.slice(app.indexOf(a), app.indexOf(b));
const desktop = vm.runInNewContext(`${from('const COLORS', 'let appearance')}${from('const hue360', 'function applyAppearance')};({ COLORS, PAIRS, partnerOf, customPalette, secondMode })`);
const plain = (x) => JSON.parse(JSON.stringify(x));

/** A block of the stylesheet's variables worked out for given inputs, as #rrggbb. */
function sheet(selector, vars) {
  const block = css.slice(css.indexOf(selector)).match(/\{([\s\S]*?)\n\}/)[1], out = { ...vars };
  for (const [, k, v] of block.matchAll(/(--[\w-]+):([^;]+);/g)) out[k] = v;
  const value = (k) => { let v = out[k], n = 0; while (/var\(/.test(v) && n++ < 9) v = v.replace(/var\((--[\w-]+)\)/g, (_, x) => out[x]); return v; };
  return (k) => {
    const v = value(k);
    if (/^#/.test(v)) return v.length === 4 ? '#' + [...v.slice(1)].map((c) => c + c).join('') : v;
    const parts = []; let depth = 0, cur = '';
    for (const c of v.slice(4, -1) + ' ') { if (c === '(') depth++; if (c === ')') depth--; if (c === ' ' && !depth) { if (cur) parts.push(cur); cur = ''; } else cur += c; }
    return look.hsl(...parts.map((p) => vm.runInNewContext(p.replace(/calc/g, '').replace(/%/g, ''))));
  };
}
const NAMES = { bg: '--bg', rail: '--rail', s0: '--s0', s1: '--s1', s2: '--s2', s3: '--s3', line: '--line', line2: '--line2', track: '--track', ink: '--fg', fg2: '--fg2', dim: '--dim', quiet: '--quiet',
  accent: '--accent', onAccent: '--on-accent', pri: '--pri', priInk: '--pri-ink', live: '--live', liveInk: '--live-ink', good: '--good', warn: '--warn', bad: '--bad' };

test('presets, partner hues and custom colors are the desktop app’s', () => {
  assert.deepEqual(look.COLORS, plain(desktop.COLORS));
  assert.deepEqual(look.PAIRS, plain(desktop.PAIRS));
  for (let hue = 0; hue < 360; hue += 7) for (const second of ['', 'auto', 'opposite', 'grey', 'own']) {
    const d = desktop.customPalette({ hue, second, hue2: 40 }), m = look.custom({ hue, second, hue2: 40 });
    assert.deepEqual([m.h, m.ah, m.sat, m.asat], [d['--h'], d['--ah'], parseInt(d['--sat']), parseInt(d['--asat'])], `${hue} ${second}`);
    assert.ok(Math.abs(m.al - parseInt(d['--al'])) <= 1 && Math.abs(m.fl - parseInt(d['--fl'])) <= 1, `${hue} ${second}`);
  }
});

test('every surface, ink and field comes out as in the stylesheet, dark and light', () => {
  for (const [color, c] of Object.entries(look.COLORS)) {
    const vars = { '--h': String(c.h), '--sat': c.sat + '%', '--ah': String(c.ah), '--asat': c.asat + '%', '--al': `${c.al || 42}%`, '--fl': '28%' };
    const dark = sheet(':root, #player, #livePlayer {', vars), light = sheet(':root[data-mode="light"] {', vars);
    const d = look.palette({ color }), l = look.palette({ color, mode: 'light' });
    for (const [k, v] of Object.entries(NAMES)) { assert.equal(d[k], dark(v), `${color} dark ${k}`); assert.equal(l[k], light(v), `${color} light ${k}`); }
    for (const k of ['f1', 'f2', 'f3', 'navy']) assert.equal(d[k], dark(`--${k}`), `${color} ${k}`);
  }
});

test('text can be read on what it sits on, whatever the color', () => {
  const all = [...Object.keys(look.COLORS).map((color) => ({ color })), ...[0, 40, 60, 90, 140, 200, 280, 330].flatMap((hue) => ['', 'opposite', 'grey'].map((second) => ({ color: 'custom', hue, second })))];
  for (const a of all) for (const mode of ['dark', 'light', 'black']) {
    const c = look.palette({ ...a, mode: mode === 'light' ? 'light' : 'dark', black: mode === 'black' }), at = JSON.stringify({ ...a, mode });
    for (const [ink, on, min] of [['ink', 'bg', 7], ['ink', 's2', 5], ['dim', 'bg', 4.5], ['dim', 's0', 4.5], ['quiet', 's0', 4.5], ['accent', 's0', 4.5], ['priInk', 'pri', 4.5], ['onF', 'f2', 4.5], ['bad', 's0', 4.5], ['warn', 's0', 4.5], ['liveInk', 'live', 4.3]])
      assert.ok(look.contrast(c[ink], c[on]) >= min, `${at}: ${ink} on ${on} is ${look.contrast(c[ink], c[on]).toFixed(2)}`);
  }
});
