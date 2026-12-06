"""
Native (non-browser) pose tracking for saved lab sessions, on the Mac's GPU / Neural Engine
through CoreML. Same models and pre/post-processing as the browser (src/pose/rtmpose.ts),
plus the larger RTMPose-x, and every video frame instead of what the live loop kept up with.

  python track.py <session dir> [--models m,x]

writes <session dir>/native-<model>.json:
  { model, views: { side: { W, H, frames: [[t, [x0,y0,s0, x1,y1,s1, ... 26 Halpe keypoints]] | [t, null]] } } }
t is seconds since the camera's recording started (the same clock as session.json's raw frames).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
from rtmlib.tools.pose_estimation.post_processings import get_simcc_maximum
from rtmlib.tools.pose_estimation.pre_processings import bbox_xyxy2cs, top_down_affine

CACHE = Path.home() / '.cache' / 'locstep-native'
MODELS = {
    'det': ('yolox_m.onnx', 'https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/yolox_m_8xb8-300e_humanart-c2c7a14a.zip'),
    'm': ('rtmpose-m_halpe26.onnx', 'https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/rtmpose-m_simcc-body7_pt-body7-halpe26_700e-256x192-4d3e73dd_20230605.zip'),
    'x': ('rtmpose-x_halpe26.onnx', 'https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/rtmpose-x_simcc-body7_pt-body7-halpe26_700e-384x288-7fb6e239_20230606.zip'),
}
POSE_SIZE = {'m': (192, 256), 'x': (288, 384)}  # (w, h)
MEAN = np.array([123.675, 116.28, 103.53], np.float32)
STD = np.array([58.395, 57.12, 57.375], np.float32)
DET_SIZE = 640
DET_SCORE = 0.5
DET_NMS = 0.45
# people far in the background can't be the gait subject (matches the browser's MIN_SUBJECT_HEIGHT)
MIN_SUBJECT_HEIGHT = 0.15
def coreml(units: str = 'ALL'):
    return [('CoreMLExecutionProvider', {'ModelFormat': 'MLProgram', 'MLComputeUnits': units}), 'CPUExecutionProvider']


def model_path(key: str) -> str:
    """download (once) and return the local path of a model"""
    name, url = MODELS[key]
    p = CACHE / name
    if p.exists():
        return str(p)
    import io
    import urllib.request
    import zipfile
    CACHE.mkdir(parents=True, exist_ok=True)
    print(f'downloading {name} ...', file=sys.stderr, flush=True)
    data = urllib.request.urlopen(url).read()
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        onnx = next(n for n in z.namelist() if n.endswith('.onnx'))
        tmp = p.with_suffix('.part')
        tmp.write_bytes(z.read(onnx))
        tmp.rename(p)
    return str(p)


def detector_without_nms() -> str:
    """
    The YOLOX export has NMS baked in, which CoreML can't run on frames with nobody in them
    (zero-size tensors). Cut the graph just before it: raw boxes + class scores, NMS in OpenCV.
    """
    p = CACHE / 'yolox_m_nonms.onnx'
    if not p.exists():
        import onnx
        import onnx.utils
        src = model_path('det')
        m = onnx.load(src)
        nms = next(n for n in m.graph.node if n.op_type == 'NonMaxSuppression')
        boxes, scores_t = nms.input[0], nms.input[1]
        # NMS sees the top-k candidates; take the tensors those were gathered from
        gathers = {n.output[0]: n for n in m.graph.node if n.op_type == 'Gather'}
        transposes = {n.output[0]: n for n in m.graph.node if n.op_type == 'Transpose'}
        all_boxes = gathers[boxes].input[0]
        all_scores = gathers[transposes[scores_t].input[0]].input[0]
        onnx.utils.extract_model(src, str(p), [m.graph.input[0].name], [all_boxes, all_scores])
    return str(p)


def session(path: str, providers) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    return ort.InferenceSession(path, opts, providers=providers)


class Models:
    """the loaded sessions; thread-safe to share (onnxruntime's run() is)"""

    def __init__(self, pose_keys: list[str]):
        self.det = session(detector_without_nms(), coreml(os.environ.get('LOCSTEP_DET_UNITS', 'ALL')))
        self.pose = {k: session(model_path(k), coreml(os.environ.get('LOCSTEP_POSE_UNITS', 'ALL'))) for k in pose_keys}

    def detect(self, img: np.ndarray) -> list[np.ndarray]:
        H, W = img.shape[:2]
        r = min(DET_SIZE / H, DET_SIZE / W)
        pad = np.full((DET_SIZE, DET_SIZE, 3), 114, np.uint8)
        pad[: int(H * r), : int(W * r)] = cv2.resize(img, (int(W * r), int(H * r)), interpolation=cv2.INTER_LINEAR)
        x = pad.transpose(2, 0, 1)[None].astype(np.float32)
        boxes, scores = self.det.run(None, {self.det.get_inputs()[0].name: x})
        person = scores[0][:, 0]  # COCO class 0
        keep = np.flatnonzero(person >= DET_SCORE)
        if not len(keep):
            return []
        b = boxes[0][keep] / r
        xywh = np.column_stack([b[:, 0], b[:, 1], b[:, 2] - b[:, 0], b[:, 3] - b[:, 1]])
        idx = cv2.dnn.NMSBoxes(xywh.tolist(), person[keep].tolist(), DET_SCORE, DET_NMS)
        out = [b[i] for i in np.array(idx).ravel()]
        return [x for x in out if (x[3] - x[1]) / H >= MIN_SUBJECT_HEIGHT]

    def pose_one(self, key: str, img: np.ndarray, box: np.ndarray):
        size = POSE_SIZE[key]
        center, scale = bbox_xyxy2cs(np.asarray(box, np.float32), padding=1.25)
        crop, scale = top_down_affine(size, scale, center, img)
        x = ((crop.astype(np.float32) - MEAN) / STD).transpose(2, 0, 1)[None]
        sess = self.pose[key]
        sx, sy = sess.run(None, {sess.get_inputs()[0].name: x})
        locs, scores = get_simcc_maximum(sx, sy)
        kpts = locs / 2.0  # simcc split ratio
        kpts = kpts / np.array(size) * scale + center - scale / 2
        return kpts[0], scores[0]


def iou(a, b) -> float:
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, x2 - x1) * max(0, y2 - y1)
    u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / u if u > 0 else 0.0


# Subject choice. Other people are often in shot (someone sitting in the background), and
# close to the camera only the subject's legs show, so "the tallest box" or "the box that
# overlaps the last one" can lock onto a bystander for good. Instead, boxes are linked into
# tracks over the whole clip first, and people who stay put for a long time are left out.
LINK_IOU = 0.3
LINK_GAP_S = 0.3
#: a track that lasts this long (s) ...
STILL_MIN_S = 2.0
#: ... while its centre and height stay within this share of the frame is a bystander
STILL_RANGE = 0.12


def link_tracks(dets: list[list[np.ndarray]], fps: float) -> list[list[int]]:
    """track id of every box: greedy IoU matching to tracks seen within LINK_GAP_S"""
    last: dict[int, tuple[int, np.ndarray]] = {}
    ids: list[list[int]] = []
    nxt = 0
    gap = max(1, round(LINK_GAP_S * fps))
    for i, boxes in enumerate(dets):
        live = {k: b for k, (j, b) in last.items() if i - j <= gap}
        pairs = sorted(((iou(b, lb), bi, k) for bi, b in enumerate(boxes) for k, lb in live.items()), reverse=True)
        got: dict[int, int] = {}
        used: set[int] = set()
        for o, bi, k in pairs:
            if o < LINK_IOU or bi in got or k in used:
                continue
            got[bi] = k
            used.add(k)
        row = []
        for bi, b in enumerate(boxes):
            k = got.get(bi)
            if k is None:
                k, nxt = nxt, nxt + 1
            last[k] = (i, b)
            row.append(k)
        ids.append(row)
    return ids


def bystanders(dets: list[list[np.ndarray]], ids: list[list[int]], fps: float, W: int, H: int) -> set[int]:
    """tracks of people who stay in one place for a long time (left out while anyone else moves).
    Judged on the box's centre-x and top edge (the head): the bottom and height change whenever
    the subject walks in front of them."""
    pts: dict[int, list[np.ndarray]] = {}
    for boxes, row in zip(dets, ids):
        for b, k in zip(boxes, row):
            pts.setdefault(k, []).append(np.asarray(b, np.float64))
    still, moving = set(), False
    for k, v in pts.items():
        a = np.array(v)
        sig = np.column_stack([(a[:, 0] + a[:, 2]) / 2 / W, a[:, 1] / H])
        spread = (np.percentile(sig, 95, axis=0) - np.percentile(sig, 5, axis=0)).max()
        if len(v) >= STILL_MIN_S * fps and spread < STILL_RANGE:
            still.add(k)
        elif spread >= STILL_RANGE:
            moving = True
    if not moving:
        return set()
    # pieces of the same bystander's track (broken where detection dropped them) count too
    med = {k: np.median(np.array(v), axis=0) for k, v in pts.items()}
    for k in list(pts):
        if k not in still and any(iou(med[k], med[s]) > 0.5 for s in still):
            still.add(k)
    return still


def track_video(models: Models, path: str, keys: list[str], progress=None) -> dict:
    """detect people in every frame, pick the subject (see link_tracks / bystanders), then pose them"""
    cap = cv2.VideoCapture(path)
    W = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    H = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30
    if not 5 <= fps <= 240:
        fps = 30
    # pass 1: detection only
    dets: list[list[np.ndarray]] = []
    while True:
        ok, img = cap.read()
        if not ok:
            break
        dets.append(models.detect(img))
        if progress:
            progress(len(dets) // 2)
    cap.release()
    n_frames = len(dets)
    ids = link_tracks(dets, fps)
    skip = bystanders(dets, ids, fps, W, H)
    # the subject in each frame: continue the chosen track where possible, else the tallest
    chosen: list[np.ndarray | None] = []
    cur = None
    for boxes, row in zip(dets, ids):
        cand = [(b, k) for b, k in zip(boxes, row) if k not in skip]
        pick = next(((b, k) for b, k in cand if k == cur), None)
        if pick is None and cand:
            pick = max(cand, key=lambda c: c[0][3] - c[0][1])
        chosen.append(pick[0] if pick else None)
        cur = pick[1] if pick else cur
    # pass 2: pose the subject
    cap = cv2.VideoCapture(path)
    out = {k: [] for k in keys}
    n = 0
    while n < n_frames:
        ok, img = cap.read()
        if not ok:
            break
        t = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
        box = chosen[n]
        for k in keys:
            if box is None:
                out[k].append([round(t, 4), None])
                continue
            kp, sc = models.pose_one(k, img, box)
            flat = np.column_stack([kp[:, 0] / W, kp[:, 1] / H, sc]).ravel()
            out[k].append([round(t, 4), [round(float(v), 5) for v in flat]])
        n += 1
        if progress:
            progress(n_frames // 2 + n // 2)
    return {k: {'W': W, 'H': H, 'frames': v} for k, v in out.items()}


def frame_count(path: str) -> int:
    cap = cv2.VideoCapture(path)
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    if n > 0:
        return n
    n = 0
    while cap.grab():
        n += 1
    return n


def track_session(models: Models, sdir: Path, keys: list[str], status: dict | None = None) -> float:
    """track both cameras of a session (in parallel) and write native-<model>.json; returns seconds taken"""
    t0 = time.time()
    videos = {}
    for v in ('side', 'front', 'video'):
        for ext in ('webm', 'mp4'):
            p = sdir / f'{v}.{ext}'
            if p.exists():
                videos[v] = str(p)
    if not videos:
        raise FileNotFoundError(f'no videos in {sdir}')
    total = sum(frame_count(p) for p in videos.values())
    done = {v: 0 for v in videos}
    results: dict = {}

    def run(v: str):
        def prog(n):
            done[v] = n
            if status is not None:
                status['progress'] = sum(done.values()) / max(1, total)
        results[v] = track_video(models, videos[v], keys, prog)

    threads = [threading.Thread(target=run, args=(v,)) for v in videos]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    took = time.time() - t0
    for k in keys:
        data = {
            'model': f'rtmpose-{k}',
            'seconds': round(took, 1),
            'views': {v: results[v][k] for v in videos},
        }
        tmp = sdir / f'.native-{k}.json.part'
        tmp.write_text(json.dumps(data, separators=(',', ':')))
        tmp.rename(sdir / f'native-{k}.json')
    return took


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('session', type=Path)
    ap.add_argument('--models', default='m,x')
    a = ap.parse_args()
    keys = a.models.split(',')
    models = Models(keys)
    took = track_session(models, a.session, keys)
    print(f'{a.session.name}: {took:.1f}s', flush=True)


if __name__ == '__main__':
    os.environ.setdefault('OMP_NUM_THREADS', '4')
    main()
