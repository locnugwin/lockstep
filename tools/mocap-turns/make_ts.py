"""Pack turn clips (from clips.py) into src/pose/turnClips.ts.

  python3 fk.py 69.asf 69_06.amc out_69_06.json      # CMU mocap -> joint positions
  python3 clips.py out_69_06.json clips_69_06.json   # -> 180-degree turns, MediaPipe space
  python3 make_ts.py clips_69_06.json clips_69_12.json

69.asf / 69_06.amc / 69_12.amc: http://mocap.cs.cmu.edu (subject 69). From 69_12 only the
tight pivot turns (< 1.6 s) are kept; 69_06's are walking U-turns.
"""
import base64, json, sys
import numpy as np

out = []
for path in sys.argv[1:]:
    name = path.split('clips_')[-1].split('.json')[0]
    for c in json.load(open(path))['clips']:
        if name == '69_12' and (c['turn'][1] - c['turn'][0]) / 30 >= 1.6:
            continue
        P = np.round(np.array(c['frames']) * 1000).astype('<i2')
        out.append({'src': name, 'turn': c['turn'], 'n': len(c['frames']), 'b64': base64.b64encode(P.tobytes()).decode()})
lines = [
    "// Generated from the CMU Graphics Lab Motion Capture Database (mocap.cs.cmu.edu), subject 69",
    "// (walk and turn around), trials 06 and 12. Each clip: one 180-degree turnaround with 1 s of",
    "// walking either side, 30 fps, 12 joints (see TURN_JOINTS) in millimetres as little-endian int16,",
    "// hip-centred, y down, the walker's left at +z when facing +x (MediaPipe world convention).",
    "// Regenerate with tools/mocap-turns (see make_ts.py).",
    "",
    "export const TURN_JOINTS = ['L_HIP', 'R_HIP', 'L_KNEE', 'R_KNEE', 'L_ANKLE', 'R_ANKLE', 'L_HEEL', 'R_HEEL', 'L_TOE', 'R_TOE', 'L_SHOULDER', 'R_SHOULDER'] as const",
    "",
    "/** `turn`: first and last frame of the turn itself; `n`: frames; `data`: base64 int16 mm */",
    "export const TURN_CLIPS: { src: string; turn: [number, number]; n: number; data: string }[] = [",
]
for c in out:
    lines.append(f"  {{ src: '{c['src']}', turn: [{c['turn'][0]}, {c['turn'][1]}], n: {c['n']}, data: '{c['b64']}' }},")
lines.append("]")
open('src/pose/turnClips.ts', 'w').write('\n'.join(lines) + '\n')
print(len(out), 'clips')
