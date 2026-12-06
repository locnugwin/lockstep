import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { drawPose as draw } from '@/pose/drawPose'
import { usePoseEstimator, type FrameSource, type PoseModel } from '@/pose/usePoseLandmarker'
import { analyzeVideo } from '@/pose/analyzeVideo'
import type { CleanupStats, RawFrame } from '@/pose/cleanup'
import { buildRecording } from '@/pose/recording'
import { StreamRecorder, round4, saveDebug, sessionName, videoMime } from '@/pose/debugSession'
import { LandmarkSmoother, LiveSmoother } from '@/pose/oneEuro'
import { SpikeGuard } from '@/pose/spikeGuard'
import { LEG, SIDE_COLORS, kneeFlexion, type Point, type Recording } from '@/pose/landmarks'
import { DEFAULT_TAPE, TapeTracker, type MarkerHit, type TapedLegs, type TapeSettings } from '@/pose/tapeMarkers'
import { LivePoseFeed } from '@/pose/liveLift'

// three.js is heavy: only loaded once the live 3D view is shown
const LiveBody3D = lazy(() => import('./LiveBody3D'))

const MAX_RECORD_SECONDS = 120

type Source = { kind: 'none' } | { kind: 'webcam'; stream: MediaStream } | { kind: 'file'; url: string; name: string }

interface Readout {
  fps: number
  detected: boolean
  kneeL: number
  kneeR: number
  visL: number
  visR: number
  markers: MarkerHit[]
}

interface Props {
  onRecording: (rec: Recording) => void
  /** dev server: the session folder the recording was saved to, once its video is written */
  onSaved?: (session: string) => void
}

const ANALYSIS_FPS = 30

interface Analysis {
  raw: RawFrame[]
  clean: RawFrame[]
  stats: CleanupStats
  fps: number
}

const toPoints = (f: RawFrame): Point[] => f.world!.map((p) => [p.x, p.y, p.z, p.visibility] as Point)

export default function PoseTracker({ onRecording, onSaved }: Props) {
  const [poseModel, setPoseModel] = useState<PoseModel>('rtmpose')
  const model = usePoseEstimator(poseModel)
  const [analysis, setAnalysis] = useState<Analysis | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [view, setView] = useState<'clean' | 'raw'>('clean')
  const analysisRef = useRef<{ a: Analysis | null; view: 'clean' | 'raw' }>({ a: null, view: 'clean' })
  /** redraws the overlay for the current video time (installed by the detection loop) */
  const redrawRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    analysisRef.current = { a: analysis, view }
    redrawRef.current?.() // e.g. Raw/Cleaned toggled while paused
  }, [analysis, view])
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const [source, setSource] = useState<Source>({ kind: 'none' })
  const [recording, setRecording] = useState(false)
  const [recSeconds, setRecSeconds] = useState(0)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [readout, setReadout] = useState<Readout | null>(null)
  const [camError, setCamError] = useState<string | null>(null)
  // tape markers are off and hidden: the pose model is accurate enough without them
  // (the code stays, in case a study wants physical markers again)
  const [tape, setTape] = useState<TapeSettings>({ ...DEFAULT_TAPE, enabled: false })
  /** leg with an above-knee prosthesis: its knee is moved to the prosthesis' mechanical joint */
  const [aboveKnee, setAboveKnee] = useState<'none' | 'left' | 'right'>('none')
  /** show the walker in 3D while tracking (fed through `feed`, no re-render per frame) */
  const [live3d, setLive3d] = useState(true)
  const [feed] = useState(() => new LivePoseFeed())
  const tapeRef = useRef(tape)
  useEffect(() => {
    tapeRef.current = tape
  }, [tape])

  // Mutable loop state kept out of React to avoid re-rendering every frame.
  const loop = useRef({
    lastTs: 0,
    /** raw (spike-guarded, unsmoothed) frames of the current webcam recording */
    frames: [] as RawFrame[],
    recMeta: { aspect: 16 / 9, lifted: false, knee: undefined as 'left' | 'right' | undefined },
    /** dev: camera video being recorded alongside the tracking */
    camRec: null as StreamRecorder | null,
    recStart: 0,
    recording: false,
    fpsCount: 0,
    fpsSince: 0,
    fps: 0,
    lastReadout: 0,
    // One Euro: minCutoff suppresses jitter at rest, beta lets fast leg swing through
    // with little lag. Image coords are normalised (0..1), world coords are metres.
    imgSmoother: new LiveSmoother(),
    worldSmoother: new LandmarkSmoother(1.0, 2),
    spikeGuard: new SpikeGuard(),
    tape: null as TapeTracker | null,
    analyzing: false,
    abort: null as AbortController | null,
  })

  // ---------- sources ----------
  const sourceRef = useRef<Source>(source)
  useEffect(() => {
    sourceRef.current = source
  }, [source])

  const releaseSource = (s: Source) => {
    if (s.kind === 'webcam') s.stream.getTracks().forEach((t) => t.stop())
    if (s.kind === 'file') URL.revokeObjectURL(s.url)
  }

  const stopSource = useCallback(() => {
    releaseSource(sourceRef.current)
    sourceRef.current = { kind: 'none' }
    setSource({ kind: 'none' })
  }, [])

  const startWebcam = async () => {
    setCamError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
        audio: false,
      })
      stopSource()
      setSource({ kind: 'webcam', stream })
    } catch (e) {
      setCamError(e instanceof Error ? e.message : String(e))
    }
  }

  const loadFile = (file: File) => {
    stopSource()
    setSource({ kind: 'file', url: URL.createObjectURL(file), name: file.name })
  }

  // Attach source to <video>.
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    loop.current.imgSmoother.reset()
    loop.current.worldSmoother.reset()
    loop.current.spikeGuard.reset()
    feed.clear()
    loop.current.tape?.reset()
    loop.current.abort?.abort()
    setAnalysis(null)
    setProgress(null)
    if (source.kind === 'webcam') {
      video.removeAttribute('src')
      video.srcObject = source.stream
      video.play().catch(() => {})
    } else if (source.kind === 'file') {
      video.srcObject = null
      video.src = source.url
    } else {
      video.srcObject = null
      video.removeAttribute('src')
      video.load()
    }
  }, [source, feed])

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate
  }, [playbackRate, source])

  // ---------- recording ----------
  const finishRecording = useCallback(() => {
    const L = loop.current
    if (!L.recording) return
    L.recording = false
    setRecording(false)
    const frames = L.frames
    L.frames = []
    // same clean-up as "Analyze whole clip": trims the walk-up/walk-away to the camera,
    // repairs glitches, keeps a consistent facing through turns
    const { recording: rec, clean } = buildRecording(frames, {
      aspect: L.recMeta.aspect,
      lifted: L.recMeta.lifted,
      limb: L.recMeta.knee && { side: L.recMeta.knee, level: 'transfemoral' },
    })
    if (rec) onRecording(rec)
    // dev server: keep the session (video + tracking + 3D) in debug-sessions/ for inspection
    const camRec = L.camRec
    L.camRec = null
    if (import.meta.env.DEV) {
      const session = sessionName()
      const data = {
        kind: 'single',
        createdAt: Date.now(),
        source: sourceRef.current.kind,
        recStart: L.recStart,
        aspect: L.recMeta.aspect,
        lifted: L.recMeta.lifted,
        prostheticKnee: L.recMeta.knee ?? null,
        raw: frames,
        clean,
        recording: rec,
      }
      void Promise.all([
        saveDebug(session, 'session.json', JSON.stringify(data, round4)),
        camRec?.stop().then(({ blob, ext }) => saveDebug(session, `video.${ext}`, blob)),
      ]).then(() => onSaved?.(session))
    } else void camRec?.stop()
  }, [onRecording, onSaved])

  const startRecording = () => {
    const video = videoRef.current
    if (!video) return
    const L = loop.current
    L.frames = []
    L.recMeta = {
      aspect: video.videoWidth / Math.max(1, video.videoHeight),
      lifted: model.status === 'ready' && !!model.estimator.toWorld,
      knee: aboveKnee === 'none' ? undefined : aboveKnee,
    }
    L.recStart = video.currentTime
    // dev: also record the camera video, saved with the session
    const mime = videoMime()
    const src = sourceRef.current
    L.camRec = import.meta.env.DEV && src.kind === 'webcam' && mime ? new StreamRecorder(src.stream, mime) : null
    L.recording = true
    setRecSeconds(0)
    setRecording(true)
  }

  /**
   * For uploaded clips: step through every frame with the model (no dropped frames),
   * then clean the whole sequence with hindsight (L/R swap repair, spike removal,
   * zero-lag smoothing). Playback then shows the cleaned track.
   */
  const analyzeWholeVideo = async () => {
    const video = videoRef.current
    if (!video || model.status !== 'ready') return
    const L = loop.current
    L.abort?.abort()
    const abort = new AbortController()
    L.abort = abort
    L.analyzing = true
    setAnalysis(null)
    setProgress({ done: 0, total: 1 })
    L.tape ??= new TapeTracker()
    L.tape.reset()
    const tapeTracker = L.tape
    const W = video.videoWidth
    const H = video.videoHeight
    try {
      const { frames: raw, lastTimestampMs } = await analyzeVideo(video, model.estimator, {
        fps: ANALYSIS_FPS,
        startTimestampMs: L.lastTs + 1,
        signal: abort.signal,
        onProgress: (done, total) => setProgress({ done, total }),
        // tape markers need the single-person path; without them the subject is chosen over the whole clip
        refine: tapeRef.current.enabled
          ? (v, img, world, t) => {
              const hits = tapeTracker.detect(v, img, tapeRef.current, t)
              return snapToMarkers(img, world, hits, W, H)
            }
          : undefined,
      })
      L.lastTs = lastTimestampMs
      if (abort.signal.aborted) return
      // RTMPose rarely mixes up left/right; MediaPipe often does in side views
      // clean-up + 3-D lift with hindsight (see buildRecording)
      const { clean, stats, recording: rec } = buildRecording(raw, {
        aspect: W / H,
        lifted: !!model.estimator.toWorld,
        limb: aboveKnee === 'none' ? undefined : { side: aboveKnee, level: 'transfemoral' },
      })
      const a: Analysis = { raw, clean, stats, fps: ANALYSIS_FPS }
      analysisRef.current = { a, view: analysisRef.current.view }
      setAnalysis(a)
      // Dev hook for automated evaluation scripts.
      if (import.meta.env.DEV) (window as unknown as { __locstepAnalysis?: Analysis }).__locstepAnalysis = a
      if (rec) onRecording(rec)
      video.currentTime = 0
      video.play().catch(() => {})
    } finally {
      L.analyzing = false
      setProgress(null)
    }
  }

  // ---------- detection loop ----------
  useEffect(() => {
    if (model.status !== 'ready' || source.kind === 'none') return
    const video = videoRef.current!
    const canvas = canvasRef.current!
    const ctx = canvas.getContext('2d')!
    const estimator = model.estimator
    loop.current.tape ??= new TapeTracker()
    const tapeTracker = loop.current.tape
    let stopped = false
    let handle = 0
    const useRVFC = 'requestVideoFrameCallback' in video
    // Live camera: copy each frame, run the model on that copy and draw the copy with its
    // dots, so the dots sit exactly on what the model saw (on top of the still-running
    // <video> they would trail fast-moving feet by the model's processing time).
    const live = source.kind === 'webcam'
    const frame = document.createElement('canvas')
    const frameCtx = frame.getContext('2d')!

    const schedule = () => {
      if (stopped) return
      handle = useRVFC ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick)
    }

    const onEnded = () => finishRecording()
    video.addEventListener('ended', onEnded)

    /** Draw the analysed track (cleaned or raw) for media time t. */
    const drawAnalysis = (tSec: number) => {
      const { a, view } = analysisRef.current
      if (!a) return
      const L = loop.current
      const seq = view === 'clean' ? a.clean : a.raw
      const f = seq[Math.min(seq.length - 1, Math.max(0, Math.round(tSec * a.fps)))]
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      if (f?.img) draw(ctx, f.img, canvas.width, canvas.height)
      const now = performance.now()
      if (now - L.lastReadout > 125) {
        L.lastReadout = now
        const w = f?.world ? toPoints(f) : null
        setReadout(
          w
            ? {
                fps: 0,
                detected: true,
                kneeL: kneeFlexion(w, 'left'),
                kneeR: kneeFlexion(w, 'right'),
                visL: Math.min(w[LEG.left.knee][3], w[LEG.left.ankle][3]),
                visR: Math.min(w[LEG.right.knee][3], w[LEG.right.ankle][3]),
                markers: [],
              }
            : { fps: 0, detected: false, kneeL: NaN, kneeR: NaN, visL: 0, visR: 0, markers: [] },
        )
      }
    }
    redrawRef.current = () => {
      if (analysisRef.current.a && sourceRef.current.kind === 'file') {
        loop.current.lastReadout = 0
        drawAnalysis(video.currentTime)
      }
    }

    let lastMediaTime = -1
    async function tick() {
      if (stopped) return
      if (video.readyState < 2 || video.videoWidth === 0 || video.currentTime === lastMediaTime) {
        schedule()
        return
      }
      lastMediaTime = video.currentTime
      const L = loop.current

      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
      }

      // While a clip is being analysed frame-by-frame, the analyser owns the model.
      if (L.analyzing) {
        schedule()
        return
      }

      const tSec = video.currentTime
      // Analysed clip: draw the cleaned (or raw) track instead of re-detecting.
      if (analysisRef.current.a && source.kind === 'file') {
        drawAnalysis(tSec)
        schedule()
        return
      }

      // timestamps must strictly increase (MediaPipe VIDEO mode)
      const ts = Math.max(performance.now(), L.lastTs + 1)
      L.lastTs = ts
      let src: FrameSource = video
      if (live) {
        if (frame.width !== video.videoWidth || frame.height !== video.videoHeight) {
          frame.width = video.videoWidth
          frame.height = video.videoHeight
        }
        frameCtx.drawImage(video, 0, 0)
        src = frame
      }
      const result = await estimator.estimate(src, ts)
      if (stopped || L.analyzing) return

      ctx.clearRect(0, 0, canvas.width, canvas.height)
      if (live) ctx.drawImage(frame, 0, 0)
      const raw = result?.img
      const rawWorld = result?.world
      let world: Point[] | null = null
      let hits: MarkerHit[] = []

      if (raw && rawWorld) {
        const settings = tapeRef.current
        let rawImg: Lm[] = raw
        let rawW: Lm[] = rawWorld
        if (settings.enabled) {
          hits = tapeTracker.detect(video, raw, settings, tSec)
          ;({ img: rawImg, world: rawW } = snapToMarkers(raw, rawWorld, hits, video.videoWidth, video.videoHeight))
        }
        ;({ img: rawImg, world: rawW } = L.spikeGuard.apply(rawImg, rawW, video.videoWidth / video.videoHeight, tSec))
        const img = L.imgSmoother.apply(rawImg, tSec)
        // Tape centroids are precise measurements: draw them exactly where the tape is.
        for (const h of hits) if (h.found) img[h.idx] = { ...img[h.idx], x: rawImg[h.idx].x, y: rawImg[h.idx].y }
        world = L.worldSmoother.apply(rawW, tSec).map((p) => [p.x, p.y, p.z, p.visibility] as Point)
        draw(ctx, img, canvas.width, canvas.height)
        feed.push('side', img, video.videoWidth / video.videoHeight, tSec)
        // Dev hook for automated evaluation of live tracking.
        if (import.meta.env.DEV) {
          const w = window as unknown as { __locstepLive?: { t: number; img: Lm[]; fps: number }[] }
          ;(w.__locstepLive ??= []).push({ t: tSec, img, fps: L.fps })
        }
        if (settings.enabled && settings.debug) drawMarkers(ctx, hits, canvas.width)

        if (L.recording) {
          const t = tSec - L.recStart
          const last = L.frames[L.frames.length - 1]
          const toLm = (p: { x: number; y: number; z: number; visibility?: number }) => ({ x: p.x, y: p.y, z: p.z, visibility: p.visibility ?? 1 })
          if (t >= 0 && (!last || t > last.t)) L.frames.push({ t, img: rawImg.map(toLm), world: rawW.map(toLm) })
          if (t > MAX_RECORD_SECONDS) finishRecording()
        }
      }

      if (!raw) feed.push('side', null, 1, tSec)

      // fps + throttled readout (~8 Hz)
      L.fpsCount++
      const now = performance.now()
      if (now - L.fpsSince > 500) {
        L.fps = (L.fpsCount * 1000) / (now - L.fpsSince)
        L.fpsCount = 0
        L.fpsSince = now
      }
      if (now - L.lastReadout > 125) {
        L.lastReadout = now
        if (L.recording) setRecSeconds(Math.max(0, tSec - L.recStart))
        setReadout(
          world
            ? {
                fps: L.fps,
                detected: true,
                kneeL: kneeFlexion(world, 'left'),
                kneeR: kneeFlexion(world, 'right'),
                visL: Math.min(world[LEG.left.knee][3], world[LEG.left.ankle][3]),
                visR: Math.min(world[LEG.right.knee][3], world[LEG.right.ankle][3]),
                markers: hits,
              }
            : { fps: L.fps, detected: false, kneeL: NaN, kneeR: NaN, visL: 0, visR: 0, markers: [] },
        )
      }
      schedule()
    }

    schedule()
    return () => {
      stopped = true
      video.removeEventListener('ended', onEnded)
      if (useRVFC) video.cancelVideoFrameCallback(handle)
      else cancelAnimationFrame(handle)
      redrawRef.current = null
    }
  }, [model, source, finishRecording, feed])

  // Stop camera on unmount.
  useEffect(() => () => stopSource(), [stopSource])

  const mirrored = source.kind === 'webcam'

  return (
    <div className="flex flex-col gap-4">
      {/* controls */}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn" onClick={startWebcam}>
          Webcam
        </button>
        <label className="btn cursor-pointer">
          Upload video
          <input
            type="file"
            accept="video/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) loadFile(f)
              e.target.value = ''
            }}
          />
        </label>
        {source.kind !== 'none' && (
          <button className="btn btn-ghost" onClick={stopSource}>
            Stop source
          </button>
        )}

        <div className="mx-2 h-6 w-px bg-white/10" />

        <select
          className="btn btn-ghost"
          value={poseModel}
          onChange={(e) => setPoseModel(e.target.value as PoseModel)}
          title="Heavy is the most accurate; Lite is the fastest"
          disabled={!!progress}
        >
          <option value="rtmpose">Model: RTMPose-m (best)</option>
          <option value="heavy">Model: MediaPipe Heavy</option>
          <option value="full">Model: MediaPipe Full</option>
          <option value="lite">Model: MediaPipe Lite</option>
        </select>

        <select
          className="btn btn-ghost"
          value={aboveKnee}
          onChange={(e) => setAboveKnee(e.target.value as 'none' | 'left' | 'right')}
          title="Above-knee prosthesis: track its mechanical knee joint (applied when the clip is analyzed)"
          disabled={!!progress}
        >
          <option value="none">Above-knee prosthesis: none</option>
          <option value="left">Above-knee prosthesis: left</option>
          <option value="right">Above-knee prosthesis: right</option>
        </select>

        <label className="flex items-center gap-1.5 text-sm text-white/70" title="Show the walker in 3D while tracking">
          <input type="checkbox" checked={live3d} onChange={(e) => setLive3d(e.target.checked)} /> Live 3D
        </label>

        {source.kind === 'file' && !recording && (
          <>
            {progress ? (
              <button className="btn btn-danger" onClick={() => loop.current.abort?.abort()}>
                Cancel analysis
              </button>
            ) : (
              <button className="btn btn-primary" onClick={analyzeWholeVideo} disabled={model.status !== 'ready'}>
                Analyze whole clip
              </button>
            )}
            <select
              className="btn btn-ghost"
              value={playbackRate}
              onChange={(e) => setPlaybackRate(Number(e.target.value))}
              title="Playback speed"
            >
              <option value={0.25}>0.25×</option>
              <option value={0.5}>0.5×</option>
              <option value={1}>1×</option>
            </select>
          </>
        )}
        {source.kind !== 'none' &&
          (recording ? (
            <button className="btn btn-danger" onClick={finishRecording}>
              ■ Stop recording ({recSeconds.toFixed(1)}s)
            </button>
          ) : (
            <button className="btn btn-primary" onClick={startRecording} disabled={model.status !== 'ready'}>
              ● Record
            </button>
          ))}
      </div>

      {/* video + overlay */}
      <div className="relative overflow-hidden rounded-xl border border-white/10 bg-black">
        <div className="relative" style={{ transform: mirrored ? 'scaleX(-1)' : undefined }}>
          <video
            ref={videoRef}
            className="block h-auto max-h-[70vh] w-full object-contain"
            playsInline
            muted
            controls={source.kind === 'file'}
          />
          <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full object-contain" />
        </div>

        {source.kind === 'none' && (
          <div className="absolute inset-0 grid min-h-[320px] place-items-center text-center text-sm text-white/50">
            <div>
              <p className="mb-1 text-base text-white/80">Start the webcam or upload a walking clip</p>
              <p>Film from the side, full body in frame, for the best gait data.</p>
            </div>
          </div>
        )}

        <div className="absolute left-3 top-3 flex gap-2 text-xs">
          <Badge>
            {model.status === 'loading' && 'Loading model…'}
            {model.status === 'error' && `Model error: ${model.error}`}
            {model.status === 'ready' && model.estimator.label}
          </Badge>
          {readout && <Badge>{readout.fps.toFixed(0)} fps</Badge>}
          {readout && !readout.detected && <Badge tone="warn">No person detected</Badge>}
          {recording && <Badge tone="rec">● REC {recSeconds.toFixed(1)}s</Badge>}
        </div>
      </div>

      {source.kind !== 'none' && live3d && (
        <Suspense fallback={<div className="h-[340px] animate-pulse rounded-xl bg-white/5" />}>
          <LiveBody3D feed={feed} prosthetic={aboveKnee === 'none' ? null : aboveKnee} />
        </Suspense>
      )}

      {progress && (
        <div className="flex items-center gap-3 text-sm text-white/70">
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-white/10">
            <div className="h-full bg-cyan-400 transition-[width]" style={{ width: `${(100 * progress.done) / progress.total}%` }} />
          </div>
          <span className="font-mono tabular-nums">
            Analysing frame {progress.done}/{progress.total}
          </span>
        </div>
      )}

      {analysis && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-sm text-white/70">
          <div className="flex overflow-hidden rounded-lg border border-white/15">
            {(['clean', 'raw'] as const).map((v) => (
              <button
                key={v}
                className={`px-3 py-1 ${view === v ? 'bg-cyan-500/25 text-cyan-100' : 'hover:bg-white/5'}`}
                onClick={() => setView(v)}
              >
                {v === 'clean' ? 'Cleaned' : 'Raw model output'}
              </button>
            ))}
          </div>
          <span>
            {analysis.stats.detected}/{analysis.stats.frames} frames with a person
          </span>
          <span>· {analysis.stats.swapEpisodes} left/right swaps repaired ({analysis.stats.swappedFrames} frames)</span>
          <span>· {analysis.stats.bonesRepaired} impossible-joint glitches repaired</span>
          <span>· {analysis.stats.spikesFixed} spikes removed</span>
        </div>
      )}

      {camError && <p className="text-sm text-red-400">Camera error: {camError}</p>}

      {SHOW_TAPE && <TapePanel tape={tape} setTape={setTape} markers={readout?.markers ?? []} />}

      {/* live metrics */}
      <div className="grid grid-cols-2 gap-3">
        <Metric label="Left knee flexion" color={SIDE_COLORS.left} value={readout?.kneeL} vis={readout?.visL} />
        <Metric label="Right knee flexion" color={SIDE_COLORS.right} value={readout?.kneeR} vis={readout?.visR} />
      </div>
    </div>
  )
}

// ---------- tape markers ----------
const SHOW_TAPE = false
type Lm = { x: number; y: number; z: number; visibility?: number }

/**
 * Replace knee/ankle image landmarks with tape centroids, and shift the matching
 * world landmarks by the same offset (pixels → metres using the thigh as a ruler).
 * When an ankle moves, heel and toe move with it so the foot stays attached.
 */
function snapToMarkers<T extends Lm>(raw: T[], rawWorld: T[], hits: MarkerHit[], W: number, H: number) {
  const img = raw.map((p) => ({ ...p }))
  const world = rawWorld.map((p) => ({ ...p }))
  for (const h of hits) {
    if (!h.found) continue
    const leg = LEG[h.side]
    const hip = raw[leg.hip]
    const knee = raw[leg.knee]
    const px = Math.hypot((hip.x - knee.x) * W, (hip.y - knee.y) * H)
    const wHip = rawWorld[leg.hip]
    const wKnee = rawWorld[leg.knee]
    const metres = Math.hypot(wHip.x - wKnee.x, wHip.y - wKnee.y, wHip.z - wKnee.z)
    const mPerPx = px > 1 ? metres / px : 0

    const dxPx = h.x - raw[h.idx].x * W
    const dyPx = h.y - raw[h.idx].y * H
    const moved = h.joint === 'ankle' ? [h.idx, leg.heel, leg.toe] : [h.idx]
    for (const i of moved) {
      img[i].x += dxPx / W
      img[i].y += dyPx / H
      world[i].x += dxPx * mPerPx
      world[i].y += dyPx * mPerPx
    }
    img[h.idx].visibility = 1
    world[h.idx].visibility = 1
  }
  return { img, world }
}

function drawMarkers(ctx: CanvasRenderingContext2D, hits: MarkerHit[], w: number) {
  const scale = w / 1000
  for (const h of hits) {
    const [bx, by, bw, bh] = h.box
    ctx.setLineDash([6 * scale, 6 * scale])
    ctx.lineWidth = 1.5 * scale
    ctx.strokeStyle = h.found ? 'rgba(232,121,249,0.7)' : 'rgba(255,255,255,0.25)'
    ctx.strokeRect(bx, by, bw, bh)
    ctx.setLineDash([])
    if (!h.found) continue
    const r = 14 * scale
    ctx.strokeStyle = '#e879f9'
    ctx.lineWidth = 3 * scale
    ctx.beginPath()
    ctx.arc(h.x, h.y, r, 0, Math.PI * 2)
    ctx.moveTo(h.x - r * 1.6, h.y)
    ctx.lineTo(h.x - r * 0.5, h.y)
    ctx.moveTo(h.x + r * 0.5, h.y)
    ctx.lineTo(h.x + r * 1.6, h.y)
    ctx.moveTo(h.x, h.y - r * 1.6)
    ctx.lineTo(h.x, h.y - r * 0.5)
    ctx.moveTo(h.x, h.y + r * 0.5)
    ctx.lineTo(h.x, h.y + r * 1.6)
    ctx.stroke()
  }
}

function TapePanel({
  tape,
  setTape,
  markers,
}: {
  tape: TapeSettings
  setTape: React.Dispatch<React.SetStateAction<TapeSettings>>
  markers: MarkerHit[]
}) {
  const set = <K extends keyof TapeSettings>(k: K, v: TapeSettings[K]) => setTape((t) => ({ ...t, [k]: v }))
  const label = { knee: 'knee', ankle: 'ankle' }
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4 text-sm">
      <div className="mb-3 flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={tape.enabled} onChange={(e) => set('enabled', e.target.checked)} />
          Black tape markers (knees + ankles)
        </label>
        <label className="flex items-center gap-2 text-white/60">
          Taped legs
          <select className="btn btn-ghost py-0.5" value={tape.legs} onChange={(e) => set('legs', e.target.value as TapedLegs)}>
            <option value="both">Both</option>
            <option value="left">Left only</option>
            <option value="right">Right only</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-white/60">
          <input type="checkbox" checked={tape.debug} onChange={(e) => set('debug', e.target.checked)} />
          Show search boxes
        </label>
        <div className="ml-auto flex flex-wrap gap-1.5">
          {markers.map((m) => (
            <span
              key={m.idx}
              className={`rounded-md px-2 py-0.5 text-xs ${m.found ? 'bg-fuchsia-500/25 text-fuchsia-200' : 'bg-white/5 text-white/40'}`}
              title={m.found ? 'Locked to tape' : 'Tape not found, using MediaPipe estimate'}
            >
              {m.side === 'left' ? 'L' : 'R'} {label[m.joint]} {m.found ? (m.tracking ? '● tracking' : '● tape') : '○ model'}
            </span>
          ))}
        </div>
      </div>
      {tape.enabled && (
        <div className="grid gap-3 text-white/60 sm:grid-cols-3">
          <Slider label="Darkness" hint="raise if tape isn't picked up" value={tape.darkness} min={20} max={140} onChange={(v) => set('darkness', v)} />
          <Slider label="Colour tolerance" hint="raise for dim/warm light" value={tape.maxSaturation} min={10} max={140} onChange={(v) => set('maxSaturation', v)} />
          <Slider
            label="Search size"
            hint="raise if tape is far from the dot"
            value={Math.round(tape.searchScale * 100)}
            min={15}
            max={70}
            onChange={(v) => set('searchScale', v / 100)}
          />
        </div>
      )}
    </div>
  )
}

function Slider({
  label,
  hint,
  value,
  min,
  max,
  onChange,
}: {
  label: string
  hint: string
  value: number
  min: number
  max: number
  onChange: (v: number) => void
}) {
  return (
    <label className="flex flex-col gap-1" title={hint}>
      <span className="flex justify-between text-xs">
        <span>{label}</span>
        <span className="font-mono tabular-nums text-white/40">{value}</span>
      </span>
      <input type="range" min={min} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} className="accent-fuchsia-400" />
    </label>
  )
}

// ---------- small UI bits ----------
function Badge({ children, tone }: { children: React.ReactNode; tone?: 'warn' | 'rec' }) {
  const cls =
    tone === 'rec'
      ? 'bg-red-600/90 text-white animate-pulse'
      : tone === 'warn'
        ? 'bg-amber-500/90 text-black'
        : 'bg-black/60 text-white/90'
  return <span className={`rounded-md px-2 py-1 font-medium backdrop-blur ${cls}`}>{children}</span>
}

function Metric({ label, value, vis, color }: { label: string; value?: number; vis?: number; color: string }) {
  const ok = value !== undefined && Number.isFinite(value)
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex items-center gap-2 text-xs uppercase tracking-wider text-white/50">
        <span className="h-2 w-2 rounded-full" style={{ background: color }} />
        {label}
      </div>
      <div className="mt-1 font-mono text-3xl tabular-nums">{ok ? `${value!.toFixed(0)}°` : '—'}</div>
      <div className="mt-1 text-xs text-white/40">
        confidence {vis !== undefined ? `${Math.round(vis * 100)}%` : '—'}
        {vis !== undefined && vis < 0.5 && <span className="ml-1 text-amber-400">(low — model may be guessing)</span>}
      </div>
    </div>
  )
}
