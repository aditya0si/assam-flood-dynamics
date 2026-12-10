import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { LngLatBounds, type Map as MapLibreMap } from 'maplibre-gl';
import { dataUrl } from '../data/loadData';
import type { Dataset } from '../data/types';
import { prefersReducedMotion } from '../lib/motion';
import { buildCorridors, runStorm, DEFAULT_STORM, MONSOON_STORM, BANK_REFERENCE_M, MAX_DURATION_H, type Storm } from './corridors';
import { createCorridorWater, installCorridorMap, WATER_COLORS } from './corridorMap';
import { screenStages } from './kernel';
import { loadSim, type LoadedSim } from './load';
import styles from './corridor.module.css';

const RANGE: { key: Exclude<keyof Storm, 'soaked'>; label: string; unit: string; min: number; max: number; step: number }[] = [
  { key: 'local', label: 'Local rain', unit: 'mm/h', min: 0, max: 45, step: 1 },
  { key: 'upstream', label: 'Extra upstream rain', unit: 'mm/h', min: 0, max: 45, step: 1 },
  { key: 'duration', label: 'Storm duration', unit: 'h', min: 1, max: MAX_DURATION_H, step: 1 },
  { key: 'starting', label: 'Starting river level', unit: 'm', min: 0, max: 1.5, step: 0.05 },
];

export function CorridorLab({ map, districts, home = false }: { map: MapLibreMap; districts: Dataset['districts']; home?: boolean }) {
  const [engaged, setEngaged] = useState(!home);
  const [more, setMore] = useState(false);
  const [loaded, setLoaded] = useState<LoadedSim | null>(null);
  const [failure, setFailure] = useState('');
  const [retry, setRetry] = useState(0);
  const [active, setActive] = useState(0);
  const [settings, setSettings] = useState(() => new Map<number, Readonly<Storm>>());
  const [hour, setHour] = useState(0);
  const [playing, setPlaying] = useState(false);
  const network = useMemo(() => loaded ? buildCorridors(loaded.data.graph) : null, [loaded]);
  const scenario = useMemo(() => network ? runStorm(network, settings) : null, [network, settings]);
  const controller = useRef<ReturnType<typeof installCorridorMap> | null>(null);
  const water = useRef<ReturnType<typeof createCorridorWater> | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const selected = network?.corridors[active];
  const storm = settings.get(active) ?? DEFAULT_STORM;
  const groups = useMemo(() => {
    if (!network) return null;
    const centers = districts.features.flatMap(({ properties }) => {
      const { name, centroid_lon: lon, centroid_lat: lat } = properties ?? {};
      return typeof name === 'string' && typeof lon === 'number' && typeof lat === 'number' ? [{ name, lon, lat }] : [];
    });
    const grouped = new Map<string, number[]>();
    const labels = network.corridors.map(({ id, outlet }) => {
      const node = network.graph.nodes[outlet]!;
      let region = 'Other mapped reaches';
      let best = Infinity;
      for (const center of centers) {
        const d = (0.9 * (center.lon - node.x)) ** 2 + (center.lat - node.y) ** 2;
        if (d < best) { best = d; region = `Near ${center.name}`; }
      }
      const ids = grouped.get(region) ?? [];
      ids.push(id);
      grouped.set(region, ids);
      return `${region} · Reach ${id + 1}`;
    });
    return { labels, grouped: [...grouped].sort(([a], [b]) => a.localeCompare(b)) };
  }, [network, districts]);

  useEffect(() => {
    let live = true;
    setFailure('');
    loadSim(dataUrl('sim/')).then((value) => {
      if (live) setLoaded(value);
    }).catch((error: unknown) => { if (live) setFailure(error instanceof Error ? error.message : 'Could not load the corridor data.'); });
    return () => { live = false; };
  }, [retry]);

  useEffect(() => {
    if (!network || !groups || !loaded) return;
    let scene: ReturnType<typeof installCorridorMap> | undefined;
    let layer: ReturnType<typeof createCorridorWater> | undefined;
    const setup = () => {
      if (scene || !map.getLayer('background')) return;
      try {
        scene = installCorridorMap(map, network, groups.labels, (id) => { setActive(id); setEngaged(true); });
        layer = createCorridorWater(map, loaded.display);
        controller.current = scene;
        water.current = layer;
        const center = map.getCenter();
        let nearest = 0;
        let shortest = Infinity;
        for (const corridor of network.corridors) {
          if (corridor.nodes.length < 2) continue;
          const node = network.graph.nodes[corridor.outlet]!;
          const distance = (0.9 * (node.x - center.lng)) ** 2 + (node.y - center.lat) ** 2;
          if (distance < shortest) { shortest = distance; nearest = corridor.id; }
        }
        setActive(nearest);
        setMapReady(true);
      } catch {
        scene?.destroy();
        setFailure('Could not display the corridor layers. Close and reopen the lab to retry.');
      }
    };
    setup();
    map.on('style.load', setup);
    return () => {
      map.off('style.load', setup);
      water.current = null;
      controller.current = null;
      layer?.destroy();
      scene?.destroy();
    };
  }, [map, network, loaded, groups]);

  useEffect(() => { if (mapReady) controller.current?.select(active); }, [active, mapReady]);

  const frame = useMemo(() => {
    if (!loaded || !scenario) return null;
    const depth = new Uint8Array(loaded.data.nodeId.length);
    return { depth, result: screenStages(loaded.data, scenario.overflow[hour]!, depth) };
  }, [loaded, scenario, hour]);

  useEffect(() => { if (mapReady && frame) water.current?.paint(frame.depth); }, [mapReady, frame]);
  useEffect(() => {
    if (!playing || !scenario || hour >= scenario.hours) return;
    const timer = window.setTimeout(() => {
      const next = hour + 1;
      setHour(next);
      if (next >= scenario.hours) setPlaying(false);
    }, prefersReducedMotion() ? 550 : 300);
    return () => window.clearTimeout(timer);
  }, [playing, hour, scenario]);

  const update = (input: Readonly<Storm>) => {
    setSettings((old) => new Map(old).set(active, input));
  };
  const select = (id: number) => {
    setActive(id);
    setEngaged(true);
    const corridor = network?.corridors[id];
    if (!corridor || !network) return;
    const bounds = new LngLatBounds();
    for (const n of corridor.nodes) {
      const { x, y } = network.graph.nodes[n]!;
      bounds.extend([x, y]);
    }
    const small = map.getContainer().clientWidth < 620;
    map.fitBounds(bounds, { maxZoom: 9.7, padding: small ? { top: 45, bottom: 140, left: 25, right: 25 } : { top: 32, bottom: 45, left: 340, right: 35 }, duration: prefersReducedMotion() ? 0 : 450 });
  };
  const overview = () => {
    map.fitBounds([[89.65, 24.05], [96.02, 28.04]], { padding: 28, pitch: 0, bearing: 0, duration: prefersReducedMotion() ? 0 : 500 });
  };
  const levels = scenario && selected ? scenario.levels.map((line) => line[selected.outlet]!) : null;
  const upstreamCount = network?.corridors.filter((c) => c.downstream === active).length ?? 0;
  const resultCaption = groups?.labels[active];
  const level = levels?.[hour] ?? 0;
  const plotMax = levels ? Math.max(BANK_REFERENCE_M * 1.25, ...levels) : 1.25;
  const rate = (n: number) => n.toFixed(1);

  const picker = <label className={styles.picker}>River corridor
    <select aria-label="River corridor" value={engaged ? active : ''} onChange={(e) => select(Number(e.target.value))}>
      {!engaged && <option value="" disabled>Choose a river reach</option>}
      {groups?.grouped.map(([region, ids]) => <optgroup key={region} label={region}>{ids.map((id) => <option key={id} value={id}>Reach {id + 1}</option>)}</optgroup>)}
    </select>
  </label>;
  if (!engaged) return <section className={`${styles.panel} ${styles.welcome}`} id="corridor-controls" tabIndex={-1} aria-label="Corridor controls">
    <h2>How does rain flood Assam?</h2>
    <p>Pick a river reach and see how rain changes flooding downstream.</p>
    <button type="button" className={styles.demo} disabled={!mapReady} onClick={() => {
      const demo = network?.corridors[147]?.id ?? active;
      select(demo);
      setSettings(new Map([[demo, MONSOON_STORM]]));
      setHour(0);
      setPlaying(true);
    }}>Try a monsoon storm</button>
    {mapReady ? picker : !failure && <p role="status">Loading river reaches…</p>}
    {failure && <p role="alert">{failure} {!loaded && <button type="button" onClick={() => setRetry((n) => n + 1)}>Retry</button>}</p>}
  </section>;

  return <section className={`${styles.panel} ${home ? styles.homeControls : ''}`} id="corridor-controls" tabIndex={-1} aria-label="Corridor controls">
    <header className={styles.titleRow}><div><strong>River corridors</strong><span>Theoretical simulation</span></div><button type="button" onClick={overview}>Map overview</button></header>
    {failure ? <p role="alert">{failure} {!loaded && <button type="button" onClick={() => setRetry((n) => n + 1)}>Retry</button>}</p> : null}
    {!loaded && !failure ? <p role="status">Loading the river network…</p> : null}
    {groups && selected && scenario && levels ? <>
      {picker}
      <p className={styles.note}>{resultCaption} · Hover to preview; click or tap to edit.</p>
      <div className={styles.connection}><span>{upstreamCount} feeding {upstreamCount === 1 ? 'reach' : 'reaches'}</span>{selected.downstream !== null ? <button type="button" onClick={() => select(selected.downstream!)}>Follow downstream</button> : <span>Mapped outlet</span>}</div>
      <div className={styles.actions} hidden={home && !more}>
        <button type="button" onClick={() => { update(MONSOON_STORM); setPlaying(false); setHour(0); }}>Heavy monsoon preset</button>
        <button type="button" onClick={() => { setSettings(new Map()); setPlaying(false); setHour(0); }}>Clear all</button>
      </div>
      <div className={styles.inputs}>{RANGE.filter(({ key }) => !home || more || key === 'local' || key === 'upstream').map(({ key, label, unit, min, max, step }) =>
        <label key={key}><span>{label} <output>{key === 'starting' ? storm[key].toFixed(2) : storm[key]} {unit}</output></span>
          <input aria-label={label} type="range" min={min} max={max} step={step} value={storm[key]} onChange={(e) => update({ ...storm, [key]: Number(e.target.value) })} />
        </label>)}</div>
      {(!home || more) && <label className={styles.soil}><input type="checkbox" checked={storm.soaked} onChange={(e) => update({ ...storm, soaked: e.target.checked })} /> Ground already soaked</label>}
      {home && <button type="button" className={styles.more} aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Fewer controls' : 'More controls'}</button>}
      <p className={styles.note}>Storm totals: {storm.local * storm.duration} mm local · {storm.upstream * storm.duration} mm extra upstream.</p>
      <div className={styles.transport}>
        <button type="button" onClick={() => { if (hour >= scenario.hours) setHour(0); setPlaying(!playing); }}>{playing ? 'Pause storm' : 'Play storm'}</button>
        <label><span>Hour {hour} / {scenario.hours}</span><input aria-label="Simulation hour" type="range" min={0} max={scenario.hours} value={hour} onChange={(e) => { setPlaying(false); setHour(Number(e.target.value)); }} /></label>
      </div>
      {(!home || more) && <svg className={styles.chart} viewBox="0 0 280 52" preserveAspectRatio="none" role="img" aria-label="Modeled river level at the selected outlet over the storm">
        <line x1="0" x2="280" y1={50 - BANK_REFERENCE_M / plotMax * 46} y2={50 - BANK_REFERENCE_M / plotMax * 46} stroke="#ffcd80" strokeDasharray="4 4" />
        <polyline points={levels.map((v, t) => `${t / scenario.hours * 280},${50 - v / plotMax * 46}`).join(' ')} fill="none" stroke="#83dccb" strokeWidth="2" />
        <line x1={hour / scenario.hours * 280} x2={hour / scenario.hours * 280} y1="0" y2="52" stroke="#ebf6f4" opacity=".7" />
      </svg>}
      <dl className={styles.metrics}>
        <div><dt>Outlet level</dt><dd data-corridor-outlet>{level.toFixed(2)} m</dd></div>
        <div><dt>Inundated area</dt><dd><span data-corridor-area>{rate(frame?.result.floodedKm2 ?? 0)}</span> km²</dd></div>
        <div><dt>Max. modeled depth</dt><dd>{rate(frame?.result.maxDepthM ?? 0)} m</dd></div>
      </dl>
      <div className={styles.legend} aria-label="Modeled depth bands">{WATER_COLORS.map((rgb, i) => <span key={i} style={{ '--depth-color': `rgb(${rgb.join(',')})` } as CSSProperties}>{['<1 m', '1–2 m', '≥2 m'][i]}</span>)}</div>
      {(!home || more) && <details><summary>How this simulation works</summary><p className={styles.note}>Extra upstream rain is a hypothetical input at the head of this reach. Local rain and upstream inputs from connected reaches contribute downstream after a modeled lag. The dashed line is an assumed overflow threshold, not a measured bank height. Inundation metrics cover all mapped reaches. The terrain screen uses 990 m cells, not street-level hydraulics. Disconnected channels stay disconnected. Not a forecast.</p></details>}
    </> : null}
  </section>;
}
