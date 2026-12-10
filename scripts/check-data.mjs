#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { decodePng, countOpaquePixels } from './lib/png.mjs';
import {
  districtRiskSchema,
  exposureSchema,
  featureCollectionSchema,
  floodSummarySchema,
  frameIndexSchema,
  hotspotFeatureCollectionSchema,
  manifestSchema,
  monsoonSeriesSchema,
  provenanceSchema,
  rainfallForecastSchema,
  rainfallSchema,
  riskZoneFeatureCollectionSchema,
  scenarioSchema,
  scorecardSchema,
} from '../src/data/schemas.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'public', 'data');
const SIM_DATA = path.join(DATA, 'sim');
const FAILURES = [];
const CHECKS = [];
const cache = new Map();

function readJson(relative) {
  if (cache.has(relative)) return cache.get(relative);
  const absolute = path.join(DATA, relative);
  const raw = fs.readFileSync(absolute, 'utf8');
  const value = JSON.parse(raw);
  cache.set(relative, value);
  return value;
}

function fail(message) {
  FAILURES.push(message);
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function close(actual, expected, tolerance, label) {
  assert(Number.isFinite(actual), `${label}: not a finite number (${actual})`);
  assert(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} +/- ${tolerance}, got ${actual}`,
  );
}

function check(name, fn) {
  const started = Date.now();
  try {
    fn();
    CHECKS.push({ name, ok: true });
    console.log(`  PASS  ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    CHECKS.push({ name, ok: false });
    console.log(`  FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function walkFiles(dir, suffix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(absolute, suffix));
    else if (!suffix || entry.name.endsWith(suffix)) out.push(absolute);
  }
  return out.sort();
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function getCoordinates(geometry) {
  if (!geometry || !geometry.type) fail('feature has no geometry');
  const coords = geometry.coordinates;
  if (!Array.isArray(coords)) fail(`geometry ${geometry.type} has no coordinates`);
  const points = [];
  const visit = (node) => {
    if (node.length === 2 && typeof node[0] === 'number' && typeof node[1] === 'number') {
      points.push(node);
      return;
    }
    for (const child of node) visit(child);
  };
  visit(coords);
  assert(points.length > 0, `geometry ${geometry.type} has no finite coordinate pairs`);
  return points;
}

function validateFeatureCollection(relative, options = {}) {
  const parsed = featureCollectionSchema.safeParse(readJson(relative));
  assert(parsed.success, `${relative}: ${parsed.error?.issues[0]?.message ?? 'schema failed'}`);
  const collection = parsed.data;
  assert(collection.features.length > 0, `${relative}: no features`);
  if (options.count !== undefined) {
    assert(
      collection.features.length === options.count,
      `${relative}: expected ${options.count} features, found ${collection.features.length}`,
    );
  }
  const allowedClasses = new Set([
    'source',
    'derived',
    'scenario',
    'synthetic',
    'reference',
    'observed',
    'reanalysis',
  ]);
  const ids = new Set();
  for (const [index, feature] of collection.features.entries()) {
    assert(feature.geometry && feature.geometry.type, `${relative}: feature ${index} has no geometry`);
    assert(Array.isArray(feature.geometry.coordinates), `${relative}: feature ${index} has no coordinates`);
    const properties = feature.properties ?? {};
    assert(
      allowedClasses.has(properties.class),
      `${relative}: feature ${index} has invalid class ${JSON.stringify(properties.class)}`,
    );
    if (options.requireLabel !== false) {
      assert(
        typeof properties.label === 'string' && properties.label.length > 0,
        `${relative}: feature ${index} has no label`,
      );
    }
    if (options.idKey) {
      const id = properties[options.idKey];
      assert(typeof id === 'string' && id.length > 0, `${relative}: feature ${index} has no ${options.idKey}`);
      assert(!ids.has(id), `${relative}: duplicate ${options.idKey} ${id}`);
      ids.add(id);
    }
    if (options.coordinates !== false) {
      for (const [lon, lat] of getCoordinates(feature.geometry)) {
        assert(Number.isFinite(lon) && Number.isFinite(lat), `${relative}: non-finite coordinate`);
        assert(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90, `${relative}: swapped lon/lat`);
        assert(
          lon >= AOI[0] - 0.02 && lon <= AOI[2] + 0.02 && lat >= AOI[1] - 0.02 && lat <= AOI[3] + 0.02,
          `${relative}: coordinate ${lon},${lat} outside AOI`,
        );
      }
    }
  }
  return collection;
}

const manifest = readJson('manifest.json');
const scenario = readJson('scenario.json');
const summary = readJson('flood/flood-summary.json');
const frameIndex = readJson('flood/frame-index.json');
const risk = readJson('risk/district-risk.json');
const series = readJson('series/monsoon-series.json');
const rainfall = readJson('series/rainfall.json');
const rainfallForecast = readJson('series/rainfall-forecast.json');
const exposure = readJson('exposure/district-exposure.json');
const provenance = readJson('provenance.json');
const report = readJson('validation-report.json');
const scorecard = readJson('validation/scorecard.json');
const AOI = frameIndex.bbox;

console.log('check-data: committed JSON schemas, manifest integrity and A-series invariants');
console.log(`  root: ${path.relative(ROOT, DATA)}`);

check('manifest schema and dataset identity', () => {
  const parsed = manifestSchema.safeParse(manifest);
  assert(parsed.success, parsed.error?.issues[0]?.message ?? 'manifest schema failed');
  assert(manifest.schema_version === '1.0.0', `unexpected schema_version ${manifest.schema_version}`);
  assert(manifest.step_count === 12, `expected 12 steps, found ${manifest.step_count}`);
  assert(manifest.dataset_version === '2026.10.0', `unexpected dataset_version ${manifest.dataset_version}`);
  assert(
    manifest.scenario_id === scenario.scenario_id && scenario.scenario_id === summary.scenario_id,
    'scenario_id mismatch between manifest, scenario and summary',
  );
});

check('every JSON file parses, including strict finite numbers', () => {
  const jsonFiles = walkFiles(DATA).filter((file) => file.endsWith('.json') || file.endsWith('.geojson'));
  assert(jsonFiles.length >= 15, `expected at least 15 JSON files, found ${jsonFiles.length}`);
  for (const file of jsonFiles) {
    const relative = path.relative(DATA, file).replaceAll('\\', '/');
    const text = fs.readFileSync(file, 'utf8');
    try {
      JSON.parse(text);
    } catch (error) {
      fail(`${relative}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
});

check('core JSON schemas (scenario, summary, frame index, risk, series, provenance)', () => {
  const pairs = [
    ['scenario.json', scenarioSchema, scenario],
    ['flood/flood-summary.json', floodSummarySchema, summary],
    ['flood/frame-index.json', frameIndexSchema, frameIndex],
    ['risk/district-risk.json', districtRiskSchema, risk],
    ['series/monsoon-series.json', monsoonSeriesSchema, series],
    ['series/rainfall.json', rainfallSchema, rainfall],
    ['series/rainfall-forecast.json', rainfallForecastSchema, rainfallForecast],
    ['exposure/district-exposure.json', exposureSchema, exposure],
    ['provenance.json', provenanceSchema, provenance],
  ];
  for (const [name, schema, value] of pairs) {
    const parsed = schema.safeParse(value);
    assert(parsed.success, `${name}: ${parsed.error?.issues[0]?.message ?? 'schema failed'}`);
  }
});

check('risk-zone and hotspot schemas', () => {
  for (const [name, schema] of [
    ['risk/risk-zones.geojson', riskZoneFeatureCollectionSchema],
    ['risk/hotspots.geojson', hotspotFeatureCollectionSchema],
  ]) {
    const parsed = schema.safeParse(readJson(name));
    assert(parsed.success, `${name}: ${parsed.error?.issues[0]?.message ?? 'schema failed'}`);
  }
});

check('validation report exists, is pass, and carries V-A1..V-A10', () => {
  assert(report.status === 'pass', `validation report status is ${report.status}`);
  assert(report.counts?.failures === 0, 'validation report records failures');
  assert(report.dataset_version === manifest.dataset_version, 'report dataset_version mismatch');
  assert(Array.isArray(report.checks) && report.checks.length >= 31, 'report has fewer than 31 gates');
  const byId = new Map();
  for (const gate of report.checks) {
    assert(gate.status === 'pass', `${gate.id} ${gate.name}: status ${gate.status}`);
    byId.set(gate.id, gate);
  }
  for (let index = 1; index <= 10; index += 1) {
    const id = `V-A${index}`;
    assert(byId.has(id), `missing ${id} in validation report`);
  }
  for (const id of ['V01', 'V07', 'V10', 'V13', 'V20', 'V21', 'V22']) {
    assert(byId.has(id), `missing ${id} in validation report`);
  }
});

check('manifest integrity: every committed file listed once, size and sha256 match', () => {
  // v2 simulation assets have their own metadata and SHA-256 checks in
  // meta.json plus the dedicated budget/loader gates; they are not part of the
  // v1 manifest inventory.
  const actual = walkFiles(DATA)
    .filter((file) => path.basename(file) !== 'manifest.json')
    .filter((file) => !file.startsWith(`${SIM_DATA}${path.sep}`))
    .map((file) => `data/${path.relative(DATA, file).replaceAll('\\', '/')}`);
  const listed = manifest.files.map((entry) => entry.path);
  assert(manifest.files.length === listed.length, 'duplicate manifest entry names');
  assert(new Set(listed).size === listed.length, 'duplicate manifest paths');
  for (const relative of actual) {
    assert(listed.includes(relative), `unlisted committed file ${relative}`);
  }
  for (const entry of manifest.files) {
    const relative = entry.path.replace(/^data\//, '');
    const absolute = path.join(DATA, relative);
    assert(fs.existsSync(absolute), `manifest lists missing file ${entry.path}`);
    const bytes = fs.statSync(absolute).size;
    assert(bytes === entry.bytes, `${entry.path}: expected ${entry.bytes} bytes, got ${bytes}`);
    assert(sha256(absolute) === entry.sha256, `${entry.path}: sha256 mismatch`);
  }
  assert(actual.length === manifest.files.length, `manifest lists ${manifest.files.length} of ${actual.length} files`);
});

check('GeoJSON layers: geometry, class/label, coordinates and unique ids', () => {
  validateFeatureCollection('admin/assam-districts.geojson', {
    idKey: 'district_id',
    count: 33,
  });
  validateFeatureCollection('admin/assam-state.geojson', { idKey: 'state_id', count: 1 });
  validateFeatureCollection('hydro/assam-rivers.geojson', { idKey: 'river_id', count: 860 });
  validateFeatureCollection('risk/risk-zones.geojson', { idKey: 'zone_id', count: 1747 });
  validateFeatureCollection('risk/hotspots.geojson', { idKey: 'hotspot_id', count: 20 });
  validateFeatureCollection('assets/critical-facilities.geojson', { idKey: 'osm_id', count: 1183 });
  validateFeatureCollection('gauges/virtual-gauges.geojson', { idKey: 'gauge_id', count: 8 });
});

check('district join: ranking and boundary layers agree', () => {
  const districts = validateFeatureCollection('admin/assam-districts.geojson', {
    idKey: 'district_id',
    count: 33,
  });
  const boundaryIds = new Set(districts.features.map((feature) => feature.properties.district_id));
  const riskIds = new Set(risk.districts.map((district) => district.district_id));
  for (const id of boundaryIds) assert(riskIds.has(id), `district ${id} has no risk row`);
  for (const id of riskIds) assert(boundaryIds.has(id), `risk row ${id} has no boundary`);
});

check('risk ranking: 33 dense ranks, finite scores 0-100, counts agree', () => {
  assert(risk.districts.length === 33, `expected 33 districts, found ${risk.districts.length}`);
  assert(risk.counts.total === 33, `counts.total is ${risk.counts.total}`);
  const ranks = risk.districts.map((district) => district.rank).sort((a, b) => a - b);
  for (let index = 0; index < ranks.length; index += 1) {
    assert(ranks[index] === index + 1, `rank ${index + 1} missing or duplicated`);
  }
  for (const district of risk.districts) {
    assert(Number.isFinite(district.risk_score), `${district.name}: non-finite risk score`);
    assert(district.risk_score >= 0 && district.risk_score <= 100, `${district.name}: score outside 0-100`);
    assert(district.area_share >= 0 && district.area_share <= 1, `${district.name}: invalid area_share`);
    assert(district.valid_area_share >= 0 && district.valid_area_share <= 1, `${district.name}: invalid coverage`);
  }
  const top = [...risk.districts].sort((a, b) => a.rank - b.rank)[0];
  assert(top.name === 'Sivasagar', `top district is ${top.name}, expected Sivasagar`);
  close(top.risk_score, 66.805, 1e-9, 'top district score');
});

check('P0.1 risk weights: two drivers sum to 1.0 and are the applied weights', () => {
  assert(
    typeof risk.weights_version === 'string' && risk.weights_version.length > 0,
    'weights_version is missing',
  );
  assert(!('depth' in risk.weights), 'risk.weights must not contain a depth driver');
  close(risk.weights.area_share, 0.5625, 1e-12, 'area weight');
  close(risk.weights.duration, 0.4375, 1e-12, 'duration weight');
  close(risk.weights.area_share + risk.weights.duration, 1.0, 1e-12, 'weights sum');

  const references = risk.reference_values;
  for (const district of risk.districts) {
    const areaTerm = Math.min(district.area_share / references.area_share_saturation, 1);
    const durationTerm = Math.min(
      district.mean_duration_days / references.duration_saturation_days,
      1,
    );
    const expected = 100 * (risk.weights.area_share * areaTerm + risk.weights.duration * durationTerm);
    close(district.risk_score, expected, 1e-3, `${district.name} applied score`);
  }
});

check('P0.2 depth context varies across the 33 districts', () => {
  const shares = risk.districts.map((district) => district.depth_over_1_5m_share);
  const distinct = new Set(shares.map((value) => value.toFixed(6)));
  assert(distinct.size > 1, `depth_over_1_5m_share is constant at ${shares[0]}`);
  for (const district of risk.districts) {
    assert(
      Number.isFinite(district.depth_over_1_5m_share) &&
        district.depth_over_1_5m_share >= 0 &&
        district.depth_over_1_5m_share <= 1,
      `${district.name}: invalid depth_over_1_5m_share`,
    );
    assert(
      Number.isFinite(district.median_depth_m) && district.median_depth_m >= 0,
      `${district.name}: invalid median_depth_m`,
    );
  }
});

check('P0.4 risk class area shares over wet-at-peak cells sum to 1.0', () => {
  const shares = risk.risk_class_area_share;
  let sum = 0;
  for (const key of ['low', 'moderate', 'high', 'very_high']) {
    assert(Number.isFinite(shares[key]) && shares[key] >= 0 && shares[key] <= 1, `invalid ${key} share`);
    sum += shares[key];
  }
  close(sum, 1.0, 0.01, 'risk class area share sum');
});

check('P1.2 Sentinel-1 scorecard: schema, method, metrics and caveats', () => {
  const parsed = scorecardSchema.safeParse(scorecard);
  assert(parsed.success, `scorecard: ${parsed.error?.issues[0]?.message ?? 'schema failed'}`);
  const method = scorecard.method;
  assert(method.collection === 'sentinel-1-grd', `collection is ${method.collection}`);
  assert(
    method.threshold_method === 'fixed_sigma0',
    `threshold_method is ${method.threshold_method}`,
  );
  assert(method.threshold_db === -16, `threshold_db is ${method.threshold_db}, expected -16`);
  assert(
    JSON.stringify(method.sensitivity_db) === JSON.stringify([-14, -16, -18]),
    `sensitivity_db is ${JSON.stringify(method.sensitivity_db)}`,
  );
  assert(
    method.calibration && typeof method.calibration === 'object',
    'method.calibration is missing',
  );
  assert(
    Number.isFinite(method.calibration.A_median) && method.calibration.A_median !== null,
    `method.calibration.A_median is not a finite number (${method.calibration.A_median})`,
  );
  assert(
    method.calibration.vectors === 27,
    `method.calibration.vectors is ${method.calibration.vectors}, expected 27`,
  );
  assert(
    method.calibration.samples_per_vector === 642,
    `method.calibration.samples_per_vector is ${method.calibration.samples_per_vector}, expected 642`,
  );
  assert(
    typeof method.calibration.source === 'string' &&
      method.calibration.source.includes('schema-calibration-vv'),
    `method.calibration.source does not name schema-calibration-vv: ${method.calibration.source}`,
  );
  assert(method.slope_mask_deg === 10, `slope_mask_deg is ${method.slope_mask_deg}`);
  assert(
    method.slope_filter && typeof method.slope_filter === 'object',
    'method.slope_filter is missing',
  );
  assert(
    method.slope_filter.unit === 'degrees',
    `method.slope_filter.unit is ${method.slope_filter.unit}, expected degrees`,
  );
  assert(
    method.slope_filter.threshold_deg === 10,
    `method.slope_filter.threshold_deg is ${method.slope_filter.threshold_deg}`,
  );
  assert(
    typeof method.slope_filter.operator === 'string' &&
      method.slope_filter.operator.includes('gradient') &&
      method.slope_filter.operator.includes('arctan'),
    `method.slope_filter.operator is not the documented gradient operator: ${method.slope_filter.operator}`,
  );
  assert(
    method.slope_filter.applied_to_validity === false,
    'method.slope_filter must be a diagnostic, not applied to validity',
  );
  assert(
    method.mask_provenance && method.mask_provenance.model_conditioned === false,
    'method.mask_provenance.model_conditioned must be false',
  );
  for (const forbidden of ['flood_frames', 'hand_wet_mask', 'district_risk_artifacts']) {
    assert(
      Array.isArray(method.mask_provenance.prohibited_inputs) &&
        method.mask_provenance.prohibited_inputs.includes(forbidden),
      `method.mask_provenance.prohibited_inputs must include ${forbidden}`,
    );
  }
  assert(method.min_component_cells === 5, `min_component_cells is ${method.min_component_cells}`);
  assert(method.resampling === 'average→nearest', `resampling is ${method.resampling}`);
  assert(method.crs === 'EPSG:32646', `crs is ${method.crs}`);
  assert(method.resolution_m === 90, `resolution_m is ${method.resolution_m}`);

  assert(scorecard.scenes.length === 2, `expected 2 scenes, found ${scorecard.scenes.length}`);
  const sceneIds = new Set();
  for (const scene of scorecard.scenes) {
    assert(typeof scene.scene_id === 'string' && scene.scene_id.length > 0, 'scene has no id');
    assert(!sceneIds.has(scene.scene_id), `duplicate scene ${scene.scene_id}`);
    sceneIds.add(scene.scene_id);
    assert(scene.threshold_db === -16, `${scene.scene_id}: threshold_db is ${scene.threshold_db}`);
    assert(
      typeof scene.threshold_rationale === 'string' && scene.threshold_rationale.length > 0,
      `${scene.scene_id}: threshold_rationale is missing`,
    );
    assert(
      Number.isFinite(scene.validity_area_km2) && scene.validity_area_km2 > 0,
      `${scene.scene_id}: validity_area_km2 must be > 0`,
    );
    assert(
      Number.isFinite(scene.scene_area_km2) && scene.scene_area_km2 > 0,
      `${scene.scene_id}: scene_area_km2 must be published and > 0`,
    );
    assert(
      scene.validity_area_km2 <= scene.scene_area_km2 + 1e-6,
      `${scene.scene_id}: validity_area_km2 exceeds scene_area_km2`,
    );
    assert(
      Number.isFinite(scene.validity_fraction_of_scene) &&
        scene.validity_fraction_of_scene >= 0 &&
        scene.validity_fraction_of_scene <= 1,
      `${scene.scene_id}: validity_fraction_of_scene is missing or outside [0,1]`,
    );
    close(
      scene.validity_fraction_of_scene,
      scene.validity_area_km2 / scene.scene_area_km2,
      1e-3,
      `${scene.scene_id} validity fraction`,
    );
    assert(
      Number.isFinite(scene.with_slope_validity_area_km2) &&
        Number.isFinite(scene.without_slope_validity_area_km2),
      `${scene.scene_id}: with/without slope validity areas are missing`,
    );
    close(
      scene.without_slope_validity_area_km2,
      scene.validity_area_km2,
      1e-3,
      `${scene.scene_id} without_slope validity area`,
    );
    const attrition = scene.validity_attrition;
    assert(
      attrition && typeof attrition === 'object',
      `${scene.scene_id}: validity_attrition is missing`,
    );
    for (const step of [
      'raw_sar_valid',
      'slope_filtered',
      'aoi_clipped',
      'component_filtered',
      'final',
    ]) {
      assert(
        attrition[step] &&
          typeof attrition[step] === 'object' &&
          Number.isFinite(attrition[step].area_km2) &&
          typeof attrition[step].applied_to_final === 'boolean' &&
          typeof attrition[step].reason === 'string' &&
          attrition[step].reason.length > 0,
        `${scene.scene_id}: validity_attrition.${step} must publish area_km2, applied_to_final and a reason`,
      );
    }
    close(
      attrition.final.area_km2,
      scene.validity_area_km2,
      1e-3,
      `${scene.scene_id} attrition final area`,
    );
    close(
      attrition.with_slope_area_km2,
      scene.with_slope_validity_area_km2,
      1e-3,
      `${scene.scene_id} attrition with_slope area`,
    );
    close(
      attrition.without_slope_area_km2,
      scene.without_slope_validity_area_km2,
      1e-3,
      `${scene.scene_id} attrition without_slope area`,
    );
    // REVIEW-19: a scene covering ~43,389 km2 cannot validate on a 3,735 km2
    // sliver.  A smaller domain is allowed only when the shipped-path steps
    // document the filters that removed the rest.
    const shippedSteps = [
      'raw_sar_valid',
      'aoi_clipped',
      'component_filtered',
      'final',
    ].map((step) => attrition[step]);
    const shippedRemoval = shippedSteps.reduce(
      (total, step) => total + (step.applied_to_final ? step.removed_km2 : 0),
      0,
    );
    const attritionJustified =
      shippedRemoval >= 20000 &&
      shippedSteps.every(
        (step) =>
          step.applied_to_final === true &&
          typeof step.reason === 'string' &&
          step.reason.length > 0,
      ) &&
      typeof attrition.final.reason === 'string' &&
      attrition.final.reason.length > 0;
    assert(
      scene.validity_area_km2 >= 20000 || attritionJustified,
      `${scene.scene_id}: validity_area_km2 ${scene.validity_area_km2} < 20000 and attrition does not justify it`,
    );
    assert(
      Number.isFinite(scene.modelled_in_validity_km2) && scene.modelled_in_validity_km2 >= 0,
      `${scene.scene_id}: modelled_in_validity_km2 is invalid`,
    );
    assert(
      scene.modelled_in_validity_km2 <= scene.validity_area_km2 + 1e-6,
      `${scene.scene_id}: modelled_in_validity_km2 exceeds validity_area_km2`,
    );
    assert(scene.observed_area_km2 > 0, `${scene.scene_id}: observed_area_km2 must be > 0`);
    assert(
      scene.observed_area_km2 <= scene.validity_area_km2 + 1e-6,
      `${scene.scene_id}: observed_area_km2 exceeds validity_area_km2`,
    );
    assert(
      scene.observed_water_fraction_of_aoi >= 0 && scene.observed_water_fraction_of_aoi <= 1,
      `${scene.scene_id}: invalid observed water fraction`,
    );
    assert(
      Number.isInteger(scene.best_match_step) && scene.best_match_step >= 0 && scene.best_match_step <= 11,
      `${scene.scene_id}: invalid best_match_step`,
    );
    assert(
      Number.isFinite(scene.best_match_iou) && scene.best_match_iou >= 0 && scene.best_match_iou <= 1,
      `${scene.scene_id}: best_match_iou outside [0,1]`,
    );
    for (const key of ['iou', 'precision', 'recall', 'f1']) {
      const value = scene.peak_step[key];
      assert(
        Number.isFinite(value) && value >= 0 && value <= 1,
        `${scene.scene_id} peak_step.${key} outside [0,1]: ${value}`,
      );
    }
    assert(
      Number.isFinite(scene.peak_step.area_bias_pct),
      `${scene.scene_id}: area_bias_pct is not finite`,
    );
    assert(
      scene.peak_step.step === summary.peak_step,
      `${scene.scene_id}: peak_step ${scene.peak_step.step} != summary ${summary.peak_step}`,
    );
    assert(scene.peak_step.modelled_area_km2 >= 0, `${scene.scene_id}: negative modelled area`);

    assert(
      Array.isArray(scene.sensitivity) && scene.sensitivity.length === 3,
      `${scene.scene_id}: sensitivity must have exactly three sigma0 thresholds`,
    );
    const thresholds = scene.sensitivity.map((entry) => entry.threshold_db);
    assert(
      JSON.stringify(thresholds) === JSON.stringify([-14, -16, -18]),
      `${scene.scene_id}: sensitivity thresholds are ${JSON.stringify(thresholds)}`,
    );
    for (const entry of scene.sensitivity) {
      for (const key of ['iou', 'precision', 'recall', 'f1']) {
        const value = entry[key];
        assert(
          Number.isFinite(value) && value >= 0 && value <= 1,
          `${scene.scene_id} sensitivity ${entry.threshold_db} dB ${key} outside [0,1]: ${value}`,
        );
      }
      assert(
        Number.isFinite(entry.observed_area_km2) && entry.observed_area_km2 >= 0,
        `${scene.scene_id} sensitivity ${entry.threshold_db} dB observed_area_km2 is invalid`,
      );
      assert(
        entry.observed_water_fraction_of_validity >= 0 &&
          entry.observed_water_fraction_of_validity <= 1,
        `${scene.scene_id} sensitivity ${entry.threshold_db} dB fraction is invalid`,
      );
      for (const key of ['true_positive_km2', 'false_positive_km2', 'false_negative_km2']) {
        assert(
          Number.isFinite(entry[key]) && entry[key] >= 0,
          `${scene.scene_id} sensitivity ${entry.threshold_db} dB ${key} is invalid`,
        );
      }
      // REVIEW-19 arithmetic identities: TP+FP is the modelled wet area inside
      // validity; TP+FN is the observed area for this threshold.  These are the
      // checks that would have caught the 3,735 km2 footprint immediately.
      close(
        entry.true_positive_km2 + entry.false_positive_km2,
        scene.modelled_in_validity_km2,
        0.5,
        `${scene.scene_id} sensitivity ${entry.threshold_db} dB TP+FP vs modelled_in_validity_km2`,
      );
      close(
        entry.true_positive_km2 + entry.false_negative_km2,
        entry.observed_area_km2,
        0.5,
        `${scene.scene_id} sensitivity ${entry.threshold_db} dB TP+FN vs observed_area_km2`,
      );
      if (scene.modelled_in_validity_km2 > 0) {
        close(
          entry.true_positive_km2 / scene.modelled_in_validity_km2,
          entry.precision,
          1e-3,
          `${scene.scene_id} sensitivity ${entry.threshold_db} dB precision identity`,
        );
      }
      if (entry.observed_area_km2 > 0) {
        close(
          entry.true_positive_km2 / entry.observed_area_km2,
          entry.recall,
          1e-3,
          `${scene.scene_id} sensitivity ${entry.threshold_db} dB recall identity`,
        );
      }
    }
    const primary = scene.sensitivity.find((entry) => entry.threshold_db === -16);
    assert(primary, `${scene.scene_id}: sensitivity has no -16 dB row`);
    close(primary.observed_area_km2, scene.observed_area_km2, 1e-6, `${scene.scene_id} primary observed area`);
    close(primary.iou, scene.peak_step.iou, 1e-6, `${scene.scene_id} primary IoU`);
    close(primary.precision, scene.peak_step.precision, 1e-6, `${scene.scene_id} primary precision`);
    close(primary.recall, scene.peak_step.recall, 1e-6, `${scene.scene_id} primary recall`);
  }

  for (const key of ['mean_iou_over_scenes', 'mean_precision', 'mean_recall']) {
    const value = scorecard.summary[key];
    assert(Number.isFinite(value) && value >= 0 && value <= 1, `summary.${key} outside [0,1]: ${value}`);
    close(value, Number(value.toFixed(6)), 1e-9, `summary.${key} rounding`);
  }
  assert(sceneIds.has(scorecard.summary.worst_scene), 'worst_scene is not one of the scenes');
  assert(Array.isArray(scorecard.summary.caveats) && scorecard.summary.caveats.length > 0, 'caveats are empty');
  const caveats = scorecard.summary.caveats.join(' ').toLowerCase();
  assert(caveats.includes('not an event hindcast'), 'caveats must contain "not an event hindcast"');
  assert(
    !caveats.includes('calibration was unavailable'),
    'no caveat may claim calibration was unavailable',
  );
  assert(
    caveats.includes('σ0 calibration applied from the safe calibration lut'),
    'caveats must state that sigma0 calibration was applied from the SAFE calibration LUT',
  );
});

check('P1.7 severity index: formula, distinct values and both ranks', () => {
  const districts = risk.districts;
  const severityValues = new Set();
  const severityRanks = [];
  for (const district of districts) {
    assert(Number.isFinite(district.severity_index), `${district.name}: severity_index is not finite`);
    assert(
      district.severity_index >= 0 && district.severity_index <= 100,
      `${district.name}: severity_index outside 0-100`,
    );
    assert(
      Number.isInteger(district.severity_rank) && district.severity_rank >= 1,
      `${district.name}: severity_rank is not a positive integer`,
    );
    assert(Number.isInteger(district.rank) && district.rank >= 1, `${district.name}: extent rank missing`);
    severityValues.add(district.severity_index.toFixed(6));
    severityRanks.push(district.severity_rank);
  }
  assert(severityValues.size > 5, `severity_index has only ${severityValues.size} distinct values`);
  severityRanks.sort((a, b) => a - b);
  for (let index = 0; index < severityRanks.length; index += 1) {
    assert(severityRanks[index] === index + 1, `severity_rank ${index + 1} missing or duplicated`);
  }

  const inputs = ['depth_over_1_5m_share', 'median_depth_m', 'mean_duration_days'];
  const means = {};
  const stds = {};
  for (const key of inputs) {
    const values = districts.map((district) => district[key]);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    means[key] = mean;
    stds[key] = Math.sqrt(variance);
    close(risk.severity.z_population[key].mean, mean, 1e-6, `${key} severity mean`);
    close(risk.severity.z_population[key].std, stds[key], 1e-6, `${key} severity std`);
  }
  const products = districts.map((district) => {
    let product = 1;
    for (const key of inputs) {
      product *= stds[key] === 0 ? 0 : (district[key] - means[key]) / stds[key];
    }
    return product;
  });
  const productMin = Math.min(...products);
  const productMax = Math.max(...products);
  close(risk.severity.normalisation.min, productMin, 1e-6, 'severity product min');
  close(risk.severity.normalisation.max, productMax, 1e-6, 'severity product max');
  districts.forEach((district, index) => {
    const expected = productMax === productMin ? 0 : (100 * (products[index] - productMin)) / (productMax - productMin);
    close(district.severity_index, expected, 0.01, `${district.name} severity index`);
  });
});

check('P1.7 Dima Hasao is severity-led, not extent-led', () => {
  const dima = risk.districts.find((district) => district.name === 'Dima Hasao');
  assert(dima, 'Dima Hasao is missing');
  close(dima.depth_over_1_5m_share, 0.882086, 1e-6, 'Dima Hasao depth >1.5 m share');
  close(dima.median_depth_m, 3.7, 1e-9, 'Dima Hasao median depth');
  close(dima.mean_duration_days, 114.6664, 1e-6, 'Dima Hasao mean duration');
  assert(dima.area_share < 0.01, `Dima Hasao area share ${dima.area_share} is not a small extent`);
  assert(
    dima.severity_rank <= Math.ceil(risk.districts.length / 3),
    `Dima Hasao severity rank ${dima.severity_rank} is not in the top third`,
  );
  const areaRank =
    1 +
    risk.districts.filter((district) => district.area_share > dima.area_share).length;
  console.log(
    `        Dima Hasao: severity rank ${dima.severity_rank}/${risk.districts.length}, ` +
      `extent score rank ${dima.rank}/${risk.districts.length}, ` +
      `area-share rank ${areaRank}/${risk.districts.length}`,
  );
});

check('V-A1 AOI v2 area inside the 45,000-56,000 km2 band', () => {
  const area = manifest.aoi_v2.area_km2;
  assert(area >= 45000 && area <= 56000, `AOI v2 area ${area} is outside the band`);
});

check('V-A2 channel policy: <=4.0% of AOI v2', () => {
  const share = manifest.aoi_v2.channel_cell_share_of_aoi_v2;
  assert(Number.isFinite(share) && share > 0 && share <= 0.04, `channel share ${share} exceeds 4%`);
});

check('V-A3 stage series: strict rise S00-S07, strict fall S08-S11, peak S07', () => {
  const steps = summary.steps;
  assert(steps.length === 12, `expected 12 steps, found ${steps.length}`);
  for (let index = 1; index <= 7; index += 1) {
    assert(steps[index].stage_m > steps[index - 1].stage_m, `stage does not rise at S${index}`);
  }
  for (let index = 9; index < steps.length; index += 1) {
    assert(steps[index].stage_m < steps[index - 1].stage_m, `stage does not fall at S${index}`);
  }
  assert(summary.peak_step === 7, `peak_step is ${summary.peak_step}`);
  close(steps[7].stage_m, 3.7, 1e-9, 'peak stage');
  close(series.threshold.value, 2.0, 1e-9, 'scenario threshold');
  for (const step of steps) {
    close(step.stage_m, step.mainstem_stage_m + step.backwater_m, 1e-6, `S${step.step} stage arithmetic`);
  }
});

check('V-A4 peak extent: 4,000-12,000 km2 and <=40% of flood-prone area', () => {
  const peak = summary.steps[summary.peak_step];
  assert(peak.inundated_area_km2 >= 4000 && peak.inundated_area_km2 <= 12000, 'peak extent outside band');
  close(frameIndex.steps[summary.peak_step].area_km2, peak.inundated_area_km2, 0.01, 'frame-index peak area');
  const share = peak.inundated_area_km2 / manifest.aoi_v2.flood_prone_area_km2;
  assert(share <= 0.4, `peak extent share ${share} exceeds 40%`);
  close(peak.share_of_flood_prone_area, share, 0.0005, 'peak share of flood-prone area');
});

check('V-A5 peak depth shape and ordered deciles for every step', () => {
  const peak = summary.steps[summary.peak_step];
  assert(peak.median_depth_m >= 0.7, `peak median ${peak.median_depth_m} is below 0.7 m`);
  assert(peak.median_depth_m <= peak.stage_m - 0.5, 'peak median exceeds stage - 0.5 m');
  assert(peak.p95_depth_m <= peak.stage_m + 1e-9, 'p95 above peak stage');
  assert(peak.p95_depth_m - peak.median_depth_m >= 0.6, 'p95 - median below 0.6 m');
  assert(peak.clamped_wet_share <= 0.3, `clamped wet share ${peak.clamped_wet_share} exceeds 30%`);
  for (const step of summary.steps) {
    const d = step.delay_deciles;
    const values = [d.p10, d.p25, d.p50, d.p75, d.p90, d.p95];
    for (let index = 0; index < values.length; index += 1) {
      assert(Number.isFinite(values[index]), `S${step.step} decile ${index} is not finite`);
      if (index > 0) assert(values[index] >= values[index - 1], `S${step.step} deciles are not ordered`);
    }
    close(d.p50, step.median_depth_m, 1e-6, `S${step.step} p50 == median`);
    close(d.p95, step.p95_depth_m, 1e-6, `S${step.step} p95 == p95`);
    assert(step.clamped_wet_share <= 0.3, `S${step.step} clamped wet share exceeds 30%`);
    assert(step.clamped_aoi_share <= 0.06, `S${step.step} clamped AOI share exceeds 6%`);
  }
});

check('V-A6 clamped negative HAND stays <=6.0% of AOI v2', () => {
  const max = Math.max(...summary.steps.map((step) => step.clamped_aoi_share));
  assert(max <= 0.06, `clamped AOI share ${max} exceeds 6%`);
  close(max, 0.053168, 1e-6, 'clamped AOI share');
});

check('V-A7 hydrograph shape: rising/recession and peak at S07', () => {
  const areas = summary.steps.map((step) => step.inundated_area_km2);
  for (let index = 1; index <= 7; index += 1) {
    assert(areas[index] >= areas[index - 1], `area decreases on the rising limb at S${index}`);
  }
  for (let index = 9; index < areas.length; index += 1) {
    assert(areas[index] <= areas[index - 1], `area increases on the recession at S${index}`);
  }
  const maxIndex = areas.indexOf(Math.max(...areas));
  assert(maxIndex === 7, `area maximum is S${maxIndex}, expected S07`);
});

check('V-A9 component-area filter declared before statistics and counted per step', () => {
  const model = scenario.model.component_filter;
  assert(model.method === 'component_area_filter', `unexpected component method ${model.method}`);
  assert(model.min_cells >= 9, `min_cells ${model.min_cells} is below 9`);
  assert(model.opening === 'none', `morphological opening is ${model.opening}`);
  assert(model.applied_before_statistics === true, 'filter is not declared before statistics');
  const audit = summary.component_filter_audit;
  assert(audit.min_cells >= 9, `summary min_cells ${audit.min_cells} is below 9`);
  for (const step of summary.steps) {
    const filter = step.component_filter;
    assert(filter.min_cells >= 9, `S${step.step} min_cells is below 9`);
    assert(filter.opening === 'none', `S${step.step} applies opening`);
    assert(filter.components_before - filter.components_after === filter.dropped_components, `S${step.step} component counts disagree`);
    assert(filter.dropped_area_km2 >= 0 && Number.isFinite(filter.dropped_area_km2), `S${step.step} dropped area invalid`);
  }
});

check('V-A10 frame-index/PNG agreement: dimensions, wet cells, area within 1%', () => {
  assert(frameIndex.width === 3733 && frameIndex.height === 2611, 'unexpected frame dimensions');
  assert(frameIndex.steps.length === 12, `expected 12 frames, found ${frameIndex.steps.length}`);
  const cellKm2 = (frameIndex.frame_resolution_m * frameIndex.frame_resolution_m) / 1_000_000;
  for (const [index, frame] of frameIndex.steps.entries()) {
    const summaryStep = summary.steps[index];
    const absolute = path.join(DATA, 'flood', frame.file);
    const bytes = fs.statSync(absolute).size;
    assert(bytes === frame.png_bytes, `${frame.file}: expected ${frame.png_bytes} bytes, got ${bytes}`);
    assert(summaryStep.frame_png_bytes === bytes, `${frame.file}: summary png bytes mismatch`);
    const decoded = decodePng(fs.readFileSync(absolute));
    assert(decoded.width === frameIndex.width && decoded.height === frameIndex.height, `${frame.file}: dimensions disagree`);
    const wet = countOpaquePixels(decoded);
    assert(wet === frame.png_wet_cells, `${frame.file}: expected ${frame.png_wet_cells} wet pixels, got ${wet}`);
    assert(wet === summaryStep.png_wet_cells, `${frame.file}: summary wet cells mismatch`);
    const area = wet * cellKm2;
    const delta = Math.abs(area - frame.png_area_km2) / frame.png_area_km2;
    assert(delta <= 0.01, `${frame.file}: decoded area ${area.toFixed(3)} differs by ${(delta * 100).toFixed(2)}%`);
    close(summaryStep.png_area_km2, frame.png_area_km2, 0.01, `${frame.file} summary/index area`);
  }
});

check('step contract: labels, days, phases and frame files agree', () => {
  assert(scenario.steps.length === 12, 'scenario has the wrong step count');
  for (let index = 0; index < 12; index += 1) {
    const s = scenario.steps[index];
    const f = summary.steps[index];
    const frame = frameIndex.steps[index];
    assert(s.step === index && f.step === index && frame.id === index, `step ${index} is out of order`);
    assert(s.label === f.step_label && s.label === frame.label, `step ${index} labels disagree`);
    assert(s.day_offset === f.day_offset, `step ${index} day offsets disagree`);
    assert(s.phase === f.phase, `step ${index} phases disagree`);
    assert(f.frame_file === frame.file, `step ${index} frame files disagree`);
    assert(s.stage_m === f.stage_m, `step ${index} stages disagree`);
  }
});

check('shares and totals are arithmetically consistent', () => {
  const aoi = manifest.aoi_v2.area_km2;
  const assam = manifest.aoi_v2.assam_area_km2;
  const floodProne = manifest.aoi_v2.flood_prone_area_km2;
  for (const step of summary.steps) {
    close(step.share_of_aoi_v2, step.inundated_area_km2 / aoi, 0.0005, `S${step.step} AOI share`);
    close(step.share_of_assam, step.inundated_area_km2 / assam, 0.0005, `S${step.step} Assam share`);
    close(step.share_of_flood_prone_area, step.inundated_area_km2 / floodProne, 0.0005, `S${step.step} flood-prone share`);
  }
  close(summary.totals.max_area_km2, summary.steps[7].inundated_area_km2, 1e-6, 'max area total');
  close(summary.totals.peak_stage_m, 3.7, 1e-9, 'peak stage total');
  close(summary.totals.median_depth_at_peak_m, summary.steps[7].median_depth_m, 1e-6, 'peak median total');
});

check('P1.3 rainfall series class enum and the ERA5-not-observed rule', () => {
  const seriesClasses = new Set(['observed', 'reanalysis', 'scenario']);
  for (const [name, doc] of [
    ['series/monsoon-series.json', series],
    ['series/rainfall.json', rainfall],
  ]) {
    assert(seriesClasses.has(doc.class), `${name}: envelope class ${doc.class} is outside the enum`);
    for (const entry of doc.series ?? []) {
      assert(
        seriesClasses.has(entry.class),
        `${name}: series ${entry.id} class ${entry.class} is outside observed|reanalysis|scenario`,
      );
      if (entry.class !== 'observed') continue;
      const identity = `${entry.id} ${entry.label} ${entry.source_note ?? ''} ${entry.source_kind ?? ''}`.toLowerCase();
      assert(
        !/era5|reanalysis|open-meteo/.test(identity),
        `${name}: ERA5/reanalysis series ${entry.id} is labelled observed`,
      );
    }
  }
  assert(rainfall.class === 'reanalysis', `series/rainfall.json: class ${rainfall.class} is not reanalysis`);
  assert(
    rainfall.series.every((entry) => entry.class === 'reanalysis'),
    'every ERA5 archive series must be class reanalysis, never observed',
  );
  assert(
    rainfallForecast.class === 'scenario',
    `series/rainfall-forecast.json: class ${rainfallForecast.class} is not scenario`,
  );
  assert(
    rainfallForecast.forecast_window.class === 'scenario',
    'the current-window series must be class scenario (model, not observed)',
  );
  assert(
    rainfallForecast.forecast_window.source_kind === 'model_current_window',
    'the current-window series must declare source_kind=model_current_window',
  );
  assert(
    rainfallForecast.source.endpoint !== rainfall.source.endpoint,
    'the current window must be stored against its own endpoint, separately from the archive',
  );
});

check('P1.3 ERA5 provenance and district monsoon totals', () => {
  const source = rainfall.source;
  assert(typeof source.endpoint === 'string' && source.endpoint.includes('archive-api.open-meteo.com'), 'ERA5 endpoint is missing');
  assert(source.endpoint.includes('/v1/archive'), 'ERA5 endpoint is not the archive endpoint');
  assert(source.query && typeof source.query === 'object', 'ERA5 query block is missing');
  assert(source.query.start_date === '2015-06-01', `ERA5 start_date is ${source.query.start_date}`);
  assert(source.query.end_date === '2025-09-30', `ERA5 end_date is ${source.query.end_date}`);
  assert(
    source.query.window === 'JJAS 06-01..09-30, 2015-2025',
    `ERA5 window is ${source.query.window}`,
  );
  assert(source.query.off_season_included === false, 'off-season days must not be published');
  assert(
    typeof source.query.caveat === 'string' &&
      /only the monsoon season is published/i.test(source.query.caveat) &&
      /rate-limited/i.test(source.query.caveat) &&
      /not because they are unavailable/i.test(source.query.caveat),
    `ERA5 rate-limit caveat is missing or incomplete: ${source.query.caveat}`,
  );
  assert(source.query.models === 'era5', `ERA5 model is ${source.query.models}`);
  assert(typeof source.retrieved_at === 'string' && source.retrieved_at.length > 0, 'retrieval timestamp is missing');
  close(source.grid_resolution_deg, 0.5, 1e-9, 'ERA5 grid resolution (deg)');
  assert(
    /stride-2|sampled at 0\.5/i.test(String(source.sampling_note || '') + String(source.caveat || '')),
    'ERA5 0.5 degree sampling must be documented as a stride-2 sample of the native 0.25 degree product',
  );
  close(source.grid_resolution_km, 55.6, 1e-9, 'ERA5 grid resolution (km)');
  assert(source.units === 'mm/day', `ERA5 units are ${source.units}`);
  assert(/reanalysis/i.test(source.caveat) && /complex terrain/i.test(source.caveat), 'ERA5 caveat must state reanalysis and complex-terrain bias');
  assert(/rate-limited/i.test(source.caveat), 'ERA5 caveat must state the rate-limited monsoon scope');
  assert(rainfall.data_as_of === '2025-09-30', `rainfall data_as_of is ${rainfall.data_as_of}`);
  assert(
    rainfall.monsoon_definition.window === '06-01..09-30' &&
      rainfall.monsoon_definition.off_season_included === false,
    'rainfall monsoon_definition must publish the JJAS window and off_season_included=false',
  );

  assert(rainfall.district_monsoon.length === 33, `expected 33 district totals, found ${rainfall.district_monsoon.length}`);
  const boundaryIds = new Set(
    validateFeatureCollection('admin/assam-districts.geojson', { idKey: 'district_id', count: 33 }).features.map(
      (feature) => feature.properties.district_id,
    ),
  );
  const riskById = new Map(risk.districts.map((district) => [district.district_id, district]));
  const seasons = rainfall.aoi_monsoon.seasons;
  assert(seasons.length === 11, `expected 11 monsoon seasons, found ${seasons.length}`);
  const season2022 = seasons.find((entry) => entry.year === 2022);
  assert(season2022, '2022 monsoon season is missing');
  close(season2022.monsoon_mm, rainfall.aoi_monsoon.monsoon_2022_mm, 0.01, 'AOI 2022 season total');
  const mean = seasons.reduce((sum, entry) => sum + entry.monsoon_mm, 0) / seasons.length;
  close(mean, rainfall.aoi_monsoon.monsoon_2015_2025_mean_mm, 0.02, 'AOI 2015-2025 mean');
  const seen = new Set();
  for (const district of rainfall.district_monsoon) {
    assert(boundaryIds.has(district.district_id), `${district.district_id}: no district boundary`);
    assert(riskById.has(district.district_id), `${district.district_id}: no risk row`);
    assert(!seen.has(district.district_id), `${district.district_id}: duplicate monsoon row`);
    seen.add(district.district_id);
    assert(district.class === 'reanalysis', `${district.name}: district total is not reanalysis`);
    assert(Number.isFinite(district.monsoon_2022_mm) && district.monsoon_2022_mm > 0, `${district.name}: bad 2022 total`);
    assert(
      Number.isFinite(district.monsoon_2015_2025_mean_mm) && district.monsoon_2015_2025_mean_mm > 0,
      `${district.name}: bad 2015-2025 mean`,
    );
    close(
      district.anomaly_2022_vs_mean_mm,
      district.monsoon_2022_mm - district.monsoon_2015_2025_mean_mm,
      0.02,
      `${district.name} anomaly`,
    );
  }
  console.log(
    `        ERA5 2022 JJAS AOI ${rainfall.aoi_monsoon.monsoon_2022_mm} mm vs ` +
      `2015-2025 mean ${rainfall.aoi_monsoon.monsoon_2015_2025_mean_mm} mm`,
  );
});

check('P1.5 exposure: derived class, one resident field, vintage/method/uncertainty', () => {
  assert(exposure.class === 'derived', `exposure class is ${exposure.class}, expected derived`);
  assert(exposure.data_as_of === '2020-01-01', `exposure data_as_of is ${exposure.data_as_of}`);
  assert(exposure.source.vintage === '2020', `WorldPop vintage is ${exposure.source.vintage}`);
  assert(
    typeof exposure.source.rest_endpoint === 'string' && exposure.source.rest_endpoint.includes('worldpop.org/rest/data/pop/wpgp'),
    `WorldPop REST endpoint missing: ${exposure.source.rest_endpoint}`,
  );
  assert(exposure.source.resolution_m === 1000, `resolution_m is ${exposure.source.resolution_m}`);
  assert(typeof exposure.source.retrieved_at === 'string' && exposure.source.retrieved_at.length > 0, 'retrieval time missing');
  assert(typeof exposure.method_sentence === 'string' && exposure.method_sentence.length > 20, 'method sentence missing');
  assert(
    typeof exposure.uncertainty_statement === 'string' &&
      /not an impact assessment/i.test(exposure.uncertainty_statement),
    'uncertainty statement must say this is not an impact assessment',
  );
  assert(exposure.districts.length === 33, `expected 33 exposure rows, found ${exposure.districts.length}`);
  const forbiddenKey = /affected|displaced|casualt|death|fatalit/i;
  const visit = (value, trail) => {
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, `${trail}[${index}]`));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      assert(!forbiddenKey.test(key), `exposure: forbidden field ${trail}.${key}`);
      if (/resident/i.test(key)) {
        assert(
          key === 'potentially_exposed_residents' ||
            key === 'peak_mask_potentially_exposed_residents',
          `exposure: resident field ${trail}.${key} must be potentially_exposed_residents ` +
            'or its documented peak-mask alias',
        );
      }
      visit(child, `${trail}.${key}`);
    }
  };
  visit(exposure, '$');
  const districtSum = exposure.districts.reduce(
    (sum, district) => sum + district.potentially_exposed_residents,
    0,
  );
  assert(
    districtSum === exposure.totals.potentially_exposed_residents,
    `district exposure sum ${districtSum} != totals ${exposure.totals.potentially_exposed_residents}`,
  );
  assert(
    exposure.totals.peak_mask_potentially_exposed_residents ===
      exposure.peak_mask.potentially_exposed_residents,
    'peak-mask exposure total disagrees with peak_mask',
  );
  assert(
    Number.isFinite(exposure.totals.population_within_aoi) &&
      exposure.totals.population_within_aoi > 0,
    'population_within_aoi is missing',
  );
  assert(
    exposure.totals.population_raster_scope === 'AOI v2 polygon',
    `population raster scope is ${exposure.totals.population_raster_scope}`,
  );
  for (const district of exposure.districts) {
    assert(
      Number.isInteger(district.district_population) && district.district_population >= 0,
      `${district.name}: district_population is missing`,
    );
    assert(
      Number.isFinite(district.exposed_share_of_district) &&
        district.exposed_share_of_district >= 0 &&
        district.exposed_share_of_district <= 1,
      `${district.name}: exposed_share_of_district is invalid`,
    );
    close(
      district.exposed_share_of_district,
      district.district_population > 0
        ? district.potentially_exposed_residents / district.district_population
        : 0,
      1e-6,
      `${district.name} exposed share`,
    );
  }
  console.log(
    `        WorldPop 2020: ${exposure.totals.peak_mask_potentially_exposed_residents.toLocaleString(
      'en-IN',
    )} potentially exposed residents in the peak mask; ${districtSum.toLocaleString('en-IN')} district sum; ` +
      `${exposure.totals.population_within_aoi.toLocaleString('en-IN')} within AOI v2`,
  );
});

check('REVIEW-21 gate 1: district exposure sums to the peak mask within 1%', () => {
  const peak = exposure.peak_mask.potentially_exposed_residents;
  const districtSum = exposure.districts.reduce(
    (sum, district) => sum + district.potentially_exposed_residents,
    0,
  );
  assert(peak > 0, `peak mask exposure is ${peak}`);
  close(districtSum, peak, peak * 0.01, 'district exposure sum vs peak mask');
});

check('REVIEW-21 gate 2: population_within_aoi is in the Assam band 20M-45M', () => {
  const value = exposure.totals.population_within_aoi;
  assert(
    Number.isInteger(value) && value >= 20_000_000 && value <= 45_000_000,
    `population_within_aoi ${value} is outside 20,000,000-45,000,000`,
  );
});

check('REVIEW-21 gate 3: no district exposes more people than live in it', () => {
  for (const district of exposure.districts) {
    assert(
      district.potentially_exposed_residents <= district.district_population,
      `${district.name}: exposed ${district.potentially_exposed_residents} > population ${district.district_population}`,
    );
  }
});

check('REVIEW-21 gate 4: peak mask is a strict subset of the AOI population', () => {
  assert(
    exposure.peak_mask.potentially_exposed_residents < exposure.totals.population_within_aoi,
    `peak mask ${exposure.peak_mask.potentially_exposed_residents} is not below AOI population ${exposure.totals.population_within_aoi}`,
  );
});

check('P1.6 data_as_of on every published series and panel feed', () => {
  const panelFeeds = [
    'scenario.json',
    'flood/flood-summary.json',
    'flood/frame-index.json',
    'risk/district-risk.json',
    'series/monsoon-series.json',
    'series/rainfall.json',
    'series/rainfall-forecast.json',
    'exposure/district-exposure.json',
    'validation/scorecard.json',
    'series/cross-sections.json',
  ];
  for (const name of panelFeeds) {
    const doc = readJson(name);
    assert(
      typeof doc.data_as_of === 'string' && /^\d{4}-\d{2}-\d{2}/.test(doc.data_as_of),
      `${name}: data_as_of is missing or not a date`,
    );
  }
  for (const [name, doc] of [
    ['series/monsoon-series.json', series],
    ['series/rainfall.json', rainfall],
  ]) {
    for (const entry of doc.series ?? []) {
      assert(
        typeof entry.data_as_of === 'string' && /^\d{4}-\d{2}-\d{2}/.test(entry.data_as_of),
        `${name}: series ${entry.id} has no data_as_of`,
      );
    }
  }
  assert(
    /^\d{4}-\d{2}-\d{2}/.test(rainfallForecast.forecast_window.data_as_of),
    'current-window series has no data_as_of',
  );
  for (const district of exposure.districts) {
    assert(/^\d{4}-\d{2}-\d{2}/.test(district.data_as_of), `${district.name}: no data_as_of`);
  }
});

check('monsoon series matches the summary at every step', () => {
  const byId = new Map(series.series.map((entry) => [entry.id, entry]));
  for (const id of ['rainfall', 'mainstem_stage', 'backwater', 'stage_above_drainage']) {
    assert(byId.has(id), `missing series ${id}`);
  }
  const field = {
    rainfall: 'rainfall_mm_day',
    mainstem_stage: 'mainstem_stage_m',
    backwater: 'backwater_m',
    stage_above_drainage: 'stage_m',
  };
  for (const [id, key] of Object.entries(field)) {
    const entry = byId.get(id);
    assert(entry.points.length === 12, `${id}: expected 12 points`);
    for (const point of entry.points) {
      close(point.value, summary.steps[point.step][key], 1e-6, `${id} S${point.step}`);
    }
  }
});

check('provenance covers terrain, districts, rivers, flood and risk', () => {
  const byId = new Map(provenance.entries.map((entry) => [entry.id, entry]));
  for (const id of [
    'terrain',
    'boundaries',
    'rivers',
    'flood',
    'risk',
    'era5_rainfall',
    'era5_current_window',
    'population',
    'exposure',
  ]) {
    const entry = byId.get(id);
    assert(entry, `missing provenance entry ${id}`);
    assert(entry.source_name.length > 0, `${id}: no source`);
    assert(entry.licence.length > 0, `${id}: no licence`);
    assert(entry.pipeline.length > 0, `${id}: no pipeline stage`);
    assert(entry.output_paths.length > 0, `${id}: no output file`);
    for (const output of entry.output_paths) {
      const relative = output.replace(/^public\//, '').replace(/^data\//, '');
      assert(fs.existsSync(path.join(DATA, relative)), `${id}: output ${output} does not exist`);
    }
  }
  const classes = new Set([
    'source',
    'derived',
    'scenario',
    'synthetic',
    'reference',
    'observed',
    'reanalysis',
  ]);
  for (const entry of provenance.entries) {
    assert(classes.has(entry.class), `${entry.id}: invalid class ${entry.class}`);
  }
});

check('cross-sections and virtual gauges are internally complete', () => {
  const cross = readJson('series/cross-sections.json');
  assert(cross.schema_version === '1.0.0', 'cross-sections schema_version');
  assert(cross.scenario_id === manifest.scenario_id, 'cross-sections scenario_id');
  assert(Array.isArray(cross.transects) && cross.transects.length === 3, 'expected 3 transects');
  for (const transect of cross.transects) {
    assert(transect.samples.length === transect.sample_count, `${transect.transect_id}: sample_count mismatch`);
    for (const sample of transect.samples) {
      assert(Number.isFinite(sample.ground_m) && Number.isFinite(sample.hand_m), `${transect.transect_id}: non-finite profile`);
      assert(sample.water_surface_m.length === 12 && sample.depth_m.length === 12, `${transect.transect_id}: series length`);
      for (const value of [...sample.water_surface_m, ...sample.depth_m]) {
        assert(Number.isFinite(value), `${transect.transect_id}: non-finite water value`);
      }
    }
  }

  const gauges = readJson('gauges/virtual-gauges.geojson');
  assert(gauges.features.length === 8, `expected 8 virtual gauges, found ${gauges.features.length}`);
  for (const feature of gauges.features) {
    const props = feature.properties;
    assert(props.stage_series_m.length === 12, `${props.gauge_id}: stage series length`);
    assert(props.peak_step === 7, `${props.gauge_id}: peak_step`);
    assert(props.class === 'synthetic', `${props.gauge_id}: class must be synthetic`);
    assert(props.note.includes('No agency'), `${props.gauge_id}: missing no-agency note`);
  }
});

check('no forbidden field names inside committed data', () => {
  const forbidden = [
    'casualties',
    'deaths',
    'displaced',
    'affected',
    'affected_persons',
    'affected_population',
    'affected_residents',
    'displaced_persons',
    'displaced_residents',
    'incident_id',
    'agency_id',
    'relief_camp',
    'warning_issued',
  ];
  const visit = (value, file, trail) => {
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, file, `${trail}[${index}]`));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      assert(!forbidden.includes(key.toLowerCase()), `${file}: forbidden field ${trail}.${key}`);
      visit(child, file, `${trail}.${key}`);
    }
  };
  for (const file of walkFiles(DATA).filter((name) => name.endsWith('.json') || name.endsWith('.geojson'))) {
    visit(JSON.parse(fs.readFileSync(file, 'utf8')), path.relative(DATA, file), '$');
  }
});

const failed = CHECKS.filter((entry) => !entry.ok);
console.log('');
console.log(
  `check-data: ${CHECKS.length - failed.length}/${CHECKS.length} gates passed; ${FAILURES.length} failure(s)`,
);
if (failed.length > 0) {
  for (const failure of FAILURES) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('check-data: PASS');
