import { useCallback, useEffect, useRef, useState } from 'react'
import { cleanupClip, type Lm, type RawFrame } from '@/pose/cleanup'
import { drawPose } from '@/pose/drawPose'
import type { Recording, Side } from '@/pose/landmarks'
import { LandmarkSmoother } from '@/pose/oneEuro'
import { SpikeGuard } from '@/pose/spikeGuard'
import { fusedRecording, resampleFrames, type ViewTrack } from '@/pose/twoView'
import { usePoseEstimator } from '@/pose/usePoseLandmarker'

const VIEWS = ['side', 'front'] as const
type View = (typeof VIEWS)[number]
type AboveKnee = 'none' | Side
const FPS = 30
const MAX_RECORD_SECONDS = 120
/** frames whose knees/ankles are this unsure are dropped (walking in/out of frame) */
const MIN_LEG_VIS = 0.35

interface Props {
  onRecording: (rec: Recording) => void
}

const toLm = (p: { x: number; y: number; z: number; visibility?: number }): Lm => ({
  x: p.x,
  y: p.y,
  z: p.z,
  visibility: p.visibility ?? 1,
})

/**
 * Two live cameras at once (e.g. a phone for the side view and the laptop webcam for the
 * front view) → true 3-D. Both feeds are tracked on the same clock, so unlike uploaded clips
 * no syncing is needed: the recording is fused frame by frame.
 *
 * On a Mac an iPhone shows up as a camera via Continuity Camera; Android phones need a
 * webcam app (Camo, DroidCam, Iriun).
 */
export default function LiveTwoCam({ onRecording }: Props) {
  const model = usePoseEstimator('rtmpose')
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [pick, setPick] = useState<Record<View, string>>({ side: '', front: '' })
  const [streams, setStreams] = useState<Record<View, MediaStream> | null>(null)
  const [aboveKnee, setAboveKnee] = useState<AboveKnee>('none')
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stats, setStats] = useState<{ fps: number; seen: Record<View, boolean>; recSec: number } | null>(null)
  const sideVideo = useRef<HTMLVideoElement>(null)
  const frontVideo = useRef<HTMLVideoElement>(null)
  const sideCanvas = useRef<HTMLCanvasElement>(null)
  const frontCanvas = useRef<HTMLCanvasElement>(null)
  const loop = useRef({
    recording: false,
    start: 0,
    knee: undefined as Side | undefined,
    frames: { side: [] as RawFrame[], front: [] as RawFrame[] },
    aspect: { side: 16 / 9, front: 16 / 9 },
    guards: { side: new SpikeGuard(), front: new SpikeGuard() },
    smooth: { side: new LandmarkSmoother(1.0, 8), front: new LandmarkSmoother(1.0, 8) },
  })

  const findCameras = async () => {
    setError(null)
    try {
      // camera names are only visible after permission is granted once
      const probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
      probe.getTracks().forEach((t) => t.stop())
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput')
      setCameras(cams)
      // usually the built-in webcam is listed first: use it for the front, the other for the side
      setPick({ side: cams[1]?.deviceId ?? cams[0]?.deviceId ?? '', front: cams[0]?.deviceId ?? '' })
      if (cams.length < 2)
        setError(
          'Only one camera found. Connect the phone as a webcam (iPhone: Continuity Camera; Android: Camo / DroidCam), then search again.',
        )
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const start = async () => {
    setError(null)
    if (!pick.side || !pick.front || pick.side === pick.front) {
      setError('Pick two different cameras.')
      return
    }
    const open = (deviceId: string) =>
      navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      })
    try {
      const side = await open(pick.side)
      let front: MediaStream
      try {
        front = await open(pick.front)
      } catch (e) {
        side.getTracks().forEach((t) => t.stop())
        throw e
      }
      setStreams({ side, front })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  // release the cameras when they are replaced, stopped, or the panel unmounts
  useEffect(
    () => () => {
      if (streams) for (const v of VIEWS) streams[v].getTracks().forEach((t) => t.stop())
    },
    [streams],
  )

  const finishRecording = useCallback(() => {
    const L = loop.current
    if (!L.recording) return
    L.recording = false
    setRecording(false)
    const duration = performance.now() / 1000 - L.start
    const tracks = {} as Record<View, ViewTrack>
    for (const v of VIEWS) {
      // both cameras share one clock: put them on the same 30 fps timeline
      const grid = resampleFrames(L.frames[v], FPS, duration).map((f) => {
        if (!f.img) return f
        const legVis = [25, 26, 27, 28].reduce((s, i) => s + f.img![i].visibility, 0) / 4
        return legVis < MIN_LEG_VIS ? { t: f.t, img: null, world: null } : f
      })
      const { frames } = cleanupClip(grid, L.aspect[v], {
        labelTrust: 0.3,
        limb: L.knee && { side: L.knee, level: 'transfemoral' },
      })
      tracks[v] = { frames: frames as RawFrame[], fps: FPS, aspect: L.aspect[v] }
      L.frames[v] = []
    }
    const rec = fusedRecording(tracks.side, tracks.front, 0, L.knee)
    if (import.meta.env.DEV)
      (window as unknown as { __locstepLiveTwoCam?: unknown }).__locstepLiveTwoCam = {
        duration,
        frames: rec?.frames.length ?? 0,
      }
    if (rec) onRecording(rec)
    else setError('Not enough frames with your legs visible in both cameras. Check both views show you, then record again.')
  }, [onRecording])

  // ---------- detection loop: both cameras each tick ----------
  useEffect(() => {
    if (!streams || model.status !== 'ready') return
    const est = model.estimator
    const L = loop.current
    const videos = { side: sideVideo.current!, front: frontVideo.current! }
    const canvases = { side: sideCanvas.current!, front: frontCanvas.current! }
    for (const v of VIEWS) {
      videos[v].srcObject = streams[v]
      videos[v].play().catch(() => {})
      L.guards[v].reset()
      L.smooth[v].reset()
    }
    est.reset?.()
    let stopped = false
    let raf = 0
    let ticks = 0
    let since = performance.now()
    let fps = 0
    let lastUi = 0
    const seen = { side: false, front: false }

    const tick = async () => {
      if (stopped) return
      for (const v of VIEWS) {
        const video = videos[v]
        const canvas = canvases[v]
        if (video.readyState < 2 || !video.videoWidth) {
          seen[v] = false
          continue
        }
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          canvas.width = video.videoWidth
          canvas.height = video.videoHeight
        }
        const tCap = performance.now() / 1000
        const r = await est.estimate(video, tCap * 1000, v)
        if (stopped) return
        const ctx = canvas.getContext('2d')!
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        seen[v] = !!r
        if (!r) continue
        const aspect = video.videoWidth / video.videoHeight
        L.aspect[v] = aspect
        const g = L.guards[v].apply(r.img, r.world, aspect)
        drawPose(ctx, L.smooth[v].apply(g.img, tCap), canvas.width, canvas.height)
        if (L.recording) L.frames[v].push({ t: tCap - L.start, img: g.img.map(toLm), world: g.world.map(toLm) })
      }
      ticks++
      const now = performance.now()
      if (now - since > 500) {
        fps = (ticks * 1000) / (now - since)
        ticks = 0
        since = now
      }
      const recSec = L.recording ? now / 1000 - L.start : 0
      if (now - lastUi > 250) {
        lastUi = now
        setStats({ fps, seen: { ...seen }, recSec })
      }
      if (L.recording && recSec > MAX_RECORD_SECONDS) finishRecording()
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      stopped = true
      cancelAnimationFrame(raf)
      for (const v of VIEWS) {
        videos[v].srcObject = null
        canvases[v].getContext('2d')?.clearRect(0, 0, canvases[v].width, canvases[v].height)
      }
      setStats(null)
    }
  }, [streams, model, finishRecording])

  const startRecording = () => {
    const L = loop.current
    L.frames = { side: [], front: [] }
    L.knee = aboveKnee === 'none' ? undefined : aboveKnee
    L.start = performance.now() / 1000
    L.recording = true
    setError(null)
    setRecording(true)
  }

  const stopCameras = () => {
    finishRecording()
    setStreams(null)
  }

  const multiOk = model.status !== 'ready' || model.estimator.multiStream
  const live = !!streams

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-white/10 bg-white/[0.02] p-4">
      <p className="text-sm text-white/60">
        Put one camera to the <b className="text-white/80">side</b> of the walkway (you walk across its view) and the
        other <b className="text-white/80">in front</b> (you walk toward it), roughly at right angles, legs fully in
        view of both. Both feeds are tracked together, so the 3D replay is fused frame by frame.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-ghost" onClick={findCameras} disabled={live}>
          {cameras.length ? 'Search cameras again' : 'Find cameras'}
        </button>
        {cameras.length > 0 &&
          VIEWS.map((v) => (
            <label key={v} className="flex items-center gap-1 text-sm text-white/60">
              {v}
              <select
                className="btn btn-ghost max-w-56"
                value={pick[v]}
                disabled={live}
                aria-label={`${v} camera`}
                onChange={(e) => setPick((p) => ({ ...p, [v]: e.target.value }))}
              >
                {cameras.map((c, i) => (
                  <option key={c.deviceId} value={c.deviceId}>
                    {c.label || `Camera ${i + 1}`}
                  </option>
                ))}
              </select>
            </label>
          ))}
        {cameras.length > 1 && (
          <button
            className="btn btn-ghost"
            disabled={live}
            onClick={() => setPick((p) => ({ side: p.front, front: p.side }))}
            title="Swap which camera is side and which is front"
          >
            ⇄ Swap
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {!live ? (
          <button
            className="btn btn-primary"
            onClick={start}
            disabled={cameras.length < 2 || model.status !== 'ready' || !multiOk}
          >
            {model.status === 'loading' ? 'Loading model…' : 'Start both cameras'}
          </button>
        ) : (
          <>
            {recording ? (
              <button className="btn btn-danger" onClick={finishRecording}>
                ■ Stop ({(stats?.recSec ?? 0).toFixed(1)}s)
              </button>
            ) : (
              <button className="btn btn-primary" onClick={startRecording}>
                ● Record 3D
              </button>
            )}
            <button className="btn btn-ghost" onClick={stopCameras}>
              Stop cameras
            </button>
          </>
        )}
        <select
          className="btn btn-ghost"
          value={aboveKnee}
          onChange={(e) => setAboveKnee(e.target.value as AboveKnee)}
          disabled={recording}
          title="Above-knee prosthesis: track its mechanical knee joint"
        >
          <option value="none">Above-knee prosthesis: none</option>
          <option value="left">Above-knee prosthesis: left</option>
          <option value="right">Above-knee prosthesis: right</option>
        </select>
        {stats && (
          <span className="ml-auto text-xs text-white/50">
            {stats.fps.toFixed(0)} fps ·{' '}
            {VIEWS.map((v) => (
              <span key={v} className={stats.seen[v] ? 'text-emerald-400' : 'text-amber-400'}>
                {v} {stats.seen[v] ? '✓' : '✗'}{' '}
              </span>
            ))}
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        {VIEWS.map((v) => (
          <div key={v} className="relative aspect-video overflow-hidden rounded-lg border border-white/10 bg-black">
            <video
              ref={v === 'side' ? sideVideo : frontVideo}
              muted
              playsInline
              className="absolute inset-0 h-full w-full object-contain"
            />
            <canvas
              ref={v === 'side' ? sideCanvas : frontCanvas}
              className="pointer-events-none absolute inset-0 h-full w-full object-contain"
            />
            <span className="absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-xs text-white/70">
              {v} view
            </span>
          </div>
        ))}
      </div>

      {!multiOk && (
        <p className="text-sm text-amber-400">
          Two cameras need the RTMPose model, which didn't load (run "npm run models").
        </p>
      )}
      {model.status === 'error' && <p className="text-sm text-red-400">Model error: {model.error}</p>}
      {error && <p className="text-sm text-red-400">{error}</p>}
    </div>
  )
}
