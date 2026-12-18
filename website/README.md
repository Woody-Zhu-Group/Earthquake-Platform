# Website

Static Leaflet portal: one world map; the detector regions are clickable boxes that zoom in. No build toolchain or runtime dependencies; Node is only
used for tests and for copying the site into `docs/`.

```
index.html          page shell and sidebar controls
src/main.js         wiring: time cursor, playback, wheel/keyboard scrolling, file loading
src/worldmap.js     the world map: region boxes, kernel overlays, chips, scrubbable timeline strip
src/events.js       global event pool (region events + live events outside the regions), magnitude filter
src/kernel.js       kernel density smoothing (Gaussian / Epanechnikov / quartic / uniform) + colour scale
src/timeline.js     time-axis maths (histogram, wheel -> time, clamping)
src/results.js      loader/validator for detector result files and per-time queries
src/api.js          region config, result files, live USGS fallback
tests/              node:test suites, including a UI smoke test run under a fake DOM
scripts/build.mjs   copies index.html, src/ and shared/regions.json into ../docs
```

```bash
cd website
npm test            # kernel/time/results unit tests + UI smoke test
npm run build       # refresh ../docs
npm run check       # fail if ../docs is stale (used by CI)
```

Preview from the repository root: `python scripts/serve_site.py`, then open <http://127.0.0.1:8770/>. The page uses ES
modules, so double-clicking `index.html` (`file://`) does not work.

## Data

On start the page reads `./regions.json` (the four regions) and `./data/index.json` (which regions have results, their
monitoring period and peak statistic). Result files are **not** loaded up front: clicking a region fetches its
`cusum_<region>.json` (events, anomaly zones, statistic) once. There are no events outside the regions. A region without a
result file is still clickable but shows a notice.

**Your data** (sidebar): a `.csv` catalogue (columns `time`, `latitude`, `longitude`, `magnitude`; header names are matched
case-insensitively, times are UTC unless they carry an offset, epoch s/ms work) becomes its own region showing events only;
a result `.json` for any region id is added to the map (new ids get their own box). If `scripts/serve_site.py` is running with PyTorch
available, `/api/capabilities` reports it and an uploaded catalogue gets a **Run CUSUM** button (`/api/run`, then polling `/api/job`).
Static hosting has no such API; the page then shows the `--catalog-file` command instead.

To try the interface without running PyTorch, load `tests/fixtures/standin_california.json` with the file picker.
It is produced by a stand-in scorer and is labelled as such on screen; it is not output of the score-matching model.

## Time navigation

The time axis is the selected region's own monitoring period. Move the cursor (the window's right edge) by scrolling on the
strip, dragging, the top slider, the step buttons, or the keyboard (`←`/`→`, `Shift` = 10x, `Home`/`End`, `Space`). On the strip,
drag the shaded window to move it, drag its left edge to resize it (the Observation-window slider follows), or click to jump.
`Shift`+wheel over the map scrolls time; a checkbox makes the plain wheel do so too (otherwise it zooms). The strip shows events per
period (blue), the CUSUM statistic (magenta), the window (shaded), the current change-point estimate tau (dashed orange) and the
cursor (white). The window is clipped to the start of the data.

## Kernels

Two separate kernel layers, each with its own kernel shape, bandwidth h (km) and saturation:

* **Event kernel**: smooths the events in the observation window (each counts 1, or magnitude/5).
* **Anomaly-zone kernel** (the main layer): smooths the detector's estimated region omega at the cursor time, weighted by each
  point's anomaly measure (0..1), on a finer grid than the event layer. Drawn as contour lines only by default (a faint fill is optional) at `n` evenly spaced
  levels (4 to 30, default 14; every 4th is bold). Contour levels are fractions of the colour scale, so they are comparable over time.

Colour is absolute: 1.0 = `saturation` unit-weight points stacked in one place, so intensity is comparable while
scrolling. Kernels are evaluated in km on the sphere's local scale; if a bandwidth is finer than the screen resolves it is
widened to 1.5 grid cells and the info row says so ("h≈ ... km"). The long-term normal (on by default) is drawn as static dashed
contours of the baseline event rate (events/yr), at 3, 8, 18, 35, 60 and 85 % of the peak rate in view; it does not change with the cursor
or the window. Uploaded catalogues have no baseline, so they have no normal layer.
