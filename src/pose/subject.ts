/**
 * Keep tracking the same person when several are in view (e.g. a physio walking
 * beside the patient). MediaPipe runs with numPoses > 1; we pick one pose per frame:
 *  - first frame (or after losing them): the most prominent person (tallest skeleton)
 *  - afterwards: the pose whose torso is closest to where the subject's torso was
 */
type P = { x: number; y: number }

const torso = (pts: P[]) => {
  const ids = [11, 12, 23, 24]
  const cx = ids.reduce((s, i) => s + pts[i].x, 0) / 4
  const cy = ids.reduce((s, i) => s + pts[i].y, 0) / 4
  const sh = { x: (pts[11].x + pts[12].x) / 2, y: (pts[11].y + pts[12].y) / 2 }
  const hp = { x: (pts[23].x + pts[24].x) / 2, y: (pts[23].y + pts[24].y) / 2 }
  return { cx, cy, size: Math.max(1e-3, Math.hypot(sh.x - hp.x, sh.y - hp.y)) }
}

const height = (pts: P[]) => {
  let lo = Infinity
  let hi = -Infinity
  for (const i of [0, 11, 12, 23, 24, 27, 28]) {
    lo = Math.min(lo, pts[i].y)
    hi = Math.max(hi, pts[i].y)
  }
  return hi - lo
}

export class SubjectSelector {
  private last: { cx: number; cy: number; size: number } | null = null
  private missed = 0

  reset() {
    this.last = null
    this.missed = 0
  }

  /** @returns index of the subject's pose, or -1 if none */
  pick(poses: P[][]): number {
    if (poses.length === 0) {
      if (++this.missed > 15) this.last = null
      return -1
    }
    let best = 0
    if (this.last && poses.length > 1) {
      let bestD = Infinity
      poses.forEach((p, i) => {
        const t = torso(p)
        const d = Math.hypot(t.cx - this.last!.cx, t.cy - this.last!.cy) / this.last!.size
        if (d < bestD) {
          bestD = d
          best = i
        }
      })
      // Subject vanished and someone else is far away: re-pick the most prominent person.
      if (bestD > 2.5) best = this.mostProminent(poses)
    } else if (poses.length > 1) {
      best = this.mostProminent(poses)
    }
    this.last = torso(poses[best])
    this.missed = 0
    return best
  }

  private mostProminent(poses: P[][]) {
    let best = 0
    poses.forEach((p, i) => {
      if (height(p) > height(poses[best])) best = i
    })
    return best
  }
}
