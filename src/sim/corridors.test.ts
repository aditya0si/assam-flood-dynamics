import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Graph } from './kernel.ts';
import { buildCorridors, runStorm, DEFAULT_STORM } from './corridors.ts';

const graph: Graph = {
  nodes: Array.from({ length: 5 }, (_, id) => ({ id, x: 90 + id / 20, y: 26, bed_m: [5, 10, 25, 20, 8][id]! })),
  edges: [{ a: 2, b: 1, length_m: 72000, dir: 'a→b' }, { a: 3, b: 1, length_m: 72000, dir: 'a→b' }, { a: 1, b: 0, length_m: 72000, dir: 'a→b' }],
};

test('a local storm travels downstream later, without wetting sibling or disconnected reaches', () => {
  const net = buildCorridors(graph);
  const upstream = net.owner[2]!;
  assert.notEqual(upstream, net.owner[3]);
  assert.notEqual(upstream, net.owner[0]);
  const scenario = runStorm(net, new Map([[upstream, { ...DEFAULT_STORM, local: 25 }]]));
  const first = (node: number) => scenario.levels.findIndex((s) => s[node]! > 0);
  assert.ok(first(2) > 0);
  assert.ok(first(1) > first(2));
  assert.ok(first(0) > first(1));
  assert.equal(first(3), -1);
  assert.equal(first(4), -1);
  assert.ok(scenario.levels.at(-1)![0]! < Math.max(...scenario.levels.map((s) => s[0]!)));
});

test('boundary rain is delayed, and a soaked catchment raises levels more than dry ground', () => {
  const net = buildCorridors(graph);
  const id = net.owner[2]!;
  const run = (local: number, upstream: number, soaked: boolean) => runStorm(net, new Map([[id, { ...DEFAULT_STORM, local, upstream, soaked }]])).levels;
  assert.ok(run(0, 0, false).every((frame) => frame.every((v) => v === 0)));
  assert.ok(run(0, 20, false).findIndex((s) => s[2]! > 0) > run(20, 0, false).findIndex((s) => s[2]! > 0));
  assert.ok(run(20, 0, true)[5]![2]! > run(20, 0, false)[5]![2]!);
});

test('the committed map assigns every channel node, and routes only along committed edges', () => {
  const real = JSON.parse(readFileSync(new URL('../../public/data/sim/graph.json', import.meta.url), 'utf8')) as Graph;
  const net = buildCorridors(real);
  const edges = new Set(real.edges.flatMap(({a,b}) => [`${a}:${b}`, `${b}:${a}`]));
  assert.equal(net.order.length, real.nodes.length);
  const positions = new Map(net.order.map((node, i) => [node, i]));
  assert.equal(positions.size, real.nodes.length);
  assert.ok(net.corridors.every((c) => c.nodes.length > 0 && net.owner[c.outlet] === c.id));
  for (const {id} of real.nodes) {
    assert.ok(net.corridors[net.owner[id]!]!.nodes.includes(id));
    const to = net.down[id]!;
    if (to >= 0) {
      assert.ok(edges.has(`${id}:${to}`));
      assert.ok(positions.get(id)! < positions.get(to)!);
    }
  }
});
