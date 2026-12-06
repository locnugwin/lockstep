import * as THREE from 'three'
import { gaitMetrics, type GaitResult, type Turn } from './gaitMetrics'
import { LEG, LM, type Point, type Recording, type Side } from './landmarks'
import { mocapTurns } from './mocapTurns'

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
/** a foot this much higher (m) than the other is swinging, whatever the heel strikes say */
const LIFTED = 0.03
/** share of sideways travel kept within a pass (sway from foot to foot, not drift) */
const SIDEWAYS_KEEP = 0.5
/** fastest plausible travel speed (m/s): larger jumps are tracking glitches */
const MAX_SPEED = 3
/** a heel strike decides the planted foot for at most this long (s), e.g. into a turn */
const MAX_STEP_S = 1.2

/** closest the knees / ankles may come sideways (m, centre to centre, across the pelvis).
 * Walking keeps the knees >= ~13 cm apart (5th percentile over our sessions); closer than
 * this the leg meshes pass through each other, which is a tracking error (mostly in turns). */
const KNEE_GAP = 0.12
const ANKLE_GAP = 0.07

/**
 * Pushes legs that cross or pass through each other back apart, along the pelvis's left-right
 * axis. The swinging leg moves (the planted foot stays put); when neither is clearly planted
 * both give way equally. The push is widened and smoothed over time so legs ease apart.
 */
function uncrossLegs(frames: SceneFrame[], plantedIn: (Side | null)[]) {
  const n = frames.length
  const axes = frames.map((f) => {
    const a = f.p[LM.L_HIP].clone().sub(f.p[LM.R_HIP])
    a.y = 0
    return a.lengthSq() > 1e-6 ? a.normalize() : new THREE.Vector3(1, 0, 0)
  })
  const gap = (i: number, l: number, r: number) => frames[i].p[l].dot(axes[i]) - frames[i].p[r].dot(axes[i])
  const deficit = (want: number, l: number, r: number) => {
    const d = frames.map((_, i) => Math.max(0, want - gap(i, l, r)))
    // widen (so smoothing does not undershoot the peak), then smooth
    const R = 4
    const wide = d.map((_, i) => Math.max(...d.slice(Math.max(0, i - R), i + R + 1)))
    return gaussianSmooth(wide, 2)
  }
  const knee = deficit(KNEE_GAP, LM.L_KNEE, LM.R_KNEE)
  const ankle = deficit(ANKLE_GAP, LM.L_ANKLE, LM.R_ANKLE)
  const height = (f: SceneFrame, side: Side) => Math.min(f.p[FOOT[side][0]].y, f.p[FOOT[side][1]].y)
  for (let i = 0; i < n; i++) {
    const dk = knee[i]
    const da = Math.max(ankle[i], dk * 0.6)
    if (dk < 1e-4 && da < 1e-4) continue
    const f = frames[i]
    const lh = height(f, 'left')
    const rh = height(f, 'right')
    const planted = plantedIn[i] ?? (Math.abs(lh - rh) > 0.02 ? (lh < rh ? 'left' : 'right') : null)
    // share of the push taken by each leg (+axis is to the body's left)
    const share = { left: planted === 'left' ? 0 : planted === 'right' ? 1 : 0.5, right: 0 }
    share.right = 1 - share.left
    for (const side of ['left', 'right'] as const) {
      const sign = side === 'left' ? 1 : -1
      const leg = LEG[side]
      f.p[leg.knee].addScaledVector(axes[i], sign * share[side] * dk)
      for (const j of [leg.ankle, ...FOOT[side]]) f.p[j].addScaledVector(axes[i], sign * share[side] * da)
    }
  }
}

/** within a walking pass, how far (rad) the body may face away from the pass direction */
const FACING_MAX = (12 * Math.PI) / 180
/** foot direction relative to the way the body faces (rad): toe-in limit, toe-out limit */
const FOOT_IN_MAX = (15 * Math.PI) / 180
const FOOT_OUT_MAX = (30 * Math.PI) / 180

/** which way the body faces (scene xz, unit): across the hips, signed to agree with the feet */
function bodyForward(f: SceneFrame, out: THREE.Vector3): THREE.Vector3 {
  const lat = f.p[LM.L_HIP].clone().sub(f.p[LM.R_HIP])
  out.set(-lat.z, 0, lat.x)
  const feet = f.p[LM.L_TOE].clone().sub(f.p[LM.L_HEEL]).add(f.p[LM.R_TOE]).sub(f.p[LM.R_HEEL])
  if (out.x * feet.x + out.z * feet.z < 0) out.multiplyScalar(-1)
  const l = Math.hypot(out.x, out.z)
  return l > 1e-6 ? out.divideScalar(l) : out.set(1, 0, 0)
}

const rotateAboutY = (v: THREE.Vector3, c: THREE.Vector3, a: number) => {
  const x = v.x - c.x
  const z = v.z - c.z
  const cs = Math.cos(a)
  const sn = Math.sin(a)
  v.x = c.x + x * cs + z * sn
  v.z = c.z - x * sn + z * cs
}

/**
 * Anatomy the tracking can break, put back in the replay:
 *  - while walking a pass the body faces along it (the hips' facing is smoothed and kept within
 *    FACING_MAX), so tracking wobble doesn't swing the whole body to odd directions;
 *  - each foot points within FOOT_IN_MAX / FOOT_OUT_MAX of that facing;
 *  - the knee is a hinge: it bends forward, in the plane of the hip, ankle and the way the
 *    leg faces (no sideways flare, no bending backwards); bone lengths are kept.
 */
function legShape(frames: SceneFrame[], passes: GaitResult['passes']) {
  const n = frames.length
  const fwd = frames.map((f) => bodyForward(f, new THREE.Vector3()))
  // 1. facing within passes
  const yaw = fwd.map((v) => Math.atan2(v.z, v.x))
  for (const p of passes) {
    const idx = frames.map((f, i) => (f.t >= p.t0 && f.t <= p.t1 ? i : -1)).filter((i) => i >= 0)
    if (idx.length < 10) continue
    // the pass direction: circular mean of the facing over the pass
    let sx = 0
    let sz = 0
    for (const i of idx) {
      sx += Math.cos(yaw[i])
      sz += Math.sin(yaw[i])
    }
    const ref = Math.atan2(sz, sx)
    const dev = idx.map((i) => wrap(yaw[i] - ref))
    const smooth = gaussianSmooth(dev, 4).map((d) => Math.max(-FACING_MAX, Math.min(FACING_MAX, d)))
    // fade the correction in and out at the pass ends (turns are handled elsewhere)
    idx.forEach((i, k) => {
      const edge = Math.min(1, (frames[i].t - p.t0) / 0.3, (p.t1 - frames[i].t) / 0.3)
      const rot = (smooth[k] - dev[k]) * Math.max(0, edge)
      if (Math.abs(rot) < 1e-4) return
      const f = frames[i]
      const c = f.p[LM.L_HIP].clone().add(f.p[LM.R_HIP]).multiplyScalar(0.5)
      // scene yaw atan2(z, x) grows when rotating by -a with rotateAboutY's convention
      for (const v of f.p) rotateAboutY(v, c, -rot)
      fwd[i] = bodyForward(f, fwd[i])
    })
  }
  const u = new THREE.Vector3()
  const off = new THREE.Vector3()
  const kf = new THREE.Vector3()
  for (let i = 0; i < n; i++) {
    const f = frames[i]
    const F = fwd[i]
    const left = new THREE.Vector3(F.z, 0, -F.x) // body's left in scene (y up)
    // sign check: the left hip should be on this side
    if (left.dot(f.p[LM.L_HIP].clone().sub(f.p[LM.R_HIP])) < 0) left.multiplyScalar(-1)
    for (const side of ['left', 'right'] as const) {
      const l = LEG[side]
      // 2. foot direction
      const heel = f.p[l.heel]
      const toe = f.p[l.toe]
      const ankle = f.p[l.ankle]
      const fx = toe.x - heel.x
      const fz = toe.z - heel.z
      if (Math.hypot(fx, fz) > 1e-3) {
        const out = side === 'left' ? left : left.clone().multiplyScalar(-1)
        // angle from the body's facing toward this foot's outside
        const ang = Math.atan2(fx * out.x + fz * out.z, fx * F.x + fz * F.z)
        const lim = Math.max(-FOOT_IN_MAX, Math.min(FOOT_OUT_MAX, ang))
        if (lim !== ang) {
          // rotate the foot about the ankle; turning toward "out" is +angle
          const turn = lim - ang
          const sgn = Math.sign(out.x * F.z - out.z * F.x) || 1
          for (const j of [l.heel, l.toe]) rotateAboutY(f.p[j], ankle, sgn * turn)
        }
      }
      // 3. hinge knee
      const hip = f.p[l.hip]
      u.subVectors(ankle, hip)
      const len = u.length()
      if (len < 1e-3) continue
      u.divideScalar(len)
      off.subVectors(f.p[l.knee], hip)
      const along = off.dot(u)
      off.addScaledVector(u, -along)
      const bend = off.length()
      // the way this knee points: the body's facing, turned with the foot (up to its limits)
      kf.set(f.p[l.toe].x - f.p[l.heel].x, 0, f.p[l.toe].z - f.p[l.heel].z)
      if (kf.lengthSq() < 1e-6) kf.copy(F)
      kf.normalize().add(F).normalize()
      kf.addScaledVector(u, -kf.dot(u))
      if (kf.lengthSq() < 1e-6) continue
      kf.normalize()
      f.p[l.knee].copy(hip).addScaledVector(u, along).addScaledVector(kf, bend)
    }
  }
}

/** a stance knee bent past this (°) is carrying the body down: the floor goes under that foot */
const BUCKLE_FLOOR_DEG = 25
/** ...if that foot is within this (m) of the lowest one (else the tracking is off) */
const BUCKLE_FLOOR_REACH = 0.12

function buckleFloor(frames: SceneFrame[], gait: GaitResult, lowest: number[]): number[] {
  const stanceAt = stanceTest(gait)
  const flex = kneeFlex
  const sole = (f: SceneFrame, side: Side) => Math.min(f.p[FOOT[side][0]].y, f.p[FOOT[side][1]].y)
  return frames.map((f, i) => {
    let best = lowest[i]
    for (const side of ['left', 'right'] as const) {
      if (!stanceAt(side, f.t) || flex(f, side) < BUCKLE_FLOOR_DEG) continue
      const s = sole(f, side)
      if (s - lowest[i] < BUCKLE_FLOOR_REACH) best = Math.max(best, s)
    }
    return best
  })
}

/** most the tracked hip line may tilt sideways (°): a pelvis drops about ±5° in normal walking */
const PELVIS_TILT_MAX = 5
/** pelvis dip toward a buckling leg (°) per degree its stance knee bends past the person's usual */
const BUCKLE_TILT_PER_DEG = 0.25
/** deepest that dip (°) */
const BUCKLE_TILT_MAX = 8
/** a foot this close to the floor (m) is planted, and stays put when the pelvis tilts */
const PLANTED_SOLE = 0.03

/** knee re-solved for where its hip and ankle are now, keeping both bone lengths and the way it bends */
function resolveKnee(f: SceneFrame, side: Side, thigh: number, shin: number, bend: THREE.Vector3) {
  const l = LEG[side]
  const hip = f.p[l.hip]
  const u = f.p[l.ankle].clone().sub(hip)
  const d = Math.max(1e-3, Math.min(thigh + shin - 1e-4, u.length()))
  u.normalize()
  const b = bend.clone().addScaledVector(u, -bend.dot(u))
  if (b.lengthSq() < 1e-8) return
  b.normalize()
  const a = (thigh * thigh - shin * shin + d * d) / (2 * d)
  const h = Math.sqrt(Math.max(0, thigh * thigh - a * a))
  f.p[l.knee].copy(hip).addScaledVector(u, a).addScaledVector(b, h)
}

/**
 * The pelvis' sideways tilt. The hip keypoints are the tracker's guess under clothing and
 * barely show it, so: keep what they say within a normal range (±PELVIS_TILT_MAX), and when a
 * stance knee bends past that leg's usual stance bend (a buckle), dip the pelvis toward it in
 * proportion, up to BUCKLE_TILT_MAX. The stance hip stays where its leg holds it; the other
 * hip swings up or down about it, its leg carried along (a planted foot stays on the floor,
 * its knee taking up the difference).
 */
function pelvisTilt(frames: SceneFrame[], gait: GaitResult) {
  const n = frames.length
  if (n < 10) return
  const fps = (n - 1) / Math.max(1e-3, frames[n - 1].t - frames[0].t)
  const stance = stanceTest(gait)
  const inPass = (t: number) => gait.passes.some((p) => t >= p.t0 && t <= p.t1)
  const usual = {} as Record<Side, number>
  for (const side of ['left', 'right'] as const) {
    const v = frames.filter((f) => inPass(f.t) && stance(side, f.t)).map((f) => kneeFlex(f, side)).sort((a, b) => a - b)
    usual[side] = v.length ? v[Math.floor(v.length * 0.5)] : 180
  }
  const deg = 180 / Math.PI
  // + = left hip lower
  const tilt = (f: SceneFrame) => {
    const L = f.p[LM.L_HIP]
    const R = f.p[LM.R_HIP]
    return Math.asin(Math.max(-1, Math.min(1, (R.y - L.y) / Math.max(1e-6, L.distanceTo(R))))) * deg
  }
  const now = frames.map(tilt)
  const kept = gaussianSmooth(now, 0.1 * fps).map((v) => Math.max(-PELVIS_TILT_MAX, Math.min(PELVIS_TILT_MAX, v)))
  const dip = gaussianSmooth(
    frames.map((f) => {
      if (!inPass(f.t)) return 0
      let d = 0
      for (const side of ['left', 'right'] as const) {
        if (!stance(side, f.t)) continue
        const extra = kneeFlex(f, side) - usual[side]
        if (extra > 0) d += (side === 'left' ? 1 : -1) * Math.min(BUCKLE_TILT_MAX, extra * BUCKLE_TILT_PER_DEG)
      }
      return d
    }),
    0.1 * fps,
  )
  const sole = (f: SceneFrame, side: Side) => Math.min(f.p[FOOT[side][0]].y, f.p[FOOT[side][1]].y)
  frames.forEach((f, i) => {
    const target = kept[i] + dip[i]
    if (Math.abs(target - now[i]) < 0.05) return
    // pivot on the stance leg (the lower foot where neither or both are in stance)
    const ls = stance('left', f.t)
    const rs = stance('right', f.t)
    const pivot: Side = ls !== rs ? (ls ? 'left' : 'right') : sole(f, 'left') <= sole(f, 'right') ? 'left' : 'right'
    const other: Side = pivot === 'left' ? 'right' : 'left'
    const P = f.p[LEG[pivot].hip]
    const O = f.p[LEG[other].hip]
    const v = O.clone().sub(P)
    const len = v.length()
    const flat = new THREE.Vector3(v.x, 0, v.z)
    if (flat.lengthSq() < 1e-8) return
    flat.normalize()
    // elevation of the other hip seen from the pivot: + tilt (left lower) raises the right hip
    const e = (pivot === 'left' ? target : -target) / deg
    const move = P.clone().addScaledVector(flat, len * Math.cos(e)).add(new THREE.Vector3(0, len * Math.sin(e), 0)).sub(O)
    const l = LEG[other]
    const thigh = O.distanceTo(f.p[l.knee])
    const shin = f.p[l.knee].distanceTo(f.p[l.ankle])
    const bend = f.p[l.knee].clone().sub(O)
    const planted = sole(f, other) < PLANTED_SOLE
    O.add(move)
    if (planted) {
      // the foot stays; the knee takes up the change (the foot rises only if the leg can't reach)
      const reach = f.p[l.ankle].distanceTo(O) - (thigh + shin - 1e-3)
      if (reach > 0) {
        const up = f.p[l.ankle].clone().sub(O).normalize().multiplyScalar(-reach)
        for (const j of [l.ankle, l.heel, l.toe]) f.p[j].add(up)
      }
      resolveKnee(f, other, thigh, shin, bend)
    } else for (const j of [l.knee, l.ankle, l.heel, l.toe]) f.p[j].add(move)
  })
}

/** whether a leg is in stance at time t, from the gait events */
function stanceTest(gait: GaitResult) {
  const ev = gait.events.slice().sort((a, b) => a.t - b.t)
  return (side: Side, t: number) => {
    let last: 'heelStrike' | 'toeOff' | null = null
    for (const e of ev) {
      if (e.t > t) break
      if (e.side === side) last = e.kind
    }
    return last === 'heelStrike'
  }
}

/** knee bend (°, 0 = straight) */
function kneeFlex(f: SceneFrame, side: Side) {
  const l = LEG[side]
  const a = f.p[l.hip].clone().sub(f.p[l.knee])
  const b = f.p[l.ankle].clone().sub(f.p[l.knee])
  return 180 - (a.angleTo(b) * 180) / Math.PI
}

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
export function toSceneFrames(
  rec: Recording,
  travel: boolean,
  /** `raw`: draw the tracking as it is (no rigid prosthetic foot, turn animation or steadied trunk) */
  opts: { prosthetic?: Side | null; gait?: GaitResult; raw?: boolean } = {},
): SceneFrame[] {
  const gait = opts.gait ?? gaitMetrics(rec)
  const conv = (pt: Point) => new THREE.Vector3(pt[0], -pt[1], -pt[2])
  let worlds = rec.frames.map((f) => f.world)
  /** which foot the turn animation keeps on the floor, where it decides */
  let plantedIn: (Side | null)[] = []
  if (!opts.raw) {
    if (opts.prosthetic) worlds = rigidProstheticFoot(rec, worlds, opts.prosthetic)
    // turnarounds from real motion capture; any it can't fit are redrawn from the tracking
    const mocap = mocapTurns(rec, worlds, gait.turns)
    const rest = gait.turns.filter((t) => !mocap.used.some((u) => u.turn === t))
    const turned = animateTurns(rec, mocap.worlds, rest, gait.values.walkingSpeed?.value ?? 0.8)
    worlds = turned.worlds
    plantedIn = turned.planted.map((p, i) => mocap.planted[i] ?? p)
    worlds = steadyTrunk(rec, worlds, gait.turns)
  }
  const frames = rec.frames.map((f, i) => ({ t: f.t, p: worlds[i].map(conv) }))
  if (!frames.length) return frames
  if (!opts.raw) {
    legShape(frames, gait.passes)
    uncrossLegs(frames, plantedIn)
  }

  // 1. ground contact: lowest foot point on the floor (lightly smoothed against jitter)
  let lowest = frames.map((f) => Math.min(...[...FOOT.left, ...FOOT.right].map((i) => f.p[i].y)))
  // ...except when a leg is buckling: the body comes down onto that bent leg's foot (the
  // tracking tends to hold a buckling foot a few cm up while the other, straight leg is
  // still near the floor, which would keep the hips from dropping as they really do)
  if (!opts.raw) lowest = buckleFloor(frames, gait, lowest)
  // 0.1 s: steady enough that switching feet does not jolt the body, while keeping the
  // natural ~4 cm hip rise and fall of each step
  const floor = gaussianSmooth(lowest, 3)
  frames.forEach((f, i) => f.p.forEach((v) => (v.y -= floor[i])))
  if (!opts.raw) pelvisTilt(frames, gait)
  // nothing goes through the floor: a foot below it is lifted onto it
  if (!opts.raw)
    for (const f of frames)
      for (const side of ['left', 'right'] as const) {
        const l = LEG[side]
        const under = -Math.min(f.p[l.heel].y, f.p[l.toe].y)
        if (under <= 0) continue
        const hip = f.p[l.hip]
        const knee = f.p[l.knee]
        const thigh = hip.distanceTo(knee)
        const shin = knee.distanceTo(f.p[l.ankle])
        // the way the knee points now, to bend it the same way after the lift
        const u0 = f.p[l.ankle].clone().sub(hip).normalize()
        const bendDir = knee.clone().sub(hip)
        bendDir.addScaledVector(u0, -bendDir.dot(u0))
        for (const j of [l.ankle, l.heel, l.toe]) f.p[j].y += under
        // knee re-solved for the raised ankle, keeping both bone lengths
        const u = f.p[l.ankle].clone().sub(hip)
        const d = Math.max(1e-3, Math.min(thigh + shin - 1e-4, u.length()))
        u.normalize()
        bendDir.addScaledVector(u, -bendDir.dot(u))
        if (bendDir.lengthSq() < 1e-8) continue
        bendDir.normalize()
        const a = (thigh * thigh - shin * shin + d * d) / (2 * d)
        const h = Math.sqrt(Math.max(0, thigh * thigh - a * a))
        knee.copy(hip).addScaledVector(u, a).addScaledVector(bendDir, h)
      }
  if (!travel) return frames

  // 2. which foot is planted: from the heel strikes found by the gait analysis (a foot is
  // planted from its heel strike until the other foot's), where it found them; elsewhere
  // (turns, unsure stretches) the lower foot, with hysteresis so it doesn't flicker. Foot
  // height alone is too noisy: the feet are within a centimetre or two for much of a step.
  const strikes = gait.events.filter((e) => e.kind === 'heelStrike')

  const height = (f: SceneFrame, side: Side) => Math.min(f.p[FOOT[side][0]].y, f.p[FOOT[side][1]].y)
  let planted: Side = height(frames[0], 'left') <= height(frames[0], 'right') ? 'left' : 'right'
  let k = 0
  const plantedAt = frames.map((f, i) => {
    while (k + 1 < strikes.length && strikes[k + 1].t <= f.t) k++
    // in a redrawn turn, the turn knows which foot is down
    const fixed = plantedIn[i]
    if (fixed) return (planted = fixed)
    const s = strikes[k]
    const other: Side = s?.side === 'left' ? 'right' : 'left'
    // ...unless that foot is clearly off the floor (a missed heel strike of the other foot)
    if (s && s.t <= f.t && f.t - s.t < MAX_STEP_S && height(f, s.side) < height(f, other) + LIFTED) {
      planted = s.side
      return planted
    }
    const swap: Side = planted === 'left' ? 'right' : 'left'
    if (height(f, swap) < height(f, planted) - CONTACT_SWITCH) planted = swap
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
    // within a pass the body only travels forward: a stance foot that seems to slide forward
    // (a heel strike found a frame early, tracking jitter) must not push it back
    const pass = gait.passes.find((p) => frames[i].t >= p.t0 && frames[i].t <= p.t1)
    if (pass) {
      const hx = pass.heading[0]
      const hz = -pass.heading[1] // scene z is the recording's -z
      const along = dx * hx + dz * hz
      const across = -dx * hz + dz * hx
      const fwd = Math.max(0, along)
      dx = fwd * hx - across * hz * SIDEWAYS_KEEP
      dz = fwd * hz + across * hx * SIDEWAYS_KEEP
    }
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


// ---------------------------------------------------------------------------
// Recording-space helpers (MediaPipe world: metres, hip-centred, y down)
// ---------------------------------------------------------------------------
type V3 = [number, number, number]
const sub = (a: Point | V3, b: Point | V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1
  return [a[0] / l, a[1] / l, a[2] / l]
}
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const median = (v: number[]) => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b)
  return s.length ? s[s.length >> 1] : NaN
}
const dist = (a: Point | V3, b: Point | V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/**
 * A prosthetic foot has no working ankle: lock the foot to the pylon at the angle it usually
 * makes (median over the reliable frames), so it moves as one rigid piece with the shank
 * instead of flexing with tracking noise.
 */
function rigidProstheticFoot(rec: Recording, worlds: Point[][], side: Side): Point[][] {
  const l = LEG[side]
  const frameOf = (w: Point[]) => {
    const u = norm(sub(w[l.ankle], w[l.knee]))
    const lat0 = sub(w[LM.R_HIP], w[LM.L_HIP])
    const lat = norm(sub(lat0, u.map((x) => x * dot(lat0, u)) as V3))
    return [u, lat, cross(u, lat)] as const
  }
  const offs = { heel: [[], [], []] as number[][], toe: [[], [], []] as number[][] }
  worlds.forEach((w, i) => {
    if (rec.frames[i].lowConfidence) return
    const axes = frameOf(w)
    for (const k of ['heel', 'toe'] as const) {
      const d = sub(w[l[k]], w[l.ankle])
      axes.forEach((ax, j) => offs[k][j].push(dot(d, ax)))
    }
  })
  if (offs.heel[0].length < 10) return worlds
  const fixed = { heel: offs.heel.map(median), toe: offs.toe.map(median) }
  return worlds.map((w) => {
    const axes = frameOf(w)
    const out = w.slice()
    for (const k of ['heel', 'toe'] as const) {
      const p: Point = [w[l.ankle][0], w[l.ankle][1], w[l.ankle][2], w[l[k]][3]]
      axes.forEach((ax, j) => {
        for (let c = 0; c < 3; c++) p[c] += ax[c] * fixed[k][j]
      })
      out[l[k]] = p
    }
    return out
  })
}

/** rotate a pose about the vertical through the hip centre (the origin) */
function rotate(w: Point[], angle: number): Point[] {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return w.map((p) => [p[0] * c - p[2] * s, p[1], p[0] * s + p[2] * c, p[3]])
}

function lerpPose(a: Point[], b: Point[], k: number): Point[] {
  return a.map((p, i) => [p[0] + (b[i][0] - p[0]) * k, p[1] + (b[i][1] - p[1]) * k, p[2] + (b[i][2] - p[2]) * k, p[3]])
}

const ease = (x: number) => {
  const t = Math.min(1, Math.max(0, x))
  return t * t * (3 - 2 * t)
}

interface Body {
  thigh: Record<Side, number>
  shin: Record<Side, number>
  foot: Record<Side, number>
  /** ankle above the sole */
  ankleH: Record<Side, number>
}

function bodySize(worlds: Point[][]): Body {
  const m = (f: (w: Point[], l: (typeof LEG)[Side]) => number) =>
    ({ left: median(worlds.map((w) => f(w, LEG.left))), right: median(worlds.map((w) => f(w, LEG.right))) }) as Record<Side, number>
  return {
    thigh: m((w, l) => dist(w[l.hip], w[l.knee])),
    shin: m((w, l) => dist(w[l.knee], w[l.ankle])),
    foot: m((w, l) => dist(w[l.heel], w[l.toe])),
    ankleH: m((w, l) => Math.max(0.03, Math.max(w[l.heel][1], w[l.toe][1]) - w[l.ankle][1])),
  }
}

const at = (o: V3 | Point, ...terms: [V3, number][]): Point => {
  const p: Point = [o[0], o[1], o[2], 1]
  for (const [v, k] of terms) for (let c = 0; c < 3; c++) p[c] += v[c] * k
  return p
}

/** knee for a hip and ankle: two-bone IK, bending toward `f` (knees point over the toes) */
function kneeIK(hip: Point, ankle: Point, f: V3, thigh: number, shin: number): Point {
  const d = Math.max(1e-3, dist(hip, ankle))
  const a = Math.min(thigh, (thigh ** 2 - shin ** 2 + d * d) / (2 * d))
  const h = Math.sqrt(Math.max(0, thigh ** 2 - a * a))
  const u = norm(sub(ankle, hip))
  const perp = norm(sub(f, u.map((x) => x * dot(f, u)) as V3))
  return at(hip, [u, a], [perp, h])
}

/** Standing upright facing `heading` (unit [x, z]): hips level, shoulders above them. */
function standing(w: Point[], heading: [number, number]): Point[] {
  const f: V3 = [heading[0], 0, heading[1]]
  const down: V3 = [0, 1, 0]
  // the person's left, from the pose itself (so a mirrored skeleton stays mirrored)
  const lat0 = sub(w[LM.L_HIP], w[LM.R_HIP])
  const left = norm(sub(lat0, f.map((x) => x * dot(lat0, f)) as V3))
  const halfHip = Math.max(0.06, dist(w[LM.L_HIP], w[LM.R_HIP]) / 2)
  const halfSh = Math.max(0.1, dist(w[LM.L_SHOULDER], w[LM.R_SHOULDER]) / 2)
  const torso = Math.max(0.3, dist(mid3(w[LM.L_SHOULDER], w[LM.R_SHOULDER]), mid3(w[LM.L_HIP], w[LM.R_HIP])))
  const hy: V3 = [0, (w[LM.L_HIP][1] + w[LM.R_HIP][1]) / 2, 0]
  const out = w.slice()
  for (const side of ['left', 'right'] as const) {
    const sgn = side === 'left' ? 1 : -1
    out[LEG[side].hip] = at(hy, [left, sgn * halfHip])
    out[side === 'left' ? LM.L_SHOULDER : LM.R_SHOULDER] = at(hy, [left, sgn * halfSh], [down, -torso])
  }
  return out
}

const mid3 = (a: Point, b: Point): V3 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]

/** walking direction of a pose (unit [x, z]): the way the feet point */
function poseHeading(w: Point[]): [number, number] {
  const x = w[LM.L_TOE][0] + w[LM.R_TOE][0] - w[LM.L_HEEL][0] - w[LM.R_HEEL][0]
  const z = w[LM.L_TOE][2] + w[LM.R_TOE][2] - w[LM.L_HEEL][2] - w[LM.R_HEEL][2]
  const l = Math.hypot(x, z) || 1
  return [x / l, z / l]
}

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const SIDES = ['left', 'right'] as const

/** one foot stepping during a turn: off the ground from t0 to t1, up to `lift` (m) */
interface Swing {
  side: Side
  t0: number
  t1: number
  lift: number
}

/** a foot this much higher than the other (m) is stepping */
const LIFT_MIN = 0.025
/** step height when the tracking doesn't show one (m) */
const TURN_LIFT = 0.06
/** made-up turns: about one step per this much turning, and per this many seconds */
const TURN_PER_STEP = (70 * Math.PI) / 180
const MIN_STEP_S = 0.32
/** a step takes at least this long (s): the lift the tracking sees is only its middle */
const MIN_SWING_S = 0.3
/** seconds over which the tracked walk hands over to the turn animation and back */
const TURN_BLEND = 0.12
/** the heel sits this far behind the ankle (m) */
const HEEL_BACK = 0.05
/** share of the turn (start, end) spent stopped: slowing before it, speeding up after */
const TURN_STOP = [0.45, 0.55] as const
/** a step lands ahead of the hip by about this many seconds of walking */
const STEP_LEAD_S = 0.3
/** a planted foot swivels on its ball with this share of the body's turning, up to PIVOT_MAX */
const PIVOT_SHARE = 0.35
const PIVOT_MAX = (40 * Math.PI) / 180
/** a stepping foot's heel rises first, its toes come up before landing (m) */
const HEEL_RAISE = 0.05
const TOE_RAISE = 0.03
/** the hips dip this much (m) mid-turn: knees soften */
const TURN_CROUCH = 0.025

/** the lowest point of each foot (y down, so the larger y) */
const footLow = (w: Point[], side: Side) => Math.max(w[LEG[side].heel][1], w[LEG[side].toe][1])

/**
 * The steps taken in a turn, from the tracking: stretches where one foot is clearly higher
 * than the other. Even when the joints are poor, which foot is off the ground is usually right.
 */
function trackedSwings(F: Recording['frames'], worlds: Point[][], i0: number, i1: number): Swing[] {
  const d = gaussianSmooth(
    worlds.slice(i0, i1 + 1).map((w) => footLow(w, 'right') - footLow(w, 'left')),
    1,
  ) // > 0: the left foot is up
  const out: Swing[] = []
  for (let k = 0; k < d.length; ) {
    if (Math.abs(d[k]) < LIFT_MIN) {
      k++
      continue
    }
    const side: Side = d[k] > 0 ? 'left' : 'right'
    let j = k
    let peak = 0
    while (j < d.length && Math.sign(d[j]) === Math.sign(d[k]) && Math.abs(d[j]) >= LIFT_MIN / 2) peak = Math.max(peak, Math.abs(d[j++]))
    const sw = { side, t0: F[i0 + k].t, t1: F[i0 + j - 1].t, lift: Math.min(0.1, Math.max(0.035, peak)) }
    const last = out[out.length - 1]
    if (last && last.side === side) {
      last.t1 = sw.t1
      last.lift = Math.max(last.lift, sw.lift)
    } else if (sw.t1 - sw.t0 >= 0.1) out.push(sw)
    k = j
  }
  return out
}

// ---------------------------------------------------------------------------
// Tracked turns with the feet cleaned up (footskate clean-up, as in Kovar, Schreiner &
// Gleicher 2002): when the tracking saw the turn, its body motion is the most human-looking
// turn there is; only its feet are unusable (they slide, sink, float and change length). So
// keep the tracked body, find when each foot is on the floor, solve the body's path so those
// feet stay put, and rebuild the legs (rigid feet, knees by IK) to reach them.
// ---------------------------------------------------------------------------
/** tracking either side of a turn (s) that the clean-up also covers, and blends over */
const HYB_PAD = 0.35
const HYB_BLEND = 0.25
/** a foot within this of the floor (m) is on it */
const CONTACT_TOL = 0.025
/** shortest believable time on the floor, and off it (s) */
const MIN_CONTACT_S = 0.12
const MIN_LIFT_S = 0.12
/** a "planted" foot whose tracked position drifts this far (m) actually stepped */
const SLIDE_SPLIT = 0.09
/** a quick shuffle step takes this long (s) */
const SHUFFLE_S = 0.24
/** the stepping foot clears the floor by at least this much mid-step (m) */
const SWING_CLEAR = 0.03
const SWING_MAX = 0.12
/** ...plus this share of the step's length */
const STEP_LIFT = 0.08
/** the body's path over the floor is smoothed over this (s) */
const PATH_SMOOTH_S = 0.12
/** a foot pivots on its ball (share of the foot from the heel) */
const BALL = 0.72
/** use the tracking when it saw at least this share of the turn, with this few unsure frames */
const HYB_MIN_SWEEP = 0.6
/** a foot points at most this far off the body's heading (toe-out) */
const TOE_OUT_MAX = (35 * Math.PI) / 180
/** planted legs reach at most this share of their length (knees soft, ~20° bent) */
const HYB_REACH = 0.98
const HYB_MAX_UNSURE = 0.3

type XZ = [number, number]
const footYaw = (w: Point[], side: Side) => Math.atan2(w[LEG[side].toe][2] - w[LEG[side].heel][2], w[LEG[side].toe][0] - w[LEG[side].heel][0])
/** unwrap an angle series so it has no 2π jumps */
const unwrap = (a: number[]) => {
  const out = a.slice()
  for (let i = 1; i < out.length; i++) out[i] = out[i - 1] + wrap(out[i] - out[i - 1])
  return out
}
/** runs of equal values: [value, first index, last index] */
function runs(v: boolean[]): [boolean, number, number][] {
  const out: [boolean, number, number][] = []
  v.forEach((x, i) => {
    const last = out[out.length - 1]
    if (last && last[0] === x) last[2] = i
    else out.push([x, i, i])
  })
  return out
}

/**
 * Redraw one turn from its tracking with clean feet. Returns false (and changes nothing) when
 * the tracking didn't see the turn well enough; the synthetic turn is drawn instead.
 */
function trackedTurn(
  F: Recording['frames'],
  worlds: Point[][],
  out: Point[][],
  planted: (Side | null)[],
  tr: Turn,
  i0: number,
  i1: number,
  body: Body,
): boolean {
  // was the turn seen? (enough of its sweep, few unsure frames)
  let swept = 0
  let unsure = 0
  const hipYaw = (w: Point[]) => Math.atan2(w[LM.R_HIP][2] - w[LM.L_HIP][2], w[LM.R_HIP][0] - w[LM.L_HIP][0])
  for (let i = i0 + 1; i <= i1; i++) swept += wrap(hipYaw(worlds[i]) - hipYaw(worlds[i - 1]))
  for (let i = i0; i <= i1; i++) if (F[i].lowConfidence) unsure++
  if (Math.sign(swept) !== Math.sign(tr.angle) || Math.abs(swept) < HYB_MIN_SWEEP * Math.abs(tr.angle)) return false
  if (unsure / (i1 - i0 + 1) > HYB_MAX_UNSURE) return false

  const a = Math.max(0, F.findIndex((f) => f.t >= F[i0].t - HYB_PAD))
  let b = F.findIndex((f) => f.t > F[i1].t + HYB_PAD)
  b = b < 0 ? F.length - 1 : b - 1
  const n = b - a + 1
  if (n < 8) return false
  const fps = (n - 1) / Math.max(1e-3, F[b].t - F[a].t)
  const W = worlds.slice(a, b + 1)

  // 1. when is each foot on the floor? (y is down: the floor is the lowest sole)
  const sole = (w: Point[], side: Side) => footLow(w, side)
  const floorT = gaussianSmooth(W.map((w) => Math.max(sole(w, 'left'), sole(w, 'right'))), 2)
  const height = {} as Record<Side, number[]>
  for (const side of SIDES) height[side] = gaussianSmooth(W.map((w, k) => Math.max(0, floorT[k] - sole(w, side))), 1)
  const contact = {} as Record<Side, boolean[]>
  for (const side of SIDES) contact[side] = height[side].map((h) => h < CONTACT_TOL)
  // someone walking always has a foot down: the lower one
  for (let k = 0; k < n; k++)
    if (!contact.left[k] && !contact.right[k]) contact[height.left[k] <= height.right[k] ? 'left' : 'right'][k] = true
  // drop flickers: too-short lifts are contact, too-short contacts are lifts (if the other foot is down)
  for (const side of SIDES) {
    const other = contact[side === 'left' ? 'right' : 'left']
    for (const [on, s0, s1] of runs(contact[side])) {
      const dur = (s1 - s0 + 1) / fps
      if (!on && dur < MIN_LIFT_S) for (let k = s0; k <= s1; k++) contact[side][k] = true
      else if (on && dur < MIN_CONTACT_S && s0 > 0 && s1 < n - 1) {
        let ok = true
        for (let k = s0; k <= s1; k++) ok &&= other[k]
        if (ok) for (let k = s0; k <= s1; k++) contact[side][k] = false
      }
    }
  }

  // tracked ball of each foot, relative to the hips (x, z), lightly smoothed (tracking jitter
  // would otherwise shake the stepping foot)
  const ballOf = (w: Point[], side: Side): XZ => {
    const h = w[LEG[side].heel]
    const t = w[LEG[side].toe]
    return [h[0] + (t[0] - h[0]) * BALL, h[2] + (t[2] - h[2]) * BALL]
  }
  const ballS = {} as Record<Side, XZ[]>
  for (const side of SIDES) {
    const xs = gaussianSmooth(W.map((w) => ballOf(w, side)[0]), 1.5)
    const zs = gaussianSmooth(W.map((w) => ballOf(w, side)[1]), 1.5)
    ballS[side] = xs.map((x, k) => [x, zs[k]])
  }
  const ballRel = (k: number, side: Side): XZ => ballS[side][k]
  // where the body faces (from the hip line, steadier than the feet), signed by the feet
  const hipFwd = W.map((w): XZ => {
    const lx = w[LM.L_HIP][0] - w[LM.R_HIP][0]
    const lz = w[LM.L_HIP][2] - w[LM.R_HIP][2]
    const l = Math.hypot(lx, lz) || 1
    return [lz / l, -lx / l]
  })
  let agree = 0
  W.forEach((w, k) => {
    for (const side of SIDES) agree += Math.cos(footYaw(w, side) - Math.atan2(hipFwd[k][1], hipFwd[k][0]))
  })
  const heading = unwrap(hipFwd.map(([x, z]) => (agree >= 0 ? Math.atan2(z, x) : Math.atan2(-z, -x))))
  // each foot points within a natural toe-out of the body (tracked heel/toe can swap ends)
  const yawT = {} as Record<Side, number[]>
  for (const side of SIDES)
    yawT[side] = gaussianSmooth(
      W.map((w, k) => heading[k] + Math.max(-TOE_OUT_MAX, Math.min(TOE_OUT_MAX, wrap(footYaw(w, side) - heading[k])))),
      2,
    )

  // 2. the body's path: a foot on the floor doesn't move, so the hips move opposite to it
  const solvePath = () => {
    const raw: XZ[] = [[0, 0]]
    let last: XZ = [0, 0]
    for (let k = 1; k < n; k++) {
      let dx = 0
      let dz = 0
      let m = 0
      for (const side of SIDES) {
        if (!contact[side][k] || !contact[side][k - 1]) continue
        const p = ballRel(k, side)
        const q = ballRel(k - 1, side)
        dx -= p[0] - q[0]
        dz -= p[1] - q[1]
        m++
      }
      const max = MAX_SPEED / fps
      if (m) {
        last = [dx / m, dz / m]
        const d = Math.hypot(last[0], last[1])
        if (d > max) last = [(last[0] * max) / d, (last[1] * max) / d]
      }
      const [px, pz] = raw[k - 1]
      raw.push([px + last[0], pz + last[1]])
    }
    const sx = gaussianSmooth(raw.map((p) => p[0]), PATH_SMOOTH_S * fps)
    const sz = gaussianSmooth(raw.map((p) => p[1]), PATH_SMOOTH_S * fps)
    return sx.map((x, k) => [x, sz[k]] as XZ)
  }
  let path = solvePath()
  // a "planted" foot that drifts or turns further than a foot pivots really took a low, quick
  // step: give it one where it moved most (a few rounds: a long pivot can hide several)
  for (let round = 0; round < 3; round++) {
    let changed = false
    for (const side of SIDES)
      for (const [on, s0, s1] of runs(contact[side])) {
        if (!on || s1 - s0 < 6) continue
        const wb = (k: number): XZ => {
          const r = ballRel(k, side)
          return [path[k][0] + r[0], path[k][1] + r[1]]
        }
        const p0 = wb(s0)
        const p1 = wb(s1)
        const drift = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / SLIDE_SPLIT
        const turn = Math.abs(yawT[side][s1] - yawT[side][s0]) / PIVOT_MAX
        if (drift < 1 && turn < 1) continue
        let kMax = s0 + 1
        let vMax = -1
        for (let k = s0 + 3; k <= s1 - 3; k++) {
          const u = wb(k)
          const v = wb(k - 1)
          const sp = Math.hypot(u[0] - v[0], u[1] - v[1]) / SLIDE_SPLIT + Math.abs(yawT[side][k] - yawT[side][k - 1]) / PIVOT_MAX
          if (sp > vMax) [vMax, kMax] = [sp, k]
        }
        if (vMax < 0) continue
        const half = Math.round((SHUFFLE_S * fps) / 2)
        const other = contact[side === 'left' ? 'right' : 'left']
        for (let k = Math.max(s0 + 1, kMax - half); k <= Math.min(s1 - 1, kMax + half); k++)
          if (other[k]) {
            contact[side][k] = false
            changed = true
          }
      }
    if (!changed) break
  }
  // a step lasts long enough to look like one (the tracking sees only its middle): grow short
  // lifts into the floor time either side, while the other foot is down
  for (const side of SIDES) {
    const other = contact[side === 'left' ? 'right' : 'left']
    for (const [on, s0, s1] of runs(contact[side])) {
      if (on) continue
      const grow = Math.ceil((MIN_SWING_S * fps - (s1 - s0 + 1)) / 2)
      for (let g = 1; g <= grow; g++) {
        if (s0 - g > 0 && other[s0 - g]) contact[side][s0 - g] = false
        if (s1 + g < n - 1 && other[s1 + g]) contact[side][s1 + g] = false
      }
    }
  }
  // what's left of a step too short to be one is floor time again
  for (const side of SIDES)
    for (const [on, s0, s1] of runs(contact[side]))
      if (!on && (s1 - s0 + 1) / fps < MIN_SWING_S / 2) for (let k = s0; k <= s1; k++) contact[side][k] = true
  path = solvePath()

  // 3. each stretch on the floor: where the ball stays (pivoting on it as the body turns)
  type Foot = { x: number; z: number; yaw: number }
  const plant = {} as Record<Side, (Foot | null)[]>
  for (const side of SIDES) {
    plant[side] = new Array(n).fill(null)
    for (const [on, s0, s1] of runs(contact[side])) {
      if (!on) continue
      const xs: number[] = []
      const zs: number[] = []
      for (let k = s0; k <= s1; k++) {
        const r = ballRel(k, side)
        xs.push(path[k][0] + r[0])
        zs.push(path[k][1] + r[1])
      }
      // at the ends of the clean-up, where the tracking has it (so the walk either side joins
      // on without the feet skating); elsewhere where it mostly was
      const e = s0 === 0 ? 0 : s1 === n - 1 ? xs.length - 1 : -1
      const x = e < 0 ? median(xs) : xs[e]
      const z = e < 0 ? median(zs) : zs[e]
      // a planted foot swivels with the tracked foot, but only on its ball, and calmly (about
      // its last direction when the clean-up ends there, so the walk joins on)
      const y0 = yawT[side][e === xs.length - 1 && s0 > 0 ? s1 : s0]
      for (let k = s0; k <= s1; k++) plant[side][k] = { x, z, yaw: y0 + Math.max(-PIVOT_MAX, Math.min(PIVOT_MAX, yawT[side][k] - y0)) }
    }
  }

  // 4. feet in between: the tracked step, bent to leave and land where the planted feet are
  const foot = {} as Record<Side, (Foot & { lift: number; u: number })[]>
  for (const side of SIDES) {
    foot[side] = []
    const track = (k: number): Foot => {
      const r = ballRel(k, side)
      return { x: path[k][0] + r[0], z: path[k][1] + r[1], yaw: yawT[side][k] }
    }
    for (const [on, s0, s1] of runs(contact[side])) {
      if (on) {
        for (let k = s0; k <= s1; k++) foot[side][k] = { ...plant[side][k]!, lift: 0, u: -1 }
        continue
      }
      const kA = s0 - 1
      const kB = s1 + 1
      const from = kA >= 0 ? plant[side][kA]! : track(s0)
      const to = kB < n ? plant[side][kB]! : track(s1)
      const tA = kA >= 0 ? track(kA) : track(s0)
      const tB = kB < n ? track(kB) : track(s1)
      const c0 = { x: from.x - tA.x, z: from.z - tA.z, yaw: wrap(from.yaw - tA.yaw) }
      const c1 = { x: to.x - tB.x, z: to.z - tB.z, yaw: wrap(to.yaw - tB.yaw) }
      // longer steps lift higher
      const clear = Math.min(SWING_MAX, SWING_CLEAR + STEP_LIFT * Math.hypot(to.x - from.x, to.z - from.z))
      for (let k = s0; k <= s1; k++) {
        const u = (k - kA) / (kB - kA)
        const e = ease(u)
        const tk = track(k)
        foot[side][k] = {
          x: tk.x + c0.x + (c1.x - c0.x) * e,
          z: tk.z + c0.z + (c1.z - c0.z) * e,
          yaw: tk.yaw + c0.yaw + (c1.yaw - c0.yaw) * e,
          // the tracked height, at least a clearing step, easing off and onto the floor
          lift: Math.min(SWING_MAX, Math.max(height[side][k], clear)) * Math.sin(Math.PI * u) ** 0.8,
          u,
        }
      }
    }
  }

  // 5. the floor under the hips: where the feet are, no lower than the planted legs reach
  const ground = floorT.map((g, k) => {
    let lim = Infinity
    for (const side of SIDES) {
      if (!contact[side][k]) continue
      const hip = W[k][LEG[side].hip]
      const f = foot[side][k]
      const b = BALL * body.foot[side] - HEEL_BACK
      const ax = f.x - path[k][0] - Math.cos(f.yaw) * b
      const az = f.z - path[k][1] - Math.sin(f.yaw) * b
      const L = HYB_REACH * (body.thigh[side] + body.shin[side])
      const dh = Math.hypot(ax - hip[0], az - hip[2])
      lim = Math.min(lim, hip[1] + Math.sqrt(Math.max(0.36 * L * L, L * L - dh * dh)) + body.ankleH[side])
    }
    return Math.min(g, lim)
  })
  // smooth, but never deeper than the planted legs reach (a straight leg would snap bent)
  const R = 8
  const floor = gaussianSmooth(
    ground.map((_, k) => Math.min(...ground.slice(Math.max(0, k - R), k + R + 1))),
    3,
  )

  // 6. rebuild the legs, back in hip-centred coordinates, and blend with the walk either side
  for (let k = 0; k < n; k++) {
    const i = a + k
    const pose = W[k].slice()
    for (const side of SIDES) {
      const l = LEG[side]
      const f = foot[side][k]
      const fw: V3 = [Math.cos(f.yaw), 0, Math.sin(f.yaw)]
      const b = BALL * body.foot[side] - HEEL_BACK
      const ax = f.x - path[k][0] - fw[0] * b
      const az = f.z - path[k][1] - fw[2] * b
      const sole = floor[k] - f.lift
      // the heel rises as a step starts, the toes come up as it lands
      const heelUp = f.u >= 0 && f.u < 0.5 ? HEEL_RAISE * Math.sin(Math.PI * (f.u / 0.5)) : 0
      const toeUp = f.u >= 0.5 ? TOE_RAISE * Math.sin(Math.PI * ((f.u - 0.5) / 0.5)) : 0
      const heel: Point = [ax - fw[0] * HEEL_BACK, sole - heelUp, az - fw[2] * HEEL_BACK, 1]
      const toe: Point = [heel[0] + fw[0] * body.foot[side], sole - toeUp, heel[2] + fw[2] * body.foot[side], 1]
      const ankle: Point = [ax, Math.min(heel[1], toe[1]) - body.ankleH[side], az, 1]
      // the knee bends over the toes (the tracked knee flips sides of a near-straight leg)
      const hip = pose[l.hip]
      pose[l.ankle] = ankle
      pose[l.heel] = heel
      pose[l.toe] = toe
      pose[l.knee] = kneeIK(hip, ankle, fw, body.thigh[side], body.shin[side])
    }
    const t = F[i].t
    const w = Math.min(ease((t - F[a].t) / HYB_BLEND), ease((F[b].t - t) / HYB_BLEND))
    out[i] = lerpPose(out[i], pose, w)
    // the foot that carries the body here (keep the same one while it stays down)
    if (w > 0.5) {
      const prev = planted[i - 1]
      planted[i] = prev && contact[prev][k] ? prev : contact.left[k] && (!contact.right[k] || height.left[k] <= height.right[k]) ? 'left' : 'right'
    }
  }
  return true
}

/**
 * Tracking is poor through a turnaround (the body faces a camera, legs hide each other), and
 * gait isn't measured there anyway, so each turn is redrawn, following the video:
 *  - the body turns when, as fast as, and the way round the tracked hips turned (when the
 *    tracking shows a clear turn; otherwise smoothly over the turn's time);
 *  - the feet step when the tracking shows them off the ground (or, if it doesn't, about one
 *    step per 70° of turning, starting with the unweighted foot); planted feet stay put, each
 *    step lands under its hip facing the new way, and each foot's last step lands where the
 *    tracking has it at the end of the turn;
 *  - the knees bend to reach the feet, the shoulders lead the hips slightly, and the walk
 *    blends into and out of the animation.
 */
function animateTurns(rec: Recording, worlds: Point[][], turns: Turn[], speed: number): { worlds: Point[][]; planted: (Side | null)[] } {
  const plantedBy: (Side | null)[] = new Array(worlds.length).fill(null)
  if (!turns.length) return { worlds, planted: plantedBy }
  const F = rec.frames
  const body = bodySize(worlds.filter((_, i) => !F[i].lowConfidence))
  if (!Number.isFinite(body.thigh.left + body.thigh.right + body.shin.left + body.shin.right)) return { worlds, planted: plantedBy }
  const out = worlds.slice()
  for (const tr of turns) {
    const i0 = F.findIndex((f) => f.t >= tr.t0)
    let i1 = F.findIndex((f) => f.t >= tr.t1)
    if (i1 < 0) i1 = F.length - 1
    if (i0 < 0 || i1 - i0 < 4) continue
    if (trackedTurn(F, worlds, out, plantedBy, tr, i0, i1, body)) continue
    const T0 = F[i0].t
    const D = F[i1].t - T0
    const pre = worlds[i0]
    const post = worlds[i1]

    // 1. how far round the body is at each frame
    let acc = 0
    const yawRaw = [0]
    for (let i = i0 + 1; i <= i1; i++) {
      const a = (w: Point[]) => Math.atan2(w[LM.R_HIP][2] - w[LM.L_HIP][2], w[LM.R_HIP][0] - w[LM.L_HIP][0])
      acc += wrap(a(worlds[i]) - a(worlds[i - 1]))
      yawRaw.push(acc)
    }
    const yaw = gaussianSmooth(yawRaw, 1.5)
    const swept = yaw[yaw.length - 1]
    const tracked = Math.abs(swept) > Math.PI / 2 && Math.abs(swept) < 1.5 * Math.PI && Math.sign(swept) === Math.sign(tr.angle)
    const total = tracked ? swept : tr.angle
    let hi = 0
    const progress = gaussianSmooth(
      yaw.map((y, k) => {
        if (!tracked) return ease((F[i0 + k].t - T0) / D)
        hi = Math.max(hi, Math.min(1, Math.max(0, y / total))) // never turns back
        return hi
      }),
      1,
    )
    progress[progress.length - 1] = 1
    const turnAt = (k: number) => total * progress[Math.min(progress.length - 1, Math.max(0, k))]
    const timeAt = (p: number) => {
      const k = progress.findIndex((x) => x >= p)
      return F[i0 + (k < 0 ? progress.length - 1 : k)].t
    }

    // 2. the steps
    let swings = trackedSwings(F, worlds, i0, i1)
    if (swings.length < 2) {
      const n = Math.max(2, Math.min(Math.round(Math.abs(total) / TURN_PER_STEP), Math.floor(D / MIN_STEP_S)))
      // the foot carrying less weight at the start (the higher one) steps first
      const first: Side = footLow(pre, 'left') < footLow(pre, 'right') ? 'left' : 'right'
      swings = Array.from({ length: n }, (_, k) => {
        const a = timeAt(k / n)
        const b = timeAt((k + 1) / n)
        return { side: k % 2 ? (first === 'left' ? 'right' : 'left') : first, t0: a + 0.1 * (b - a), t1: b - 0.05 * (b - a), lift: TURN_LIFT }
      })
    }
    // steps last long enough to look like steps, without overlapping their neighbours
    swings.forEach((sw, k) => {
      const lo = Math.max(T0, swings[k - 1]?.t1 ?? -Infinity)
      const hi = Math.min(F[i1].t, swings[k + 1]?.t0 ?? Infinity)
      const extra = Math.max(0, MIN_SWING_S - (sw.t1 - sw.t0)) / 2
      sw.t0 = Math.max(lo, sw.t0 - extra)
      sw.t1 = Math.min(hi, sw.t1 + extra)
    })
    const lastSwing = { left: -1, right: -1 }
    swings.forEach((sw, k) => (lastSwing[sw.side] = k))

    // 3. the body's path over the floor: slowing into the turn, speeding up out of it
    const h0 = poseHeading(pre)
    const yaw0 = Math.atan2(h0[1], h0[0])
    const hPost = poseHeading(post)
    const feetTurn = total + wrap(Math.atan2(hPost[1], hPost[0]) - (yaw0 + total))
    const v0 = Math.min(1.4, Math.max(0.4, speed))
    const speedAt = (u: number) =>
      u < TURN_STOP[0] ? v0 * (1 - u / TURN_STOP[0]) ** 1.5 : u > TURN_STOP[1] ? v0 * ((u - TURN_STOP[1]) / (1 - TURN_STOP[1])) ** 1.5 : 0
    const path: [number, number][] = [[0, 0]]
    for (let i = i0 + 1; i <= i1; i++) {
      const u = (F[i].t - T0) / D
      const dir = u < 0.5 ? h0 : hPost
      const dt = F[i].t - F[i - 1].t
      const [px, pz] = path[path.length - 1]
      path.push([px + dir[0] * speedAt(u) * dt, pz + dir[1] * speedAt(u) * dt])
    }
    const kOf = (t: number) => Math.min(i1 - i0, Math.max(0, Math.round(((t - T0) / D) * (i1 - i0))))

    // 4. where each step lands (on the floor, not relative to the hips): under its hip facing
    // the new way, a little ahead while still moving; each foot's last step where the tracking
    // has it at the end of the turn
    const s0 = standing(pre, h0)
    const plans = swings.map((sw, k) => {
      const kEnd = kOf(sw.t1)
      const rot = turnAt(kEnd)
      const hip = rotate([s0[LEG[sw.side].hip]], rot)[0]
      const yawEnd = yaw0 + rot * (feetTurn / total)
      const lead = 0.02 + STEP_LEAD_S * speedAt((sw.t1 - T0) / D)
      const [px, pz] = path[kEnd]
      const to =
        k === lastSwing[sw.side]
          ? { x: post[LEG[sw.side].ankle][0] + path[i1 - i0][0], z: post[LEG[sw.side].ankle][2] + path[i1 - i0][1], yaw: yaw0 + feetTurn }
          : { x: px + hip[0] + Math.cos(yawEnd) * lead, z: pz + hip[2] + Math.sin(yawEnd) * lead, yaw: yawEnd }
      return { ...sw, to }
    })

    // 5. each frame: planted feet stay put (swivelling on the ball as the body turns), the
    // stepping foot rolls off the heel and lands toes-up
    type Foot = { x: number; z: number; yaw: number }
    const ballOff = (side: Side) => 0.72 * body.foot[side] - HEEL_BACK
    const planted = {} as Record<Side, Foot & { rot: number }>
    for (const side of SIDES) planted[side] = { x: pre[LEG[side].ankle][0], z: pre[LEG[side].ankle][2], yaw: yaw0, rot: 0 }
    /** a planted foot after swivelling on its ball */
    const swivelled = (side: Side, rot: number): Foot => {
      const p = planted[side]
      const piv = Math.max(-PIVOT_MAX, Math.min(PIVOT_MAX, PIVOT_SHARE * (rot - p.rot)))
      const b = ballOff(side)
      const bx = p.x + Math.cos(p.yaw) * b
      const bz = p.z + Math.sin(p.yaw) * b
      return { x: bx - Math.cos(p.yaw + piv) * b, z: bz - Math.sin(p.yaw + piv) * b, yaw: p.yaw + piv }
    }
    const started = new Map<number, Foot>()
    type FootState = Foot & { lift: number; heel: number; toe: number }
    const ground: number[] = []
    const poses: Point[][] = []
    const feetAt: Record<Side, FootState>[] = []
    for (let i = i0; i <= i1; i++) {
      const t = F[i].t
      const k = i - i0
      const u = (t - T0) / D
      const rot = turnAt(k)
      const pose = rotate(pre, rot)
      const hips = rotate(s0, rot)
      const shoulders = rotate(s0, turnAt(k + 3))
      for (const side of SIDES) {
        pose[LEG[side].hip] = hips[LEG[side].hip]
        const shI = side === 'left' ? LM.L_SHOULDER : LM.R_SHOULDER
        pose[shI] = shoulders[shI]
      }
      const state = {} as Record<Side, FootState>
      for (const side of SIDES) {
        const j = plans.findIndex((pl) => pl.side === side && pl.t0 <= t && t < pl.t1)
        let f: FootState
        if (j < 0) {
          // landed steps become the planted position
          for (const [q, pl] of plans.entries())
            if (pl.side === side && pl.t1 <= t && started.has(q)) {
              planted[side] = { ...pl.to, rot: turnAt(kOf(pl.t1)) }
              started.delete(q)
            }
          f = { ...swivelled(side, rot), lift: 0, heel: 0, toe: 0 }
        } else {
          const pl = plans[j]
          if (!started.has(j)) started.set(j, swivelled(side, rot))
          const from = started.get(j)!
          const sw = (t - pl.t0) / (pl.t1 - pl.t0)
          const e = ease(sw)
          f = {
            x: from.x + (pl.to.x - from.x) * e,
            z: from.z + (pl.to.z - from.z) * e,
            yaw: from.yaw + (pl.to.yaw - from.yaw) * e,
            lift: pl.lift * Math.sin(Math.PI * sw),
            heel: sw < 0.5 ? HEEL_RAISE * Math.sin(Math.PI * (sw / 0.5)) : 0,
            toe: sw > 0.5 ? TOE_RAISE * Math.sin(Math.PI * ((sw - 0.5) / 0.5)) : 0,
          }
        }
        // relative to the hips, which have moved along the path
        state[side] = { ...f, x: f.x - path[k][0], z: f.z - path[k][1] }
      }
      // the floor: as low as the planted feet can reach, the knees softening mid-turn
      let g = Infinity
      for (const side of SIDES) {
        if (state[side].lift > 0.005) continue
        const hip = pose[LEG[side].hip]
        const L = 0.985 * (body.thigh[side] + body.shin[side])
        const dh = Math.hypot(state[side].x - hip[0], state[side].z - hip[2])
        g = Math.min(g, hip[1] + Math.sqrt(Math.max(0.36 * L * L, L * L - dh * dh)) + body.ankleH[side])
      }
      ground.push(g - TURN_CROUCH * Math.sin(Math.PI * Math.min(1, Math.max(0, u))))
      poses.push(pose)
      feetAt.push(state)
    }
    // fill frames where both feet were up, and steady the floor
    for (let k = 0; k < ground.length; k++) if (!Number.isFinite(ground[k])) ground[k] = ground[k - 1] ?? 0
    for (let k = ground.length - 1; k >= 0; k--) if (!Number.isFinite(ground[k])) ground[k] = ground[k + 1] ?? 0
    const floor = gaussianSmooth(ground, 2)

    for (let i = i0 + 1; i < i1; i++) {
      const k = i - i0
      const pose = poses[k]
      for (const side of SIDES) {
        const l = LEG[side]
        const st = feetAt[k][side]
        const f: V3 = [Math.cos(st.yaw), 0, Math.sin(st.yaw)]
        const sole = floor[k] - st.lift
        const heel: Point = [st.x - f[0] * HEEL_BACK, sole - st.heel, st.z - f[2] * HEEL_BACK, 1]
        const toe: Point = [heel[0] + f[0] * body.foot[side], sole - st.toe, heel[2] + f[2] * body.foot[side], 1]
        const ankle: Point = [st.x, heel[1] - body.ankleH[side], st.z, 1]
        pose[l.ankle] = ankle
        pose[l.heel] = heel
        pose[l.toe] = toe
        pose[l.knee] = kneeIK(pose[l.hip], ankle, f, body.thigh[side], body.shin[side])
      }
      // hand over from the tracked walk, and back to it
      const t = F[i].t
      const w = Math.min(ease((t - T0) / TURN_BLEND), ease((F[i1].t - t) / TURN_BLEND))
      out[i] = lerpPose(worlds[i], pose, w)
    }
  }
  return { worlds: out, planted: plantedBy }
}

/** share of the shoulders' per-step rocking kept (the rest is tracking noise) */
const TRUNK_SWAY_KEEP = 0.3
/** the trunk's slow lean: smoothed over this (s) */
const TRUNK_BASE_S = 0.5

/**
 * The tracked shoulders rock ~±8° forward and back with every step, about three times what a
 * trunk does. Keep the slow lean and a realistic share of the rocking (the pelvis itself is
 * steadied in the 3-D clean-up, refine3d). Turns are left alone.
 */
function steadyTrunk(rec: Recording, worlds: Point[][], turns: Turn[]): Point[][] {
  const F = rec.frames
  const n = worlds.length
  if (n < 10) return worlds
  const fps = (n - 1) / Math.max(1e-3, F[n - 1].t - F[0].t)
  const trunk = worlds.map((w) => sub(mid3(w[LM.L_SHOULDER], w[LM.R_SHOULDER]), mid3(w[LM.L_HIP], w[LM.R_HIP])))
  const base = [0, 1, 2].map((c) => gaussianSmooth(trunk.map((v) => v[c]), TRUNK_BASE_S * fps))
  // full effect away from turns, none inside them
  const away = (t: number) =>
    Math.min(1, ...turns.map((tr) => (t >= tr.t0 && t <= tr.t1 ? 0 : Math.min(Math.abs(t - tr.t0), Math.abs(t - tr.t1)) / 0.5)))
  return worlds.map((w, i) => {
    const k = ease(away(F[i].t)) * (1 - TRUNK_SWAY_KEEP)
    if (k <= 0) return w
    const out = w.slice()
    const shift = [0, 1, 2].map((c) => (base[c][i] - trunk[i][c]) * k)
    for (const j of [LM.L_SHOULDER, LM.R_SHOULDER]) out[j] = [w[j][0] + shift[0], w[j][1] + shift[1], w[j][2] + shift[2], w[j][3]]
    return out
  })
}
