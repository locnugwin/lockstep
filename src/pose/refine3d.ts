import { rigidBones, type Lm } from './cleanup'
import { LEG, LM, type Side } from './landmarks'

/**
 * Final clean-up of a 3-D recording (world landmarks: metres, hip-centred, y down, subject
 * facing +x with their left at +z), shared by the single-camera and two-camera paths:
 *
 *  1. resample to a steady frame rate (live recordings arrive at an irregular 15-30 fps)
 *  2. glitch frames (a leg bone suddenly much longer/shorter than usual, or a joint that
 *     jumps away for a frame and back) are refilled from the neighbouring frames instead
 *     of being shown stretched
 *  3. gentle per-joint smoothing over time (strongest on the hips, lightest on the feet)
 *  4. the person's own bone lengths, held constant (pelvis, thighs, shins)
 *  5. a steady pelvis: the hip line's per-step swing cut to a real pelvis' (see steadyPelvis)
 *  6. feet rebuilt as rigid feet: pointing the way the body faces (within a natural
 *     toe-out range), tilted up/down as measured but limited to what an ankle can do
 */

export interface WorldFrame {
  t: number
  world: Lm[]
}

const FPS = 30
/** longest hole (s) bridged by interpolation when resampling or refilling glitches */
const MAX_FILL = 0.5
/** a leg bone more than this fraction off its usual length marks a glitch */
const BONE_TOLERANCE = 0.3
/** a joint this far (m) from the midpoint of its neighbours in time is a one-frame spike */
const SPIKE_M = 0.12
/** Gaussian smoothing sigma in frames (at FPS) per joint group */
const SIGMA: Record<number, number> = {
  [LM.L_HIP]: 2.5,
  [LM.R_HIP]: 2.5,
  [LM.L_SHOULDER]: 2.5,
  [LM.R_SHOULDER]: 2.5,
  [LM.L_KNEE]: 1.6,
  [LM.R_KNEE]: 1.6,
  [LM.L_ANKLE]: 1.3,
  [LM.R_ANKLE]: 1.3,
}
const DEFAULT_SIGMA = 1.3
/** foot pitch limits (deg): toes up at heel strike, heel up at push-off */
const PITCH_MIN = -65
const PITCH_MAX = 35
/** how far a foot may turn out from the walking direction (deg) */
const MAX_TOE_OUT = 25

const SIDES: Side[] = ['left', 'right']
const legJoints = (s: Side) => [LEG[s].knee, LEG[s].ankle, LEG[s].heel, LEG[s].toe]
const dist = (a: Lm, b: Lm) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const median = (v: number[]) => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b)
  return s.length ? s[s.length >> 1] : NaN
}
const lerpLm = (a: Lm, b: Lm, u: number): Lm => ({
  x: a.x + (b.x - a.x) * u,
  y: a.y + (b.y - a.y) * u,
  z: a.z + (b.z - a.z) * u,
  visibility: Math.min(a.visibility, b.visibility),
})

export function refine3d(input: WorldFrame[], fps = FPS): WorldFrame[] {
  if (input.length < 3) return input
  let frames = resample(input, fps)
  frames = refillGlitches(frames, fps)
  frames = smooth(frames, fps)
  const solid = frames.filter((f): f is WorldFrame => !!f.world)
  rigidBones(solid.map((f) => ({ t: f.t, img: null, world: f.world })))
  // after the bone lengths: they are fitted hip-down, which would drag the hips back round
  steadyPelvis(solid, fps)
  rebuildFeet(solid, fps)
  return solid
}

type Slot = { t: number; world: Lm[] | null }

/** share of the hip line's per-step swing kept: tracked ~±30°, a real pelvis turns ~±5° */
const PELVIS_YAW_KEEP = 0.2
/** the slow part of the hip line's direction (where the body faces): smoothed over this (s) */
const PELVIS_BASE_S = 0.5

/**
 * Pose models place each hip partly from where its thigh points, so in a side view the hip
 * points slide forward and back with the legs (on your walks the left-right hip offset
 * follows the knees' with correlation 0.74 in the side camera, 0.94 in the front): the 3-D
 * pelvis seems to swing ~±30° and the hips ~±11 cm each step, where a real pelvis turns ~±5°
 * (~±2 cm). Neither camera can see that small rotation, so keep where the body faces (the
 * hip line smoothed over half a second, which still follows turns) and a fifth of the swing
 * about it, turning the hip line about its midpoint. Hip height and sideways tilt are kept.
 */
function steadyPelvis(frames: WorldFrame[], fps: number) {
  if (frames.length < 3) return
  const yawOf = (w: Lm[]) => Math.atan2(w[LM.R_HIP].z - w[LM.L_HIP].z, w[LM.R_HIP].x - w[LM.L_HIP].x)
  const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
  let acc = 0
  const yaw = frames.map((f, i) => (i ? (acc += wrap(yawOf(f.world) - yawOf(frames[i - 1].world))) : 0))
  const base = smoothSeries(yaw, PELVIS_BASE_S * fps)
  frames.forEach((f, i) => {
    const w = f.world
    const a = -(1 - PELVIS_YAW_KEEP) * (yaw[i] - base[i])
    const c = Math.cos(a)
    const s = Math.sin(a)
    const mx = (w[LM.L_HIP].x + w[LM.R_HIP].x) / 2
    const mz = (w[LM.L_HIP].z + w[LM.R_HIP].z) / 2
    for (const j of [LM.L_HIP, LM.R_HIP]) {
      const dx = w[j].x - mx
      const dz = w[j].z - mz
      w[j] = { ...w[j], x: mx + dx * c - dz * s, z: mz + dx * s + dz * c }
    }
  })
}

/** steady fps timeline; holes longer than MAX_FILL stay empty */
function resample(input: WorldFrame[], fps: number): Slot[] {
  const t0 = input[0].t
  const n = Math.floor((input[input.length - 1].t - t0) * fps) + 1
  const out: Slot[] = []
  let k = 0
  for (let i = 0; i < n; i++) {
    const t = t0 + i / fps
    while (k + 1 < input.length && input[k + 1].t <= t) k++
    const a = input[k]
    const b = input[k + 1]
    if (Math.abs(a.t - t) < 1e-6 || !b) out.push({ t, world: Math.abs(a.t - t) <= 0.5 / fps ? a.world : null })
    else if (b.t - a.t <= MAX_FILL) {
      const u = (t - a.t) / (b.t - a.t)
      out.push({ t, world: a.world.map((p, j) => lerpLm(p, b.world[j], u)) })
    } else out.push({ t, world: null })
  }
  return out
}

/** per leg: frames whose bones are far off their usual length, or with a one-frame spike */
function refillGlitches(frames: Slot[], fps: number): Slot[] {
  const out = frames.map((f) => ({ t: f.t, world: f.world ? f.world.map((p) => ({ ...p })) : null }))
  for (const s of SIDES) {
    const l = LEG[s]
    const thigh = median(out.map((f) => (f.world ? dist(f.world[l.hip], f.world[l.knee]) : NaN)))
    const shin = median(out.map((f) => (f.world ? dist(f.world[l.knee], f.world[l.ankle]) : NaN)))
    const bad = out.map((f, i) => {
      const w = f.world
      if (!w) return false
      const off = (len: number, ref: number) => Math.abs(len / ref - 1) > BONE_TOLERANCE
      if (off(dist(w[l.hip], w[l.knee]), thigh) || off(dist(w[l.knee], w[l.ankle]), shin)) return true
      const p = out[i - 1]?.world
      const q = out[i + 1]?.world
      if (!p || !q) return false
      return [l.knee, l.ankle].some((j) => dist(w[j], lerpLm(p[j], q[j], 0.5)) > SPIKE_M)
    })
    // refill each bad run from the good frames either side (if close enough in time)
    const maxRun = Math.round(MAX_FILL * fps)
    for (let i = 0; i < out.length; i++) {
      if (!bad[i]) continue
      let j = i
      while (j < out.length && bad[j]) j++
      const before = out[i - 1]?.world
      const after = out[j]?.world
      if (before && after && j - i <= maxRun) {
        for (let k = i; k < j; k++) {
          const u = (k - i + 1) / (j - i + 1)
          for (const idx of legJoints(s)) out[k].world![idx] = lerpLm(before[idx], after[idx], u)
        }
      }
      i = j
    }
  }
  return out
}

/** Gaussian smoothing per joint within each continuous run of frames */
function smooth(frames: Slot[], fps: number): Slot[] {
  const k = fps / FPS
  const out = frames.map((f) => ({ t: f.t, world: f.world ? f.world.map((p) => ({ ...p })) : null }))
  const nJ = frames.find((f) => f.world)?.world!.length ?? 0
  for (let j = 0; j < nJ; j++) {
    const sigma = (SIGMA[j] ?? DEFAULT_SIGMA) * k
    const r = Math.ceil(sigma * 3)
    for (let i = 0; i < frames.length; i++) {
      if (!frames[i].world) continue
      let sx = 0
      let sy = 0
      let sz = 0
      let w = 0
      for (let d = -r; d <= r; d++) {
        const q = frames[i + d]?.world
        if (!q) {
          if (d < 0) {
            sx = sy = sz = w = 0 // a hole: restart the window after it
            continue
          }
          break
        }
        const g = Math.exp(-(d * d) / (2 * sigma * sigma))
        sx += q[j].x * g
        sy += q[j].y * g
        sz += q[j].z * g
        w += g
      }
      if (w > 0) out[i].world![j] = { ...out[i].world![j], x: sx / w, y: sy / w, z: sz / w }
    }
  }
  return out
}

/** Gaussian smoothing of a scalar series (NaN = unknown, filled from neighbours) */
function smoothSeries(v: number[], sigma: number) {
  const r = Math.ceil(sigma * 3)
  return v.map((_, i) => {
    let s = 0
    let w = 0
    for (let d = -r; d <= r; d++) {
      const x = v[i + d]
      if (x === undefined || !Number.isFinite(x)) continue
      const g = Math.exp(-(d * d) / (2 * sigma * sigma))
      s += x * g
      w += g
    }
    return w > 0 ? s / w : NaN
  })
}

/**
 * Rigid feet: the person's own foot length, ankle height and heel position; pointing the way
 * the body faces (measured direction allowed within MAX_TOE_OUT); pitch as measured, where
 * the foot is seen well, limited to an ankle's range and smoothed.
 */
function rebuildFeet(frames: WorldFrame[], fps: number) {
  const UP = { x: 0, y: -1, z: 0 } // world y points down
  // one foot size for both feet (measured, kept to anatomical proportions of the shin)
  const both = (fn: (w: Lm[], l: (typeof LEG)[Side]) => number) =>
    median(frames.flatMap((f) => SIDES.map((s) => fn(f.world, LEG[s]))))
  const shin = both((w, l) => dist(w[l.knee], w[l.ankle]))
  let L = both((w, l) => dist(w[l.heel], w[l.toe]))
  if (!(L > 0.45 * shin && L < 0.8 * shin)) L = 0.6 * shin
  const ankleH = Math.min(0.25 * shin, Math.max(0.12 * shin, both((w, l) => ankleHeight(w, l))))
  const heelBack = 0.22 * L // ankle sits ~1/5 of the foot length in front of the heel
  for (const s of SIDES) {
    const l = LEG[s]

    const yaw: number[] = []
    const pitch: number[] = []
    for (const f of frames) {
      const w = f.world
      // walking direction: perpendicular to the hip line (left hip at +z when facing +x)
      const lx = w[LM.L_HIP].x - w[LM.R_HIP].x
      const lz = w[LM.L_HIP].z - w[LM.R_HIP].z
      const body = Math.atan2(-lx, lz) // angle of (lz, -lx) in the x-z plane
      const dx = w[l.toe].x - w[l.heel].x
      const dz = w[l.toe].z - w[l.heel].z
      const horiz = Math.hypot(dx, dz)
      const seen = dist(w[l.heel], w[l.toe]) > 0.6 * L && horiz > 0.3 * L
      let y = body
      if (seen) {
        const meas = Math.atan2(dz, dx)
        let d = meas - body
        d = Math.atan2(Math.sin(d), Math.cos(d))
        // a measured direction pointing backwards is a heel/toe mix-up: ignore it
        if (Math.abs(d) < Math.PI / 2) y = body + Math.max(-1, Math.min(1, d / ((MAX_TOE_OUT * Math.PI) / 180))) * ((MAX_TOE_OUT * Math.PI) / 180)
      }
      yaw.push(Math.atan2(Math.sin(y), Math.cos(y)))
      const up = -(w[l.toe].y - w[l.heel].y)
      pitch.push(seen ? (Math.atan2(up, horiz) * 180) / Math.PI : NaN)
    }
    // smooth yaw via its unit vector (no wrap-around jumps), pitch directly
    const k = fps / FPS
    const cy = smoothSeries(yaw.map(Math.cos), 2 * k)
    const sy = smoothSeries(yaw.map(Math.sin), 2 * k)
    const pz = smoothSeries(
      pitch.map((p) => (Number.isFinite(p) ? Math.max(PITCH_MIN, Math.min(PITCH_MAX, p)) : p)),
      1.5 * k,
    )
    frames.forEach((f, i) => {
      const w = f.world
      const a = Math.atan2(sy[i], cy[i])
      const p = ((Number.isFinite(pz[i]) ? pz[i] : 0) * Math.PI) / 180
      const fwd = { x: Math.cos(a), y: 0, z: Math.sin(a) }
      // foot axis u (heel -> toe) and the foot's own "up" n, in the vertical plane of fwd
      const u = { x: fwd.x * Math.cos(p) + UP.x * Math.sin(p), y: UP.y * Math.sin(p), z: fwd.z * Math.cos(p) }
      const n = { x: -fwd.x * Math.sin(p), y: UP.y * Math.cos(p), z: -fwd.z * Math.sin(p) }
      const A = w[l.ankle]
      const heel = {
        x: A.x - n.x * ankleH - u.x * heelBack,
        y: A.y - n.y * ankleH - u.y * heelBack,
        z: A.z - n.z * ankleH - u.z * heelBack,
      }
      w[l.heel] = { ...w[l.heel], ...heel }
      w[l.toe] = { ...w[l.toe], x: heel.x + u.x * L, y: heel.y + u.y * L, z: heel.z + u.z * L }
    })
  }
}

/** how far the ankle sits above the heel-toe line */
function ankleHeight(w: Lm[], l: { ankle: number; heel: number; toe: number }) {
  const H = w[l.heel]
  const T = w[l.toe]
  const A = w[l.ankle]
  const ux = T.x - H.x
  const uy = T.y - H.y
  const uz = T.z - H.z
  const L = Math.hypot(ux, uy, uz)
  if (L < 1e-4) return NaN
  const ax = A.x - H.x
  const ay = A.y - H.y
  const az = A.z - H.z
  const along = (ax * ux + ay * uy + az * uz) / L
  return Math.sqrt(Math.max(0, ax * ax + ay * ay + az * az - along * along))
}
