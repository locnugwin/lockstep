import { appearanceSimilarity, meanHistogram } from './appearance'
import type { Lm } from './cleanup'

/**
 * Offline "who is the patient?" for a whole clip.
 *
 * Gait videos usually contain other people: a therapist walking alongside, someone in the
 * foreground cut off by the frame edge, people sitting or standing in the background.
 * Choosing per frame (tallest box, overlap with the previous box) locks onto the wrong person
 * whenever the patient is occluded or cut off at the wrong moment.
 *
 * With the whole clip available:
 *  1. Link each frame's candidate poses into *tracklets*, conservatively (small pose change,
 *     small size change, same clothing colours), so a tracklet is almost surely one person.
 *  2. Score each tracklet as a gait subject: legs visible and confidently posed, near the middle
 *     of the frame (the camera operator follows the patient), not cut off by the frame edge, and
 *     *walking* (ankle separation oscillates). A per-frame baseline is subtracted, so bystanders
 *     count against a chain rather than padding it.
 *  3. Chain tracklets in time (the subject disappears behind someone and reappears) where the
 *     position (predicted from the earlier tracklet's velocity), the size and the clothing
 *     colours are consistent; keep the best-scoring chain. Frames outside it have no subject.
 *
 * Tuned on 37 ProGait clips (indoor/outdoor, side/frontal, helpers alongside, bystanders).
 */

export interface Candidate {
  /** MediaPipe-33 layout, normalised image coords */
  img: Lm[]
  /** detector box, normalised [x1, y1, x2, y2] */
  box: [number, number, number, number]
  /** clothing colour histogram (appearance.ts); optional */
  app?: Float32Array
  /** left vs right shin colour difference (appearance.ts legAsymmetry); optional, may be NaN */
  asym?: number
}

/**
 * Candidates shorter than this (fraction of image height) are ignored: a person that small
 * scores below the per-frame baseline anyway, and skipping them saves pose-model runs.
 */
export const MIN_SUBJECT_HEIGHT = 0.12

/** shoulders, hips, knees, ankles (MediaPipe indices) */
const BODY = [11, 12, 23, 24, 25, 26, 27, 28]
/** knees, ankles, heels, toes */
const LEGS = [25, 26, 27, 28, 29, 30, 31, 32]

export const SUBJECT_PARAMS = {
  /** max median joint displacement between frames within a tracklet (box heights) */
  gate: 0.35,
  /** max |log size ratio| between frames within a tracklet */
  sizeGate: 0.3,
  /** min appearance similarity between consecutive frames within a tracklet */
  appGate: 0.75,
  /** per-frame baseline subtracted from the leg-evidence score */
  base: 0.15,
  /** leg evidence grows with (box height)^hPow: <1 so a distant patient can still win */
  hPow: 0.5,
  /** leg evidence × (1 - center·|box centre x - 0.5|) */
  center: 2.0,
  /** reward per frame for (shin asymmetry - asym0): a prosthetic leg looks unlike the sound leg */
  asym: 1.5,
  asym0: 0.1,
  /** leg-evidence multiplier when the box touches the left/right frame edge */
  edge: 0.3,
  /** weight of the walking (ankle-oscillation) score */
  gait: 3.0,
  /** longest gap (frames) bridged when chaining tracklets */
  maxGap: 150,
  /** allowed position mismatch when chaining: pos + posRate * gap (box heights) */
  pos: 0.6,
  posRate: 0.04,
  sizeChain: 0.35,
  gapCost: 0.005,
  /** min appearance similarity between the end of one tracklet and the start of the next */
  linkGate: 0.65,
}

interface Tracklet {
  start: number
  end: number
  /** candidate index per frame, frames start..end */
  ids: number[]
  score: number
  /** mean appearance of the first / last 10 frames */
  head?: Float32Array
  tail?: Float32Array
}

export function selectSubject(all: Candidate[][], aspect: number, p = SUBJECT_PARAMS): number[] {
  // keep original indices so the caller can look the chosen candidates up
  const keep = all.map((cs) => cs.map((c, i) => [c, i] as const).filter(([c]) => c.box[3] - c.box[1] >= MIN_SUBJECT_HEIGHT))
  const frames = keep.map((cs) => cs.map(([c]) => c))
  const n = frames.length
  const X = (c: Candidate, i: number) => c.img[i].x * aspect
  const Y = (c: Candidate, i: number) => c.img[i].y
  const h = (c: Candidate) => Math.max(1e-3, c.box[3] - c.box[1])
  const hip = (c: Candidate) => [(X(c, 23) + X(c, 24)) / 2, (Y(c, 23) + Y(c, 24)) / 2] as const

  // ---- 1. tracklets ---------------------------------------------------------------------
  const tracks: Tracklet[] = []
  let active = new Map<number, number>() // candidate index in frame t-1 → tracklet
  for (let t = 0; t < n; t++) {
    const pairs: [number, number, number][] = [] // cost, prev cand, cur cand
    for (const a of active.keys()) {
      const A = frames[t - 1][a]
      frames[t].forEach((B, b) => {
        const hh = (h(A) + h(B)) / 2
        const all: number[] = []
        const good: number[] = []
        for (const i of BODY) {
          const d = Math.hypot(X(A, i) - X(B, i), Y(A, i) - Y(B, i)) / hh
          all.push(d)
          if (Math.min(A.img[i].visibility, B.img[i].visibility) > 0.3) good.push(d)
        }
        const mv = median(good.length >= 3 ? good : all)
        const sz = Math.abs(Math.log(h(A) / h(B)))
        if (A.app && B.app && appearanceSimilarity(A.app, B.app) < p.appGate) return
        if (mv < p.gate && sz < p.sizeGate) pairs.push([mv + sz, a, b])
      })
    }
    pairs.sort((u, v) => u[0] - v[0])
    const next = new Map<number, number>()
    const usedA = new Set<number>()
    for (const [, a, b] of pairs) {
      if (usedA.has(a) || next.has(b)) continue
      usedA.add(a)
      const k = active.get(a)!
      tracks[k].ids.push(b)
      tracks[k].end = t
      next.set(b, k)
    }
    frames[t].forEach((_, b) => {
      if (next.has(b)) return
      tracks.push({ start: t, end: t, ids: [b], score: 0 })
      next.set(b, tracks.length - 1)
    })
    active = next
  }

  // ---- 2. score -------------------------------------------------------------------------
  for (const tr of tracks) {
    const cs = tr.ids.map((id, k) => frames[tr.start + k][id])
    let u = 0
    for (const c of cs) {
      const legConf = LEGS.reduce((s, i) => s + Math.min(1, Math.max(0, c.img[i].visibility)), 0) / LEGS.length
      const atEdge = c.box[0] < 0.01 || c.box[2] > 0.99
      const cx = (c.box[0] + c.box[2]) / 2
      u += h(c) ** p.hPow * legConf * (atEdge ? p.edge : 1) * (1 - p.center * Math.abs(cx - 0.5)) - p.base
    }
    const as = cs.map((c) => c.asym).filter((a): a is number => a !== undefined && !Number.isNaN(a))
    if (as.length) u += (p.asym * as.reduce((sum, a) => sum + Math.min(a, 0.4) - p.asym0, 0) * cs.length) / as.length
    let g = 0
    if (cs.length >= 15) {
      // walking: the ankle-to-ankle vector (in body heights) keeps changing
      const dx = cs.map((c) => (X(c, 27) - X(c, 28)) / h(c))
      const dy = cs.map((c) => (Y(c, 27) - Y(c, 28)) / h(c))
      g = Math.min(0.3, Math.sqrt(variance(dx) + variance(dy))) * cs.length
    }
    tr.score = u + p.gait * g
    const apps = cs.map((c) => c.app).filter((a): a is Float32Array => !!a)
    if (apps.length) {
      tr.head = meanHistogram(apps.slice(0, 10))
      tr.tail = meanHistogram(apps.slice(-10))
    }
  }

  // ---- 3. best chain ------------------------------------------------------------------------
  const order = tracks.map((_, k) => k).sort((a, b) => tracks[a].start - tracks[b].start)
  const best = new Map<number, number>()
  const prev = new Map<number, number | null>()
  for (const k of order) {
    const I = tracks[k]
    const first = frames[I.start][I.ids[0]]
    best.set(k, I.score)
    prev.set(k, null)
    for (const j of order) {
      const J = tracks[j]
      if (J.start >= I.start) break
      const gap = I.start - J.end
      if (gap <= 0 || gap > p.maxGap) continue
      if (J.tail && I.head && appearanceSimilarity(J.tail, I.head) < p.linkGate) continue
      // where J's subject would be by now, from its recent velocity
      const m = Math.min(6, J.ids.length)
      const cEnd = frames[J.end][J.ids[J.ids.length - 1]]
      const cPrev = frames[J.end - m + 1][J.ids[J.ids.length - m]]
      const span = Math.max(1, m - 1)
      const [ex, ey] = hip(cEnd)
      const [px, py] = hip(cPrev)
      const [fx, fy] = hip(first)
      const predX = ex + ((ex - px) / span) * gap
      const predY = ey + ((ey - py) / span) * gap
      const dpos = Math.hypot(predX - fx, predY - fy) / ((h(cEnd) + h(first)) / 2)
      if (dpos > p.pos + p.posRate * gap) continue
      if (Math.abs(Math.log(h(cEnd) / h(first))) > p.sizeChain + 0.01 * gap) continue
      const v = best.get(j)! + I.score - p.gapCost * gap
      if (v > best.get(k)!) {
        best.set(k, v)
        prev.set(k, j)
      }
    }
  }

  const sel = new Array<number>(n).fill(-1)
  let k: number | null = null
  for (const [kk, v] of best) if (k === null || v > best.get(k)!) k = kk
  while (k !== null) {
    const tr: Tracklet = tracks[k]
    tr.ids.forEach((id, i) => (sel[tr.start + i] = id))
    k = prev.get(k) ?? null
  }
  return sel.map((j, t) => (j < 0 ? -1 : keep[t][j][1]))
}

function median(a: number[]) {
  const s = a.slice().sort((x, y) => x - y)
  return s.length ? s[Math.floor(s.length / 2)] : 0
}

function variance(a: number[]) {
  const m = a.reduce((s, v) => s + v, 0) / a.length
  return a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length
}
