"""
Background native tracker for the tracking lab (dev only).

  npm run native        (or: tools/native-track/.venv/bin/python tools/native-track/server.py)

Watches debug-sessions/ and, as soon as a recording's videos have finished saving, tracks
them on the Mac's GPU / Neural Engine (track.py) and writes native-<model>.json next to them.
The lab page offers those as a second 3D replay. GET http://localhost:5200/status says what
it is doing (the page polls it).
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import legid  # noqa: E402
import track  # noqa: E402

ROOT = Path(__file__).resolve().parents[2] / 'debug-sessions'
PORT = int(os.environ.get('LOCSTEP_NATIVE_PORT', 5200))
KEYS = os.environ.get('LOCSTEP_NATIVE_MODELS', 'x').split(',')
# a video counts as fully saved once its size hasn't changed for this long
SETTLE_S = 2.0

status: dict = {'ready': False, 'models': [f'rtmpose-{k}' for k in KEYS], 'session': None, 'progress': 0, 'done': {}, 'failed': {}}


def expected_videos(sdir: Path) -> list[str] | None:
    """the video files this session should have, once saved (None: session.json not written yet)"""
    try:
        S = json.loads((sdir / 'session.json').read_text())
    except Exception:
        return None
    if S.get('kind') == 'single':
        return ['video'] if S.get('source') == 'webcam' else []
    return ['side', 'front']


def pending(sizes: dict) -> Path | None:
    """the newest session that has all its videos saved and no native tracking yet"""
    if not ROOT.exists():
        return None
    for sdir in sorted(ROOT.iterdir(), reverse=True):
        if not sdir.is_dir() or sdir.name in status['failed']:
            continue
        if all((sdir / f'native-{k}.json').exists() for k in KEYS):
            continue
        views = expected_videos(sdir)
        if not views:
            continue
        files = [next((sdir / f'{v}.{e}' for e in ('webm', 'mp4') if (sdir / f'{v}.{e}').exists()), None) for v in views]
        if any(f is None for f in files):
            continue
        now = time.time()
        settled = True
        for f in files:
            size = f.stat().st_size
            prev = sizes.get(f)
            if prev is None or prev[0] != size:
                sizes[f] = (size, now)
                settled = False
            elif now - prev[1] < SETTLE_S:
                settled = False
        if settled:
            return sdir
    return None


def worker():
    models = track.Models(KEYS)
    status['ready'] = True
    print(f'native tracker ready ({", ".join(status["models"])}), watching {ROOT}', flush=True)
    sizes: dict = {}
    while True:
        sdir = pending(sizes)
        if sdir is None:
            time.sleep(0.5)
            continue
        status.update(session=sdir.name, progress=0)
        try:
            took = track.track_session(models, sdir, KEYS, status)
            status['done'][sdir.name] = round(took, 1)
            print(f'{sdir.name}: tracked in {took:.1f}s', flush=True)
            # which leg is which, from how each looks (prosthesis vs natural leg): legs.json
            if 'x' in KEYS:
                try:
                    legid.write(sdir)
                except Exception:
                    traceback.print_exc()
        except Exception as e:
            traceback.print_exc()
            status['failed'][sdir.name] = str(e)
        status.update(session=None, progress=0)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps(status).encode()
        self.send_response(200 if self.path.startswith('/status') else 404)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Access-Control-Allow-Origin', '*')
        # the lab page is cross-origin isolated (COEP): allow it to read this response
        self.send_header('Cross-Origin-Resource-Policy', 'cross-origin')
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


if __name__ == '__main__':
    threading.Thread(target=worker, daemon=True).start()
    print(f'status on http://localhost:{PORT}/status', flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
