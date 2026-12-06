import * as ort from 'onnxruntime-web'
import type { Lm } from './cleanup'
import { appearanceHistogram, legAsymmetry } from './appearance'
import { NativePose, type PoseSession } from './nativePose'
import { MIN_SUBJECT_HEIGHT, type Candidate } from './subjectTrack'
import { clipTorso, imageTorso } from './scale'
import { fastSimccHead } from './onnxPatch'

/**
 * RTMPose (Halpe-26: body + heel/big-toe/small-toe), top-down. The networks run on the
 * native pose server when one is running on this machine (`npm run pose`, see nativePose.ts),
 * otherwise in the browser via onnxruntime-web: a YOLOX person detector finds the subject's box, RTMPose
 * estimates keypoints inside it. Pre/post-processing mirrors rtmlib exactly (the
 * configuration benchmarked on ProGait).
 *
 * Output is mapped into MediaPipe's 33-landmark layout so the rest of the app
 * (clean-up, tape markers, 3D replay) works unchanged.
 *
 * Backends, measured per stage in Chrome on an M4 Pro (ms per run):
 *
 *   | stage               | WebGPU | WASM ×7 | WebNN (flag only) |
 *   |---------------------|--------|---------|-------------------|
 *   | pose, 1 crop        | 6.6 *  | 16.5    | 17.7              |
 *   | pose, 2 crops batch | 8.3 *  | 73      | 33                |
 *   | detector YOLOX-tiny | 9      | 36      | 29                |
 *   | detector YOLOX-m    | 37     | 235     | 244               |
 *   (* with the SimCC head rewritten at load, see onnxPatch.ts; unpatched 16.4 / 17.8)
 *
 * So both models run on WebGPU, each falling back to WASM on its own. WebNN needs a Chrome
 * flag and, on macOS, ran no faster than WASM (it does not reach the Neural Engine), so it
 * is not used. Pre-processing (crop, resize, normalise) is under 1 ms per crop.
 */

ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`
// The WASM backend (used when there is no WebGPU, e.g. Firefox on Linux) is only usable
// multi-threaded, which needs a cross-origin-isolated page (see vite.config.ts). ort's own
// default caps at 4 threads; these models keep scaling to ~8.
const WASM_THREADS = globalThis.crossOriginIsolated ? Math.min(8, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1
ort.env.wasm.numThreads = WASM_THREADS

/**
 * Which pose model: the stock RTMPose-m, or our copy of it lightly fine-tuned on the ProGait
 * amputee gait videos (same network and file layout, only the weights nudged; held-out amputee:
 * knee 87.8 -> 97.3%, foot 86.8 -> 93.0% within 0.2 shin). Open any page with ?pose=ft to switch
 * to it, ?pose=orig to switch back; the choice is remembered (localStorage), and takes effect
 * as the page loads.
 */
const POSE_KEY = 'locstep.poseModel'
function fineTuned(): boolean {
  try {
    const asked = new URLSearchParams(location.search).get('pose')
    if (asked === 'ft' || asked === 'orig') {
      localStorage.setItem(POSE_KEY, asked)
      console.info(`Pose model: ${asked === 'ft' ? 'fine-tuned (ProGait)' : 'original'}`)
    }
    return localStorage.getItem(POSE_KEY) === 'ft'
  } catch {
    return false // no page (a worker): the original
  }
}

export const RTM_MODELS = {
  /** person detectors (NMS baked in); m is far better at separating a patient from a helper */
  det: {
    m: { url: '/models/yolox_m_humanart.onnx', size: 640 },
    tiny: { url: '/models/yolox_tiny_humanart.onnx', size: 416 },
  },
  pose: fineTuned() ? '/models/rtmpose-m_halpe26_progait-ft.onnx' : '/models/rtmpose-m_halpe26.onnx',
}
export type RtmDetector = keyof typeof RTM_MODELS.det

/**
 * Live tracking only needs the detector to (re)find the subject every `detEvery` frames: in
 * between, each frame's box follows the last pose. m costs 37 ms on WebGPU, so every 10th
 * frame overran the camera's 33 ms and dropped a frame; tiny costs 9 ms. The accurate
 * detector is still used for offline whole-clip analysis (setThorough), where a helper
 * walking next to the patient matters most.
 */
const LIVE_DETECTOR: RtmDetector = 'tiny'
const LIVE_DET_EVERY = 10

const DET_SCORE = 0.5
/**
 * Offline analysis runs the person detector every this many frames (boxes follow each
 * person's pose in between). Every 3rd frame is ~40% faster but measured worse on ProGait
 * (37 clips): knee 80.4 -> 77.5%, ankle 86.2 -> 83.7%, glitch frames 23 -> 134. So: every frame.
 */
const ALL_DET_EVERY = 1

/** box around a pose's confident keypoints (+10% each side), or null if the pose is junk */
function boxFromPose(kpts: [number, number][], scores: number[]): Box | null {
  const good = kpts.filter((_, i) => scores[i] > 0.3)
  if (good.length < 6) return null
  const xs = good.map((p) => p[0])
  const ys = good.map((p) => p[1])
  const x1 = Math.min(...xs)
  const x2 = Math.max(...xs)
  const y1 = Math.min(...ys)
  const y2 = Math.max(...ys)
  const padX = (x2 - x1) * 0.1
  const padY = (y2 - y1) * 0.1
  return [x1 - padX, y1 - padY, x2 + padX, y2 + padY]
}
const DET_NMS = 0.45
const POSE_W = 192
const POSE_H = 256
const SIMCC_SPLIT = 2
// rtmlib feeds OpenCV's BGR frames with these (RGB-ordered) constants; we reproduce that.
const MEAN = [123.675, 116.28, 103.53]
const STD = [58.395, 57.12, 57.375]

/** Halpe-26 index → MediaPipe-33 index */
export const HALPE_TO_MP: [number, number][] = [
  [0, 0], [1, 2], [2, 5], [3, 7], [4, 8],
  [5, 11], [6, 12], [7, 13], [8, 14], [9, 15], [10, 16],
  [11, 23], [12, 24], [13, 25], [14, 26], [15, 27], [16, 28],
  [24, 29], [25, 30], [20, 31], [21, 32],
]

type Box = [number, number, number, number] // x1 y1 x2 y2, pixels
type Ep = 'webgpu' | 'wasm'

interface PoseResult {
  kpts: [number, number][]
  scores: number[]
  /** where the crop sits in the frame, plus its RGBA pixels if asked for */
  crop: { px: Uint8ClampedArray | null; x0: number; y0: number; scaleX: number; scaleY: number }
}

/**
 * 2-D canvas for model inputs. CPU-backed (willReadFrequently): a GPU canvas would crop and
 * resize on the GPU and read back only the small input (0.4 vs 0.9 ms per pose crop), but
 * its resampling differs slightly and moved low-confidence keypoints by up to ~10 px on
 * ProGait clips. The CPU path is the one the ProGait numbers were measured with.
 */
function inputCanvas(w: number, h: number) {
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  return ctx
}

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
  input: Float32Array
}

function makeDetector(session: PoseSession, size: number): Detector {
  return { session, size, ctx: inputCanvas(size, size), input: new Float32Array(3 * size * size) }
}

/** One camera frame to estimate (see estimateMany). */
export interface Frame {
  source: CanvasImageSource
  W: number
  H: number
  /** which camera this frame is from (tracking state is kept per stream) */
  stream?: string
}

export interface Estimate {
  /** MediaPipe-33 layout, normalised image coords; visibility = model score (0..1) */
  img: Lm[]
  box: Box
}

/** running averages (ms) of each stage, for the UI / benchmarks */
export interface RtmTiming {
  /** detector: pre-processing + inference + decode, per run */
  det: number
  /** pose: crop pre-processing, per crop */
  posePrep: number
  /** pose: inference (whole batch) + SimCC decode */
  pose: number
  /** crops per pose run (2 with two cameras on WebGPU) */
  batch: number
}

const ema = (prev: number, v: number) => (prev ? prev + 0.1 * (v - prev) : v)

async function createSession(model: string | Uint8Array, ep: Ep) {
  const opts: ort.InferenceSession.SessionOptions = { executionProviders: [ep], graphOptimizationLevel: 'all' }
  return typeof model === 'string' ? ort.InferenceSession.create(model, opts) : ort.InferenceSession.create(model, opts)
}

/** first backend in `eps` the model loads on */
async function loadFirst<T>(eps: Ep[], load: (ep: Ep) => Promise<T>): Promise<{ ep: Ep; value: T }> {
  let err: unknown
  for (const ep of eps) {
    try {
      return { ep, value: await load(ep) }
    } catch (e) {
      err = e
      console.warn(`RTMPose: ${ep} unavailable, trying the next backend`, e)
    }
  }
  throw err
}

const epLabel = (ep: Ep) => (ep === 'webgpu' ? 'WebGPU' : `WASM ×${WASM_THREADS}`)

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
  /**
   * Several crops per pose run. On WebGPU a batch of 2 costs 8.3 ms vs 6.6 ms for one, so
   * two cameras are posed together; on WASM a batch costs more than separate runs, and the
   * native server's models are opened for one crop at a time.
   */
  private poseBatches: boolean
  readonly backend: string
  readonly timing: RtmTiming = { det: 0, posePrep: 0, pose: 0, batch: 0 }
  private poseCtx = inputCanvas(POSE_W, POSE_H)
  private poseInput = new Float32Array(0)
  /** per-stream tracking state (one per camera, so two live cameras can share the models) */
  private tracks = new Map<string, { lastBox: Box | null; framesSinceDet: number }>()
  /** run the detector at least every N frames (in between, follow the last pose's box) */
  detEvery = LIVE_DET_EVERY
  /**
   * Offline analysis (estimateAll): run the detector every N frames and, in between, pose
   * each person in a box around their previous pose (see ALL_DET_EVERY).
   */
  private allTrack = { boxes: [] as Box[], framesSinceDet: Infinity }
  /** the last inference started, so release() never frees a session mid-run */
  private running: Promise<unknown> = Promise.resolve()
  private released = false

  private constructor(
    liveDet: Detector,
    pose: PoseSession,
    poseBatches: boolean,
    backend: string,
    loadThoroughDet: (() => Promise<Detector>) | null,
    native: NativePose | null = null,
  ) {
    this.liveDet = liveDet
    this.det = liveDet
    this.pose = pose
    this.poseBatches = poseBatches
    this.backend = backend
    this.loadThoroughDet = loadThoroughDet
    this.native = native
  }

  /** @param detector the accurate detector, for offline analysis (live tracking uses LIVE_DETECTOR) */
  static async create(detector: RtmDetector = 'm', onProgress?: (msg: string) => void): Promise<RtmPose> {
    const detModel = RTM_MODELS.det[detector]
    // The models are not in git. A missing file comes back from the dev server as the app's
    // index.html (HTTP 200), which onnxruntime reports as a cryptic parse error: check first.
    for (const url of [detModel.url, RTM_MODELS.det[LIVE_DETECTOR].url, RTM_MODELS.pose]) {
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
        const [det, pose] = await Promise.all([loadDet(LIVE_DETECTOR), native.open(fileName(RTM_MODELS.pose), [1, 3, POSE_H, POSE_W])])
        const thorough = LIVE_DETECTOR === detector ? null : () => loadDet(detector)
        return new RtmPose(det, pose, false, `native ${native.device}`, thorough, native)
      } catch (e) {
        console.warn('Native pose server unusable, running in the browser instead:', e)
        native.close()
      }
    }
    const eps: Ep[] = 'gpu' in navigator ? ['webgpu', 'wasm'] : ['wasm']
    onProgress?.(`Loading RTMPose (${epLabel(eps[0])})…`)

    const loadPose = async (ep: Ep) => {
      if (ep !== 'webgpu') return inBrowser(await createSession(RTM_MODELS.pose, ep))
      const bytes = new Uint8Array(await (await fetch(RTM_MODELS.pose)).arrayBuffer())
      return inBrowser(await createSession(fastSimccHead(bytes, POSE_H / 32, POSE_W / 32) ?? bytes, ep))
    }
    const loadDet = async (d: RtmDetector, ep: Ep): Promise<Detector> => {
      const { url, size } = RTM_MODELS.det[d]
      return makeDetector(inBrowser(await createSession(url, ep)), size)
    }
    const [det, pose] = await Promise.all([
      loadFirst(eps, (ep) => loadDet(LIVE_DETECTOR, ep)),
      loadFirst(eps, loadPose),
    ])
    const backend =
      det.ep === pose.ep ? epLabel(pose.ep) : `pose ${epLabel(pose.ep)}, detector ${epLabel(det.ep)}`
    const thorough = LIVE_DETECTOR === detector ? null : () => loadDet(detector, det.ep)
    return new RtmPose(det.value, pose.value, pose.ep === 'webgpu', backend, thorough)
  }

  reset() {
    this.tracks.clear()
    this.allTrack = { boxes: [], framesSinceDet: Infinity }
  }

  private trackState(stream: string) {
    let st = this.tracks.get(stream)
    if (!st) this.tracks.set(stream, (st = { lastBox: null, framesSinceDet: Infinity }))
    return st
  }

  /** Offline analysis: run the (accurate) detector on every frame instead of following the last pose. */
  async setThorough(on: boolean) {
    this.detEvery = on ? 1 : LIVE_DET_EVERY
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
  async estimate(source: CanvasImageSource, W: number, H: number, stream = 'main'): Promise<Estimate | null> {
    return (await this.estimateMany([{ source, W, H, stream }]))[0] ?? null
  }

  /**
   * Several cameras' current frames at once (one per stream): their poses are estimated in
   * one batched model run where the backend makes that cheaper (WebGPU).
   */
  estimateMany(frames: Frame[]): Promise<(Estimate | null)[]> {
    if (this.released) return Promise.resolve(frames.map(() => null))
    return this.track(this.estimateManyImpl(frames))
  }

  private async estimateManyImpl(frames: Frame[]): Promise<(Estimate | null)[]> {
    // dev hook for benchmarks: the stage timings of the instance that is tracking
    if (import.meta.env.DEV) (globalThis as { __rtmTiming?: RtmTiming }).__rtmTiming = this.timing
    const states = frames.map((f) => this.trackState(f.stream ?? 'main'))
    // 1. person box per stream: detector every few frames (or when lost), else follow the last
    //    pose. Streams that are merely due (still have a box) take turns, at most one detector
    //    run per call, so two cameras never both pay for it on the same frame.
    let dueOne = false
    const since = (i: number) => Math.min(states[i].framesSinceDet, 1e9)
    const order = states.map((_, i) => i).sort((a, b) => since(b) - since(a))
    const boxes: (Box | null)[] = frames.map(() => null)
    for (const i of order) {
      const st = states[i]
      const due = st.framesSinceDet >= this.detEvery
      if (!st.lastBox || (due && !dueOne)) {
        if (st.lastBox) dueOne = true
        const { source, W, H } = frames[i]
        boxes[i] = this.pickSubject(await this.detect(source, W, H), st.lastBox)
        st.framesSinceDet = 0
        if (!boxes[i]) st.lastBox = null
      } else {
        boxes[i] = st.lastBox
        st.framesSinceDet++
      }
    }

    // 2. pose inside each (padded, aspect-fixed) box
    const jobs = frames.flatMap((f, i) => (boxes[i] ? [{ ...f, box: boxes[i]!, i }] : []))
    const poses = await this.runPoses(jobs)
    const out: (Estimate | null)[] = frames.map(() => null)
    jobs.forEach((j, k) => {
      const { kpts, scores } = poses[k]
      out[j.i] = { img: toMp(kpts, scores, j.W, j.H), box: j.box }
      // 3. next frame's box from this pose (confident keypoints), unless the pose is junk
      states[j.i].lastBox = boxFromPose(kpts, scores)
    })
    return out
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
    const tr = this.allTrack
    let boxes: Box[]
    if (tr.boxes.length === 0 || tr.framesSinceDet >= ALL_DET_EVERY - 1) {
      // people far in the background can't be the gait subject (see MIN_SUBJECT_HEIGHT): skip them
      boxes = (await this.detect(source, W, H)).filter((b) => (b[3] - b[1]) / H >= MIN_SUBJECT_HEIGHT).slice(0, max)
      tr.framesSinceDet = 0
    } else {
      boxes = tr.boxes
      tr.framesSinceDet++
    }
    tr.boxes = []
    const out: Candidate[] = []
    // all people in one batched run (where batching pays, see poseBatches)
    const poses = await this.runPoses(boxes.map((box) => ({ source, box })), true)
    boxes.forEach((box, k) => {
      const { kpts, scores, crop } = poses[k]
      const img = toMp(kpts, scores, W, H)
      const next = boxFromPose(kpts, scores)
      if (next && (next[3] - next[1]) / H >= MIN_SUBJECT_HEIGHT) tr.boxes.push(next)
      // colour histogram from the crop the pose model just saw (full-resolution pixels)
      const px = crop.px!
      const rgb = (x: number, y: number): [number, number, number] | null => {
        if (x < 0 || y < 0 || x >= W || y >= H) return null
        const u = Math.floor((x - crop.x0) * crop.scaleX)
        const v = Math.floor((y - crop.y0) * crop.scaleY)
        if (u < 0 || v < 0 || u >= POSE_W || v >= POSE_H) return null
        const o = (v * POSE_W + u) * 4
        return [px[o], px[o + 1], px[o + 2]]
      }
      const pts = img.map((p) => ({ x: p.x * W, y: p.y * H }))
      const app = appearanceHistogram(pts, box[3] - box[1], rgb)
      const asym = legAsymmetry(pts, box[3] - box[1], rgb)
      out.push({ img, box: [box[0] / W, box[1] / H, box[2] / W, box[3] / H], app, asym })
    })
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
    const t0 = performance.now()
    const { session, size: DET_SIZE, ctx, input } = this.det
    const ratio = Math.min(DET_SIZE / H, DET_SIZE / W)
    ctx.fillStyle = 'rgb(114,114,114)'
    ctx.fillRect(0, 0, DET_SIZE, DET_SIZE)
    ctx.drawImage(source, 0, 0, Math.floor(W * ratio), Math.floor(H * ratio))
    const px = ctx.getImageData(0, 0, DET_SIZE, DET_SIZE).data
    const n = DET_SIZE * DET_SIZE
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
      this.timing.det = ema(this.timing.det, performance.now() - t0)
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
    this.timing.det = ema(this.timing.det, performance.now() - t0)
    return nms(boxes, scores, DET_NMS)
  }

  /**
   * Pose for each (source, box): batched into one model run when the backend profits from it.
   * @param keepPixels keep each crop's RGBA pixels (offline appearance matching)
   */
  private async runPoses(jobs: { source: CanvasImageSource; box: Box }[], keepPixels = false): Promise<PoseResult[]> {
    if (jobs.length === 0) return []
    if (jobs.length > 1 && !this.poseBatches) {
      const out: PoseResult[] = []
      for (const j of jobs) out.push(...(await this.runPoses([j], keepPixels)))
      return out
    }
    const t0 = performance.now()
    const B = jobs.length
    const n = POSE_W * POSE_H
    if (this.poseInput.length !== 3 * n * B) this.poseInput = new Float32Array(3 * n * B)
    const input = this.poseInput
    const crops = jobs.map(({ source, box }, b) => {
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
      const o = b * 3 * n
      for (let i = 0; i < n; i++) {
        // channel order B, G, R (as rtmlib), normalised with MEAN/STD in index order
        input[o + i] = (px[i * 4 + 2] - MEAN[0]) / STD[0]
        input[o + n + i] = (px[i * 4 + 1] - MEAN[1]) / STD[1]
        input[o + 2 * n + i] = (px[i * 4] - MEAN[2]) / STD[2]
      }
      return { px: keepPixels ? px : null, cx, cy, sw, sh }
    })
    const t1 = performance.now()
    const feeds = { [this.pose.inputNames[0]]: new ort.Tensor('float32', input, [B, 3, POSE_H, POSE_W]) }
    const res = await this.pose.run(feeds)
    const sx = res[this.pose.outputNames[0]]
    const sy = res[this.pose.outputNames[1]]
    const K = sx.dims[1]
    const Wx = sx.dims[2]
    const Wy = sy.dims[2]
    const dx = sx.data as Float32Array
    const dy = sy.data as Float32Array
    const out = crops.map(({ px, cx, cy, sw, sh }, b): PoseResult => {
      const kpts: [number, number][] = []
      const scores: number[] = []
      for (let k = 0; k < K; k++) {
        const ox = (b * K + k) * Wx
        const oy = (b * K + k) * Wy
        let bx = 0
        let mx = -Infinity
        for (let i = 0; i < Wx; i++) {
          if (dx[ox + i] > mx) {
            mx = dx[ox + i]
            bx = i
          }
        }
        let by = 0
        let my = -Infinity
        for (let i = 0; i < Wy; i++) {
          if (dy[oy + i] > my) {
            my = dy[oy + i]
            by = i
          }
        }
        const u = bx / SIMCC_SPLIT
        const v = by / SIMCC_SPLIT
        kpts.push([(u / POSE_W) * sw + cx - sw / 2, (v / POSE_H) * sh + cy - sh / 2])
        scores.push((mx + my) / 2)
      }
      return { kpts, scores, crop: { px, x0: cx - sw / 2, y0: cy - sh / 2, scaleX: POSE_W / sw, scaleY: POSE_H / sh } }
    })
    const t = this.timing
    t.posePrep = ema(t.posePrep, (t1 - t0) / B)
    t.pose = ema(t.pose, performance.now() - t1)
    t.batch = ema(t.batch, B)
    return out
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
export function liftToWorld(img: Lm[], aspect: number, facing: 1 | -1 = 1, torsoLen?: number): Lm[] {
  const ux = (p: Lm) => p.x * aspect
  const hip = { x: (ux(img[23]) + ux(img[24])) / 2, y: (img[23].y + img[24].y) / 2 }
  const torso = torsoLen ?? imageTorso(img, aspect)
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
  const torso = clipTorso(imgs, aspect)
  return imgs.map((p, i) => {
    if (facing[i] !== 0) cur = facing[i] > 0 ? 1 : -1
    return p ? liftToWorld(p, aspect, cur, torso[i]) : null
  })
}
