import { LEG, LM, kneeFlexion, type Point, type PoseFrame, type Recording, type Side } from './landmarks'
import type { GaitResult } from './gaitMetrics'
import { phases, swingBulge, type Deviation, type Phase } from './deviations'

/**
 * Corrected (and, for practice/testing, deliberately faulty) versions of a walk, built from
 * the tracked one step by step, keeping everything that wasn't wrong:
 *
 *  - knee buckle → the loaded knee is held to a safe bend (an above-knee prosthesis nearly
 *    straight; a natural knee the normal 10–20° loading response, straight by midstance). The
 *    planted foot stays put, so straightening the knee lifts the hips back up, as it would.
 *  - swinging out → the foot's path is brought back in line (a straight swing keeps within
 *    ~1–2 cm) and the knee bends the normal ~60° in midswing so the foot clears the floor that
 *    way instead.
 *
 * Coordinates are the recording's (metres, hip-centred, y down).
 */

type V = [number, number, number]
const sub = (a: Point | V, b: Point | V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const add = (a: Point | V, b: V, k = 1): Point => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k, (a as Point)[3] ?? 1]
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const len = (a: V) => Math.hypot(a[0], a[1], a[2])
const norm = (a: V): V => {
  const l = len(a) || 1
  return [a[0] / l, a[1] / l, a[2] / l]
}
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const dist = (a: Point | V, b: Point | V) => len(sub(a, b))
const median = (v: number[]) => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b)
  return s.length ? s[s.length >> 1] : NaN
}
const other = (s: Side): Side => (s === 'left' ? 'right' : 'left')

/** smooth 0 → 1 → 0 weight over a phase, ramping over `ramp` of it at each end */
const window = (u: number, ramp = 0.15) => {
  const e = (x: number) => {
    const t = Math.min(1, Math.max(0, x))
    return t * t * (3 - 2 * t)
  }
  return Math.min(e(u / ramp), e((1 - u) / ramp))
}

/** rotate p about the line through c along unit axis k by angle a (Rodrigues) */
function rotateAbout(p: Point, c: Point | V, k: V, a: number): Point {
  const v = sub(p, c)
  const cos = Math.cos(a)
  const sin = Math.sin(a)
  const kxv = cross(k, v)
  const kv = dot(k, v)
  return [
    c[0] + v[0] * cos + kxv[0] * sin + k[0] * kv * (1 - cos),
    c[1] + v[1] * cos + kxv[1] * sin + k[1] * kv * (1 - cos),
    c[2] + v[2] * cos + kxv[2] * sin + k[2] * kv * (1 - cos),
    p[3] ?? 1,
  ]
}

/** knee for a hip and ankle at these bone lengths, bending toward `bend` */
function kneeIK(hip: Point, ankle: Point, bend: V, thigh: number, shin: number): Point {
  const d = Math.max(1e-3, Math.min(thigh + shin - 1e-4, dist(hip, ankle)))
  const a = (thigh ** 2 - shin ** 2 + d * d) / (2 * d)
  const h = Math.sqrt(Math.max(0, thigh ** 2 - a * a))
  const u = norm(sub(ankle, hip))
  const perp = norm(sub(bend, u.map((x) => x * dot(bend, u)) as V))
  return add(add(hip, u, a), perp, h)
}

/** the body's sideways axis, toward the person's left (horizontal) */
function leftAxis(w: Point[]): V {
  const d = sub(w[LM.L_HIP], w[LM.R_HIP])
  return norm([d[0], 0, d[2]])
}

const FOOT_PTS = (s: Side) => [LEG[s].ankle, LEG[s].heel, LEG[s].toe]
const footLow = (w: Point[], s: Side) => Math.max(w[LEG[s].heel][1], w[LEG[s].toe][1])

interface Lengths {
  thigh: Record<Side, number>
  shin: Record<Side, number>
}
function boneLengths(rec: Recording): Lengths {
  const m = (a: 'hip' | 'knee', b: 'knee' | 'ankle', s: Side) => median(rec.frames.map((f) => dist(f.world[LEG[s][a]], f.world[LEG[s][b]])))
  return {
    thigh: { left: m('hip', 'knee', 'left'), right: m('hip', 'knee', 'right') },
    shin: { left: m('knee', 'ankle', 'left'), right: m('knee', 'ankle', 'right') },
  }
}

/**
 * Set the stance knee's bend (degrees, per frame) with the planted foot kept where it is: the
 * hips rise or sink to suit. In the hip-centred frame that means moving the planted foot (and
 * the other foot too while it is also on the floor) by the hips' change, then re-solving knees.
 */
function setStanceFlexion(frames: PoseFrame[], ph: Phase, L: Lengths, target: (i: number, current: number) => number) {
  const s = ph.side
  const l = LEG[s]
  const o = other(s)
  for (let i = ph.i0; i <= ph.i1; i++) {
    const w = frames[i].world.slice()
    const cur = kneeFlexion(w, s)
    const want = target(i, cur)
    if (!Number.isFinite(cur) || !Number.isFinite(want) || Math.abs(want - cur) < 0.2) continue
    const T = L.thigh[s]
    const S = L.shin[s]
    const theta = ((180 - want) * Math.PI) / 180 // interior angle at the knee
    const d1 = Math.sqrt(T * T + S * S - 2 * T * S * Math.cos(theta))
    const H = w[l.hip]
    const A = w[l.ankle]
    const u = norm(sub(H, A))
    // where the hip would be with this knee bend, the foot unmoved
    const H1 = add(A, u, d1)
    const delta = sub(H1, H)
    const bend = sub(w[l.knee], [(H[0] + A[0]) / 2, (H[1] + A[1]) / 2, (H[2] + A[2]) / 2])
    // the body moves by delta; in hip-centred terms the planted foot moves by −delta
    for (const j of FOOT_PTS(s)) w[j] = add(w[j], delta, -1)
    w[l.knee] = kneeIK(w[l.hip], w[l.ankle], bend, T, S)
    // the other foot, if it is on the floor too (double support), stays planted as well
    if (footLow(frames[i].world, o) > footLow(frames[i].world, s) - 0.03) {
      const lo = LEG[o]
      const bendO = sub(w[lo.knee], [(w[lo.hip][0] + w[lo.ankle][0]) / 2, (w[lo.hip][1] + w[lo.ankle][1]) / 2, (w[lo.hip][2] + w[lo.ankle][2]) / 2])
      for (const j of FOOT_PTS(o)) w[j] = add(w[j], delta, -1)
      w[lo.knee] = kneeIK(w[lo.hip], w[lo.ankle], bendO, L.thigh[o], L.shin[o])
    }
    frames[i] = { ...frames[i], world: w }
  }
}

/**
 * Reshape a swing: move the foot sideways by `side(i)` (m, + outward) and bend the knee by an
 * extra `flex(i)` degrees (shank and foot rotate about the knee), the hip unmoved.
 */
function reshapeSwing(frames: PoseFrame[], ph: Phase, L: Lengths, side: (i: number) => number, flex: (i: number) => number) {
  const s = ph.side
  const l = LEG[s]
  const out = s === 'left' ? 1 : -1
  // Which way round the hinge bends the knee, decided once for the swing: the way that takes the
  // ankle back, away from where the toes point. (Chosen per frame, a nearly straight knee "bends"
  // either way, and the foot flicked forward and back between frames.)
  let iMid = ph.i0
  for (let i = ph.i0; i <= ph.i1; i++) if (flex(i) > flex(iMid)) iMid = i
  const wMid = frames[iMid].world
  const toes = sub(wMid[l.toe], wMid[l.heel])
  const moved = (g: number) => dot(sub(rotateAbout(wMid[l.ankle], wMid[l.knee], leftAxis(wMid), (g * 10 * Math.PI) / 180), wMid[l.ankle]), toes)
  const sgn = moved(1) <= moved(-1) ? 1 : -1
  for (let i = ph.i0; i <= ph.i1; i++) {
    let w = frames[i].world.slice()
    const ax = leftAxis(w)
    const extra = flex(i)
    if (Math.abs(extra) > 0.05) {
      const K = w[l.knee]
      const v = w.slice()
      for (const j of FOOT_PTS(s)) v[j] = rotateAbout(w[j], K, ax, (sgn * extra * Math.PI) / 180)
      w = v
    }
    const dx = side(i)
    if (Math.abs(dx) > 1e-4) {
      const bend = sub(w[l.knee], [(w[l.hip][0] + w[l.ankle][0]) / 2, (w[l.hip][1] + w[l.ankle][1]) / 2, (w[l.hip][2] + w[l.ankle][2]) / 2])
      for (const j of FOOT_PTS(s)) w[j] = add(w[j], ax, out * dx)
      // knee: follows, bending the way it did (less the sideways part)
      const b2 = sub(bend, ax.map((x) => x * dot(bend, ax)) as V)
      w[l.knee] = kneeIK(w[l.hip], w[l.ankle], len(b2) > 1e-4 ? b2 : bend, L.thigh[s], L.shin[s])
    }
    frames[i] = { ...frames[i], world: w }
  }
}

/** how much of a buckle's correction holds through the stance (0-1): in over the first 12 %, out over the last 40 % */
function holdWeight(u: number): number {
  const e = (x: number) => {
    const t = Math.min(1, Math.max(0, x))
    return t * t * (3 - 2 * t)
  }
  return Math.min(e(u / 0.12), e((1 - u) / 0.4))
}

/** a moving average over ±r samples (shorter at the ends) */
function smoothed(v: number[], r: number): number[] {
  return v.map((_, i) => {
    let sum = 0
    let n = 0
    for (let k = Math.max(0, i - r); k <= Math.min(v.length - 1, i + r); k++) {
      sum += v[k]
      n++
    }
    return sum / n
  })
}

/** frames either side of a corrected swing the change is eased over */
const EASE_PAD = 5
/** the easing's spread (frames) */
const EASE_SIGMA = 2

/**
 * Keep the walker's own step and make only the correction smooth: what the correction moved
 * (the leg's knee and foot, frame by frame) is eased in time, so it fades in and out over a few
 * frames and carries none of the frame-to-frame jitter of the measurements it was made from.
 */
function easeChange(before: PoseFrame[], after: PoseFrame[], sides: Side[], i0: number, i1: number) {
  const joints = sides.flatMap((side) => [LEG[side].knee, ...FOOT_PTS(side)])
  const a = Math.max(0, i0 - EASE_PAD)
  const b = Math.min(after.length - 1, i1 + EASE_PAD)
  const R = Math.ceil(EASE_SIGMA * 2.5)
  const wts = Array.from({ length: 2 * R + 1 }, (_, k) => Math.exp(-((k - R) ** 2) / (2 * EASE_SIGMA ** 2)))
  const delta = (i: number, j: number): V => (i < i0 || i > i1 ? [0, 0, 0] : sub(after[i].world[j], before[i].world[j]))
  const out: PoseFrame[] = []
  for (let i = a; i <= b; i++) {
    const w = (i >= i0 && i <= i1 ? after : before)[i].world.slice()
    for (const j of joints) {
      const d: V = [0, 0, 0]
      let tot = 0
      for (let k = -R; k <= R; k++) {
        const q = i + k
        if (q < 0 || q >= after.length) continue
        const dq = delta(q, j)
        d[0] += dq[0] * wts[k + R]
        d[1] += dq[1] * wts[k + R]
        d[2] += dq[2] * wts[k + R]
        tot += wts[k + R]
      }
      w[j] = add(before[i].world[j], d, 1 / tot)
    }
    for (const side of sides) {
      const l = LEG[side]
      // the thigh, then the shin, back to their lengths in this frame as tracked (so a frame the
      // correction didn't touch is left as it was): the knee and foot slide along them (the eased
      // knee is kept, since re-solving a nearly straight knee swings it about)
      const was = before[i].world
      const thigh = sub(w[l.knee], w[l.hip])
      const fixT = dist(was[l.knee], was[l.hip]) / Math.max(1e-6, len(thigh)) - 1
      if (Number.isFinite(fixT)) for (const j of [l.knee, ...FOOT_PTS(side)]) w[j] = add(w[j], thigh, fixT)
      const shin = sub(w[l.ankle], w[l.knee])
      const fix = dist(was[l.ankle], was[l.knee]) / Math.max(1e-6, len(shin)) - 1
      if (Number.isFinite(fix)) for (const j of FOOT_PTS(side)) w[j] = add(w[j], shin, fix)
    }
    out.push({ ...after[i], world: w })
  }
  for (let i = a; i <= b; i++) after[i] = out[i - a]
}

const idxAt = (F: PoseFrame[], t: number) => {
  let best = 0
  for (let i = 1; i < F.length; i++) if (Math.abs(F[i].t - t) < Math.abs(F[best].t - t)) best = i
  return best
}

/** a straight swing still wanders ~1–2 cm: keep that much */
const SWING_KEEP = 0.01
/** knee bend that clears the floor in midswing (°) */
const SWING_KNEE = 58

export interface CorrectionOptions {
  /** above-knee prosthesis on this side: its stance knee is held nearly straight */
  aboveKnee?: Side | null
}

/** The walk as it would look with each flagged step done right. */
export function correctedRecording(rec: Recording, deviations: Deviation[], opts: CorrectionOptions = {}): Recording {
  if (!deviations.length) return rec
  const frames = rec.frames.slice()
  const L = boneLengths(rec)
  for (const dv of deviations) {
    const ph: Phase = { side: dv.side, t0: dv.t0, t1: dv.t1, i0: idxAt(frames, dv.t0), i1: idxAt(frames, dv.t1) }
    const n = Math.max(1, ph.i1 - ph.i0)
    if (dv.kind === 'kneeBuckle') {
      const stiff = opts.aboveKnee === dv.side
      const before = frames.slice()
      setStanceFlexion(frames, ph, L, (i, cur) => {
        const u = (i - ph.i0) / n
        // safe bend: a prosthetic knee ~4°; a natural one the normal loading response
        // (≤ 15° up to ~30 % of stance), then straightening toward ~7° by midstance
        const cap = stiff ? 4 : u < 0.3 ? 15 : 15 - (8 * Math.min(1, (u - 0.3) / 0.25))
        // held from the landing, then handed back over the last 40 % of the stance, where a
        // knee bends anyway to push off (dropped at once, it snapped 20-30° in a frame)
        return cur - holdWeight(u) * Math.max(0, cur - cap)
      })
      // both legs: in double support the other foot is moved too
      easeChange(before, frames, ['left', 'right'], ph.i0, ph.i1)
    } else {
      const before = frames.slice()
      const bulge = smoothed(swingBulge({ ...rec, frames }, ph).values, 2)
      let kneePeak = 0
      for (let i = ph.i0; i <= ph.i1; i++) kneePeak = Math.max(kneePeak, kneeFlexion(frames[i].world, dv.side))
      const missing = Math.max(0, SWING_KNEE - kneePeak)
      reshapeSwing(
        frames,
        ph,
        L,
        (i) => -window((i - ph.i0) / n, 0.1) * Math.max(0, (bulge[i - ph.i0] ?? 0) - SWING_KEEP),
        (i) => missing * Math.sin(Math.PI * ((i - ph.i0) / n)) ** 1.5,
      )
      easeChange(before, frames, [dv.side], ph.i0, ph.i1)
    }
  }
  return { ...rec, frames, raw: undefined }
}

export interface FaultOptions {
  /** the leg to show the mistakes on */
  side: Side
  /** knee buckle: extra knee bend under load (°), 0 = none */
  buckleDeg?: number
  /** swinging out: sideways arc (m) with the knee kept stiff, 0 = none */
  swingOut?: number
  /** only every n-th step (1 = all) */
  every?: number
}

/**
 * The same walk with the mistakes put in, for practice ("this is what a buckle looks like") and
 * for testing that the detector finds them.
 */
export function withFaults(rec: Recording, gait: GaitResult, f: FaultOptions): Recording {
  const frames = rec.frames.slice()
  const L = boneLengths(rec)
  const { stance, swing } = phases(rec, gait)
  const every = Math.max(1, f.every ?? 1)
  if (f.buckleDeg)
    stance
      .filter((p) => p.side === f.side)
      .forEach((ph, k) => {
        if (k % every) return
        const n = Math.max(1, ph.i1 - ph.i0)
        // gives way after loading: bend grows to its worst ~40 % into stance, then is caught
        setStanceFlexion(frames, ph, L, (i, cur) => {
          const u = (i - ph.i0) / n
          return cur + f.buckleDeg! * Math.sin(Math.PI * Math.min(1, u / 0.8)) ** 1.5 * window(u, 0.08)
        })
      })
  if (f.swingOut)
    swing
      .filter((p) => p.side === f.side)
      .forEach((ph, k) => {
        if (k % every) return
        const n = Math.max(1, ph.i1 - ph.i0)
        let kneePeak = 0
        for (let i = ph.i0; i <= ph.i1; i++) kneePeak = Math.max(kneePeak, kneeFlexion(frames[i].world, f.side))
        // a stiff knee (bend held to ~25°) swung round in a sideways arc
        const stiffen = Math.max(0, kneePeak - 25)
        reshapeSwing(
          frames,
          ph,
          L,
          (i) => f.swingOut! * Math.sin(Math.PI * ((i - ph.i0) / n)),
          (i) => -stiffen * Math.sin(Math.PI * ((i - ph.i0) / n)) ** 1.5,
        )
      })
  return { ...rec, frames, raw: undefined }
}
