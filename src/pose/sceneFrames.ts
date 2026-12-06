import * as THREE from 'three'
import { LM, type Point, type Recording, type Side } from './landmarks'

/** Replay frames in three.js space (metres, y up). */
export interface SceneFrame {
  t: number
  p: THREE.Vector3[]
}

const FOOT = {
  left: [LM.L_HEEL, LM.L_TOE],
  right: [LM.R_HEEL, LM.R_TOE],
} as const
/** a foot must be this much lower (m) than the planted one to take over as the planted foot */
const CONTACT_SWITCH = 0.012
/** fastest plausible travel speed (m/s): larger jumps are tracking glitches */
const MAX_SPEED = 3

function gaussianSmooth(v: number[], sigma: number) {
  const r = Math.ceil(sigma * 3)
  return v.map((_, i) => {
    let s = 0
    let w = 0
    for (let k = -r; k <= r; k++) {
      const x = v[i + k]
      if (x === undefined) continue
      const g = Math.exp(-(k * k) / (2 * sigma * sigma))
      s += x * g
      w += g
    }
    return s / w
  })
}

/**
 * Scene-space frames (y up). Feet are kept in contact with the floor: every frame the lowest
 * heel/toe is put on the ground (so the hips bob as in real walking, instead of the feet
 * floating). With `travel`, the planted foot is pinned in place and the body moves over it,
 * so the skeleton walks forward through space instead of on a treadmill.
 */
export function toSceneFrames(rec: Recording, travel: boolean): SceneFrame[] {
  const conv = (pt: Point) => new THREE.Vector3(pt[0], -pt[1], -pt[2])
  const frames = rec.frames.map((f) => ({ t: f.t, p: f.world.map(conv) }))
  if (!frames.length) return frames

  // 1. ground contact: lowest foot point on the floor (lightly smoothed against jitter)
  const lowest = frames.map((f) => Math.min(...[...FOOT.left, ...FOOT.right].map((i) => f.p[i].y)))
  // 0.1 s: steady enough that switching feet does not jolt the body, while keeping the
  // natural ~4 cm hip rise and fall of each step
  const floor = gaussianSmooth(lowest, 3)
  frames.forEach((f, i) => f.p.forEach((v) => (v.y -= floor[i])))
  if (!travel) return frames

  // 2. which foot is planted: the lower one, with hysteresis so it doesn't flicker
  const height = (f: SceneFrame, side: Side) => Math.min(f.p[FOOT[side][0]].y, f.p[FOOT[side][1]].y)
  let planted: Side = height(frames[0], 'left') <= height(frames[0], 'right') ? 'left' : 'right'
  const plantedAt = frames.map((f) => {
    const other: Side = planted === 'left' ? 'right' : 'left'
    if (height(f, other) < height(f, planted) - CONTACT_SWITCH) planted = other
    return planted
  })

  // 3. root motion: the body moves by however much the planted foot slid relative to the hips
  const anchor = (f: SceneFrame, side: Side, out: THREE.Vector3) =>
    out.addVectors(f.p[FOOT[side][0]], f.p[FOOT[side][1]]).multiplyScalar(0.5)
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const rx = [0]
  const rz = [0]
  for (let i = 1; i < frames.length; i++) {
    const side = plantedAt[i - 1]
    anchor(frames[i - 1], side, a)
    anchor(frames[i], side, b)
    let dx = a.x - b.x
    let dz = a.z - b.z
    const max = MAX_SPEED * Math.max(1 / 60, frames[i].t - frames[i - 1].t)
    const d = Math.hypot(dx, dz)
    if (d > max) {
      dx *= max / d
      dz *= max / d
    }
    rx.push(rx[i - 1] + dx)
    rz.push(rz[i - 1] + dz)
  }
  frames.forEach((f, i) =>
    f.p.forEach((v) => {
      v.x += rx[i]
      v.z += rz[i]
    }),
  )
  return frames
}

