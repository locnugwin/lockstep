import { rigidBones, type Lm, type RawFrame } from './cleanup'
import type { Point, Recording, Side } from './landmarks'

/**
 * True 3-D from two ordinary cameras: one SIDE view (sees forward/back + up/down) and one
 * FRONT view (sees left/right + up/down), roughly perpendicular. No calibration needed:
 *
 *  1. Sync: the two clips are usually started by hand, seconds apart. We cross-correlate a
 *     signal both cameras see the same way: "which foot is moving" (left-ankle speed minus
 *     right-ankle speed; the swing foot moves, the stance foot is planted, from any angle).
 *  2. Scale: each view is hip-centred and scaled per frame so the torso is 0.5 m (the same
 *     convention as the single-view lift), smoothed over time against detection noise.
 *  3. Fuse: x (forward) from the side view, z (left/right) from the front view, y (up/down)
 *     confidence-weighted from both. Axis signs come from the body itself, frame by frame
 *     (toes point forward; the left hip is on the left), so walking away from the front
 *     camera or turning round in front of the side camera doesn't mirror the skeleton.
 *
 * Output follows MediaPipe world-landmark conventions: metres, hip-centred, y down, and the
 * subject's left at +z (matching liftToWorld), so the 3-D replay works unchanged.
 */

export interface ViewTrack {
  /** cleaned frames of one camera (normalised image landmarks in `img`) */
  frames: RawFrame[]
  fps: number
  /** video width / height */
  aspect: number
}

export interface SyncResult {
  /** frame index in the front track = side index + offset */
  offset: number
  /** normalised cross-correlation at the chosen offset (0..1; > ~0.4 is a confident sync) */
  confidence: number
  /** overlap length at that offset, in frames */
  overlap: number
}

const L_ANKLE = 27
const R_ANKLE = 28
const TORSO_M = 0.5

const valid = (f: RawFrame | undefined): f is RawFrame & { img: Lm[] } => !!f?.img

/** Shoulder-mid to hip-mid distance in height-normalised units. */
function torso(p: Lm[], aspect: number) {
  const sx = ((p[11].x + p[12].x) / 2) * aspect
  const sy = (p[11].y + p[12].y) / 2
  const hx = ((p[23].x + p[24].x) / 2) * aspect
  const hy = (p[23].y + p[24].y) / 2
  return Math.max(1e-3, Math.hypot(sx - hx, sy - hy))
}

/** Rolling median (ignores NaN), window ±half. */
function rollingMedian(v: number[], half: number) {
  return v.map((_, i) => {
    const w = v.slice(Math.max(0, i - half), i + half + 1).filter((x) => !Number.isNaN(x))
    if (!w.length) return NaN
    w.sort((a, b) => a - b)
    return w[w.length >> 1]
  })
}

/** "Which foot is moving": |v_left| - |v_right| per frame, in torso lengths per frame. */
function footSignal(t: ViewTrack): number[] {
  const tor = rollingMedian(
    t.frames.map((f) => (valid(f) ? torso(f.img, t.aspect) : NaN)),
    15,
  )
  const speed = (i: number, j: number) => {
    const a = t.frames[i - 1]
    const b = t.frames[i]
    if (!valid(a) || !valid(b) || Number.isNaN(tor[i])) return NaN
    return Math.hypot((b.img[j].x - a.img[j].x) * t.aspect, b.img[j].y - a.img[j].y) / tor[i]
  }
  const s = t.frames.map((_, i) => (i === 0 ? NaN : speed(i, L_ANKLE) - speed(i, R_ANKLE)))
  // light smoothing (3-frame mean) to tame detection jitter
  return s.map((_, i) => {
    const w = [s[i - 1], s[i], s[i + 1]].filter((x) => x !== undefined && !Number.isNaN(x))
    return w.length ? w.reduce((a, b) => a + b, 0) / w.length : NaN
  })
}

/**
 * Find the time offset between the two clips. Both tracks must be at the same fps.
 * @param maxLagSec largest start-time difference to search (either direction)
 */
export function syncViews(side: ViewTrack, front: ViewTrack, maxLagSec = 8): SyncResult {
  const a = footSignal(side)
  const b = footSignal(front)
  const maxLag = Math.round(maxLagSec * side.fps)
  const minOverlap = Math.round(2 * side.fps)
  let best: SyncResult = { offset: 0, confidence: 0, overlap: 0 }
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let n = 0
    let sa = 0
    let sb = 0
    let saa = 0
    let sbb = 0
    let sab = 0
    for (let i = 0; i < a.length; i++) {
      const j = i + lag
      if (j < 0 || j >= b.length) continue
      const x = a[i]
      const y = b[j]
      if (Number.isNaN(x) || Number.isNaN(y)) continue
      n++
      sa += x
      sb += y
      saa += x * x
      sbb += y * y
      sab += x * y
    }
    if (n < minOverlap) continue
    const cov = sab / n - (sa / n) * (sb / n)
    const va = saa / n - (sa / n) ** 2
    const vb = sbb / n - (sb / n) ** 2
    if (va <= 0 || vb <= 0) continue
    // favour longer overlaps slightly: short overlaps correlate by chance
    const r = cov / Math.sqrt(va * vb)
    const score = r * Math.min(1, n / (4 * side.fps)) ** 0.25
    if (score > best.confidence) best = { offset: lag, confidence: score, overlap: n }
  }
  return best
}

/**
 * Fuse a synced side + front pair into world landmarks (one frame per side-view frame in
 * the overlap; frames missing in either view are dropped).
 */
export function fuseViews(side: ViewTrack, front: ViewTrack, offset: number): { t: number; world: Lm[] }[] {
  const torS = rollingMedian(
    side.frames.map((f) => (valid(f) ? torso(f.img, side.aspect) : NaN)),
    15,
  )
  const torF = rollingMedian(
    front.frames.map((f) => (valid(f) ? torso(f.img, front.aspect) : NaN)),
    15,
  )
  // forward sign in the side view: toes ahead of heels (smoothed so it only flips on a real turn)
  const fwd = rollingMedian(
    side.frames.map((f) =>
      valid(f) ? Math.sign(f.img[31].x + f.img[32].x - f.img[29].x - f.img[30].x) || NaN : NaN,
    ),
    15,
  )
  // left/right sign in the front view: subject's left hip on the image's right when facing camera
  const lat = rollingMedian(
    front.frames.map((f) => (valid(f) ? Math.sign(f.img[23].x - f.img[24].x) || NaN : NaN)),
    15,
  )

  const out: { t: number; world: Lm[] }[] = []
  const t0 = Math.max(0, -offset)
  for (let i = t0; i < side.frames.length; i++) {
    const j = i + offset
    if (j >= front.frames.length) break
    const s = side.frames[i]
    const f = front.frames[j]
    if (!valid(s) || !valid(f) || Number.isNaN(torS[i]) || Number.isNaN(torF[j])) continue
    const ks = TORSO_M / torS[i]
    const kf = TORSO_M / torF[j]
    const sHip = { x: ((s.img[23].x + s.img[24].x) / 2) * side.aspect, y: (s.img[23].y + s.img[24].y) / 2 }
    const fHip = { x: ((f.img[23].x + f.img[24].x) / 2) * front.aspect, y: (f.img[23].y + f.img[24].y) / 2 }
    const sx = Number.isNaN(fwd[i]) ? 1 : fwd[i]
    const sz = Number.isNaN(lat[j]) ? 1 : lat[j]
    const world = s.img.map((p, k) => {
      const q = f.img[k]
      const ys = (p.y - sHip.y) * ks
      const yf = (q.y - fHip.y) * kf
      const ws = Math.max(1e-3, p.visibility)
      const wf = Math.max(1e-3, q.visibility)
      return {
        x: sx * (p.x * side.aspect - sHip.x) * ks,
        y: (ys * ws + yf * wf) / (ws + wf),
        z: sz * (q.x * front.aspect - fHip.x) * kf,
        visibility: Math.min(p.visibility, q.visibility),
      }
    })
    out.push({ t: (i - t0) / side.fps, world })
  }
  return out
}

/**
 * Resample frames with irregular timestamps (a live camera) onto a fixed fps grid from
 * t = 0 to `duration`, interpolating between neighbours at most `maxGap` seconds apart.
 * Grid slots with no nearby detection are null (cleanup fills short gaps).
 */
export function resampleFrames(frames: RawFrame[], fps: number, duration: number, maxGap = 0.2): RawFrame[] {
  const out: RawFrame[] = []
  let k = 0
  const n = Math.floor(duration * fps) + 1
  for (let i = 0; i < n; i++) {
    const t = i / fps
    while (k + 1 < frames.length && frames[k + 1].t <= t) k++
    const a = frames[k]
    const b = frames[k + 1]
    const near = (f: RawFrame | undefined) => !!f?.img && Math.abs(f.t - t) <= 0.5 / fps
    if (a?.img && b?.img && a.t <= t && b.t >= t && b.t - a.t <= maxGap) {
      const u = (t - a.t) / Math.max(1e-6, b.t - a.t)
      const mix = (p: Lm[], q: Lm[]) =>
        p.map((v, j) => ({
          x: v.x + (q[j].x - v.x) * u,
          y: v.y + (q[j].y - v.y) * u,
          z: v.z + (q[j].z - v.z) * u,
          visibility: Math.min(v.visibility, q[j].visibility),
        }))
      out.push({ t, img: mix(a.img, b.img), world: a.world && b.world ? mix(a.world, b.world) : null })
    } else if (near(a)) out.push({ ...a, t })
    else if (near(b)) out.push({ ...b!, t })
    else out.push({ t, img: null, world: null })
  }
  return out
}

/**
 * Fuse + constant bone lengths + Recording (time re-based to the first fused frame).
 * Returns null when fewer than 6 frames had the subject in both views.
 */
export function fusedRecording(side: ViewTrack, front: ViewTrack, offset: number, prostheticSide?: Side): Recording | null {
  const fused = fuseViews(side, front, offset)
  if (fused.length < 6) return null
  const rigid = rigidBones(fused.map((f) => ({ t: f.t, img: null, world: f.world })))
  const t0 = rigid[0].t
  const frames = rigid.map((f) => ({ t: f.t - t0, world: f.world!.map((p) => [p.x, p.y, p.z, p.visibility] as Point) }))
  return { frames, duration: frames[frames.length - 1].t, createdAt: Date.now(), prostheticSide }
}
