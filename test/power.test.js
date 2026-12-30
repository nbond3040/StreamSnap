'use strict';
const test = require('node:test');
const assert = require('node:assert');

test('why a laptop runs slowly: battery, power mode, what the processor is allowed', async () => {
  const fs = require('node:fs'), path = require('node:path'), dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sys-')), { howPowered } = require('../src/lib/cpuload');
  const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s + '\n'); };
  try {
    assert.deepEqual(Object.values(await howPowered(dir)).filter((v) => v !== undefined), [], 'nothing there to read');
    put('class/power_supply/ACAD/type', 'Mains'); put('class/power_supply/ACAD/online', '0');
    put('class/power_supply/BAT0/type', 'Battery'); put('class/power_supply/BAT0/capacity', '9'); put('class/power_supply/BAT0/status', 'Discharging');
    put('class/power_supply/hid-mouse/type', 'Battery'); put('class/power_supply/hid-mouse/scope', 'Device'); put('class/power_supply/hid-mouse/capacity', '80');
    put('firmware/acpi/platform_profile', 'low-power'); put('devices/system/cpu/cpufreq/policy0/energy_performance_preference', 'power'); put('devices/system/cpu/cpufreq/policy0/scaling_max_freq', '544000');
    put('class/hwmon/hwmon3/name', 'k10temp'); put('class/hwmon/hwmon3/temp1_input', '61250');
    assert.deepEqual(await howPowered(dir), { battery: 9, onBattery: true, mode: 'low-power', prefers: 'power', maxMhz: 544, tempC: 61 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the report says when the processor was held back while something played, and which skips had to load', () => {
  const diag = require('../src/lib/diag'), t = Date.UTC(2026, 0, 5, 19, 1), pc = { cpuPct: 20, mhz: 579, freeMB: 8000, onBattery: true, battery: 9, mode: 'low-power' };
  const at = (s, e) => ({ t: t + s * 1000, ...e }), load = (s, x) => at(s, { type: 'appcpu', window: 130, gpu: 20, app: 2, other: 5, ffmpeg: 0, cores: 16, each: 'core', total: 157, pc: { ...pc, ...x } });
  const say = (l) => diag.summarize(l, t - 1000).findings.join('\n');
  const s = say([load(0, { mhz: 2800 }), load(15), load(30), load(600), at(601, { type: 'seek', loaded: true }), at(602, { type: 'seek', loaded: false }), at(603, { type: 'seek' })]);
  assert.match(s, /under 900 MHz while something was playing: from 01-05 19:01, 01-05 19:11 UTC\. The last time it was on battery \(9%\), power mode low-power\./);
  assert.match(s, /Skips in films: 1 to a part that was loaded, 1 where/);
  assert.doesNotMatch(say([load(0, { mhz: 2800 })]), /under 900/);
});
