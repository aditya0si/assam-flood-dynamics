import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { collectErrors, openApp, probeValue } from './helpers';

const DISCLOSURE =
  'Screening simulation only. No flow routing or hydraulics. Not a forecast. Not valid for warnings.';

function uint16(values: readonly number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => buffer.writeUInt16LE(value, index * 2));
  return buffer;
}

function int32(values: readonly number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => buffer.writeInt32LE(value, index * 4));
  return buffer;
}

function uint8(values: readonly number[]): Buffer {
  return Buffer.from(values);
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function buildFixture(): Record<string, Buffer> {
  const width = 4;
  const height = 1;
  const nodes = [
    { id: 0, x: 94.60906, y: 26.9805, bed_m: 91.58145904541016 },
    { id: 1, x: 94.66, y: 26.99, bed_m: 89.43695831298828 },
  ];
  const graph = { nodes, edges: [] as unknown[] };
  const nodeId = uint16([0, 0, 1, 1]);
  // Cumulative-fraction fixture: cells 0 and 1 sit fully below 1 m, cell 2 is half
  // below 2 m, cell 3 is dry. At a 2.0 m stage that is 2.5 cells of water over 2 nodes.
  const thresholds = [1, 2, 3, 4, 6, 10];
  const cdfRows = [
    [100, 100, 100, 100, 100, 100],
    [0, 0, 0, 100, 100, 100],
    [100, 100, 100, 100, 100, 100],
    [0, 0, 0, 0, 0, 0],
  ];
  const cdf = thresholds.map((_, k) => uint8(cdfRows.map((row) => row[k])));
  const exposure = uint16([1, 2, 3, 4]);
  const graphBytes = Buffer.from(JSON.stringify(graph), 'utf8');

  const displayWidth = 900;
  const displayHeight = 640;
  const lookup: number[] = [];
  for (let row = 0; row < displayHeight; row += 1) {
    for (let column = 0; column < displayWidth; column += 1) {
      lookup.push(Math.min(3, Math.floor(column / 225)));
    }
  }
  const lookupBytes = int32(lookup);

  const assets: Record<string, { bytes: number; sha256: string }> = {};
  thresholds.forEach((t, k) => {
    assets[`cdf_${t}.bin`] = { bytes: cdf[k].length, sha256: sha256(cdf[k]) };
  });
  assets['node_id.bin'] = { bytes: nodeId.length, sha256: sha256(nodeId) };
  assets['exposure.bin'] = { bytes: exposure.length, sha256: sha256(exposure) };
  assets['graph.json'] = { bytes: graphBytes.length, sha256: sha256(graphBytes) };

  const meta = {
    schema: 1,
    crs: 'EPSG:32646',
    west_m: 500000,
    north_m: 2900000,
    cell_size_m: 990,
    width,
    height,
    counts: {
      cells: width * height,
      nodes: nodes.length,
      edges: 0,
      valid_hand: 4,
      bound: 4,
      exposure_clipped: 0,
    },
    assets,
    provenance: [],
    display: {
      width: displayWidth,
      height: displayHeight,
      corners: [
        [94.55, 27.03],
        [94.73, 27.03],
        [94.73, 26.93],
        [94.55, 26.93],
      ],
      lookup_i32le_b64: lookupBytes.toString('base64'),
      cdf_thresholds_m: thresholds,
    },
  };
  const metaBytes = Buffer.from(JSON.stringify(meta), 'utf8');

  const out: Record<string, Buffer> = { 'meta.json': metaBytes };
  thresholds.forEach((t, k) => { out[`cdf_${t}.bin`] = cdf[k]; });
  out['node_id.bin'] = nodeId;
  out['exposure.bin'] = exposure;
  out['graph.json'] = graphBytes;
  return out;
}

async function mapClick(page: Page): Promise<void> {
  const canvas = page.locator('#map-viewport canvas').first();
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

test.describe('Simulator v2', () => {
  test('places an origin, changes inundation, and resets cleanly', async ({ page }) => {
    const errors = collectErrors(page);
    const fixture = buildFixture();

    await page.route(/elevation-tiles-prod/, (route) => route.abort());
    await page.route(/arcgisonline\.com/, (route) => route.abort());
    await page.route(/\/data\/sim\//, async (route) => {
      const name = new URL(route.request().url()).pathname.split('/').pop() ?? '';
      const body = fixture[name];
      if (!body) {
        await route.fulfill({ status: 404, body: 'missing' });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: name.endsWith('.json') ? 'application/json' : 'application/octet-stream',
        body,
      });
    });

    await openApp(page);

    const toggle = page.getByRole('button', { name: 'Simulator' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    const panel = page.locator('[data-sim-panel="true"]');
    await expect(panel).toBeVisible();
    await expect(panel.getByText(DISCLOSURE)).toBeVisible();
    await expect(page.getByText('Click the map to place an origin.')).toBeVisible();

    await mapClick(page);

    const marker = page.locator('[data-sim-origin="true"]');
    await expect(marker).toBeVisible();
    await expect(marker).toContainText('Simulation origin');
    await expect(page.locator('[data-sim-readout="origin-bed"]')).toHaveText('91.6 m bed');

    const flooded = page.locator('[data-sim-readout="flooded"]');
    await expect(flooded).toHaveText('1.9602');
    await expect(page.locator('[data-sim-readout="exposed"]')).toHaveText('4');
    await expect(page.locator('[data-sim-readout="deepest"]')).toHaveText('1.98');
    await expect(page.locator('[data-sim-readout="nodes"]')).toHaveText('2');

    await expect
      .poll(() => page.evaluate(() => Boolean((window as unknown as { __baanh?: { simWetLayer?: boolean } }).__baanh?.simWetLayer)))
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => Boolean((window as unknown as { __baanh?: { simWetSource?: boolean } }).__baanh?.simWetSource)))
      .toBe(true);

    await page.getByLabel('Simulation mode').selectOption('backwater');
    await expect(flooded).toHaveText('0.9801');
    await expect(panel.getByText(DISCLOSURE)).toBeVisible();

    const stage = page.getByLabel('Stage (m)');
    await stage.focus();
    for (let index = 0; index < 30; index += 1) {
      await stage.press('ArrowRight');
    }
    await expect(flooded).toHaveText('1.9602');
    await expect(panel.getByText(DISCLOSURE)).toBeVisible();

    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(marker).toHaveCount(0);
    await expect(flooded).toHaveText('—');
    await expect(page.locator('[data-sim-readout="exposed"]')).toHaveText('—');
    await expect
      .poll(() => page.evaluate(() => Boolean((window as unknown as { __baanh?: { simWetLayer?: boolean } }).__baanh?.simWetLayer)))
      .toBe(false);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(panel).toHaveCount(0);
    expect(await probeValue(page, 'styleLoaded')).toBe(true);
    await expect(page.locator('#map-viewport canvas')).toBeVisible();
    expect(await probeValue(page, 'frameFile')).toMatch(/frames\/step-00\.png$/);

    expect(errors, `unexpected browser errors:\n${errors.join('\n')}`).toEqual([]);
  });
});
