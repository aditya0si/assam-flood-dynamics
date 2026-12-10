# Flood Analyser — Assam flood-dynamics scenario explorer

**This is not a forecast.** Flood Analyser is a static, explanatory scenario explorer for how a
terrain-derived flood develops across Assam. It reads committed JSON and PNG data from
`public/data/` and renders a synthetic monsoon scenario. It is not an operational warning
service, a record of a real event, or a prediction of what will happen.

![M0 layout and S07 peak extent, rendered offline from the committed data](docs/screenshot-m0.png)

*S07 (25 Aug, peak) as the timeline, map, risk rail, and depth-decile strip present it. This
image is an offline render of the M0 layout using the committed flood frame and boundary data,
not a browser capture; run `npm run dev` for the interactive WebGL view.*

## What it is

- **A causal story in one screen.** Rainfall peaks before the main-stem stage; the stage floods
  low HAND terrain; the risk panel shows two labelled ranks — an extent score (area share and
  duration) and a separate severity index (depth share, median depth and duration) — and the
  Validation tab reports the Sentinel-1 extent-shape comparison. The map is the dominant surface;
  the analysis rail floats over it.
- **A terrain screening model, not hydraulics.** HAND = height above nearest drainage. A single
  scenario stage is applied to every mapped channel; cells with lower HAND become wet. There is
  no flow routing, levee failure, sediment, or bathymetry in the model.
- **A static site.** No backend, database, auth, paid key, runtime AI, analytics, or live feed.
  Two optional basemap tile hosts (AWS Terrarium DEM and Esri World Imagery) are visual only; the
  committed hillshade and all local flood frames render when both hosts are blocked.

## Run it

Node 24 is required (`.nvmrc` pins it).

```bash
git clone https://github.com/aditya0si/assam-flood-dynamics.git
cd assam-flood-dynamics
npm ci
npm run dev      # Vite dev server; http://localhost:5173/
npm run build    # tsc --noEmit, then plain vite build at /assam-flood-dynamics/
npm run preview  # serve dist/ at http://localhost:4173/assam-flood-dynamics/
```

The production base path is `/assam-flood-dynamics/` for the GitHub Pages project site
(`https://aditya0si.github.io/assam-flood-dynamics/`); dev stays at `/`. Set `BAANH_BASE`
to override the build/preview base without editing code, for example
`BAANH_BASE=/another-repo/ npm run build`.

One-line form: `npm ci && npm run dev`. For the first Playwright run, install the
browser once with `npx playwright install chromium` (CI does this automatically).

`dev:sandbox` / `build:sandbox` / `preview:sandbox` exist only for the restricted Windows
workspace used during development. They are not used by CI and are not needed by a reviewer.

## Verify it

```bash
npm run verify:m0
```

This is the executable M0 acceptance path. It prints every gate name and runs, in order:

1. `npm run build` — TypeScript and the plain Vite production build.
2. `node scripts/check-data.mjs` — every committed JSON/GeoJSON parses and matches its schema;
   manifest sizes and SHA-256 hashes agree; the A-series invariants (V-A1…V-A10) are re-checked,
   including a real PNG decode for frame dimensions, wet cells, and area. Phase 1b additions
   check the three-way series `class` enum, the ERA5-not-observed rule, the single
   `potentially_exposed_residents` exposure field, and `data_as_of` on every series and panel feed.
3. `node scripts/check-budget.mjs` — ≤400 KB per frame, ≤4 MB animation tier, ≤9 MB total.
4. `node scripts/check-honesty.mjs` — banned fields/claims in `public/data` and `dist/`, with the
   required `NOT A FORECAST` allowed and required present.
5. `node scripts/check-honesty.mjs --self-test` — copies the data, injects `casualties`, `deaths`,
   `displaced`, `affected_persons`, `incident_id`, `agency_id`, `relief_camp`, `unqualified
   forecast`, and `warning issued`, and fails if the real gate does not reject every one.
6. `npm run test:unit` — timeline-store and tile-health unit tests.
7. `playwright test tests/e2e/m0.spec.ts tests/e2e/fallback.spec.ts` — headless Chromium against
   the built preview, asserting through the `window.__baanh` probe:
   load/console cleanliness, 12 steps, playback and keyboard path, S07 readouts, canvas change,
   risk ranking and ESC focus return, layer/opacity controls, provenance, reduced motion,
   the R6 map-dominance/flood-contribution measurement, and the blocked-tile run.

The Playwright config starts the production preview itself. In CI, `npx playwright install
--with-deps chromium` supplies the browser.

### Honesty gate as a real gate

The clean tree passes. The gate is proven to fail by the self-test above; a reviewer can also
point it at an injected copy:

```bash
cp -r public/data /tmp/baanh-data
# add "casualties" to any JSON/text file in /tmp/baanh-data
node scripts/check-honesty.mjs --data /tmp/baanh-data --dist dist
# exits 1 and names the file/line/rule
```

`forecast` is accepted only inside an explicit negation (`NOT A FORECAST`, `not_a_forecast`,
“no forecast is implied”, “not an operational forecast”). A positive phrase such as “operational
forecast” fails. `--data` and `--dist` let the reviewer scan a copy without touching the
committed tree.

## Model limits (read this before citing a number)

- **Synthetic scenario.** The 12-step rainfall and stage curves are a composite scenario, not an
  observed 2022 (or any-year) event. They are labelled `SCENARIO` at the point of use. The separate
  ERA5 archive is `REANALYSIS`, never `OBSERVED`.
- **HAND screening, bathtub depth.** A cell below the burnt channel datum reports the full stage.
  That is **conservative-shallow**: no levee, channel bathymetry, or flow routing is modelled, so
  the depth field is deliberately biased shallow rather than pretending to be a hydrodynamic
  solution.
- **No operational claims.** No casualty, displacement, incident, agency, relief-camp, ETA, or
  “warning issued” field exists in the data or UI. Risk is scenario-conditional terrain exposure,
  not expected loss.
- **Population exposure is an estimate.** WorldPop 2020 (1 km) is crossed with the synthetic peak
  mask and district polygons. The only resident field is `potentially_exposed_residents`, class
  `DERIVED`; it is not an impact assessment and does not estimate who was affected, who moved, or
  loss of life.
- **Surface-water only.** The model does not represent rainfall-runoff, sediment, embankment
  breaches, or backwater hydraulics beyond the committed stage allowance.
- **Basemap tiles are optional.** When both remote hosts fail, the app reports `offline`, keeps
  the committed relief, and all local overlays and playback continue to work.

## Data provenance summary

The committed dataset is `public/data/`, versioned `2026.10.0`, scenario
`assam-monsoon-composite-v1`. The app loads only committed files; it does not fetch a live feed or
invent values.

| Surface | Class | Source → processing → committed file |
|---|---|---|
| Terrain / hillshade | source | AWS Terrarium DEM → `fetch-terrain`, `build-dem` → `data/basemap/assam-hillshade.webp` |
| Districts / state | source | geoBoundaries gbOpen ADM2/ADM1 → `build-admin` → `data/admin/*.geojson` |
| Rivers | source | OSM Overpass (Natural Earth fallback) → `build-rivers` → `data/hydro/assam-rivers.geojson` |
| Flood extent / depth | scenario | DEM + mapped channels + synthetic stage → HAND/inundation → `data/flood/frames/step-00…11.png`, `flood-summary.json`, `frame-index.json` |
| Risk zones / ranking | derived | HAND × scenario duration/depth → `build-risk` → `data/risk/risk-zones.geojson`, `district-risk.json` (extent score + separate severity index) |
| Rainfall / stage series | scenario | Scenario parameters + DEM/HAND profiles → `build-series` → `data/series/monsoon-series.json` |
| ERA5 rainfall | reanalysis | ERA5 via Open-Meteo archive → `build-rainfall` → `data/series/rainfall.json` (JJAS 06-01..09-30 only, 2015-2025; 2022 JJAS and 2015-2025 JJAS mean per district; off-season days omitted for rate-limit reasons, not unavailability) |
| Current-window model guidance | scenario | Open-Meteo current-window endpoint → `build-rainfall` → `data/series/rainfall-forecast.json` (stored separately; not observed) |
| Population exposure | derived | WorldPop 2020 1 km → `build-exposure` → `data/exposure/district-exposure.json` (masked zonal `potentially_exposed_residents`, `district_population`, AOI-clipped `population_within_aoi`) |
| Sentinel-1 validation | derived | Two Jun–Jul 2022 Sentinel-1 GRD VV acquisitions → `build-validation` → `data/validation/scorecard.json` (extent-shape IoU, not an event hindcast) |

`data/provenance.json` carries the full source → stage → file record, licences, and assumptions
for every dataset. `data/validation-report.json` records V01–V22 and V-A1…V-A10; the committed
report is `pass`. The Sentinel-1 scorecard and its two caveats are gated by `check-data`.

## Accessibility baseline

- Two skip links: **Skip to scenario timeline** and **Skip to analysis panels**.
- Timeline is a focusable region: `Space` play/pause, `←`/`→` one step, `Home`/`End` first/last.
- Risk rows are native buttons: `Enter` selects the district; `Escape` returns focus to the
  active panel tab.
- Visible `:focus-visible` rings on every interactive control; `aria-label`s on transport, speed,
  layer visibility/opacity, and timeline controls.
- `prefers-reduced-motion: reduce` removes the flood crossfade and lengthens the step dwell; it
  never freezes playback.

## Repository layout

```text
src/                 React app, map, timeline, charts, panels, state, data contracts
public/data/         committed dataset (do not edit by hand)
scripts/             check-data / check-budget / check-honesty + sandbox-only runners
tests/e2e/           Playwright M0 and blocked-tile specs
docs/                architecture, pipeline, milestone and review records
pipeline/            Python data pipeline (not needed to run the app)
```

## Deployment

`.github/workflows/pages.yml` builds with plain `npm ci && npm run build` and deploys `dist/` to
GitHub Pages. `.github/workflows/ci.yml` installs Chromium and runs `npm run verify:m0`. The
sandbox scripts are deliberately excluded from both workflows. The Vite base path is
`/assam-flood-dynamics/` for build and preview (the project Pages URL) and `/` for dev;
`BAANH_BASE` overrides it for a differently named repository.

## Licence and attribution

Boundaries: geoBoundaries (ODbL 1.0 / CC BY 2.5 IN as recorded in provenance). Rivers: ©
OpenStreetMap contributors (ODbL 1.0). Elevation: AWS Terrarium / Mapzen. Imagery, when enabled:
Esri, Maxar, Earthstar Geographics (basemap only, not an event observation). Full terms and
source links are in `public/data/provenance.json` and `data/manifest.json`.

## Corridor Lab

The home page opens in **Corridor Lab**. Start with **Try a monsoon storm**, or hover to preview a reach and click, tap, or use the district-grouped picker to select it. **Explore data** opens the original dashboard. Set storm conditions on one reach or several, then play or scrub a shared clock. **Follow downstream** traces the path used by the model. The original scenario explorer and stage-only Simulator are still available.

The lab covers the full **committed channel graph**, not every river or upstream catchment. Its routing, storm response and overflow threshold are illustrative and uncalibrated. See [model and coverage details](docs/CORRIDOR-LAB.md).

## Simulator (v2)

The **Simulator** toggle opens an origin-dependent screening view on top of the unchanged v1
scenario. V1 remains the default view: the simulator does not alter the timeline, the committed
flood frames, or any v1 click behaviour until it is opened. Opening the panel takes over map
clicks for origin placement; closing or resetting it removes the marker and the wet overlay and
returns clicks to v1.

**Screening simulation only. No flow routing or hydraulics. Not a forecast. Not valid for
warnings.** The simulator is a static terrain screen. It does not route flow, model travel time,
or issue warnings, and exposure is an estimate of residents, not a count of people present.

### Controls and output

- Pick an origin by clicking the map. The origin snaps to the nearest channel-graph node by
  spherical unit-vector dot product (exact ties choose the lowest node ID), and the marker shows
  its bed elevation to 0.1 m.
- Modes, in order: **Rain**, **Breach**, **Release**, **Backwater**. Defaults are Rain, 2.0 m and
  50 km. Stage runs 0.5–8.0 m in 0.1 m steps; reach runs 5–300 km in 1 km steps and is disabled
  outside Release and Backwater, preserving its value when modes change.
- Readouts: flooded area to four decimals in km², exposed residents as an integer, deepest wet
  cell to two decimals in metres, and nodes affected as the distinct graph bindings of wet cells
  from the same mask.
- **Reset** removes the origin, marker, overlay and results and restores the defaults.

### Stage rules

Let `S` be the stage slider in metres. For each node the kernel applies:

| Mode | Node stage |
|---|---|
| Rain | `S` at every node |
| Breach | `S · exp(−d / 8000)` when connected, otherwise `0` |
| Release | `S · exp(−d_downstream / reach_m)` when reachable, otherwise `0` |
| Backwater | `S` when `d ≤ reach_m`, otherwise `0` |

Here `d` is graph distance in metres, the breach attenuation constant is fixed at **8,000 m**, and
release uses the selected **5–300 km** reach as its attenuation length. Breach and Backwater use
undirected graph adjacency; Release follows only downstream-directed edges and never leaks
upstream. Rain ignores the origin and reach entirely; the origin is still required but has no
effect on the result.

A coarse cell is **fractionally** wet. Each block stores how much of it lies below six fixed
depths — 1, 2, 3, 4, 6 and 10 m — as an integer percentage of its valid 90 m samples. The kernel
interpolates those six anchors to a wet fraction at any stage, and the cell's contribution to
flooded area is that fraction × `0.9801 km²`. The on-screen mask paints any cell with a nonzero
fraction, so the mask, the node count and the area all describe the same cells — a mask that used a
50% cut-off would show "0 wet cells" while reporting a positive area at low stages, which is the
kind of contradiction this build shipped once and now gates against. Depth comes from inverting the same table at the 2% level, so a
block reports the depth over its deepest inundated 2%. Note that this quantity approaches the stage
by construction — the deepest water in any block that touches a channel is the channel bed — so
**area, not depth, is the informative readout**; depth exists to make "flooded but 0 m deep"
impossible, which is a statistic-choice bug this build actually shipped once.

That distinction is not cosmetic. Counting a block as all-wet or all-dry by its median produced
errors between −20% and +40% against the native raster, depending on stage, because blocks
straddling the contour lose up to half their true area. The stored fraction removes almost all of
it:

| Stage | Native 90 m | Median (rejected) | CDF table (shipped) |
|---:|---:|---:|---:|
| 2 m | 9,532.4 km² | 5,749.3 (−39.7%) | 9,564.2 (**+0.33%**) |
| 3 m | 13,051.6 km² | 8,680.7 (−33.5%) | 13,088.8 (**+0.29%**) |
| 4 m | 19,012.5 km² | 15,200.4 (−20.1%) | 19,054.3 (**+0.22%**) |
| 5 m | 25,729.4 km² | 24,872.0 (−3.3%) | 25,660.1 (**+0.27%**) |
| 6 m | 32,211.1 km² | 33,657.6 (+4.5%) | 32,265.9 (**+0.17%**) |

### Grid, exposure and provenance

The simulator uses a **990 m** grid (679×475 coarse cells), not a nominal 1,000 m cell. Each coarse
cell aggregates its 11×11 block of the native 90 m samples; a block needs at least 30 valid samples
to be usable, otherwise it is HAND-nodata in every grid. The coarsening limitation still matters:
channels and depressions smaller than a cell are not resolved, and the six-anchor table is a
piecewise-linear approximation of each block's depth distribution. Exposure stores residents per
cell from WorldPop counts, so it is an estimate of residents crossed with the synthetic wet mask,
not a count of people present.

`public/data/sim/` contains ten published assets: `meta.json`, `graph.json`, `node_id.bin`,
`exposure.bin` and the six `cdf_<depth>.bin` tables. The loader fetches `meta.json`
first, then verifies each asset's byte length and SHA-256 (Web Crypto) before decoding, and reads
the thresholds from `meta.json` rather than hardcoding them. Provenance and per-asset digests are
recorded in `meta.json`. Regenerate with:

```bash
python -m pipeline.export_sim
```

All ten files together are capped at 8,000,000 bytes; the current export is 6,919,230 bytes.
The budget script counts every file in `sim/` and cross-checks them against `meta.json`, so a new
asset cannot silently escape the cap. The compact JSON format, row-major
little-endian buffers, measured display lookup and fixed kernel make repeated runs with the same
parameters deterministic. No runtime network request is added: the overlay is built locally as an
RGBA PNG in MapLibre image source `baanh-sim-wet` / raster layer `baanh-sim-wet-layer`.

### Verification

```bash
npx tsc -p tsconfig.json --noEmit
npm run build
npm run verify:m0
npx playwright test --config=playwright.sim.config.ts
node scripts/check-budget.mjs
node scripts/check-honesty.mjs && node scripts/check-honesty.mjs --self-test
```

The simulator browser gate runs against the production preview with external tile hosts blocked.
Three tolerances hold the model honest: the 990 m CDF area must match the native 90 m count within
**8%** at five stages (measured: 0.17–0.33%), the TypeScript kernel's rain-mode area must match the
Python exporter's computation within **0.5%** (a cross-language drift guard, currently agreeing to
five significant figures), and the like-for-like v1 comparison reports its decomposition rather
than claiming an unachievable 2% — the coarse side counts fractional area while v1 counts whole
90 m cells, which is a difference in aggregation, not in hydrology. Measured after applying the
same domain and the same component filter to both: 35,294.8 vs 37,974.2 km², 7.59% apart.

### Migration note

No v1 behaviour changed. The simulator adds `src/sim/` modules and one toggle in the existing map
owner. V1 is the initial view, its controls and committed frames are untouched, and v1 map clicks
behave exactly as before while the simulator is closed.
