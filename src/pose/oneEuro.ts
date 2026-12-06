// One Euro filter (Casiez et al. 2012): low jitter at rest, low lag when moving.
class LowPass {
  private y: number | null = null
  filter(x: number, alpha: number) {
    this.y = this.y === null ? x : alpha * x + (1 - alpha) * this.y
    return this.y
  }
  last() {
    return this.y
  }
}

const alpha = (cutoff: number, dt: number) => {
  const tau = 1 / (2 * Math.PI * cutoff)
  return 1 / (1 + tau / dt)
}

export class OneEuroFilter {
  private x = new LowPass()
  private dx = new LowPass()
  private lastT: number | null = null

  private minCutoff: number
  private beta: number
  private dCutoff: number

  constructor(minCutoff = 1.0, beta = 0.02, dCutoff = 1.0) {
    this.minCutoff = minCutoff
    this.beta = beta
    this.dCutoff = dCutoff
  }

  filter(value: number, tSeconds: number) {
    const dt = this.lastT === null ? 1 / 30 : Math.max(1e-3, tSeconds - this.lastT)
    this.lastT = tSeconds
    const prev = this.x.last()
    const dValue = prev === null ? 0 : (value - prev) / dt
    const edx = this.dx.filter(dValue, alpha(this.dCutoff, dt))
    const cutoff = this.minCutoff + this.beta * Math.abs(edx)
    return this.x.filter(value, alpha(cutoff, dt))
  }
}

/** Smooths every x/y/z of a fixed-size landmark array. Visibility passes through. */
export class LandmarkSmoother {
  private filters: OneEuroFilter[] = []

  private minCutoff: number
  private beta: number
  private dCutoff: number

  constructor(minCutoff = 1.5, beta = 0.05, dCutoff = 1.0) {
    this.minCutoff = minCutoff
    this.beta = beta
    this.dCutoff = dCutoff
  }

  reset() {
    this.filters = []
  }

  apply(points: { x: number; y: number; z: number; visibility?: number }[], tSeconds: number) {
    if (this.filters.length !== points.length * 3) {
      this.filters = Array.from({ length: points.length * 3 }, () => new OneEuroFilter(this.minCutoff, this.beta, this.dCutoff))
    }
    return points.map((p, i) => ({
      x: this.filters[i * 3].filter(p.x, tSeconds),
      y: this.filters[i * 3 + 1].filter(p.y, tSeconds),
      z: this.filters[i * 3 + 2].filter(p.z, tSeconds),
      visibility: p.visibility ?? 1,
    }))
  }
}

/**
 * Smoothing for live 2-D landmarks (normalised image coords). The old setting (beta 8, speed
 * low-passed at 1 Hz) noticed a foot starting its swing only ~5 frames late, so the dots
 * trailed fast feet. A faster speed estimate (3 Hz) and beta 20, measured on a real 30 fps
 * walk (feet moving faster than 0.8 image heights/s): dots trail by 2.3% of the image height
 * on average instead of 3.5% (knees 1.8% vs 2.9%), with about the same jitter when still.
 */
export class LiveSmoother extends LandmarkSmoother {
  constructor() {
    super(1.0, 20, 3)
  }
}
