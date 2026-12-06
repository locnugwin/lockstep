import { cleanupClip, type Lm, type RawFrame } from './cleanup'
import { refine3d } from './refine3d'
import { clipTorso, imageLeg } from './scale'
import { edgeTimes, flagTimes } from './recording'
import type { Point, Recording, Side } from './landmarks'
import type { Limb } from './limb'

/**
 * True 3-D from two ordinary cameras: one SIDE view (sees forward/back + up/down) and one
 * FRONT view (sees left/right + up/down), roughly perpendicular. No calibration needed:
 *
 *  1. Sync: the two clips are usually started by hand, seconds apart. We cross-correlate a
 *     signal both cameras see the same way: "which foot is moving" (left-ankle speed minus
 *     right-ankle speed; the swing foot moves, the stance foot is planted, from any angle).
 *  2. Scale: each view is hip-centred and scaled per frame so the torso is 0.5 m (the same
 *     convention as the single-view lift), smoothed over time against detection noise.
 *  3. Fuse in a fixed room frame: x from the side camera's horizontal, z from the front
 *     camera's horizontal, y (up/down) confidence-weighted from both. One mirror sign for the
 *     whole clip keeps the skeleton right-handed; turning round is a real rotation.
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
 *
 * The axes are fixed to the ROOM, not the body: x = the side camera's image horizontal,
 * z = the front camera's image horizontal (the two cameras are at ~90°, so these are
 * perpendicular room directions), y = vertical. Turning round is therefore a real rotation
 * of the skeleton. The only unknown is a mirror (which way z points relative to x), decided
 * once for the whole clip so the skeleton has the subject's left on their left.
 */
export function fuseViews(side: ViewTrack, front: ViewTrack, offset: number): { t: number; world: Lm[] }[] {
  // per-frame ruler, robust to the shoulders being out of frame (see clipTorso)
  const torS = clipTorso(side.frames.map((f) => f.img), side.aspect)
  const torF = clipTorso(front.frames.map((f) => f.img), front.aspect)
  // which way the subject faces in the side view (+1: toward +x), for frames the front
  // camera can't help with
  const facing = rollingMedian(
    side.frames.map((f) => (valid(f) ? Math.sign(f.img[31].x + f.img[32].x - f.img[29].x - f.img[30].x) || NaN : NaN)),
    15,
  )

  // pass 1: per frame, what each view says about each joint (y from both, x from the side,
  // z from the front where it really sees the joint) and how much to trust it
  type Pre = { t: number; world: Lm[]; ys: number[]; yf: number[]; ws: number[]; wf: number[]; zFront: number[]; facing: number }
  const pre: Pre[] = []
  const t0 = Math.max(0, -offset)
  for (let i = t0; i < side.frames.length; i++) {
    const j = i + offset
    if (j >= front.frames.length) break
    const s = side.frames[i]
    const f = front.frames[j]
    // the side view carries forward/back: without the hips in it there is no frame
    if (!valid(s) || !hipsSeen(s.img) || Number.isNaN(torS[i])) continue
    // the front view only counts when it sees the hips too (a camera close to the floor
    // often cuts them off, and the model's guess for them then distorts every joint)
    const fOk = !!f && valid(f) && hipsSeen(f.img) && !Number.isNaN(torF[j])
    const ks = TORSO_M / torS[i]
    const kf = fOk ? TORSO_M / torF[j] : 0
    const sHip = { x: ((s.img[23].x + s.img[24].x) / 2) * side.aspect, y: (s.img[23].y + s.img[24].y) / 2 }
    const fHip = fOk ? { x: ((f.img[23].x + f.img[24].x) / 2) * front.aspect, y: (f.img[23].y + f.img[24].y) / 2 } : null
    const ys: number[] = []
    const yf: number[] = []
    const ws: number[] = []
    const wf: number[] = []
    const zFront: number[] = []
    const world = s.img.map((p, k) => {
      const q = fOk ? f.img[k] : null
      ws.push(Math.max(1e-3, p.visibility * (inFrame(p) ? 1 : 0.05)))
      wf.push(q && fHip ? q.visibility * (inFrame(q) ? 1 : 0) : 0)
      ys.push((p.y - sHip.y) * ks)
      yf.push(q && fHip ? (q.y - fHip.y) * kf : NaN)
      zFront.push(q && fHip && wf[k] > 0 ? (q.x * front.aspect - fHip.x) * kf : NaN)
      return {
        x: (p.x * side.aspect - sHip.x) * ks,
        y: 0,
        z: 0,
        visibility: q ? Math.min(p.visibility, q.visibility) : p.visibility,
      }
    })
    pre.push({ t: (i - t0) / side.fps, world, ys, yf, ws, wf, zFront, facing: Number.isNaN(facing[i]) ? 1 : facing[i] })
  }

  // handedness vote over frames where the front view gave the feet and hips: facing +x the
  // subject's left must be at +z (MediaPipe / liftToWorld convention)
  let vote = 0
  for (const { world: w, zFront: z } of pre) {
    if ([23, 24, 29, 30, 31, 32].some((k) => Number.isNaN(z[k]))) continue
    const fx = w[31].x + w[32].x - w[29].x - w[30].x
    const fz = z[31] + z[32] - z[29] - z[30]
    const lx = w[23].x - w[24].x
    const lz = z[23] - z[24]
    vote += Math.sign(fz * lx - fx * lz)
  }
  const sign = vote > 0 ? -1 : 1

  // pass 2, per joint over time. Switching source frame by frame (front camera sees the
  // ankle, then doesn't) makes the joint jump, so: short front-view dropouts are bridged
  // from the front track itself, and the weights cross-fade over a few frames.
  const n = pre.length
  const out = pre.map(({ t, world }) => ({ t, world: world.map((p) => ({ ...p })) }))
  for (let k = 0; k < (pre[0]?.world.length ?? 0); k++) {
    const zF = bridgeGaps(pre.map((f) => f.zFront[k]), BRIDGE_FRAMES)
    const yF = bridgeGaps(pre.map((f) => f.yf[k]), BRIDGE_FRAMES)
    // trust in the front view for this joint, faded in and out
    const seen = smoothSeries(zF.map((z) => (Number.isNaN(z) ? 0 : 1)), FADE_SIGMA)
    const wf = smoothSeries(pre.map((f, i) => (Number.isNaN(yF[i]) ? 0 : Math.max(f.wf[k], 0.5 * seen[i]))), FADE_SIGMA)
    const ws = smoothSeries(pre.map((f) => f.ws[k]), FADE_SIGMA)
    for (let i = 0; i < n; i++) {
      const fallback = pre[i].facing * sideOffset(k)
      const zf = Number.isNaN(zF[i]) ? fallback : sign * zF[i]
      out[i].world[k].z = seen[i] * zf + (1 - seen[i]) * fallback
      const yf = Number.isNaN(yF[i]) ? 0 : yF[i]
      const w2 = Number.isNaN(yF[i]) ? 0 : wf[i]
      out[i].world[k].y = (pre[i].ys[k] * ws[i] + yf * w2) / (ws[i] + w2)
    }
  }
  return out
}

/** front-view dropouts up to this long (frames) are bridged by interpolation */
const BRIDGE_FRAMES = 10
/** cross-fade between sources over about this many frames (Gaussian sigma) */
const FADE_SIGMA = 3

/** linear interpolation across NaN runs of at most maxGap samples (ends left NaN) */
function bridgeGaps(v: number[], maxGap: number): number[] {
  const out = v.slice()
  let last = -1
  for (let i = 0; i < v.length; i++) {
    if (Number.isNaN(v[i])) continue
    if (last >= 0 && i - last > 1 && i - last - 1 <= maxGap)
      for (let g = last + 1; g < i; g++) out[g] = v[last] + ((v[i] - v[last]) * (g - last)) / (i - last)
    last = i
  }
  return out
}

/** Gaussian smoothing of a series (edges renormalised) */
function smoothSeries(v: number[], sigma: number): number[] {
  const r = Math.ceil(sigma * 3)
  const w = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)))
  return v.map((_, i) => {
    let s = 0
    let ws = 0
    for (let d = -r; d <= r; d++) {
      const x = v[i + d]
      if (x === undefined) continue
      s += x * w[d + r]
      ws += w[d + r]
    }
    return s / ws
  })
}

const inFrame = (p: Lm) => p.x > 0.01 && p.x < 0.99 && p.y > 0.01 && p.y < 0.99
const hipsSeen = (img: Lm[]) => [23, 24].every((i) => inFrame(img[i]) && img[i].visibility >= 0.4)
const LEFT_BODY = new Set([11, 13, 15, 23, 25, 27, 29, 31])
const RIGHT_BODY = new Set([12, 14, 16, 24, 26, 28, 30, 32])
/** sideways position of a joint (m, left +) when only the side view sees it (as liftToWorld) */
const sideOffset = (k: number) =>
  LEFT_BODY.has(k) ? (k <= 16 ? 0.17 : 0.09) : RIGHT_BODY.has(k) ? (k <= 16 ? -0.17 : -0.09) : 0

const LEG_BONES: [number, number][] = [
  [23, 25],
  [25, 27],
  [24, 26],
  [26, 28],
]

/**
 * How much the fused leg bones change length over the clip (mean coefficient of variation).
 * Real bones are rigid, so the correct time alignment of the two views minimises this.
 */
export function boneVariation(world: Lm[][]): number {
  if (world.length < 2) return Infinity
  let tot = 0
  for (const [a, b] of LEG_BONES) {
    const L = world.map((w) => Math.hypot(w[a].x - w[b].x, w[a].y - w[b].y, w[a].z - w[b].z))
    const m = L.reduce((s, v) => s + v, 0) / L.length
    tot += Math.sqrt(L.reduce((s, v) => s + (v - m) ** 2, 0) / L.length) / m
  }
  return tot / LEG_BONES.length
}

/**
 * Small time lag between two cameras that share a clock (e.g. a phone over Continuity
 * Camera arrives ~0.1-0.2 s after the laptop webcam): the offset (front index = side index
 * + offset) within ±maxLag frames whose fusion has the most rigid leg bones.
 */
/**
 * Camera delay from foot timing: which heel is lower (left minus right heel height) is seen
 * the same way by any camera, so the two views' series line up at the true delay. Null when
 * the correlation has no clear peak (too little walking with both feet visible).
 */
export function heelLag(side: ViewTrack, front: ViewTrack, maxLag: number): { offset: number; variation: number; confident: boolean } | null {
  const sig = (v: ViewTrack) =>
    v.frames.map((f) => (f.img && Math.min(f.img[29].visibility, f.img[30].visibility) >= 0.4 ? f.img[29].y - f.img[30].y : NaN))
  const a = sig(side)
  const b = sig(front)
  const corr = (lag: number) => {
    const xs: number[] = []
    const ys: number[] = []
    for (let i = 0; i < a.length; i++) {
      const j = i + lag
      if (j < 0 || j >= b.length || Number.isNaN(a[i]) || Number.isNaN(b[j])) continue
      xs.push(a[i])
      ys.push(b[j])
    }
    if (xs.length < 2 * side.fps) return 0
    const mx = xs.reduce((s, v) => s + v, 0) / xs.length
    const my = ys.reduce((s, v) => s + v, 0) / ys.length
    let sxy = 0
    let sxx = 0
    let syy = 0
    for (let k = 0; k < xs.length; k++) {
      sxy += (xs[k] - mx) * (ys[k] - my)
      sxx += (xs[k] - mx) ** 2
      syy += (ys[k] - my) ** 2
    }
    // a leg-label mix-up in one view flips the sign: either way the timing matches
    return Math.abs(sxy) / Math.sqrt(sxx * syy || 1)
  }
  let best = { offset: 0, c: corr(0) }
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const c = corr(lag)
    if (c > best.c) best = { offset: lag, c }
  }
  if (best.c < HEEL_LAG_MIN_CORR || Math.abs(best.offset) >= maxLag) return null
  return { offset: best.offset, variation: 1 - best.c, confident: true }
}

export function estimateLag(
  side: ViewTrack,
  front: ViewTrack,
  maxLag: number,
): { offset: number; variation: number; confident: boolean } {
  const score = (lag: number) => {
    const fused = fuseViews(side, front, lag)
    return fused.length < side.fps ? Infinity : boneVariation(fused.map((f) => f.world))
  }
  const zero = score(0)
  let best = { offset: 0, variation: zero }
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const v = lag === 0 ? zero : score(lag)
    if (v < best.variation) best = { offset: lag, variation: v }
  }
  // only trust a clear minimum inside the search range; otherwise assume no delay
  const confident = Math.abs(best.offset) < maxLag && best.variation < 0.92 * zero
  return confident || best.offset === 0 ? { ...best, confident } : { offset: 0, variation: zero, confident: false }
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
/** the lab's prosthesis option is an above-knee (transfemoral) leg on one side */
export const aboveKnee = (side?: Side): Limb | undefined => (side ? { side, level: 'transfemoral' } : undefined)

export function fusedRecording(side: ViewTrack, front: ViewTrack, offset: number, prostheticSide?: Side): Recording | null {
  const fused = fuseViews(side, front, offset)
  if (fused.length < 6) return null
  const refined = refine3d(fused)
  if (refined.length < 6) return null
  const t0 = refined[0].t
  // the side camera carries forward/back and knee bend: where it has the legs cut off by the
  // frame edge, angles are unreliable (fused time = side time - the lag trim)
  const trim = Math.max(0, -offset) / side.fps
  const flags = flagTimes(
    refined.map((f) => f.t),
    edgeTimes(side.frames).map((t) => t - trim),
  )
  const frames = refined.map((f, i) => ({
    t: f.t - t0,
    world: f.world.map((p) => [p.x, p.y, p.z, p.visibility] as Point),
    ...(flags[i] ? { lowConfidence: true } : {}),
  }))
  const raw = fused.map((f) => ({ t: f.t - t0, world: f.world.map((p) => [p.x, p.y, p.z, p.visibility] as Point) }))
  return { frames, duration: frames[frames.length - 1].t, createdAt: Date.now(), prostheticSide, limb: aboveKnee(prostheticSide), raw }
}

/** frames whose knees/ankles are this unsure are dropped (walking in/out of frame) */
const MIN_LEG_VIS = 0.35
/** largest camera-to-camera delay searched for (phone over Wi-Fi vs built-in webcam) */
/** heel timing must correlate at least this well between the views to set the delay */
const HEEL_LAG_MIN_CORR = 0.5
const MAX_LAG_SEC = 0.6
/** swap the cameras when the "side" one sees the hips this many times wider than the "front" one */
const SWAP_MARGIN = 2

/** re-pair knees and feet when that makes the shins this much (share of a shin) closer to their usual length */
const SHIN_PAIR_GAIN = 0.25

/**
 * The browser's pose model often swaps just the knees in a side view: each knee sits on a real
 * knee, but on the other leg, so each drawn shin runs from one leg's knee to the other leg's
 * foot (an X between the legs). A shin keeps its length, and a wrongly paired one comes out much
 * too long or short: where swapping the two knees brings both shins clearly closer to their
 * usual lengths, the knees are swapped.
 */
function pairShins(frames: RawFrame[], aspect: number): RawFrame[] {
  const d = (a: Lm, b: Lm) => Math.hypot((a.x - b.x) * aspect, a.y - b.y)
  const med = (v: number[]) => (v.length ? v.sort((a, b) => a - b)[v.length >> 1] : NaN)
  const shin = {
    left: med(frames.filter((f) => f.img).map((f) => d(f.img![25], f.img![27]))),
    right: med(frames.filter((f) => f.img).map((f) => d(f.img![26], f.img![28]))),
  }
  if (!(shin.left > 0 && shin.right > 0)) return frames
  return frames.map((f) => {
    const im = f.img
    if (!im) return f
    const kept = Math.abs(d(im[25], im[27]) - shin.left) + Math.abs(d(im[26], im[28]) - shin.right)
    const swapped = Math.abs(d(im[26], im[27]) - shin.left) + Math.abs(d(im[25], im[28]) - shin.right)
    if (kept - swapped < SHIN_PAIR_GAIN * (shin.left + shin.right)) return f
    const out = im.slice()
    out[25] = im[26]
    out[26] = im[25]
    return { ...f, img: out }
  })
}

/** knees closer than this (share of the leg's length) in a side view are on top of each other */
const KNEE_COLLAPSE = 0.1
/** ...while the ankles are at least this far apart: the legs are not simply side by side */
const ANKLES_APART = 0.2
/** how far a knee must bend backward (°) to be moved, and how many times further than the
 * other leg's (a collapsed knee is clearly the odd one out) */
const KNEE_WRONG = 30
const KNEE_WRONG_RATIO = 2

/**
 * In a side view the pose model sometimes puts both knees on the same knee, the near natural
 * one, when the other leg is behind it (a prosthetic socket it does not read as a knee): that
 * leg's line then runs from its hip to the wrong knee and back to its own foot, bent backward
 * or with its thigh and shin the wrong lengths. When both knees coincide but the ankles are
 * apart, the leg that looks wrong gets its knee rebuilt from its hip and ankle with its usual
 * thigh and shin (lengths from the frames where the knees are apart), bent toward the toes.
 */
function splitCollapsedKnees(frames: RawFrame[], aspect: number): RawFrame[] {
  const P = (p: Lm) => ({ x: p.x * aspect, y: p.y })
  const d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y)
  const legs = { left: [23, 25, 27], right: [24, 26, 28] } as const
  const med = (v: number[]) => (v.length ? v.sort((a, b) => a - b)[v.length >> 1] : NaN)
  const lens = (img: Lm[], side: Side) => {
    const [h, k, a] = legs[side].map((j) => P(img[j]))
    return { thigh: d(h, k), shin: d(k, a) }
  }
  const legLen = med(frames.filter((f) => f.img).map((f) => (lens(f.img!, 'left').thigh + lens(f.img!, 'left').shin + lens(f.img!, 'right').thigh + lens(f.img!, 'right').shin) / 2))
  if (!Number.isFinite(legLen) || legLen <= 0) return frames
  const apart = frames.filter((f) => f.img && d(P(f.img[25]), P(f.img[26])) > 2 * KNEE_COLLAPSE * legLen)
  const usual = {} as Record<Side, { thigh: number; shin: number }>
  for (const side of ['left', 'right'] as const)
    usual[side] = { thigh: med(apart.map((f) => lens(f.img!, side).thigh)), shin: med(apart.map((f) => lens(f.img!, side).shin)) }
  if (![usual.left, usual.right].every((u) => u.thigh > 0 && u.shin > 0)) return frames
  return frames.map((f) => {
    const img = f.img
    if (!img) return f
    if (d(P(img[25]), P(img[26])) > KNEE_COLLAPSE * legLen || d(P(img[27]), P(img[28])) < ANKLES_APART * legLen) return f
    // the way the feet point is forward
    const dir = Math.sign(img[31].x + img[32].x - img[29].x - img[30].x)
    if (!dir) return f
    const wrong = (side: Side) => {
      const [h, k, a] = legs[side].map((j) => P(img[j]))
      const ux = a.x - h.x
      const uy = a.y - h.y
      const len = Math.hypot(ux, uy) || 1
      // knee's offset from the hip-ankle line, + = toward the toes
      const off = (((k.x - h.x) * uy - (k.y - h.y) * ux) / len) * Math.sign(uy || 1) * dir
      const v1 = { x: h.x - k.x, y: h.y - k.y }
      const v2 = { x: a.x - k.x, y: a.y - k.y }
      const flex = 180 - (Math.acos(Math.max(-1, Math.min(1, (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1)))) * 180) / Math.PI
      // bone lengths in 2-D change too much with the angle to the camera to judge by
      return off < 0 ? flex : 0
    }
    const wl = wrong('left')
    const wr = wrong('right')
    const side: Side = wl >= wr ? 'left' : 'right'
    if (Math.max(wl, wr) < KNEE_WRONG || Math.max(wl, wr) < KNEE_WRONG_RATIO * Math.min(wl, wr)) return f
    const [hj, kj, aj] = legs[side]
    const h = P(img[hj])
    const a = P(img[aj])
    // the other leg's length now vs usual: how foreshortened this frame is (walking at an angle)
    const o: Side = side === 'left' ? 'right' : 'left'
    const ol = lens(img, o)
    const scale = Math.max(0.8, Math.min(1.2, (ol.thigh + ol.shin) / (usual[o].thigh + usual[o].shin)))
    const thigh = usual[side].thigh * scale
    const shin = usual[side].shin * scale
    const dist = Math.max(1e-6, Math.min(thigh + shin - 1e-6, d(h, a)))
    const u = { x: (a.x - h.x) / (d(h, a) || 1), y: (a.y - h.y) / (d(h, a) || 1) }
    // perpendicular toward the toes
    let n = { x: -u.y, y: u.x }
    if (Math.sign(n.x) !== dir) n = { x: -n.x, y: -n.y }
    const along = (thigh * thigh - shin * shin + dist * dist) / (2 * dist)
    const up = Math.sqrt(Math.max(0, thigh * thigh - along * along))
    const k = { x: h.x + u.x * along + n.x * up, y: h.y + u.y * along + n.y * up }
    const out = img.slice()
    out[kj] = { ...img[kj], x: k.x / aspect, y: k.y }
    return { ...f, img: out }
  })
}

/**
 * Two live cameras recorded on one clock -> cleaned view tracks, measured camera delay and
 * the fused 3-D recording. `raw` frames carry seconds since the recording started.
 */
export function buildTwoCamRecording(
  raw: { side: RawFrame[]; front: RawFrame[] },
  aspect: { side: number; front: number },
  duration: number,
  prostheticSide?: Side,
  fps = 30,
  /** rebuild a knee the pose model put on the other leg (the browser's model does this) */
  splitKnees = true,
) {
  const track = (v: 'side' | 'front', isSide: boolean): ViewTrack => {
    const seen = raw[v].map((f) => {
      if (!f.img) return f
      const legVis = [25, 26, 27, 28].reduce((s, i) => s + f.img![i].visibility, 0) / 4
      return legVis < MIN_LEG_VIS ? { t: f.t, img: null, world: null } : f
    })
    const gated = isSide && splitKnees ? splitCollapsedKnees(pairShins(seen, aspect[v]), aspect[v]) : seen
    // clean up on the camera's own frame times, then put both cameras on one fps timeline
    // (they share a clock). Resampling first would feed the clean-up interpolated frames.
    const cleaned = cleanupClip(gated, aspect[v], { labelTrust: 0.3, limb: aboveKnee(prostheticSide) }).frames
    const frames = resampleFrames(cleaned as RawFrame[], fps, duration)
    return { frames: frames as RawFrame[], fps, aspect: aspect[v] }
  }
  // the cameras may have been picked the wrong way round: the side camera is the one that
  // sees the hips overlapping (narrow), the front one sees them side by side
  const swapped = facesCamera(raw.side, aspect.side) > SWAP_MARGIN * facesCamera(raw.front, aspect.front)
  const [side, front] = swapped ? [track('front', true), track('side', false)] : [track('side', true), track('front', false)]
  // the phone's feed usually arrives a little after the webcam's: find that delay (from the
  // feet's up-and-down timing, which both cameras see; else from the fused skeleton)
  const maxLag = Math.round(MAX_LAG_SEC * fps)
  const lag = heelLag(side, front, maxLag) ?? estimateLag(side, front, maxLag)
  const recording = fusedRecording(side, front, lag.offset, prostheticSide)
  return { side, front, lag, recording, swapped }
}

/** how much a camera sees the walker face-on: median image hip width / leg length (~0.05 side, ~0.3 front) */
function facesCamera(frames: RawFrame[], aspect: number): number {
  const r = frames
    .filter((f) => f.img && f.img[23].visibility >= 0.4 && f.img[24].visibility >= 0.4)
    .map((f) => (Math.abs(f.img![23].x - f.img![24].x) * aspect) / Math.max(1e-3, imageLeg(f.img!, aspect)))
    .sort((a, b) => a - b)
  return r.length ? r[r.length >> 1] : 0
}
