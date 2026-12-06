import type { Lm, RawFrame } from './cleanup'
import { selectSubject, type Candidate } from './subjectTrack'
import type { PoseEstimator } from './usePoseLandmarker'

export interface AnalyzeOptions {
  /** analysis rate; frames are sampled at exactly 1/fps intervals */
  fps: number
  /** only the first this many seconds of the clip (default: all of it) */
  maxSeconds?: number
  /** must be greater than any timestamp previously given to this estimator (ms) */
  startTimestampMs: number
  signal?: AbortSignal
  onProgress?: (done: number, total: number, frame: RawFrame | null) => void
  /** optional per-frame hook (e.g. tape markers) that may adjust landmarks before storing */
  refine?: (video: HTMLVideoElement, img: Lm[], world: Lm[], t: number) => { img: Lm[]; world: Lm[] }
}

const seek = (video: HTMLVideoElement, t: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      video.removeEventListener('seeked', done)
      resolve()
    }
    video.addEventListener('seeked', done)
    video.currentTime = t
  })

/**
 * Browser-recorded WebM (MediaRecorder) has no duration in its header (video.duration is
 * Infinity) until the player has seen the end: seek far past the end once to find it.
 */
export async function ensureDuration(video: HTMLVideoElement) {
  if (video.readyState < 1) await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }))
  if (Number.isFinite(video.duration)) return
  await new Promise<void>((resolve) => {
    const done = () => {
      if (!Number.isFinite(video.duration)) return
      video.removeEventListener('durationchange', done)
      video.removeEventListener('seeked', done)
      resolve()
    }
    video.addEventListener('durationchange', done)
    video.addEventListener('seeked', done)
    video.currentTime = 1e7
  })
  await seek(video, 0)
}

const breathe = () => new Promise((r) => setTimeout(r, 0))

/**
 * Step through every frame of a clip (paused, seeking) and run the pose model on each.
 * Unlike real-time playback, no frames are dropped no matter how slow the model is.
 *
 * If the estimator can return every person in a frame, the subject is chosen afterwards
 * with hindsight over the whole clip (see selectSubject) instead of frame by frame.
 */
export async function analyzeVideo(
  video: HTMLVideoElement,
  estimator: PoseEstimator,
  opts: AnalyzeOptions,
): Promise<{ frames: RawFrame[]; lastTimestampMs: number }> {
  video.pause()
  await ensureDuration(video)
  estimator.reset()
  await estimator.setThorough?.(true)
  try {
    // per-frame marker refinement is stateful and needs the live frame: keep the single-person path
    if (estimator.candidates && estimator.toWorld && !opts.refine) return await runMulti(video, estimator, opts)
    return await runSingle(video, estimator, opts)
  } finally {
    await estimator.setThorough?.(false)
    estimator.reset()
  }
}

/** frames to analyse: the whole clip, or its first `maxSeconds` */
const frameCount = (video: HTMLVideoElement, opts: AnalyzeOptions) => Math.max(1, Math.floor(Math.min(video.duration, opts.maxSeconds ?? Infinity) * opts.fps))

async function runSingle(video: HTMLVideoElement, estimator: PoseEstimator, opts: AnalyzeOptions) {
  const total = frameCount(video, opts)
  const frames: RawFrame[] = []
  let ts = opts.startTimestampMs
  for (let i = 0; i < total; i++) {
    if (opts.signal?.aborted) break
    const t = i / opts.fps
    await seek(video, t)
    ts = Math.max(ts + 1, opts.startTimestampMs + t * 1000)
    const res = await estimator.estimate(video, ts)
    let frame: RawFrame = { t, img: null, world: null }
    if (res) {
      let { img, world } = res
      if (opts.refine) ({ img, world } = opts.refine(video, img, world, t))
      frame = { t, img, world }
    }
    frames.push(frame)
    opts.onProgress?.(i + 1, total, frame)
    if (i % 4 === 3) await breathe() // let the UI breathe
  }
  return { frames, lastTimestampMs: ts }
}

async function runMulti(video: HTMLVideoElement, estimator: PoseEstimator, opts: AnalyzeOptions) {
  const total = frameCount(video, opts)
  const cands: Candidate[][] = []
  for (let i = 0; i < total; i++) {
    if (opts.signal?.aborted) break
    await seek(video, i / opts.fps)
    cands.push(await estimator.candidates!(video))
    opts.onProgress?.(i + 1, total, null)
    if (i % 4 === 3) await breathe()
  }
  const aspect = video.videoWidth / video.videoHeight
  const pick = selectSubject(cands, aspect)
  const frames: RawFrame[] = pick.map((j, i) => {
    const t = i / opts.fps
    if (j < 0) return { t, img: null, world: null }
    const img = cands[i][j].img
    return { t, img, world: estimator.toWorld!(img, aspect) }
  })
  return { frames, lastTimestampMs: opts.startTimestampMs + video.duration * 1000 }
}
