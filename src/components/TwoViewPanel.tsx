import { useRef, useState } from 'react'
import { analyzeVideo } from '@/pose/analyzeVideo'
import { cleanupClip, type RawFrame } from '@/pose/cleanup'
import type { Recording } from '@/pose/landmarks'
import { fusedRecording, syncViews, type SyncResult, type ViewTrack } from '@/pose/twoView'
import { usePoseEstimator } from '@/pose/usePoseLandmarker'

const FPS = 30
type View = 'side' | 'front'
type AboveKnee = 'none' | 'left' | 'right'

interface Props {
  onRecording: (rec: Recording) => void
}

/**
 * Two cameras → true 3-D. Upload the same walk filmed from the side and from the front
 * (two phones started by hand is fine: the clips are synced automatically), analyse both,
 * and fuse them into one 3-D skeleton for the replay.
 */
export default function TwoViewPanel({ onRecording }: Props) {
  const model = usePoseEstimator('rtmpose')
  const sideRef = useRef<HTMLVideoElement>(null)
  const frontRef = useRef<HTMLVideoElement>(null)
  const videoOf = (view: View) => (view === 'side' ? sideRef.current : frontRef.current)
  const [urls, setUrls] = useState<Record<View, string | null>>({ side: null, front: null })
  const [aboveKnee, setAboveKnee] = useState<AboveKnee>('none')
  const [progress, setProgress] = useState<{ view: View; done: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ side: ViewTrack; front: ViewTrack; sync: SyncResult; frames: number } | null>(null)
  const [nudge, setNudge] = useState(0)
  const lastTs = useRef(0)

  const pick = (view: View, file: File | undefined) => {
    if (!file) return
    setUrls((u) => {
      if (u[view]) URL.revokeObjectURL(u[view]!)
      return { ...u, [view]: URL.createObjectURL(file) }
    })
    setResult(null)
  }

  const emit = (side: ViewTrack, front: ViewTrack, offset: number, knee: AboveKnee) => {
    const rec = fusedRecording(side, front, offset, knee === 'none' ? undefined : knee)
    if (rec) onRecording(rec)
    return rec?.frames.length ?? 0
  }

  const build = async () => {
    if (model.status !== 'ready') return
    setError(null)
    setResult(null)
    setNudge(0)
    try {
      const tracks = {} as Record<View, ViewTrack>
      for (const view of ['side', 'front'] as const) {
        const video = videoOf(view)!
        if (video.readyState < 2) await new Promise((r) => video.addEventListener('loadeddata', r, { once: true }))
        const { frames: raw, lastTimestampMs } = await analyzeVideo(video, model.estimator, {
          fps: FPS,
          startTimestampMs: lastTs.current + 1,
          onProgress: (done, total) => setProgress({ view, done, total }),
        })
        lastTs.current = lastTimestampMs
        const aspect = video.videoWidth / video.videoHeight
        const { frames } = cleanupClip(raw, aspect, {
          labelTrust: 0.3,
          limb: aboveKnee === 'none' ? undefined : { side: aboveKnee, level: 'transfemoral' },
        })
        tracks[view] = { frames: frames as RawFrame[], fps: FPS, aspect }
      }
      const sync = syncViews(tracks.side, tracks.front)
      const n = emit(tracks.side, tracks.front, sync.offset, aboveKnee)
      setResult({ ...tracks, sync, frames: n })
      if (import.meta.env.DEV) (window as unknown as { __locstepTwoView?: unknown }).__locstepTwoView = { sync, frames: n }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setProgress(null)
    }
  }

  const applyNudge = (d: number) => {
    if (!result) return
    const n = nudge + d
    setNudge(n)
    setResult({ ...result, frames: emit(result.side, result.front, result.sync.offset + n, aboveKnee) })
  }

  /** Play both clips together, using the sync offset. */
  const playSynced = () => {
    if (!result) return
    const s = sideRef.current!
    const f = frontRef.current!
    const off = (result.sync.offset + nudge) / FPS
    const t = Math.max(0, -off)
    s.currentTime = t
    f.currentTime = t + off
    s.play().catch(() => {})
    f.play().catch(() => {})
  }

  const offsetSec = result ? (result.sync.offset + nudge) / FPS : 0
  const busy = !!progress

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-white/10 bg-white/[0.02] p-4">
      <p className="text-sm text-white/60">
        Film the same walk with two phones: one from the <b className="text-white/80">side</b> (walking across its view)
        and one from the <b className="text-white/80">front</b> (walking toward or away from it), at roughly 90° to each
        other, whole body in frame. Start them in any order; the clips are synced automatically.
      </p>

      <div className="grid grid-cols-2 gap-3">
        {(['side', 'front'] as const).map((view) => (
          <div key={view} className="flex flex-col gap-2">
            <label className="btn btn-ghost cursor-pointer text-center">
              {urls[view] ? `Change ${view} clip` : `Upload ${view} view`}
              <input
                type="file"
                accept="video/*"
                className="hidden"
                aria-label={`${view} view clip`}
                disabled={busy}
                onChange={(e) => pick(view, e.target.files?.[0])}
              />
            </label>
            <div className="grid aspect-video place-items-center overflow-hidden rounded-lg border border-white/10 bg-black">
              {urls[view] ? (
                <video ref={view === 'side' ? sideRef : frontRef} src={urls[view]!} muted playsInline controls className="h-full w-full object-contain" />
              ) : (
                <span className="text-xs text-white/30">{view} view</span>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          className="btn btn-ghost"
          value={aboveKnee}
          onChange={(e) => setAboveKnee(e.target.value as AboveKnee)}
          disabled={busy}
          title="Above-knee prosthesis: track its mechanical knee joint"
        >
          <option value="none">Above-knee prosthesis: none</option>
          <option value="left">Above-knee prosthesis: left</option>
          <option value="right">Above-knee prosthesis: right</option>
        </select>
        <button
          className="btn btn-primary"
          onClick={build}
          disabled={!urls.side || !urls.front || busy || model.status !== 'ready'}
        >
          {model.status === 'loading' ? 'Loading model…' : 'Build 3D from both views'}
        </button>
        {result && (
          <button className="btn btn-ghost" onClick={playSynced}>
            ▶ Play both in sync
          </button>
        )}
      </div>

      {progress && (
        <div className="text-xs text-white/60">
          Analyzing {progress.view} view… {progress.done}/{progress.total}
          <div className="mt-1 h-1.5 overflow-hidden rounded bg-white/10">
            <div
              className="h-full bg-cyan-400 transition-[width]"
              style={{ width: `${(100 * progress.done) / Math.max(1, progress.total)}%` }}
            />
          </div>
        </div>
      )}
      {model.status === 'error' && <p className="text-sm text-red-400">Model error: {model.error}</p>}
      {error && <p className="text-sm text-red-400">{error}</p>}

      {result && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-white/70">
          <span>
            Synced: front clip starts{' '}
            <b className="text-white">
              {Math.abs(offsetSec).toFixed(2)} s {offsetSec >= 0 ? 'after' : 'before'}
            </b>{' '}
            the side clip
          </span>
          <span className={result.sync.confidence > 0.4 ? 'text-emerald-400' : 'text-amber-400'}>
            match {Math.round(100 * result.sync.confidence)}%
            {result.sync.confidence <= 0.4 && ' (low: check with ▶ and nudge)'}
          </span>
          <span className="flex items-center gap-1">
            nudge
            <button className="btn btn-ghost px-2 py-0.5" onClick={() => applyNudge(-1)} title="front clip 1 frame earlier">
              −
            </button>
            <button className="btn btn-ghost px-2 py-0.5" onClick={() => applyNudge(1)} title="front clip 1 frame later">
              +
            </button>
            {nudge !== 0 && <span className="text-white/40">({nudge > 0 ? '+' : ''}{nudge} fr)</span>}
          </span>
          <span className="text-white/40">{result.frames} fused 3D frames → replay</span>
        </div>
      )}
    </div>
  )
}
