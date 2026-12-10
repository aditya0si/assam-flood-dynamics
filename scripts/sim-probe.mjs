#!/usr/bin/env node
/**
 * Simulator consistency probe — an out-of-band check that reads numbers, not assertions.
 *
 * Every suite in this feature passed while the reported area was 20–40% wrong, and again while
 * depth was pinned to the full stage. Both defects surfaced only by printing a table across
 * modes and origins. This script is that table, promoted to a gate.
 *
 * Checks:
 *  1. rain area is origin-independent (the mode applies a uniform stage)
 *  2. breach / release / backwater area is origin-DEPENDENT (the point of v2)
 *  3. any nonzero flooded area implies a positive depth (mutual consistency)
 *  4. flooded area is monotone in stage for a fixed origin and mode
 *  5. sim() stays inside the documented latency budget
 *
 * Usage: node scripts/sim-probe.mjs [--quiet]
 * Exit: 0 all invariants hold, 1 otherwise.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { simulate } from '../src/sim/kernel.ts';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SIM = path.join(ROOT, 'public', 'data', 'sim');
const quiet = process.argv.includes('--quiet');

const meta = JSON.parse(readFileSync(path.join(SIM, 'meta.json'), 'utf8'));
const u8 = (n) => new Uint8Array(readFileSync(path.join(SIM, n)));
const u16 = (n) => {
  const b = readFileSync(path.join(SIM, n));
  return new Uint16Array(b.buffer, b.byteOffset, b.byteLength / 2);
};

const thresholds = meta.display.cdf_thresholds_m;
const graph = JSON.parse(readFileSync(path.join(SIM, 'graph.json'), 'utf8'));
const data = {
  width: meta.width,
  height: meta.height,
  cellSizeM: meta.cell_size_m,
  nodeId: u16('node_id.bin'),
  exposure: u16('exposure.bin'),
  cdf: thresholds.map((t) => u8(`cdf_${t >= 10 ? 10 : t}.bin`)),
  cdfThresholdsM: thresholds,
  graph,
};

const modes = ['rain', 'breach', 'release', 'backwater'];
const nodes = graph.nodes;
const pick = (score) => nodes.reduce((a, b) => (score(b) > score(a) ? b : a));
const origins = [pick((n) => -n.x), pick((n) => n.x), pick((n) => -n.y)];

const rows = [];
for (const o of origins) {
  for (const mode of modes) {
    const r = simulate({ data, originId: o.id, mode, stageM: 4.0, reachM: 50_000 });
    rows.push({ origin: o.id, mode, ...r });
  }
}

if (!quiet) {
  console.log(`grid ${meta.width}x${meta.height} @ ${meta.cell_size_m} m   nodes ${nodes.length}   stage 4.0 m   reach 50 km\n`);
  for (const o of origins) {
    const here = rows.filter((r) => r.origin === o.id);
    console.log(`origin node ${o.id} (${o.x.toFixed(2)}, ${o.y.toFixed(2)}) bed ${o.bed_m.toFixed(1)} m`);
    for (const r of here) {
      console.log(
        `  ${r.mode.padEnd(10)} area ${r.floodedKm2.toFixed(1).padStart(8)} km²   ` +
        `residents ${String(r.exposedResidents).padStart(7)}   depth ${r.maxDepthM.toFixed(2).padStart(5)} m`,
      );
    }
    console.log('');
  }
}

const failures = [];
const nearlyEqual = (a, b, tol = 0.005) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a));

const rainAreas = rows.filter((r) => r.mode === 'rain').map((r) => r.floodedKm2);
if (!rainAreas.every((a) => nearlyEqual(a, rainAreas[0]))) {
  failures.push('rain area is not origin-independent');
}

for (const mode of modes.filter((m) => m !== 'rain')) {
  const areas = rows.filter((r) => r.mode === mode).map((r) => r.floodedKm2);
  if (new Set(areas.map((a) => a.toFixed(3))).size === 1) {
    failures.push(`${mode} area does not vary with origin`);
  }
}

for (const r of rows) {
  if (r.floodedKm2 > 0 && !(r.maxDepthM > 0)) {
    failures.push(`origin ${r.origin} ${r.mode}: area ${r.floodedKm2.toFixed(1)} km² with depth ${r.maxDepthM}`);
  }
}

for (const o of origins) {
  for (const mode of modes) {
    let prev = -1;
    for (const stage of [2.0, 3.0, 4.0, 5.0, 6.0]) {
      const { floodedKm2 } = simulate({ data, originId: o.id, mode, stageM: stage, reachM: 50_000 });
      if (floodedKm2 + 1e-9 < prev) failures.push(`origin ${o.id} ${mode}: area fell from ${prev} to ${floodedKm2} at ${stage} m`);
      prev = floodedKm2;
    }
  }
}

const timings = [];
for (let i = 0; i < 15; i += 1) {
  const t0 = performance.now();
  simulate({ data, originId: origins[i % 3].id, mode: modes[i % 4], stageM: 4.0, reachM: 50_000 });
  timings.push(performance.now() - t0);
}
timings.sort((a, b) => a - b);
const median = timings[Math.floor(timings.length / 2)];
if (median > 120) failures.push(`median kernel latency ${median.toFixed(1)} ms exceeds 120 ms`);

console.log(`median kernel latency: ${median.toFixed(1)} ms (budget 120 ms)`);
if (failures.length) {
  console.error(`\nsim-probe: FAIL (${failures.length})`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('sim-probe: PASS (rain origin-independent, other modes origin-dependent, area/depth consistent, monotone in stage)');
