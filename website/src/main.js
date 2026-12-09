import { fetchTectonicPlates, getCapabilities, getJson, loadRegionConfig, runCatalogOnServer } from "./api.js";
import { catalogDoc, parseCatalogCsv } from "./catalog.js";
import { KERNELS } from "./kernel.js";
import { RegionResult } from "./results.js";
import { WorldMap } from "./worldmap.js";
import { clamp, scrollCursor, wheelToFraction } from "./timeline.js";
import { DAY_MS, fmtDateTime } from "./util.js";

const $ = (id) => document.getElementById(id);
const PLAY_SECONDS = 30; // one full pass at 1x

// results are loaded lazily: `index` knows which regions have output, `results` holds only what was clicked or uploaded
const state = { world: null, regions: [], index: new Map(), results: new Map(), uploads: new Map(), selected: null, loading: null,
  canRun: false, cursor: 0, range: { t0: 0, t1: 1 }, playing: false, lastFrame: 0, raf: 0, pending: false };

function status(msg, kind = "info") {
  const el = $("status-msg");
  el.className = msg ? `status-msg ${kind}` : "status-msg";
  el.textContent = msg;
}

// ---- settings from the sidebar ---------------------------------------------
function settings() {
  return {
    windowMs: Number($("window-slider").value) * DAY_MS,
    events: { kernel: $("ev-kernel").value, bwKm: Number($("ev-bw").value), sat: Number($("ev-sat").value) },
    zones: { kernel: $("zn-kernel").value, bwKm: Number($("zn-bw").value), sat: Number($("zn-sat").value) },
    eventWeight: $("ev-weight").value,
    showEvents: $("show-events").checked, showZones: $("show-zones").checked, showBaseline: $("show-baseline").checked,
    showMarkers: $("show-markers").checked, showZonePoints: $("show-zonepts").checked,
    minMag: Number($("min-mag").value), zoneStyle: $("zone-style").value, contourLevels: Number($("contour-levels").value) || 14,
  };
}

const selectedResult = () => (state.selected ? state.results.get(state.selected) ?? null : null);

function renderAll() {
  state.pending = false;
  if (!state.world) return;
  const S = settings(), result = selectedResult();
  const start = Math.max(state.range.t0, state.cursor - S.windowMs);       // the window never hangs off the start of the data
  const events = result ? result.eventsIn(start - 1, state.cursor).filter((e) => e.mag >= S.minMag) : [];
  state.world.render(state.cursor, { S, range: state.range, events, result, index: state.index, results: state.results,
    loading: state.loading, canRun: state.canRun });
  if (result) {
    $("time-display").innerHTML = `<span><b>Window:</b> ${fmtDateTime(start)}</span><br><span><b>to</b> ${fmtDateTime(state.cursor)}</span>`;
    const span = state.range.t1 - state.range.t0;
    $("time-slider").value = span > 0 ? Math.round(((state.cursor - state.range.t0) / span) * 10000) : 10000;
  }
}

function scheduleRender() {
  if (state.pending) return;
  state.pending = true;
  requestAnimationFrame(renderAll);
}

// ---- time model: the time axis is the selected region's own monitoring period -------------
function setRange(result) {
  state.range = { t0: result.t0, t1: result.t1 };
  state.cursor = result.t1;
  const slider = $("window-slider"), spanDays = Math.max(1, Math.round((result.t1 - result.t0) / DAY_MS));
  slider.max = String(spanDays);
  slider.value = String(Math.min(Number(slider.value) || 30, spanDays));
  $("window-val").textContent = `${slider.value} days`;
}

function setCursor(ms) {
  state.cursor = clamp(ms, state.range.t0, state.range.t1);
  scheduleRender();
}

function setWindow(ms) {
  const slider = $("window-slider");
  slider.value = String(clamp(Math.round(ms / DAY_MS), 1, Number(slider.max) || 180));
  $("window-val").textContent = `${slider.value} days`;
  scheduleRender();
}

function scrollBy(fraction) { setCursor(scrollCursor(state.cursor, fraction, state.range.t0, state.range.t1)); }

function onWheel(ev, where) {
  if (!state.selected) return;
  if (where === "map" && !(ev.shiftKey || $("wheel-map").checked)) return;   // plain wheel on a map keeps zooming it
  ev.preventDefault();
  ev.stopPropagation();
  stopPlayback();
  scrollBy(wheelToFraction(ev));
}

// ---- playback ---------------------------------------------------------------
function frame(now) {
  if (!state.playing) return;
  const dt = now - state.lastFrame;
  state.lastFrame = now;
  const span = state.range.t1 - state.range.t0;
  const next = state.cursor + (span / (PLAY_SECONDS * 1000)) * dt * Number($("speed").value);
  if (next >= state.range.t1) { setCursor(state.range.t1); stopPlayback(); return; }
  setCursor(next);
  state.raf = requestAnimationFrame(frame);
}

function startPlayback() {
  if (state.playing || !selectedResult()) return;
  if (state.cursor >= state.range.t1) state.cursor = state.range.t0;
  state.playing = true;
  state.lastFrame = performance.now();
  $("play-btn").textContent = "⏸ Pause";
  state.raf = requestAnimationFrame(frame);
}

function stopPlayback() {
  state.playing = false;
  cancelAnimationFrame(state.raf);
  $("play-btn").textContent = "▶ Play";
}

// ---- data: lazy per-region loading + uploads --------------------------------
/** Attach a result document; a region the map does not know yet (an upload or another region's file) gets its own box. */
function attachResult(doc, source) {
  const result = new RegionResult(doc);
  const { id, name, bbox, catalog } = result.doc.region;
  if (!state.regions.some((r) => r.id === id)) {
    if (!Array.isArray(bbox) || bbox.length !== 4) throw new Error(`${source}: the result has no bbox, so it cannot be placed on the map`);
    const region = { id, name: name || id, bbox, catalog: catalog || "custom" };
    state.regions.push(region);
    state.world?.addRegion(region);
  }
  state.results.set(id, result);
  const t = result.doc.time;
  state.index.set(id, { id, name: name || id, status: "ok", monitor_start: new Date(t.monitor_start_ms).toISOString(),
    monitor_end: new Date(t.monitor_end_ms).toISOString(), peak_stat: result.catalogOnly ? null : result.maxStat });
  return result;
}

async function loadRegion(id) {
  const entry = state.index.get(id);
  if (!entry || entry.status !== "ok") return;
  state.loading = id;
  scheduleRender();
  try { attachResult(await getJson(`./data/${entry.file}`), entry.file); status(""); }
  catch (err) { status(`${entry.file}: ${err.message}`, "error"); }
  finally { state.loading = null; }
}

async function loadIndex() {
  let index;
  try { index = await getJson("./data/index.json"); } catch { return 0; }   // no data folder published: fine
  for (const e of index.regions ?? []) {
    state.index.set(e.id, e);
    if (e.status === "error") status(`${e.name}: ${e.error}`, "warn");
  }
  return state.index.size;
}

async function loadFiles(files) {
  const problems = []; let last = null;
  for (const file of files) {
    try {
      const text = await file.text();
      if (/\.csv$/i.test(file.name) || (!/\.json$/i.test(file.name) && !/^\s*[{[]/.test(text))) {
        const name = file.name.replace(/\.[^.]+$/, "");
        const parsed = parseCatalogCsv(text);
        const result = attachResult(catalogDoc(name, parsed), file.name);
        state.uploads.set(result.doc.region.id, { csv: text, name });
        last = result.doc.region.id;
        if (parsed.skipped) problems.push(`${file.name}: ${parsed.skipped} rows skipped (bad time, position or magnitude)`);
      } else {
        const doc = JSON.parse(text);
        if (Array.isArray(doc.regions) && !doc.events) continue;                 // an index.json: nothing to attach
        last = attachResult(doc, file.name).doc.region.id;
      }
    } catch (err) { problems.push(`${file.name}: ${err.message}`); }
  }
  problems.length ? status(problems.join("\n"), "warn") : status("");
  if (last) await selectRegion(last);
  else scheduleRender();
}

async function runUpload(id) {
  const up = state.uploads.get(id);
  if (!up) { status("Run the detector from the command line for this region (see the chip below the map).", "warn"); return; }
  const payload = { csv: up.csv, name: up.name };
  const days = Number($("run-monitor-days").value);
  if (days > 0) payload.monitorDays = days;
  state.world.setNotice("Running the CUSUM detector on your catalogue. This can take several minutes…");
  try {
    const doc = await runCatalogOnServer(payload, (t) => state.world.setNotice(t));
    attachResult(doc, "run result");
    status("");
    await selectRegion(doc.region.id, true);
  } catch (err) {
    state.world.setNotice("");
    status(`Run failed: ${err.message}`, "error");
  }
}

// ---- region selection --------------------------------------------------------
async function selectRegion(id, force = false) {
  stopPlayback();
  state.selected = id;
  state.world.select(id, state.results.get(id) ?? null);
  state.world.setNotice("");
  if (!id) { scheduleRender(); return; }
  if (!state.results.has(id)) await loadRegion(id);          // events and detector output are fetched on click, not up front
  if (state.selected !== id) return;                          // the user already moved on
  const result = state.results.get(id);
  const region = state.regions.find((r) => r.id === id);
  if (result) {
    setRange(result);
    if (result.doc.frame || force) state.world.select(id, result);
    state.world.setNotice(result.standin ? "Stand-in scorer output (test fixture): not the score-matching model."
      : result.catalogOnly ? "Your catalogue: events only. The CUSUM detector has not been run on it yet." : "");
  } else {
    state.world.setNotice(`No detector results for ${region.name} yet.`);
  }
  scheduleRender();
}

// ---- wiring -----------------------------------------------------------------
function bindControls() {
  for (const id of ["ev-kernel", "zn-kernel"]) {
    $(id).innerHTML = Object.entries(KERNELS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join("");
  }
  $("zn-kernel").value = "gaussian";
  const label = (id, valId, fmt) => $(id).addEventListener("input", () => { $(valId).textContent = fmt($(id).value); });
  label("window-slider", "window-val", (v) => `${v} days`);
  label("ev-bw", "ev-bw-val", (v) => `${v} km`);
  label("zn-bw", "zn-bw-val", (v) => `${v} km`);
  label("ev-sat", "ev-sat-val", (v) => v);
  label("zn-sat", "zn-sat-val", (v) => v);
  label("contour-levels", "contour-levels-val", (v) => `${v} levels`);
  label("min-mag", "min-mag-val", (v) => (Number(v) > 0 ? `M ≥ ${Number(v).toFixed(1)}` : "all"));
  for (const id of ["window-slider", "ev-kernel", "ev-bw", "ev-sat", "ev-weight", "zn-kernel", "zn-bw", "zn-sat", "contour-levels",
    "min-mag", "zone-style", "show-events", "show-zones", "show-baseline", "show-markers", "show-zonepts"]) {
    $(id).addEventListener("input", scheduleRender);
    $(id).addEventListener("change", scheduleRender);
  }
  $("show-tectonic").addEventListener("change", (e) => { state.world?.setTectonic(e.target.checked); });

  $("play-btn").addEventListener("click", () => (state.playing ? stopPlayback() : startPlayback()));
  const step = () => (state.range.t1 - state.range.t0) / 200;
  $("step-prev").addEventListener("click", () => { stopPlayback(); setCursor(state.cursor - step()); });
  $("step-next").addEventListener("click", () => { stopPlayback(); setCursor(state.cursor + step()); });
  $("time-slider").addEventListener("input", (e) => {
    stopPlayback();
    setCursor(state.range.t0 + (Number(e.target.value) / 10000) * (state.range.t1 - state.range.t0));
  });
  $("results-file").addEventListener("change", (e) => loadFiles([...e.target.files]));

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.selected) { selectRegion(null); ev.preventDefault(); return; }
    const t = ev.target;
    if (t instanceof HTMLInputElement && t.type !== "checkbox" || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return;
    if (!state.selected) return;
    const big = ev.shiftKey ? 10 : 1;
    if (ev.key === "ArrowRight") { stopPlayback(); setCursor(state.cursor + big * step()); }
    else if (ev.key === "ArrowLeft") { stopPlayback(); setCursor(state.cursor - big * step()); }
    else if (ev.key === "Home") { stopPlayback(); setCursor(state.range.t0); }
    else if (ev.key === "End") { stopPlayback(); setCursor(state.range.t1); }
    else if (ev.key === " ") { state.playing ? stopPlayback() : startPlayback(); }
    else return;
    ev.preventDefault();
  });
  window.addEventListener("resize", () => state.world?.invalidate());
}

async function init() {
  bindControls();
  try { state.regions = await loadRegionConfig(); }
  catch (err) { status(`Could not load regions.json: ${err.message}`, "error"); return; }

  state.world = new WorldMap({
    regions: state.regions,
    els: { map: $("map"), info: $("info"), strip: $("strip"), notice: $("notice"), back: $("back-btn"), playbar: $("playbar") },
    onSelect: (id) => selectRegion(id), onRun: runUpload, onWheel,
    onScrub: (ms) => { stopPlayback(); setCursor(ms); }, onWindow: (ms) => setWindow(ms),
  });
  state.world.select(null);
  fetchTectonicPlates().then((d) => { state.world.setTectonicData(d); state.world.setTectonic($("show-tectonic").checked); }).catch(() => {});
  getCapabilities().then((c) => { state.canRun = Boolean(c?.run); $("run-opts").style.display = state.canRun ? "block" : "none"; scheduleRender(); });

  const n = await loadIndex();
  if (!n) status("No detector results found in ./data/. Upload a result file or a catalogue (Your data) to use the CUSUM view.", "warn");
  renderAll();
  setTimeout(() => state.world.invalidate(), 100);
}

init();
