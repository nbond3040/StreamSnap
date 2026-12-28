'use strict';
/* Decodes the film's sound and looks for speech in it, and for the opening of a show (tunes.js), away from the thread that draws (hearing.js).
   The decoder counts its own time on from the first packet it gets and takes no notice of a jump: after skipping 36 s ahead, everything
   was heard 36 s too early. So each stretch is finished first, and the next one gets a decoder of its own. */
importScripts('/speech.js', '/tunes.js');
const ear = Speech.Ear(), queue = []; let config = null, decoder = null, expect = null, busy = false, told = 0, show = null, fresh = 0, rest = null, said = '';   // (rest: the sound stopped coming, so it's looked at as it is)
const lost = (e) => postMessage({ error: String((e && e.message) || e) });
/** Something new is said once; what is worth keeping for the next episodes goes along with it. */
function lookForTunes() {
  fresh = 0; const found = show.look(), text = JSON.stringify(found), keep = show.kept(), heard = show.heard;
  if (text !== said || keep) postMessage({ tunes: found, heard, keep: keep && Tunes.write(keep) }); said = text;
}
function open() {
  let thin = null, next = -1;
  const d = new AudioDecoder({ error: lost, output: (s) => {
    try {
      const n = s.numberOfFrames, c = s.numberOfChannels, t = s.timestamp / 1e6, rate = s.sampleRate, x = new Float32Array(n), one = new Float32Array(n);
      for (let i = 0; i < c; i++) { s.copyTo(one, { planeIndex: i, format: 'f32-planar' }); for (let k = 0; k < n; k++) x[k] += one[k] / c; }
      s.close();
      if (!thin || Math.abs(t - next) > 0.03) thin = Speech.Thin(rate);
      next = t + n / rate; const y = thin(x); ear.add(y, t); if (show && show.wants(t)) { show.add(y, t); fresh += n / rate; clearTimeout(rest); if (fresh >= 5) lookForTunes(); else rest = setTimeout(lookForTunes, 1500); }
      if (ear.secs - told >= 5) { told = ear.secs; postMessage({ secs: told }); }
    } catch (e) { lost(e); }
  } });
  d.configure(config); return d;
}
async function work() {
  if (busy) return; busy = true;
  try {
    while (queue.length) {
      const m = queue.shift();
      if (m.config) { if (decoder) { await decoder.flush(); decoder.close(); decoder = null; } config = m.config; continue; }
      if (!config) continue;
      if (decoder && Math.abs(m.t - expect) > 0.1) { await decoder.flush(); decoder.close(); decoder = null; }
      if (!decoder) decoder = open();
      expect = m.t + 0.02; decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(m.t * 1e6), data: m.packet }));
      const d = decoder; if (d.decodeQueueSize > 500) await new Promise((q) => { d.ondequeue = () => { if (d.decodeQueueSize < 100) { d.ondequeue = null; q(); } }; });
    }
  } catch (e) { lost(e); }
  busy = false;
}
onmessage = ({ data }) => {
  if (data.config || data.packet) { queue.push(data); work(); return; }
  if (data.show) { try { if (data.show.vid) show = Tunes.Show(data.show); if (data.show.beside && show) { show.beside(Tunes.read({ heads: [data.show.beside] }).heads[0]); lookForTunes(); } if (data.show.state && show) { show.knows(Tunes.read(data.show.state)); if (fresh || said) lookForTunes(); } } catch (e) { lost(e); } return; }
  if (!data.id) return;
  let fit = null; try { fit = ear.lineUp(data.cues, data.near, data.more); if (fit) fit.sure = Speech.sure(fit); } catch (e) { lost(e); }
  postMessage({ id: data.id, secs: ear.secs, fit });
};
