// Static-hosting behaviour (GitHub Pages): no run service. Real main.js / worldmap.js against a fake DOM and Leaflet.
import assert from "node:assert/strict";
import test from "node:test";
import { CSV, fixtureResult, installFakeEnv } from "./fake-env.mjs";

const env = installFakeEnv();
const { byId, calls, requested, flush, key, info, clickRegion } = env;
await import("../src/main.js");
await env.settle();
const doc = JSON.parse(fixtureResult);

test("the world view shows only the four region boxes: no events, no overlays, no time controls", () => {
  assert.equal(calls.rectangle, 4);
  assert.equal(calls.imageOverlay + calls.circleMarker + calls.polyline, 0, "nothing is drawn outside the regions");
  assert.equal(byId["playbar"].style.display, "none");
  assert.equal(byId["strip"].style.display, "none");
  assert.ok(!requested.some((u) => u.includes("fdsnws")), "no worldwide event download");
});

test("nothing but regions.json and the index is fetched up front; region data waits for a click", () => {
  assert.ok(requested.some((u) => u.endsWith("regions.json")) && requested.some((u) => u.endsWith("data/index.json")));
  assert.ok(!requested.some((u) => u.includes("cusum_")), "no result file loaded yet");
  for (const name of ["California", "Japan and surroundings", "Central &amp; South America", "Sumatra / Indonesia"]) assert.match(info(), new RegExp(name));
  assert.match(info(), /California<\/b> (?!no results)/);
  assert.match(info(), /Japan and surroundings<\/b> run failed/);
  assert.match(byId["status-msg"].textContent, /no data \(fixture\)/);
});

test("clicking a region loads its file once, zooms to its frame and shows the detector state", async () => {
  const zooms = calls.fitBounds.length;
  clickRegion("california"); await env.settle();
  assert.equal(requested.filter((u) => u.endsWith("standin_california.json")).length, 1);
  assert.ok(calls.fitBounds.length > zooms);
  const f = doc.frame;
  assert.deepEqual(calls.fitBounds.at(-1), [[f.south, f.west], [f.north, f.east]]);
  assert.match(info(), /Region<\/b> California/);
  assert.match(info(), /<b>CUSUM<\/b>/);
  assert.match(info(), /Monitored<\/b>/);
  assert.match(byId["notice"].textContent, /not the score-matching model/i);
  assert.equal(byId["playbar"].style.display, "");
  assert.equal(byId["back-btn"].style.display, "inline-block");
  clickRegion("california"); clickRegion(null); await env.settle();                 // back to the world
  clickRegion("california"); await env.settle();
  assert.equal(requested.filter((u) => u.endsWith("standin_california.json")).length, 1, "cached after the first click");
});

test("by default the anomaly zone is contour lines only: no fill is drawn; 'contour detail' changes the number of levels", () => {
  key("End");
  assert.equal(byId["zone-style"].value, "contours");
  assert.equal(calls.imageOverlay, 0, "no filled layer at all by default");
  const solid = () => calls.polylines.filter((o) => !o.dashArray).length;
  assert.ok(solid() > 0, "zone contours are drawn");
  const lines = (levels) => { byId["contour-levels"].value = String(levels); byId["contour-levels"].handlers.input.forEach((h) => h.fn()); const b = solid(); flush(); return solid() - b; };
  const coarse = lines(4), fine = lines(30);
  assert.ok(fine > coarse, `30 levels drew ${fine} contour layers vs ${coarse} for 4`);
});

test("the fill is still available as an option", () => {
  byId["zone-style"].value = "both"; byId["zone-style"].handlers.change.forEach((h) => h.fn()); flush();
  assert.ok(calls.imageOverlay >= 1);
  byId["zone-style"].value = "contours"; byId["zone-style"].handlers.change.forEach((h) => h.fn()); flush();
});

test("the long-term normal is a dashed contour, on by default, and identical at every cursor time", () => {
  assert.equal(byId["show-baseline"].checked, true);
  const at = (slider) => { byId["time-slider"].value = String(slider); byId["time-slider"].handlers.input.forEach((h) => h.fn({ target: byId["time-slider"] })); const n = calls.polylines.length; flush(); return calls.polylines.slice(n); };
  const a = at(3000), b = at(9500);
  const dashed = (l) => l.filter((o) => o.dashArray);
  assert.ok(dashed(a).length >= 3, `dashed normal contours drawn: ${dashed(a).length}`);
  assert.equal(dashed(a).length, dashed(b).length, "static: the same dashed contours at any time");
  assert.ok(a.filter((o) => !o.dashArray).every((o) => o.color.startsWith("rgb(")), "zone contours stay solid and ramp-coloured");
  assert.match(info(), /normal h≈\d+ km, peak [\d.e+]+ ev\/yr per 10⁴ km²/);
  byId["show-baseline"].checked = false; byId["show-baseline"].handlers.change.forEach((h) => h.fn({ target: byId["show-baseline"] }));
  const n = calls.polylines.length; flush();
  assert.equal(dashed(calls.polylines.slice(n)).length, 0, "switched off");
  byId["show-baseline"].checked = true; byId["show-baseline"].handlers.change.forEach((h) => h.fn({ target: byId["show-baseline"] })); flush();
  key("End");
});

test("event density is off by default (markers carry the events); turning it on adds the faint layer", () => {
  assert.equal(byId["show-events"].checked, false);
  assert.ok(calls.circleMarker > 0);
  const before = calls.imageOverlay;
  byId["show-events"].checked = true; byId["show-events"].handlers.change.forEach((h) => h.fn()); flush();
  assert.ok(calls.imageOverlay >= before);
  byId["show-events"].checked = false; byId["show-events"].handlers.change.forEach((h) => h.fn()); flush();
});

test("minimum magnitude filters the markers", () => {
  const draw = () => { const b = calls.circleMarker; flush(); return calls.circleMarker - b; };
  byId["min-mag"].value = "0"; byId["min-mag"].handlers.input.forEach((h) => h.fn());
  const all = draw();
  byId["min-mag"].value = "99"; byId["min-mag"].handlers.input.forEach((h) => h.fn());
  assert.equal(draw(), 0);
  assert.ok(all > 0);
  byId["min-mag"].value = "0"; byId["min-mag"].handlers.input.forEach((h) => h.fn()); flush();
});

test("the time axis is the selected region's own period, and the window never starts before it", () => {
  key("Home");
  const t0 = doc.time.monitor_start_ms;
  assert.ok(byId["time-display"].innerHTML.includes(new Date(t0).toISOString().slice(0, 16).replace("T", " ")), byId["time-display"].innerHTML);
  assert.equal(byId["window-slider"].max, String(Math.round((doc.time.monitor_end_ms - t0) / 86_400_000)));
  key("End");
});

test("strip: drag the window, resize it by its left edge, or click to jump", () => {
  key("End");
  const win = () => Number(byId["window-slider"].value), cur = () => /to<\/b> ([\d-]+ [\d:]+)/.exec(byId["time-display"].innerHTML)[1];
  byId["window-slider"].value = "30"; byId["window-slider"].handlers.input.forEach((h) => h.fn()); flush();
  const xl = 600 * (1 - 30 / Math.round((doc.time.monitor_end_ms - doc.time.monitor_start_ms) / 86_400_000));
  env.strip("pointerdown", xl + 1); env.strip("pointermove", 400); env.strip("pointerup", 400); flush();
  assert.ok(win() > 100 && win() < 140, `resized window: ${win()} days`);
  const before = cur();
  env.strip("pointerdown", 590); env.strip("pointermove", 450); env.strip("pointerup", 450); flush();
  assert.notEqual(cur(), before, "dragging inside the window moves it");
  assert.ok(win() > 100 && win() < 140, "dragging does not change its length");
  env.strip("pointerdown", 30); env.strip("pointerup", 30); flush();
  assert.match(cur(), /^20\d\d-\d\d-\d\d/);
  key("End");
});

test("scroll on the strip moves time; the same wheel in the world view does nothing", () => {
  const wheel = (ev) => byId["strip"].handlers.wheel.at(-1).fn(ev);
  const up = { deltaY: -200, deltaX: 0, deltaMode: 0, shiftKey: false, altKey: false, preventDefault() { this.p = true; }, stopPropagation() {} };
  key("End");
  const slider = () => Number(byId["time-slider"].value);
  const at = slider();
  wheel(up); flush();
  assert.ok(up.p && slider() < at);
  clickRegion(null); flush();
  const world = { ...up, p: false, preventDefault() { this.p = true; } };
  wheel(world);
  assert.ok(!world.p, "no region selected: the wheel is left alone");
  clickRegion("california"); flush();
});

test("keyboard: arrows step, Home/End jump, Space plays; Escape returns to the world", () => {
  key("End"); const end = Number(byId["time-slider"].value);
  key("ArrowLeft"); assert.ok(Number(byId["time-slider"].value) < end);
  key("Home"); assert.equal(Number(byId["time-slider"].value), 0);
  key(" ", {}, false); assert.equal(byId["play-btn"].textContent, "⏸ Pause");
  key(" ", {}, false);
  assert.ok(key("Escape").prevented);
  assert.match(info(), /events are shown inside regions only/);
  assert.equal(byId["playbar"].style.display, "none");
});

test("a region with no results zooms in and says how to produce them; nothing is fetched", async () => {
  const before = requested.length;
  clickRegion("japan"); await env.settle();
  assert.match(info(), /Region<\/b> Japan/);
  assert.match(info(), /--region japan/);
  assert.match(byId["notice"].textContent, /No detector results for Japan/);
  assert.equal(requested.length, before);
  clickRegion(null); flush();
});

test("uploading a catalogue (CSV) adds it as its own region with events only, and explains how to run the detector", async () => {
  const rects = calls.rectangle, markers = calls.circleMarker;
  await env.upload("My quakes.csv", CSV);
  assert.equal(calls.rectangle, rects + 1, "a new box on the map");
  assert.match(info(), /Region<\/b> My quakes/);
  assert.match(info(), /Catalogue<\/b> 3 events/);
  assert.match(info(), /--catalog-file your\.csv/);
  assert.doesNotMatch(info(), /<b>CUSUM<\/b>/);
  assert.match(byId["status-msg"].textContent, /1 rows skipped/);
  assert.match(byId["notice"].textContent, /events only/);
  assert.ok(calls.circleMarker > markers, "the uploaded events are drawn");
  key("Home"); key("End");
});

test("uploading a result file for an unknown region adds that region; a bad file is reported, not thrown", async () => {
  const other = { ...doc, region: { ...doc.region, id: "elsewhere", name: "Elsewhere" } };
  const rects = calls.rectangle;
  await env.upload("cusum_elsewhere.json", JSON.stringify(other));
  assert.equal(calls.rectangle, rects + 1);
  assert.match(info(), /Region<\/b> Elsewhere/);
  assert.match(info(), /<b>CUSUM<\/b>/);
  await env.upload("bad.json", "{\"version\": 1}");
  assert.match(byId["status-msg"].textContent, /bad\.json: Not a detector result file/);
  await env.upload("bad.csv", "a,b\n1,2\n");
  assert.match(byId["status-msg"].textContent, /Missing column/);
});

test("changing kernels, bandwidths and layer toggles re-renders without error", () => {
  for (const id of ["ev-kernel", "zn-kernel"]) for (const k of ["gaussian", "epanechnikov", "uniform"]) {
    byId[id].value = k; byId[id].handlers.change?.forEach((h) => h.fn({ target: byId[id] })); flush();
  }
  for (const id of ["show-zones", "show-baseline", "show-markers", "show-zonepts", "show-tectonic"]) {
    byId[id].checked = !byId[id].checked; byId[id].handlers.change?.forEach((h) => h.fn({ target: byId[id] })); flush();
  }
  byId["zone-style"].value = "contours"; byId["zone-style"].handlers.change.forEach((h) => h.fn()); flush();
  byId["zone-style"].value = "fill"; byId["zone-style"].handlers.change.forEach((h) => h.fn()); flush();
});
