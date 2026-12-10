"""Deterministic offline flood-screening assets. No network or v1 pipeline writes."""
from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
import hashlib
import heapq
import json
import math
import os
from pathlib import Path
import shutil
import sys
import tempfile

import numpy as np
import rasterio
from rasterio.errors import RasterioError
from rasterio.warp import Resampling, reproject, transform, transform_bounds
from rasterio.transform import Affine


class InputError(Exception):
    code = "INPUT"
    message = "missing or invalid simulation input"


class BudgetError(Exception):
    code = "BUDGET"
    message = "simulation payload exceeds 8000000 bytes"


class ExportIOError(Exception):
    code = "IO"
    message = "could not read or publish simulation files"


@dataclass(frozen=True)
class ExportSummary:
    cells: int
    nodes: int
    edges: int
    bytes: int


CDF_THRESHOLDS = (1, 2, 3, 4, 6, 10)
FILES = (*(f"cdf_{stage}.bin" for stage in CDF_THRESHOLDS),
         "node_id.bin", "exposure.bin", "graph.json", "meta.json")
CRS = "EPSG:32646"
BLOCK = 11
CELL = 990
CAP = 6000


def _json(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")


def _digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def _source_paths(root, population):
    fixed = [root / "pipeline/work" / (name + "-90m.tif") for name in
             ("hand", "channels", "nearest-channel-elevation")]
    if population:
        paths = [path if path.is_absolute() else root / path for path in population]
    else:
        cache = root / "pipeline/cache/worldpop"
        paths = [p for p in cache.rglob("*") if p.is_file() and p.suffix.lower() in (".tif", ".tiff")]
    resolved = [p.resolve() for p in paths]
    if not resolved or len(set(resolved)) != len(resolved):
        raise InputError()
    for p in resolved:
        if not p.is_relative_to(root) or not p.is_file():
            raise InputError()
    resolved.sort(key=lambda p: p.relative_to(root).as_posix())
    for p in fixed:
        if not p.is_file():
            raise InputError()
    return fixed, resolved


def _north_up(ds):
    t = ds.transform
    return (ds.count == 1 and ds.crs is not None and t.a > 0 and t.e < 0
            and t.b == t.d == 0 and ds.width > 0 and ds.height > 0)


def _read_fine(fixed):
    try:
        with rasterio.open(fixed[0]) as h, rasterio.open(fixed[1]) as c, rasterio.open(fixed[2]) as b:
            if not all(_north_up(x) and str(x.crs) == CRS and x.transform == h.transform
                       and x.shape == h.shape and x.transform.a == 90 and x.transform.e == -90
                       for x in (h, c, b)):
                raise InputError()
            if h.nodata is None or b.nodata is None:
                raise InputError()
            hand = h.read(1, masked=True)
            channel = c.read(1)
            bed = b.read(1, masked=True)
            if np.any((channel != 0) & (channel != 1)) or not np.any(channel):
                raise InputError()
            if np.any(~np.isfinite(hand.compressed())) or np.any(hand.compressed() < 0):
                raise InputError()
            samples = bed.ravel()[np.flatnonzero(channel.ravel())]
            if np.ma.getmaskarray(samples).any() or not np.isfinite(samples).all():
                raise InputError()
            return hand, channel.astype(bool), bed, h.transform
    except (RasterioError, ValueError) as exc:
        raise InputError() from exc


def _hand_cdfs(hand):
    """Return minimum valid HAND and strict empirical CDFs on the same blocks."""
    h, w = hand.shape
    height, width = (h + BLOCK - 1) // BLOCK, (w + BLOCK - 1) // BLOCK
    minimum_grid = np.full((height, width), 65535, dtype="<u2")
    cdfs = {threshold: np.full((height, width), 255, dtype=np.uint8)
            for threshold in CDF_THRESHOLDS}
    for r in range(height):
        part = hand[r * BLOCK:min(h, (r + 1) * BLOCK)]
        values = np.full((BLOCK, width * BLOCK), np.inf, np.float64)
        valid = ~np.ma.getmaskarray(part)
        values[:len(part), :w] = np.where(valid, np.asarray(part, dtype=np.float64), np.inf)
        windows = values.reshape(BLOCK, width, BLOCK).transpose(1, 0, 2).reshape(width, BLOCK * BLOCK)
        counts = np.isfinite(windows).sum(axis=1)
        good = np.flatnonzero(counts >= 30)
        if len(good):
            ordered = np.sort(windows[good], axis=1)
            minimum = ordered[:, 0]
            minimum_grid[r, good] = np.minimum(65534, np.floor(10 * np.clip(minimum, 0, 6553.5))).astype("<u2")
            for threshold, grid in cdfs.items():
                below = (ordered < threshold).sum(axis=1)
                grid[r, good] = np.minimum(100, np.rint(100.0 * below / counts[good])).astype(np.uint8)
    return minimum_grid, cdfs


def _hand_grid(hand):
    """Compatibility accessor for the minimum encoding."""
    return _hand_cdfs(hand)[0]


def _cdf_grids(hand):
    """Empirical CDF grids only; the internal minimum is never published."""
    return _hand_cdfs(hand)[1]


def _raw_graph(channel):
    h, w = channel.shape
    raw = np.flatnonzero(channel.ravel()).astype(np.int32)
    indices = np.full(h * w, -1, dtype=np.int32)
    indices[raw] = np.arange(len(raw), dtype=np.int32)
    pieces = []
    for dr, dc, mm in ((0, 1, 90000), (1, 0, 90000), (1, 1, 127279), (1, -1, 127279)):
        r0, r1 = max(0, -dr), min(h, h - dr)
        c0, c1 = max(0, -dc), min(w, w - dc)
        a = channel[r0:r1, c0:c1]
        b = channel[r0 + dr:r1 + dr, c0 + dc:c1 + dc]
        allowed = a & b
        if dr and dc:
            allowed &= ~(channel[r0 + dr:r1 + dr, c0:c1] |
                         channel[r0:r1, c0 + dc:c1 + dc])
        rr, cc = np.nonzero(allowed)
        start = (rr + r0) * w + cc + c0
        end = start + dr * w + dc
        pieces.append((indices[start], indices[end], np.full(len(start), mm, np.int32)))
    u = np.concatenate([p[0] for p in pieces])
    v = np.concatenate([p[1] for p in pieces])
    weight = np.concatenate([p[2] for p in pieces])
    source = np.concatenate((u, v))
    target = np.concatenate((v, u))
    weights = np.tile(weight, 2)
    order = np.argsort(source, kind="stable")
    start = np.empty(len(raw) + 1, np.int64)
    start[0] = 0
    np.cumsum(np.bincount(source, minlength=len(raw)), out=start[1:])
    return raw, u, v, weight, start, target[order], weights[order]


def _components(n, u, v, raw):
    parent = np.arange(n, dtype=np.int32)
    size = np.ones(n, dtype=np.int32)
    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = int(parent[i])
        return i
    for a, b in zip(u, v):
        ra, rb = find(int(a)), find(int(b))
        if ra != rb:
            if size[ra] < size[rb]:
                ra, rb = rb, ra
            parent[rb] = ra
            size[ra] += size[rb]
    roots = np.array([find(i) for i in range(n)], dtype=np.int32)
    unique, labels = np.unique(roots, return_inverse=True)
    counts = np.bincount(labels)
    minimum = np.full(len(unique), np.iinfo(np.int32).max, dtype=np.int32)
    np.minimum.at(minimum, labels, raw)
    ranked = np.lexsort((minimum, -counts))[:CAP]
    retained = np.isin(labels, ranked)
    seeds = np.array([np.flatnonzero(raw == minimum[k])[0] for k in ranked], dtype=np.int32)
    return retained, seeds


def _cover(seeds, radius, retained, start, target, weights):
    """Mark bounded graph-distance neighborhoods without a grid-by-node matrix."""
    covered = np.zeros(len(retained), dtype=bool)
    distance = np.full(len(retained), radius + 1, dtype=np.int64)
    def mark(seed):
        heap = [(0, int(seed))]
        distance[seed] = 0
        while heap:
            d, u = heapq.heappop(heap)
            if d != distance[u] or d > radius:
                continue
            covered[u] = True
            for k in range(start[u], start[u + 1]):
                v = int(target[k])
                nd = d + int(weights[k])
                if retained[v] and nd <= radius and nd < distance[v]:
                    distance[v] = nd
                    heapq.heappush(heap, (nd, v))
    for seed in seeds:
        if not covered[seed]:
            mark(seed)
    anchors = list(map(int, seeds))
    for u in np.flatnonzero(retained):
        if not covered[u]:
            anchors.append(int(u))
            if len(anchors) > CAP:
                return None
            mark(u)
    return anchors


def _owners(anchors, retained, start, target, weights):
    n = len(retained)
    distance = np.full(n, np.iinfo(np.int64).max, np.int64)
    owner = np.full(n, -1, np.int32)
    heap = []
    for aid, u in enumerate(anchors):
        distance[u] = 0
        owner[u] = aid
        heapq.heappush(heap, (0, aid, int(u)))
    while heap:
        d, aid, u = heapq.heappop(heap)
        if d != distance[u] or aid != owner[u]:
            continue
        for k in range(start[u], start[u + 1]):
            v = int(target[k])
            if not retained[v]:
                continue
            nd = d + int(weights[k])
            if nd < distance[v] or nd == distance[v] and aid < owner[v]:
                distance[v], owner[v] = nd, aid
                heapq.heappush(heap, (nd, aid, v))
    return owner, distance


def _graph(channel, bed, fine_transform):
    raw, u, v, weights, start, target, adj_weights = _raw_graph(channel)
    retained, seeds = _components(len(raw), u, v, raw)
    radius = 2700000
    while True:
        anchors = _cover(seeds, radius, retained, start, target, adj_weights)
        if anchors is not None:
            break
        radius += 900000
    anchors = sorted(anchors, key=lambda i: int(raw[i]))
    owner, distances = _owners(anchors, retained, start, target, adj_weights)
    crossing = retained[u] & retained[v] & (owner[u] != owner[v])
    uu, vv, ww = u[crossing], v[crossing], weights[crossing]
    aa, bb = np.minimum(owner[uu], owner[vv]), np.maximum(owner[uu], owner[vv])
    length = distances[uu] + distances[vv] + ww
    order = np.lexsort((np.maximum(raw[uu], raw[vv]), np.minimum(raw[uu], raw[vv]), length, bb, aa))
    anchors_raw = raw[anchors]
    rows, cols = anchors_raw // channel.shape[1], anchors_raw % channel.shape[1]
    xx = fine_transform.c + (cols + 0.5) * 90
    yy = fine_transform.f - (rows + 0.5) * 90
    lon, lat = transform(CRS, "EPSG:4326", xx.tolist(), yy.tolist())
    elevations = np.asarray(bed)[rows, cols]
    nodes = [{"id": i, "x": round(lon[i], 7), "y": round(lat[i], 7),
              "bed_m": float(elevations[i])} for i in range(len(anchors))]
    edges = []
    last = (-1, -1)
    for i in order:
        a, b = int(aa[i]), int(bb[i])
        if (a, b) == last:
            continue
        last = a, b
        edges.append({"a": a, "b": b, "length_m": int(length[i]) / 1000,
                      "dir": "a→b" if elevations[a] >= elevations[b] else "b→a"})
    return nodes, edges, np.asarray(xx), np.asarray(yy)


def _bindings(hand_min, transform_, xx, yy):
    height, width = hand_min.shape
    result = np.full((height, width), 65535, dtype="<u2")
    rr, cc = np.nonzero(hand_min != 65535)
    for offset in range(0, len(rr), 128):
        r, c = rr[offset:offset + 128], cc[offset:offset + 128]
        x = transform_.c + (c + 0.5) * CELL
        y = transform_.f - (r + 0.5) * CELL
        distance = (x[:, None] - xx[None, :]) ** 2 + (y[:, None] - yy[None, :]) ** 2
        result[r, c] = np.argmin(distance, axis=1).astype("<u2")
    return result


def _population_grid(paths, transform_, shape):
    total = np.zeros(shape, np.float64)
    bounds = []
    lattice = None
    for path in paths:
        try:
            with rasterio.open(path) as src:
                if not _north_up(src):
                    raise InputError()
                t = src.transform
                signature = (str(src.crs), t.a, t.e, t.b, t.d)
                if lattice is None:
                    lattice = (signature, t.c, t.f)
                else:
                    base, west, north = lattice
                    if signature != base or not np.isclose((t.c - west) / t.a, round((t.c - west) / t.a), atol=1e-7) or not np.isclose((t.f - north) / t.e, round((t.f - north) / t.e), atol=1e-7):
                        raise InputError()
                box = src.bounds
                if any(min(box.right, b.right) > max(box.left, b.left) and
                       min(box.top, b.top) > max(box.bottom, b.bottom) for b in bounds):
                    raise InputError()
                bounds.append(box)
                data = src.read(1, masked=True)
                values = np.asarray(data, dtype=np.float64)
                mask = np.ma.getmaskarray(data)
                if np.any(~np.isfinite(values[~mask])) or np.any(values[~mask] < 0):
                    raise InputError()
                values[mask] = 0
                destination = np.zeros(shape, np.float64)
                reproject(values, destination, src_transform=t, src_crs=src.crs,
                          dst_transform=transform_, dst_crs=CRS, src_nodata=None,
                          dst_nodata=0, resampling=Resampling.sum, num_threads=1,
                          init_dest_nodata=True)
                total += destination
        except (RasterioError, ValueError) as exc:
            raise InputError() from exc
    rounded = np.floor(total + 0.5)
    return np.minimum(65535, rounded).astype("<u2"), int(np.count_nonzero(rounded > 65535))


def _display(west, north, width, height):
    left, bottom, right, top = transform_bounds(CRS, "EPSG:3857", west,
                                                north - height * CELL,
                                                west + width * CELL, north,
                                                densify_pts=101)
    corner_x = [left, right, right, left]
    corner_y = [top, top, bottom, bottom]
    lon, lat = transform("EPSG:3857", "EPSG:4326", corner_x, corner_y)
    corners = [[x, y] for x, y in zip(lon, lat)]
    lookup = np.empty((640, 900), dtype="<i4")
    x = left + (np.arange(900) + 0.5) * (right - left) / 900
    for row in range(640):
        y = top - (row + 0.5) * (top - bottom) / 640
        east, norths = transform("EPSG:3857", CRS, x.tolist(), [y] * 900)
        c = np.floor((np.asarray(east) - west) / CELL).astype(np.int32)
        r = np.floor((north - np.asarray(norths)) / CELL).astype(np.int32)
        lookup[row] = np.where((c >= 0) & (c < width) & (r >= 0) & (r < height),
                               r * width + c, -1)
    return {"width": 900, "height": 640, "corners": corners,
            "lookup_i32le_b64": base64.b64encode(lookup.tobytes()).decode("ascii"),
            "cdf_thresholds_m": list(CDF_THRESHOLDS)}


def _payload_size(staged):
    return sum((staged / name).stat().st_size for name in FILES)


def _publish(staged, final):
    old = staged.with_name(staged.name + "-old")
    moved = False
    try:
        if final.exists():
            final.rename(old)
            moved = True
        try:
            staged.rename(final)
        except OSError:
            if moved:
                old.rename(final)
            raise
        if moved:
            shutil.rmtree(old)
    except OSError as exc:
        raise ExportIOError() from exc


def export_sim(root: Path, population: tuple[Path, ...] = ()) -> ExportSummary:
    root = Path(root).resolve()
    try:
        fixed, populations = _source_paths(root, population)
        hand, channels, bed, fine_transform = _read_fine(fixed)
        hand_min, cdfs = _hand_cdfs(hand)
        nodes, edges, xx, yy = _graph(channels, bed, fine_transform)
        if not nodes or len(nodes) > CAP:
            raise InputError()
        coarse_transform = fine_transform @ Affine.scale(BLOCK)
        bindings = _bindings(hand_min, coarse_transform, xx, yy)
        exposure, clipped = _population_grid(populations, coarse_transform, hand_min.shape)
        height, width = hand_min.shape
        west, north = fine_transform.c, fine_transform.f
        display = _display(west, north, width, height)
        provenance = [{"path": p.relative_to(root).as_posix(), "sha256": _digest(p)}
                      for p in sorted([*fixed, *populations], key=lambda x: x.relative_to(root).as_posix())]
        parent = root / "public/data"
        parent.mkdir(parents=True, exist_ok=True)
        staged = Path(tempfile.mkdtemp(prefix=".sim-stage-", dir=parent))
        try:
            payloads = (*(cdfs[stage].tobytes() for stage in CDF_THRESHOLDS),
                        bindings.tobytes(), exposure.tobytes(), _json({"nodes": nodes, "edges": edges}))
            for name, data in zip(FILES[:-1], payloads, strict=True):
                (staged / name).write_bytes(data)
            assets = {name: {"bytes": (staged / name).stat().st_size,
                             "sha256": _digest(staged / name)} for name in FILES[:-1]}
            meta = {"schema": 1, "crs": CRS, "west_m": west, "north_m": north,
                    "cell_size_m": CELL, "width": width, "height": height,
                    "counts": {"cells": width * height, "nodes": len(nodes), "edges": len(edges),
                               "valid_hand": int(np.count_nonzero(hand_min != 65535)),
                               "bound": int(np.count_nonzero(bindings != 65535)),
                               "exposure_clipped": clipped},
                    "assets": assets, "provenance": provenance, "display": display}
            (staged / FILES[-1]).write_bytes(_json(meta))
            size = _payload_size(staged)
            if size > 8_000_000:
                raise BudgetError()
            _publish(staged, parent / "sim")
            return ExportSummary(width * height, len(nodes), len(edges), size)
        finally:
            if staged.exists():
                shutil.rmtree(staged)
    except (InputError, BudgetError, ExportIOError):
        raise
    except OSError as exc:
        raise ExportIOError() from exc


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if args in (["-h"], ["--help"]):
        print("usage: python -m pipeline.export_sim [--root PATH] [--population PATH ...]\n"
              "  --root PATH        repository root (default: current directory)\n"
              "  --population PATH  repeat for explicit population count rasters")
        return 0
    if any(x in ("-h", "--help") for x in args) or args.count("--root") > 1:
        print("USAGE: invalid arguments; use --help", file=sys.stderr)
        return 2
    class StrictParser(argparse.ArgumentParser):
        def error(self, message):
            raise ValueError(message)

    parser = StrictParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--population", type=Path, action="append", default=[])
    try:
        parsed = parser.parse_args(args)
    except ValueError:
        print("USAGE: invalid arguments; use --help", file=sys.stderr)
        return 2
    try:
        result = export_sim(parsed.root, tuple(parsed.population))
    except (InputError, BudgetError, ExportIOError) as exc:
        print(f"{exc.code}: {exc.message}", file=sys.stderr)
        return {"INPUT": 3, "BUDGET": 4, "IO": 5}[exc.code]
    except Exception:
        print("INTERNAL: unexpected exporter failure", file=sys.stderr)
        return 1
    print(_json({"status": "ok", "cells": result.cells, "nodes": result.nodes,
                 "edges": result.edges, "bytes": result.bytes}).decode().rstrip("\n"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
