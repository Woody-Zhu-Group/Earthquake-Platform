// A minimal fake DOM + fake Leaflet + fake network so the real main.js / worldmap.js can run under Node.
// It catches runtime errors and wiring mistakes (wrong ids, missing methods, bad data flow); it cannot judge visuals.
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
export const regionsJson = read("../../shared/regions.json");
export const fixtureIndex = read("../../tests/fixtures/standin_index.json");
export const fixtureResult = read("../../tests/fixtures/standin_california.json");

export function installFakeEnv({ capabilities = { run: false }, extraRoutes = () => null } = {}) {
  const env = { byId: {}, created: [], requested: [], rafQueue: [], rectHandlers: [],
    calls: { polylines: [], polyline: 0, imageOverlay: 0, circleMarker: 0, removeLayer: 0, rectangle: 0, fitBounds: [] } };
  const { byId, calls } = env;

  function fakeEl(tag = "div") {
    const kids = {};
    const el = {
      tag, value: "", checked: false, textContent: "", innerHTML: "", className: "", style: {}, dataset: {}, handlers: {},
      clientWidth: 600, clientHeight: 72, width: 600, height: 72,
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); },
                   toggle(c, on) { (on ?? !this._s.has(c)) ? this._s.add(c) : this._s.delete(c); } },
      addEventListener(type, fn, opts) { (el.handlers[type] ||= []).push({ fn, opts }); },
      appendChild() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 72 }),
      querySelector(sel) { return (kids[sel] ||= fakeEl()); },
      getContext: () => new Proxy({}, { get: (_, k) => (k === "measureText" ? () => ({ width: 10 }) : () => {}), set: () => true }),
      toDataURL: () => "data:image/png;base64,AAAA",
    };
    env.created.push(el);
    return el;
  }
  const defaults = { "window-slider": "30", "ev-bw": "50", "ev-sat": "3", "zn-bw": "60", "zn-sat": "2", speed: "1", "time-slider": "10000",
    "ev-weight": "count", "zone-style": "contours", "ev-kernel": "gaussian", "zn-kernel": "gaussian", "min-mag": "0", "contour-levels": "14" };
  globalThis.document = {
    getElementById: (id) => (byId[id] ||= Object.assign(fakeEl(), { value: defaults[id] ?? "", checked: ["show-zones", "show-markers", "show-baseline"].includes(id) })),
    createElement: (tag) => fakeEl(tag),
  };
  globalThis.window = { devicePixelRatio: 1, addEventListener(type, fn) { (globalThis.window.handlers[type] ||= []).push(fn); }, handlers: {} };
  globalThis.HTMLInputElement = class {}; globalThis.HTMLSelectElement = class {}; globalThis.HTMLTextAreaElement = class {};
  globalThis.ImageData = class { constructor(d, w, h) { this.data = d; this.width = w; this.height = h; } };
  globalThis.requestAnimationFrame = (fn) => { env.rafQueue.push(fn); return env.rafQueue.length; };
  globalThis.cancelAnimationFrame = () => {};
  env.flush = (now = 1000) => { const q = env.rafQueue; env.rafQueue = []; q.forEach((f) => f(now)); };
  env.settle = async () => { for (let i = 0; i < 25; i++) { await new Promise((r) => setTimeout(r, 0)); env.flush(); } };

  const layer = () => { const l = { addTo() { return l; }, bindPopup() { return l; }, bindTooltip() { return l; }, setStyle() { return l; },
    on() { return l; }, clearLayers() {}, setUrl() {}, setBounds() {} }; return l; };
  globalThis.L = {
    map: () => ({ fitBounds(b) { calls.fitBounds.push(b); }, on() {}, invalidateSize() {}, removeLayer() { calls.removeLayer++; },
      getBounds: () => ({ pad: () => ({ getWest: () => -180, getEast: () => 180, getSouth: () => -60, getNorth: () => 78 }) }) }),
    control: { zoom: () => layer() }, tileLayer: () => layer(), layerGroup: () => layer(), geoJSON: () => layer(),
    rectangle: () => { calls.rectangle++; const l = layer(); l.on = (type, fn) => { env.rectHandlers.push({ type, fn }); return l; }; return l; },
    polyline: (_pts, opts = {}) => { calls.polyline++; calls.polylines.push(opts); return layer(); },
    circleMarker: () => { calls.circleMarker++; return layer(); },
    imageOverlay: () => { calls.imageOverlay++; return layer(); },
  };

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    env.requested.push(u);
    const ok = (body, status = 200) => ({ ok: status < 400, status, json: async () => JSON.parse(body), text: async () => body });
    const custom = extraRoutes(u, init, ok);
    if (custom) return custom;
    if (u.endsWith("regions.json")) return ok(regionsJson);
    if (u.endsWith("data/index.json")) return ok(fixtureIndex);
    if (u.endsWith("standin_california.json")) return ok(fixtureResult);
    if (u.endsWith("api/capabilities")) return capabilities.run ? ok(JSON.stringify(capabilities)) : ok("{}", 404);
    return ok("nope", 404);
  };

  env.key = (k, o = {}, run = true) => { const ev = { key: k, target: {}, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; }, ...o };
    window.handlers.keydown.forEach((h) => h(ev)); if (run) env.flush(); return ev; };
  env.info = () => byId["info"].innerHTML;
  env.clickRegion = (id) => byId["info"].handlers.click[0].fn({ target: { closest: (sel) => (sel === "[data-region]" ? { dataset: { region: id } } : null) } });
  env.clickRun = (id) => byId["info"].handlers.click[0].fn({ target: { closest: (sel) => (sel === "[data-run]" ? { dataset: { run: id } } : null) } });
  env.upload = async (name, text) => { await byId["results-file"].handlers.change[0].fn({ target: { files: [{ name, text: async () => text }] } }); await env.settle(); };
  env.strip = (type, x) => byId["strip"].handlers[type].forEach(({ fn }) => fn({ clientX: x, pointerId: 1 }));
  return env;
}

export const CSV = "time,latitude,longitude,magnitude\n2020-01-01T00:00:00Z,35.1,139.2,4.5\n2020-03-01T00:00:00Z,35.3,139.0,5.1\n"
  + "2020-06-01T00:00:00Z,36.0,138.5,4.8\nnot a date,36,138,4\n";
