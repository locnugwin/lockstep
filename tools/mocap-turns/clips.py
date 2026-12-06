"""Extract 180-degree turnarounds from CMU mocap (FK output) as MediaPipe-style clips.
Output: hip-centred, y down, metres, 30 fps, subject's left at +z when facing +x."""
import json, math, sys
import numpy as np
SRC, OUT = sys.argv[1], sys.argv[2]
F = json.load(open(SRC))['frames']
fps = 120
J = lambda n: np.array([f[n] for f in F], float)
hipL, hipR = J('lhipjoint'), J('rhipjoint')
kneeL, kneeR = J('lfemur'), J('rfemur')
ankL, ankR = J('ltibia'), J('rtibia')
ballL, ballR = J('lfoot'), J('rfoot')
toeL, toeR = J('ltoes'), J('rtoes')
thor = J('thorax')
up = np.array([0, 1, 0.])
def heel(ank, ball):
    u = ball - ank; u /= np.linalg.norm(u, axis=1, keepdims=True)
    l = np.cross(u, up); l /= np.linalg.norm(l, axis=1, keepdims=True)
    n = np.cross(l, u)  # foot's own "up"
    n *= np.sign((n * up).sum(1, keepdims=True))
    return ank - u * 0.06 - n * 0.055
heelL, heelR = heel(ankL, ballL), heel(ankR, ballR)
mid = (hipL + hipR) / 2
lat = hipL - hipR
latn = lat / np.linalg.norm(lat, axis=1, keepdims=True)
shL = thor + latn * 0.18 + up * 0.05
shR = thor - latn * 0.18 + up * 0.05
pts = np.stack([hipL, hipR, kneeL, kneeR, ankL, ankR, heelL, heelR, toeL, toeR, shL, shR], 1) - mid[:, None]
# y up -> y down, then fix handedness so the left is +z when facing +x
pts[..., 1] *= -1
fwd = (pts[:, 8] + pts[:, 9] - pts[:, 6] - pts[:, 7])  # toes - heels
l = pts[:, 0] - pts[:, 1]
# facing +x with left +z  <=>  fwd_x*l_z - fwd_z*l_x > 0
hand = np.sign(np.median(fwd[:, 0] * l[:, 2] - fwd[:, 2] * l[:, 0]))
if hand < 0: pts[..., 2] *= -1
# root travel (horizontal), same transform
root = mid.copy(); root[:, 1] *= -1
if hand < 0: root[:, 2] *= -1
# pelvis yaw (unwrapped, smoothed) to find turns
L = pts[:, 0] - pts[:, 1]
yaw = np.unwrap(np.arctan2(-L[:, 0], L[:, 2]))  # heading = (l_z, -l_x)
k = np.exp(-0.5 * (np.arange(-30, 31) / 10) ** 2); k /= k.sum()
ys = np.convolve(np.pad(yaw, 30, mode='edge'), k, 'valid')
clips = []
i, n = 0, len(ys)
while i < n:
    j = next((j for j in range(i + 1, min(n, i + 360)) if abs(ys[j] - ys[i]) > math.radians(150)), None)
    if j is None: i += 6; continue
    tot = ys[min(n - 1, j + 120)] - ys[i]
    p05 = next(q for q in range(i, n) if abs(ys[q] - ys[i]) > 0.05 * abs(tot))
    p95 = next((q for q in range(i, n) if abs(ys[q] - ys[i]) > 0.95 * abs(tot)), n - 1)
    a, b = p05 - fps, p95 + fps  # 1 s of walking either side
    if a >= 0 and b < n:
        sel = np.arange(a, b + 1, fps // 30)
        clips.append({
            'turn': [int((p05 - a) // (fps // 30)), int((p95 - a) // (fps // 30))],
            'sweep': round(float(ys[p95] - ys[p05]), 3),
            'frames': [[round(float(v), 3) for v in pts[s].ravel()] for s in sel],
            'root': [[round(float(root[s, 0] - root[a, 0]), 3), round(float(root[s, 2] - root[a, 2]), 3)] for s in sel],
        })
    i = p95 + 120
print(len(clips), [(c['turn'], c['sweep'], len(c['frames'])) for c in clips], 'hand', hand)
json.dump({'fps': 30, 'joints': ['L_HIP','R_HIP','L_KNEE','R_KNEE','L_ANKLE','R_ANKLE','L_HEEL','R_HEEL','L_TOE','R_TOE','L_SHOULDER','R_SHOULDER'], 'clips': clips}, open(OUT, 'w'), separators=(',', ':'))
