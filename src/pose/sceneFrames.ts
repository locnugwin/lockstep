import * as THREE from 'three'
import { gaitMetrics, type GaitResult, type Turn } from './gaitMetrics'
import { LEG, LM, type Point, type Recording, type Side } from './landmarks'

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
  if (!opts.raw) {
    if (opts.prosthetic) worlds = rigidProstheticFoot(rec, worlds, opts.prosthetic)
    worlds = animateTurns(rec, worlds, gait.turns, gait.values.walkingSpeed?.value ?? 0.8)
    worlds = steadyTrunk(rec, worlds, gait.turns)
  }
  const frames = rec.frames.map((f, i) => ({ t: f.t, p: worlds[i].map(conv) }))
  if (!frames.length) return frames

  // 1. ground contact: lowest foot point on the floor (lightly smoothed against jitter)
  const lowest = frames.map((f) => Math.min(...[...FOOT.left, ...FOOT.right].map((i) => f.p[i].y)))
  // 0.1 s: steady enough that switching feet does not jolt the body, while keeping the
  // natural ~4 cm hip rise and fall of each step
  const floor = gaussianSmooth(lowest, 3)
  frames.forEach((f, i) => f.p.forEach((v) => (v.y -= floor[i])))
  if (!travel) return frames

  // 2. which foot is planted: from the heel strikes found by the gait analysis (a foot is
  // planted from its heel strike until the other foot's), where it found them; elsewhere
  // (turns, unsure stretches) the lower foot, with hysteresis so it doesn't flicker. Foot
  // height alone is too noisy: the feet are within a centimetre or two for much of a step.
  const strikes = gait.events.filter((e) => e.kind === 'heelStrike')

  const height = (f: SceneFrame, side: Side) => Math.min(f.p[FOOT[side][0]].y, f.p[FOOT[side][1]].y)
  let planted: Side = height(frames[0], 'left') <= height(frames[0], 'right') ? 'left' : 'right'
  let k = 0
  const plantedAt = frames.map((f) => {
    while (k + 1 < strikes.length && strikes[k + 1].t <= f.t) k++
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
function animateTurns(rec: Recording, worlds: Point[][], turns: Turn[], speed: number): Point[][] {
  if (!turns.length) return worlds
  const F = rec.frames
  const body = bodySize(worlds.filter((_, i) => !F[i].lowConfidence))
  if (!Number.isFinite(body.thigh.left + body.thigh.right + body.shin.left + body.shin.right)) return worlds
  const out = worlds.slice()
  for (const tr of turns) {
    const i0 = F.findIndex((f) => f.t >= tr.t0)
    let i1 = F.findIndex((f) => f.t >= tr.t1)
    if (i1 < 0) i1 = F.length - 1
    if (i0 < 0 || i1 - i0 < 4) continue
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
  return out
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
