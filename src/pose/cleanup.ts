import { LEG } from './landmarks'
import { LIMB_GEOMETRY, type Limb } from './limb'

/**
 * Offline clean-up of a whole clip of MediaPipe output, using hindsight:
 *
 *  1. Left/right swap repair. MediaPipe often swaps legs in side views, sometimes the
 *     whole leg, sometimes only the feet. For every frame we consider 4 labellings
 *     (as-is, knees swapped, feet swapped, both) and pick the sequence that minimises
 *     joint *acceleration* (legs move smoothly; a swap is a huge jump) plus shin-length
 *     inconsistency. Exact via 2nd-order Viterbi (16 states).
 *  2. Impossible-anatomy repair: frames where a thigh or shin is far from that leg's
 *     typical length (MediaPipe "throwing" a joint) are dropped and re-filled by
 *     interpolating from the neighbouring good frames, or dimmed if the gap is long.
 *  3. Spike removal (Hampel filter) per coordinate.
 *  4. Zero-phase Gaussian smoothing (no lag, unlike a live filter).
 *  5. World landmarks: constant thigh/shin lengths (fixes "rubber legs" in the 3D replay).
 */

export interface Lm {
  x: number
  y: number
  z: number
  visibility: number
}

export interface RawFrame {
  t: number
  /** null when no person was detected */
  img: Lm[] | null
  world: Lm[] | null
}

export interface CleanupStats {
  frames: number
  detected: number
  /** frames whose leg labels were changed */
  swappedFrames: number
  /** number of separate swap episodes repaired */
  swapEpisodes: number
  spikesFixed: number
  /** joint-frames with impossible bone lengths that were re-filled by interpolation */
  bonesRepaired: number
  /** joint-frames too long a glitch to fill; shown dimmed (low confidence) */
  bonesDimmed: number
}

const KNEE_GROUP = [
  [LEG.left.hip, LEG.right.hip],
  [LEG.left.knee, LEG.right.knee],
] as const
const FOOT_GROUP = [
  [LEG.left.ankle, LEG.right.ankle],
  [LEG.left.heel, LEG.right.heel],
  [LEG.left.toe, LEG.right.toe],
] as const
const LOWER = [23, 24, 25, 26, 27, 28, 29, 30, 31, 32]

/** Shoulder-mid to hip-mid distance: a per-frame ruler that follows zoom / distance. */
function torsoLen(pts: Lm[], aspect: number) {
  const sx = (pts[11].x + pts[12].x) / 2
  const sy = (pts[11].y + pts[12].y) / 2
  const hx = (pts[23].x + pts[24].x) / 2
  const hy = (pts[23].y + pts[24].y) / 2
  return Math.max(1e-3, Math.hypot((sx - hx) * aspect, sy - hy))
}

/** Apply labelling state s (bit0 = swap hips+knees, bit1 = swap ankles+feet). */
function relabel<T>(pts: T[], s: number): T[] {
  if (s === 0) return pts
  const out = pts.slice()
  const swap = (pairs: readonly (readonly [number, number])[]) => {
    for (const [a, b] of pairs) {
      out[a] = pts[b]
      out[b] = pts[a]
    }
  }
  if (s & 1) swap(KNEE_GROUP)
  if (s & 2) swap(FOOT_GROUP)
  return out
}

export interface CleanupOptions {
  /**
   * Per-frame cost of overriding the model's own left/right labels. MediaPipe swaps legs a
   * lot in side views (keep it tiny); RTMPose labels are rarely wrong (make it large).
   */
  labelTrust?: number
  /**
   * The prosthetic leg and amputation level. Where the level puts the bending knee somewhere
   * other than where pose models look for it (transfemoral), the knee point is moved there;
   * see LIMB_GEOMETRY.
   */
  limb?: Limb
}

export function cleanupClip(
  raw: RawFrame[],
  aspect: number,
  opts: CleanupOptions = {},
): { frames: RawFrame[]; stats: CleanupStats } {
  const labelTrust = opts.labelTrust ?? 0.002
  const stats: CleanupStats = {
    frames: raw.length,
    detected: raw.filter((f) => f.img).length,
    swappedFrames: 0,
    swapEpisodes: 0,
    spikesFixed: 0,
    bonesRepaired: 0,
    bonesDimmed: 0,
  }
  // work on copies
  let frames: RawFrame[] = raw.map((f) => ({
    t: f.t,
    img: f.img ? f.img.map((p) => ({ ...p })) : null,
    world: f.world ? f.world.map((p) => ({ ...p })) : null,
  }))

  // ---- 1. swap repair, per contiguous detected segment ----------------------------------
  const P = (pts: Lm[], i: number) => [pts[i].x * aspect, pts[i].y] as const // height-normalised units
  // typical shin length as a fraction of the torso (scale-free)
  const shinRatios: number[] = []
  for (const f of frames)
    if (f.img)
      for (const side of ['left', 'right'] as const) {
        const k = P(f.img, LEG[side].knee)
        const a = P(f.img, LEG[side].ankle)
        shinRatios.push(Math.hypot(k[0] - a[0], k[1] - a[1]) / torsoLen(f.img, aspect))
      }
  shinRatios.sort((a, b) => a - b)
  const shinRatio = shinRatios[Math.floor(shinRatios.length / 2)] ?? 0.9

  const segments: [number, number][] = []
  for (let i = 0; i < frames.length; ) {
    if (!frames[i].img) {
      i++
      continue
    }
    let j = i
    while (j + 1 < frames.length && frames[j + 1].img) j++
    segments.push([i, j])
    i = j + 1
  }

  for (const [s0, s1] of segments) {
    const states = solveSwaps(frames.slice(s0, s1 + 1).map((f) => f.img!), aspect, shinRatio, labelTrust)
    let prev = 0
    states.forEach((s, k) => {
      const f = frames[s0 + k]
      if (s !== 0) {
        f.img = relabel(f.img!, s)
        f.world = f.world ? relabel(f.world, s) : null
        stats.swappedFrames++
        if (prev === 0) stats.swapEpisodes++
      }
      prev = s
    })
  }

  // ---- 2. collapsed legs, impossible bone lengths ----------------------------------------
  repairCollapse(frames, segments, aspect, shinRatio, stats)
  repairBones(frames, segments, aspect, stats)

  // ---- 3+4. spikes and smoothing, per segment and coordinate ---------------------------
  for (const [s0, s1] of segments) {
    const n = s1 - s0 + 1
    if (n < 5) continue
    for (const key of ['img', 'world'] as const) {
      if (!frames[s0][key]) continue
      for (const i of [...LOWER, 11, 12]) {
        for (const c of ['x', 'y', 'z'] as const) {
          const series = new Float64Array(n)
          for (let k = 0; k < n; k++) series[k] = frames[s0 + k][key]![i][c]
          if (c !== 'z' || key === 'world') stats.spikesFixed += hampel(series, 3, 3, key === 'img' ? 0.01 : 0.03)
          const smooth = gaussian(series, 1.2)
          for (let k = 0; k < n; k++) frames[s0 + k][key]![i][c] = smooth[k]
        }
      }
    }
  }

  // ---- 5. prosthetic knee centre ------------------------------------------------------------
  const kneeShift = opts.limb ? LIMB_GEOMETRY[opts.limb.level].kneeShift : 0
  if (opts.limb && kneeShift > 0) {
    const l = LEG[opts.limb.side]
    for (const f of frames)
      for (const key of ['img', 'world'] as const) {
        const p = f[key]
        if (!p) continue
        const sx = key === 'img' ? aspect : 1
        const hip = p[l.hip]
        const knee = p[l.knee]
        const ankle = p[l.ankle]
        const thigh = Math.hypot((knee.x - hip.x) * sx, knee.y - hip.y, key === 'world' ? knee.z - hip.z : 0)
        const shin = Math.hypot((ankle.x - knee.x) * sx, ankle.y - knee.y, key === 'world' ? ankle.z - knee.z : 0)
        if (thigh < 1e-6) continue
        const k = (kneeShift * shin) / thigh
        p[l.knee] = {
          ...knee,
          x: knee.x + (knee.x - hip.x) * k,
          y: knee.y + (knee.y - hip.y) * k,
          z: knee.z + (key === 'world' ? (knee.z - hip.z) * k : 0),
        }
      }
  }

  // ---- 6. rigid bones in world space -------------------------------------------------------
  frames = rigidBones(frames)
  return { frames, stats }
}

/**
 * 2nd-order Viterbi over labelling states. State at step t is the pair (s_{t-1}, s_t)
 * so the transition can score acceleration x_t - 2x_{t-1} + x_{t-2}.
 */
function solveSwaps(seq: Lm[][], aspect: number, shinRatio: number, labelTrust: number): number[] {
  const n = seq.length
  if (n === 0) return []
  // pre-compute labelled lower-body positions for each frame and state
  const pos: Float64Array[][] = seq.map((pts) =>
    [0, 1, 2, 3].map((s) => {
      const r = relabel(pts, s)
      const a = new Float64Array(LOWER.length * 2)
      LOWER.forEach((i, k) => {
        a[k * 2] = r[i].x * aspect
        a[k * 2 + 1] = r[i].y
      })
      return a
    }),
  )
  const kneeK = { left: LOWER.indexOf(LEG.left.knee), right: LOWER.indexOf(LEG.right.knee) }
  const ankK = { left: LOWER.indexOf(LEG.left.ankle), right: LOWER.indexOf(LEG.right.ankle) }

  // Unary: shin-length consistency + tiny preference for MediaPipe's own labels
  // (breaks the global L/R symmetry: the majority labelling wins).
  const torso = seq.map((pts) => torsoLen(pts, aspect))
  const unary = (t: number, s: number) => {
    const p = pos[t][s]
    const Lref = shinRatio * torso[t]
    let c = 0
    for (const side of ['left', 'right'] as const) {
      const dx = p[kneeK[side] * 2] - p[ankK[side] * 2]
      const dy = p[kneeK[side] * 2 + 1] - p[ankK[side] * 2 + 1]
      c += Math.max(0, Math.abs(Math.hypot(dx, dy) - Lref) - 0.1 * Lref)
      if (dy > 0) c += 0.5 * dy // ankle above knee: implausible
    }
    return 0.5 * c + (s & 1 ? labelTrust : 0) + (s & 2 ? labelTrust : 0)
  }
  const vel = (t: number, a: number, b: number) => {
    const p = pos[t][b]
    const q = pos[t - 1][a]
    let c = 0
    for (let k = 0; k < LOWER.length; k++) c += Math.hypot(p[k * 2] - q[k * 2], p[k * 2 + 1] - q[k * 2 + 1])
    return c
  }
  const acc = (t: number, a: number, b: number, c: number) => {
    const p = pos[t][c]
    const q = pos[t - 1][b]
    const r = pos[t - 2][a]
    let s = 0
    for (let k = 0; k < LOWER.length; k++)
      s += Math.hypot(p[k * 2] - 2 * q[k * 2] + r[k * 2], p[k * 2 + 1] - 2 * q[k * 2 + 1] + r[k * 2 + 1])
    return s
  }
  const SWITCH = 0.01 // discourage flicker between labellings

  if (n === 1) {
    let best = 0
    for (let s = 1; s < 4; s++) if (unary(0, s) < unary(0, best)) best = s
    return [best]
  }

  // dp[a*4+b] = best cost ending with (s_{t-1}=a, s_t=b)
  let dp = new Float64Array(16)
  const back: Int8Array[] = []
  for (let a = 0; a < 4; a++)
    for (let b = 0; b < 4; b++) dp[a * 4 + b] = unary(0, a) + unary(1, b) + 0.5 * vel(1, a, b) + (a !== b ? SWITCH : 0)
  for (let t = 2; t < n; t++) {
    const next = new Float64Array(16).fill(Infinity)
    const bk = new Int8Array(16)
    for (let b = 0; b < 4; b++)
      for (let c = 0; c < 4; c++) {
        const u = unary(t, c) + (b !== c ? SWITCH : 0)
        for (let a = 0; a < 4; a++) {
          const v = dp[a * 4 + b] + u + acc(t, a, b, c)
          if (v < next[b * 4 + c]) {
            next[b * 4 + c] = v
            bk[b * 4 + c] = a
          }
        }
      }
    dp = next
    back[t] = bk
  }
  let bestIdx = 0
  for (let i = 1; i < 16; i++) if (dp[i] < dp[bestIdx]) bestIdx = i
  const out = new Array<number>(n)
  out[n - 1] = bestIdx % 4
  out[n - 2] = Math.floor(bestIdx / 4)
  for (let t = n - 1; t >= 2; t--) out[t - 2] = back[t][out[t - 1] * 4 + out[t]]
  return out
}

const MAX_FILL_SECONDS = 0.6

/** Fill frames k in [i, j] for joints `idx` from the good frames either side (or dim if too long). */
function fillRun(frames: RawFrame[], i: number, j: number, s0: number, s1: number, joints: number[], maxFill: number, stats: CleanupStats) {
  const before = i - 1 >= s0 ? frames[i - 1] : null
  const after = j + 1 <= s1 ? frames[j + 1] : null
  const runLen = j - i + 1
  for (let k = i; k <= j; k++) {
    const f = frames[k]
    for (const idx of joints) {
      if (runLen <= maxFill && (before || after)) {
        const u = before && after ? (k - (i - 1)) / (runLen + 1) : 0
        for (const key of ['img', 'world'] as const) {
          const a = (before ?? after)![key]
          const b = (after ?? before)![key]
          const dst = f[key]
          if (!a || !b || !dst) continue
          dst[idx] = {
            x: a[idx].x + (b[idx].x - a[idx].x) * u,
            y: a[idx].y + (b[idx].y - a[idx].y) * u,
            z: a[idx].z + (b[idx].z - a[idx].z) * u,
            visibility: Math.min(a[idx].visibility, b[idx].visibility) * 0.9,
          }
        }
        stats.bonesRepaired++
      } else {
        if (f.img) f.img[idx] = { ...f.img[idx], visibility: 0 }
        if (f.world) f.world[idx] = { ...f.world[idx], visibility: 0 }
        stats.bonesDimmed++
      }
    }
  }
}

/**
 * Top-down pose models, when the legs overlap (or another person's leg is close), sometimes put
 * BOTH left and right joints on the same leg. Find runs where a left/right pair sits on top of
 * each other, decide which side jumped there (vs. its own trajectory just before / after), and
 * re-fill that side from the neighbouring frames. A genuine crossing (ankles passing mid-swing)
 * is brief and smooth, so interpolating it changes little.
 */
function repairCollapse(
  frames: RawFrame[],
  segments: [number, number][],
  aspect: number,
  shinRatio: number,
  stats: CleanupStats,
) {
  const fps = frames.length > 1 ? 1 / Math.max(1e-3, frames[1].t - frames[0].t) : 30
  const maxFill = Math.round(MAX_FILL_SECONDS * fps)
  const pairs = [
    { l: [LEG.left.knee], r: [LEG.right.knee] },
    { l: [LEG.left.ankle, LEG.left.heel, LEG.left.toe], r: [LEG.right.ankle, LEG.right.heel, LEG.right.toe] },
  ]
  const dist = (a: Lm, b: Lm) => Math.hypot((a.x - b.x) * aspect, a.y - b.y)
  for (const { l, r } of pairs) {
    const collapsed = (f: RawFrame) => {
      const p = f.img!
      return dist(p[l[0]], p[r[0]]) < 0.15 * shinRatio * torsoLen(p, aspect)
    }
    for (const [s0, s1] of segments) {
      let i = s0
      while (i <= s1) {
        if (!collapsed(frames[i])) {
          i++
          continue
        }
        let j = i
        while (j + 1 <= s1 && collapsed(frames[j + 1])) j++
        // which side jumped onto the other? compare each side with its own position next to the run
        const ref = i - 1 >= s0 ? frames[i - 1].img! : j + 1 <= s1 ? frames[j + 1].img! : null
        const at = ref === frames[i - 1]?.img ? frames[i].img! : frames[j].img!
        let wrong: number[]
        if (ref) wrong = dist(at[l[0]], ref[l[0]]) > dist(at[r[0]], ref[r[0]]) ? l : r
        else wrong = at[l[0]].visibility < at[r[0]].visibility ? l : r
        fillRun(frames, i, j, s0, s1, wrong, maxFill, stats)
        i = j + 1
      }
    }
  }
}

/**
 * A thigh (hip→knee) or shin (knee→ankle) whose image length is far outside that leg's
 * typical range means MediaPipe misplaced a joint. Mark the distal joint(s) bad, then
 * fill short bad runs by linear interpolation (image + world); dim long ones.
 */
function repairBones(frames: RawFrame[], segments: [number, number][], aspect: number, stats: CleanupStats) {
  // bone length relative to the torso in the same frame (robust to zoom / walking toward camera)
  const len = (pts: Lm[], a: number, b: number) =>
    Math.hypot((pts[a].x - pts[b].x) * aspect, pts[a].y - pts[b].y) / torsoLen(pts, aspect)
  const median = (v: number[]) => (v.length ? [...v].sort((x, y) => x - y)[v.length >> 1] : 0)
  const fps = frames.length > 1 ? 1 / Math.max(1e-3, frames[1].t - frames[0].t) : 30
  const maxFill = Math.round(MAX_FILL_SECONDS * fps)

  for (const side of ['left', 'right'] as const) {
    const l = LEG[side]
    const det = frames.filter((f) => f.img)
    const thighMed = median(det.map((f) => len(f.img!, l.hip, l.knee)))
    const shinMed = median(det.map((f) => len(f.img!, l.knee, l.ankle)))
    if (!thighMed || !shinMed) continue
    // Foreshortening can make a bone look short (leg pointing at camera), never much longer.
    const ok = (v: number, m: number) => v > 0.35 * m && v < 1.35 * m

    const groups: { joints: number[]; bad: (f: RawFrame) => boolean }[] = [
      { joints: [l.knee], bad: (f) => !ok(len(f.img!, l.hip, l.knee), thighMed) },
      {
        joints: [l.ankle, l.heel, l.toe],
        bad: (f) => !ok(len(f.img!, l.knee, l.ankle), shinMed) || !ok(len(f.img!, l.hip, l.knee), thighMed),
      },
    ]
    for (const [s0, s1] of segments) {
      for (const g of groups) {
        let i = s0
        while (i <= s1) {
          if (!g.bad(frames[i])) {
            i++
            continue
          }
          let j = i
          while (j + 1 <= s1 && g.bad(frames[j + 1])) j++
          fillRun(frames, i, j, s0, s1, g.joints, maxFill, stats)
          i = j + 1
        }
      }
    }
  }
}

/** Hampel filter in place: replace points far from the rolling median. Returns count fixed. */
function hampel(x: Float64Array, half: number, k: number, minDev: number): number {
  const n = x.length
  const src = Float64Array.from(x)
  let fixed = 0
  const win: number[] = []
  for (let i = 0; i < n; i++) {
    win.length = 0
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) win.push(src[j])
    win.sort((a, b) => a - b)
    const med = win[win.length >> 1]
    const devs = win.map((v) => Math.abs(v - med)).sort((a, b) => a - b)
    const mad = 1.4826 * devs[devs.length >> 1]
    if (Math.abs(src[i] - med) > Math.max(k * mad, minDev)) {
      x[i] = med
      fixed++
    }
  }
  return fixed
}

function gaussian(x: Float64Array, sigma: number): Float64Array {
  const r = Math.ceil(sigma * 3)
  const w: number[] = []
  for (let i = -r; i <= r; i++) w.push(Math.exp(-(i * i) / (2 * sigma * sigma)))
  const out = new Float64Array(x.length)
  for (let i = 0; i < x.length; i++) {
    let s = 0
    let ws = 0
    for (let j = -r; j <= r; j++) {
      const k = i + j
      if (k < 0 || k >= x.length) continue
      s += x[k] * w[j + r]
      ws += w[j + r]
    }
    out[i] = s / ws
  }
  return out
}

/** Enforce each leg's median thigh/shin length on world landmarks (directions kept). */
/** Constant thigh/shin lengths in world space (median over the clip), keeping each bone's direction. */
export function rigidBones(frames: RawFrame[]): RawFrame[] {
  const med = (v: number[]) => (v.length ? v.sort((a, b) => a - b)[v.length >> 1] : 0)
  const d = (a: Lm, b: Lm) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
  const shift = (w: Lm[], idx: number[], dx: number, dy: number, dz: number) => {
    for (const i of idx) w[i] = { ...w[i], x: w[i].x + dx, y: w[i].y + dy, z: w[i].z + dz }
  }

  // pelvis: constant hip width, symmetric about the hip centre; each leg moves with its hip
  const hipW = med(frames.filter((f) => f.world).map((f) => d(f.world![LEG.left.hip], f.world![LEG.right.hip])))
  if (hipW)
    for (const f of frames) {
      const w = f.world
      if (!w) continue
      const L = w[LEG.left.hip]
      const R = w[LEG.right.hip]
      const cur = d(L, R)
      if (cur < 1e-6) continue
      const k = (hipW / cur - 1) / 2
      const dx = (L.x - R.x) * k
      const dy = (L.y - R.y) * k
      const dz = (L.z - R.z) * k
      const l = LEG.left
      const r = LEG.right
      shift(w, [l.hip, l.knee, l.ankle, l.heel, l.toe], dx, dy, dz)
      shift(w, [r.hip, r.knee, r.ankle, r.heel, r.toe], -dx, -dy, -dz)
    }

  for (const side of ['left', 'right'] as const) {
    const l = LEG[side]
    const thigh = med(frames.filter((f) => f.world).map((f) => d(f.world![l.hip], f.world![l.knee])))
    const shin = med(frames.filter((f) => f.world).map((f) => d(f.world![l.knee], f.world![l.ankle])))
    const heel = med(frames.filter((f) => f.world).map((f) => d(f.world![l.ankle], f.world![l.heel])))
    const toe = med(frames.filter((f) => f.world).map((f) => d(f.world![l.ankle], f.world![l.toe])))
    if (!thigh || !shin) continue
    for (const f of frames) {
      const w = f.world
      if (!w) continue
      const setLen = (from: Lm, to: Lm, len: number, carry: number[]) => {
        const cur = d(from, to)
        if (cur < 1e-6) return
        const k = len / cur
        const nx = from.x + (to.x - from.x) * k
        const ny = from.y + (to.y - from.y) * k
        const nz = from.z + (to.z - from.z) * k
        const dx = nx - to.x
        const dy = ny - to.y
        const dz = nz - to.z
        for (const i of carry) {
          w[i] = { ...w[i], x: w[i].x + dx, y: w[i].y + dy, z: w[i].z + dz }
        }
      }
      // moving the knee drags the ankle + foot along; then fix the shin
      setLen(w[l.hip], w[l.knee], thigh, [l.knee, l.ankle, l.heel, l.toe])
      setLen(w[l.knee], w[l.ankle], shin, [l.ankle, l.heel, l.toe])
      // the foot keeps its shape too (heel and toe at fixed distances from the ankle)
      if (heel) setLen(w[l.ankle], w[l.heel], heel, [l.heel])
      if (toe) setLen(w[l.ankle], w[l.toe], toe, [l.toe])
    }
  }
  return frames
}
