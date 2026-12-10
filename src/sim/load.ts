import { SimError, type Edge, type Graph, type Node, type SimData } from './kernel';

export type Position = [number, number];
export type Corners = [Position, Position, Position, Position];

export type DisplayGrid = {
  width: 900;
  height: 640;
  corners: Corners;
  cellIndex: Int32Array;
};

export type LoadedSim = { data: SimData; display: DisplayGrid };

type AssetMeta = { bytes: number; sha256: string };

type DisplayMeta = {
  width: 900;
  height: 640;
  corners: Corners;
  lookup_i32le_b64: string;
  cdf_thresholds_m: number[];
};

type Meta = {
  schema: 1;
  crs: 'EPSG:32646';
  cell_size_m: 990;
  west_m: number;
  north_m: number;
  width: number;
  height: number;
  counts: {
    cells: number;
    nodes: number;
    edges: number;
    valid_hand: number;
    bound: number;
    exposure_clipped: number;
  };
  assets: Record<string, AssetMeta>;
  display: DisplayMeta;
};

const BINARY_NAMES = ['node_id.bin', 'exposure.bin'] as const;
const NODATA = 65535;
const CELL_SIZE_M = 990;
const DISPLAY_WIDTH = 900;
const DISPLAY_HEIGHT = 640;

function dataError(): never {
  throw new SimError('SIM_DATA');
}

function integrityError(): never {
  throw new SimError('SIM_INTEGRITY');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function readPosition(value: unknown): Position {
  if (!Array.isArray(value) || value.length !== 2) dataError();
  const [lon, lat] = value;
  if (!isFiniteNumber(lon) || !isFiniteNumber(lat)) dataError();
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) dataError();
  return [lon, lat];
}

function readCorners(value: unknown): Corners {
  if (!Array.isArray(value) || value.length !== 4) dataError();
  return [
    readPosition(value[0]),
    readPosition(value[1]),
    readPosition(value[2]),
    readPosition(value[3]),
  ];
}

function readAsset(value: unknown): AssetMeta {
  if (!isRecord(value)) dataError();
  if (!isInteger(value.bytes)) dataError();
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) dataError();
  return { bytes: value.bytes, sha256: value.sha256 };
}

function readMeta(value: unknown): Meta {
  if (!isRecord(value)) dataError();
  if (value.schema !== 1) dataError();
  if (value.crs !== 'EPSG:32646') dataError();
  if (value.cell_size_m !== CELL_SIZE_M) dataError();
  if (!isFiniteNumber(value.west_m) || !isFiniteNumber(value.north_m)) dataError();
  if (!isInteger(value.width, 1) || !isInteger(value.height, 1)) dataError();
  if (!isRecord(value.counts)) dataError();
  const counts = value.counts;
  const countKeys = ['cells', 'nodes', 'edges', 'valid_hand', 'bound', 'exposure_clipped'] as const;
  const parsedCounts = {} as Meta['counts'];
  for (const key of countKeys) {
    const entry = counts[key];
    if (!isInteger(entry)) dataError();
    parsedCounts[key] = entry;
  }
  if (!isRecord(value.display)) dataError();
  const display = value.display;
  if (display.width !== DISPLAY_WIDTH || display.height !== DISPLAY_HEIGHT) dataError();
  if (typeof display.lookup_i32le_b64 !== 'string' || display.lookup_i32le_b64.length === 0) {
    dataError();
  }
  const corners = readCorners(display.corners);
  if (!Array.isArray(display.cdf_thresholds_m) || display.cdf_thresholds_m.length === 0) {
    dataError();
  }
  const cdfThresholdsM: number[] = [];
  for (const threshold of display.cdf_thresholds_m) {
    if (!isFiniteNumber(threshold) || threshold <= 0) dataError();
    if (cdfThresholdsM.length > 0 && threshold <= (cdfThresholdsM[cdfThresholdsM.length - 1] as number)) {
      dataError();
    }
    cdfThresholdsM.push(threshold);
  }
  if (!isRecord(value.assets)) dataError();
  const assets: Record<string, AssetMeta> = {};
  for (const name of assetNames(cdfThresholdsM)) {
    assets[name] = readAsset(value.assets[name]);
  }
  if (!Array.isArray(value.provenance)) dataError();
  return {
    schema: 1,
    crs: 'EPSG:32646',
    cell_size_m: CELL_SIZE_M,
    west_m: value.west_m,
    north_m: value.north_m,
    width: value.width,
    height: value.height,
    counts: parsedCounts,
    assets,
    display: {
      width: DISPLAY_WIDTH,
      height: DISPLAY_HEIGHT,
      corners,
      lookup_i32le_b64: display.lookup_i32le_b64,
      cdf_thresholds_m: cdfThresholdsM,
    },
  };
}

function assetNames(cdfThresholdsM: readonly number[]): string[] {
  return [
    ...cdfThresholdsM.map((threshold) => `cdf_${threshold}.bin`),
    'node_id.bin',
    'exposure.bin',
    'graph.json',
  ];
}

function readNode(value: unknown, index: number): Node {
  if (!isRecord(value)) dataError();
  if (value.id !== index) dataError();
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) dataError();
  if (value.x < -180 || value.x > 180 || value.y < -90 || value.y > 90) dataError();
  if (!isFiniteNumber(value.bed_m)) dataError();
  return { id: index, x: value.x, y: value.y, bed_m: value.bed_m };
}

function readGraph(value: unknown, nodeCount: number): Graph {
  if (!isRecord(value)) dataError();
  if (!Array.isArray(value.nodes) || !Array.isArray(value.edges)) dataError();
  const nodes: Node[] = value.nodes.map((node, index) => readNode(node, index));
  if (nodes.length !== nodeCount) dataError();
  const seen = new Set<string>();
  const edges: Edge[] = value.edges.map((raw) => {
    if (!isRecord(raw)) dataError();
    const { a, b, length_m, dir } = raw;
    if (!isInteger(a) || !isInteger(b)) dataError();
    if (a >= nodes.length || b >= nodes.length || a >= b) dataError();
    if (!isFiniteNumber(length_m) || length_m <= 0) dataError();
    if (dir !== 'a→b' && dir !== 'b→a') dataError();
    const key = `${a}:${b}`;
    if (seen.has(key)) dataError();
    seen.add(key);
    return { a, b, length_m, dir };
  });
  return { nodes, edges };
}

function decodeUint16(buffer: ArrayBuffer): Uint16Array {
  if (buffer.byteLength % 2 !== 0) dataError();
  const view = new DataView(buffer);
  const out = new Uint16Array(buffer.byteLength / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = view.getUint16(index * 2, true);
  }
  return out;
}

function decodeLookup(encoded: string): Int32Array {
  let binary: string;
  try {
    binary = globalThis.atob(encoded);
  } catch {
    return dataError();
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (bytes.length % 4 !== 0) dataError();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Int32Array(bytes.length / 4);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = view.getInt32(index * 4, true);
  }
  return out;
}

async function digestHex(buffer: ArrayBuffer): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) integrityError();
  let digest: ArrayBuffer;
  try {
    digest = await subtle.digest('SHA-256', buffer);
  } catch {
    return integrityError();
  }
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    throw new SimError('SIM_FETCH');
  }
  if (!response.ok) throw new SimError('SIM_FETCH');
  try {
    return await response.arrayBuffer();
  } catch {
    throw new SimError('SIM_FETCH');
  }
}

function parseJson(buffer: ArrayBuffer): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return dataError();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return dataError();
  }
}

async function verifiedBytes(baseUrl: string, name: string, asset: AssetMeta): Promise<ArrayBuffer> {
  const bytes = await fetchBytes(new URL(name, baseUrl).href);
  if (bytes.byteLength !== asset.bytes) integrityError();
  const digest = await digestHex(bytes);
  if (digest !== asset.sha256) integrityError();
  return bytes;
}

export async function loadSim(baseUrl: string): Promise<LoadedSim> {
  const directory = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const metaBytes = await fetchBytes(new URL('meta.json', directory).href);
  const meta = readMeta(parseJson(metaBytes));

  if (!Number.isInteger(meta.width * meta.height)) dataError();
  const cells = meta.width * meta.height;
  if (meta.counts.cells !== cells) dataError();
  if (meta.counts.valid_hand > cells || meta.counts.bound > cells) dataError();
  if (meta.counts.exposure_clipped > cells) dataError();
  for (const name of BINARY_NAMES) {
    if (meta.assets[name].bytes !== cells * 2) integrityError();
  }
  const cdfNames = meta.display.cdf_thresholds_m.map((threshold) => `cdf_${threshold}.bin`);
  for (const name of cdfNames) {
    if (meta.assets[name].bytes !== cells) integrityError();
  }

  const buffers = new Map<string, ArrayBuffer>();
  for (const name of assetNames(meta.display.cdf_thresholds_m)) {
    buffers.set(name, await verifiedBytes(directory, name, meta.assets[name]));
  }

  const graph = readGraph(parseJson(buffers.get('graph.json') as ArrayBuffer), meta.counts.nodes);
  if (meta.counts.edges !== graph.edges.length) dataError();

  const nodeId = decodeUint16(buffers.get('node_id.bin') as ArrayBuffer);
  const exposure = decodeUint16(buffers.get('exposure.bin') as ArrayBuffer);
  if (nodeId.length !== cells || exposure.length !== cells) dataError();
  const cdf = cdfNames.map((name) => new Uint8Array(buffers.get(name) as ArrayBuffer));
  for (const grid of cdf) {
    if (grid.length !== cells) dataError();
  }

  let validHand = 0;
  let bound = 0;
  for (let index = 0; index < cells; index += 1) {
    if ((nodeId[index] as number) !== NODATA) validHand += 1;
    const binding = nodeId[index] as number;
    if (binding !== NODATA) {
      if (binding >= graph.nodes.length) dataError();
      bound += 1;
    }
  }
  // valid_hand is a property of the exported HAND grid, not of the payload;
  // the loader can only cross-check that it does not exceed the cell count.
  if (!(meta.counts.valid_hand >= 0 && meta.counts.valid_hand <= cells)) dataError();
  if (meta.counts.bound !== bound) dataError();

  const lookup = decodeLookup(meta.display.lookup_i32le_b64);
  const displayCells = meta.display.width * meta.display.height;
  if (lookup.length !== displayCells) dataError();
  for (const value of lookup) {
    if (value !== -1 && (value < 0 || value >= cells)) dataError();
  }

  const data: SimData = {
    width: meta.width,
    height: meta.height,
    cellSizeM: CELL_SIZE_M,
    nodeId,
    exposure,
    cdf,
    cdfThresholdsM: meta.display.cdf_thresholds_m,
    graph,
  };
  const display: DisplayGrid = {
    width: DISPLAY_WIDTH,
    height: DISPLAY_HEIGHT,
    corners: meta.display.corners,
    cellIndex: lookup,
  };
  return { data, display };
}
