"""Exporter contract tests: synthetic rasters plus production resolution audit."""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin

from pipeline import export_sim as exporter

REPO = Path(__file__).resolve().parents[2]
CDF_THRESHOLDS = (1, 2, 3, 4, 6, 10)
NAMES = (*(f"cdf_{stage}.bin" for stage in CDF_THRESHOLDS),
         "node_id.bin", "exposure.bin", "graph.json", "meta.json")


def _raster(path, data, nodata=None, transform=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    with rasterio.open(path, "w", driver="GTiff", width=data.shape[1], height=data.shape[0],
                       count=1, dtype=data.dtype, crs="EPSG:32646",
                       transform=transform or from_origin(500000, 2900000, 90, 90), nodata=nodata) as dst:
        dst.write(data, 1)
    return path


@pytest.fixture
def tiny_root(tmp_path):
    work = tmp_path / "pipeline/work"
    hand = np.full((12, 12), -9999, np.float32)
    hand[:11, :11] = 2.25
    hand[11, 11] = 7000
    _raster(work / "hand-90m.tif", hand, -9999)
    channel = np.zeros((12, 12), np.uint8)
    channel[0, :2] = 1
    _raster(work / "channels-90m.tif", channel)
    _raster(work / "nearest-channel-elevation-90m.tif", np.full((12, 12), 12.5, np.float32), -9999)
    _raster(tmp_path / "pipeline/cache/worldpop/counts.tif", np.ones((12, 12), np.float64))
    return tmp_path


def _assets(root):
    directory = root / "public/data/sim"
    return {name: (directory / name).read_bytes() for name in NAMES}


def _grid(root, name):
    return np.frombuffer((root / "public/data/sim" / name).read_bytes(), dtype="<u2")


def _cdf(root, threshold):
    return np.frombuffer((root / "public/data/sim" / f"cdf_{threshold}.bin").read_bytes(), dtype=np.uint8)


def test_grid_windows_and_encoding(tiny_root):
    summary = exporter.export_sim(tiny_root)
    meta = json.loads(_assets(tiny_root)["meta.json"])
    assert (meta["width"], meta["height"], summary.cells) == (2, 2, 4)
    assert (meta["west_m"], meta["north_m"], meta["cell_size_m"]) == (500000, 2900000, 990)
    for stage in CDF_THRESHOLDS:
        assert _cdf(tiny_root, stage).tolist() == ([0, 255, 255, 255] if stage <= 2
                                                   else [100, 255, 255, 255])
    assert list(meta["assets"]) == list(NAMES[:-1])
    assert meta["display"]["cdf_thresholds_m"] == list(CDF_THRESHOLDS)
    assert _grid(tiny_root, "node_id.bin").tolist() == [0, 65535, 65535, 65535]
    assert meta["counts"]["valid_hand"] == 1
    assert _grid(tiny_root, "exposure.bin").tolist() == [121, 11, 11, 1]
    assert all(len(_assets(tiny_root)[f"cdf_{stage}.bin"]) == 4 for stage in CDF_THRESHOLDS)
    assert not (tiny_root / "public/data/sim/hand_min.bin").exists()
    import base64
    lookup = np.frombuffer(base64.b64decode(meta["display"]["lookup_i32le_b64"]), dtype="<i4")
    assert lookup.size == 900 * 640 and np.all((lookup >= -1) & (lookup < 4))


def _interp_cdf(root, stage_m, meta):
    """Interpolate the exported integer percentages; 255 is never a percentage."""
    thresholds = meta["display"]["cdf_thresholds_m"]
    assert thresholds == list(CDF_THRESHOLDS)
    bound = _grid(root, "node_id.bin")
    values = [_cdf(root, threshold) for threshold in thresholds]
    valid = (values[0] != 255) & (bound != 65535)
    assert all(np.array_equal(value == 255, bound == 65535) for value in values)
    if stage_m > thresholds[-1]:
        return valid.astype(np.float64)
    upper = next(i for i, threshold in enumerate(thresholds) if stage_m <= threshold)
    lo_stage = 0 if upper == 0 else thresholds[upper - 1]
    lower = np.zeros(bound.size, np.float64) if upper == 0 else values[upper - 1].astype(np.float64) / 100
    high = values[upper].astype(np.float64) / 100
    fraction = lower + (high - lower) * ((stage_m - lo_stage) / (thresholds[upper] - lo_stage))
    return np.where(valid, fraction, 0)


def test_half_wet_block_has_cdf_3_of_50():
    hand = np.array(([2.0] * 60 + [6.0] * 61), np.float32).reshape(11, 11)
    cdfs = exporter._cdf_grids(np.ma.array(hand))
    assert cdfs[3].item() == 50
    assert cdfs[2].item() == 0 and cdfs[6].item() == 50 and cdfs[10].item() == 100


def test_sparse_block_has_all_sentinels_and_unbound_node(tiny_root):
    exporter.export_sim(tiny_root)
    assert _grid(tiny_root, "node_id.bin").tolist()[1:] == [65535] * 3
    assert all(_cdf(tiny_root, stage).tolist()[1:] == [255] * 3 for stage in CDF_THRESHOLDS)


def test_cdf_uses_valid_fine_count_and_strict_threshold():
    hand = np.ma.masked_all((11, 11), dtype=np.float32)
    hand.ravel()[:30] = np.array([2.0] * 15 + [3.0] * 15, np.float32)
    cdfs = exporter._cdf_grids(hand)
    assert cdfs[2].item() == 0
    assert cdfs[3].item() == 50
    assert cdfs[4].item() == 100


@pytest.fixture
def graph_root(tiny_root):
    work = tiny_root / "pipeline/work"
    shape = (11, 71)
    _raster(work / "hand-90m.tif", np.ones(shape, np.float32), -9999)
    channel = np.zeros(shape, np.uint8)
    channel[0, :] = 1
    _raster(work / "channels-90m.tif", channel)
    bed = np.full(shape, 20, np.float32)
    bed[0, 31] = bed[0, 62] = 10
    _raster(work / "nearest-channel-elevation-90m.tif", bed, -9999)
    _raster(tiny_root / "pipeline/cache/worldpop/counts.tif", np.ones(shape, np.float64))
    return tiny_root


def test_graph_spacing_and_direction(graph_root):
    exporter.export_sim(graph_root)
    graph = json.loads(_assets(graph_root)["graph.json"])
    assert [(e["a"], e["b"], e["length_m"], e["dir"]) for e in graph["edges"]] == [
        (0, 1, 2790, "a→b"), (1, 2, 2790, "a→b")]
    assert len(graph["nodes"]) == 3


def test_graph_gap_does_not_join_components(graph_root):
    path = graph_root / "pipeline/work/channels-90m.tif"
    with rasterio.open(path, "r+") as ds:
        array = ds.read(1)
        array[0, 30] = 0
        ds.write(array, 1)
    exporter.export_sim(graph_root)
    graph = json.loads(_assets(graph_root)["graph.json"])
    assert all(not (e["a"] < 1 <= e["b"]) for e in graph["edges"])


def test_population_sum_and_clip(tiny_root):
    exporter.export_sim(tiny_root)
    assert _grid(tiny_root, "exposure.bin").tolist() == [121, 11, 11, 1]
    source = tiny_root / "pipeline/cache/worldpop/counts.tif"
    with rasterio.open(source, "r+") as ds:
        array = ds.read(1)
        array[0, 0] = 70000
        ds.write(array, 1)
    exporter.export_sim(tiny_root)
    assert _grid(tiny_root, "exposure.bin").tolist() == [65535, 11, 11, 1]
    assert json.loads(_assets(tiny_root)["meta.json"])["counts"]["exposure_clipped"] == 1


def test_population_overlap_rejected(tiny_root):
    source = tiny_root / "pipeline/cache/worldpop/counts.tif"
    duplicate = tiny_root / "other.tif"
    shutil.copyfile(source, duplicate)
    with pytest.raises(exporter.InputError):
        exporter.export_sim(tiny_root, (source, duplicate))


def test_population_duplicate_rejected(tiny_root):
    source = Path("pipeline/cache/worldpop/counts.tif")
    with pytest.raises(exporter.InputError):
        exporter.export_sim(tiny_root, (source, source))


def test_population_outside_root_rejected(tiny_root):
    with pytest.raises(exporter.InputError):
        exporter.export_sim(tiny_root, (REPO / "pipeline/cache/worldpop/ind_ppp_2020_1km_Aggregated.tif",))


def test_repeat_export(tiny_root):
    first = exporter.export_sim(tiny_root)
    assets = _assets(tiny_root)
    second = exporter.export_sim(tiny_root)
    assert first == second and assets == _assets(tiny_root)
    meta = json.loads(assets["meta.json"])
    for name in NAMES[:-1]:
        assert meta["assets"][name] == {"bytes": len(assets[name]),
                                          "sha256": hashlib.sha256(assets[name]).hexdigest()}
    for source in meta["provenance"]:
        assert source["sha256"] == hashlib.sha256((tiny_root / source["path"]).read_bytes()).hexdigest()


def test_budget_failure_is_precommit(tiny_root, monkeypatch, capsys):
    exporter.export_sim(tiny_root)
    old = _assets(tiny_root)
    monkeypatch.setattr(exporter, "_payload_size", lambda stage: 8_000_001)
    with pytest.raises(exporter.BudgetError):
        exporter.export_sim(tiny_root)
    assert exporter.main(["--root", str(tiny_root)]) == 4
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err == "BUDGET: simulation payload exceeds 8000000 bytes\n"
    assert old == _assets(tiny_root)


def test_publish_failure_restores_previous_output(tiny_root, monkeypatch):
    exporter.export_sim(tiny_root)
    old = _assets(tiny_root)
    original = Path.rename
    def fail_stage(self, target):
        if self.name.startswith(".sim-stage-") and not self.name.endswith("-old"):
            raise PermissionError("staged rename denied")
        return original(self, target)
    monkeypatch.setattr(Path, "rename", fail_stage)
    with pytest.raises(exporter.ExportIOError):
        exporter.export_sim(tiny_root)
    assert old == _assets(tiny_root)


def test_cli_help(tiny_root):
    result = subprocess.run([sys.executable, "-m", "pipeline.export_sim", "--help"],
                            cwd=tiny_root, capture_output=True, text=True, env={**__import__("os").environ,
                            "PYTHONPATH": str(REPO)})
    assert result.returncode == 0 and "--population" in result.stdout and "--root" in result.stdout
    assert result.stderr == "" and not (tiny_root / "public/data/sim").exists()


@pytest.mark.parametrize("args", [["--wrong"], ["--root", "x", "--root", "y"],
                                    ["--population"], ["--help", "--root", "x"], ["anything"]])
def test_cli_usage_error(args, capsys):
    assert exporter.main(args) == 2
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err == "USAGE: invalid arguments; use --help\n"


def test_cli_input_error(tiny_root, capsys):
    (tiny_root / "pipeline/work/channels-90m.tif").unlink()
    assert exporter.main(["--root", str(tiny_root)]) == 3
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err == "INPUT: missing or invalid simulation input\n"


def test_cli_io_error(tiny_root, monkeypatch, capsys):
    monkeypatch.setattr(exporter, "_publish", lambda *a: (_ for _ in ()).throw(PermissionError()))
    assert exporter.main(["--root", str(tiny_root)]) == 5
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err == "IO: could not read or publish simulation files\n"


def test_cli_internal_error(tiny_root, monkeypatch, capsys):
    monkeypatch.setattr(exporter, "export_sim", lambda *a: (_ for _ in ()).throw(RuntimeError()))
    assert exporter.main(["--root", str(tiny_root)]) == 1
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err == "INTERNAL: unexpected exporter failure\n"


def test_graph_counts_and_order():
    graph = json.loads(_assets(REPO)["graph.json"])
    nodes, edges = graph["nodes"], graph["edges"]
    assert 1 <= len(nodes) <= 6000 and [x["id"] for x in nodes] == list(range(len(nodes)))
    assert [(e["a"], e["b"]) for e in edges] == sorted(set((e["a"], e["b"]) for e in edges))
    assert all(0 <= e["a"] < e["b"] < len(nodes) and e["length_m"] > 0 and
               e["dir"] == ("a→b" if nodes[e["a"]]["bed_m"] >= nodes[e["b"]]["bed_m"] else "b→a")
               for e in edges)


def test_direction_has_no_strict_elevation_ascent():
    graph = json.loads(_assets(REPO)["graph.json"])
    nodes = graph["nodes"]
    assert all(nodes[e["a"]]["bed_m"] >= nodes[e["b"]]["bed_m"] if e["dir"] == "a→b"
               else nodes[e["b"]]["bed_m"] >= nodes[e["a"]]["bed_m"] for e in graph["edges"])


def test_production_grid_dimensions():
    meta = json.loads(_assets(REPO)["meta.json"])
    assert (meta["width"], meta["height"]) == (679, 475)
    assert (meta["west_m"], meta["north_m"]) == (148770, 3118680)
    assert (meta["west_m"] + 990 * meta["width"], meta["north_m"] - 990 * meta["height"]) == (820980, 2648430)
    assert all(len(_assets(REPO)[name]) == 2 * 679 * 475
               for name in ("node_id.bin", "exposure.bin"))
    assert all(len(_assets(REPO)[f"cdf_{stage}.bin"]) == 679 * 475 for stage in CDF_THRESHOLDS)


def v1_rain_area_km2(root: Path, stage_m: float) -> float:
    """Frozen v1 oracle from baanh_pipeline.inundation.run (domain, wet_raw,
    _component_area_filter, _row_area). Deliberately uses unquantized HAND <= stage.
    """
    from baanh_pipeline.geo import row_cell_areas_km2
    from baanh_pipeline.inundation import _component_area_filter, _row_area
    work = root / "pipeline/work"
    with rasterio.open(work / "hand-90m.tif") as ds:
        hand = ds.read(1)
        areas = row_cell_areas_km2(ds.transform, ds.height, ds.width, "EPSG:32646")
        nodata = ds.nodata
    with rasterio.open(work / "aoi-v2-core-90m.tif") as ds:
        core = ds.read(1) > 0
    with rasterio.open(work / "channel-distance-90m.tif") as ds:
        distance = ds.read(1)
    domain = core & (hand != nodata)
    wet_raw = domain & (hand <= stage_m)
    wet, _ = _component_area_filter(wet_raw, distance,
                                    np.broadcast_to(areas, hand.shape),
                                    float(areas.mean()), 9, True, 90)
    return _row_area(areas, wet)


def require_native_rasters(*names: str) -> None:
    missing = [name for name in names if not (REPO / "pipeline/work" / name).is_file()]
    if missing:
        pytest.skip("Native-resolution audit requires generated pipeline/work rasters: " + ", ".join(missing))


def test_v1_core_filter_decomposition():
    """Like-for-like domain/filter diagnostics at S=8 m, not an assertion that
    a 990 m majority-wet CDF block represents the v1 90 m wet mask to 2%.
    Interpolate CDF(8 m), then expand blocks with >50% wet share to fine
    pixels; BOTH sides intersect the same AOI core and undergo the same v1
    channel-connectivity and >=9-pixel filter.
    Report (a) each area on that core before filtering and (b) area each filter
    removes. The remaining discrepancy is HAND quantile/coarsening, not domain
    selection or small-component filtering; a 2% gate is not like-for-like at
    different resolutions without a specified transfer operator.
    """
    from baanh_pipeline.geo import row_cell_areas_km2
    from baanh_pipeline.inundation import _component_area_filter, _row_area
    require_native_rasters("hand-90m.tif", "aoi-v2-core-90m.tif", "channel-distance-90m.tif")
    work = REPO / "pipeline/work"
    with rasterio.open(work / "hand-90m.tif") as ds:
        fine = ds.read(1)
        nodata = ds.nodata
        areas = row_cell_areas_km2(ds.transform, ds.height, ds.width, "EPSG:32646")
    with rasterio.open(work / "aoi-v2-core-90m.tif") as ds:
        core = ds.read(1) > 0
    with rasterio.open(work / "channel-distance-90m.tif") as ds:
        distance = ds.read(1)
    domain = core & (fine != nodata)
    native_raw = domain & (fine <= 8.0)  # baanh_pipeline.inundation.run
    meta = json.loads(_assets(REPO)["meta.json"])
    coarse = (_interp_cdf(REPO, 8.0, meta) > 0.5).reshape(meta["height"], meta["width"])
    expanded = np.repeat(np.repeat(coarse, 11, axis=0), 11, axis=1)
    coarse_raw = domain & expanded[:fine.shape[0], :fine.shape[1]]
    native_core = _row_area(areas, native_raw)
    coarse_core = _row_area(areas, coarse_raw)
    area_grid = np.broadcast_to(areas, fine.shape)
    native_wet, _ = _component_area_filter(native_raw, distance, area_grid, float(areas.mean()), 9, True, 90)
    coarse_wet, _ = _component_area_filter(coarse_raw, distance, area_grid, float(areas.mean()), 9, True, 90)
    v1_area = _row_area(areas, native_wet)
    coarse_area = _row_area(areas, coarse_wet)
    assert v1_area == pytest.approx(v1_rain_area_km2(REPO, 8.0))
    assert native_core >= v1_area > 0 and coarse_core >= coarse_area > 0
    print(f"v1_core_km2={native_core:.4f} coarse_core_km2={coarse_core:.4f} "
          f"v1_filter_removed_km2={native_core - v1_area:.4f} "
          f"coarse_filter_removed_km2={coarse_core - coarse_area:.4f} "
          f"v1_filtered_km2={v1_area:.4f} coarse_filtered_km2={coarse_area:.4f}")


def test_resolution_rain_90m_vs_990m():
    """Compare native strict HAND wet area to the exported CDF interpolation."""
    require_native_rasters("hand-90m.tif")
    with rasterio.open(REPO / "pipeline/work/hand-90m.tif") as ds:
        native = ds.read(1, masked=True)
    valid_native = ~np.ma.getmaskarray(native)
    meta = json.loads(_assets(REPO)["meta.json"])
    for stage in (2, 3, 4, 5, 6):
        fine = int(np.count_nonzero(valid_native & (np.asarray(native) < stage))) * 0.0081
        cdf_area = float(_interp_cdf(REPO, stage, meta).sum()) * 0.9801
        relative_error = abs(cdf_area - fine) / fine
        print(f"stage_m={stage} fine_km2={fine:.4f} "
              f"cdf_km2={cdf_area:.4f} relative_error={relative_error:.4%}")
        assert fine > 0 and relative_error <= 0.08
