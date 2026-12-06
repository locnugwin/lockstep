import { useEffect, useRef, useState, type RefObject } from 'react'
import type { Lm } from './cleanup'
import { drawPose } from './drawPose'
import { LandmarkSmoother, LiveSmoother } from './oneEuro'
import { SpikeGuard } from './spikeGuard'
import { usePoseEstimator, type PoseModel } from './usePoseLandmarker'

export interface LivePoseFrame {
  /** seconds (video media time) */
  t: number
  /** MediaPipe-33 layout, normalised image coords, smoothed */
  img: Lm[]
  /** metres, hip-centred, y down (lifted from 2-D for RTMPose) */
  world: Lm[]
}

export type LivePoseStatus =
  | { model: 'loading' }
  | { model: 'error'; error: string }
  | { model: 'ready'; label: string; fps: number; detected: boolean }

interface Options {
  /** run the model only while true (e.g. while the camera is live) */
  active: boolean
  model?: PoseModel
  /** every tracked frame, after spike-guarding and smoothing; called outside React rendering */
  onFrame?: (frame: LivePoseFrame | null) => void
}

/**
 * Runs a pose model (RTMPose-m by default) on every new frame of `videoRef` and draws the
 * skeleton onto `canvasRef`. The canvas is resized to the video's intrinsic resolution, so
 * give it the same CSS box and `object-fit` as the video to keep them aligned.
 *
 * Same live pipeline as the Tracking Lab: spike guard for thrown leg joints, then One Euro
 * smoothing (low jitter at rest, little lag on fast leg swing).
 */
export function useLivePose(
  videoRef: RefObject<HTMLVideoElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  { active, model = 'rtmpose', onFrame }: Options,
): LivePoseStatus {
  const estimator = usePoseEstimator(model)
  const [stats, setStats] = useState({ fps: 0, detected: false })
  const onFrameRef = useRef(onFrame)
  useEffect(() => {
    onFrameRef.current = onFrame
  }, [onFrame])

  useEffect(() => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!active || estimator.status !== 'ready' || !video || !canvas) return
    const ctx = canvas.getContext('2d')!
    const est = estimator.estimator
    est.reset()
    const imgSmoother = new LiveSmoother()
    const worldSmoother = new LandmarkSmoother(1.0, 2)
    const spikeGuard = new SpikeGuard()

    let stopped = false
    let handle = 0
    const useRVFC = 'requestVideoFrameCallback' in video
    const schedule = () => {
      if (stopped) return
      handle = useRVFC ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick)
    }

    let lastMediaTime = -1
    let lastTs = 0
    let fpsCount = 0
    let fpsSince = performance.now()
    let fps = 0
    let lastStats = 0

    async function tick() {
      if (stopped) return
      const W = video!.videoWidth
      const H = video!.videoHeight
      if (video!.readyState < 2 || W === 0 || video!.currentTime === lastMediaTime) {
        schedule()
        return
      }
      lastMediaTime = video!.currentTime
      if (canvas!.width !== W || canvas!.height !== H) {
        canvas!.width = W
        canvas!.height = H
      }

      // timestamps must strictly increase (MediaPipe VIDEO mode; ignored by RTMPose)
      lastTs = Math.max(performance.now(), lastTs + 1)
      let result: { img: Lm[]; world: Lm[] } | null = null
      try {
        result = await est.estimate(video!, lastTs)
      } catch (e) {
        console.warn('pose estimate failed', e)
      }
      if (stopped) return

      ctx.clearRect(0, 0, W, H)
      const t = lastMediaTime
      let frame: LivePoseFrame | null = null
      if (result) {
        const guarded = spikeGuard.apply(result.img, result.world, W / H, t)
        frame = { t, img: imgSmoother.apply(guarded.img, t), world: worldSmoother.apply(guarded.world, t) }
        drawPose(ctx, frame.img, W, H)
      }
      onFrameRef.current?.(frame)

      fpsCount++
      const now = performance.now()
      if (now - fpsSince > 500) {
        fps = (fpsCount * 1000) / (now - fpsSince)
        fpsCount = 0
        fpsSince = now
      }
      // throttle React updates to ~4 Hz
      if (now - lastStats > 250) {
        lastStats = now
        setStats({ fps, detected: !!frame })
      }
      schedule()
    }

    schedule()
    return () => {
      stopped = true
      if (useRVFC) video.cancelVideoFrameCallback(handle)
      else cancelAnimationFrame(handle)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      setStats({ fps: 0, detected: false })
    }
  }, [active, estimator, videoRef, canvasRef])

  if (estimator.status === 'loading') return { model: 'loading' }
  if (estimator.status === 'error') return { model: 'error', error: estimator.error }
  return { model: 'ready', label: estimator.estimator.label, ...stats }
}
