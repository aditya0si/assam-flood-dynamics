import type { ImageSource, Map as MapLibreMap } from 'maplibre-gl';
import { SimError } from './kernel';
import type { DisplayGrid } from './load';

export const WET_SOURCE_ID = 'baanh-sim-wet';
export const WET_LAYER_ID = 'baanh-sim-wet-layer';

const WET_RGBA: readonly [number, number, number, number] = [27, 101, 219, 168];

function mapError(): never {
  throw new SimError('SIM_MAP');
}

function buildWetImage(display: DisplayGrid, wet: Uint8Array): ImageData {
  const { width, height, cellIndex } = display;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) mapError();
  const image = context.createImageData(width, height);
  const pixels = image.data;
  for (let index = 0; index < cellIndex.length; index += 1) {
    const cell = cellIndex[index] as number;
    if (cell < 0 || cell >= wet.length) continue;
    if ((wet[cell] as number) !== 1) continue;
    const offset = index * 4;
    pixels[offset] = WET_RGBA[0];
    pixels[offset + 1] = WET_RGBA[1];
    pixels[offset + 2] = WET_RGBA[2];
    pixels[offset + 3] = WET_RGBA[3];
  }
  context.putImageData(image, 0, 0);
  try {
    return context.getImageData(0, 0, width, height);
  } catch {
    return mapError();
  }
}

function toPngUrl(display: DisplayGrid, wet: Uint8Array): string {
  const { width, height } = display;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) mapError();
  const image = buildWetImage(display, wet);
  context.putImageData(image, 0, 0);
  try {
    return canvas.toDataURL('image/png');
  } catch {
    return mapError();
  }
}

export function renderWet(
  map: MapLibreMap,
  display: DisplayGrid,
  wet: Uint8Array,
): void {
  try {
    if (!map.isStyleLoaded()) mapError();
    const url = toPngUrl(display, wet);
    const coordinates = display.corners;
    const existing = map.getSource(WET_SOURCE_ID);
    if (existing) {
      (existing as ImageSource).updateImage({ url, coordinates });
    } else {
      map.addSource(WET_SOURCE_ID, { type: 'image', url, coordinates });
    }
    if (!map.getLayer(WET_LAYER_ID)) {
      map.addLayer({
        id: WET_LAYER_ID,
        type: 'raster',
        source: WET_SOURCE_ID,
        paint: {
          'raster-opacity': 1,
          'raster-fade-duration': 0,
          'raster-resampling': 'nearest',
        },
      });
    }
  } catch (error) {
    if (error instanceof SimError) throw error;
    throw new SimError('SIM_MAP');
  }
}

export function clearWet(map: MapLibreMap): void {
  try {
    if (map.getLayer(WET_LAYER_ID)) map.removeLayer(WET_LAYER_ID);
  } catch {
    // A removed or replaced style has already discarded the layer.
  }
  try {
    if (map.getSource(WET_SOURCE_ID)) map.removeSource(WET_SOURCE_ID);
  } catch {
    // A removed or replaced style has already discarded the source.
  }
}
