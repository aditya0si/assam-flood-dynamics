import { Popup, type CanvasSource, type Map as MapLibreMap, type MapMouseEvent } from 'maplibre-gl';
import type { FeatureCollection, LineString, Point } from 'geojson';
import type { CorridorNetwork } from './corridors';
import type { DisplayGrid } from './load';

const SOURCE = 'corridor-network';
const LINE = 'corridor-line';
const POINT = 'corridor-point';
const LINE_HIT = 'corridor-line-hit';
const POINT_HIT = 'corridor-point-hit';
const EMPHASIS = 'corridor-emphasis';
const EMPHASIS_POINT = 'corridor-emphasis-point';
const WATER = 'corridor-water';
const WATER_SOURCE = 'corridor-water-grid';
export const WATER_COLORS = [ [103,213,243], [61,143,249], [151,108,248] ] as const;
const HIT_LAYERS = [LINE_HIT, POINT_HIT];

export function corridorHoverPoint(map: MapLibreMap) {
  if (!map.getLayer(LINE_HIT) || !map.getLayer(POINT_HIT)) return null;
  const { clientWidth: w, clientHeight: h } = map.getCanvas();
  const { left, top } = map.getCanvas().getBoundingClientRect();
  for (let y = 62; y < h - 34; y += 12) {
    for (let x = 390; x < w - 40; x += 12) {
      if (map.queryRenderedFeatures([x, y], { layers: HIT_LAYERS }).length) return { x: x + left, y: y + top };
    }
  }
  return null;
}

export function installCorridorMap(map: MapLibreMap, net: CorridorNetwork, labels: string[], select: (id: number) => void) {
  const geometry: FeatureCollection<LineString | Point, { id: number }> = { type: 'FeatureCollection', features: [] };
  const position = (id: number) => [net.graph.nodes[id]!.x, net.graph.nodes[id]!.y];
  // Paint all exported links, including alternate braid edges not used by the routing tree.
  for (const { a, b } of net.graph.edges) {
    const upstream = net.down[a] === b ? a : net.down[b] === a ? b : net.distance[a]! >= net.distance[b]! ? a : b;
    geometry.features.push({ type: 'Feature', properties: { id: net.owner[upstream]! }, geometry: { type: 'LineString', coordinates: [position(a), position(b)] } });
  }
  for (const { id, outlet } of net.corridors) {
    geometry.features.push({ type: 'Feature', properties: { id }, geometry: { type: 'Point', coordinates: position(outlet) } });
  }
  map.addSource(SOURCE, { type: 'geojson', data: geometry });
  const pointFilter: Parameters<MapLibreMap['setFilter']>[1] = ['==', ['geometry-type'], 'Point'];
  const lineFilter: Parameters<MapLibreMap['setFilter']>[1] = ['==', ['geometry-type'], 'LineString'];
  map.addLayer({ id: LINE, type: 'line', source: SOURCE, filter: lineFilter, paint: { 'line-color': '#83cbbf', 'line-width': 2.2, 'line-opacity': 0.85 } });
  map.addLayer({ id: POINT, type: 'circle', source: SOURCE, filter: pointFilter, paint: { 'circle-color': '#94d7ce', 'circle-radius': 2.8, 'circle-stroke-width': 1, 'circle-stroke-color': '#102725' } });
  map.addLayer({ id: EMPHASIS, type: 'line', source: SOURCE, filter: ['==', ['get', 'id'], -1], paint: { 'line-color': '#ffcd80', 'line-width': 4.5 } });
  map.addLayer({ id: EMPHASIS_POINT, type: 'circle', source: SOURCE, filter: ['==', ['get', 'id'], -1], paint: { 'circle-color': '#ffcd80', 'circle-radius': 5 } });
  map.addLayer({ id: LINE_HIT, type: 'line', source: SOURCE, filter: lineFilter, paint: { 'line-width': 16, 'line-opacity': 0 } });
  map.addLayer({ id: POINT_HIT, type: 'circle', source: SOURCE, filter: pointFilter, paint: { 'circle-radius': 10, 'circle-opacity': 0 } });
  const popup = new Popup({ closeButton: false, closeOnClick: false, offset: 14, className: 'corridor-hover-popup' });
  let hovered: number | null = null;
  let selected = -1;
  const update = () => {
    const ids: Parameters<MapLibreMap['setFilter']>[1] = ['in', ['get', 'id'], ['literal', [selected, hovered ?? -1]]];
    map.setFilter(EMPHASIS, ids);
    map.setFilter(EMPHASIS_POINT, ids);
  };
  const hit = (e: MapMouseEvent) => {
    const id = map.queryRenderedFeatures(e.point, { layers: HIT_LAYERS })[0]?.properties?.id;
    return typeof id === 'number' && net.corridors[id] ? id : null;
  };
  const move = (e: MapMouseEvent) => {
    const id = hit(e);
    if (id !== hovered) { hovered = id; update(); }
    map.getCanvas().style.cursor = id === null ? '' : 'pointer';
    if (id === null) { popup.remove(); return; }
    const title = document.createElement('span');
    title.dataset.corridorHover = String(id);
    title.textContent = labels[id]!;
    popup.setLngLat(e.lngLat).setDOMContent(title);
    if (!popup.isOpen()) popup.addTo(map);
  };
  const leave = () => {
    if (hovered !== null) { hovered = null; update(); }
    popup.remove();
    map.getCanvas().style.cursor = '';
  };
  const click = (e: MapMouseEvent) => { const id = hit(e); if (id !== null) select(id); };
  map.on('mousemove', move);
  map.on('click', click);
  map.getCanvas().addEventListener('mouseleave', leave);
  return {
    select(id: number) { selected = id; update(); },
    destroy() {
      map.off('mousemove', move);
      map.off('click', click);
      map.getCanvas().removeEventListener('mouseleave', leave);
      leave();
      for (const layer of [POINT_HIT, LINE_HIT, EMPHASIS_POINT, EMPHASIS, POINT, LINE]) if (map.getLayer(layer)) map.removeLayer(layer);
      if (map.getSource(SOURCE)) map.removeSource(SOURCE);
    },
  };
}

export function createCorridorWater(map: MapLibreMap, display: DisplayGrid) {
  const canvas = document.createElement('canvas');
  canvas.width = display.width;
  canvas.height = display.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not draw the inundation layer.');
  const image = ctx.createImageData(canvas.width, canvas.height);
  map.addSource(WATER_SOURCE, { type: 'canvas', canvas, animate: false, coordinates: display.corners });
  map.addLayer({ id: WATER, type: 'raster', source: WATER_SOURCE, paint: { 'raster-fade-duration': 0, 'raster-resampling': 'nearest' } }, LINE);
  return {
    paint(depth: Uint8Array) {
      const pixels = image.data;
      pixels.fill(0);
      for (let i = 0; i < display.cellIndex.length; i++) {
        const d = depth[display.cellIndex[i]!] ?? 0;
        if (!d) continue;
        const color = WATER_COLORS[d < 10 ? 0 : d < 20 ? 1 : 2];
        const j = i * 4;
        pixels[j] = color[0]; pixels[j + 1] = color[1]; pixels[j + 2] = color[2]; pixels[j + 3] = 190;
      }
      ctx.putImageData(image, 0, 0);
      canvas.dataset.hasWater = depth.some((d) => d > 0) ? 'true' : 'false';
      const source = map.getSource<CanvasSource>(WATER_SOURCE);
      source?.play();
      source?.pause();
    },
    destroy() {
      if (map.getLayer(WATER)) map.removeLayer(WATER);
      if (map.getSource(WATER_SOURCE)) map.removeSource(WATER_SOURCE);
    },
  };
}

export function corridorWaterIsPainted(map: MapLibreMap) {
  return map.getSource<CanvasSource>(WATER_SOURCE)?.getCanvas().dataset.hasWater === 'true';
}
