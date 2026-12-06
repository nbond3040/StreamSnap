'use strict';
// The crash location read from a Chromium crash dump (a small minidump built here: header, modules, exception, thread stack, annotation)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const minidump = require('../src/lib/minidump');

function build() {
  const parts = []; let at = 0;
  const put = (buf) => { const rva = at; parts.push(buf); at += buf.length; return rva; };
  put(Buffer.alloc(32)); const dir = put(Buffer.alloc(4 * 12));
  const base = 0x555500000000n;
  // a module: "electron" with a build id
  const nameBuf = Buffer.from('/opt/app/electron', 'utf16le'), name = Buffer.alloc(4 + nameBuf.length); name.writeUInt32LE(nameBuf.length); nameBuf.copy(name, 4);
  const nameRva = put(name);
  const sig = Buffer.alloc(4); sig.writeUInt32LE(0x4270454c); const cv = Buffer.concat([sig, Buffer.from('4592cb9a09a3683d', 'hex')]); const cvRva = put(cv);
  const mods = Buffer.alloc(4 + 108); mods.writeUInt32LE(1); mods.writeBigUInt64LE(base, 4); mods.writeUInt32LE(0x10000000, 12); mods.writeUInt32LE(nameRva, 24); mods.writeUInt32LE(cv.length, 80); mods.writeUInt32LE(cvRva, 84);
  const modRva = put(mods);
  // the crashed thread's stack: a return address into electron, a stray number
  const stack = Buffer.alloc(32); stack.writeBigUInt64LE(base + 0x5000n, 0); stack.writeBigUInt64LE(42n, 8); stack.writeBigUInt64LE(base + 0x7777n, 16);
  const stackRva = put(stack);
  const threads = Buffer.alloc(4 + 48); threads.writeUInt32LE(1); threads.writeUInt32LE(7, 4); threads.writeBigUInt64LE(0x7f0000001000n, 4 + 24); threads.writeUInt32LE(32, 4 + 32); threads.writeUInt32LE(stackRva, 4 + 36);
  const thrRva = put(threads);
  // the CPU state: instruction pointer in electron, stack pointer at the stack's start
  const ctx = Buffer.alloc(1232); ctx.writeBigUInt64LE(0x7f0000001000n, 152); ctx.writeBigUInt64LE(base + 0x8a4e0a0n, 248); const ctxRva = put(ctx);
  const ex = Buffer.alloc(168); ex.writeUInt32LE(7, 0); ex.writeUInt32LE(4, 8); ex.writeUInt32LE(1232, 160); ex.writeUInt32LE(ctxRva, 164); const exRva = put(ex);
  const ann = Buffer.concat([Buffer.from('ptype\0\0\0', 'latin1'), Buffer.from([8, 0, 0, 0]), Buffer.from('renderer\0', 'latin1')]); const annRva = put(ann);
  const out = Buffer.concat(parts);
  out.writeUInt32LE(0x504d444d, 0); out.writeUInt32LE(4, 8); out.writeUInt32LE(dir, 12);
  [[4, mods.length, modRva], [3, threads.length, thrRva], [6, ex.length, exRva], [0x43500001, ann.length, annRva]].forEach(([type, size, rva], i) => { out.writeUInt32LE(type, dir + i * 12); out.writeUInt32LE(size, dir + i * 12 + 4); out.writeUInt32LE(rva, dir + i * 12 + 8); });
  return out;
}

test('minidump: which process crashed, how, where in the binary, and what called it', (t) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ssmd-')), 'x.dmp');
  fs.writeFileSync(f, build());
  const d = minidump.read(f);
  assert.equal(d.proc, 'renderer'); assert.equal(d.signal, 'SIGILL');
  assert.equal(d.module, 'electron'); assert.equal(d.offset, '0x8a4e0a0', 'no fault address for SIGILL: the instruction pointer');
  assert.equal(d.buildId, '4592cb9a09a3683d');
  assert.deepEqual(d.frames.map((x) => x.offset), ['0x5000', '0x7777']);
  fs.writeFileSync(f, 'not a dump'); assert.equal(minidump.read(f), null);
});
