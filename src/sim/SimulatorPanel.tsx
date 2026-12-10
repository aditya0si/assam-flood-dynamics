import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { Marker, type Map as MapLibreMap, type MapMouseEvent } from 'maplibre-gl';
import {
  SimError,
  simulate,
  type Mode,
  type SimErrorCode,
  type SimResult,
} from './kernel';
import { clearWet, renderWet } from './overlay';
import { loadSim, type LoadedSim } from './load';
import styles from './sim.module.css';

export const SIM_DISCLOSURE =
  'Screening simulation only. No flow routing or hydraulics. Not a forecast. Not valid for warnings.';

const MODE_LABELS: ReadonlyArray<{ value: Mode; label: string }> = [
  { value: 'rain', label: 'Rain' },
  { value: 'breach', label: 'Breach' },
  { value: 'release', label: 'Release' },
  { value: 'backwater', label: 'Backwater' },
];

const NODATA = 65535;
const DEFAULT_STAGE_M = 2;
const DEFAULT_REACH_KM = 50;

type LoadPhase = 'loading' | 'ready' | 'error';
type PanelError = { code: SimErrorCode; message: string };

function toPanelError(error: unknown): PanelError {
  if (error instanceof SimError) return { code: error.code, message: error.message };
  return { code: 'SIM_MAP', message: 'Could not display the simulation on the map.' };
}

function simBaseUrl(): string {
  return new URL(`${import.meta.env.BASE_URL}data/sim/`, window.location.href).href;
}

function unitVector(lon: number, lat: number): [number, number, number] {
  const phi = (lat * Math.PI) / 180;
  const lambda = (lon * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  return [cosPhi * Math.cos(lambda), cosPhi * Math.sin(lambda), Math.sin(phi)];
}

function nearestNodeIndex(
  nodes: LoadedSim['data']['graph']['nodes'],
  lon: number,
  lat: number,
): number {
  const [x, y, z] = unitVector(lon, lat);
  let bestIndex = 0;
  let bestDot = -Infinity;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!node) continue;
    const [nx, ny, nz] = unitVector(node.x, node.y);
    const dot = nx * x + ny * y + nz * z;
    if (dot > bestDot) {
      bestDot = dot;
      bestIndex = index;
    }
  }
  return bestIndex;
}

function countAffectedNodes(data: LoadedSim['data'], wet: Uint8Array): number {
  const ids = new Set<number>();
  for (let index = 0; index < wet.length; index += 1) {
    if ((wet[index] as number) !== 1) continue;
    const binding = data.nodeId[index] as number;
    if (binding !== NODATA) ids.add(binding);
  }
  return ids.size;
}

export function SimulatorPanel({ map }: { map: MapLibreMap }): JSX.Element {
  const [phase, setPhase] = useState<LoadPhase>('loading');
  const [loaded, setLoaded] = useState<LoadedSim | null>(null);
  const [error, setError] = useState<PanelError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [originId, setOriginId] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>('rain');
  const [stageM, setStageM] = useState(DEFAULT_STAGE_M);
  const [reachKm, setReachKm] = useState(DEFAULT_REACH_KM);
  const [result, setResult] = useState<SimResult | null>(null);
  const [nodesAffected, setNodesAffected] = useState(0);

  const loadedRef = useRef<LoadedSim | null>(null);
  const latestRef = useRef<{ loaded: LoadedSim; result: SimResult } | null>(null);
  const drawRef = useRef(0);

  useEffect(() => {
    let alive = true;
    setPhase('loading');
    setError(null);
    loadSim(simBaseUrl())
      .then((next) => {
        if (!alive) return;
        setLoaded(next);
        setPhase('ready');
      })
      .catch((failure: unknown) => {
        if (!alive) return;
        setLoaded(null);
        setPhase('error');
        setError(toPanelError(failure));
      });
    return () => {
      alive = false;
    };
  }, [attempt]);

  useEffect(() => {
    loadedRef.current = loaded;
  }, [loaded]);

  const drawLatest = useCallback(() => {
    const latest = latestRef.current;
    if (!latest) return;
    if (!map.isStyleLoaded()) return;
    try {
      renderWet(map, latest.loaded.display, latest.result.wet);
    } catch (failure) {
      setError(toPanelError(failure));
      clearWet(map);
    }
  }, [map]);

  const scheduleDraw = useCallback(() => {
    if (drawRef.current) cancelAnimationFrame(drawRef.current);
    drawRef.current = requestAnimationFrame(() => {
      drawRef.current = 0;
      drawLatest();
    });
  }, [drawLatest]);

  useEffect(() => {
    const onClick = (event: MapMouseEvent) => {
      const current = loadedRef.current;
      if (!current) return;
      const node = current.data.graph.nodes[nearestNodeIndex(current.data.graph.nodes, event.lngLat.lng, event.lngLat.lat)];
      if (!node) return;
      setOriginId(node.id);
    };
    map.on('click', onClick);
    return () => {
      map.off('click', onClick);
    };
  }, [map]);

  useEffect(() => {
    if (!loaded || originId === null) return undefined;
    const node = loaded.data.graph.nodes.find((candidate) => candidate.id === originId);
    if (!node) return undefined;

    const element = document.createElement('div');
    element.className = styles.originMarker;
    element.dataset.simOrigin = 'true';
    element.setAttribute(
      'aria-label',
      `Simulation origin, bed elevation ${node.bed_m.toFixed(1)} metres`,
    );
    const dot = document.createElement('span');
    dot.className = styles.originDot;
    const label = document.createElement('span');
    label.className = styles.originLabel;
    label.textContent = 'Simulation origin';
    const bed = document.createElement('span');
    bed.className = styles.originBed;
    bed.textContent = `${node.bed_m.toFixed(1)} m`;
    element.append(dot, label, bed);

    const marker = new Marker({ element, anchor: 'bottom' })
      .setLngLat([node.x, node.y])
      .addTo(map);
    return () => {
      marker.remove();
    };
  }, [loaded, originId, map]);

  useEffect(() => {
    if (!loaded || originId === null) {
      setResult(null);
      setNodesAffected(0);
      return;
    }
    try {
      const next = simulate({
        data: loaded.data,
        originId,
        mode,
        stageM,
        reachM: reachKm * 1000,
      });
      setResult(next);
      setNodesAffected(countAffectedNodes(loaded.data, next.wet));
      setError((current) => (current && current.code === 'SIM_FETCH' ? current : null));
    } catch (failure) {
      setResult(null);
      setNodesAffected(0);
      setError(toPanelError(failure));
    }
  }, [loaded, originId, mode, stageM, reachKm]);

  useEffect(() => {
    latestRef.current = loaded && result ? { loaded, result } : null;
    if (drawRef.current) {
      cancelAnimationFrame(drawRef.current);
      drawRef.current = 0;
    }
    if (!loaded || !result) return undefined;
    drawRef.current = requestAnimationFrame(() => {
      drawRef.current = 0;
      drawLatest();
    });
    return () => {
      if (drawRef.current) {
        cancelAnimationFrame(drawRef.current);
        drawRef.current = 0;
      }
    };
  }, [loaded, result, drawLatest]);

  useEffect(() => {
    const onStyle = () => {
      if (latestRef.current) scheduleDraw();
    };
    map.on('style.load', onStyle);
    return () => {
      map.off('style.load', onStyle);
    };
  }, [map, scheduleDraw]);

  useEffect(
    () => () => {
      if (drawRef.current) {
        cancelAnimationFrame(drawRef.current);
        drawRef.current = 0;
      }
      clearWet(map);
    },
    [map],
  );

  const reset = () => {
    if (drawRef.current) {
      cancelAnimationFrame(drawRef.current);
      drawRef.current = 0;
    }
    latestRef.current = null;
    setOriginId(null);
    setResult(null);
    setNodesAffected(0);
    setMode('rain');
    setStageM(DEFAULT_STAGE_M);
    setReachKm(DEFAULT_REACH_KM);
    setError((current) => (current && current.code === 'SIM_FETCH' ? current : null));
    clearWet(map);
  };

  const originNode =
    loaded && originId !== null
      ? loaded.data.graph.nodes.find((candidate) => candidate.id === originId) ?? null
      : null;
  const reachDisabled = mode !== 'release' && mode !== 'backwater';
  const flooded = result ? result.floodedKm2.toFixed(4) : '—';
  const exposed = result ? String(result.exposedResidents) : '—';
  const deepest = result ? result.maxDepthM.toFixed(2) : '—';
  const affected = result ? String(nodesAffected) : '—';

  return (
    <section className={styles.panel} aria-label="Simulator panel" data-sim-panel="true">
      <header className={styles.header}>
        <h2 className={styles.title}>Simulator</h2>
        <button type="button" className={styles.reset} onClick={reset}>
          Reset
        </button>
      </header>

      <p className={styles.disclosure} data-sim-disclosure="true">
        {SIM_DISCLOSURE}
      </p>
      <p className={styles.notes}>
        <strong>990 m cells.</strong> Coarse cells aggregate 11×11 native 90 m samples, so small
        channels and depressions below a cell are not resolved (coarsening limitation). Exposure is
        an estimate of residents, not a count of people present. Graph distance is not flow routing
        or travel time.
      </p>

      {phase === 'loading' ? (
        <p className={styles.status} role="status">
          Loading simulation data…
        </p>
      ) : null}

      {error ? (
        <div className={styles.error} role="alert" data-sim-error={error.code}>
          <span>{error.message}</span>
          {error.code === 'SIM_FETCH' ? (
            <button type="button" className={styles.retry} onClick={() => setAttempt((value) => value + 1)}>
              Retry
            </button>
          ) : (
            <button type="button" className={styles.retry} onClick={reset}>
              Reset
            </button>
          )}
        </div>
      ) : null}

      {phase === 'ready' && originId === null ? (
        <p className={styles.hint}>Click the map to place an origin.</p>
      ) : null}

      <div className={styles.controls}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Mode</span>
          <select
            className={styles.select}
            aria-label="Simulation mode"
            value={mode}
            onChange={(event) => setMode(event.target.value as Mode)}
          >
            {MODE_LABELS.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>

        <label className={styles.field}>
          <span className={styles.fieldLabel}>
            Stage <output className={styles.value}>{stageM.toFixed(1)} m</output>
          </span>
          <input
            className={styles.range}
            type="range"
            aria-label="Stage (m)"
            min={0.5}
            max={8}
            step={0.1}
            value={stageM}
            onChange={(event) => setStageM(Number(event.target.value))}
          />
        </label>

        <label className={styles.field}>
          <span className={styles.fieldLabel}>
            Reach <output className={styles.value}>{reachKm} km</output>
          </span>
          <input
            className={styles.range}
            type="range"
            aria-label="Reach (km)"
            min={5}
            max={300}
            step={1}
            value={reachKm}
            disabled={reachDisabled}
            onChange={(event) => setReachKm(Number(event.target.value))}
          />
        </label>
      </div>

      {originNode ? (
        <div className={styles.originReadout} data-sim-origin-readout="true">
          <span className={styles.originReadoutLabel}>Simulation origin</span>
          <span className={styles.originReadoutValue} data-sim-readout="origin-bed">
            {originNode.bed_m.toFixed(1)} m bed
          </span>
        </div>
      ) : null}

      <dl className={styles.readouts}>
        <div className={styles.readout}>
          <dt>Flooded area</dt>
          <dd>
            <span data-sim-readout="flooded">{flooded}</span> km²
          </dd>
        </div>
        <div className={styles.readout}>
          <dt>Exposed residents</dt>
          <dd data-sim-readout="exposed">{exposed}</dd>
        </div>
        <div className={styles.readout}>
          <dt>Deepest cell</dt>
          <dd>
            <span data-sim-readout="deepest">{deepest}</span> m
          </dd>
        </div>
        <div className={styles.readout}>
          <dt>Nodes affected</dt>
          <dd data-sim-readout="nodes">{affected}</dd>
        </div>
      </dl>
    </section>
  );
}
