/**
 * Cheap person re-identification: coarse colour histograms of the torso, thighs and shins,
 * sampled along the bones of a pose. Used by selectSubject to keep tracks from jumping to
 * another person (a therapist alongside, someone crossing in front), and to re-link the
 * patient after they were hidden.
 */

const BINS = 4
const REGION = BINS * BINS * BINS
/** MediaPipe-33 bone pairs per region: torso (both sides + diagonals), thighs, shins */
const REGIONS: [number, number][][] = [
  [
    [11, 23],
    [12, 24],
    [11, 24],
    [12, 23],
  ],
  [
    [23, 25],
    [24, 26],
  ],
  [
    [25, 27],
    [26, 28],
  ],
]

/**
 * @param pts  keypoints in pixels (MediaPipe-33 layout)
 * @param boxH person box height in pixels (sets the sampling strip width)
 * @param rgb  pixel lookup in the same pixel space; null outside the image
 */
export function appearanceHistogram(
  pts: { x: number; y: number }[],
  boxH: number,
  rgb: (x: number, y: number) => [number, number, number] | null,
): Float32Array {
  const out = new Float32Array(3 * REGION)
  REGIONS.forEach((pairs, r) => {
    let n = 0
    for (const [a, b] of pairs) {
      const pa = pts[a]
      const pb = pts[b]
      const dx = pb.x - pa.x
      const dy = pb.y - pa.y
      const L = Math.hypot(dx, dy) + 1e-6
      const nx = -dy / L
      const ny = dx / L
      for (let k = 0; k < 8; k++) {
        const t = 0.15 + (0.7 * k) / 7
        for (const o of [-0.03, 0, 0.03]) {
          const c = rgb(Math.floor(pa.x + dx * t + nx * o * boxH), Math.floor(pa.y + dy * t + ny * o * boxH))
          if (!c) continue
          const q = (v: number) => Math.min(BINS - 1, Math.floor(v / (256 / BINS)))
          out[r * REGION + q(c[2]) * BINS * BINS + q(c[1]) * BINS + q(c[0])]++
          n++
        }
      }
    }
    if (n) for (let i = 0; i < REGION; i++) out[r * REGION + i] /= n
  })
  return out
}

/**
 * Similarity of two appearance histograms (0..1): Bhattacharyya coefficient per region, and
 * the least similar region decides (people often share one colour, e.g. dark trousers).
 * Regions empty in either histogram (out of frame) are skipped.
 */
export function appearanceSimilarity(a: Float32Array, b: Float32Array): number {
  let worst = 1
  for (let r = 0; r < 3; r++) {
    let sa = 0
    let sb = 0
    for (let i = r * REGION; i < (r + 1) * REGION; i++) {
      sa += a[i]
      sb += b[i]
    }
    if (sa < 0.5 || sb < 0.5) continue
    let bc = 0
    for (let i = r * REGION; i < (r + 1) * REGION; i++) bc += Math.sqrt((a[i] / sa) * (b[i] / sb))
    worst = Math.min(worst, bc)
  }
  return worst
}

/**
 * How different the left and right shins look (0 = same colours, 1 = nothing in common).
 * A prosthetic shin (pylon) rarely looks like the sound leg; a helper's trouser legs match.
 * On ProGait the patient's median is 0.17 vs 0.06 for everyone else. NaN if a shin is off-image.
 */
export function legAsymmetry(
  pts: { x: number; y: number }[],
  boxH: number,
  rgb: (x: number, y: number) => [number, number, number] | null,
): number {
  const shin = (a: number, b: number) => {
    const h = new Float32Array(REGION)
    const pa = pts[a]
    const pb = pts[b]
    const dx = pb.x - pa.x
    const dy = pb.y - pa.y
    const L = Math.hypot(dx, dy) + 1e-6
    let n = 0
    for (let k = 0; k < 8; k++) {
      const t = 0.15 + (0.7 * k) / 7
      for (const o of [-0.03, 0, 0.03]) {
        const c = rgb(Math.floor(pa.x + dx * t - (dy / L) * o * boxH), Math.floor(pa.y + dy * t + (dx / L) * o * boxH))
        if (!c) continue
        const q = (v: number) => Math.min(BINS - 1, Math.floor(v / (256 / BINS)))
        h[q(c[2]) * BINS * BINS + q(c[1]) * BINS + q(c[0])]++
        n++
      }
    }
    return n ? h.map((v) => v / n) : null
  }
  const l = shin(25, 27)
  const r = shin(26, 28)
  if (!l || !r) return NaN
  let bc = 0
  for (let i = 0; i < REGION; i++) bc += Math.sqrt(l[i] * r[i])
  return 1 - bc
}

/** Mean of several histograms (a tracklet's head or tail). */
export function meanHistogram(hs: Float32Array[]): Float32Array {
  const out = new Float32Array(3 * REGION)
  for (const h of hs) for (let i = 0; i < out.length; i++) out[i] += h[i] / hs.length
  return out
}
