/**
 * Turnarounds drawn from real motion capture. Tracking is at its worst while someone turns
 * round (the body is edge-on to both cameras and the legs hide each other), so for the replay
 * each turn is swapped for a real recorded human turnaround (CMU mocap, see turnClips.ts):
 *
 *  1. Match: every clip (and its mirror image, for the other turning direction) is tried at a
 *     range of speeds and offsets; the one whose walking just before and just after the turn
 *     best matches the person's own (leg poses relative to the hips, facing the same way) wins,
 *     so the hand-over into and out of the clip is seamless.
 *  2. Fit: the clip is rotated to the person's heading going in and coming out, time-stretched
 *     to their turn, and rebuilt with their own bone lengths.
 *  3. Blend: it fades in and out over the walking either side.
 *
 * The feet come from the clip, so they plant and pivot like a real person's; which foot is
 * on the floor is returned so the replay can pin it while the body travels over it.
 */
import type { Turn } from './gaitMetrics'
import { LEG, LM, type Point, type Recording, type Side } from './landmarks'
import { TURN_CLIPS, TURN_JOINTS } from './turnClips'

type V3 = [number, number, number]
const CLIP_FPS = 30

/** walking either side of the detected turn that the clip also replaces (s) */
const PAD_S = 0.45
/** cross-fade from the tracking into the clip and back (s) */
const BLEND_S = 0.3
/** speed-ups / slow-downs of a clip tried (playback rate) */
const RATES = [0.7, 0.76, 0.82, 0.88, 0.94, 1, 1.06, 1.12, 1.2, 1.3]
/** how far the clip's turn may sit from the detected turn's centre (s) */
const SHIFT_S = 0.45
/** cost of changing a clip's speed (per unit of |ln rate|), against pose mismatch */
const RATE_COST = 0.15
/** turns smaller than this are left to the tracking (rad) */
const MIN_TURN = (120 * Math.PI) / 180
/** a foot this much higher (m) than the other is off the floor */
const LIFT = 0.012

/** joints as indices into a clip frame */
const J = Object.fromEntries(TURN_JOINTS.map((n, i) => [n, i])) as Record<(typeof TURN_JOINTS)[number], number>
const CLIP_LEG = {
  left: { hip: J.L_HIP, knee: J.L_KNEE, ankle: J.L_ANKLE, heel: J.L_HEEL, toe: J.L_TOE, sh: J.L_SHOULDER },
  right: { hip: J.R_HIP, knee: J.R_KNEE, ankle: J.R_ANKLE, heel: J.R_HEEL, toe: J.R_TOE, sh: J.R_SHOULDER },
} as const
const SIDES = ['left', 'right'] as const

interface Clip {
  /** frames of joints (metres) */
  f: V3[][]
  /** turn start / end (s) */
  a: number
  b: number
  /** pelvis heading (rad, unwrapped) per frame */
  yaw: number[]
  /** which foot is on the floor per frame */
  planted: Side[]
  /** leg length (thigh + shin) for normalising poses */
  leg: number
  thigh: number
  shin: number
  halfHip: number
  sweep: number
}

const sub = (a: V3 | Point, b: V3 | Point): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const len = (a: V3) => Math.hypot(a[0], a[1], a[2])
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
const unit = (a: V3): V3 => scale(a, 1 / (len(a) || 1))
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const median = (v: number[]) => {
  const s = v.filter(Number.isFinite).sort((x, y) => x - y)
  return s.length ? s[s.length >> 1] : NaN
}
const smoothstep = (x: number) => {
  const t = Math.min(1, Math.max(0, x))
  return t * t * (3 - 2 * t)
}
/** heading (rad) from the hips: facing +x has the left hip at +z */
const hipYaw = (l: V3 | Point, r: V3 | Point) => Math.atan2(-(l[0] - r[0]), l[2] - r[2])
/** rotate about the vertical (y): heading yaw goes up by `a` */
const rotY = (p: V3, a: number): V3 => {
  const c = Math.cos(a)
  const s = Math.sin(a)
  return [p[0] * c - p[2] * s, p[1], p[0] * s + p[2] * c]
}

function decode(data: string, n: number): V3[][] {
  const bin = atob(data)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const v = new Int16Array(bytes.buffer)
  const per = TURN_JOINTS.length * 3
  return Array.from({ length: n }, (_, k) =>
    TURN_JOINTS.map((_, j) => [v[k * per + j * 3] / 1000, v[k * per + j * 3 + 1] / 1000, v[k * per + j * 3 + 2] / 1000] as V3),
  )
}

/** the clip as seen in a mirror: left and right swapped, so it turns the other way */
function mirror(f: V3[][]): V3[][] {
  const m = (p: V3): V3 => [p[0], p[1], -p[2]]
  return f.map((fr) => {
    const out = fr.map(m)
    for (const k of ['HIP', 'KNEE', 'ANKLE', 'HEEL', 'TOE', 'SHOULDER'] as const) {
      const l = J[`L_${k}`]
      const r = J[`R_${k}`]
      ;[out[l], out[r]] = [out[r], out[l]]
    }
    return out
  })
}

function prepare(f: V3[][], turn: [number, number]): Clip {
  const raw = f.map((fr) => hipYaw(fr[J.L_HIP], fr[J.R_HIP]))
  const yaw = [raw[0]]
  for (let i = 1; i < raw.length; i++) yaw.push(yaw[i - 1] + wrap(raw[i] - raw[i - 1]))
  const sole = (fr: V3[], s: Side) => Math.max(fr[CLIP_LEG[s].heel][1], fr[CLIP_LEG[s].toe][1])
  let cur: Side = sole(f[0], 'left') >= sole(f[0], 'right') ? 'left' : 'right'
  const planted = f.map((fr) => {
    const other: Side = cur === 'left' ? 'right' : 'left'
    // y is down: the planted foot is the lower one (larger y)
    if (sole(fr, other) > sole(fr, cur) + LIFT) cur = other
    return cur
  })
  const m = (fn: (fr: V3[]) => number) => median(f.map(fn))
  const thigh = m((fr) => (len(sub(fr[J.L_HIP], fr[J.L_KNEE])) + len(sub(fr[J.R_HIP], fr[J.R_KNEE]))) / 2)
  const shin = m((fr) => (len(sub(fr[J.L_KNEE], fr[J.L_ANKLE])) + len(sub(fr[J.R_KNEE], fr[J.R_ANKLE]))) / 2)
  return {
    f,
    a: turn[0] / CLIP_FPS,
    b: turn[1] / CLIP_FPS,
    yaw,
    planted,
    leg: thigh + shin,
    thigh,
    shin,
    halfHip: m((fr) => len(sub(fr[J.L_HIP], fr[J.R_HIP])) / 2),
    sweep: yaw[turn[1]] - yaw[turn[0]],
  }
}

let library: Clip[] | null = null
function clips(): Clip[] {
  if (!library) {
    library = []
    for (const c of TURN_CLIPS) {
      const f = decode(c.data, c.n)
      library.push(prepare(f, c.turn), prepare(mirror(f), c.turn))
    }
  }
  return library
}

/** a clip frame at time `t` (s), interpolated */
function sample(c: Clip, t: number): { p: V3[]; yaw: number; planted: Side } {
  const x = Math.min(c.f.length - 1, Math.max(0, t * CLIP_FPS))
  const i = Math.min(c.f.length - 2, Math.floor(x))
  const k = x - i
  const A = c.f[i]
  const B = c.f[i + 1]
  return {
    p: A.map((a, j) => [a[0] + (B[j][0] - a[0]) * k, a[1] + (B[j][1] - a[1]) * k, a[2] + (B[j][2] - a[2]) * k] as V3),
    yaw: c.yaw[i] + (c.yaw[i + 1] - c.yaw[i]) * k,
    planted: c.planted[Math.round(x)],
  }
}

/** pose signature for matching: knees, ankles and toes relative to the hips, facing +x, per leg length */
function signature(get: (side: Side, part: 'hip' | 'knee' | 'ankle' | 'toe') => V3, yaw: number, leg: number): number[] {
  const l = get('left', 'hip')
  const r = get('right', 'hip')
  const mid: V3 = [(l[0] + r[0]) / 2, (l[1] + r[1]) / 2, (l[2] + r[2]) / 2]
  const out: number[] = []
  for (const s of SIDES)
    for (const part of ['knee', 'ankle', 'toe'] as const) {
      const q = rotY(sub(get(s, part), mid), -yaw)
      out.push(q[0] / leg, q[1] / leg, q[2] / leg)
    }
  return out
}
const sigDist = (a: number[], b: number[]) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0) / a.length) * 3

interface Body {
  thigh: Record<Side, number>
  shin: Record<Side, number>
  halfHip: number
  /** heel and toe relative to the ankle, in the foot's own frame (forward, down, left) */
  heel: Record<Side, V3>
  toe: Record<Side, V3>
  torso: number
  halfSh: number
  leg: number
}

/** the person's proportions, from confident frames */
function measure(worlds: Point[][]): Body | null {
  const m = (fn: (w: Point[]) => number) => median(worlds.map(fn))
  const bone = (s: Side, a: 'hip' | 'knee', b: 'knee' | 'ankle') => m((w) => len(sub(w[LEG[s][a]], w[LEG[s][b]])))
  const footLocal = (s: Side, part: 'heel' | 'toe'): V3 => {
    const v = (k: 0 | 1 | 2) =>
      m((w) => {
        const fwd = unit(sub(w[LEG[s].toe], w[LEG[s].heel]))
        const flat = unit([fwd[0], 0, fwd[2]])
        const left: V3 = [-flat[2], 0, flat[0]]
        const d = sub(w[LEG[s][part]], w[LEG[s].ankle])
        return k === 0 ? d[0] * flat[0] + d[2] * flat[2] : k === 1 ? d[1] : d[0] * left[0] + d[2] * left[2]
      })
    return [v(0), v(1), v(2)]
  }
  const mid = (w: Point[], a: number, b: number): V3 => [(w[a][0] + w[b][0]) / 2, (w[a][1] + w[b][1]) / 2, (w[a][2] + w[b][2]) / 2]
  const body: Body = {
    thigh: { left: bone('left', 'hip', 'knee'), right: bone('right', 'hip', 'knee') },
    shin: { left: bone('left', 'knee', 'ankle'), right: bone('right', 'knee', 'ankle') },
    halfHip: m((w) => len(sub(w[LM.L_HIP], w[LM.R_HIP])) / 2),
    heel: { left: footLocal('left', 'heel'), right: footLocal('right', 'heel') },
    toe: { left: footLocal('left', 'toe'), right: footLocal('right', 'toe') },
    torso: m((w) => len(sub(mid(w, LM.L_SHOULDER, LM.R_SHOULDER), mid(w, LM.L_HIP, LM.R_HIP)))),
    halfSh: m((w) => len(sub(w[LM.L_SHOULDER], w[LM.R_SHOULDER])) / 2),
    leg: 0,
  }
  body.leg = (body.thigh.left + body.thigh.right + body.shin.left + body.shin.right) / 2
  const nums = [body.leg, body.halfHip, body.torso, body.halfSh, ...body.heel.left, ...body.toe.left, ...body.heel.right, ...body.toe.right]
  return nums.every(Number.isFinite) && body.leg > 0.3 ? body : null
}

/** the clip pose (already rotated) rebuilt with the person's bone lengths, as a full world pose */
function retarget(c: Clip, p: V3[], base: Point[], body: Body): Point[] {
  const out = base.map((q) => [q[0], q[1], q[2], q[3]] as Point)
  const set = (i: number, v: V3) => (out[i] = [v[0], v[1], v[2], 1])
  const cl = p[J.L_HIP]
  const cr = p[J.R_HIP]
  const mid: V3 = [(cl[0] + cr[0]) / 2, (cl[1] + cr[1]) / 2, (cl[2] + cr[2]) / 2]
  const lat = unit(sub(cl, cr))
  for (const s of SIDES) {
    const L = CLIP_LEG[s]
    const sgn = s === 'left' ? 1 : -1
    const hip: V3 = [lat[0] * sgn * body.halfHip, (p[L.hip][1] - mid[1]) * (body.halfHip / c.halfHip), lat[2] * sgn * body.halfHip]
    const knee: V3 = hip.map((h, k) => h + unit(sub(p[L.knee], p[L.hip]))[k] * body.thigh[s]) as V3
    const ankle: V3 = knee.map((h, k) => h + unit(sub(p[L.ankle], p[L.knee]))[k] * body.shin[s]) as V3
    // the foot keeps the person's own shape, posed like the clip's foot
    const fwd = unit(sub(p[L.toe], p[L.heel]))
    const left = unit([-fwd[2], 0, fwd[0]])
    const down = unit([fwd[1] * left[2] - fwd[2] * left[1], fwd[2] * left[0] - fwd[0] * left[2], fwd[0] * left[1] - fwd[1] * left[0]])
    const dn: V3 = down[1] < 0 ? scale(down, -1) : down // y is down
    const place = (q: V3): V3 => [
      ankle[0] + fwd[0] * q[0] + dn[0] * q[1] + left[0] * q[2],
      ankle[1] + fwd[1] * q[0] + dn[1] * q[1] + left[1] * q[2],
      ankle[2] + fwd[2] * q[0] + dn[2] * q[1] + left[2] * q[2],
    ]
    const lg = LEG[s]
    set(lg.hip, hip)
    set(lg.knee, knee)
    set(lg.ankle, ankle)
    set(lg.heel, place(body.heel[s]))
    set(lg.toe, place(body.toe[s]))
    const sh = sub(p[L.sh], mid)
    const k = body.torso / Math.max(0.2, len(sub(scale([p[J.L_SHOULDER][0] + p[J.R_SHOULDER][0], p[J.L_SHOULDER][1] + p[J.R_SHOULDER][1], p[J.L_SHOULDER][2] + p[J.R_SHOULDER][2]], 0.5), mid)))
    set(s === 'left' ? LM.L_SHOULDER : LM.R_SHOULDER, scale(sh, k))
  }
  return out
}

export interface MocapTurnResult {
  worlds: Point[][]
  /** which foot is on the floor (frames the clip drew), else null */
  planted: (Side | null)[]
  /** turns drawn from mocap, with the clip chosen (for debugging) */
  used: { turn: Turn; clip: number; rate: number; cost: number }[]
}

/**
 * Replaces every turnaround in `worlds` (recording space: hip-centred, y down) with the
 * best-matching mocap turn. Turns it can't fit (too small, cut off by the clip's end) are left.
 */
export function mocapTurns(rec: Recording, worlds: Point[][], turns: Turn[]): MocapTurnResult {
  // a mirrored skeleton (left at -z facing +x, as single-camera lifts can be) is handled by
  // mirroring it into the clips' convention and back
  const hand = median(
    worlds
      .filter((_, i) => !rec.frames[i]?.lowConfidence)
      .map((w) => {
        const fx = w[LM.L_TOE][0] + w[LM.R_TOE][0] - w[LM.L_HEEL][0] - w[LM.R_HEEL][0]
        const fz = w[LM.L_TOE][2] + w[LM.R_TOE][2] - w[LM.L_HEEL][2] - w[LM.R_HEEL][2]
        const lx = w[LM.L_HIP][0] - w[LM.R_HIP][0]
        const lz = w[LM.L_HIP][2] - w[LM.R_HIP][2]
        return Math.sign(fx * lz - fz * lx)
      }),
  )
  if (hand < 0) {
    const flip = (ws: Point[][]) => ws.map((w) => w.map((q) => [q[0], q[1], -q[2], q[3]] as Point))
    const r = fitTurns(rec, flip(worlds), turns.map((t) => ({ ...t, angle: -t.angle })))
    return { ...r, worlds: flip(r.worlds) }
  }
  return fitTurns(rec, worlds, turns)
}

function fitTurns(rec: Recording, worlds: Point[][], turns: Turn[]): MocapTurnResult {
  const F = rec.frames
  const planted: (Side | null)[] = new Array(worlds.length).fill(null)
  const used: MocapTurnResult['used'] = []
  const out = worlds.slice()
  if (!turns.length || F.length < 10) return { worlds: out, planted, used }
  const body = measure(worlds.filter((_, i) => !F[i].lowConfidence))
  if (!body) return { worlds: out, planted, used }
  const lib = clips()
  const idx = (t: number) => {
    let i = F.findIndex((f) => f.t >= t)
    if (i < 0) i = F.length - 1
    return i
  }
  // the person's heading per frame (hips, smoothed and unwrapped)
  const raw = worlds.map((w) => hipYaw(w[LM.L_HIP], w[LM.R_HIP]))
  const yawU = [raw[0]]
  for (let i = 1; i < raw.length; i++) yawU.push(yawU[i - 1] + wrap(raw[i] - raw[i - 1]))
  const yawAt = (i: number) => {
    const r = 4
    let s = 0
    let n = 0
    for (let k = Math.max(0, i - r); k <= Math.min(worlds.length - 1, i + r); k++) {
      s += yawU[k]
      n++
    }
    return s / n
  }
  const userSig = (i: number) =>
    signature((s, part) => worlds[i][LEG[s][part]].slice(0, 3) as V3, yawAt(i), body.leg)

  for (const tr of turns) {
    if (Math.abs(tr.angle) < MIN_TURN) continue
    const iE = idx(tr.t0 - PAD_S)
    const iX = idx(tr.t1 + PAD_S)
    if (iX - iE < 10 || F[iE].t > tr.t0 - PAD_S + 0.1 || F[iX].t < tr.t1 + PAD_S - 0.1) continue
    const tE = F[iE].t
    const tX = F[iX].t
    const yE = yawAt(iE)
    const yX = yawAt(iX)
    // which way round: the tracked heading where it turned far enough, else the gait analysis
    const swept = yX - yE
    const dir = Math.abs(swept) > MIN_TURN && Math.abs(swept) < 1.6 * Math.PI ? Math.sign(swept) : Math.sign(tr.angle)
    const sE = userSig(iE)
    const sX = userSig(iX)
    const mid = (tr.t0 + tr.t1) / 2

    let best: { c: number; rate: number; cE: number; cost: number } | null = null
    lib.forEach((c, ci) => {
      if (Math.sign(c.sweep) !== dir) return
      const cMid = (c.a + c.b) / 2
      const clipLen = (c.f.length - 1) / CLIP_FPS
      for (const rate of RATES) {
        for (let sh = -SHIFT_S; sh <= SHIFT_S + 1e-9; sh += 1 / CLIP_FPS) {
          const cE = cMid + sh - (mid - tE) * rate
          const cX = cE + (tX - tE) * rate
          if (cE < 0 || cX > clipLen) continue
          const a = sample(c, cE)
          const b = sample(c, cX)
          const sigC = (q: V3[], yaw: number) => signature((s, part) => q[CLIP_LEG[s][part]], yaw, c.leg)
          const cost = sigDist(sE, sigC(a.p, a.yaw)) + sigDist(sX, sigC(b.p, b.yaw)) + RATE_COST * Math.abs(Math.log(rate))
          if (!best || cost < best.cost) best = { c: ci, rate, cE, cost }
        }
      }
    })
    if (!best) continue
    const { c: ci, rate, cE, cost } = best as { c: number; rate: number; cE: number; cost: number }
    const c = lib[ci]
    const cX = cE + (tX - tE) * rate
    const y0 = yE - sample(c, cE).yaw
    // whatever the clip turned beyond (or short of) the person's turn is spread over the turn
    const resid = wrap(yX - sample(c, cX).yaw - y0)
    for (let i = iE; i <= iX; i++) {
      const t = F[i].t
      const u = (t - tE) / (tX - tE)
      const s = sample(c, cE + (t - tE) * rate)
      const rot = y0 + resid * smoothstep(u)
      const pose = retarget(
        c,
        s.p.map((q) => rotY(q, rot)),
        worlds[i],
        body,
      )
      const w = Math.min(smoothstep((t - tE) / BLEND_S), smoothstep((tX - t) / BLEND_S))
      out[i] = worlds[i].map((q, j) => {
        const m = pose[j]
        return [q[0] + (m[0] - q[0]) * w, q[1] + (m[1] - q[1]) * w, q[2] + (m[2] - q[2]) * w, q[3]] as Point
      })
      if (w > 0.5) planted[i] = s.planted
    }
    used.push({ turn: tr, clip: ci, rate, cost })
  }
  return { worlds: out, planted, used }
}
