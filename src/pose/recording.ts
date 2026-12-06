import { cleanupClip, rigidBones, type CleanupStats, type Lm, type RawFrame } from './cleanup'
import type { Point, Recording } from './landmarks'
import type { Limb } from './limb'
import { liftClip } from './rtmpose'

/** knees + ankles */
const LEG_JOINTS = [25, 26, 27, 28]
/** frames whose legs are this unsure are treated as "no person" (e.g. walking up to the laptop) */
const MIN_LEG_VISIBILITY = 0.35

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
 *  4. constant bone lengths
 */
export function buildRecording(
  raw: RawFrame[],
  opts: BuildOptions,
): { clean: RawFrame[]; stats: CleanupStats; recording: Recording | null } {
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
  if (opts.lifted) {
    const lifted = liftClip(
      clean.map((f) => f.img),
      opts.aspect,
    )
    worlds = rigidBones(clean.map((f, i) => ({ t: f.t, img: f.img, world: lifted[i] }))).map((f) => f.world)
  }
  const first = worlds.findIndex((w) => w)
  let last = worlds.length - 1
  while (last >= 0 && !worlds[last]) last--
  const frames =
    first < 0
      ? []
      : clean
          .map((f, i) => ({ t: f.t - clean[first].t, w: worlds[i] }))
          .slice(first, last + 1)
          .filter((f): f is { t: number; w: Lm[] } => !!f.w)
          .map((f) => ({ t: f.t, world: f.w.map((p) => [p.x, p.y, p.z, p.visibility] as Point) }))
  const recording =
    frames.length > 5
      ? { frames, duration: frames[frames.length - 1].t, createdAt: Date.now(), prostheticSide: opts.limb?.side, limb: opts.limb }
      : null
  return { clean, stats, recording }
}
