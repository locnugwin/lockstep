type P = { x: number; y: number }

/** hips, knees, ankles, heels, toes */
const GUARDED = [23, 24, 25, 26, 27, 28, 29, 30, 31, 32]

/**
 * Live (causal) glitch guard for leg landmarks. Pose models occasionally throw a single joint
 * (typically a heel or toe) far away for a frame or two while the real foot is planted. The
 * offline clean-up removes these with hindsight; live, we can only afford one frame of delay:
 *
 *   a joint that jumps more than `jump` shin lengths is held at its previous position, and the
 *   new position is only accepted if the next frame agrees with it.
 *
 * Genuine fast motion is therefore delayed by at most one frame; one-frame glitches never show.
 */
export class SpikeGuard {
  private last: { img: P; world: P }[] | null = null
  private pending = new Map<number, P>()
  private shin = 0
  private readonly jump: number

  constructor(jump = 0.45) {
    this.jump = jump
  }

  reset() {
    this.last = null
    this.pending.clear()
    this.shin = 0
  }

  apply<I extends P, W extends P>(img: I[], world: W[], aspect: number): { img: I[]; world: W[] } {
    const d = (a: P, b: P) => Math.hypot((a.x - b.x) * aspect, a.y - b.y)
    // running shin length (slow average, robust to the occasional bad frame)
    const s = (d(img[25], img[27]) + d(img[26], img[28])) / 2
    this.shin = this.shin ? this.shin + 0.05 * (Math.min(s, 1.5 * this.shin) - this.shin) : s
    if (!this.last) {
      this.last = img.map((p, i) => ({ img: p, world: world[i] }))
      return { img, world }
    }
    const outImg = img.slice()
    const outWorld = world.slice()
    const tol = this.jump * this.shin
    for (const i of GUARDED) {
      const prev = this.last[i]
      if (d(img[i], prev.img) <= tol) {
        this.pending.delete(i)
        continue
      }
      const pend = this.pending.get(i)
      if (pend && d(img[i], pend) <= tol / 2) {
        this.pending.delete(i) // confirmed: a real move
        continue
      }
      this.pending.set(i, img[i])
      outImg[i] = prev.img as I
      outWorld[i] = prev.world as W
    }
    this.last = outImg.map((p, i) => ({ img: p, world: outWorld[i] }))
    return { img: outImg, world: outWorld }
  }
}
