import { LEG, type Side } from './landmarks'

/**
 * Knee/ankle tracking from dark tape markers, reasoning about *legs*, not dots.
 *
 * Per frame:
 *  1. Find every tape-like blob around the lower body.
 *  2. Label them jointly (L knee, L ankle, R knee, R ankle) by minimising one cost:
 *     - motion:   each joint stays near its constant-velocity prediction
 *     - anatomy:  each knee→ankle pair must look like a shin: learned length, knee above
 *                 ankle, and a shin angle that continues its recent rotation
 *     - prior:    a weak pull toward MediaPipe (used mainly to acquire tracks)
 *     A blob may go to only one joint, unless it's big enough to be two overlapping tapes.
 *  3. Left/right labels are swapped per *whole leg* only when MediaPipe has disagreed
 *     consistently for over a second, so knees and ankles never get re-paired by it.
 */

export type MarkerJoint = 'knee' | 'ankle'
export type TapedLegs = 'both' | Side

export const MARKERS: { side: Side; joint: MarkerJoint; idx: number }[] = (['left', 'right'] as const).flatMap((side) =>
  (['knee', 'ankle'] as const).map((joint) => ({ side, joint, idx: LEG[side][joint] })),
)

export interface TapeSettings {
  enabled: boolean
  /** Which legs actually have tape on them. */
  legs: TapedLegs
  /** Max luminance (0–255) counted as "tape". */
  darkness: number
  /** Max channel spread (0–255); black tape is grey-ish, not coloured. */
  maxSaturation: number
  /** Search tolerance (fraction of shin length). Larger = follows faster motion, more risk of jumps. */
  searchScale: number
  debug: boolean
}

export const DEFAULT_TAPE: TapeSettings = {
  enabled: false,
  legs: 'both',
  darkness: 65,
  maxSaturation: 60,
  searchScale: 0.35,
  debug: true,
}

export interface MarkerHit {
  idx: number
  side: Side
  joint: MarkerJoint
  /** locked onto tape this frame */
  found: boolean
  /** pixel coords in the video frame (tape centroid when found, else MediaPipe) */
  x: number
  y: number
  /** gate around the prediction, pixels (for the debug overlay) */
  box: [number, number, number, number]
  area: number
  /** following its own track (vs. acquiring from MediaPipe) */
  tracking: boolean
}

type Pt = { x: number; y: number }
interface Blob {
  x: number
  y: number
  area: number
  x0: number
  y0: number
  x1: number
  y1: number
}

interface JointTrack {
  x: number
  y: number
  vx: number // px / s
  vy: number
  t: number // time of last observation
  locked: boolean
  /** seconds spent far from every MediaPipe lower-body point */
  stray: number
}

interface ShinState {
  theta: number // angle of knee→ankle from straight down, radians (+ = ankle ahead in +x)
  omega: number // rad / s
  t: number
}

const COAST_SECONDS = 0.35 // how long a lost track predicts before giving up
const STRAY_SECONDS = 0.7 // far from the body this long → following a distractor
const SWAP_WINDOW = 1.5 // seconds of MediaPipe votes considered for an L/R leg swap
const SWAP_MAJORITY = 0.7 // fraction of recent votes that must say "swapped"
const NONE_COST_LOCKED = 2.5
const NONE_COST_FREE = 1.0
const MAX_CANDIDATES = 5

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y)

interface MarkerCtx {
  m: (typeof MARKERS)[number]
  mp: Pt
  pred: Pt | null
  gate: number
  cands: { b: Blob; c: number }[]
}

export class TapeTracker {
  private canvas: OffscreenCanvas | HTMLCanvasElement
  private ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
  private tracks = new Map<number, JointTrack>()
  private shins: Partial<Record<Side, ShinState>> = {}
  private shinLen: number | null = null
  private tapeArea: number | null = null
  /** running fraction of recent frames where MediaPipe says our L/R legs are swapped */
  private swapVote = 0
  private jointVote: Record<MarkerJoint, number> = { knee: 0, ankle: 0 }
  private lastT: number | null = null
  // scratch buffers
  private lum = new Uint8Array(0)
  private mask = new Uint8Array(0)
  private stack = new Int32Array(0)
  private pix = new Int32Array(0)

  constructor() {
    this.canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(1, 1)
        : Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D
  }

  reset() {
    this.tracks.clear()
    this.shins = {}
    this.shinLen = null
    this.tapeArea = null
    this.swapVote = 0
    this.jointVote = { knee: 0, ankle: 0 }
    this.lastT = null
  }

  /**
   * @param lms normalised MediaPipe image landmarks (0..1)
   * @param tSec media time of this frame, seconds
   */
  detect(video: HTMLVideoElement, lms: Pt[], s: TapeSettings, tSec: number): MarkerHit[] {
    const W = video.videoWidth
    const H = video.videoHeight
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W
      this.canvas.height = H
    }
    this.ctx.drawImage(video, 0, 0, W, H)

    const frameDt = this.lastT === null ? 1 / 30 : Math.min(0.25, Math.max(1e-3, tSec - this.lastT))
    if (this.lastT !== null && tSec < this.lastT) this.reset() // seeked backwards
    this.lastT = tSec

    const px = (i: number): Pt => ({ x: lms[i].x * W, y: lms[i].y * H })
    const active = MARKERS.filter((m) => s.legs === 'both' || s.legs === m.side)
    for (const m of MARKERS) if (!active.includes(m)) this.tracks.delete(m.idx)

    // ---- scale: shin length in pixels -------------------------------------------------
    const mpShin = (dist(px(LEG.left.knee), px(LEG.left.ankle)) + dist(px(LEG.right.knee), px(LEG.right.ankle))) / 2
    if (this.shinLen === null || Math.abs(this.shinLen - mpShin) > 0.45 * mpShin) this.shinLen = mpShin
    const L = Math.max(40, this.shinLen)
    const tol = s.searchScale / 0.35 // user scaling of all gates

    // ---- predictions ---------------------------------------------------------------------
    const ctxs: MarkerCtx[] = active.map((m) => {
      const tr = this.tracks.get(m.idx)
      const mp = px(m.idx)
      if (tr?.locked) {
        const dt = Math.min(COAST_SECONDS, Math.max(0, tSec - tr.t))
        const pred = { x: tr.x + tr.vx * dt, y: tr.y + tr.vy * dt }
        const speed = Math.hypot(tr.vx, tr.vy)
        const gate = tol * (0.22 * L + 0.5 * speed * dt) + 0.35 * L * (dt > 0.1 ? (dt - 0.1) / 0.25 : 0)
        return { m, mp, pred, gate, cands: [] }
      }
      return { m, mp, pred: null, gate: tol * 0.6 * L, cands: [] }
    })

    // ---- find blobs around the lower body ------------------------------------------------
    const pts: Pt[] = [23, 24, 25, 26, 27, 28, 29, 30, 31, 32].map(px)
    for (const c of ctxs) if (c.pred) pts.push(c.pred)
    const margin = 0.5 * L
    const rx0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.x)) - margin))
    const ry0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.y)) - margin))
    const rx1 = Math.min(W, Math.ceil(Math.max(...pts.map((p) => p.x)) + margin))
    const ry1 = Math.min(H, Math.ceil(Math.max(...pts.map((p) => p.y)) + margin))
    const blobs = rx1 - rx0 > 4 && ry1 - ry0 > 4 ? this.findBlobs([rx0, ry0, rx1 - rx0, ry1 - ry0], s, L) : []

    // ---- unary costs --------------------------------------------------------------------
    for (const c of ctxs) {
      const scored = blobs.map((b) => {
        const dmp = dist(b, c.mp)
        const cost = c.pred ? dist(b, c.pred) / c.gate + (0.1 * dmp) / L : dmp / c.gate
        return { b, c: cost }
      })
      c.cands = scored
        .filter((k) => k.c < (c.pred ? NONE_COST_LOCKED + 0.5 : 1.6))
        .sort((a, b) => a.c - b.c)
        .slice(0, MAX_CANDIDATES)
    }

    // ---- joint labelling -----------------------------------------------------------------
    const merged = (b: Blob) => this.tapeArea !== null && b.area > 1.7 * this.tapeArea
    const shinCost = (side: Side, knee: Blob, ankle: Blob) => {
      const dx = ankle.x - knee.x
      const dy = ankle.y - knee.y
      if (dy < 0.3 * L) return Infinity // ankle must be below the knee
      const len = Math.hypot(dx, dy)
      let cost = Math.max(0, Math.abs(len - L) - 0.08 * L) / (0.18 * L)
      const sh = this.shins[side]
      if (sh && tSec - sh.t < 0.3) {
        const thetaPred = sh.theta + sh.omega * Math.min(0.2, tSec - sh.t)
        cost += Math.max(0, Math.abs(wrap(Math.atan2(dx, dy) - thetaPred)) - 0.08) / 0.3
      }
      return cost
    }

    const n = ctxs.length
    const choice = new Array<number>(n).fill(-1)
    let best = choice.slice()
    let bestCost = Infinity
    const kneeOf = (k: number) => ctxs.findIndex((c) => c.m.side === ctxs[k].m.side && c.m.joint === 'knee')
    const rec = (k: number, cost: number) => {
      if (cost >= bestCost) return
      if (k === n) {
        bestCost = cost
        best = choice.slice()
        return
      }
      const c = ctxs[k]
      choice[k] = -1
      rec(k + 1, cost + (c.pred ? NONE_COST_LOCKED : NONE_COST_FREE))
      for (let j = 0; j < c.cands.length; j++) {
        const b = c.cands[j].b
        let extra = c.cands[j].c
        // exclusivity: a blob serves one joint, or two if it's merged tape
        let users = 0
        for (let q = 0; q < k; q++) if (choice[q] >= 0 && ctxs[q].cands[choice[q]].b === b) users++
        if (users > 0) {
          if (!merged(b) || users > 1) continue
          extra += 0.6
        }
        // anatomy once both joints of a leg are labelled (knees come first in MARKERS)
        if (c.m.joint === 'ankle') {
          const kq = kneeOf(k)
          if (kq >= 0 && kq < k && choice[kq] >= 0) extra += shinCost(c.m.side, ctxs[kq].cands[choice[kq]].b, b)
        }
        if (!Number.isFinite(extra)) continue
        choice[k] = j
        rec(k + 1, cost + extra)
      }
      choice[k] = -1
    }
    rec(0, 0)

    // ---- update tracks -------------------------------------------------------------------
    const picks = ctxs.map((c, k) => (best[k] >= 0 ? c.cands[best[k]].b : null))
    const shared = (k: number) => picks[k] !== null && picks.some((p, q) => q !== k && p === picks[k])
    const nearBody = (p: Pt) => pts.slice(0, 10).some((q) => dist(p, q) < 1.5 * L)

    ctxs.forEach((c, k) => {
      const b = picks[k]
      const tr = this.tracks.get(c.m.idx)
      if (b && shared(k) && c.pred) {
        // Two tapes overlapping: coast on prediction, kept inside the merged blob.
        tr!.x = Math.min(b.x1, Math.max(b.x0, c.pred.x))
        tr!.y = Math.min(b.y1, Math.max(b.y0, c.pred.y))
        tr!.t = tSec
      } else if (b) {
        if (tr?.locked) {
          const dt = Math.max(1e-3, tSec - tr.t)
          if (dt < 0.25) {
            tr.vx = 0.65 * ((b.x - tr.x) / dt) + 0.35 * tr.vx
            tr.vy = 0.65 * ((b.y - tr.y) / dt) + 0.35 * tr.vy
          } else {
            tr.vx = tr.vy = 0
          }
          Object.assign(tr, { x: b.x, y: b.y, t: tSec })
        } else {
          this.tracks.set(c.m.idx, { x: b.x, y: b.y, vx: 0, vy: 0, t: tSec, locked: true, stray: 0 })
        }
        if (!merged(b)) this.tapeArea = this.tapeArea === null ? b.area : 0.9 * this.tapeArea + 0.1 * b.area
      } else if (tr && tSec - tr.t > COAST_SECONDS) {
        tr.locked = false
      }
      const t2 = this.tracks.get(c.m.idx)
      if (t2?.locked) {
        t2.stray = nearBody(t2) ? 0 : t2.stray + frameDt
        if (t2.stray > STRAY_SECONDS) t2.locked = false
      }
    })

    // ---- shin state + learned shin length ------------------------------------------------
    for (const side of ['left', 'right'] as const) {
      const kk = ctxs.findIndex((c) => c.m.side === side && c.m.joint === 'knee')
      const ka = ctxs.findIndex((c) => c.m.side === side && c.m.joint === 'ankle')
      if (kk < 0 || ka < 0 || !picks[kk] || !picks[ka] || shared(kk) || shared(ka)) continue
      const kn = picks[kk]!
      const an = picks[ka]!
      const theta = Math.atan2(an.x - kn.x, an.y - kn.y)
      const prev = this.shins[side]
      if (prev && tSec - prev.t < 0.3) {
        const w = wrap(theta - prev.theta) / Math.max(1e-3, tSec - prev.t)
        this.shins[side] = { theta, omega: 0.6 * w + 0.4 * prev.omega, t: tSec }
      } else {
        this.shins[side] = { theta, omega: 0, t: tSec }
      }
      const len = dist(kn, an)
      if (Math.abs(len - L) < 0.25 * L) this.shinLen = 0.95 * L + 0.05 * len
    }

    // ---- whole-leg L/R relabel when MediaPipe consistently disagrees ---------------------
    if (s.legs === 'both') this.checkLegSwap(px, L, frameDt)

    return ctxs.map((c, k) => {
      const tr = this.tracks.get(c.m.idx)
      const b = picks[k]
      const pos = b && tr ? { x: tr.x, y: tr.y } : c.mp
      const centre = c.pred ?? c.mp
      return {
        idx: c.m.idx,
        side: c.m.side,
        joint: c.m.joint,
        found: !!b,
        x: pos.x,
        y: pos.y,
        box: [centre.x - c.gate, centre.y - c.gate, 2 * c.gate, 2 * c.gate],
        area: b ? b.area : 0,
        tracking: !!c.pred,
      }
    })
  }

  private checkLegSwap(px: (i: number) => Pt, L: number, dt: number) {
    const a = Math.min(1, dt / SWAP_WINDOW)
    const tr = (side: Side, j: MarkerJoint) => {
      const t = this.tracks.get(LEG[side][j])
      return t?.locked ? t : null
    }

    // (1) A joint holding tape while its partner on the other leg has none (e.g. only one
    //     leg taped, or the far leg's tape hidden): move it across if MediaPipe keeps
    //     saying it belongs to the other leg. Votes only when MediaPipe's legs are apart.
    for (const j of ['knee', 'ankle'] as const) {
      const l = tr('left', j)
      const r = tr('right', j)
      const mpApart = dist(px(LEG.left[j]), px(LEG.right[j])) > (j === 'ankle' ? 0.45 : 0.3) * L
      if (!!l === !!r || !mpApart) continue
      const side: Side = l ? 'left' : 'right'
      const opp: Side = l ? 'right' : 'left'
      const t = (l ?? r)!
      const vote = dist(t, px(LEG[opp][j])) + 0.15 * L < dist(t, px(LEG[side][j])) ? 1 : 0
      this.jointVote[j] = (1 - a) * this.jointVote[j] + a * vote
      if (this.jointVote[j] >= SWAP_MAJORITY) {
        this.tracks.delete(LEG[side][j])
        this.tracks.set(LEG[opp][j], t)
        this.jointVote[j] = 0
      }
    }

    // (2) Both legs tracked: swap whole legs (knee+ankle together, so pairs stay intact)
    //     when MediaPipe has mostly disagreed with our L/R labels recently.
    const la = tr('left', 'ankle')
    const ra = tr('right', 'ankle')
    const lk = tr('left', 'knee')
    const rk = tr('right', 'knee')
    // Only vote when the legs are clearly apart; at crossings both labellings look alike.
    const apart = (la && ra && dist(la, ra) > 0.45 * L) || (lk && rk && dist(lk, rk) > 0.3 * L)
    if (!apart) return
    let own = 0
    let other = 0
    let count = 0
    for (const side of ['left', 'right'] as const) {
      const opp = side === 'left' ? 'right' : 'left'
      for (const j of ['knee', 'ankle'] as const) {
        const t = tr(side, j)
        if (!t) continue
        own += dist(t, px(LEG[side][j]))
        other += dist(t, px(LEG[opp][j]))
        count++
      }
    }
    if (count < 2) return
    const vote = other + 0.15 * L * count < own ? 1 : 0
    this.swapVote = (1 - a) * this.swapVote + a * vote
    if (this.swapVote < SWAP_MAJORITY) return
    for (const j of ['knee', 'ankle'] as const) {
      const lt = this.tracks.get(LEG.left[j])
      const rt = this.tracks.get(LEG.right[j])
      this.tracks.delete(LEG.left[j])
      this.tracks.delete(LEG.right[j])
      if (lt) this.tracks.set(LEG.right[j], lt)
      if (rt) this.tracks.set(LEG.left[j], rt)
    }
    this.shins = { left: this.shins.right, right: this.shins.left }
    this.swapVote = 0
  }


  // -------------------------------------------------------------------------
  // Blob detection
  // -------------------------------------------------------------------------

  /**
   * Tape-like blobs in the region. Runs several darkness cut-offs from lenient to strict;
   * blobs accepted at one level are removed before the next. On dark fabric the lenient
   * pass merges tape + fabric into one oversized region (rejected) and a stricter pass
   * separates the tape.
   */
  private findBlobs(box: [number, number, number, number], s: TapeSettings, L: number): Blob[] {
    const [bx, by, bw, bh] = box
    const n = bw * bh
    if (this.lum.length < n) {
      this.lum = new Uint8Array(n)
      this.mask = new Uint8Array(n)
      this.stack = new Int32Array(n)
      this.pix = new Int32Array(n)
    }
    const data = this.ctx.getImageData(bx, by, bw, bh).data
    const lum = this.lum
    for (let i = 0; i < n; i++) {
      const R = data[i * 4]
      const G = data[i * 4 + 1]
      const B = data[i * 4 + 2]
      lum[i] = Math.max(R, G, B) - Math.min(R, G, B) < s.maxSaturation ? (0.299 * R + 0.587 * G + 0.114 * B) | 0 : 255
    }

    const minArea = Math.max(8, (0.035 * L) ** 2)
    const maxArea = (0.42 * L) ** 2
    const maxSpan = 0.6 * L
    const out: Blob[] = []
    const { mask, stack, pix } = this

    for (let cut = s.darkness; cut >= 15; cut -= 15) {
      for (let i = 0; i < n; i++) mask[i] = lum[i] < cut ? 1 : 0
      for (let start = 0; start < n; start++) {
        if (mask[start] !== 1) continue
        let sp = 0
        let np = 0
        stack[sp++] = start
        mask[start] = 2
        let sx = 0
        let sy = 0
        let minX = bw
        let maxX = 0
        let minY = bh
        let maxY = 0
        while (sp > 0) {
          const i = stack[--sp]
          pix[np++] = i
          const x = i % bw
          const y = (i / bw) | 0
          sx += x
          sy += y
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
          if (x > 0 && mask[i - 1] === 1) {
            mask[i - 1] = 2
            stack[sp++] = i - 1
          }
          if (x < bw - 1 && mask[i + 1] === 1) {
            mask[i + 1] = 2
            stack[sp++] = i + 1
          }
          if (y > 0 && mask[i - bw] === 1) {
            mask[i - bw] = 2
            stack[sp++] = i - bw
          }
          if (y < bh - 1 && mask[i + bw] === 1) {
            mask[i + bw] = 2
            stack[sp++] = i + bw
          }
        }
        const area = np
        if (area < minArea || area > maxArea) continue
        const spanX = maxX - minX + 1
        const spanY = maxY - minY + 1
        if (spanX > maxSpan || spanY > maxSpan) continue
        if (area / (spanX * spanY) < 0.3) continue
        out.push({
          x: bx + sx / area,
          y: by + sy / area,
          area,
          x0: bx + minX,
          y0: by + minY,
          x1: bx + maxX,
          y1: by + maxY,
        })
        for (let q = 0; q < np; q++) lum[pix[q]] = 255 // don't find it again at stricter cuts
      }
    }
    return out
  }
}
