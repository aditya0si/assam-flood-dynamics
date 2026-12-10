export type Mode = 'rain' | 'breach' | 'release' | 'backwater';

export type Node = { id: number; x: number; y: number; bed_m: number };
export type Edge = { a: number; b: number; length_m: number; dir: 'a→b' | 'b→a' };
export type Graph = { nodes: readonly Node[]; edges: readonly Edge[] };

export type SimData = {
  width: number;
  height: number;
  cellSizeM: 990;
  nodeId: Uint16Array;
  exposure: Uint16Array;
  cdf: readonly Uint8Array[];
  cdfThresholdsM: readonly number[];
  graph: Graph;
};

export type SimParams = {
  data: SimData;
  originId: number;
  mode: Mode;
  stageM: number;
  reachM: number;
};

export type SimResult = {
  wet: Uint8Array;
  floodedKm2: number;
  exposedResidents: number;
  maxDepthM: number;
};

export type SimErrorCode =
  | 'SIM_PARAMS'
  | 'SIM_FETCH'
  | 'SIM_DATA'
  | 'SIM_INTEGRITY'
  | 'SIM_MAP';

const SIM_ERROR_MESSAGES: Record<SimErrorCode, string> = {
  SIM_PARAMS: 'Invalid simulation parameters.',
  SIM_FETCH: 'Could not load simulation data.',
  SIM_DATA: 'Simulation data is invalid.',
  SIM_INTEGRITY: 'Simulation data failed its integrity check.',
  SIM_MAP: 'Could not display the simulation on the map.',
};

export class SimError extends Error {
  readonly code: SimErrorCode;

  constructor(code: SimErrorCode) {
    super(SIM_ERROR_MESSAGES[code]);
    this.name = 'SimError';
    this.code = code;
  }
}

const MODES: readonly Mode[] = ['rain', 'breach', 'release', 'backwater'];
const MODE_SET: ReadonlySet<string> = new Set(MODES);

const NODATA = 65535;
const CDF_NODATA = 255;
const CELL_AREA_KM2 = 0.9801;
const BREACH_LENGTH_M = 8000;
const EXP_GUARD = 700;

const MIN_STAGE_M = 0.5;
const MAX_STAGE_M = 8;
const MIN_REACH_M = 5000;
const MAX_REACH_M = 300000;

type Neighbor = { readonly to: number; readonly weightMm: number };
type Adjacency = Neighbor[][];

class MinHeap {
  private readonly dists: number[] = [];
  private readonly nodes: number[] = [];

  get size(): number {
    return this.dists.length;
  }

  push(dist: number, node: number): void {
    this.dists.push(dist);
    this.nodes.push(node);
    let i = this.dists.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.less(i, parent)) {
        this.swap(i, parent);
        i = parent;
      } else {
        break;
      }
    }
  }

  pop(): { dist: number; node: number } {
    const dist = this.dists[0] as number;
    const node = this.nodes[0] as number;
    const lastDist = this.dists.pop() as number;
    const lastNode = this.nodes.pop() as number;
    if (this.dists.length > 0) {
      this.dists[0] = lastDist;
      this.nodes[0] = lastNode;
      let i = 0;
      const length = this.dists.length;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < length && this.less(left, smallest)) smallest = left;
        if (right < length && this.less(right, smallest)) smallest = right;
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return { dist, node };
  }

  private less(a: number, b: number): boolean {
    const distA = this.dists[a] as number;
    const distB = this.dists[b] as number;
    if (distA !== distB) return distA < distB;
    return (this.nodes[a] as number) < (this.nodes[b] as number);
  }

  private swap(a: number, b: number): void {
    const distA = this.dists[a] as number;
    this.dists[a] = this.dists[b] as number;
    this.dists[b] = distA;
    const nodeA = this.nodes[a] as number;
    this.nodes[a] = this.nodes[b] as number;
    this.nodes[b] = nodeA;
  }
}

function buildAdjacency(
  nodeCount: number,
  edges: readonly Edge[],
  directedForward: boolean,
): Adjacency {
  const adjacency: Adjacency = Array.from({ length: nodeCount }, () => [] as Neighbor[]);
  for (const edge of edges) {
    const weightMm = Math.round(edge.length_m * 1000);
    if (directedForward) {
      const from = edge.dir === 'a→b' ? edge.a : edge.b;
      const to = edge.dir === 'a→b' ? edge.b : edge.a;
      (adjacency[from] as Neighbor[]).push({ to, weightMm });
    } else {
      (adjacency[edge.a] as Neighbor[]).push({ to: edge.b, weightMm });
      (adjacency[edge.b] as Neighbor[]).push({ to: edge.a, weightMm });
    }
  }
  for (const list of adjacency) {
    list.sort((p, q) => p.to - q.to);
  }
  return adjacency;
}

function dijkstra(nodeCount: number, adjacency: Adjacency, source: number): Float64Array {
  const distances = new Float64Array(nodeCount);
  distances.fill(Infinity);
  if (source < 0 || source >= nodeCount) return distances;
  distances[source] = 0;
  const heap = new MinHeap();
  heap.push(0, source);
  while (heap.size > 0) {
    const { dist, node } = heap.pop();
    if (dist !== (distances[node] as number)) continue;
    const neighbors = adjacency[node] as Neighbor[];
    for (const neighbor of neighbors) {
      const next = dist + neighbor.weightMm;
      if (next < (distances[neighbor.to] as number)) {
        distances[neighbor.to] = next;
        heap.push(next, neighbor.to);
      }
    }
  }
  return distances;
}

function exponentialFactor(distanceM: number, lengthM: number): number {
  const t = distanceM / lengthM;
  if (t > EXP_GUARD) return 0;
  return Math.exp(-t);
}

export function wetFraction(
  cdf: readonly Uint8Array[],
  thresholdsM: readonly number[],
  cellIndex: number,
  stageM: number,
): number {
  const count = thresholdsM.length;
  if (count === 0) return 0;
  for (let i = 0; i < count; i += 1) {
    if ((cdf[i] as Uint8Array)[cellIndex] === CDF_NODATA) return 0;
  }
  const last = count - 1;
  if (stageM > (thresholdsM[last] as number)) return 1;
  let upper = 0;
  while (upper < last && stageM > (thresholdsM[upper] as number)) upper += 1;
  const high = ((cdf[upper] as Uint8Array)[cellIndex] as number) / 100;
  let lower = 0;
  let lowerStage = 0;
  if (upper > 0) {
    lower = ((cdf[upper - 1] as Uint8Array)[cellIndex] as number) / 100;
    lowerStage = thresholdsM[upper - 1] as number;
  }
  const upperStage = thresholdsM[upper] as number;
  const span = upperStage - lowerStage;
  const fraction = span > 0
    ? lower + (high - lower) * ((stageM - lowerStage) / span)
    : high;
  if (!(fraction > 0)) return 0;
  return fraction > 1 ? 1 : fraction;
}

function invalidParams(): never {
  throw new SimError('SIM_PARAMS');
}

const DEPTH_FRACTION = 0.02;

/** Piecewise-linear inverse of the stored CDF: the HAND depth below which `target`
 *  of the block lies, in metres.
 *
 *  Depth cannot ship as a per-block HAND grid: a minimum is 0 in any block that
 *  touches a channel, and a median sits at the waterline whenever half the block is
 *  wet, so both collapse the readout to a constant. Inverting the CDF at a low
 *  fraction reports the deepest water the block actually claims. */
function handAtFraction(
  cdf: readonly Uint8Array[],
  thresholdsM: readonly number[],
  cellIndex: number,
  target: number,
): number {
  const count = cdf.length;
  if (count === 0) return 0;
  const first = ((cdf[0] as Uint8Array)[cellIndex] as number) / 100;
  if (first >= target) {
    const t0 = thresholdsM[0] as number;
    return first > 0 ? t0 * (target / first) : t0;
  }
  for (let k = 1; k < count; k += 1) {
    const lo = ((cdf[k - 1] as Uint8Array)[cellIndex] as number) / 100;
    const hi = ((cdf[k] as Uint8Array)[cellIndex] as number) / 100;
    if (hi >= target && hi > lo) {
      const loT = thresholdsM[k - 1] as number;
      const hiT = thresholdsM[k] as number;
      return loT + (hiT - loT) * ((target - lo) / (hi - lo));
    }
  }
  return thresholdsM[count - 1] as number;
}

function validateParams(params: SimParams): void {
  const { data, originId, mode, stageM, reachM } = params;
  if (!MODE_SET.has(mode)) invalidParams();
  if (!Number.isInteger(originId)) invalidParams();
  if (originId < 0 || originId >= data.graph.nodes.length) invalidParams();
  if (!Number.isFinite(stageM)) invalidParams();
  if (stageM < MIN_STAGE_M || stageM > MAX_STAGE_M) invalidParams();
  if (!Number.isFinite(reachM)) invalidParams();
  if (reachM < MIN_REACH_M || reachM > MAX_REACH_M) invalidParams();
}

function computeStages(
  nodeCount: number,
  graph: Graph,
  originId: number,
  mode: Mode,
  stageM: number,
  reachM: number,
): Float64Array {
  const stages = new Float64Array(nodeCount);
  if (mode === 'rain') {
    stages.fill(stageM);
    return stages;
  }

  const source = originId;
  const adjacency = buildAdjacency(nodeCount, graph.edges, mode === 'release');
  const distances = dijkstra(nodeCount, adjacency, source);

  for (let node = 0; node < nodeCount; node += 1) {
    const distanceMm = distances[node] as number;
    if (mode === 'breach') {
      if (!Number.isFinite(distanceMm)) continue;
      stages[node] = stageM * exponentialFactor(distanceMm / 1000, BREACH_LENGTH_M);
    } else if (mode === 'release') {
      if (!Number.isFinite(distanceMm)) continue;
      stages[node] = stageM * exponentialFactor(distanceMm / 1000, reachM);
    } else {
      stages[node] = distanceMm <= reachM * 1000 ? stageM : 0;
    }
  }
  return stages;
}

export function simulate(params: SimParams): SimResult {
  validateParams(params);
  const { data, originId, mode, stageM, reachM } = params;
  const stages = computeStages(data.graph.nodes.length, data.graph, originId, mode, stageM, reachM);
  return screenStages(data, stages);
}

export function screenStages(data: SimData, stages: ArrayLike<number>, depthDecimetres?: Uint8Array): SimResult {
  const { width, height, nodeId, exposure, cdf, cdfThresholdsM, graph } = data;
  const nodeCount = graph.nodes.length;
  const total = width * height;

  const wet = new Uint8Array(total);
  let floodedFraction = 0;
  let residentSum = 0;
  let maxDepthM = 0;

  for (let i = 0; i < total; i += 1) {
    const node = nodeId[i] as number;
    if (node === NODATA) continue;
    if ((cdf[0] as Uint8Array)[i] === CDF_NODATA) continue;
    const stage = node < nodeCount ? (stages[node] as number) : 0;
    const fraction = wetFraction(cdf, cdfThresholdsM, i, stage);
    if (!(fraction > 0)) continue;
    floodedFraction += fraction;
    residentSum += (exposure[i] as number) * fraction;
    // The mask, the node count and the area must all describe the same cells: a cell
    // that contributes area but paints nothing is the "flooded with zero wet cells"
    // inconsistency. Any nonzero fraction sets the bit.
    wet[i] = 1;
    // Depth is taken over the deepest half of what this cell actually claims, capped at
    // the deepest 2% of the block. Using a fixed 2% would report zero depth for a block
    // that is only 1% inundated, which is the "area > 0 but depth 0" bug.
    const target = Math.min(DEPTH_FRACTION, fraction / 2);
    const deepestHand = handAtFraction(cdf, cdfThresholdsM, i, target);
    const depth = stage - deepestHand;
    if (depthDecimetres) depthDecimetres[i] = Math.max(1, Math.min(255, Math.round(depth * 10)));
    if (depth > maxDepthM) maxDepthM = depth;
  }

  return {
    wet,
    floodedKm2: floodedFraction * CELL_AREA_KM2,
    exposedResidents: Math.round(residentSum),
    maxDepthM,
  };
}
