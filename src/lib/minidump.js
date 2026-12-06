'use strict';
/* Where a crash happened, from the crash dump Chromium writes (desktop/main.cjs keeps them on this computer: nothing is uploaded).

   A crash of the window shows up in the system log as one line ("electron dumped core, signal ILL, n/a + 0x0"): no way to tell what
   broke. The dump Chromium's crash handler writes (a minidump) says which process it was, the signal, the instruction it stopped at
   and the crashed thread's stack. read() turns that into a few numbers for the diagnostics: offsets into the electron binary, which
   Electron's published debug symbols turn back into function names and source lines. No memory contents leave the dump. */
const fs = require('fs');

const SIGNALS = { 4: 'SIGILL', 5: 'SIGTRAP', 6: 'SIGABRT', 7: 'SIGBUS', 8: 'SIGFPE', 11: 'SIGSEGV' };

/** { proc, signal, module, offset, buildId, frames: [{ module, offset }], at } or null when it isn't a readable dump. */
function read(file) {
  let b;
  try { b = fs.readFileSync(file); } catch { return null; }
  if (b.length < 32 || b.readUInt32LE(0) !== 0x504d444d) return null;   // 'MDMP'
  const n = b.readUInt32LE(8), dir = b.readUInt32LE(12), streams = new Map();
  for (let i = 0; i < n && dir + i * 12 + 12 <= b.length; i++) {
    const o = dir + i * 12;
    streams.set(b.readUInt32LE(o), { size: b.readUInt32LE(o + 4), rva: b.readUInt32LE(o + 8) });
  }
  const u64 = (o) => Number(b.readBigUInt64LE(o));
  const str = (rva) => { if (!rva || rva + 4 > b.length) return ''; const len = b.readUInt32LE(rva); return b.subarray(rva + 4, rva + 4 + len).toString('utf16le'); };

  // the loaded binaries: where each sits in memory, and its build id (so the right symbols are used)
  const modules = [];
  const ml = streams.get(4);
  if (ml) {
    const count = b.readUInt32LE(ml.rva);
    for (let i = 0; i < count && i < 2000; i++) {
      const o = ml.rva + 4 + i * 108;
      if (o + 108 > b.length) break;
      const base = u64(o), size = b.readUInt32LE(o + 8), name = str(b.readUInt32LE(o + 20)).split('/').pop();
      const cvSize = b.readUInt32LE(o + 76), cvRva = b.readUInt32LE(o + 80);
      let buildId = '';
      if (cvSize > 4 && cvRva + cvSize <= b.length && b.readUInt32LE(cvRva) === 0x4270454c) buildId = b.subarray(cvRva + 4, cvRva + cvSize).toString('hex');   // 'BpEL' + ELF build id
      modules.push({ base, size, name, buildId });
    }
  }
  const where = (addr) => { const m = modules.find((x) => addr >= x.base && addr < x.base + x.size); return m ? { module: m.name, offset: '0x' + (addr - m.base).toString(16) } : null; };

  // the crash: signal and the instruction it happened at
  const ex = streams.get(6);
  if (!ex) return null;
  const tid = b.readUInt32LE(ex.rva), sig = b.readUInt32LE(ex.rva + 8);
  const ctxSize = b.readUInt32LE(ex.rva + 160), ctxRva = b.readUInt32LE(ex.rva + 164), ctx = ctxSize >= 256 && ctxRva + 256 <= b.length;
  const pc = u64(ex.rva + 24) || (ctx ? u64(ctxRva + 248) : 0);   // (SIGILL/SIGTRAP give no fault address: the instruction pointer then)
  const out = { signal: SIGNALS[sig] || `signal ${sig}`, ...(where(pc) || { module: '?', offset: '0x' + pc.toString(16) }), frames: [] };
  const main = modules.find((m) => m.name === out.module);
  if (main) out.buildId = main.buildId;

  // what called it: return addresses found on the crashed thread's stack (scanned, so the odd one is stale; the first few are reliable)
  const rsp = ctx ? u64(ctxRva + 152) : 0;
  const tl = streams.get(3);
  if (tl) {
    const count = b.readUInt32LE(tl.rva);
    for (let i = 0; i < count && i < 5000; i++) {
      const o = tl.rva + 4 + i * 48;
      if (o + 48 > b.length || b.readUInt32LE(o) !== tid) continue;
      const start = u64(o + 24), size = b.readUInt32LE(o + 32), rva = b.readUInt32LE(o + 36);
      const from = rsp > start && rsp < start + size ? rsp - start : 0;
      for (let p = from; p + 8 <= size && out.frames.length < 24; p += 8) {
        const w = where(u64(rva + p));
        if (w && /^(electron|lib.*\.so.*)$/.test(w.module)) out.frames.push(w);
      }
      break;
    }
  }

  // which process: Crashpad's "ptype" annotation (renderer, gpu-process, utility...; browser for the main process)
  const text = b.toString('latin1');
  const pt = /ptype\x00+[\s\S]{4}([\x21-\x7e]+)/.exec(text);
  out.proc = pt ? pt[1] : '?';
  const ut = /--utility-sub-type=([\w.]+)/.exec(text);
  if (ut && out.proc === 'utility') out.proc += ` (${ut[1].split('.').pop()})`;
  try { out.at = fs.statSync(file).mtimeMs; } catch { /* gone */ }
  return out;
}

module.exports = { read };
