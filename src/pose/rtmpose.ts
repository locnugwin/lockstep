import * as ort from 'onnxruntime-web'
import type { Lm } from './cleanup'
import { appearanceHistogram, legAsymmetry } from './appearance'
import { NativePose, type PoseSession } from './nativePose'
import { MIN_SUBJECT_HEIGHT, type Candidate } from './subjectTrack'

/**
 * RTMPose (Halpe-26: body + heel/big-toe/small-toe), top-down. The networks run on the
 * native pose server when one is running on this machine (`npm run pose`, see nativePose.ts),
 * otherwise in the browser via onnxruntime-web: a YOLOX person detector finds the subject's box, RTMPose
 * estimates keypoints inside it. Pre/post-processing mirrors rtmlib exactly (the
 * configuration benchmarked on ProGait).
 *
 * Output is mapped into MediaPipe's 33-landmark layout so the rest of the app
 * (clean-up, tape markers, 3D replay) works unchanged.
 */

ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`
// The WASM backend (used when there is no WebGPU, e.g. Firefox on Linux) is only usable
// multi-threaded, which needs a cross-origin-isolated page (see vite.config.ts). ort's own
// default caps at 4 threads; these models keep scaling to ~8.
const WASM_THREADS = globalThis.crossOriginIsolated ? Math.min(8, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1
ort.env.wasm.numThreads = WASM_THREADS

export const RTM_MODELS = {
  /** person detectors (NMS baked in); m is far better at separating a patient from a helper */
  det: {
    m: { url: '/models/yolox_m_humanart.onnx', size: 640 },
    tiny: { url: '/models/yolox_tiny_humanart.onnx', size: 416 },
  },
  pose: '/models/rtmpose-m_halpe26.onnx',
}
export type RtmDetector = keyof typeof RTM_MODELS.det

const DET_SCORE = 0.5
const DET_NMS = 0.45
const POSE_W = 192
const POSE_H = 256
const SIMCC_SPLIT = 2
// rtmlib feeds OpenCV's BGR frames with these (RGB-ordered) constants; we reproduce that.
const MEAN = [123.675, 116.28, 103.53]
const STD = [58.395, 57.12, 57.375]

/** Halpe-26 index → MediaPipe-33 index */
const HALPE_TO_MP: [number, number][] = [
  [0, 0], [1, 2], [2, 5], [3, 7], [4, 8],
  [5, 11], [6, 12], [7, 13], [8, 14], [9, 15], [10, 16],
  [11, 23], [12, 24], [13, 25], [14, 26], [15, 27], [16, 28],
  [24, 29], [25, 30], [20, 31], [21, 32],
]

type Box = [number, number, number, number] // x1 y1 x2 y2, pixels

/** an in-browser onnxruntime session, as the interface it shares with a native one */
const inBrowser = (s: ort.InferenceSession): PoseSession => ({
  inputNames: s.inputNames,
  outputNames: s.outputNames,
  run: async (feeds) => (await s.run(feeds as ort.InferenceSession.FeedsType)) as Awaited<ReturnType<PoseSession['run']>>,
  release: () => s.release(),
})
const fileName = (url: string) => url.slice(url.lastIndexOf('/') + 1)

/** a loaded person detector plus the letterbox canvas sized for it */
interface Detector {
  session: PoseSession
  size: number
  ctx: OffscreenCanvasRenderingContext2D
}

function makeDetector(session: PoseSession, size: number): Detector {
  const ctx = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  return { session, size, ctx }
}

export interface Estimate {
  /** MediaPipe-33 layout, normalised image coords; visibility = model score (0..1) */
  img: Lm[]
  box: Box
}

export class RtmPose {
  /** detector used for live tracking */
  private liveDet: Detector
  /** detector currently in use (the accurate one while in thorough mode) */
  private det: Detector
  /** loads the accurate detector on demand when the live one is a faster stand-in */
  private loadThoroughDet: (() => Promise<Detector>) | null
  private thoroughDet: Promise<Detector> | null = null
  private pose: PoseSession
  /** the native server connection, when the networks run there */
  private native: NativePose | null
  readonly backend: string
  private poseCanvas = new OffscreenCanvas(POSE_W, POSE_H)
  private poseCtx = this.poseCanvas.getContext('2d', { willReadFrequently: true })!
  /** per-stream tracking state (one per camera, so two live cameras can share the models) */
  private tracks = new Map<string, { lastBox: Box | null; framesSinceDet: number }>()
  /** run the detector at least every N frames (in between, follow the last pose's box) */
  detEvery = 10
  /** the last inference started, so release() never frees a session mid-run */
  private running: Promise<unknown> = Promise.resolve()
  private released = false

  private constructor(
    liveDet: Detector,
    pose: PoseSession,
    backend: string,
    loadThoroughDet: (() => Promise<Detector>) | null,
    native: NativePose | null = null,
  ) {
    this.liveDet = liveDet
    this.det = liveDet
    this.pose = pose
    this.backend = backend
    this.loadThoroughDet = loadThoroughDet
    this.native = native
    this.poseCtx.imageSmoothingQuality = 'high'
  }

  static async create(detector: RtmDetector = 'm', onProgress?: (msg: string) => void): Promise<RtmPose> {
    const detModel = RTM_MODELS.det[detector]
    // The models are not in git. A missing file comes back from the dev server as the app's
    // index.html (HTTP 200), which onnxruntime reports as a cryptic parse error: check first.
    for (const url of [detModel.url, RTM_MODELS.pose]) {
      const res = await fetch(url, { method: 'HEAD' }).catch(() => null)
      const type = res?.headers.get('content-type') ?? ''
      if (!res?.ok || type.includes('text/html'))
        throw new Error(`RTMPose model file ${url} is missing. Run "npm run models" (or "npm install"), then reload.`)
    }
    // A native server on this machine beats anything a browser without WebGPU can do, and
    // matches WebGPU on most laptops. No server (the usual case elsewhere) costs one failed
    // connection attempt.
    const native = await NativePose.connect()
    if (native) {
      try {
        onProgress?.('Loading RTMPose (native)…')
        const loadDet = async (d: RtmDetector) => {
          const { url, size } = RTM_MODELS.det[d]
          return makeDetector(await native.open(fileName(url), [1, 3, size, size]), size)
        }
        // The m detector takes ~100 ms even on a laptop GPU, a visible hitch each time it fires
        // mid-walk: track live with tiny, as on WASM, and keep m for offline analysis.
        const live: RtmDetector = 'tiny'
        const [det, pose] = await Promise.all([loadDet(live), native.open(fileName(RTM_MODELS.pose), [1, 3, POSE_H, POSE_W])])
        return new RtmPose(det, pose, `native ${native.device}`, live === detector ? null : () => loadDet(detector), native)
      } catch (e) {
        console.warn('Native pose server unusable, running in the browser instead:', e)
        native.close()
      }
    }
    const tryEP = async (ep: 'webgpu' | 'wasm') => {
      onProgress?.(`Loading RTMPose (${ep})…`)
      const opts: ort.InferenceSession.SessionOptions = { executionProviders: [ep], graphOptimizationLevel: 'all' }
      const loadDet = async (d: RtmDetector) =>
        makeDetector(inBrowser(await ort.InferenceSession.create(RTM_MODELS.det[d].url, opts)), RTM_MODELS.det[d].size)
      // On the CPU the m detector takes about a second per run even multi-threaded, which
      // freezes live tracking every time it fires. Track live with tiny (~10x faster) and
      // load m only for offline whole-clip analysis, where accuracy matters more than speed.
      const live: RtmDetector = ep === 'wasm' ? 'tiny' : detector
      const [det, pose] = await Promise.all([loadDet(live), ort.InferenceSession.create(RTM_MODELS.pose, opts).then(inBrowser)])
      const backend = ep === 'webgpu' ? 'WebGPU' : `WASM ×${WASM_THREADS}`
      return new RtmPose(det, pose, backend, live === detector ? null : () => loadDet(detector))
    }
    if ('gpu' in navigator) {
      try {
        return await tryEP('webgpu')
      } catch {
        /* fall back to wasm */
      }
    }
    return tryEP('wasm')
  }

  reset() {
    this.tracks.clear()
  }

  private trackState(stream: string) {
    let st = this.tracks.get(stream)
    if (!st) this.tracks.set(stream, (st = { lastBox: null, framesSinceDet: Infinity }))
    return st
  }

  /** Offline analysis: run the (accurate) detector on every frame instead of following the last pose. */
  async setThorough(on: boolean) {
    this.detEvery = on ? 1 : 10
    if (on && this.loadThoroughDet) {
      this.thoroughDet ??= this.loadThoroughDet()
      this.det = await this.thoroughDet
    } else {
      this.det = this.liveDet
    }
  }

  /** free the ONNX sessions (~150 MB of weights) or the server connection; the instance is unusable afterwards */
  async release() {
    if (this.released) return
    this.released = true
    await this.running
    const thorough = await this.thoroughDet?.catch(() => null)
    await Promise.allSettled([this.liveDet.session.release(), thorough?.session.release(), this.pose.release()])
    this.native?.close()
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.running = p.catch(() => {})
    return p
  }

  /** @param stream which camera this frame is from (tracking state is kept per stream) */
  estimate(source: CanvasImageSource, W: number, H: number, stream = 'main'): Promise<Estimate | null> {
    if (this.released) return Promise.resolve(null)
    return this.track(this.estimateOne(source, W, H, stream))
  }

  private async estimateOne(source: CanvasImageSource, W: number, H: number, stream: string): Promise<Estimate | null> {
    const st = this.trackState(stream)
    // 1. person box: detector every few frames (or when lost), else follow last pose
    let box = st.lastBox
    if (!box || st.framesSinceDet >= this.detEvery) {
      const boxes = await this.detect(source, W, H)
      st.framesSinceDet = 0
      box = this.pickSubject(boxes, st.lastBox)
      if (!box) {
        st.lastBox = null
        return null
      }
    } else {
      st.framesSinceDet++
    }

    // 2. pose inside the (padded, aspect-fixed) box
    const { kpts, scores } = await this.runPose(source, box)
    const img = toMp(kpts, scores, W, H)

    // 3. next frame's box from this pose (confident keypoints), unless the pose is junk
    const good = kpts.filter((_, i) => scores[i] > 0.3)
    if (good.length >= 6) {
      const xs = good.map((p) => p[0])
      const ys = good.map((p) => p[1])
      const x1 = Math.min(...xs)
      const x2 = Math.max(...xs)
      const y1 = Math.min(...ys)
      const y2 = Math.max(...ys)
      const padX = (x2 - x1) * 0.1
      const padY = (y2 - y1) * 0.1
      st.lastBox = [x1 - padX, y1 - padY, x2 + padX, y2 + padY]
    } else {
      st.lastBox = null
    }
    return { img, box }
  }

  /**
   * Every detected person (up to `max`, by detector order), each posed separately.
   * For offline analysis, where the subject is chosen afterwards over the whole clip.
   */
  estimateAll(source: CanvasImageSource, W: number, H: number, max = 5): Promise<Candidate[]> {
    if (this.released) return Promise.resolve([])
    return this.track(this.estimateAllImpl(source, W, H, max))
  }

  private async estimateAllImpl(source: CanvasImageSource, W: number, H: number, max: number): Promise<Candidate[]> {
    // people far in the background can't be the gait subject (see MIN_SUBJECT_HEIGHT): skip them
    const boxes = (await this.detect(source, W, H)).filter((b) => (b[3] - b[1]) / H >= MIN_SUBJECT_HEIGHT).slice(0, max)
    const out: Candidate[] = []
    for (const box of boxes) {
      const { kpts, scores, crop } = await this.runPose(source, box)
      const img = toMp(kpts, scores, W, H)
      // colour histogram from the crop the pose model just saw (full-resolution pixels)
      const rgb = (x: number, y: number): [number, number, number] | null => {
        if (x < 0 || y < 0 || x >= W || y >= H) return null
        const u = Math.floor((x - crop.x0) * crop.scaleX)
        const v = Math.floor((y - crop.y0) * crop.scaleY)
        if (u < 0 || v < 0 || u >= POSE_W || v >= POSE_H) return null
        const o = (v * POSE_W + u) * 4
        return [crop.px[o], crop.px[o + 1], crop.px[o + 2]]
      }
      const pts = img.map((p) => ({ x: p.x * W, y: p.y * H }))
      const app = appearanceHistogram(pts, box[3] - box[1], rgb)
      const asym = legAsymmetry(pts, box[3] - box[1], rgb)
      out.push({ img, box: [box[0] / W, box[1] / H, box[2] / W, box[3] / H], app, asym })
    }
    return out
  }

  // ---------------------------------------------------------------------------

  private pickSubject(boxes: Box[], lastBox: Box | null): Box | null {
    if (boxes.length === 0) return null
    if (lastBox) {
      // same person as before: highest overlap with where they were
      let best = boxes[0]
      let bestIou = -1
      for (const b of boxes) {
        const v = iou(b, lastBox)
        if (v > bestIou) {
          bestIou = v
          best = b
        }
      }
      if (bestIou > 0.1) return best
    }
    // otherwise the most prominent person (tallest box)
    return boxes.reduce((a, b) => (b[3] - b[1] > a[3] - a[1] ? b : a))
  }

  private async detect(source: CanvasImageSource, W: number, H: number): Promise<Box[]> {
    const { session, size: DET_SIZE, ctx } = this.det
    const ratio = Math.min(DET_SIZE / H, DET_SIZE / W)
    ctx.fillStyle = 'rgb(114,114,114)'
    ctx.fillRect(0, 0, DET_SIZE, DET_SIZE)
    ctx.drawImage(source, 0, 0, Math.floor(W * ratio), Math.floor(H * ratio))
    const px = ctx.getImageData(0, 0, DET_SIZE, DET_SIZE).data
    const n = DET_SIZE * DET_SIZE
    const input = new Float32Array(3 * n)
    for (let i = 0; i < n; i++) {
      input[i] = px[i * 4 + 2] // B
      input[n + i] = px[i * 4 + 1] // G
      input[2 * n + i] = px[i * 4] // R
    }
    const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, DET_SIZE, DET_SIZE]) }
    const out = (await session.run(feeds))[session.outputNames[0]]
    const data = out.data as Float32Array
    const [, num, dim] = out.dims as number[]

    const boxes: Box[] = []
    const scores: number[] = []
    if (dim === 5) {
      // NMS baked into the model: [x1, y1, x2, y2, score]
      for (let i = 0; i < num; i++) {
        const o = i * 5
        if (data[o + 4] < DET_SCORE) continue
        boxes.push([data[o] / ratio, data[o + 1] / ratio, data[o + 2] / ratio, data[o + 3] / ratio])
        scores.push(data[o + 4])
      }
      return boxes
    }
    // raw YOLOX head: decode grid (strides 8/16/32), person = class 0
    let idx = 0
    for (const stride of [8, 16, 32]) {
      const g = DET_SIZE / stride
      for (let gy = 0; gy < g; gy++)
        for (let gx = 0; gx < g; gx++, idx++) {
          const o = idx * dim
          const score = data[o + 4] * data[o + 5]
          if (score < DET_SCORE) continue
          const cx = (data[o] + gx) * stride
          const cy = (data[o + 1] + gy) * stride
          const w = Math.exp(data[o + 2]) * stride
          const h = Math.exp(data[o + 3]) * stride
          boxes.push([(cx - w / 2) / ratio, (cy - h / 2) / ratio, (cx + w / 2) / ratio, (cy + h / 2) / ratio])
          scores.push(score)
        }
    }
    return nms(boxes, scores, DET_NMS)
  }

  private async runPose(source: CanvasImageSource, box: Box) {
    // centre/scale with 1.25 padding, then fix aspect to POSE_W:POSE_H
    const cx = (box[0] + box[2]) / 2
    const cy = (box[1] + box[3]) / 2
    let sw = (box[2] - box[0]) * 1.25
    let sh = (box[3] - box[1]) * 1.25
    const aspect = POSE_W / POSE_H
    if (sw > sh * aspect) sh = sw / aspect
    else sw = sh * aspect

    const ctx = this.poseCtx
    ctx.fillStyle = 'black'
    ctx.fillRect(0, 0, POSE_W, POSE_H)
    ctx.setTransform(POSE_W / sw, 0, 0, POSE_H / sh, -(cx - sw / 2) * (POSE_W / sw), -(cy - sh / 2) * (POSE_H / sh))
    ctx.drawImage(source, 0, 0)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    const px = ctx.getImageData(0, 0, POSE_W, POSE_H).data
    const n = POSE_W * POSE_H
    const input = new Float32Array(3 * n)
    for (let i = 0; i < n; i++) {
      // channel order B, G, R (as rtmlib), normalised with MEAN/STD in index order
      input[i] = (px[i * 4 + 2] - MEAN[0]) / STD[0]
      input[n + i] = (px[i * 4 + 1] - MEAN[1]) / STD[1]
      input[2 * n + i] = (px[i * 4] - MEAN[2]) / STD[2]
    }
    const feeds = { [this.pose.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, POSE_H, POSE_W]) }
    const res = await this.pose.run(feeds)
    const sx = res[this.pose.outputNames[0]]
    const sy = res[this.pose.outputNames[1]]
    const K = sx.dims[1]
    const Wx = sx.dims[2]
    const Wy = sy.dims[2]
    const dx = sx.data as Float32Array
    const dy = sy.data as Float32Array
    const kpts: [number, number][] = []
    const scores: number[] = []
    for (let k = 0; k < K; k++) {
      let bx = 0
      let mx = -Infinity
      for (let i = 0; i < Wx; i++) {
        if (dx[k * Wx + i] > mx) {
          mx = dx[k * Wx + i]
          bx = i
        }
      }
      let by = 0
      let my = -Infinity
      for (let i = 0; i < Wy; i++) {
        if (dy[k * Wy + i] > my) {
          my = dy[k * Wy + i]
          by = i
        }
      }
      const u = bx / SIMCC_SPLIT
      const v = by / SIMCC_SPLIT
      kpts.push([(u / POSE_W) * sw + cx - sw / 2, (v / POSE_H) * sh + cy - sh / 2])
      scores.push((mx + my) / 2)
    }
    return {
      kpts,
      scores,
      crop: { px, x0: cx - sw / 2, y0: cy - sh / 2, scaleX: POSE_W / sw, scaleY: POSE_H / sh },
    }
  }
}

function toMp(kpts: [number, number][], scores: number[], W: number, H: number): Lm[] {
  const img: Lm[] = Array.from({ length: 33 }, () => ({ x: kpts[0][0] / W, y: kpts[0][1] / H, z: 0, visibility: 0 }))
  for (const [h, m] of HALPE_TO_MP) {
    img[m] = { x: kpts[h][0] / W, y: kpts[h][1] / H, z: 0, visibility: Math.max(0, Math.min(1, scores[h])) }
  }
  return img
}

function iou(a: Box, b: Box) {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]))
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  const inter = ix * iy
  const ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
  return ua > 0 ? inter / ua : 0
}

function nms(boxes: Box[], scores: number[], thr: number): Box[] {
  const order = scores.map((s, i) => [s, i] as const).sort((a, b) => b[0] - a[0]).map((p) => p[1])
  const keep: Box[] = []
  const dead = new Set<number>()
  for (const i of order) {
    if (dead.has(i)) continue
    keep.push(boxes[i])
    for (const j of order) if (j !== i && !dead.has(j) && iou(boxes[i], boxes[j]) > thr) dead.add(j)
  }
  return keep
}

/**
 * RTMPose is 2-D. For the 3-D replay, lift to a skeleton in metres: hip-centred, y down
 * (MediaPipe convention), scaled so the torso is ~0.5 m, subject's left at +z.
 *  - side view (hips overlap in the image): image x is the walking direction (times `facing`,
 *    so the skeleton always walks "forward" whichever way the person crosses the frame); the
 *    legs get their hip-width separation in depth.
 *  - front/back view (hips far apart in the image): image x is left/right, so it goes to z.
 *  In between (turning round) the two blend smoothly instead of snapping.
 */
export function liftToWorld(img: Lm[], aspect: number, facing: 1 | -1 = 1): Lm[] {
  const ux = (p: Lm) => p.x * aspect
  const hip = { x: (ux(img[23]) + ux(img[24])) / 2, y: (img[23].y + img[24].y) / 2 }
  const sh = { x: (ux(img[11]) + ux(img[12])) / 2, y: (img[11].y + img[12].y) / 2 }
  const torso = Math.max(1e-3, Math.hypot(sh.x - hip.x, sh.y - hip.y))
  const m = 0.5 / torso
  const hipWidth = Math.abs(ux(img[23]) - ux(img[24])) / torso // ~0.1 side view, ~0.5+ frontal
  const frontal = Math.min(1, Math.max(0, (hipWidth - 0.2) / 0.25))
  const lateralSign = Math.sign(img[23].x - img[24].x) || 1 // makes the left hip +z in a front/back view
  const leftIds = new Set([11, 13, 15, 23, 25, 27, 29, 31])
  const rightIds = new Set([12, 14, 16, 24, 26, 28, 30, 32])
  return img.map((p, i) => {
    const dx = (ux(p) - hip.x) * m
    const offset = leftIds.has(i) ? (i <= 16 ? 0.17 : 0.09) : rightIds.has(i) ? (i <= 16 ? -0.17 : -0.09) : 0
    return {
      x: facing * (1 - frontal) * dx,
      y: (p.y - hip.y) * m,
      z: frontal * lateralSign * dx + (1 - frontal) * offset,
      visibility: p.visibility,
    }
  })
}

/**
 * Lift a whole clip. Which way the person faces (toes ahead of heels) is decided with
 * hindsight and smoothed, so it only flips on a real turn, not on a noisy foot.
 */
export function liftClip(imgs: (Lm[] | null)[], aspect: number): (Lm[] | null)[] {
  const raw = imgs.map((p) => {
    if (!p) return NaN
    const d = (p[31].x + p[32].x - p[29].x - p[30].x) * aspect
    const torso = Math.hypot((p[11].x + p[12].x - p[23].x - p[24].x) * aspect, p[11].y + p[12].y - p[23].y - p[24].y) / 2
    return Math.abs(d) > 0.05 * torso ? Math.sign(d) : NaN
  })
  const half = 10
  const facing = raw.map((_, i) => {
    let s = 0
    for (let k = Math.max(0, i - half); k <= Math.min(raw.length - 1, i + half); k++) if (!Number.isNaN(raw[k])) s += raw[k]
    return s
  })
  // carry the last decided direction through undecided stretches (e.g. facing the camera)
  let cur: 1 | -1 = 1
  const firstDecided = facing.find((v) => v !== 0)
  if (firstDecided) cur = firstDecided > 0 ? 1 : -1
  return imgs.map((p, i) => {
    if (facing[i] !== 0) cur = facing[i] > 0 ? 1 : -1
    return p ? liftToWorld(p, aspect, cur) : null
  })
}
