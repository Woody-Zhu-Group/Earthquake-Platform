"""User-supplied earthquake catalogue (CSV) -> the same columns as ``usgs`` / ``jma`` (time = naive UTC).

Accepted headers (case-insensitive): time | datetime | origin_time | date | timestamp,  latitude | lat,
longitude | lon | lng,  mag | magnitude,  optional depth | depth_km,  optional id.
Times may be ISO-8601 (UTC assumed unless an offset is given) or epoch seconds / milliseconds.
"""
from __future__ import annotations

import io
from pathlib import Path

import numpy as np
import pandas as pd

COLUMNS = ["id", "title", "lon", "lat", "depth", "mag", "time", "place"]
ALIASES = {
    "time": ("time", "datetime", "date_time", "origin_time", "origintime", "origin time", "timestamp", "utc", "date"),
    "lat": ("latitude", "lat"),
    "lon": ("longitude", "lon", "lng", "long"),
    "mag": ("magnitude", "mag", "mw", "ml"),
    "depth": ("depth", "depth_km", "depth (km)"),
    "id": ("id", "event_id", "eventid"),
}
REQUIRED = ("time", "lat", "lon", "mag")


class CatalogError(ValueError):
    pass


def _find(columns, field):
    lowered = {str(c).strip().lower(): c for c in columns}
    for alias in ALIASES[field]:
        if alias in lowered:
            return lowered[alias]
    return None


def _parse_time(col: pd.Series) -> pd.Series:
    if pd.api.types.is_numeric_dtype(col):
        v = col.astype(float)
        unit = "ms" if v.abs().median() > 1e11 else "s"
        return pd.to_datetime(v, unit=unit, errors="coerce")
    return pd.to_datetime(col, utc=True, errors="coerce", format="mixed").dt.tz_convert(None)


def parse_catalog_csv(source) -> pd.DataFrame:
    """``source``: path, bytes or text. Rows that cannot be parsed are dropped (count in ``df.attrs['skipped']``)."""
    if isinstance(source, Path) or (isinstance(source, str) and "\n" not in source and Path(source).exists()):
        source = Path(source).read_bytes()
    text = source.decode("utf-8-sig", "replace") if isinstance(source, (bytes, bytearray)) else str(source)
    try:
        raw = pd.read_csv(io.StringIO(text), sep=None, engine="python")
    except Exception as exc:  # noqa: BLE001 - pandas raises several types for malformed input
        raise CatalogError(f"Could not read the catalogue as CSV: {exc}") from exc
    cols = {f: _find(raw.columns, f) for f in ALIASES}
    missing = [f for f in REQUIRED if cols[f] is None]
    if missing:
        raise CatalogError(f"Missing column(s): {', '.join(missing)}. Found: {', '.join(map(str, raw.columns))}. "
                           f"Accepted names: " + "; ".join(f"{f} = {'/'.join(ALIASES[f])}" for f in REQUIRED))
    df = pd.DataFrame({
        "time": _parse_time(raw[cols["time"]]),
        "lat": pd.to_numeric(raw[cols["lat"]], errors="coerce"),
        "lon": pd.to_numeric(raw[cols["lon"]], errors="coerce"),
        "mag": pd.to_numeric(raw[cols["mag"]], errors="coerce"),
        "depth": pd.to_numeric(raw[cols["depth"]], errors="coerce") if cols["depth"] else np.nan,
    })
    df["lon"] = np.where(df["lon"] > 180, df["lon"] - 360, df["lon"])
    ok = df[["time", "lat", "lon", "mag"]].notna().all(axis=1) & df["lat"].between(-90, 90) & df["lon"].between(-180, 180)
    skipped = int((~ok).sum())
    df = df[ok].copy()
    if df.empty:
        raise CatalogError("No usable rows: check the time, latitude, longitude and magnitude columns.")
    df["id"] = raw.loc[df.index, cols["id"]].astype(str).to_numpy() if cols["id"] else [f"csv{i}" for i in range(len(df))]
    df["title"], df["place"] = "CSV", "uploaded catalogue"
    df = df[COLUMNS].sort_values("time", kind="stable").reset_index(drop=True)
    df.attrs["skipped"] = skipped
    return df
