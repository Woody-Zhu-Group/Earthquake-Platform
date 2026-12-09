"""Serve the built website locally: python scripts/serve_site.py [--port 8770].

The site uses ES modules, which browsers refuse to load from file://, so it must be served.
This server also exposes /api/* so a catalogue uploaded in the portal can be run through the detector
(needs PyTorch; without it the portal still shows uploaded catalogues, only the "Run" button is hidden).
"""
import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from services.change_detection.api import make_server  # noqa: E402

DOCS = ROOT / "docs"

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8770)
    args = ap.parse_args()
    srv, service = make_server(DOCS, args.port)
    caps = service.capabilities()
    print(f"Serving {DOCS} at http://127.0.0.1:{args.port}/")
    print("Run-on-upload: " + ("enabled" if caps["run"] else f"disabled ({caps['reason']})"))
    with srv:
        srv.serve_forever()
