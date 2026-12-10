import type { Graph } from './kernel';

export type Storm = { local: number; upstream: number; duration: number; starting: number; soaked: boolean };
export const DEFAULT_STORM: Readonly<Storm> = { local: 0, upstream: 0, duration: 12, starting: 0, soaked: false };
export const MONSOON_STORM: Readonly<Storm> = { local: 14, upstream: 22, duration: 18, starting: 0.45, soaked: true };
export const MAX_DURATION_H = 36;
export const BANK_REFERENCE_M = 1;
const MAX_OVERFLOW_M = 8;
const SPEED_M_PER_HOUR = 12_000;
const BOUNDARY_LAG_H = 6;
const CORRIDOR_LENGTH_M = 60_000;
const SIDE_BRANCH_LENGTH_M = 18_000;
const RECESSION = 0.8;

type Link = { id: number; m: number };
export type Corridor = { id: number; outlet: number; head: number; nodes: number[]; downstream: number | null; lengthM: number };
export type CorridorNetwork = {
  corridors: Corridor[]; owner: Int32Array; down: Int32Array; lengthToDown: Float64Array;
  order: number[]; graph: Graph; distance: Float64Array;
};

export function buildCorridors(graph: Graph): CorridorNetwork {
  const n = graph.nodes.length;
  const adjacent: Link[][] = Array.from({ length: n }, () => []);
  for (const { a, b, length_m: m } of graph.edges) {
    adjacent[a]!.push({ id: b, m });
    adjacent[b]!.push({ id: a, m });
  }
  const seen = new Uint8Array(n);
  const settled = new Uint8Array(n);
  const distance = new Float64Array(n).fill(Infinity);
  const down = new Int32Array(n).fill(-1);
  const lengthToDown = new Float64Array(n);
  const order: number[] = [];
  for (let seed = 0; seed < n; seed++) {
    if (seen[seed]) continue;
    const component = [seed];
    seen[seed] = 1;
    for (let i = 0; i < component.length; i++) {
      for (const { id } of adjacent[component[i]!]!) {
        if (!seen[id]) { seen[id] = 1; component.push(id); }
      }
    }
    const terminals = component.filter((id) => adjacent[id]!.length <= 1);
    const outlet = (terminals.length ? terminals : component).reduce((best, id) => {
      const diff = graph.nodes[id]!.bed_m - graph.nodes[best]!.bed_m;
      return diff < 0 || (diff === 0 && id < best) ? id : best;
    });
    distance[outlet] = 0;
    // Shortest paths to the chosen terminal give one deterministic route at a braid.
    for (let i = 0; i < component.length; i++) {
      let next = -1;
      for (const id of component) {
        if (!settled[id] && (next < 0 || distance[id]! < distance[next]!)) next = id;
      }
      settled[next] = 1;
      order.push(next);
      for (const { id, m } of adjacent[next]!) {
        const candidate = distance[next]! + m;
        if (settled[id] || candidate >= distance[id]!) continue;
        distance[id] = candidate;
        down[id] = next;
        lengthToDown[id] = m;
      }
    }
  }
  const children: number[][] = Array.from({ length: n }, () => []);
  const longest = new Float64Array(n);
  for (const id of [...order].reverse()) {
    const to = down[id]!;
    if (to < 0) continue;
    children[to]!.push(id);
    longest[to] = Math.max(longest[to]!, longest[id]! + lengthToDown[id]!);
  }
  const corridors: Corridor[] = [];
  const owner = new Int32Array(n).fill(-1);
  for (const id of order) {
    const to = down[id]!;
    if (owner[id] === -1) {
      owner[id] = corridors.length;
      corridors.push({ id: owner[id]!, outlet: id, head: id, nodes: [], downstream: to < 0 ? null : owner[to]!, lengthM: 0 });
    }
    const corridor = corridors[owner[id]!]!;
    corridor.nodes.push(id);
    const progress = distance[id]! - distance[corridor.outlet]!;
    if (progress > corridor.lengthM) {
      corridor.head = id;
      corridor.lengthM = progress;
    }
    const sorted = children[id]!.sort((a, b) => (longest[b]! + lengthToDown[b]!) - (longest[a]! + lengthToDown[a]!) || a - b);
    for (const [rank, child] of sorted.entries()) {
      const sideBranch = rank > 0 && longest[child]! + lengthToDown[child]! >= SIDE_BRANCH_LENGTH_M;
      if (!sideBranch && progress + lengthToDown[child]! < CORRIDOR_LENGTH_M) owner[child] = corridor.id;
    }
  }
  return { corridors, owner, down, lengthToDown, order: order.reverse(), graph, distance };
}

export function runStorm(net: CorridorNetwork, settings: ReadonlyMap<number, Readonly<Storm>>) {
  const n = net.owner.length;
  // Timing is an assumed teaching parameter, not a measured velocity or arrival time.
  const lags = Float64Array.from(net.lengthToDown, (m) => m / SPEED_M_PER_HOUR);
  const longestLag = net.distance.reduce((max, m) => Math.max(max, m / SPEED_M_PER_HOUR), 0);
  const hours = Math.ceil(longestLag) + MAX_DURATION_H + BOUNDARY_LAG_H + 30;
  const pulse = Array.from({ length: hours + 1 }, () => new Float32Array(n));
  const levels = Array.from({ length: hours + 1 }, () => new Float32Array(n));
  const overflow = Array.from({ length: hours + 1 }, () => new Float32Array(n));
  const loss = Math.sqrt(RECESSION);
  for (let hour = 0; hour <= hours; hour++) {
    const response = pulse[hour]!;
    for (const id of net.order) {
      const c = net.corridors[net.owner[id]!]!;
      const s = settings.get(c.id) ?? DEFAULT_STORM;
      const runoff = s.soaked ? 0.8 : 0.35;
      if (hour > 0 && hour <= s.duration) response[id]! += s.local * runoff / c.nodes.length;
      if (id === c.head && hour > BOUNDARY_LAG_H && hour <= s.duration + BOUNDARY_LAG_H) response[id]! += s.upstream * runoff;
      const to = net.down[id]!;
      if (to >= 0 && response[id]! > 0) {
        const lag = lags[id]!;
        const when = hour + Math.floor(lag);
        const tail = lag % 1;
        const transfer = response[id]! * (loss ** lag);
        if (when <= hours) pulse[when]![to]! += transfer * (1 - tail);
        if (tail > 0 && when < hours) pulse[when + 1]![to]! += transfer * tail;
      }
      // A linear storage response builds gradually and recedes when supply stops.
      const prevRise = hour > 0 ? levels[hour - 1]![id]! - s.starting : 0;
      const level = s.starting + Math.max(0, prevRise) * RECESSION + response[id]! * 0.035;
      levels[hour]![id] = level;
      overflow[hour]![id] = Math.min(MAX_OVERFLOW_M, Math.max(0, level - BANK_REFERENCE_M));
    }
  }
  return { levels, overflow, hours };
}
