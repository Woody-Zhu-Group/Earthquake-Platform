// Local mode: scripts/serve_site.py exposes /api/*, so an uploaded catalogue can be run through the detector.
import assert from "node:assert/strict";
import test from "node:test";
import { runConfig } from "../src/api.js";
import { CSV, fixtureResult, installFakeEnv } from "./fake-env.mjs";

runConfig.pollMs = 5;
let polls = 0;
const posted = [];
const result = JSON.parse(fixtureResult);
result.region = { ...result.region, id: "custom-mine", name: "mine" };
const richIndex = { regions: [{ id: "california", name: "California", status: "ok", file: "standin_california.json",
  monitor_start: "2024-12-31T00:00:00", monitor_end: "2025-12-31T00:00:00", peak_stat: 257049.59 }] };
const env = installFakeEnv({
  capabilities: { run: true },
  extraRoutes: (u, init, ok) => {
    if (u.endsWith("data/index.json")) return ok(JSON.stringify(richIndex));
    if (u.endsWith("api/run")) { posted.push(JSON.parse(init.body)); return ok(JSON.stringify({ job: "j1" }), 202); }
    if (u.includes("api/job")) { polls++; return ok(JSON.stringify(polls < 3 ? { status: "running" } : { status: "done", result })); }
    return null;
  },
});
const { byId, info, calls } = env;
await import("../src/main.js");
await env.settle();

test("the world chip shows the monitoring period and peak statistic from the index", () => {
  assert.match(info(), /California<\/b> 2024-12-31 → 2025-12-31 · peak CUSUM 2\.57e\+5/);
});

test("with the run service available the options appear and an uploaded catalogue gets a Run button", async () => {
  assert.equal(byId["run-opts"].style.display, "block");
  await env.upload("mine.csv", CSV);
  assert.match(info(), /data-run="custom-mine"/);
  assert.doesNotMatch(info(), /--catalog-file/);
  assert.doesNotMatch(info(), /<b>CUSUM<\/b>/);
});

test("pressing Run posts the CSV, polls the job, then shows the detector output for that region", async () => {
  document.getElementById("run-monitor-days").value = "200";
  env.clickRun("custom-mine");
  for (let i = 0; i < 60 && !/<b>CUSUM<\/b>/.test(info()); i++) await env.settle();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].name, "mine");
  assert.equal(posted[0].monitorDays, 200);
  assert.match(posted[0].csv, /time,latitude,longitude,magnitude/);
  assert.ok(polls >= 3, "polled until the job finished");
  assert.match(info(), /Region<\/b> mine/);
  assert.match(info(), /<b>CUSUM<\/b>/);
  assert.equal(byId["status-msg"].textContent, "");
  key_end();
  assert.ok(calls.polyline > 0, "contours drawn for the new result");
});

function key_end() { env.key("End"); }
