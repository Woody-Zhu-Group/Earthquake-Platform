import json
import threading
import time
import urllib.error
import urllib.request

import pytest

from services.change_detection.api import RunService, make_server
from services.change_detection.detect import SpatioTemporalDetector
from services.change_detection.pipeline import DetectionConfig, run_catalog
from tests.helpers import catalogue
from tests.standin import StandInScore

CFG = DetectionConfig(ntt=20, K=2, n_update=4)


def runner(events, payload):
    return run_catalog(events, payload["name"], cfg=CFG, score_cls=StandInScore, detector_cls=SpatioTemporalDetector)


@pytest.fixture()
def server(tmp_path):
    (tmp_path / "index.html").write_text("<html>ok</html>")
    srv, svc = make_server(tmp_path, 0, RunService(runner))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}", svc
    srv.shutdown()


def call(url, body=None):
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), method="GET" if body is None else "POST")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def test_static_files_still_served_and_capabilities_reported(server):
    base, _ = server
    assert urllib.request.urlopen(base + "/index.html").read() == b"<html>ok</html>"
    assert call(base + "/api/capabilities") == (200, {"run": True, "reason": ""})


def test_upload_runs_in_background_and_returns_a_result_document(server):
    base, _ = server
    csv = catalogue(False).rename(columns={"lat": "latitude", "lon": "longitude"})[["time", "latitude", "longitude", "mag"]].to_csv(index=False)
    code, body = call(base + "/api/run", {"csv": csv, "name": "Mine"})
    assert code == 202
    for _ in range(100):
        code, job = call(base + f"/api/job?id={body['job']}")
        if job["status"] in ("done", "error"):
            break
        time.sleep(0.1)
    assert job["status"] == "done", job
    assert job["result"]["region"]["id"] == "custom-mine" and job["result"]["version"] == 2


def test_bad_requests_get_a_400_with_a_reason(server):
    base, _ = server
    assert call(base + "/api/run", {"csv": "a,b\n1,2\n"})[0] == 400
    code, body = call(base + "/api/run", {"nope": 1})
    assert code == 400 and "csv" in body["error"]
    assert call(base + "/api/job?id=zzz")[0] == 404


def test_without_pytorch_the_service_says_so_instead_of_failing_later(monkeypatch):
    import builtins
    real = builtins.__import__
    monkeypatch.setattr(builtins, "__import__", lambda n, *a, **k: (_ for _ in ()).throw(ImportError("no torch")) if n == "torch" else real(n, *a, **k))
    caps = RunService().capabilities()
    assert caps["run"] is False and "PyTorch" in caps["reason"]
