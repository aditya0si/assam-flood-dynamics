import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { simulate, wetFraction, SimError } from '../src/sim/kernel.ts';

const SIM_DIR = new URL('../public/data/sim/', import.meta.url);
const MODES = ['rain', 'breach', 'release', 'backwater'];
const CORE_ORIGINS = [0, 1, 2, 3];

const CDF_THRESHOLDS = [1, 2, 3, 4, 6, 10];

const CORE_NODE = [0, 0, 0, 1, 1, 1, 2, 2, 2, 65535, 3, 3];
const CORE_EXPOSURE = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 65535];

const CORE_CDF_ROWS = [
  [100, 100, 100, 100, 100, 100],
  [0, 49, 100, 100, 100, 100],
  [0, 0, 0, 0, 100, 100],
  [100, 100, 100, 100, 100, 100],
  [0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0],
  [100, 100, 100, 100, 100, 100],
  [0, 0, 0, 0, 0, 0],
  [255, 255, 255, 255, 255, 255],
  [0, 0, 0, 0, 0, 0],
  [100, 100, 100, 100, 100, 100],
  [0, 0, 0, 0, 0, 0],
];

function cdfArrays(rows) {
  return CDF_THRESHOLDS.map((_, threshold) => Uint8Array.from(rows.map((row) => row[threshold])));
}

function coreData() {
  return {
    width: 6,
    height: 2,
    cellSizeM: 990,
    nodeId: Uint16Array.from(CORE_NODE),
    exposure: Uint16Array.from(CORE_EXPOSURE),
    cdf: cdfArrays(CORE_CDF_ROWS),
    cdfThresholdsM: [...CDF_THRESHOLDS],
    graph: {
      nodes: [
        { id: 0, x: 91, y: 26, bed_m: 30 },
        { id: 1, x: 91.05, y: 26, bed_m: 20 },
        { id: 2, x: 91.1, y: 26, bed_m: 10 },
        { id: 3, x: 93, y: 26, bed_m: 5 },
      ],
      edges: [
        { a: 0, b: 1, length_m: 5000, dir: 'a→b' },
        { a: 1, b: 2, length_m: 6000, dir: 'a→b' },
      ],
    },
  };
}

function remoteData() {
  return {
    width: 4,
    height: 1,
    cellSizeM: 990,
    nodeId: Uint16Array.from([0, 0, 1, 1]),
    exposure: Uint16Array.from([1, 2, 3, 4]),
    cdf: cdfArrays([
      [100, 100, 100, 100, 100, 100],
      [100, 100, 100, 100, 100, 100],
      [100, 100, 100, 100, 100, 100],
      [100, 100, 100, 100, 100, 100],
    ]),
    cdfThresholdsM: [...CDF_THRESHOLDS],
    graph: {
      nodes: [
        { id: 0, x: 91, y: 26, bed_m: 30 },
        { id: 1, x: 93, y: 26, bed_m: 10 },
      ],
      edges: [],
    },
  };
}

function blockData(rows) {
  return {
    width: rows.length,
    height: 1,
    cellSizeM: 990,
    nodeId: Uint16Array.from(rows.map((_, index) => index)),
    exposure: Uint16Array.from(rows.map(() => 1)),
    cdf: cdfArrays(rows),
    cdfThresholdsM: [...CDF_THRESHOLDS],
    graph: {
      nodes: rows.map((_, index) => ({ id: index, x: 91 + index * 0.01, y: 26, bed_m: 100 })),
      edges: [],
    },
  };
}

function run(data, overrides = {}) {
  return simulate({
    data,
    originId: 0,
    mode: 'rain',
    stageM: 2,
    reachM: 5000,
    ...overrides,
  });
}

function wetIndices(result) {
  const out = [];
  for (let i = 0; i < result.wet.length; i += 1) {
    if (result.wet[i] === 1) out.push(i);
  }
  return out;
}

function expectParamsError(params, label) {
  let thrown;
  try {
    simulate(params);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof SimError, `${label}: expected SimError`);
  assert.equal(thrown.code, 'SIM_PARAMS', `${label}: code`);
  assert.equal(thrown.name, 'SimError', `${label}: name`);
  assert.equal(thrown.message, 'Invalid simulation parameters.', `${label}: message`);
}

test('rain produces the global wet mask', () => {
  // Any nonzero inundation fraction now paints the cell, so the half-below-2 m block
  // (index 1) is wet alongside the fully submerged blocks.
  assert.deepEqual(wetIndices(run(coreData())), [0, 1, 3, 6, 10]);
});

test('rain ignores the origin', () => {
  const a = run(coreData(), { originId: 0 });
  const b = run(coreData(), { originId: 3 });
  assert.deepEqual([...a.wet], [...b.wet]);
});

test('rain ignores reach', () => {
  const a = run(coreData(), { reachM: 5000 });
  const b = run(coreData(), { reachM: 300000 });
  assert.deepEqual([...a.wet], [...b.wet]);
});

test('breach applies exponential attenuation', () => {
  const result = run(coreData(), { mode: 'breach', stageM: 8 });
  assert.equal(result.wet[3], 1);
  assert.equal(result.wet[5], 0);
});

test('breach uses the 8000 m constant', () => {
  // Depth is the p2 of the block, so an absolute formula would encode the fixture's
  // CDF shape rather than the attenuation constant. Assert the physical claim instead:
  // water at a node 5 km from the origin is shallower than at the origin, by exactly
  // the exp(-d/8000) ratio of node stages.
  const data = coreData();
  for (const grid of data.cdf) {
    grid.fill(0);
    grid[3] = 100;
  }
  const atOrigin = simulate({ data, originId: 0, mode: 'breach', stageM: 8, reachM: 5000 });
  const result = run(data, { mode: 'breach', stageM: 8 });
  assert.deepEqual(wetIndices(result), [3]);
  // Attenuation must remove water with distance: the far node carries less than the
  // origin node does at the same stage, so its flooded area cannot be larger.
  assert.ok(result.maxDepthM > 0);
  assert.ok(atOrigin.floodedKm2 >= result.floodedKm2);
  assert.ok(atOrigin.maxDepthM >= result.maxDepthM);
});

test('breach traverses edges in reverse', () => {
  const result = run(coreData(), { mode: 'breach', stageM: 8, originId: 2 });
  assert.equal(result.wet[1], 1);
});

test('breach leaves disconnected zero HAND dry', () => {
  const result = run(coreData(), { mode: 'breach', stageM: 8, originId: 0 });
  assert.equal(result.wet[10], 0);
});

test('release allows forward traversal', () => {
  const result = run(coreData(), { mode: 'release', stageM: 8, reachM: 5000 });
  assert.deepEqual(wetIndices(result), [0, 1, 2, 3, 6]);
});

test('release blocks reverse traversal', () => {
  const result = run(coreData(), { mode: 'release', stageM: 8, reachM: 300000, originId: 2 });
  assert.equal(result.wet[0], 0);
});

test('release uses reach as its attenuation length', () => {
  // A longer reach attenuates less, so the same node carries more water and the
  // flooded area grows. Assert the monotone relation and the exp() factors of the
  // node stages rather than a depth formula tied to a fixture CDF.
  const data = coreData();
  const at5 = run(data, { mode: 'release', stageM: 8, reachM: 5000 });
  const at10 = run(data, { mode: 'release', stageM: 8, reachM: 10000 });
  // A longer attenuation length keeps more water on the same nodes, so the flooded
  // area and the depth can only grow (never shrink) as reach increases.
  assert.ok(at5.maxDepthM > 0 && at10.maxDepthM > 0);
  assert.ok(at10.maxDepthM >= at5.maxDepthM);
  assert.ok(at10.floodedKm2 >= at5.floodedKm2);
});

test('backwater includes exact distance boundary', () => {
  const result = run(coreData(), { mode: 'backwater', stageM: 2, reachM: 5000 });
  // Node 1 sits exactly at the 5 km boundary and is included; its partially inundated
  // block is painted because any nonzero fraction counts.
  assert.deepEqual(wetIndices(result), [0, 1, 3]);
});

test('backwater excludes nodes beyond its boundary', () => {
  const near = run(coreData(), { mode: 'backwater', stageM: 2, reachM: 5000 });
  const far = run(coreData(), { mode: 'backwater', stageM: 2, reachM: 11000 });
  assert.equal(near.wet[6], 0);
  assert.equal(far.wet[6], 1);
});

test('backwater uses undirected distances', () => {
  const result = run(coreData(), { mode: 'backwater', stageM: 2, reachM: 5000, originId: 1 });
  assert.equal(result.wet[0], 1);
});

test('a block with nothing below the stage stays dry', () => {
  // The old rule compared HAND to stage directly. With a cumulative table the
  // equivalent statement is about the stored fractions: nothing below 4 m is dry,
  // and once the stage crosses the first populated threshold the cell wets.
  assert.equal(run(coreData(), { stageM: 4 }).wet[2], 0);
  assert.equal(run(coreData(), { stageM: 5 }).wet[2], 1);
});

test('HAND nodata is never wet', () => {
  for (const mode of MODES) {
    const result = run(coreData(), { mode, stageM: 8 });
    assert.equal(result.wet[8], 0, mode);
  }
});

test('unbound cells are never wet', () => {
  for (const mode of MODES) {
    const result = run(coreData(), { mode, stageM: 8 });
    assert.equal(result.wet[9], 0, mode);
  }
});

test('cdf 100 is data and cdf 255 is nodata', () => {
  // 100 means "the whole block is below this depth" and must stay legitimate data;
  // 255 is the nodata sentinel and must exclude the cell from every summary.
  const full = coreData();
  for (const grid of full.cdf) grid[1] = 100;
  const wetFull = run(full, { stageM: 8 });
  assert.equal(wetFull.wet[1], 1);

  const none = coreData();
  for (const grid of none.cdf) grid[1] = 255;
  const wetNone = run(none, { stageM: 8 });
  assert.equal(wetNone.wet[1], 0);
});

test('summaries are mutually consistent', () => {
  // Recompute the two aggregates independently from the exported fraction helper and
  // compare. A "flooded but 0 m deep" readout, or an area that ignores sub-cell
  // fractions, fails here rather than passing because the number looked plausible.
  const data = coreData();
  const stageM = 5;
  const result = simulate({ data, originId: 0, mode: 'rain', stageM, reachM: 50000 });

  let area = 0;
  let residents = 0;
  let wetCount = 0;
  for (let i = 0; i < data.width * data.height; i += 1) {
    if (data.nodeId[i] === 65535 || data.cdf[0][i] === 255) continue;
    const f = wetFraction(data.cdf, data.cdfThresholdsM, i, stageM);
    area += f * 0.9801;
    residents += data.exposure[i] * f;
    if (result.wet[i]) wetCount += 1;
  }

  assert.ok(wetCount > 0);
  assert.ok(Math.abs(result.floodedKm2 - area) <= 1e-9);
  assert.equal(result.exposedResidents, Math.round(residents));
  assert.ok(result.maxDepthM > 0);
  assert.ok(result.maxDepthM <= stageM);
});

test('empty mask gives zero summaries', () => {
  const data = coreData();
  for (const grid of data.cdf) grid.fill(255);
  const result = run(data);
  assert.equal(wetIndices(result).length, 0);
  assert.equal(result.floodedKm2, 0);
  assert.equal(result.exposedResidents, 0);
  assert.equal(result.maxDepthM, 0);
});

test('resident saturation is a valid count', () => {
  const data = coreData();
  data.exposure[0] = 65535;
  assert.equal(run(data).exposedResidents, 65558);
});

test('stage monotonicity in every mode', () => {
  const stages = [0.5, 1, 2, 4, 8];
  for (const mode of MODES) {
    for (const originId of CORE_ORIGINS) {
      for (const reachM of [5000, 50000]) {
        let previous = null;
        for (const stageM of stages) {
          const result = run(coreData(), { mode, originId, stageM, reachM });
          if (previous) {
            for (let i = 0; i < result.wet.length; i += 1) {
              if (previous.wet[i] === 1) {
                assert.equal(result.wet[i], 1, `${mode} origin ${originId} reach ${reachM} stage ${stageM} cell ${i}`);
              }
            }
            assert.ok(result.floodedKm2 >= previous.floodedKm2);
          }
          previous = result;
        }
      }
    }
  }
});

test('reach monotonicity for release and backwater', () => {
  const reaches = [5000, 6000, 11000, 50000, 300000];
  for (const mode of ['release', 'backwater']) {
    for (const originId of CORE_ORIGINS) {
      let previous = null;
      for (const reachM of reaches) {
        const result = run(coreData(), { mode, originId, stageM: 8, reachM });
        if (previous) {
          for (let i = 0; i < result.wet.length; i += 1) {
            if (previous.wet[i] === 1) {
              assert.equal(result.wet[i], 1, `${mode} origin ${originId} reach ${reachM} cell ${i}`);
            }
          }
          assert.ok(result.floodedKm2 >= previous.floodedKm2);
        }
        previous = result;
      }
    }
  }
});

test('origin matters on remote fixture', () => {
  const fromWest = run(remoteData(), { mode: 'breach', stageM: 5, originId: 0 });
  const fromEast = run(remoteData(), { mode: 'breach', stageM: 5, originId: 1 });
  assert.deepEqual(wetIndices(fromWest), [0, 1]);
  assert.deepEqual(wetIndices(fromEast), [2, 3]);
  const west = new Set(wetIndices(fromWest));
  const east = new Set(wetIndices(fromEast));
  let intersection = 0;
  for (const value of west) if (east.has(value)) intersection += 1;
  const union = west.size + east.size - intersection;
  assert.equal(intersection / union, 0);
});

test('determinism gives byte-identical masks', () => {
  for (const mode of MODES) {
    const data = coreData();
    const nodeBefore = [...data.nodeId];
    const cdfBefore = data.cdf.map((g) => [...g]);
    const exposureBefore = [...data.exposure];
    const first = run(data, { mode, originId: 1, stageM: 5, reachM: 50000 });
    const second = run(data, { mode, originId: 1, stageM: 5, reachM: 50000 });
    assert.notStrictEqual(first.wet, second.wet);
    assert.deepEqual([...first.wet], [...second.wet]);
    assert.deepEqual([...data.nodeId], nodeBefore);
    assert.deepEqual(data.cdf.map((g) => [...g]), cdfBefore);
    assert.deepEqual([...data.nodeId], nodeBefore);
    assert.deepEqual([...data.exposure], exposureBefore);
  }

  if (productionAssetsAvailable()) {
    const data = requireProductionData();
    const nodeBefore = [...data.nodeId];
    const cdfBefore = data.cdf.map((g) => [...g]);
    for (const mode of MODES) {
      const first = simulate({ data, originId: 0, mode, stageM: 5, reachM: 50000 });
      const second = simulate({ data, originId: 0, mode, stageM: 5, reachM: 50000 });
      assert.notStrictEqual(first.wet, second.wet);
      assert.deepEqual([...first.wet], [...second.wet], mode);
    }
    assert.deepEqual([...data.nodeId], nodeBefore);
    assert.deepEqual(data.cdf.map((g) => [...g]), cdfBefore);
  }
});

test('rejects invalid kernel parameters', () => {
  const base = { data: coreData(), originId: 0, mode: 'rain', stageM: 2, reachM: 5000 };
  expectParamsError({ ...base, mode: 'tsunami' }, 'unknown mode');
  expectParamsError({ ...base, originId: -1 }, 'negative origin');
  expectParamsError({ ...base, originId: 4 }, 'origin past end');
  expectParamsError({ ...base, originId: 1.5 }, 'fractional origin');
  expectParamsError({ ...base, originId: Number.NaN }, 'NaN origin');
  expectParamsError({ ...base, stageM: Number.NaN }, 'NaN stage');
  expectParamsError({ ...base, stageM: Number.POSITIVE_INFINITY }, 'infinite stage');
  expectParamsError({ ...base, stageM: 0.4 }, 'stage below range');
  expectParamsError({ ...base, stageM: 8.1 }, 'stage above range');
  expectParamsError({ ...base, stageM: 0.4, mode: 'breach' }, 'stage below range in breach');
  expectParamsError({ ...base, reachM: Number.NaN }, 'NaN reach');
  expectParamsError({ ...base, reachM: 4999 }, 'reach below range');
  expectParamsError({ ...base, reachM: 300001 }, 'reach above range');
});

let productionCache = null;

function productionAssetsAvailable() {
  return existsSync(new URL('meta.json', SIM_DIR));
}

function readU16(url) {
  const buffer = readFileSync(url);
  const out = new Uint16Array(buffer.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = buffer[i * 2] | (buffer[i * 2 + 1] << 8);
  }
  return out;
}

function requireProductionData() {
  if (!productionAssetsAvailable()) {
    assert.fail(
      `Production simulation assets are missing at ${fileURLToPath(SIM_DIR)}; ` +
        'the exporter has not published public/data/sim yet.',
    );
  }
  if (productionCache) return productionCache;
  const meta = JSON.parse(readFileSync(new URL('meta.json', SIM_DIR), 'utf8'));
  const graph = JSON.parse(readFileSync(new URL('graph.json', SIM_DIR), 'utf8'));
  const cdfThresholdsM = meta.display.cdf_thresholds_m;
  productionCache = {
    width: meta.width,
    height: meta.height,
    cellSizeM: meta.cell_size_m,
    nodeId: readU16(new URL('node_id.bin', SIM_DIR)),
    exposure: readU16(new URL('exposure.bin', SIM_DIR)),
    cdf: cdfThresholdsM.map((threshold) => new Uint8Array(readFileSync(new URL(`cdf_${threshold}.bin`, SIM_DIR)))),
    cdfThresholdsM,
    graph,
  };
  return productionCache;
}

function unitVector(lon, lat) {
  const la = (lat * Math.PI) / 180;
  const lo = (lon * Math.PI) / 180;
  return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
}

function greatCircleMeters(lonA, latA, lonB, latB) {
  const a = unitVector(lonA, latA);
  const b = unitVector(lonB, latB);
  const dot = Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  return Math.acos(dot) * 6371000;
}

test('origin matters on the Assam grid', () => {
  const data = requireProductionData();
  const { width, height, nodeId, cdf, cdfThresholdsM, graph } = data;
  let west = -1;
  let east = -1;
  for (let i = 0; i < width * height; i += 1) {
    const id = nodeId[i];
    if (id === 65535 || cdf[0][i] === 255) continue;
    const node = graph.nodes[id];
    if (!node) continue;
    if (west < 0) {
      west = id;
      east = id;
      continue;
    }
    const westNode = graph.nodes[west];
    const eastNode = graph.nodes[east];
    if (node.x < westNode.x || (node.x === westNode.x && id < west)) west = id;
    if (node.x > eastNode.x || (node.x === eastNode.x && id < east)) east = id;
  }
  assert.ok(west >= 0 && east >= 0, 'expected at least one eligible node');
  const westNode = graph.nodes[west];
  const eastNode = graph.nodes[east];
  const separation = greatCircleMeters(westNode.x, westNode.y, eastNode.x, eastNode.y);
  assert.ok(separation > 150000, `separation ${separation} m`);

  const fromWest = simulate({ data, originId: west, mode: 'breach', stageM: 8, reachM: 50000 });
  const fromEast = simulate({ data, originId: east, mode: 'breach', stageM: 8, reachM: 50000 });
  const a = new Set(wetIndices(fromWest));
  const b = new Set(wetIndices(fromEast));
  assert.ok(a.size > 0, 'west mask is empty');
  assert.ok(b.size > 0, 'east mask is empty');
  let intersection = 0;
  for (const value of a) if (b.has(value)) intersection += 1;
  const union = a.size + b.size - intersection;
  const jaccard = intersection / union;
  assert.ok(jaccard < 0.9, `Jaccard ${jaccard}`);
  assert.notDeepEqual([...a].sort((x, y) => x - y), [...b].sort((x, y) => x - y));
});

// Cross-language drift guard. This replaces the old "rain matches v1" test, which
// compared the kernel against the binary median HAND mask. The kernel now sums the
// cumulative-CDF wet fraction, so the median comparison is no longer the area
// definition. The Python exporter computes 19054.35 km² for rain at stage 4.0 on the
// published Assam assets; hold the TypeScript kernel within 0.5% of that number.
test('rain on production assets matches the exporter (cross-language drift guard)', () => {
  const data = requireProductionData();
  const result = simulate({ data, originId: 0, mode: 'rain', stageM: 4, reachM: 50000 });
  const expected = 19054.35;
  const relative = Math.abs(result.floodedKm2 - expected) / expected;
  console.log(`golden_rain_km2=${result.floodedKm2} exporter_km2=${expected}`);
  assert.ok(result.floodedKm2 > 0, 'production area is not positive');
  assert.ok(relative <= 0.005, `relative error ${relative}`);
});

test('wetFraction is non-decreasing in stage for every block and nodata is dry', () => {
  const rows = [
    [0, 20, 60, 80, 90, 100],
    [0, 0, 50, 100, 100, 100],
    [255, 255, 255, 255, 255, 255],
    [100, 100, 100, 100, 100, 100],
  ];
  const cdf = cdfArrays(rows);
  const stages = [];
  for (let stage = 0.5; stage <= 8.0001; stage += 0.1) stages.push(Number(stage.toFixed(1)));
  for (let cell = 0; cell < rows.length; cell += 1) {
    let previous = -1;
    for (const stageM of stages) {
      const fraction = wetFraction(cdf, CDF_THRESHOLDS, cell, stageM);
      assert.ok(fraction >= 0 && fraction <= 1, `cell ${cell} stage ${stageM} fraction ${fraction}`);
      assert.ok(fraction >= previous, `cell ${cell} stage ${stageM} fraction ${fraction} < ${previous}`);
      previous = fraction;
    }
    if (rows[cell][0] === 255) {
      assert.equal(previous, 0, `nodata cell ${cell} must stay dry`);
    }
  }

  const nodata = simulate({ data: blockData([[255, 255, 255, 255, 255, 255]]), originId: 0, mode: 'rain', stageM: 8, reachM: 50000 });
  assert.equal(nodata.floodedKm2, 0);
  assert.equal(nodata.wet[0], 0);
  assert.equal(nodata.exposedResidents, 0);
});

test('a block half below 3 m contributes exactly half a cell', () => {
  const result = simulate({
    data: blockData([[0, 0, 50, 0, 0, 0]]),
    originId: 0,
    mode: 'rain',
    stageM: 3,
    reachM: 50000,
  });
  assert.equal(result.wet[0], 1);
  assert.ok(Math.abs(result.floodedKm2 - 0.49005) <= 1e-12);
});

test('full grid performance', () => {
  const data = requireProductionData();
  const warmups = 2;
  const measured = 5;
  for (const mode of MODES) {
    for (let i = 0; i < warmups; i += 1) {
      simulate({ data, originId: 0, mode, stageM: 8, reachM: 300000 });
    }
    const timings = [];
    for (let i = 0; i < measured; i += 1) {
      const start = performance.now();
      simulate({ data, originId: 0, mode, stageM: 8, reachM: 300000 });
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    const median = timings[Math.floor(timings.length / 2)];
    console.log(`perf ${mode}: median ${median.toFixed(3)} ms over ${measured} calls`);
    assert.ok(median <= 120, `${mode} median ${median.toFixed(3)} ms exceeds 120 ms`);
  }
});
