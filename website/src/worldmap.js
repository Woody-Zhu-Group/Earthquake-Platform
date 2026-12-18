// The single world map. It shows only the detector regions (boxes). Clicking one zooms in and shows that region's
// events, estimated anomaly region (filled + contour lines) and CUSUM timeline. Nothing is drawn outside the regions.
import { chooseGrid, contourFractions, contourSegments, densityToRGBA, gridToLatLng, kernelDensityGrid, peakDensity, rampColor } from "./kernel.js";
import { clamp, histogram, timeToX, xToTime } from "./timeline.js";
import { DAY_MS, escapeHtml, fmtDate, fmtDateTime } from "./util.js";

const MAX_MARKERS = 800;
const NORMAL_FRACTIONS = [0.03, 0.08, 0.18, 0.35, 0.6, 0.85];   // dashed levels, as fractions of the normal rate's peak in view
const WORLD = [[-60, -180], [78, 180]];
const REGION_COLORS = ["#e879f9", "#38bdf8", "#facc15", "#4ade80", "#fb923c", "#f87171"];
const ZONE_MAX_CELLS = 520;          // finer grid for the anomaly zones than for the (secondary) event density
const sci = (v) => (v === 0 ? "0" : Math.abs(v) >= 1e4 || Math.abs(v) < 0.01 ? v.toExponential(2) : v.toFixed(2));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export class WorldMap {
  /** @param {{regions:object[], els:{map,info,strip,notice,back,playbar}, onSelect:(id)=>void, onScrub:(ms)=>void,
   *           onWindow:(ms)=>void, onRun:(id)=>void, onWheel:(e,where)=>void}} o */
  constructor({ regions, els, onSelect, onScrub, onWindow, onRun, onWheel }) {
    this.regions = regions;
    this.els = els;
    this.onSelect = onSelect;
    this.selected = null;
    this.rects = new Map();
    this.overlays = {}; this.canvases = {}; this.grids = {};
    this.lastCursor = null; this.lastCtx = null;
    this.tectonicLayer = null;

    this.map = L.map(els.map, { zoomControl: false, worldCopyJump: false, attributionControl: false, minZoom: 2,
      maxBounds: [[-85, -180], [85, 180]], maxBoundsViscosity: 1 });
    L.control.zoom({ position: "bottomright" }).addTo(this.map);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, noWrap: true }).addTo(this.map);
    this.showWorld();
    this.markers = L.layerGroup().addTo(this.map);
    this.zonePts = L.layerGroup().addTo(this.map);
    this.contours = L.layerGroup().addTo(this.map);
    regions.forEach((r) => this._addRect(r));
    this.map.on("moveend zoomend", () => this.lastCtx && this.render(this.lastCursor, this.lastCtx));

    els.back.addEventListener("click", () => onSelect(null));
    els.info.addEventListener("click", (ev) => {
      const run = ev.target?.closest?.("[data-run]");
      if (run) { onRun(run.dataset.run); return; }
      const el = ev.target?.closest?.("[data-region]");
      if (el) onSelect(el.dataset.region);
    });
    els.map.addEventListener("wheel", (ev) => onWheel(ev, "map"), { capture: true, passive: false });
    els.strip.addEventListener("wheel", (ev) => onWheel(ev, "strip"), { passive: false });
    this._bindStrip(onScrub, onWindow);
  }

  // ---- region boxes -----------------------------------------------------------------------
  _addRect(r) {
    const [w, s, e, n] = r.bbox;
    const rect = L.rectangle([[s, w], [n, e]], { weight: 2, fillOpacity: 0.03, interactive: true, bubblingMouseEvents: false });
    rect.bindTooltip?.(escapeHtml(r.name), { sticky: true });
    rect.on?.("click", () => this.onSelect(this.selected === r.id ? null : r.id));
    rect.addTo(this.map);
    this.rects.set(r.id, rect);
  }

  /** Call after pushing a new region (e.g. an uploaded catalogue) onto the shared regions array. */
  addRegion(r) { if (!this.rects.has(r.id)) this._addRect(r); }

  styleRects(available) {
    this.regions.forEach((r, i) => {
      const ok = available.has?.(r.id), on = this.selected === r.id;
      this.rects.get(r.id)?.setStyle?.({ color: ok ? REGION_COLORS[i % REGION_COLORS.length] : "#64748b", dashArray: ok ? null : "4 4",
        weight: on ? 3 : 2, fillOpacity: on ? 0 : 0.05 });
    });
  }

  _plates(data) { return L.geoJSON(data, { style: { color: "#d97706", weight: 1.5, opacity: 0.8 }, interactive: false }); }
  setTectonicData(data) { this.tectonicLayer = this._plates(data); }
  setTectonic(on) { if (!this.tectonicLayer) return; if (on) this.tectonicLayer.addTo(this.map); else this.map.removeLayer(this.tectonicLayer); }
  setNotice(text) { this.els.notice.textContent = text; this.els.notice.style.display = text ? "block" : "none"; }
  invalidate() { this.map.invalidateSize(); if (this.lastCtx) this.render(this.lastCursor, this.lastCtx); }
  showWorld() { this.map.fitBounds(WORLD); }

  /** Zoom to a region (or back out to the world when id is null). */
  select(id, result = null) {
    this.selected = id;
    this.els.back.style.display = id ? "inline-block" : "none";
    this.els.playbar.style.display = id ? "" : "none";
    this.els.strip.style.display = id ? "" : "none";
    if (!id) { this.showWorld(); return; }
    const r = this.regions.find((x) => x.id === id);
    const f = result?.doc.frame;
    const b = f ? [[f.south, f.west], [f.north, f.east]] : [[r.bbox[1], r.bbox[0]], [r.bbox[3], r.bbox[2]]];
    this.map.fitBounds(b, { padding: [16, 16] });
    setTimeout(() => this.map.invalidateSize?.(), 0);     // the strip/playbar changed the map's height
  }

  // ---- the time strip: seek, drag the window, or drag its left edge to resize it ------------
  _bindStrip(onScrub, onWindow) {
    const c = this.els.strip;
    const geom = (ev) => {
      const ctx = this.lastCtx; if (!ctx) return null;
      const r = ctx.range, w = c.clientWidth, x = ev.clientX - c.getBoundingClientRect().left;
      const now = clamp(this.lastCursor, r.t0, r.t1), startMs = Math.max(r.t0, now - ctx.S.windowMs);
      return { r, x, t: xToTime(x, w, r.t0, r.t1), xl: timeToX(startMs, w, r.t0, r.t1), xr: timeToX(now, w, r.t0, r.t1), now, span: r.t1 - r.t0 };
    };
    c.addEventListener("pointerdown", (ev) => {
      const g = geom(ev); if (!g) return;
      c.setPointerCapture?.(ev.pointerId);
      this.drag = Math.abs(g.x - g.xl) <= 7 ? { mode: "resize" } : g.x > g.xl && g.x < g.xr ? { mode: "move", offset: g.t - g.now } : { mode: "seek" };
      if (this.drag.mode === "seek") onScrub(g.t);
    });
    c.addEventListener("pointermove", (ev) => {
      const g = geom(ev); if (!g) return;
      if (!this.drag) { c.style.cursor = Math.abs(g.x - g.xl) <= 7 ? "ew-resize" : g.x > g.xl && g.x < g.xr ? "grab" : "pointer"; return; }
      if (this.drag.mode === "resize") onWindow(clamp(g.now - g.t, DAY_MS, g.span));
      else if (this.drag.mode === "move") onScrub(g.t - this.drag.offset);
      else onScrub(g.t);
    });
    const stop = () => { this.drag = null; };
    c.addEventListener("pointerup", stop);
    c.addEventListener("pointercancel", stop);
  }

  // ---- kernel layers ----------------------------------------------------------------------
  _paddedBounds() {
    const b = this.map.getBounds().pad(0.25);
    return { west: Math.max(-180, b.getWest()), east: Math.min(180, b.getEast()),
             south: Math.max(-80, b.getSouth()), north: Math.min(80, b.getNorth()) };
  }

  _clearOverlay(key) {
    delete this.grids[key];
    if (this.overlays[key]) { this.map.removeLayer(this.overlays[key]); delete this.overlays[key]; }
  }

  _overlay(key, points, k, ramp, bounds, zIndex, { fill = true, opacity = 0.75, maxCells = 300 } = {}) {
    const existing = this.overlays[key];
    delete this.grids[key];
    if (!points.length || bounds.east <= bounds.west || bounds.north <= bounds.south) { this._clearOverlay(key); return null; }
    const g = chooseGrid(bounds, k.bwKm, k.kernel, maxCells);
    const values = kernelDensityGrid({ points, bounds, nx: g.nx, ny: g.ny, bandwidthKm: g.bandwidthKm, kernel: k.kernel });
    this.grids[key] = { values, g, bounds };
    if (!fill) { if (existing) { this.map.removeLayer(existing); delete this.overlays[key]; } return g.bandwidthKm; }
    const canvas = (this.canvases[key] ||= document.createElement("canvas"));
    canvas.width = g.nx; canvas.height = g.ny;
    canvas.getContext("2d").putImageData(new ImageData(densityToRGBA(values, { ramp, bandwidthKm: g.bandwidthKm, kernel: k.kernel, saturation: k.sat, opacity }), g.nx, g.ny), 0, 0);
    const url = canvas.toDataURL();
    const lb = [[bounds.south, bounds.west], [bounds.north, bounds.east]];
    if (existing) { existing.setUrl(url); existing.setBounds(lb); }
    else this.overlays[key] = L.imageOverlay(url, lb, { interactive: false, zIndex }).addTo(this.map);
    return g.bandwidthKm;
  }

  /** Contour lines of the anomaly-zone density: `levels` evenly spaced levels, every 4th one drawn bold (like a topo map). */
  _drawContours(k, levels) {
    const z = this.grids.zones;
    if (!z) return 0;
    const full = peakDensity(k.kernel, z.g.bandwidthKm) * k.sat;
    let drawn = 0;
    contourFractions(levels).forEach((f, n) => {
      const segs = contourSegments(z.values, z.g.nx, z.g.ny, full * f)
        .map(([x0, y0, x1, y1]) => [gridToLatLng(z.bounds, z.g.nx, z.g.ny, x0, y0), gridToLatLng(z.bounds, z.g.nx, z.g.ny, x1, y1)]);
      if (!segs.length) return;
      const major = n % 4 === 0, [r, g, b] = rampColor("zones", Math.min(1, f + 0.1));
      L.polyline(segs, { color: `rgb(${r},${g},${b})`, weight: major ? 2.4 : 1, opacity: major ? 1 : 0.8, interactive: false, lineCap: "round" }).addTo(this.contours);
      drawn++;
    });
    return drawn;
  }

  /**
   * The long-term normal as dashed contour lines. It is the same at every cursor time (the cursor does not enter), so the
   * grid is cached per view/kernel and only redrawn as lines. Levels are fractions of the peak normal rate in view.
   */
  _drawNormalContours(result, k, bounds) {
    const r2 = (v) => v.toFixed(2);
    const key = [result.doc.region.id, r2(bounds.west), r2(bounds.east), r2(bounds.south), r2(bounds.north), k.kernel, k.bwKm].join("|");
    if (this._normal?.key !== key) {
      const points = result.normalRatePoints();
      if (!points.length) this._normal = { key, grid: null };
      else {
        const g = chooseGrid(bounds, k.bwKm, k.kernel, ZONE_MAX_CELLS);
        const values = kernelDensityGrid({ points, bounds, nx: g.nx, ny: g.ny, bandwidthKm: g.bandwidthKm, kernel: k.kernel });
        this._normal = { key, grid: { values, g, bounds, max: values.reduce((m, v) => (v > m ? v : m), 0) } };
      }
    }
    const z = this._normal.grid;
    if (!z || !(z.max > 0)) return null;
    NORMAL_FRACTIONS.forEach((f, n) => {
      const segs = contourSegments(z.values, z.g.nx, z.g.ny, z.max * f)
        .map(([x0, y0, x1, y1]) => [gridToLatLng(z.bounds, z.g.nx, z.g.ny, x0, y0), gridToLatLng(z.bounds, z.g.nx, z.g.ny, x1, y1)]);
      if (segs.length) L.polyline(segs, { color: "#e2e8f0", weight: 1 + n * 0.35, opacity: 0.9, dashArray: "6 5", interactive: false }).addTo(this.contours);
    });
    return { bandwidthKm: z.g.bandwidthKm, peak: z.max * 1e4 };      // events per year per 10^4 km^2
  }

  // ---- render -----------------------------------------------------------------------------
  /**
   * @param {number} cursorMs
   * @param {{S:object, range:{t0,t1}, events:object[], result:object|null, index:Map, results:Map, loading:string|null,
   *          canRun:boolean}} ctx  `events` are already filtered to the window and magnitude.
   */
  render(cursorMs, ctx) {
    this.lastCursor = cursorMs; this.lastCtx = ctx;
    const { S, range, events, result, index, results } = ctx;
    this.markers.clearLayers(); this.zonePts.clearLayers(); this.contours.clearLayers();
    const available = new Set([...results.keys(), ...[...index.values()].filter((e) => e.status === "ok").map((e) => e.id)]);
    this.styleRects(available);

    if (!this.selected || !result) {
      for (const key of ["events", "zones", "baseline"]) this._clearOverlay(key);
      this._info(ctx, null, []);
      return;
    }
    const now = clamp(cursorMs, range.t0, range.t1);
    const st = result.stateAt(now);
    const bounds = this._paddedBounds();
    const bw = [];

    // the algorithm's output is the hero layer: finer grid, fill + contour lines
    const style = S.zoneStyle || "contours";
    const bwZone = this._overlay("zones", S.showZones ? st.zone : [], S.zones, "zones", bounds, 220,
      { fill: style !== "contours", opacity: style === "both" ? 0.4 : 0.8, maxCells: ZONE_MAX_CELLS });
    const nLevels = S.showZones && style !== "fill" ? this._drawContours(S.zones, S.contourLevels ?? 14) : 0;
    if (bwZone) bw.push(`zone h≈${Math.round(bwZone)} km, ${nLevels} contours`);

    // events are context: markers by default, density only if asked for, and kept faint
    const evPts = events.map((e) => ({ lon: e.lon, lat: e.lat, w: S.eventWeight === "magnitude" ? Math.max(e.mag, 0) / 5 : 1 }));
    const bwEv = this._overlay("events", S.showEvents ? evPts : [], S.events, "events", bounds, 210, { opacity: 0.45 });
    if (bwEv) bw.push(`events h≈${Math.round(bwEv)} km`);
    if (S.showBaseline) {
      const normal = this._drawNormalContours(result, S.events, bounds);
      if (normal) bw.push(`normal h≈${Math.round(normal.bandwidthKm)} km, peak ${sci(normal.peak)} ev/yr per 10⁴ km²`);
    }

    if (S.showMarkers && events.length <= MAX_MARKERS) {
      for (const e of events) {
        const hot = e.measure != null && e.measure > 0;
        L.circleMarker([e.lat, e.lon], { radius: Math.max(2.5, e.mag * 1.4), fillColor: hot ? "#f59e0b" : "#38bdf8", fillOpacity: hot ? 0.85 : 0.45,
          color: hot ? "#7c2d12" : "#0f172a", weight: hot ? 1.5 : 0.5 })
          .bindPopup(`<div style="color:#0f172a;font-size:.85rem"><strong>M ${e.mag}</strong><br>${fmtDateTime(e.timeMs)}
            ${e.measure != null ? `<br>Anomaly measure ψ₀−ψ₁: ${sci(e.measure)}` : ""}</div>`).addTo(this.markers);
      }
    }
    if (S.showZonePoints) for (const p of st.zone.slice(0, 1500)) L.circleMarker([p.lat, p.lon], { radius: 2, color: "#a855f7", weight: 1, fillOpacity: 0.6, interactive: false }).addTo(this.zonePts);

    this._info(ctx, st, bw);
    this.drawStrip(cursorMs, ctx, st);
  }

  _info(ctx, st, bw) {
    const { index, results, result, loading, canRun, events } = ctx;
    const chip = (label, value, cls = "") => `<span class="chip ${cls}"><b>${label}</b> ${value}</span>`;
    const sel = this.selected && this.regions.find((r) => r.id === this.selected);
    const out = [];
    if (!sel) {
      out.push(chip("World", "events are shown inside regions only", "dim"));
      this.regions.forEach((r, i) => {
        const e = index.get(r.id), ok = e?.status === "ok";
        const when = ok && e.monitor_start ? `${fmtDate(Date.parse(e.monitor_start))} → ${fmtDate(Date.parse(e.monitor_end))}` : "";
        const peak = ok && e.peak_stat != null ? ` · peak CUSUM ${sci(e.peak_stat)}` : "";
        out.push(`<button class="chip region-chip${ok ? "" : " off"}" data-region="${escapeHtml(r.id)}" style="border-color:${ok ? REGION_COLORS[i % REGION_COLORS.length] : "#475569"}">
          <b>${escapeHtml(r.name)}</b> ${ok ? `${when}${peak}` : e?.status === "error" ? "run failed" : "no results"}</button>`);
      });
      out.push(chip("", "click a region to load and run the CUSUM view", "dim"));
    } else {
      out.push(chip("Region", escapeHtml(sel.name), "title"));
      if (loading === sel.id) out.push(chip("", "loading…", "dim"));
      else if (!result) out.push(chip("", `no detector results yet: python -m services.change_detection --region ${escapeHtml(sel.id)}`, "dim"));
      else {
        const m = result.doc.meta, t = result.doc.time;
        out.push(chip("Window", `${events.length} events`));
        if (result.catalogOnly) {
          out.push(chip("Catalogue", `${m.n_monitor} events · ${fmtDate(result.t0)} → ${fmtDate(result.t1)}`));
          out.push(canRun
            ? `<button class="chip run-chip" data-run="${escapeHtml(sel.id)}"><b>▶ Run CUSUM</b> on this catalogue</button>`
            : chip("", `to run the detector: python -m services.change_detection --catalog-file your.csv --name "${escapeHtml(sel.name)}"`, "dim"));
        } else if (st) {
          out.push(chip("CUSUM", `${sci(st.stat)} <i>/ peak ${sci(result.maxStat)}</i>`, st.stat > 0 ? "alert" : ""));
          out.push(chip("τ", st.tauMs ? fmtDate(st.tauMs) : "–"));
          out.push(chip("Region ω", `${st.zone.length} pts`));
          const raised = m.min_mag_requested != null && m.min_mag > m.min_mag_requested;
          out.push(chip("Monitored", `${fmtDate(t.monitor_start_ms)} → ${fmtDate(t.monitor_end_ms)}`));
          out.push(chip("Normal", `${m.n_baseline} ev / ${Math.round(result.baselineMs / (365.25 * DAY_MS))} y, M≥${m.min_mag}${raised ? ` <i>(M≥${m.min_mag_requested} asked; raised to fit the event cap)</i>` : ""}`));
          if (result.standin) out.push(chip("", "STAND-IN scorer", "dim"));
        }
      }
    }
    if (bw.length) out.push(chip("Kernel", bw.join(" · ")));
    this.els.info.innerHTML = out.join("");
  }

  drawStrip(cursorMs, ctx, st) {
    const c = this.els.strip, dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight || 72;
    if (!w) return;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#0b1220"; g.fillRect(0, 0, w, h);
    const { S, range: r, result } = ctx;
    const X = (t) => timeToX(t, w, r.t0, r.t1), base = h - 14;
    const bins = Math.max(20, Math.floor(w / 6));
    const counts = histogram(result.eventTimes, r.t0, r.t1, bins), peak = Math.max(1, ...counts);
    g.fillStyle = "#1d4ed8";
    counts.forEach((n, i) => { const bh = (n / peak) * (base - 6); g.fillRect((i * w) / bins, base - bh, w / bins - 1, bh); });

    // month ticks so the time axis can be read
    const months = Math.max(1, Math.ceil((r.t1 - r.t0) / (30.4 * DAY_MS) / 9));
    g.fillStyle = "#94a3b8"; g.strokeStyle = "#334155"; g.font = "10px sans-serif"; g.textAlign = "left";
    const d0 = new Date(r.t0); let y = d0.getUTCFullYear(), mo = d0.getUTCMonth() + 1;
    for (let i = 0; i < 400; i++) {
      const t = Date.UTC(y, mo, 1);
      if (t > r.t1) break;
      const x = X(t);
      g.beginPath(); g.moveTo(x, base); g.lineTo(x, base + 4); g.stroke();
      if (i % months === 0 && x < w - 28) g.fillText(mo === 0 ? `${y}` : MONTHS[mo], x + 2, h - 2);
      mo += 1; if (mo > 11) { mo = 0; y++; }
    }
    g.fillText(fmtDate(r.t0), 2, 10); g.textAlign = "right"; g.fillText(fmtDate(r.t1), w - 2, 10); g.textAlign = "left";

    const d = result.doc;
    if (result.maxStat > 0 && d.tt_ms.length) {
      g.strokeStyle = "#e879f9"; g.lineWidth = 1.5; g.beginPath();
      d.tt_ms.forEach((t, i) => { const x = X(t), yy = base - (d.stat[i] / result.maxStat) * (base - 14); i ? g.lineTo(x, yy) : g.moveTo(x, yy); });
      g.stroke();
    }
    const now = clamp(cursorMs, r.t0, r.t1), start = Math.max(r.t0, now - S.windowMs);
    g.fillStyle = "rgba(56,189,248,0.2)"; g.fillRect(X(start), 0, Math.max(2, X(now) - X(start)), base);
    g.fillStyle = "#38bdf8"; g.fillRect(X(start) - 1.5, 0, 3, base);                       // the window's draggable left edge
    if (st?.tauMs) { g.strokeStyle = "#f59e0b"; g.setLineDash([3, 3]); g.lineWidth = 1; g.beginPath(); g.moveTo(X(st.tauMs), 0); g.lineTo(X(st.tauMs), base); g.stroke(); g.setLineDash([]); }
    g.strokeStyle = "#f8fafc"; g.lineWidth = 2; g.beginPath(); g.moveTo(X(now), 0); g.lineTo(X(now), base); g.stroke();
  }
}
