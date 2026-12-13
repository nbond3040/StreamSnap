'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const g = require('../src/lib/gpusetup');

// A fake /sys/class/drm: card0/renderD128 on one PCI device, card1/renderD129 on another.
function sysfs(devices) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drm-'));
  const base = path.join(root, 'class', 'drm');
  fs.mkdirSync(base, { recursive: true });
  devices.forEach((d, i) => {
    const dev = path.join(root, 'devices', 'pci' + i);
    fs.mkdirSync(dev, { recursive: true });
    fs.writeFileSync(path.join(dev, 'vendor'), d.vendor + '\n');
    fs.writeFileSync(path.join(dev, 'boot_vga'), d.boot ? '1\n' : '0\n');
    for (const n of [`card${i}`, `renderD${128 + i}`]) { fs.mkdirSync(path.join(base, n)); fs.symlinkSync(dev, path.join(base, n, 'device')); }
    for (const [c, on] of Object.entries(d.connectors || {})) {
      fs.mkdirSync(path.join(base, `card${i}-${c}`));
      fs.writeFileSync(path.join(base, `card${i}-${c}`, 'status'), on ? 'connected\n' : 'disconnected\n');
    }
  });
  return base;
}

test('the window goes on the chip that drives the screen, not the one flagged boot_vga', () => {
  // the laptop in the Dec 13 report: AMD drives the panel, the NVIDIA card is the boot VGA device
  const nodes = g.scanNodes(sysfs([{ vendor: '0x1002', connectors: { 'eDP-1': true } }, { vendor: '0x10de', boot: true, connectors: { 'HDMI-A-1': false } }]));
  assert.deepEqual(nodes.map((n) => [n.node, n.vendor, n.screen, n.bootVga]), [['/dev/dri/renderD128', '0x1002', true, false], ['/dev/dri/renderD129', '0x10de', false, true]]);
  assert.equal(g.pickNode(nodes).node, '/dev/dri/renderD128');
  // an external monitor on the NVIDIA card's HDMI as well: still the AMD chip
  const both = g.scanNodes(sysfs([{ vendor: '0x1002', connectors: { 'eDP-1': true } }, { vendor: '0x10de', boot: true, connectors: { 'HDMI-A-1': true } }]));
  assert.equal(g.pickNode(both).node, '/dev/dri/renderD128');
  // only the NVIDIA card has a screen (lid shut, monitor on its port): no override, Chromium's default
  assert.equal(g.pickNode(g.scanNodes(sysfs([{ vendor: '0x1002', connectors: { 'eDP-1': false } }, { vendor: '0x10de', connectors: { 'DP-1': true } }]))), null);
  // one chip: nothing to choose
  assert.equal(g.pickNode(g.scanNodes(sysfs([{ vendor: '0x8086', connectors: { 'eDP-1': true } }]))), null);
  // no connector information: the one non-NVIDIA chip
  assert.equal(g.pickNode([{ node: 'a', vendor: '0x1002', screen: false }, { node: 'b', vendor: '0x10de', screen: false }]).node, 'a');
});

test('Linux: the window decodes video on the processor unless asked; PRIME offload variables are removed on hybrid laptops', () => {
  const nodes = [{ node: '/dev/dri/renderD128', vendor: '0x1002', screen: true }, { node: '/dev/dri/renderD129', vendor: '0x10de', screen: false }];
  const env = { __NV_PRIME_RENDER_OFFLOAD: '1', DRI_PRIME: '1', HOME: '/h' };
  const p = g.plan({ windowVideoDecode: 'auto', uiRaster: 'cpu' }, { platform: 'linux', env, nodes });
  assert.equal(p.decode, 'cpu');
  assert.deepEqual(p.features, []);
  assert.ok(p.disable.includes('VaapiVideoDecoder'));
  const sw = p.switches.map((s) => s.join('='));
  assert.ok(sw.includes('disable-accelerated-video-decode'));
  assert.ok(sw.includes('disable-gpu-rasterization'));
  assert.ok(sw.includes('render-node-override=/dev/dri/renderD128'));
  assert.ok(!sw.includes('disable-gpu-compositing'));
  assert.deepEqual(p.strip, ['__NV_PRIME_RENDER_OFFLOAD', 'DRI_PRIME']);
  const gpu = g.plan({ windowVideoDecode: 'gpu', uiRaster: 'gpu', windowCompositing: 'cpu' }, { platform: 'linux', env: {}, nodes: [] });
  assert.equal(gpu.decode, 'gpu');
  assert.ok(gpu.features.includes('VaapiVideoDecoder'));
  assert.ok(gpu.switches.some((s) => s[0] === 'disable-gpu-compositing'));
  assert.ok(!gpu.switches.some((s) => s[0] === 'disable-gpu-rasterization' || s[0] === 'render-node-override'));
  assert.deepEqual(g.plan({}, { platform: 'win32' }).switches, []);
});

test('self-check: two bad minutes in a row step down once (decoding, then compositing); native Wayland failing at start goes back to XWayland', () => {
  let s = {};
  assert.equal(g.floodCheck(s, 1800, { windowVideoDecode: 'gpu' }), null);
  assert.equal(g.floodCheck(s, 20, { windowVideoDecode: 'gpu' }), null, 'a good minute resets');
  assert.equal(g.floodCheck(s, 1800, { windowVideoDecode: 'gpu' }), null);
  assert.deepEqual(g.floodCheck(s, 1800, { windowVideoDecode: 'gpu' }).patch.windowVideoDecode, 'cpu');
  assert.equal(g.floodCheck(s, 1800, { windowVideoDecode: 'gpu' }), null, 'once per run');
  s = {};
  g.floodCheck(s, 500, { windowVideoDecode: 'auto' });
  assert.equal(g.floodCheck(s, 500, { windowVideoDecode: 'auto' }).patch.windowCompositing, 'cpu');
  s = {};
  g.floodCheck(s, 500, { windowCompositing: 'cpu' });
  assert.equal(g.floodCheck(s, 500, { windowCompositing: 'cpu' }).patch, null);
  const w = {};
  assert.equal(g.waylandCheck(w, 1000, 0, true), null);
  assert.equal(g.waylandCheck(w, 2000, 0, true), null);
  assert.equal(g.waylandCheck(w, 3000, 0, true).windowSystem, 'x11');
  assert.equal(g.waylandCheck({}, 1000, 0, false), null);
  const late = {}; g.waylandCheck(late, 100000, 0, true); g.waylandCheck(late, 100000, 0, true);
  assert.equal(g.waylandCheck(late, 100000, 0, true), null, 'crashes long after starting are not this');
});
