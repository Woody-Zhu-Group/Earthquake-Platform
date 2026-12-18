import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { catalogDoc, parseCatalogCsv, parseTime, slugify } from "../src/catalog.js";
import { RegionResult } from "../src/results.js";
import { contourFractions } from "../src/kernel.js";

test("times: ISO without offset is UTC, offsets are honoured, epoch seconds and milliseconds both work", () => {
  const want = Date.UTC(2024, 0, 1, 7, 10, 22);
  assert.equal(parseTime("2024-01-01T07:10:22Z"), want);
  assert.equal(parseTime("2024-01-01 07:10:22"), want);
  assert.equal(parseTime("2024-01-01T16:10:22+09:00"), want);
  assert.equal(parseTime(String(want / 1000)), want);
  assert.equal(parseTime(String(want)), want);
  assert.ok(Number.isNaN(parseTime("yesterday")));
});

test("header aliases, delimiters, quotes and bad rows", () => {
  const p = parseCatalogCsv('"Origin Time";Lat;Lng;Mw\n2024-01-01T00:00:00Z;35;139;4.5\n2024-01-02T00:00:00Z;36;190;5\nx;1;2;3\n2024-01-03T00:00:00Z;95;10;4\n');
  assert.equal(p.events.length, 2);
  assert.equal(p.skipped, 2);
  assert.equal(p.events[1].lon, -170, "190 E wraps to -170");
  assert.ok(p.bbox[0] < 139 && p.bbox[2] > 139 && p.bbox[1] < 35);
});

test("missing columns are named, and an empty usable set is an error", () => {
  assert.throws(() => parseCatalogCsv("time,lat,lon\n2024-01-01,1,2\n"), /Missing column\(s\): mag/);
  assert.throws(() => parseCatalogCsv("time,lat,lon,mag\nx,y,z,w\n"), /No usable rows/);
  assert.throws(() => parseCatalogCsv("time,lat,lon,mag\n"), /at least one event/);
});

test("a catalogue document loads as a RegionResult without detector output and gets the same id the Python run will use", () => {
  const doc = catalogDoc("My quakes!", parseCatalogCsv("time,lat,lon,mag\n2024-01-01,1,2,3\n2024-02-01,1.5,2.5,4\n"));
  assert.equal(doc.region.id, "custom-" + slugify("My quakes!"));
  assert.equal(doc.region.id, "custom-my-quakes");
  const r = new RegionResult(doc);
  assert.ok(r.catalogOnly && r.maxStat === 0 && r.events.length === 2);
  assert.deepEqual(r.stateAt(r.t1), { index: -1, stat: 0, tauMs: null, zone: [] });
  assert.equal(r.eventsIn(r.t0 - 1, r.t1).length, 2);
  assert.deepEqual(r.baselinePoints(86400000), []);
});

test("contour levels: n evenly spread fractions inside (0, 1), more levels = finer spacing", () => {
  const a = contourFractions(4), b = contourFractions(24);
  assert.equal(a.length, 4); assert.equal(b.length, 24);
  assert.ok(b[0] > 0 && b.at(-1) < 1);
  assert.ok(b[1] - b[0] < a[1] - a[0]);
  assert.deepEqual(contourFractions(1).length, 1);
});

test("normal-rate points: only the baseline, scaled to events per year, empty for an uploaded catalogue", () => {
  const fx = new RegionResult(JSON.parse(readFileSync(new URL("../../tests/fixtures/standin_california.json", import.meta.url), "utf8")));
  const pts = fx.normalRatePoints(), years = fx.baselineMs / (365.25 * 86400000);
  assert.ok(pts.length > 0);
  assert.ok(Math.abs(pts.reduce((s, p) => s + p.w, 0) * years - fx.doc.meta.n_baseline) < 1e-6, "sampled points scale back to the full baseline count");
  const up = new RegionResult(catalogDoc("x", parseCatalogCsv("time,lat,lon,mag\n2020-01-01,1,2,3\n2021-01-01,1,2,4\n")));
  assert.deepEqual(up.normalRatePoints(), []);
});
