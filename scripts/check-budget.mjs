#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'public', 'data');
const DIST = path.join(ROOT, 'dist');
const MiB = 1024 * 1024;
const KiB = 1024;

const CAPS = {
  frame: 400 * KiB, // REVIEW-08 B3: every committed flood frame
  critical: 3.5 * MiB,
  animation: 4.0 * MiB,
  optional: 3.0 * MiB,
  total: 9.0 * MiB,
  sim: 8_000_000, // v2 simulator: the five assets together, in bytes
};

const SIM_DIR = path.join(DATA, 'sim');

const failures = [];

function assert(condition, message) {
  if (!condition) failures.push(message);
}

function format(bytes) {
  if (bytes < MiB) return `${(bytes / KiB).toFixed(1)} KB`;
  return `${(bytes / MiB).toFixed(2)} MB`;
}

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(DATA, relative), 'utf8'));
}

function sumPaths(paths) {
  let total = 0;
  for (const entry of paths) {
    const absolute = path.join(DATA, entry.replace(/^data\//, ''));
    assert(fs.existsSync(absolute), `manifest tier lists missing file ${entry}`);
    if (fs.existsSync(absolute)) total += fs.statSync(absolute).size;
  }
  return total;
}

console.log('check-budget: committed data caps (400 KB/frame, 4 MB animation, 9 MB total)');
console.log(`  root: ${path.relative(ROOT, DATA)}`);

const manifest = readJson('manifest.json');
const tiers = manifest.load_tiers;
const critical = sumPaths(tiers.critical);
const animation = sumPaths(tiers.animation);
const optional = sumPaths([...(tiers.optional ?? []), ...(tiers.fallback ?? [])]);
const frameIndex = readJson('flood/frame-index.json');

console.log(`  critical tier:  ${format(critical)} / ${format(CAPS.critical)}`);
assert(critical <= CAPS.critical, `critical tier ${format(critical)} exceeds ${format(CAPS.critical)}`);

console.log(`  animation tier: ${format(animation)} / ${format(CAPS.animation)}`);
assert(animation <= CAPS.animation, `animation tier ${format(animation)} exceeds ${format(CAPS.animation)}`);

console.log(`  optional+fallback: ${format(optional)} / ${format(CAPS.optional)}`);
assert(optional <= CAPS.optional, `optional+fallback ${format(optional)} exceeds ${format(CAPS.optional)}`);

let total = 0;
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Simulation assets have their own 8,000,000-byte cap below and are not
      // counted twice in the unchanged v1 total ceiling.
      if (path.resolve(absolute) === path.resolve(SIM_DIR)) continue;
      walk(absolute);
    } else {
      total += fs.statSync(absolute).size;
    }
  }
};
walk(DATA);
console.log(`  public/data total (v1): ${format(total)} / ${format(CAPS.total)}`);
assert(total <= CAPS.total, `public/data total ${format(total)} exceeds ${format(CAPS.total)}`);

if (fs.existsSync(SIM_DIR)) {
  // Count every file in sim/ rather than a fixed list, so adding an asset (the CDF
  // tables) cannot silently escape the cap. Cross-check against meta.json's asset
  // inventory so a declared asset that was never written also fails.
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(SIM_DIR, 'meta.json'), 'utf8'));
  } catch {
    meta = null;
  }
  const declared = meta ? new Set(Object.keys(meta.assets || {})) : null;
  assert(declared !== null, 'simulation meta.json is missing or unreadable');

  let simTotal = 0;
  const present = [];
  for (const entry of fs.readdirSync(SIM_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    present.push(entry.name);
    simTotal += fs.statSync(path.join(SIM_DIR, entry.name)).size;
  }
  for (const name of declared) {
    assert(present.includes(name), `simulation asset declared in meta.json is missing: ${name}`);
  }
  // Verify digests, not just presence: check-data excludes public/data/sim from the v1
  // manifest inventory, so without this a corrupted or mismatched asset would pass every
  // build-time gate and fail only in a user's browser.
  const { createHash } = await import('node:crypto');
  for (const [name, record] of Object.entries(meta.assets || {})) {
    const absolute = path.join(SIM_DIR, name);
    if (!fs.existsSync(absolute)) continue;
    const bytes = fs.readFileSync(absolute);
    assert(bytes.length === record.bytes, `simulation asset ${name} is ${bytes.length} bytes, meta.json says ${record.bytes}`);
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert(digest === record.sha256, `simulation asset ${name} sha256 ${digest.slice(0, 12)}… does not match meta.json`);
  }
  console.log(`  simulation assets: ${simTotal} bytes / ${CAPS.sim} bytes (${present.length} files)`);
  assert(simTotal <= CAPS.sim, `simulation assets ${simTotal} bytes exceed ${CAPS.sim} bytes`);
} else {
  console.log('  simulation assets: absent (v1 budget unchanged)');
}

let largestFrame = 0;
for (const frame of frameIndex.steps) {
  const absolute = path.join(DATA, 'flood', frame.file);
  assert(fs.existsSync(absolute), `missing frame ${frame.file}`);
  if (!fs.existsSync(absolute)) continue;
  const bytes = fs.statSync(absolute).size;
  largestFrame = Math.max(largestFrame, bytes);
  console.log(`  ${frame.file}: ${format(bytes)} / ${format(CAPS.frame)}`);
  assert(bytes <= CAPS.frame, `${frame.file} is ${format(bytes)}, over the 400 KB frame cap`);
  assert(bytes === frame.png_bytes, `${frame.file} size ${bytes} does not match frame-index ${frame.png_bytes}`);
}
console.log(`  largest frame: ${format(largestFrame)} / ${format(CAPS.frame)}`);

if (fs.existsSync(DIST)) {
  const assets = fs
    .readdirSync(path.join(DIST, 'assets'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(js|css)$/.test(entry.name))
    .map((entry) => {
      const absolute = path.join(DIST, 'assets', entry.name);
      return { name: entry.name, bytes: fs.statSync(absolute).size };
    });
  let distBytes = 0;
  for (const asset of assets) distBytes += asset.bytes;
  console.log(`  dist assets: ${assets.length} JS/CSS files, ${format(distBytes)} raw`);
} else {
  console.log('  dist/ absent: run npm run build before check-budget for built-asset sizes');
}

console.log('');
if (failures.length > 0) {
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error(`check-budget: FAIL (${failures.length} cap violation(s))`);
  process.exit(1);
}
console.log(`check-budget: PASS (v1 total ${format(total)}, animation ${format(animation)}, max frame ${format(largestFrame)})`);
