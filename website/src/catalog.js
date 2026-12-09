// User catalogue upload (CSV) -> a catalogue-only result document the map can show.
// Mirrors services/data_query/csv_catalog.py so what the browser shows is what the Python run will use.
import { DAY_MS } from "./util.js";

const ALIASES = {
  time: ["time", "datetime", "date_time", "origin_time", "origintime", "origin time", "timestamp", "utc", "date"],
  lat: ["latitude", "lat"],
  lon: ["longitude", "lon", "lng", "long"],
  mag: ["magnitude", "mag", "mw", "ml"],
};

export const slugify = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "catalog";

/** Split one CSV line; handles quotes and "" escapes. */
function splitLine(line, sep) {
  const out = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true;
    else if (c === sep) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export function parseTime(v) {
  const s = String(v ?? "").trim();
  if (!s) return NaN;
  if (/^-?\d+(\.\d+)?$/.test(s)) { const n = Number(s); return Math.abs(n) > 1e11 ? n : n * 1000; }   // epoch ms or s
  const iso = s.replace(" ", "T");
  const hasZone = /(Z|[+-]\d\d:?\d\d)$/i.test(iso);
  return Date.parse(hasZone ? iso : `${iso}Z`);                                                    // no offset = UTC
}

/** @returns {{events:{timeMs,lon,lat,mag}[], skipped:number, bbox:number[], t0:number, t1:number}} */
export function parseCatalogCsv(text) {
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error("The file needs a header row and at least one event");
  const sep = [",", ";", "\t"].map((c) => [c, lines[0].split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
  const header = splitLine(lines[0], sep).map((h) => h.toLowerCase());
  const col = Object.fromEntries(Object.entries(ALIASES).map(([f, names]) => [f, header.findIndex((h) => names.includes(h))]));
  const missing = Object.keys(ALIASES).filter((f) => col[f] < 0);
  if (missing.length) throw new Error(`Missing column(s): ${missing.join(", ")}. Found: ${header.join(", ")}. Accepted: ${Object.entries(ALIASES).map(([f, n]) => `${f} = ${n.join("/")}`).join("; ")}`);
  const events = []; let skipped = 0;
  for (const line of lines.slice(1)) {
    const c = splitLine(line, sep);
    const timeMs = parseTime(c[col.time]), lat = Number(c[col.lat]), mag = Number(c[col.mag]);
    let lon = Number(c[col.lon]);
    if (lon > 180) lon -= 360;
    if (![timeMs, lat, lon, mag].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || c[col.lat] === "" || c[col.lon] === "" || c[col.mag] === "") { skipped++; continue; }
    events.push({ timeMs, lon, lat, mag });
  }
  if (!events.length) throw new Error("No usable rows: check the time, latitude, longitude and magnitude columns");
  events.sort((a, b) => a.timeMs - b.timeMs);
  const lons = events.map((e) => e.lon), lats = events.map((e) => e.lat);
  const [w, e, s, n] = [Math.min(...lons), Math.max(...lons), Math.min(...lats), Math.max(...lats)];
  const pad = Math.max(0.25, 0.05 * Math.max(e - w, n - s));
  return { events, skipped, bbox: [Math.max(-180, w - pad), Math.max(-90, s - pad), Math.min(180, e + pad), Math.min(90, n + pad)],
           t0: events[0].timeMs, t1: events[events.length - 1].timeMs };
}

/** A version-2 result document without detector output (meta.catalog_only), so the usual map and timeline work on it. */
export function catalogDoc(name, parsed) {
  return {
    version: 2,
    region: { id: `custom-${slugify(name)}`, name, bbox: parsed.bbox, catalog: "csv" },
    meta: { catalog_only: true, min_mag: Math.min(...parsed.events.map((e) => e.mag)), n_baseline: 0, n_monitor: parsed.events.length,
            note: "Uploaded catalogue: no detector output yet." },
    time: { baseline_start_ms: parsed.t0, monitor_start_ms: parsed.t0, monitor_end_ms: Math.max(parsed.t1, parsed.t0 + DAY_MS) },
    tt_ms: [], tau_ms: [], stat: [], zone_points: [], zone_index: [], baseline_points: [],
    event_columns: ["time_ms", "lon", "lat", "mag", "measure"],
    events: parsed.events.map((e) => [e.timeMs, e.lon, e.lat, e.mag, null]),
  };
}
