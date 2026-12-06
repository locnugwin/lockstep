"""Leg identity from appearance.

Pose models only know "a leg"; from the side, as the legs pass each other every step, they
mix up left and right. When the two legs look different (a prosthetic pylon next to a natural
shin, different trousers) the video says which is which. For every frame and camera, the
colour along each shin (knee to ankle) is compared with each leg's usual look, and the
labelling that fits best is kept:

  state 0  as tracked          state 1  knees swapped
  state 3  both swapped        state 2  feet swapped

chosen per frame with a Viterbi pass (switching labelling costs something, so one odd frame
doesn't flip it). Done for both the native keypoints and the browser's live keypoints. Clips
where the legs look alike (separation below MIN_SEPARATION) are left alone.

Writes legs.json:  {"separation": {view: d}, "views": {view: {"native": [state|null...],
"browser": [state|null...]}}}  (one entry per frame of each source's own track).

  python legid.py <session-dir>
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import cv2
import numpy as np

#: distance (Lab units) between the two legs' usual look below which nothing is changed
MIN_SEPARATION = 15.0
#: cost of changing the labelling between frames, in Lab distance units
SWITCH_COST = 25.0
#: cost per unit of joint movement between frames (normalised image coords, summed over both
#: knees and ankles): a relabelling must keep the joints moving smoothly, so a frame where one shin
#: hides the other (and its colour samples the wrong leg) can't flip labels the motion contradicts
MOTION_COST = 400.0
#: frames further apart than this give no motion evidence
MOTION_GAP_S = 0.2
#: keypoints below this confidence give no appearance evidence
MIN_SCORE = 0.3
#: cameras whose leg labels are checked (side views, where the legs cross every step)
APPEARANCE_VIEWS = ('side', 'video')
#: no evidence when a knee or ankle is this close to the frame edge (legs cut off) ...
EDGE = 0.03
#: ... or when the two knees (or the two ankles) are this close, as a fraction of frame height:
#: one leg hides the other and both shins sample the same pixels
OVERLAP = 0.035
#: a knee-only or foot-only relabel needs this much more colour evidence: it samples a line that
#: runs between the legs, through the background, and was often wrong in testing
HALF_SWAP_COST = 40.0
#: where along the shin (0 = knee, 1 = ankle) the colour is sampled
SAMPLES = np.linspace(0.25, 0.85, 10)

# (knee, ankle) per leg: Halpe for native, MediaPipe for the browser
KP = {'native': {'l': (13, 15), 'r': (14, 16)}, 'browser': {'l': (25, 27), 'r': (26, 28)}}
# states -> (left leg's knee side, left leg's ankle side)
STATES = {0: ('l', 'l'), 1: ('r', 'l'), 2: ('l', 'r'), 3: ('r', 'r')}
OTHER = {'l': 'r', 'r': 'l'}


def seg_colour(lab: np.ndarray, k: tuple[float, float], a: tuple[float, float]) -> np.ndarray | None:
    H, W = lab.shape[:2]
    pts = []
    for u in SAMPLES:
        x, y = int(k[0] + (a[0] - k[0]) * u), int(k[1] + (a[1] - k[1]) * u)
        if 2 <= x < W - 2 and 2 <= y < H - 2:
            pts.append(lab[y - 2 : y + 3, x - 2 : x + 3].reshape(-1, 3))
    return np.concatenate(pts).mean(0) if pts else None


def keypoints(source: str, frame) -> dict | None:
    """{'l': (knee xy, ankle xy), 'r': ...} in normalised image coords, or None"""
    if frame is None:
        return None
    out = {}
    for side, (k, a) in KP[source].items():
        if source == 'native':
            kx, ky, ks = frame[k * 3 : k * 3 + 3]
            ax, ay, as_ = frame[a * 3 : a * 3 + 3]
        else:
            kp, ap = frame[k], frame[a]
            kx, ky, ks, ax, ay, as_ = kp['x'], kp['y'], kp['visibility'], ap['x'], ap['y'], ap['visibility']
        if min(ks, as_) < MIN_SCORE:
            return None
        out[side] = ((kx, ky), (ax, ay))
    return out


def segments(lab: np.ndarray, kp: dict, W: int, H: int) -> dict | None:
    """colour of the 4 possible shins: (knee side, ankle side) -> Lab"""
    for side in 'lr':
        for x, y in kp[side]:
            if not (EDGE <= x <= 1 - EDGE and EDGE <= y <= 1 - EDGE):
                return None
    for j in (0, 1):
        (ax, ay), (bx, by) = kp['l'][j], kp['r'][j]
        if np.hypot((ax - bx) * W, (ay - by) * H) < OVERLAP * H:
            return None
    px = lambda p: (p[0] * W, p[1] * H)
    out = {}
    for ks in 'lr':
        for as_ in 'lr':
            c = seg_colour(lab, px(kp[ks][0]), px(kp[as_][1]))
            if c is None:
                return None
            out[(ks, as_)] = c
    return out


def labelled(kp: dict, state: int) -> np.ndarray:
    """knee and ankle of the left then right leg, under a labelling state"""
    lk, la = STATES[state]
    return np.array([kp[lk][0], kp[la][1], kp[OTHER[lk]][0], kp[OTHER[la]][1]], float)


def viterbi(costs: list[np.ndarray | None], kps: list[dict | None] | None = None,
            times: list[float] | None = None) -> list[int | None]:
    n = len(costs)
    if not n:
        return []
    acc = np.zeros(4)
    back = []
    base = np.full((4, 4), SWITCH_COST)
    np.fill_diagonal(base, 0)
    # flipping only knees or only feet is less likely than a clean whole-leg swap: a little extra
    for s in (1, 2):
        base[:, s] += SWITCH_COST * 0.25
    prev = None  # (index, time) of the last frame with keypoints
    for i, c in enumerate(costs):
        trans = base
        if kps is not None and kps[i] is not None:
            if prev is not None and (times is None or times[i] - prev[1] <= MOTION_GAP_S):
                a = [labelled(kps[prev[0]], s) for s in range(4)]
                b = [labelled(kps[i], s) for s in range(4)]
                move = np.array([[np.linalg.norm(a[p] - b[q], axis=1).sum() for q in range(4)] for p in range(4)])
                # relative to the cheapest way through, so smooth motion itself costs nothing
                trans = base + MOTION_COST * (move - move.min())
            prev = (i, times[i] if times else i)
        step = acc[:, None] + trans
        b_ = step.argmin(0)
        acc = step.min(0) + (c if c is not None else 0)
        back.append(b_)
    s = int(acc.argmin())
    path = [0] * n
    for i in range(n - 1, -1, -1):
        path[i] = s
        s = int(back[i][s])
    # frames with keypoints but no colour evidence follow the path through them; frames
    # without keypoints are left alone
    has = (lambda i: kps[i] is not None) if kps is not None else (lambda i: costs[i] is not None)
    return [p if has(i) else None for i, p in enumerate(path)]


def identify(sdir: Path) -> dict:
    S = json.loads((sdir / 'session.json').read_text())
    N = json.loads((sdir / 'native-x.json').read_text())
    result = {'separation': {}, 'views': {}}
    for view, nat in N['views'].items():
        # the front camera sees the legs side by side and rarely mixes them up; its appearance
        # cues (walking toward / away, feet overlapping) made things worse in testing
        if view not in APPEARANCE_VIEWS:
            continue
        W, H = nat['W'], nat['H']
        vid = next((sdir / f'{view}.{e}' for e in ('webm', 'mp4') if (sdir / f'{view}.{e}').exists()), None)
        if vid is None:
            continue
        times = [t for t, _ in nat['frames']]
        # browser frames on the video's clock, matched to the nearest video frame
        shift = (S['videoStart'][view] - S['recStart']) if S.get('videoStart') else 0
        raw = (S.get('raw') or {}).get(view) or (S.get('raw') if view == 'video' else None) or []
        want: dict[int, list[int]] = {}
        tarr = np.array(times)
        for bi, f in enumerate(raw):
            if f.get('img') is None:
                continue
            vi = int(np.abs(tarr - (f['t'] - shift)).argmin())
            want.setdefault(vi, []).append(bi)
        seg = {'native': [None] * len(times), 'browser': [None] * len(raw)}
        kps = {'native': [None] * len(times), 'browser': [None] * len(raw)}
        tms = {'native': times, 'browser': [f['t'] for f in raw]}
        cap = cv2.VideoCapture(str(vid))
        for vi in range(len(times)):
            ok, img = cap.read()
            if not ok:
                break
            lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB).astype(np.float32)
            kp = keypoints('native', nat['frames'][vi][1])
            if kp:
                seg['native'][vi] = segments(lab, kp, W, H)
                kps['native'][vi] = kp
            for bi in want.get(vi, []):
                kp = keypoints('browser', raw[bi]['img'])
                if kp:
                    seg['browser'][bi] = segments(lab, kp, W, H)
                    kps['browser'][bi] = kp
        cap.release()
        # each leg's usual look: the medians of the shins as tracked (most frames are right)
        straight = [s for s in seg['native'] if s]
        if len(straight) < 30:
            continue
        look = {side: np.median([s[(side, side)] for s in straight], 0) for side in 'lr'}
        sep = float(np.linalg.norm(look['l'] - look['r']))
        result['separation'][view] = round(sep, 1)
        if sep < MIN_SEPARATION:
            continue
        out = {}
        for source, segs in seg.items():
            costs = []
            for s in segs:
                if not s:
                    costs.append(None)
                    continue
                c = np.zeros(4)
                for st, (lk, la) in STATES.items():
                    # left leg = (lk knee, la ankle); right leg = the other two
                    c[st] = np.linalg.norm(s[(lk, la)] - look['l']) + np.linalg.norm(s[(OTHER[lk], OTHER[la])] - look['r'])
                c[1] += HALF_SWAP_COST
                c[2] += HALF_SWAP_COST
                costs.append(c)
            out[source] = viterbi(costs, kps[source], tms[source])
        result['views'][view] = out
    return result


def write(sdir: Path) -> dict:
    r = identify(sdir)
    tmp = sdir / '.legs.json.part'
    tmp.write_text(json.dumps(r, separators=(',', ':')))
    tmp.rename(sdir / 'legs.json')
    return r


if __name__ == '__main__':
    for p in sys.argv[1:]:
        r = write(Path(p))
        fixes = {v: {src: sum(1 for s in st if s) for src, st in d.items()} for v, d in r['views'].items()}
        print(Path(p).name, 'separation', r['separation'], 'relabelled frames', fixes)
