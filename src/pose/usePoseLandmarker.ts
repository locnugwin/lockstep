import { useEffect, useState } from 'react'
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'
import type { Lm } from './cleanup'
import { RtmPose, liftToWorld } from './rtmpose'
import { SubjectSelector } from './subject'
import type { Candidate } from './subjectTrack'

/**
 * Pose models behind one interface.
 *  - rtmpose: RTMPose-m Halpe-26 + YOLOX person detector (onnxruntime-web). Best on the
 *    ProGait amputee benchmark (ankle 81% vs 55% for MediaPipe Heavy), 2-D only.
 *  - heavy/full/lite: MediaPipe Pose Landmarker (has metric 3-D world landmarks).
 */
export type PoseModel = 'rtmpose' | 'heavy' | 'full' | 'lite'

/** something a pose model can read one frame from */
export type FrameSource = HTMLVideoElement | HTMLCanvasElement

/** pixel size of a frame source */
export const frameSize = (src: FrameSource) =>
  src instanceof HTMLVideoElement ? { W: src.videoWidth, H: src.videoHeight } : { W: src.width, H: src.height }

export interface PoseEstimator {
  label: string
  /** one frame; timestamps must increase (MediaPipe VIDEO mode) */
  /**
   * @param video a playing video, or a canvas holding one frame of it (live tracking copies
   *              each frame first so the overlay can be drawn on exactly the analysed frame)
   */
  estimate(video: FrameSource, tsMs: number, stream?: string): Promise<{ img: Lm[]; world: Lm[] } | null>
  reset(): void
  close(): void
  /** offline analysis: trade speed for accuracy (e.g. run the person detector every frame) */
  setThorough?(on: boolean): void | Promise<void>
  /**
   * Offline analysis: every person in the frame (the subject is chosen later, over the
   * whole clip, by selectSubject). `toWorld` gives the matching world landmarks.
   */
  candidates?(video: HTMLVideoElement): Promise<Candidate[]>
  toWorld?(img: Lm[], aspect: number): Lm[]
  /** can track several cameras at once (estimate's `stream` argument) */
  multiStream?: boolean
  /**
   * Several cameras' current frames in one call (one per stream), cheaper than one estimate()
   * each where the model can batch them (RTMPose on WebGPU).
   */
  estimateMany?(frames: { video: FrameSource; stream: string }[]): Promise<({ img: Lm[]; world: Lm[] } | null)[]>
}

// WASM version must match the installed @mediapipe/tasks-vision package.
export const WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm'
const modelUrl = (m: string) =>
  `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${m}/float16/latest/pose_landmarker_${m}.task`

const toLm = (p: { x: number; y: number; z: number; visibility?: number }): Lm => ({
  x: p.x,
  y: p.y,
  z: p.z,
  visibility: p.visibility ?? 1,
})

async function createMediaPipe(model: 'heavy' | 'full' | 'lite'): Promise<PoseEstimator> {
  const fileset = await FilesetResolver.forVisionTasks(WASM_URL)
  const make = (delegate: 'GPU' | 'CPU') =>
    PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: modelUrl(model), delegate },
      runningMode: 'VIDEO',
      // numPoses 2 was benchmarked on ProGait: worse (overlapping people still share one
      // detector box), so track a single person.
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    })
  let delegate: 'GPU' | 'CPU' = 'GPU'
  let lm: PoseLandmarker
  try {
    lm = await make('GPU')
  } catch {
    delegate = 'CPU'
    lm = await make('CPU')
  }
  const subject = new SubjectSelector()
  return {
    label: `MediaPipe ${model} · ${delegate}`,
    async estimate(video, tsMs) {
      const res = lm.detectForVideo(video, tsMs)
      const who = subject.pick(res.landmarks)
      if (who < 0) return null
      return { img: res.landmarks[who].map(toLm), world: res.worldLandmarks[who].map(toLm) }
    },
    reset: () => subject.reset(),
    close: () => lm.close(),
  }
}

async function createRtm(): Promise<PoseEstimator> {
  const rtm = await RtmPose.create()
  return {
    label: `RTMPose-m · ${rtm.backend}`,
    multiStream: true,
    async estimate(video, _ts, stream) {
      const { W, H } = frameSize(video)
      const r = await rtm.estimate(video, W, H, stream)
      if (!r) return null
      return { img: r.img, world: liftToWorld(r.img, W / H) }
    },
    async estimateMany(frames) {
      const sized = frames.map(({ video, stream }) => ({ source: video, stream, ...frameSize(video) }))
      const rs = await rtm.estimateMany(sized)
      return rs.map((r, i) => (r ? { img: r.img, world: liftToWorld(r.img, sized[i].W / sized[i].H) } : null))
    },
    reset: () => rtm.reset(),
    close: () => void rtm.release(),
    setThorough: (on) => rtm.setThorough(on),
    candidates: (video) => rtm.estimateAll(video, video.videoWidth, video.videoHeight),
    toWorld: liftToWorld,
  }
}

type State =
  | { status: 'loading' }
  | { status: 'ready'; estimator: PoseEstimator; model: PoseModel }
  | { status: 'error'; error: string; model: PoseModel }

export function usePoseEstimator(model: PoseModel): State {
  const [state, setState] = useState<State>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    let instance: PoseEstimator | null = null
    ;(async () => {
      try {
        if (model === 'rtmpose') {
          try {
            instance = await createRtm()
          } catch (e) {
            // Keep the app usable (e.g. models not downloaded, or no WebGPU/WASM support):
            // fall back to MediaPipe Heavy and say why.
            console.warn('RTMPose unavailable, falling back to MediaPipe:', e)
            const mp = await createMediaPipe('heavy')
            const why = e instanceof Error ? e.message : String(e)
            instance = { ...mp, label: `${mp.label} (RTMPose unavailable: ${why})` }
          }
        } else instance = await createMediaPipe(model)
        if (cancelled) {
          instance.close()
          return
        }
        setState({ status: 'ready', estimator: instance, model })
      } catch (e) {
        if (!cancelled) setState({ status: 'error', error: e instanceof Error ? e.message : String(e), model })
      }
    })()
    return () => {
      cancelled = true
      instance?.close()
    }
  }, [model])

  // While a newly selected model loads, report loading rather than the previous one.
  if (state.status !== 'loading' && state.model !== model) return { status: 'loading' }
  return state
}
