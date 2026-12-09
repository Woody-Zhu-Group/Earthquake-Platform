// Network access: region config, detector result files, and a live USGS fallback for events.
export const FDSN_LIMIT = 20000;
const FDSN_URL = "https://earthquake.usgs.gov/fdsnws/event/1/query";

export async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(text.trim().slice(0, 200) || `HTTP ${response.status}`);
  }
  return response.json();
}

export async function loadRegionConfig(url = "./regions.json") {
  const cfg = await getJson(url);
  if (!Array.isArray(cfg.regions) || !cfg.regions.length) throw new Error("regions.json has no regions");
  return cfg.regions;
}

/** featureToEvent: GeoJSON feature -> flat event, or null when unusable. */
export function featureToEvent(f) {
  const c = f?.geometry?.coordinates, p = f?.properties;
  if (!Array.isArray(c) || c.length < 2 || !p || p.mag == null || p.time == null) return null;
  return { id: f.id, lon: c[0], lat: c[1], depth: c[2] ?? null, mag: Number(p.mag), timeMs: Number(p.time),
           place: p.place || "Unknown location", measure: null };
}

export const parseFeatures = (geojson) =>
  (geojson?.features ?? []).map(featureToEvent).filter(Boolean).sort((a, b) => a.timeMs - b.timeMs);

/** Live fallback when a region has no detector file: USGS events inside the region for the last `days` days. */
export async function fetchRegionEventsLive(bbox, days, minMag, now = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString().slice(0, 19);
  const [west, south, east, north] = bbox;
  const q = new URLSearchParams({
    format: "geojson", starttime: iso(now - days * 86_400_000), endtime: iso(now), minmagnitude: String(minMag),
    minlongitude: west, minlatitude: south, maxlongitude: east, maxlatitude: north,
    eventtype: "earthquake", orderby: "time-asc", limit: String(FDSN_LIMIT),
  });
  return parseFeatures(await getJson(`${FDSN_URL}?${q}`));
}

export async function fetchTectonicPlates() {
  return getJson("https://raw.githubusercontent.com/fraxen/tectonicplates/master/GeoJSON/PB2002_boundaries.json");
}

/** The optional local run service (scripts/serve_site.py). Static hosting has none: this resolves to {run:false}. */
export async function getCapabilities() {
  try { return await getJson("./api/capabilities"); } catch { return { run: false }; }
}

/** Start a detector run on an uploaded catalogue and wait for it. `onStatus(text)` gets progress updates. */
export const runConfig = { pollMs: 1500 };   // a constant so tests can poll quickly

export async function runCatalogOnServer(payload, onStatus = () => {}, { maxPolls = 4000 } = {}) {
  const res = await fetch("./api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  for (let i = 0; i < maxPolls; i++) {
    await new Promise((r) => setTimeout(r, runConfig.pollMs));
    const job = await getJson(`./api/job?id=${encodeURIComponent(body.job)}`);
    if (job.status === "done") return job.result;
    if (job.status === "error") throw new Error(job.error);
    onStatus(job.status === "queued" ? "Waiting for the detector…" : "Running the CUSUM detector…");
  }
  throw new Error("The run took too long; check the server console");
}
