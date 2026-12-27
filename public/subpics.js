'use strict';
/* Captions that are pictures instead of text: Blu-ray (PGS) and DVD (VobSub), as they stand in an MKV. Only decoding, no page.
   pgs(sets): the raw sets from the last one that stands on its own up to the one to show -> { w, h, pics: [{ x, y, w, h, rgba }] }
   dvd(raw, head): one caption and the file's caption header (size, colors)               -> { w, h, pics, start, stop } (seconds after its time) */
const SubPics = (() => {
  const u16 = (b, i) => (b[i] << 8) | b[i + 1], u24 = (b, i) => (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
  const clip = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

  function* parts(b) { for (let i = 0; i + 3 <= b.length;) { const n = u16(b, i + 1); yield [b[i], b.subarray(i + 3, i + 3 + n)]; i += 3 + n; } }
  /** One color line of a Blu-ray palette. High definition uses other weights than standard. */
  function color(y, cr, cb, a, hd) {
    const Y = 1.164 * (y - 16), r = cr - 128, b = cb - 128;
    return hd ? [clip(Y + 1.793 * r), clip(Y - 0.533 * r - 0.213 * b), clip(Y + 2.112 * b), a] : [clip(Y + 1.596 * r), clip(Y - 0.813 * r - 0.391 * b), clip(Y + 2.018 * b), a];
  }
  /** Run-length coded picture -> one byte (color number) per dot. */
  function unroll(b, w, h) {
    const out = new Uint8Array(w * h); let i = 0, at = 0, line = 0;
    while (i < b.length && line < h) {
      const c = b[i++];
      if (c) { if (at < out.length) out[at++] = c; continue; }
      const f = b[i++];
      if (!f) { at = ++line * w; continue; }                                         // end of the line
      const n = f & 0x40 ? ((f & 0x3f) << 8) | b[i++] : f & 0x3f, v = f & 0x80 ? b[i++] : 0;
      if (v) out.fill(v, at, Math.min(at + n, out.length));
      at += n;
    }
    return out;
  }
  function pgs(sets) {
    const colors = new Map(), things = new Map(); let show = null;
    for (const set of sets) {
      for (const [type, b] of parts(set)) {
        if (type === 0x16 && b.length >= 11) {                                       // what to show, and where
          const p = { w: u16(b, 0), h: u16(b, 2), palette: b[9], items: [] };
          if (b[7] & 0x80) { colors.clear(); things.clear(); }                        // a new start: nothing from before counts
          for (let k = 0, i = 11; k < b[10] && i + 8 <= b.length; k++) {
            const o = { id: u16(b, i), x: u16(b, i + 4), y: u16(b, i + 6) };
            if (b[i + 3] & 0x80) { o.crop = [u16(b, i + 8), u16(b, i + 10), u16(b, i + 12), u16(b, i + 14)]; i += 8; }
            i += 8; p.items.push(o);
          }
          show = p;
        } else if (type === 0x14 && b.length >= 2) {                                  // colors
          const m = colors.get(b[0]) || new Map(); colors.set(b[0], m);
          for (let i = 2; i + 5 <= b.length; i += 5) m.set(b[i], [b[i + 1], b[i + 2], b[i + 3], b[i + 4]]);
        } else if (type === 0x15 && b.length >= 4) {                                  // a picture, maybe in several pieces
          const id = u16(b, 0), last = b[3];
          if (last & 0x80) { if (b.length >= 11) things.set(id, { w: u16(b, 7), h: u16(b, 9), data: [b.subarray(11)] }); }
          else if (things.has(id)) things.get(id).data.push(b.subarray(4));
        }
      }
    }
    if (!show) return null;
    const palette = colors.get(show.palette) || new Map(), hd = show.h > 576, table = new Uint8Array(1024);
    for (const [i, [y, cr, cb, a]] of palette) table.set(color(y, cr, cb, a, hd), i * 4);
    const pics = [];
    for (const o of show.items) {
      const t = things.get(o.id); if (!t || !t.w || !t.h || t.w * t.h > 16e6) continue;
      const all = new Uint8Array(t.data.reduce((n, x) => n + x.length, 0)); let n = 0; for (const x of t.data) { all.set(x, n); n += x.length; }
      const dots = unroll(all, t.w, t.h);
      const [cx, cy, cw, ch] = o.crop ? [Math.min(o.crop[0], t.w), Math.min(o.crop[1], t.h), Math.min(o.crop[2], t.w - o.crop[0]), Math.min(o.crop[3], t.h - o.crop[1])] : [0, 0, t.w, t.h];
      if (cw <= 0 || ch <= 0) continue;
      const rgba = new Uint8ClampedArray(cw * ch * 4);
      for (let y = 0, q = 0; y < ch; y++) for (let x = 0, p = (y + cy) * t.w + cx; x < cw; x++, p++, q += 4) { const c = dots[p] * 4; rgba[q] = table[c]; rgba[q + 1] = table[c + 1]; rgba[q + 2] = table[c + 2]; rgba[q + 3] = table[c + 3]; }
      pics.push({ x: o.x, y: o.y, w: cw, h: ch, rgba });
    }
    return { w: show.w, h: show.h, pics };
  }

  function dvd(b, head) {
    const size = /^\s*size:\s*(\d+)x(\d+)/m.exec(head || ''), pal = /^\s*palette:\s*([0-9a-fA-F, ]+)/m.exec(head || '');
    const colors = pal ? pal[1].split(',').map((x) => parseInt(x, 16) || 0) : [0, 0xffffff, 0x000000, 0x808080];
    const s = { w: size ? +size[1] : 720, h: size ? +size[2] : 480, pics: [], start: 0, stop: null };
    if (b.length < 6) return null;
    let at = u16(b, 2), c = [0, 1, 2, 3], a = [0, 15, 15, 15], box = null, rows = null;
    for (let guard = 0; guard < 20 && at + 4 <= b.length; guard++) {                  // the instructions: when, which colors, where
      const when = (u16(b, at) * 1024) / 90000, next = u16(b, at + 2);
      for (let i = at + 4; i < b.length;) {
        const op = b[i++];
        if (op === 0xff) break;
        if (op === 0 || op === 1) s.start = when; else if (op === 2) s.stop = when;
        else if (op === 3) { c = [b[i + 1] & 15, b[i + 1] >> 4, b[i] & 15, b[i] >> 4]; i += 2; }
        else if (op === 4) { a = [b[i + 1] & 15, b[i + 1] >> 4, b[i] & 15, b[i] >> 4]; i += 2; }
        else if (op === 5) { const x = u24(b, i), y = u24(b, i + 3); box = { x: x >> 12, x2: x & 0xfff, y: y >> 12, y2: y & 0xfff }; i += 6; }
        else if (op === 6) { rows = [u16(b, i), u16(b, i + 2)]; i += 4; }
        else if (op === 7) i += u16(b, i); else break;
      }
      if (next === at || next < 4) break;
      at = next;
    }
    if (!box || !rows) return null;
    const w = box.x2 - box.x + 1, h = box.y2 - box.y + 1; if (w <= 0 || h <= 0 || w > 4096 || h > 4096) return null;
    const rgba = new Uint8ClampedArray(w * h * 4), rgb = c.map((k) => colors[k] || 0);
    for (let field = 0; field < 2; field++) {                                         // every other line comes from the other half
      let n = rows[field] * 2;                                                        // (counted in half bytes)
      const four = () => { const v = b[n >> 1] || 0; return n++ & 1 ? v & 15 : v >> 4; };
      for (let y = field; y < h; y += 2) {
        for (let x = 0; x < w;) {
          let v = four(); if (v < 4) { v = (v << 4) | four(); if (v < 16) { v = (v << 4) | four(); if (v < 64) v = (v << 4) | four(); } }
          const k = v & 3, run = Math.min(v >> 2 || w - x, w - x);
          if (a[k]) for (let j = 0, q = (y * w + x) * 4; j < run; j++, q += 4) { rgba[q] = rgb[k] >> 16; rgba[q + 1] = (rgb[k] >> 8) & 255; rgba[q + 2] = rgb[k] & 255; rgba[q + 3] = a[k] * 17; }
          x += run;
        }
        if (n & 1) n++;
        if (n >> 1 >= b.length) break;
      }
    }
    s.pics.push({ x: box.x, y: box.y, w, h, rgba });
    return s;
  }
  return { pgs, dvd };
})();
if (typeof module !== 'undefined') module.exports = { SubPics };
