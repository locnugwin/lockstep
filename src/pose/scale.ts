import type { Lm } from './cleanup'

/**
 * The 2-D -> metres ruler shared by the single-view lift and the two-camera fusion: the
 * shoulder-to-hip (torso) length in the image, taken as 0.5 m.
 */

/** shoulder-mid to hip-mid length in height units (the lift's ruler: 0.5 m) */
export function imageTorso(p: Lm[], aspect: number) {
  const dx = ((p[11].x + p[12].x - p[23].x - p[24].x) / 2) * aspect
  const dy = (p[11].y + p[12].y - p[23].y - p[24].y) / 2
  return Math.max(1e-3, Math.hypot(dx, dy))
}

/** hip-to-ankle length (thigh + shin, mean of both legs) in height units */
export function imageLeg(p: Lm[], aspect: number) {
  const d = (a: number, b: number) => Math.hypot((p[a].x - p[b].x) * aspect, p[a].y - p[b].y)
  return (d(23, 25) + d(25, 27) + d(24, 26) + d(26, 28)) / 2
}

/** how close (fraction of the frame) to the picture's top / bottom a joint counts as cut off */
const EDGE = 0.02
/** plausible torso (shoulder-hip) to leg (hip-ankle) length ratio in the image, ~0.6 standing */
const TORSO_LEG = [0.35, 1.2]

/**
 * Per-frame torso ruler for a clip, robust to the shoulders being cut off (camera low or
 * close) or unsure: measured only where shoulders and hips are clearly in frame, then a
 * rolling median over ±1 s fills the rest. With no usable torso at all it falls back to
 * leg length (an adult's hip-to-ankle is ~1.75 torsos).
 */
export function clipTorso(imgs: (Lm[] | null)[], aspect: number): number[] {
  // shoulders and hips confidently inside the picture (not on its edge: a model asked about
  // joints just out of frame tends to put them right at the border)
  const ok = (p: Lm[]) => [11, 12, 23, 24].every((i) => p[i].visibility >= 0.4 && p[i].y > EDGE && p[i].y < 1 - EDGE)
  const meas = imgs.map((p) => {
    if (!p || !ok(p)) return NaN
    // ...and a torso in proportion with the legs: shoulders guessed just inside the frame
    // when they are really above it make the torso, and so everything scaled by it, wrong
    const torso = imageTorso(p, aspect)
    const r = torso / imageLeg(p, aspect)
    return r >= TORSO_LEG[0] && r <= TORSO_LEG[1] ? torso : NaN
  })
  const legs = imgs
    .map((p) => (p ? imageLeg(p, aspect) / 1.75 : NaN))
    .filter((v) => !Number.isNaN(v))
    .sort((a, b) => a - b)
  const legFallback = legs.length ? legs[legs.length >> 1] : NaN
  const half = 30
  return imgs.map((p, i) => {
    const w: number[] = []
    for (let k = Math.max(0, i - half); k <= Math.min(imgs.length - 1, i + half); k++) if (!Number.isNaN(meas[k])) w.push(meas[k])
    if (w.length) return w.sort((a, b) => a - b)[w.length >> 1]
    if (p) return imageLeg(p, aspect) / 1.75 || legFallback
    return legFallback
  })
}

