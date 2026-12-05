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

  constructor(minCutoff = 1.5, beta = 0.05) {
    this.minCutoff = minCutoff
    this.beta = beta
  }

  reset() {
    this.filters = []
  }

  apply(points: { x: number; y: number; z: number; visibility?: number }[], tSeconds: number) {
    if (this.filters.length !== points.length * 3) {
      this.filters = Array.from({ length: points.length * 3 }, () => new OneEuroFilter(this.minCutoff, this.beta))
    }
    return points.map((p, i) => ({
      x: this.filters[i * 3].filter(p.x, tSeconds),
      y: this.filters[i * 3 + 1].filter(p.y, tSeconds),
      z: this.filters[i * 3 + 2].filter(p.z, tSeconds),
      visibility: p.visibility ?? 1,
    }))
  }
}
