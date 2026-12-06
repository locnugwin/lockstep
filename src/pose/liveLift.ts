import type { Lm } from './cleanup'
import { liftToWorld } from './rtmpose'
import { imageLeg, imageTorso } from './scale'
import { LandmarkSmoother } from './oneEuro'

/**
 * Live 3-D for the tracking lab: the latest smoothed 2-D poses go in (one camera, or the side
 * + front pair), a steady skeleton comes out, frame by frame with no hindsight.
 *
 * The trackers only `push` into a LivePoseFeed (cheap: stores a reference). The lifting runs
 * in the 3-D view's render, and only while it is open, so tracking pays nothing for it.
 */

export type LiveView = 'side' | 'front'

/** the latest 2-D pose of each camera (smoothed, normalised image coords) */
export class LivePoseFeed {
  readonly views: Partial<Record<LiveView, { img: Lm[]; aspect: number; t: number }>> = {}
  /** bumped on every push, so the renderer knows there is something new */
  version = 0
  /** the 3-D view, while it is open (requests a render) */
  private onPush: (() => void) | null = null

  /** call `fn` on every push until the returned function is called */
  listen(fn: () => void) {
    this.onPush = fn
    return () => {
      if (this.onPush === fn) this.onPush = null
    }
  }

  push(view: LiveView, img: Lm[] | null, aspect: number, t: number) {
    if (img) this.views[view] = { img, aspect, t }
    else delete this.views[view]
    this.version++
    this.onPush?.()
  }

  clear() {
    for (const v of ['side', 'front'] as const) delete this.views[v]
    this.version++
    this.onPush?.()
  }
}

const TORSO_M = 0.5
/** a front pose older than this (s) is not fused with the side pose */
const MAX_SKEW = 0.15
const LEFT_BODY = new Set([11, 13, 15, 23, 25, 27, 29, 31])
const RIGHT_BODY = new Set([12, 14, 16, 24, 26, 28, 30, 32])
/** sideways position (m, left +) of a joint only the side camera sees (as liftToWorld) */
const sideOffset = (k: number) => (LEFT_BODY.has(k) ? (k <= 16 ? 0.17 : 0.09) : RIGHT_BODY.has(k) ? (k <= 16 ? -0.17 : -0.09) : 0)
const inFrame = (p: Lm) => p.x > 0.01 && p.x < 0.99 && p.y > 0.01 && p.y < 0.99
const hipsSeen = (img: Lm[]) => [23, 24].every((i) => inFrame(img[i]) && img[i].visibility >= 0.4)
/** shoulders and hips all clearly in frame: the whole torso is seen */
const torsoSeen = (img: Lm[]) => [11, 12, 23, 24].every((i) => inFrame(img[i]) && img[i].visibility >= TORSO_VIS)
const TORSO_VIS = 0.5
/** seconds of hip travel used to tell which way the walker is going */
const TRAVEL_S = 0.3
/** frames of a clearly seen torso before the 3-D starts, and of losing it before it stops */
const START_FRAMES = 10
const STOP_FRAMES = 20
/** leg chains (hip → knee → ankle), whose lengths are held steady */
const CHAINS = [
  [23, 25, 27],
  [24, 26, 28],
] as const
/** foot points carried rigidly with their ankle */
const FEET: Record<number, number[]> = { 27: [29, 31], 28: [30, 32] }

/**
 * Online version of the single-view lift (liftToWorld) and the two-camera fusion (fuseViews),
 * with the hindsight they use replaced by slow running estimates: torso ruler, which way the
 * walker faces, the two-camera mirror sign and the leg bone lengths.
 */
export class LiveLift {
  private torso: Record<LiveView, number> = { side: NaN, front: NaN }
  /** running vote of which way the walker faces in the side view (+: toward +x) */
  private faceScore = 0
  private facing: 1 | -1 = 1
  /** recent hip positions across the side view (x in height units, t in s) */
  private hipTrail: { x: number; t: number }[] = []
  /** running two-camera handedness vote (fuseViews decides it once per clip) */
  private mirrorVote = 0
  /** per-joint trust in the front camera, faded so a joint doesn't jump between sources */
  private frontTrust = new Float32Array(33)
  /** running bone length (m) and how many frames it was learned from */
  private bone = new Map<string, { L: number; n: number }>()
  private smoother = new LandmarkSmoother(2.0, 0.8)
  /** consecutive frames with / without the whole torso in view, and whether we're showing */
  private seenRun = 0
  private lostRun = 0
  private live = false

  reset() {
    this.seenRun = this.lostRun = 0
    this.live = false
    this.torso = { side: NaN, front: NaN }
    this.faceScore = this.mirrorVote = 0
    this.facing = 1
    this.hipTrail = []
    this.frontTrust.fill(0)
    this.bone.clear()
    this.smoother.reset()
  }

  /** world landmarks (metres, hip-centred, y down, subject's left +z), or null without a usable side pose */
  update(feed: LivePoseFeed): Lm[] | null {
    const s = feed.views.side
    if (!s) return this.lose()
    // only start once the whole torso is confidently in view (a half-seen body gives glitchy
    // legs and would poison the facing vote and the learned bone lengths)
    const confident = torsoSeen(s.img)
    if (confident) {
      this.seenRun++
      this.lostRun = 0
    } else {
      this.seenRun = 0
      if (++this.lostRun >= STOP_FRAMES) return this.lose()
    }
    if (!this.live && this.seenRun < START_FRAMES) return null
    this.live = true
    const ks = TORSO_M / this.ruler('side', s.img, s.aspect)
    if (confident) this.updateFacing(s.img, s.aspect, s.t)
    const f = feed.views.front
    const front = f && Math.abs(f.t - s.t) < MAX_SKEW && hipsSeen(f.img) && hipsSeen(s.img) ? f : null
    let world: Lm[]
    if (!front) {
      // one camera: the single-view lift (depth is only the legs' fixed hip-width offset)
      this.frontTrust.fill(0)
      world = liftToWorld(s.img, s.aspect, this.facing, TORSO_M / ks)
      // with two cameras running, stay in the fused view's room frame (x along the side
      // camera, the walker's left at +z only when facing +x), so losing the front camera for
      // a moment doesn't spin the body round
      if (f) world = world.map((p) => ({ ...p, x: this.facing * p.x, z: this.facing * p.z }))
    } else world = this.fuse(s.img, s.aspect, ks, front.img, front.aspect)
    // bones last, so smoothing can't stretch them again
    const out = this.smoother.apply(world, s.t)
    this.steadyBones(out, confident)
    return out
  }

  /** out of view: stop drawing, and start the smoothing afresh when they come back */
  private lose() {
    if (this.live) this.smoother.reset()
    this.live = false
    this.seenRun = 0
    return null
  }

  /** torso length in the image (height units), smoothed; legs stand in when the shoulders are cut off */
  private ruler(v: LiveView, img: Lm[], aspect: number) {
    const torso = imageTorso(img, aspect)
    const leg = imageLeg(img, aspect)
    const shouldersOk = [11, 12].every((i) => img[i].visibility >= 0.4 && img[i].y > 0.02)
    const r = torso / Math.max(leg, 1e-3)
    const meas = shouldersOk && r >= 0.35 && r <= 1.2 ? torso : leg / 1.75
    // slow average: the person's size in the image only changes as they approach/leave
    this.torso[v] = Number.isNaN(this.torso[v]) ? meas : this.torso[v] + 0.08 * (meas - this.torso[v])
    return Math.max(1e-3, this.torso[v])
  }

  /**
   * Which way the walker faces in the side view, by vote: the way the hips are travelling
   * (people walk forwards; this one reacts first after a turnaround), the nose ahead of the
   * ears, toes ahead of heels, and bent knees pointing forward. Hysteresis, so one noisy frame can't turn the body round. Getting this wrong
   * renders the body back to front.
   */
  private updateFacing(img: Lm[], aspect: number, t: number) {
    const T = imageTorso(img, aspect)
    let vote = 0
    let weight = 0
    const cue = (d: number, min: number, w: number) => {
      if (Math.abs(d) < min * T) return
      vote += w * Math.sign(d)
      weight += w
    }
    // hip travel over the last ~0.3 s: walking pace is well over a torso length per second
    const trail = this.hipTrail
    trail.push({ x: ((img[23].x + img[24].x) / 2) * aspect, t })
    while (trail.length > 2 && t - trail[1].t >= TRAVEL_S) trail.shift()
    const dt = t - trail[0].t
    if (dt >= TRAVEL_S * 0.6) cue((trail[trail.length - 1].x - trail[0].x) / dt, 0.6, 3)
    // nose vs the visible ear(s)
    const ears = [7, 8].filter((i) => img[i].visibility >= 0.4)
    if (img[0].visibility >= 0.5 && ears.length) cue((img[0].x - ears.reduce((a, i) => a + img[i].x, 0) / ears.length) * aspect, 0.06, 2)
    // toes vs heels
    cue((img[31].x + img[32].x - img[29].x - img[30].x) * aspect, 0.05, 1)
    // a bent knee sits ahead of the line from hip to ankle
    for (const [h, k, a] of CHAINS)
      if (Math.min(img[h].visibility, img[k].visibility, img[a].visibility) >= 0.5) cue((img[k].x - (img[h].x + img[a].x) / 2) * aspect, 0.06, 0.5)
    if (!weight) return
    this.faceScore += 0.2 * (vote / weight - this.faceScore)
    if (this.faceScore > 0.35) this.facing = 1
    else if (this.faceScore < -0.35) this.facing = -1
  }

  /** fuseViews for one frame: x from the side camera, z from the front, y from both */
  private fuse(si: Lm[], sa: number, ks: number, fi: Lm[], fa: number): Lm[] {
    const kf = TORSO_M / this.ruler('front', fi, fa)
    const sHip = { x: ((si[23].x + si[24].x) / 2) * sa, y: (si[23].y + si[24].y) / 2 }
    const fHip = { x: ((fi[23].x + fi[24].x) / 2) * fa, y: (fi[23].y + fi[24].y) / 2 }
    const x = si.map((p) => (p.x * sa - sHip.x) * ks)
    const zF = fi.map((q) => (q.x * fa - fHip.x) * kf)
    // handedness: facing +x the subject's left must be at +z (see fuseViews)
    const fx = x[31] + x[32] - x[29] - x[30]
    const fz = zF[31] + zF[32] - zF[29] - zF[30]
    this.mirrorVote = Math.max(-30, Math.min(30, this.mirrorVote + Math.sign(fz * (x[23] - x[24]) - fx * (zF[23] - zF[24]))))
    const sign = this.mirrorVote > 0 ? -1 : 1
    return si.map((p, k) => {
      const q = fi[k]
      const ws = Math.max(1e-3, p.visibility * (inFrame(p) ? 1 : 0.05))
      const wf = q.visibility * (inFrame(q) ? 1 : 0)
      // fade trust in over ~4 frames rather than switching the joint's source instantly
      this.frontTrust[k] += 0.25 * ((wf > 0.3 ? 1 : 0) - this.frontTrust[k])
      const tr = this.frontTrust[k]
      const ys = (p.y - sHip.y) * ks
      const yf = (q.y - fHip.y) * kf
      return {
        x: x[k],
        y: (ys * ws + yf * wf * tr) / (ws + wf * tr),
        z: tr * sign * zF[k] + (1 - tr) * this.facing * sideOffset(k),
        visibility: Math.min(p.visibility, q.visibility),
      }
    })
  }

  /**
   * Real bones don't stretch: keep a running length per thigh and shin (learned only from
   * confidently seen frames) and rebuild each leg at those lengths along the measured
   * directions, carrying the foot with its ankle.
   */
  private steadyBones(w: Lm[], learn: boolean) {
    for (const chain of CHAINS) {
      for (let b = 0; b < 2; b++) {
        const a = w[chain[b]]
        const c = w[chain[b + 1]]
        const dx = c.x - a.x
        const dy = c.y - a.y
        const dz = c.z - a.z
        const len = Math.hypot(dx, dy, dz)
        if (len < 1e-4) continue
        const key = `${chain[b]}-${chain[b + 1]}`
        let B = this.bone.get(key)
        // a plain mean over the first ~3 s, then a very slow drift: a steady length matters
        // more than following the noise of each frame
        if (learn && Math.min(a.visibility ?? 1, c.visibility ?? 1) > 0.5) {
          B = B ? { L: B.L + (len - B.L) / Math.min(B.n + 1, 100), n: B.n + 1 } : { L: len, n: 1 }
          this.bone.set(key, B)
        }
        if (!B) continue
        const k = B.L / len
        const nx = a.x + dx * k
        const ny = a.y + dy * k
        const nz = a.z + dz * k
        // move the joint, and everything below it, by the correction
        const ddx = nx - c.x
        const ddy = ny - c.y
        const ddz = nz - c.z
        const below = [...chain.slice(b + 1), ...(FEET[chain[2]] ?? [])]
        for (const j of below) w[j] = { ...w[j], x: w[j].x + ddx, y: w[j].y + ddy, z: w[j].z + ddz }
      }
    }
  }
}
