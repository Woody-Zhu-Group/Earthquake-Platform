"""Optional local API behind ``scripts/serve_site.py``: run the detector on a catalogue uploaded in the portal.

GET  /api/capabilities      -> {"run": bool, "reason": str}
POST /api/run   (JSON)      -> 202 {"job": id}          fields: csv, name, [bbox, minMag, monitorDays, monitorStart]
GET  /api/job?id=<id>       -> {"status": queued|running|done|error, "result"?, "error"?}
Static hosting (GitHub Pages) has none of this; the portal then falls back to loading result files.
"""
from __future__ import annotations

import functools
import http.server
import json
import threading
import uuid
from urllib.parse import parse_qs, urlparse

from services.data_query.csv_catalog import CatalogError, parse_catalog_csv

from .pipeline import DetectionConfig, run_catalog

MAX_BODY = 25 * 1024 * 1024


def default_runner(events, payload: dict) -> dict:
    from .detect import SpatioTemporalDetector   # noqa: F401  (import errors surface as a clear job error)
    from .score import ScoreModel   # noqa: F401
    return run_catalog(events, payload["name"], **_options(payload), cfg=DetectionConfig())


def _options(payload: dict) -> dict:
    opts = {"bbox": payload.get("bbox") or None, "min_mag": payload.get("minMag"),
            "monitor_days": payload.get("monitorDays"), "monitor_start": payload.get("monitorStart") or None}
    return {k: v for k, v in opts.items() if v is not None}


class RunService:
    def __init__(self, runner=None):
        self._runner = runner
        self._jobs: dict = {}
        self._run_lock = threading.Lock()           # one detector run at a time

    def capabilities(self) -> dict:
        if self._runner is not None:
            return {"run": True, "reason": ""}
        try:
            import torch  # noqa: F401
        except ImportError:
            return {"run": False, "reason": "PyTorch is not installed on the server (pip install -r requirements.txt)"}
        return {"run": True, "reason": ""}

    def submit(self, payload: dict) -> str:
        """Validates the catalogue synchronously (-> ValueError/CatalogError), then runs in a background thread."""
        if not isinstance(payload, dict) or not isinstance(payload.get("csv"), str):
            raise ValueError("Send a JSON object with a 'csv' text field")
        payload.setdefault("name", "uploaded catalogue")
        if not self.capabilities()["run"]:
            raise ValueError(self.capabilities()["reason"])
        events = parse_catalog_csv(payload["csv"])
        jid = uuid.uuid4().hex[:12]
        self._jobs[jid] = {"status": "queued"}
        threading.Thread(target=self._work, args=(jid, events, payload), daemon=True).start()
        return jid

    def _work(self, jid, events, payload):
        with self._run_lock:
            self._jobs[jid] = {"status": "running"}
            try:
                runner = self._runner or default_runner
                self._jobs[jid] = {"status": "done", "result": runner(events, payload)}
            except Exception as exc:  # noqa: BLE001 - report any failure to the page instead of dying silently
                self._jobs[jid] = {"status": "error", "error": f"{type(exc).__name__}: {exc}"}

    def job(self, jid):
        return self._jobs.get(jid)


def make_handler(directory, service: RunService):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **k):
            super().__init__(*a, directory=str(directory), **k)

        def _json(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            url = urlparse(self.path)
            if url.path == "/api/capabilities":
                return self._json(200, service.capabilities())
            if url.path == "/api/job":
                job = service.job((parse_qs(url.query).get("id") or [""])[0])
                return self._json(404, {"error": "unknown job"}) if job is None else self._json(200, job)
            super().do_GET()

        def do_POST(self):
            if urlparse(self.path).path != "/api/run":
                return self._json(404, {"error": "not found"})
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                return self._json(413 if length > MAX_BODY else 400, {"error": f"body must be 1 byte to {MAX_BODY // 2**20} MB"})
            try:
                self._json(202, {"job": service.submit(json.loads(self.rfile.read(length)))})
            except (ValueError, CatalogError, json.JSONDecodeError) as exc:
                self._json(400, {"error": str(exc)})

    return Handler


def make_server(directory, port=0, service=None, host="127.0.0.1"):
    service = service or RunService()
    return http.server.ThreadingHTTPServer((host, port), make_handler(directory, service)), service
