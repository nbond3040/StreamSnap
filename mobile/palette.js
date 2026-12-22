'use strict';
/* The colors, worked out the way the desktop app does it (public/app.js and the top of public/style.css; test/mobile-look.test.js holds
   the two together): two hues and how strong they are. h is the ground (background, panels), ah the fields (active tab, channel block,
   the other half of two-colored blocks). White is for what you press, coral only for what's live or in trouble. */
const COLORS = {
  violet: { name: 'Violet', h: 235, sat: 50, ah: 262, asat: 62 },
  blue: { name: 'Blue', h: 220, sat: 52, ah: 212, asat: 72 },
  ocean: { name: 'Ocean', h: 200, sat: 52, ah: 188, asat: 70, al: 32 },
  green: { name: 'Green', h: 162, sat: 36, ah: 150, asat: 52, al: 33 },
  orange: { name: 'Orange', h: 18, sat: 26, ah: 20, asat: 64 },
  rose: { name: 'Rose', h: 328, sat: 32, ah: 338, asat: 56 },
  graphite: { name: 'Graphite', h: 235, sat: 7, ah: 235, asat: 14 },
};
const PAIRS = [[0, 250], [20, 230], [60, 224], [105, 202], [150, 190], [190, 214], [212, 234], [262, 235], [300, 252], [338, 268], [360, 250]];
const DEFAULT = { color: 'violet', mode: 'dark', black: false, hue: 200, tint: true, second: '', hue2: 235 };
const hue360 = (v, or = 0) => (Number.isFinite(Number(v)) ? ((Math.round(Number(v)) % 360) + 360) % 360 : or);

/** Any hue, and values a little out of range, to #rrggbb. */
function hsl(h, sat, l) {
  h = ((h % 360) + 360) % 360; sat = Math.min(100, Math.max(0, sat)) / 100; l = Math.min(100, Math.max(0, l)) / 100;
  const a = sat * Math.min(l, 1 - l), f = (n) => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return '#' + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
/** How far apart two #rrggbb colors are in brightness (WCAG): 4.5 is comfortable to read. */
function contrast(a, b) {
  const lum = (c) => { const [r, g, bl] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** The second color that goes with a hue: reds and yellows sit on night blue, greens on teal, blues on indigo, pinks on purple. */
function partnerOf(hue) {
  const i = Math.max(1, PAIRS.findIndex(([h]) => h >= hue)), [h0, p0] = PAIRS[i - 1], [h1, p1] = PAIRS[i];
  return Math.round(p0 + ((p1 - p0) * (hue - h0)) / (h1 - h0));
}
const secondMode = (a) => a.second || (a.tint === false ? 'grey' : 'auto');
/** A color of the viewer's own: both hues, how strong the ground is (dark yellows and greens turn to mud at full strength), how dark
 *  the accent has to be to read on white (al, light mode), and how dark the field for white text on it (fl). */
function custom(a) {
  const ah = hue360(a.hue), mode = secondMode(a);
  const h = mode === 'own' ? hue360(a.hue2, 235) : mode === 'opposite' ? (ah + 180) % 360 : mode === 'grey' ? ah : partnerOf(ah);
  const mud = Math.max(0, 1 - Math.abs(h - 70) / 70);
  let al = 42; while (al > 20 && contrast(hsl(ah, 62 * 0.95, al), '#ffffff') < 4.9) al--;
  let fl = 28; while (fl > 16 && contrast(hsl(ah, 62, fl), '#ffffff') < 6.5) fl--;
  return { h, ah, sat: mode === 'grey' ? 7 : Math.round(48 - 24 * mud), asat: 62, al, fl };
}
/** @param scheme  the phone's own setting ('light' | 'dark'), for mode "system" */
function palette(appearance = {}, scheme = 'dark') {
  const a = { ...DEFAULT, ...appearance };
  const { h, sat, ah, asat, al = 42, fl = 28 } = a.color === 'custom' ? custom(a) : COLORS[a.color] || COLORS.violet;
  const fields = { f1: hsl(ah, asat, fl * 0.68), f2: hsl(ah, asat, fl), f3: hsl(ah, asat, fl * 1.25), navy: hsl(h, sat * 1.16, 35), onF: '#ffffff', glow: hsl(ah - 7, 100, 87) };
  if (a.mode === 'light' || (a.mode === 'system' && scheme === 'light')) {
    return { light: true, ...fields, bg: hsl(h, sat * 0.9, 96), rail: hsl(h, sat * 0.8, 91),
      s0: hsl(h, sat * 0.9, 98), s1: '#ffffff', s2: hsl(h, sat * 0.8, 91), s3: hsl(h, sat * 0.7, 85),
      line: hsl(h, sat * 0.6, 86), line2: hsl(h, sat * 0.5, 72), track: hsl(h, sat * 0.7, 85),
      ink: hsl(h, 45, 12), fg2: hsl(h, 26, 24), dim: hsl(h, 16, 38), quiet: hsl(h, 16, 38),
      accent: hsl(ah, asat * 0.95, al), onAccent: '#ffffff', pri: hsl(ah, asat, fl), priInk: '#ffffff',
      live: '#d93a24', liveInk: '#ffffff', good: '#0a7ab5', warn: '#9a6400', bad: '#c0301b' };
  }
  const black = a.black === true, s88 = sat * 0.88;
  return { light: false, ...fields, bg: black ? '#000000' : hsl(h, sat, 12.5), rail: black ? '#000000' : hsl(h, sat * 1.08, 9.6),
    s0: hsl(h, sat, black ? 7 : 17), s1: hsl(h, sat, black ? 10 : 21), s2: black ? hsl(h, sat, 17) : hsl(h, sat * 0.9, 30), s3: hsl(h, s88, black ? 26 : 36),
    line: hsl(h, s88, black ? 22 : 33), line2: hsl(h, sat * 0.75, 46), track: hsl(h, s88, 36),
    ink: hsl(h + 10, 100, 97.5), fg2: hsl(h, 44, 88), dim: hsl(h, 34, 79), quiet: hsl(h, 29, 74),
    accent: hsl(ah - 7, 100, 87), onAccent: hsl(h + 12, 40, 12), pri: '#ffffff', priInk: hsl(h + 12, 40, 12),
    live: '#ff6a55', liveInk: '#240600', good: '#8fd8ff', warn: '#ffc061', bad: '#ff8a78' };
}
/** The two colors a preset or a custom choice shows in the settings: [field, ground]. */
const swatch = (a) => { const c = palette({ ...a, mode: 'dark', black: false }); return [c.f3, c.navy]; };
module.exports = { COLORS, PAIRS, DEFAULT, hsl, contrast, partnerOf, secondMode, custom, palette, swatch };
