import type { MetricKey, MetricSnapshot } from '@/coach/types'
import { LM, type Point, type Recording, type Side } from './landmarks'

/**
 * Gait events and spatio-temporal metrics from a 3-D recording, in the shape the coach agent
 * reads (MetricSnapshot, side-view metrics).
 *
 * Events use the kinematic method of Zeni et al. (2008, Gait & Posture 27:710): relative to
 * the pelvis, the heel is furthest forward at heel strike and the toe furthest back at toe
 * off. Recordings are hip-centred, so this works directly, whether or not the person walks
 * across the room.
 *
 * Only clean walking counts: frames marked lowConfidence (turning, face-on, legs cut off) and
 * the turnarounds themselves split the clip into walking bouts, and every step and stance
 * interval must lie inside one bout. Nothing before the walk's true start counts either
 * (turning the camera on and getting into position): the start is the standstill just before
 * the first proper pass. Bouts that head the same way form one pass; between passes are the
 * turnarounds, which the 3D replay animates instead of showing the tracking.
 */

export interface GaitEvent {
  t: number
  side: Side
  kind: 'heelStrike' | 'toeOff'
}

/** one straight walk across the room, between turnarounds */
export interface WalkPass {
  t0: number
  t1: number
  /** heel strikes in the pass */
  strikes: number
  /** steps per minute, when there were enough steps */
  cadence?: number
  /** walking direction in recording coordinates: unit [x, z] */
  heading: [number, number]
}

/** a turnaround between two passes */
export interface Turn {
  t0: number
  t1: number
  /** how far the walker turned about the vertical (radians, recording coordinates: + is x toward z) */
  angle: number
}

export interface GaitResult {
  events: GaitEvent[]
  /** heel strikes counted inside walking bouts */
  steps: number
  values: Partial<Record<MetricKey, { value: number; confidence: number }>>
  /** when the walk really starts (s): after setting up the camera and getting into position */
  start: number
  /** end of the last pass (s) */
  end: number
  passes: WalkPass[]
  turns: Turn[]
}

const HEEL = { left: LM.L_HEEL, right: LM.R_HEEL } as const
const TOE = { left: LM.L_TOE, right: LM.R_TOE } as const
/** a bout must be at least this long to be used (s) */
const MIN_BOUT_S = 1.2
/** an extremum must stand out by this much (m) from its neighbourhood to count as an event */
const MIN_PROMINENCE = 0.06
/** ...and by this share of the signal's typical range (rejects small double bumps) */
const REL_PROMINENCE = 0.4
/** steps / stance phases outside these limits (s) are tracking errors, not gait */
const STEP_S = [0.25, 1.5] as const
const STANCE_S = [0.25, 2.0] as const
/** heading change over 0.4 s beyond ~30 degrees means turning: not a walking bout */
const TURN_COS = Math.cos((30 * Math.PI) / 180)
/** walking bouts heading apart by more than this are separated by a turn (turnarounds are ~180°) */
const TURNAROUND_COS = Math.cos((70 * Math.PI) / 180)
/** the feet moving slower than this relative to the hips (m/s) is standing still */
const PAUSE_SPEED = 0.25
/** a standstill this long (s) can be the pause before the walk starts */
const MIN_PAUSE_S = 0.25
/** the first heel strike after the start pause must come within this long (s) */
const START_TO_STEP_S = 2.5
/** a pass needs at least this many heel strikes */
const MIN_PASS_STRIKES = 2

const mid = (a: Point, b: Point) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
const median = (v: number[]) => {
  if (!v.length) return NaN
  const s = [...v].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length
/** symmetry index: % difference between the two sides, relative to their mean */
const si = (a: number, b: number) => (Math.abs(a - b) / ((a + b) / 2)) * 100

function smooth(v: number[], sigma: number) {
  const r = Math.ceil(sigma * 3)
  return v.map((_, i) => {
    let s = 0
    let w = 0
    for (let k = -r; k <= r; k++) {
      const x = v[i + k]
      if (x === undefined || Number.isNaN(x)) continue
      const g = Math.exp(-(k * k) / (2 * sigma * sigma))
      s += x * g
      w += g
    }
    return w ? s / w : NaN
  })
}

/** how much a real event's peak stands out: a share of the signal's range in the bout */
function prominence(v: number[], a: number, b: number) {
  const s = v.slice(a, b).sort((x, y) => x - y)
  const range = s[Math.floor(0.95 * (s.length - 1))] - s[Math.floor(0.05 * (s.length - 1))]
  return Math.max(MIN_PROMINENCE, REL_PROMINENCE * range)
}

/** indices of local maxima within [a, b) that stand out by `prom` from both sides' minima */
function peaks(v: number[], a: number, b: number, prom: number, minGap: number): number[] {
  const out: number[] = []
  for (let i = a + 1; i < b - 1; i++) {
    if (!(v[i] >= v[i - 1] && v[i] > v[i + 1])) continue
    // prominence: drop to the lowest point before the signal rises above v[i] again
    let lo = v[i]
    for (let k = i - 1; k >= a && v[k] <= v[i]; k--) lo = Math.min(lo, v[k])
    let ro = v[i]
    for (let k = i + 1; k < b && v[k] <= v[i]; k++) ro = Math.min(ro, v[k])
    if (v[i] - Math.max(lo, ro) < prom) continue
    if (out.length && i - out[out.length - 1] < minGap) {
      if (v[i] > v[out[out.length - 1]]) out[out.length - 1] = i
      continue
    }
    out.push(i)
  }
  return out
}

export function gaitMetrics(rec: Recording, prostheticSide?: Side | null): GaitResult {
  const F = rec.frames
  const n = F.length
  if (n < 10) return { events: [], steps: 0, values: {}, start: 0, end: rec.duration, passes: [], turns: [] }
  const dt = rec.duration / Math.max(1, n - 1)
  const fps = 1 / dt

  // walking direction per frame (horizontal unit vector): the way the feet point
  const dir = F.map((f) => {
    const w = f.world
    const x = w[LM.L_TOE][0] + w[LM.R_TOE][0] - w[LM.L_HEEL][0] - w[LM.R_HEEL][0]
    const z = w[LM.L_TOE][2] + w[LM.R_TOE][2] - w[LM.L_HEEL][2] - w[LM.R_HEEL][2]
    return [x, z]
  })
  const dx = smooth(
    dir.map((d) => d[0]),
    0.25 * fps,
  )
  const dz = smooth(
    dir.map((d) => d[1]),
    0.25 * fps,
  )
  const fwd = dx.map((x, i) => {
    const l = Math.hypot(x, dz[i]) || 1
    return [x / l, dz[i] / l]
  })

  // walking bouts: runs of trustworthy frames with a steady heading (turns split them)
  const h = Math.round(0.4 * fps)
  const sameWay = (i: number, j: number) => {
    const k = Math.min(n - 1, Math.max(0, j))
    return fwd[i][0] * fwd[k][0] + fwd[i][1] * fwd[k][1] > TURN_COS
  }
  const ok = F.map((f, i) => !f.lowConfidence && sameWay(i, i - h) && sameWay(i, i + h))
  const bouts: [number, number][] = []
  for (let i = 0; i < n; ) {
    if (!ok[i]) {
      i++
      continue
    }
    let j = i
    while (j < n && ok[j]) j++
    if ((j - i) * dt >= MIN_BOUT_S) bouts.push([i, j])
    i = j
  }

  // signals: heel and toe ahead of the pelvis, along the walking direction
  const ahead = (idx: number) =>
    F.map((f, i) => {
      const h = mid(f.world[LM.L_HIP], f.world[LM.R_HIP])
      const p = f.world[idx]
      return (p[0] - h[0]) * fwd[i][0] + (p[2] - h[2]) * fwd[i][1]
    })
  const minGap = Math.round(STEP_S[0] * 2 * fps) // same foot: at least one stride apart

  const events: GaitEvent[] = []
  for (const side of ['left', 'right'] as const) {
    const heel = smooth(ahead(HEEL[side]), 1)
    const toe = smooth(ahead(TOE[side]), 1).map((v) => -v)
    for (const [a, b] of bouts) {
      for (const i of peaks(heel, a, b, prominence(heel, a, b), minGap)) events.push({ t: F[i].t, side, kind: 'heelStrike' })
      for (const i of peaks(toe, a, b, prominence(toe, a, b), minGap)) events.push({ t: F[i].t, side, kind: 'toeOff' })
    }
  }
  events.sort((a, b) => a.t - b.t)

  // which way each bout heads (mean walking direction)
  const headingOf = (a: number, b: number): [number, number] => {
    let x = 0
    let z = 0
    for (let i = a; i < b; i++) {
      x += fwd[i][0]
      z += fwd[i][1]
    }
    const l = Math.hypot(x, z) || 1
    return [x / l, z / l]
  }
  const boutHeading = bouts.map(([a, b]) => headingOf(a, b))
  // turnarounds: between bouts heading apart. Signed by the way the tracking turned in the
  // gap (unreliable as it is there, the direction of the turn is usually right).
  const yaw = (i: number) => Math.atan2(fwd[i][1], fwd[i][0])
  const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
  const allTurns: Turn[] = []
  for (let k = 0; k + 1 < bouts.length; k++) {
    const [h0, h1] = [boutHeading[k], boutHeading[k + 1]]
    if (h0[0] * h1[0] + h0[1] * h1[1] > TURNAROUND_COS) continue
    const a = bouts[k][1] - 1
    const b = bouts[k + 1][0]
    let swept = 0
    for (let i = a; i < b; i++) swept += wrap(yaw(i + 1) - yaw(i))
    const net = wrap(Math.atan2(h1[1], h1[0]) - Math.atan2(h0[1], h0[0]))
    // the same end heading either way round: the tracked sweep says which
    const angle = Math.abs(swept) > Math.PI / 2 && Math.sign(swept) !== Math.sign(net) ? net - Math.sign(net) * 2 * Math.PI : net
    allTurns.push({ t0: F[a].t, t1: F[b].t, angle })
  }

  const start = walkStart(F, dt, events, allTurns)
  const startIdx = frameIdx(F, start)
  // only what comes after the start counts
  const kept = bouts
    .map(([a, b]) => [Math.max(a, startIdx), b] as const)
    .filter(([a, b]) => (b - a) * dt >= MIN_BOUT_S)
  bouts.length = 0
  kept.forEach(([a, b]) => bouts.push([a, b]))
  const counted = events.filter((e) => e.t >= start)
  events.length = 0
  events.push(...counted)
  const turns = allTurns.filter((t) => t.t0 >= start)

  // passes: consecutive bouts with no turnaround between them
  const passes: WalkPass[] = []
  let cur: { a: number; b: number } | null = null
  const flush = () => {
    if (!cur) return
    const t0 = F[cur.a].t
    const t1 = F[cur.b - 1].t
    const hs = events.filter((e) => e.kind === 'heelStrike' && e.t >= t0 && e.t <= t1)
    if (hs.length >= MIN_PASS_STRIKES) {
      const gaps = hs.slice(1).map((e, i) => e.t - hs[i].t).filter((g) => g >= STEP_S[0] && g <= STEP_S[1])
      passes.push({
        t0,
        t1,
        strikes: hs.length,
        cadence: gaps.length >= 2 ? Math.round(60 / median(gaps)) : undefined,
        heading: headingOf(cur.a, cur.b),
      })
    }
    cur = null
  }
  kept.forEach(([a, b], j) => {
    const prev = kept[j - 1]
    const turned = prev && allTurns.some((t) => t.t0 >= F[prev[1] - 1].t - 1e-6 && t.t1 <= F[a].t + 1e-6)
    if (cur && !turned) cur.b = b
    else {
      flush()
      cur = { a, b }
    }
  })
  flush()
  const end = passes.length ? passes[passes.length - 1].t1 : rec.duration

  // intervals, each inside one bout
  const boutOf = (t: number) => bouts.findIndex(([a, b]) => t >= F[a].t && t <= F[b - 1].t)
  const hs = events.filter((e) => e.kind === 'heelStrike')
  const stepTimes: number[] = []
  const stepTimeBy: Record<Side, number[]> = { left: [], right: [] }
  const stepLenBy: Record<Side, number[]> = { left: [], right: [] }
  const frameAt = (t: number) => Math.min(n - 1, Math.max(0, Math.round(t / dt)))
  for (let k = 1; k < hs.length; k++) {
    const a = hs[k - 1]
    const b = hs[k]
    if (a.side === b.side || boutOf(a.t) < 0 || boutOf(a.t) !== boutOf(b.t)) continue
    const st = b.t - a.t
    if (st < STEP_S[0] || st > STEP_S[1]) continue
    stepTimes.push(st)
    stepTimeBy[b.side].push(st)
    // step length: how far the striking heel lands ahead of the other heel
    const i = frameAt(b.t)
    const w = F[i].world
    const other: Side = b.side === 'left' ? 'right' : 'left'
    const d =
      (w[HEEL[b.side]][0] - w[HEEL[other]][0]) * fwd[i][0] + (w[HEEL[b.side]][2] - w[HEEL[other]][2]) * fwd[i][1]
    if (d > 0) stepLenBy[b.side].push(d)
  }
  const stance: Record<Side, number[]> = { left: [], right: [] }
  const swing: Record<Side, number[]> = { left: [], right: [] }
  for (const side of ['left', 'right'] as const) {
    const ev = events.filter((e) => e.side === side)
    for (let k = 0; k + 1 < ev.length; k++) {
      const a = ev[k]
      const b = ev[k + 1]
      if (boutOf(a.t) < 0 || boutOf(a.t) !== boutOf(b.t)) continue
      const d = b.t - a.t
      if (a.kind === 'heelStrike' && b.kind === 'toeOff' && d >= STANCE_S[0] && d <= STANCE_S[1]) stance[side].push(d)
      if (a.kind === 'toeOff' && b.kind === 'heelStrike' && d >= 0.15 && d <= 1.0) swing[side].push(d)
    }
  }

  // confidence: grows with the number of steps; lower where much of the clip was unreliable
  const steps = stepTimes.length
  const unreliable = F.filter((f) => f.lowConfidence).length / n
  const base = Math.min(1, steps / 12) * (1 - 0.5 * unreliable)
  const values: GaitResult['values'] = {}
  const put = (k: MetricKey, v: number, c: number) => {
    if (Number.isFinite(v)) values[k] = { value: Math.round(v * 100) / 100, confidence: Math.round(c * 100) / 100 }
  }
  if (steps >= 4) {
    const stepT = median(stepTimes)
    put('cadence', 60 / stepT, base)
    if (steps >= 6) put('stepTimeCV', (Math.sqrt(mean(stepTimes.map((s) => (s - mean(stepTimes)) ** 2))) / mean(stepTimes)) * 100, base)
    const sl = [...stepLenBy.left, ...stepLenBy.right]
    // absolute lengths rest on the assumed 0.5 m torso: less certain than timings
    if (sl.length >= 4) put('walkingSpeed', median(sl) / stepT, 0.6 * base)
    if (stepLenBy.left.length >= 2 && stepLenBy.right.length >= 2)
      put('stepLengthSI', si(median(stepLenBy.left), median(stepLenBy.right)), base)
  }
  if (stance.left.length >= 2 && stance.right.length >= 2) {
    put('stanceTimeSI', si(median(stance.left), median(stance.right)), 0.8 * base)
    if (prostheticSide && stepTimes.length >= 4) {
      // share of the gait cycle (two steps) spent standing on the prosthesis
      put('prostheticStancePct', (median(stance[prostheticSide]) / (2 * median(stepTimes))) * 100, 0.8 * base)
    }
  }
  if (swing.left.length >= 2 && swing.right.length >= 2) put('swingTimeSI', si(median(swing.left), median(swing.right)), 0.8 * base)

  // forward trunk lean: shoulders ahead of hips, degrees from vertical (y is down)
  const lean: number[] = []
  for (const [a, b] of bouts)
    for (let i = a; i < b; i++) {
      const w = F[i].world
      const h = mid(w[LM.L_HIP], w[LM.R_HIP])
      const s = mid(w[LM.L_SHOULDER], w[LM.R_SHOULDER])
      const f = (s[0] - h[0]) * fwd[i][0] + (s[2] - h[2]) * fwd[i][1]
      lean.push((Math.atan2(f, h[1] - s[1]) * 180) / Math.PI)
    }
  if (lean.length > fps) put('trunkLeanForwardDeg', median(lean), 0.7 * Math.min(1, lean.length / (5 * fps)) * (1 - 0.5 * unreliable))

  return { events, steps, values, start, end, passes, turns }
}

const frameIdx = (F: { t: number }[], t: number) => {
  let i = 0
  while (i + 1 < F.length && F[i + 1].t <= t) i++
  return i
}

/**
 * When the walk really starts: recordings begin with the walker at the camera, then walking
 * to their spot. The start is the end of the standstill that is followed straight away by
 * the most walking (heel strikes before the next pause or turnaround); a longer, stiller
 * pause wins ties. Only pauses up to the end of the first turnaround after some walking are
 * considered, so a stop at a later turnaround is never taken for the start.
 */
function walkStart(F: Recording['frames'], dt: number, events: GaitEvent[], turns: Turn[]): number {
  const n = F.length
  const hipMid = (w: Point[]) => mid(w[LM.L_HIP], w[LM.R_HIP])
  const FEET = [LM.L_ANKLE, LM.R_ANKLE, LM.L_HEEL, LM.R_HEEL]
  // how fast the feet move relative to the hips
  const speed = smooth(
    F.map((f, i) => {
      if (i === 0) return 0
      const h0 = hipMid(F[i - 1].world)
      const h1 = hipMid(f.world)
      let s = 0
      for (const j of FEET) {
        const a = F[i - 1].world[j]
        const b = f.world[j]
        s += Math.hypot(b[0] - h1[0] - (a[0] - h0[0]), b[1] - h1[1] - (a[1] - h0[1]), b[2] - h1[2] - (a[2] - h0[2]))
      }
      return s / FEET.length / dt
    }),
    0.1 / dt,
  )
  const strikes = events.filter((e) => e.kind === 'heelStrike').map((e) => e.t)
  const firstWalkTurn = turns.find((tr) => strikes.filter((t) => t < tr.t0).length >= 3)
  const limit = firstWalkTurn ? firstWalkTurn.t1 : F[n - 1].t / 2

  const pauses: { t0: number; t1: number; stillness: number }[] = []
  for (let i = 0; i < n; ) {
    if (speed[i] >= PAUSE_SPEED) {
      i++
      continue
    }
    let j = i
    let sum = 0
    while (j < n && speed[j] < PAUSE_SPEED) sum += speed[j++]
    if ((j - i) * dt >= MIN_PAUSE_S && F[i].t <= limit)
      pauses.push({ t0: F[i].t, t1: F[j - 1].t, stillness: Math.min(1, (j - i) * dt) * (1 - sum / (j - i) / PAUSE_SPEED) })
    i = j
  }
  let best: { t: number; score: number } | null = null
  pauses.forEach((p, k) => {
    const next = Math.min(pauses[k + 1]?.t0 ?? Infinity, turns.find((tr) => tr.t0 > p.t1)?.t0 ?? Infinity)
    const after = strikes.filter((t) => t > p.t1 && t < next)
    if (after.length < 3 || after[0] - p.t1 > START_TO_STEP_S) return
    const score = after.length + p.stillness
    if (!best || score > best.score) best = { t: p.t1, score }
  })
  if (best) return (best as { t: number }).t
  // no clear pause: from the first step
  return strikes.length ? Math.max(0, strikes[0] - 0.5) : 0
}

/** the coach agent's snapshot for a side-view recording */
export function toSnapshot(rec: Recording, prostheticSide?: Side | null): MetricSnapshot {
  const g = gaitMetrics(rec, prostheticSide)
  return { ts: new Date().toISOString(), view: 'side', steps: g.steps, values: g.values }
}
