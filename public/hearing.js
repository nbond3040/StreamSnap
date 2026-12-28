'use strict';
/* The sound of the film that plays, for lining captions up with it (speech.js) and for finding a show's opening in it (tunes.js). It costs no download: a converted stream goes through our own hands
   on its way into the player (msefeed.js), and its sound is taken out of that, in a thread of its own (hearworker.js). A video that is played
   as it is doesn't pass here: its sound is asked for separately then, and only when a caption needs it.

   Mp4Sound: the Opus packets out of a fragmented MP4 as the pieces come, wherever they are cut. */
const CLOCK_LEAD_S = 10;   // (server.js, compatArgs)
function Mp4Sound({ config, packet }) {
  let pos = 0, head = [], box = null, left = 0, skip = 0, moofAt = 0, wants = [], track = null;
  const u16 = (b, i) => b[i] << 8 | b[i + 1], u32 = (b, i) => (b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) >>> 0, name = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  function* inside(b, from, to) { for (let i = from; i + 8 <= to;) { const n = u32(b, i); if (n < 8 || i + n > to) return; yield { type: name(b, i + 4), from: i + 8, to: i + n }; i += n; } }
  const find = (b, at, ...path) => { let f = at; for (const p of path) { f = f && [...inside(b, f.from, f.to)].find((x) => x.type === p); } return f; };
  function moov(b) {
    const all = { from: 0, to: b.length };
    for (const t of inside(b, 0, b.length)) {
      if (t.type !== 'trak') continue;
      const h = find(b, t, 'mdia', 'hdlr'); if (!h || name(b, h.from + 8) !== 'soun') continue;
      const tk = find(b, t, 'tkhd'), md = find(b, t, 'mdia', 'mdhd'), sd = find(b, t, 'mdia', 'minf', 'stbl', 'stsd'); if (!tk || !md || !sd) continue;
      const entry = [...inside(b, sd.from + 8, sd.to)][0]; if (!entry || entry.type !== 'Opus') continue;
      const d = find(b, { from: entry.from + 28, to: entry.to }, 'dOps'); if (!d) continue;
      // the same facts the way the decoder wants them ("OpusHead": little end first)
      const n = d.to - d.from, o = new Uint8Array(8 + n), v = new DataView(o.buffer); o.set([79, 112, 117, 115, 72, 101, 97, 100, 1, b[d.from + 1]]);
      v.setUint16(10, u16(b, d.from + 2), true); v.setUint32(12, u32(b, d.from + 4), true); v.setUint16(16, u16(b, d.from + 8), true); o.set(b.subarray(d.from + 10, d.to), 18);
      const id = u32(b, tk.from + (b[tk.from] ? 20 : 12)); track = { id, rate: u32(b, md.from + (b[md.from] ? 20 : 12)), dur: 0, size: 0 };
      for (const x of inside(b, ...Object.values(find(b, all, 'mvex') || { from: 0, to: 0 }).slice(-2))) if (x.type === 'trex' && u32(b, x.from + 4) === id) { track.dur = u32(b, x.from + 12); track.size = u32(b, x.from + 16); }
      config({ codec: 'opus', sampleRate: 48000, numberOfChannels: b[d.from + 1], description: o });
      return;
    }
  }
  function moof(b) {
    wants = [];
    for (const t of inside(b, 0, b.length)) {
      if (t.type !== 'traf' || !track) continue;
      const h = find(b, t, 'tfhd'), td = find(b, t, 'tfdt'); if (!h || !td || u32(b, h.from + 4) !== track.id) continue;
      const hf = u32(b, h.from) & 0xffffff; let i = h.from + 8, dur = track.dur, size = track.size; if (hf & 1) i += 8; if (hf & 2) i += 4; if (hf & 8) { dur = u32(b, i); i += 4; } if (hf & 16) size = u32(b, i);
      let time = b[td.from] ? u32(b, td.from + 4) * 4294967296 + u32(b, td.from + 8) : u32(b, td.from + 4), at = 0;
      for (const r of inside(b, t.from, t.to)) {
        if (r.type !== 'trun') continue;
        const f = u32(b, r.from) & 0xffffff, n = u32(b, r.from + 4); let k = r.from + 8;
        if (f & 1) { at = moofAt + (u32(b, k) | 0); k += 4; } if (f & 4) k += 4;
        for (let j = 0; j < n; j++) {
          let d = dur, s = size; if (f & 0x100) { d = u32(b, k); k += 4; } if (f & 0x200) { s = u32(b, k); k += 4; } if (f & 0x400) k += 4; if (f & 0x800) k += 4;
          wants.push({ at, size: s, t: time / track.rate - CLOCK_LEAD_S, data: null, have: 0 }); at += s; time += d;
        }
      }
    }
    wants.sort((a, c) => a.at - c.at);
  }
  return (u) => {
    let i = 0;
    while (i < u.length) {
      if (skip > 0) {                                        // the media itself (or a box that doesn't matter): the packets asked for are taken out of it
        const n = Math.min(skip, u.length - i), end = pos + n;
        while (wants.length && wants[0].at < end) {
          const w = wants[0], a = Math.max(w.at + w.have, pos), z = Math.min(w.at + w.size, end); if (!w.data) w.data = new Uint8Array(w.size);
          if (z > a) { w.data.set(u.subarray(i + a - pos, i + z - pos), a - w.at); w.have = z - w.at; }
          if (w.have < w.size) break;
          wants.shift(); packet(w.t, w.data);
        }
        pos += n; i += n; skip -= n; continue;
      }
      if (left > 0) {                                        // a box to read as a whole
        const n = Math.min(left, u.length - i); box.data.set(u.subarray(i, i + n), box.data.length - left); pos += n; i += n; left -= n;
        if (!left) (box.type === 'moov' ? moov : moof)(box.data);
        continue;
      }
      head.push(u[i++]); pos++; if (head.length < 8) continue;
      let n = u32(head, 0); if (n === 1) { if (head.length < 16) continue; n = u32(head, 8) * 4294967296 + u32(head, 12); }
      const type = name(head, 4), rest = n - head.length; head = [];
      if (!(rest >= 0)) throw new Error('not an MP4');
      if (type === 'moof') moofAt = pos - 8;
      if ((type === 'moov' || type === 'moof') && rest < 2 ** 26) { box = { type, data: new Uint8Array(rest) }; left = rest; } else skip = rest;
    }
  };
}

/** Its state for one video at a time. `log(type, fields)` for the report. */
function Hearing({ log = () => {} } = {}) {
  let ref = '', onTunes = null, read = null, cfg = null, kept = [], size = 0, worker = null, started = false, broken = false, secs = 0, asked = 0, reading = null;
  const answers = new Map(), KEEP = 12 * 1024 * 1024;       // (about ten minutes of sound, kept in case captions are turned on later)
  const fail = (e) => { if (broken) return; broken = true; log('hear.fail', { reason: String((e && e.message) || e).slice(0, 100) }); forget(); };
  function forget() {
    if (worker) worker.terminate(); worker = null; for (const done of answers.values()) done(null); answers.clear();
    if (reading) reading.abort(); reading = null; onTunes = null; kept = []; size = 0; secs = 0; started = false; read = null; cfg = null;
  }
  function send(t, data) {
    if (started) { if (worker) worker.postMessage({ packet: data, t }, [data.buffer]); return; }
    kept.push([t, data]); size += data.length; while (size > KEEP) size -= kept.shift()[1].length;
  }
  const settings = (c) => { cfg = c; if (worker) worker.postMessage({ config: c }); };
  /** A stream begins: of the video `of`, from anywhere in it. */
  function stream(of) { if (of !== ref) { forget(); ref = of; broken = false; } if (!broken) read = Mp4Sound({ config: settings, packet: send }); }
  function bytes(u) { if (read) try { read(u); } catch (e) { fail(e); } }
  /** Captions want it: from now on it is listened to, and what went by already. */
  function start() {
    if (started || broken) return !broken;
    if (typeof AudioDecoder === 'undefined' || typeof Worker === 'undefined') { fail('no decoder'); return false; }
    try { worker = new Worker('/hearworker.js'); } catch (e) { fail(e); return false; }
    worker.onmessage = ({ data }) => { if (data.error) return fail(data.error); if (data.tunes) { if (onTunes) onTunes(data); return; } if (data.secs != null) secs = data.secs; if (data.id) { const done = answers.get(data.id); answers.delete(data.id); if (done) done(data.fit); } };
    worker.onerror = (e) => fail(e.message || 'worker');
    started = true; if (cfg) worker.postMessage({ config: cfg });
    for (const [t, d] of kept) worker.postMessage({ packet: d, t }, [d.buffer]); kept = []; size = 0;
    return true;
  }
  const lineUp = (cues, near, more) => (worker ? new Promise((done) => { answers.set(++asked, done); worker.postMessage({ id: asked, cues: cues.map((c) => ({ start: c.start, end: c.end, text: c.text })), near, more }); }) : Promise.resolve(null));
  /** Listen for the opening and the ending song of this episode, `about` { vid, duration, now }; `said` gets { tunes, heard, keep } whenever there is news. */
  function follow(about, said) { if (!start()) return false; onTunes = said; worker.postMessage({ show: about }); return true; }
  /** What earlier episodes left behind. */
  const recall = (state) => { if (worker) worker.postMessage({ show: { state } }); };
  /** The beginning of another episode, to compare this one with: { vid, print } */
  const beside = (head) => { if (worker) worker.postMessage({ show: { beside: head } }); };
  /** The sound alone, of a video that is played as it is: `most` seconds of it from `from` on. -> did any come? */
  async function fetchFrom(of, from, most, whole) {       // (`whole`: wanted to its end, whoever else has enough of it; no hurry then, the video goes first. 'fast': as fast as is reasonable)
    stream(of); if (!start() || reading) return false; let some = false;
    const me = reading = new AbortController(), upTo = secs + most; me.whole = !!whole;
    try {
      const r = await fetch(`/api/hear/${of}?t=${Math.floor(from)}${whole === 'fast' ? '&fast=1' : whole ? '&slow=1' : ''}`, { signal: me.signal }); if (!r.ok || !r.body) throw new Error(`the sound answered ${r.status}`);
      for (const it = r.body.getReader(); secs < upTo;) { const { value, done } = await it.read(); if (done || reading !== me) break; some = true; bytes(value); }
    } catch (e) { if (!me.signal.aborted) log('hear.fetch.fail', { reason: String(e.message).slice(0, 80) }); }
    me.abort(); if (reading === me) reading = null;
    return some;
  }
  return { stream, bytes, start, lineUp, follow, recall, beside, fetchFrom, stop: (all) => { if (reading && (all || !reading.whole)) { reading.abort(); reading = null; } }, get reading() { return !!reading; }, forget: () => { forget(); ref = ''; }, get secs() { return secs; }, get broken() { return broken; }, get fed() { return !!read && !reading; } };
}
if (typeof module !== 'undefined') module.exports = { Mp4Sound, Hearing };
