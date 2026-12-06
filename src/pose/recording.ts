import { cleanupClip, type CleanupStats, type Lm, type RawFrame } from './cleanup'
import { refine3d, type WorldFrame } from './refine3d'
import type { Point, Recording } from './landmarks'
import type { Limb } from './limb'
import { liftClip } from './rtmpose'
import { imageLeg } from './scale'

/** knees + ankles */
const LEG_JOINTS = [25, 26, 27, 28]
/** frames whose legs are this unsure are treated as "no person" (e.g. walking up to the laptop) */
const MIN_LEG_VISIBILITY = 0.35
/**
 * Hip width in the image / leg length above which a single camera is looking at the walker
 * face-on rather than from the side (side-on ~0.05, about 45 degrees turned ~0.2, face-on ~0.3)
 */
const FRONTAL_RATIO = 0.16
/** flag this long either side of a face-on stretch (the turn into and out of it) */
const FRONTAL_PAD_S = 0.15

/** times (s) at which one camera sees the walker face-on: knee angles can't be trusted there */
export function frontalTimes(frames: RawFrame[], aspect: number): number[] {
  return frames
    .filter((f) => {
      if (!f.img) return false
      const hipW = Math.abs(f.img[23].x - f.img[24].x) * aspect
      return hipW / Math.max(1e-3, imageLeg(f.img, aspect)) > FRONTAL_RATIO
    })
    .map((f) => f.t)
}

/** leg points (knees, ankles, feet) this close to the image border are probably cut off */
const EDGE_MARGIN = 0.005

/** times (s) at which a camera's view of the legs is cut off by the frame edge */
export function edgeTimes(frames: RawFrame[]): number[] {
  return frames
    .filter(
      (f) =>
        !!f.img &&
        [25, 26, 27, 28, 29, 30, 31, 32].some((i) => {
          const p = f.img![i]
          return p.x < EDGE_MARGIN || p.x > 1 - EDGE_MARGIN || p.y < EDGE_MARGIN || p.y > 1 - EDGE_MARGIN
        }),
    )
    .map((f) => f.t)
}

/** lowConfidence flag for each time, given sorted unreliable times */
export function flagTimes(times: number[], bad: number[], pad = FRONTAL_PAD_S): boolean[] {
  let j = 0
  return times.map((t) => {
    while (j < bad.length && bad[j] < t - pad) j++
    return j < bad.length && bad[j] <= t + pad
  })
}

export interface BuildOptions {
  aspect: number
  /** true when world landmarks are lifted from 2-D (RTMPose); false for MediaPipe's own 3-D */
  lifted: boolean
  /** prosthetic leg and amputation level, if any */
  limb?: Limb
}

/**
 * Turn raw per-frame tracking (from "Analyze whole clip" or a live webcam recording) into a
 * clean clip + replay recording:
 *  1. drop frames where the legs aren't really visible (close to the camera, out of frame),
 *     and trim them from the start/end (turning the camera on/off)
 *  2. full clean-up (leg swaps, collapses, impossible bones, spikes, smoothing)
 *  3. for 2-D models, re-lift to 3-D over the whole clip (consistent facing through turns)
 *  4. 3-D clean-up: steady frame rate, glitches refilled, smoothing, constant bones, rigid
 *     feet (see refine3d)
 */
export function buildRecording(
  raw: RawFrame[],
  opts: BuildOptions,
): {
  clean: RawFrame[]
  stats: CleanupStats
  recording: Recording | null
  /** where the recording's t = 0 falls on the input's clock (s): it starts at the first usable frame */
  start: number
} {
  const gated: RawFrame[] = raw.map((f) => {
    if (!f.img) return f
    const v = LEG_JOINTS.reduce((s, i) => s + f.img![i].visibility, 0) / LEG_JOINTS.length
    return v < MIN_LEG_VISIBILITY ? { t: f.t, img: null, world: null } : f
  })
  const { frames: clean, stats } = cleanupClip(gated, opts.aspect, {
    labelTrust: opts.lifted ? 0.3 : 0.002,
    limb: opts.limb,
  })
  let worlds: (Lm[] | null)[] = clean.map((f) => f.world)
  if (opts.lifted)
    worlds = liftClip(
      clean.map((f) => f.img),
      opts.aspect,
    )
  // steady 30 fps, glitches refilled, smoothed, constant bones, rigid feet
  const unrefined = clean.map((f, i) => ({ t: f.t, world: worlds[i] })).filter((f): f is WorldFrame => !!f.world)
  const refined = refine3d(unrefined)
  const t0 = refined[0]?.t ?? 0
  // single camera: mark face-on / turning stretches (MediaPipe's own 3-D has the same blind
  // spot) and legs cut off by the frame edge
  const flags = flagTimes(
    refined.map((f) => f.t),
    [...frontalTimes(clean, opts.aspect), ...edgeTimes(clean)].sort((a, b) => a - b),
  )
  const frames = refined.map((f, i) => ({
    t: f.t - t0,
    world: f.world.map((p) => [p.x, p.y, p.z, p.visibility] as Point),
    ...(flags[i] ? { lowConfidence: true } : {}),
  }))
  const recording =
    frames.length > 5
      ? {
          frames,
          duration: frames[frames.length - 1].t,
          createdAt: Date.now(),
          prostheticSide: opts.limb?.side,
          limb: opts.limb,
          raw: unrefined.map((f) => ({ t: f.t - t0, world: f.world.map((p) => [p.x, p.y, p.z, p.visibility] as Point) })),
        }
      : null
  return { clean, stats, recording, start: t0 }
}
