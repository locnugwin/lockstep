import { LEG, LM, type Point, type PoseFrame, type Recording, type Side } from './landmarks'

/**
 * Synthetic gait in MediaPipe world-landmark format (metres, hip-centred, y down,
 * subject walking toward +x). Useful for testing the replay without a camera and
 * as a reference "healthy" pattern.
 */
export interface DemoOptions {
  seconds?: number
  fps?: number
  cadence?: number // steps per minute
  /** Simulate a prosthesis on this side: circumduction, hip hike, stiff knee. */
  prostheticSide?: Side
  /** peak knee bend (°) in swing on the prosthetic side; the sound side bends ~62° */
  prostheticSwingKneeDeg?: number
  /** times (s) the prosthetic knee gives way mid-stance, for testing the debrief */
  giveWayAt?: number[]
  /** turn around (walk back the other way) every this many seconds */
  turnEvery?: number
}

const THIGH = 0.44
const SHIN = 0.42
const HIP_HALF_WIDTH = 0.09
const deg = (d: number) => (d * Math.PI) / 180

export function makeDemoRecording({
  seconds = 6,
  fps = 30,
  cadence = 104,
  prostheticSide,
  prostheticSwingKneeDeg = 32,
  giveWayAt = [],
  turnEvery,
}: DemoOptions = {}): Recording {
  const strideHz = cadence / 120 // one stride = two steps
  const frames: PoseFrame[] = []

  for (let i = 0; i <= seconds * fps; i++) {
    const t = i / fps
    const pts: Point[] = Array.from({ length: 33 }, () => [0, 0, 0, 0.9])

    // trunk
    pts[LM.L_SHOULDER] = [0, -0.5, HIP_HALF_WIDTH * 1.9, 0.95]
    pts[LM.R_SHOULDER] = [0, -0.5, -HIP_HALF_WIDTH * 1.9, 0.95]

    for (const side of ['left', 'right'] as const) {
      const pro = side === prostheticSide
      // gait phase 0..1, 0 = heel strike; stance ≈ 0–0.6, swing ≈ 0.6–1
      const phase = (t * strideHz + (side === 'right' ? 0.5 : 0)) % 1
      const swing = phase > 0.6 ? Math.sin(((phase - 0.6) / 0.4) * Math.PI) : 0
      const stanceBump = phase < 0.6 ? Math.sin((phase / 0.6) * Math.PI) : 0

      // hip flexion: +ve = thigh forward. ~+25° at heel strike, ~-12° at toe-off.
      const hipFlex = deg(6 + 19 * Math.cos(2 * Math.PI * phase) * (pro ? 0.8 : 1))
      // knee flexion: loading bump in stance, big peak in swing (much smaller for a prosthetic knee)
      // a give-way: an extra bend for ~0.3 s while standing on the leg
      const giveWay = pro && phase < 0.6 ? giveWayAt.reduce((m, g) => Math.max(m, Math.exp(-(((t - g) / 0.1) ** 2))), 0) : 0
      const kneeFlex = deg((pro ? 4 : 15) * stanceBump + (pro ? prostheticSwingKneeDeg : 62) * swing + 28 * giveWay)

      const zSide = side === 'left' ? 1 : -1 // left side further from camera (+z)
      // hip hike on the swing side of a prosthetic user
      const hipY = pro ? -0.035 * swing : 0
      // circumduction: swing the foot outward (away from midline) during swing
      const outward = pro ? 0.11 * swing : 0.01 * swing

      const hip: Point = [0, hipY, zSide * HIP_HALF_WIDTH, 0.95]
      const kneeDir = hipFlex
      const shinDir = hipFlex - kneeFlex
      const knee: Point = [
        hip[0] + THIGH * Math.sin(kneeDir),
        hip[1] + THIGH * Math.cos(kneeDir),
        hip[2] + zSide * outward * 0.45,
        pro ? 0.55 : 0.92,
      ]
      const ankle: Point = [
        knee[0] + SHIN * Math.sin(shinDir),
        knee[1] + SHIN * Math.cos(shinDir),
        hip[2] + zSide * outward,
        pro ? 0.45 : 0.9,
      ]
      // foot pitches with the shank a little; toes up at heel strike, down at toe-off
      const footPitch = shinDir * 0.6 + deg(pro ? 0 : 10) * Math.sin(2 * Math.PI * phase)
      const heel: Point = [ankle[0] - 0.05, ankle[1] + 0.06, ankle[2], ankle[3]]
      const toe: Point = [
        ankle[0] + 0.17 * Math.cos(footPitch),
        ankle[1] + 0.06 - 0.17 * Math.sin(footPitch) * 0.5,
        ankle[2],
        ankle[3],
      ]

      const l = LEG[side]
      pts[l.hip] = hip
      pts[l.knee] = knee
      pts[l.ankle] = ankle
      pts[l.heel] = heel
      pts[l.toe] = toe
    }
    // walking back the other way: the whole body turns 180° about the vertical
    if (turnEvery && Math.floor(t / turnEvery) % 2 === 1) 
      for (const p of pts) {
        p[0] = -p[0]
        p[2] = -p[2]
      }
    frames.push({ t, world: pts })
  }
  return { frames, duration: seconds, createdAt: Date.now(), prostheticSide }
}
