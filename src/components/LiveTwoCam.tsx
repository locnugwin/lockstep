import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { Lm, RawFrame } from '@/pose/cleanup'
import { drawPose } from '@/pose/drawPose'
import type { Recording, Side } from '@/pose/landmarks'
import { LiveSmoother } from '@/pose/oneEuro'
import { SpikeGuard } from '@/pose/spikeGuard'
import { buildTwoCamRecording } from '@/pose/twoView'
import { usePoseEstimator } from '@/pose/usePoseLandmarker'
import { StreamRecorder, round4, saveDebug, sessionName, videoMime } from '@/pose/debugSession'
import { LivePoseFeed } from '@/pose/liveLift'

// three.js is heavy: only loaded once the live 3D view is shown
const LiveBody3D = lazy(() => import('./LiveBody3D'))

const VIEWS = ['side', 'front'] as const
type View = (typeof VIEWS)[number]
type AboveKnee = 'none' | Side
const FPS = 30
const MAX_RECORD_SECONDS = 120

interface Props {
  onRecording: (rec: Recording) => void
  /** dev server: the session folder the recording was saved to, once its videos are written */
  onSaved?: (session: string) => void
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
export default function LiveTwoCam({ onRecording, onSaved }: Props) {
  const model = usePoseEstimator('rtmpose')
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [pick, setPick] = useState<Record<View, string>>({ side: '', front: '' })
  const [streams, setStreams] = useState<Record<View, MediaStream> | null>(null)
  const [aboveKnee, setAboveKnee] = useState<AboveKnee>('none')
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stats, setStats] = useState<{ fps: number; seen: Record<View, boolean>; recSec: number } | null>(null)
  /** show the fused walker in 3D while the cameras run (fed through `feed`, no re-render per frame) */
  const [live3d, setLive3d] = useState(true)
  const [feed] = useState(() => new LivePoseFeed())
  const [last, setLast] = useState<{ lagMs: number; swapped: boolean; saved: string | null } | null>(null)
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
    smooth: { side: new LiveSmoother(), front: new LiveSmoother() },
    recorders: null as Record<View, StreamRecorder> | null,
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
    const raw = L.frames
    L.frames = { side: [], front: [] }
    const { side, front, lag, recording: rec, swapped } = buildTwoCamRecording(raw, L.aspect, duration, L.knee, FPS)
    // turn both cameras off: two live pose models + video encoders + the 3-D replay at once
    // is more than some machines' GPUs handle (the page can lock up)
    setStreams(null)
    const tracks = { side, front }
    const lagMs = Math.round((lag.offset * 1000) / FPS)
    setLast({ lagMs, swapped, saved: null })
    if (import.meta.env.DEV)
      (window as unknown as { __locstepLiveTwoCam?: unknown }).__locstepLiveTwoCam = {
        duration,
        frames: rec?.frames.length ?? 0,
      }
    if (rec) onRecording(rec)
    else setError('Not enough frames with your legs visible in both cameras. Check both views show you, then record again.')

    // dev server: keep the session (videos + tracking + 3D) for offline inspection
    const recorders = L.recorders
    L.recorders = null
    if (import.meta.env.DEV) {
      const session = sessionName()
      const data = {
        createdAt: Date.now(),
        fps: FPS,
        duration,
        recStart: L.start,
        videoStart: recorders ? { side: recorders.side.start, front: recorders.front.start } : null,
        aspect: L.aspect,
        prostheticKnee: L.knee ?? null,
        lag: { frames: lag.offset, ms: lagMs, variation: lag.variation },
        raw,
        clean: { side: tracks.side.frames, front: tracks.front.frames },
        recording: rec,
      }
      const uploads: Promise<unknown>[] = [saveDebug(session, 'session.json', JSON.stringify(data, round4))]
      if (recorders)
        for (const v of VIEWS)
          uploads.push(recorders[v].stop().then(({ blob, ext }) => saveDebug(session, `${v}.${ext}`, blob)))
      Promise.all(uploads).then(() => {
        setLast({ lagMs, swapped, saved: session })
        onSaved?.(session)
      })
    } else if (recorders) for (const v of VIEWS) void recorders[v].stop()
  }, [onRecording, onSaved])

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
    feed.clear()
    est.reset?.()
    let stopped = false
    let raf = 0
    const done = { side: 0, front: 0 }
    let since = performance.now()
    let fps = 0
    let lastUi = 0
    const seen = { side: false, front: false }
    // copy each frame, analyse the copy and draw it with its dots (see PoseTracker)
    const frames = { side: document.createElement('canvas'), front: document.createElement('canvas') }
    // Which cameras have delivered a new frame since they were last analysed. The model is
    // now faster than the cameras, so without this the same frame would be analysed (and fed
    // to the smoother and the recording) several times.
    const rvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype
    const fresh = { side: !rvfc, front: !rvfc }
    const handles = { side: 0, front: 0 }
    const watch = (v: View) => {
      handles[v] = videos[v].requestVideoFrameCallback(() => {
        fresh[v] = true
        if (!stopped) watch(v)
      })
    }
    if (rvfc) for (const v of VIEWS) watch(v)
    // the cameras' frames arrive out of phase: wait up to one display frame for the other
    // camera so both are posed in one batched model run
    let waited = false

    const tick = async () => {
      if (stopped) return
      const ready = VIEWS.filter((v) => {
        const ok = videos[v].readyState >= 2 && videos[v].videoWidth > 0
        if (!ok) seen[v] = false
        return ok
      })
      const todo = ready.filter((v) => fresh[v])
      if (todo.length === 0 || (todo.length < ready.length && !waited)) {
        waited = todo.length > 0
        raf = requestAnimationFrame(tick)
        return
      }
      waited = false
      const tCap = performance.now() / 1000
      for (const v of todo) {
        if (rvfc) fresh[v] = false
        const video = videos[v]
        for (const c of [canvases[v], frames[v]])
          if (c.width !== video.videoWidth || c.height !== video.videoHeight) {
            c.width = video.videoWidth
            c.height = video.videoHeight
          }
        frames[v].getContext('2d')!.drawImage(video, 0, 0)
      }
      const results = est.estimateMany
        ? await est.estimateMany(todo.map((v) => ({ video: frames[v], stream: v })))
        : await todo.reduce<Promise<Awaited<ReturnType<typeof est.estimate>>[]>>(
            async (acc, v) => [...(await acc), await est.estimate(frames[v], tCap * 1000, v)],
            Promise.resolve([]),
          )
      if (stopped) return
      todo.forEach((v, k) => {
        const r = results[k]
        const video = videos[v]
        const canvas = canvases[v]
        const ctx = canvas.getContext('2d')!
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        ctx.drawImage(frames[v], 0, 0)
        done[v]++
        seen[v] = !!r
        const aspect = video.videoWidth / video.videoHeight
        if (!r) {
          feed.push(v, null, aspect, tCap)
          return
        }
        L.aspect[v] = aspect
        const g = L.guards[v].apply(r.img, r.world, aspect, tCap)
        const img = L.smooth[v].apply(g.img, tCap)
        drawPose(ctx, img, canvas.width, canvas.height)
        feed.push(v, img, aspect, tCap)
        if (L.recording) L.frames[v].push({ t: tCap - L.start, img: g.img.map(toLm), world: g.world.map(toLm) })
      })
      const now = performance.now()
      if (now - since > 500) {
        // frames analysed per second, per camera (the slower one)
        fps = (Math.min(...ready.map((v) => done[v])) * 1000) / (now - since)
        done.side = done.front = 0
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
        if (rvfc) videos[v].cancelVideoFrameCallback(handles[v])
        videos[v].srcObject = null
        canvases[v].getContext('2d')?.clearRect(0, 0, canvases[v].width, canvases[v].height)
      }
      setStats(null)
    }
  }, [streams, model, finishRecording, feed])

  const startRecording = () => {
    const L = loop.current
    L.frames = { side: [], front: [] }
    L.knee = aboveKnee === 'none' ? undefined : aboveKnee
    L.start = performance.now() / 1000
    // dev: also record the raw camera videos, saved with the session for inspection
    L.recorders = null
    const mime = videoMime()
    if (import.meta.env.DEV && streams && mime) {
      L.recorders = { side: new StreamRecorder(streams.side, mime), front: new StreamRecorder(streams.front, mime) }
    }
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
        <label className="flex items-center gap-1.5 text-sm text-white/70" title="Show the fused walker in 3D while the cameras run">
          <input type="checkbox" checked={live3d} onChange={(e) => setLive3d(e.target.checked)} /> Live 3D
        </label>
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

      {live && live3d && (
        <Suspense fallback={<div className="h-[340px] animate-pulse rounded-xl bg-white/5" />}>
          <LiveBody3D feed={feed} prosthetic={aboveKnee === 'none' ? null : aboveKnee} />
        </Suspense>
      )}

      {last && !recording && (
        <p className="text-xs text-white/50">
          {last.swapped && <span className="text-amber-300">Side and front cameras were the wrong way round (swapped automatically). </span>}
          {last.lagMs === 0
            ? 'No camera delay detected.'
            : `Camera delay detected: front is ${Math.abs(last.lagMs)} ms ${last.lagMs > 0 ? 'behind' : 'ahead of'} side (corrected).`}
          {last.saved && <> Saved to debug-sessions/{last.saved}</>}
        </p>
      )}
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
