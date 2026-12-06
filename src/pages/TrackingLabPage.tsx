import { lazy, Suspense, useEffect, useState } from 'react'
import PoseTracker from '@/components/PoseTracker'
import TwoViewPanel from '@/components/TwoViewPanel'
import LiveTwoCam from '@/components/LiveTwoCam'
import type { Recording } from '@/pose/landmarks'
import { makeDemoRecording } from '@/pose/demoGait'
import { listSessions, loadSession } from '@/pose/debugSession'
import TrackingSource from '@/components/TrackingSource'

// three.js is heavy; only load it once there's something to replay.
const LegReplay3D = lazy(() => import('@/components/LegReplay3D'))

export default function TrackingLabPage() {
  const [recording, setRecording] = useState<Recording | null>(null)
  /** dev server: the saved session being replayed (offers its native tracking) */
  const [session, setSession] = useState<string | null>(null)
  // a new recording or a demo walk: forget the saved session until it is saved
  const show = (rec: Recording) => {
    setSession(null)
    setRecording(rec)
  }
  // the two-camera panel loads its own model instance, so only mount it on request
  const [twoView, setTwoView] = useState(false)
  const [twoCam, setTwoCam] = useState(false)
  // dev hook: load a saved recording into the replay (e.g. from debug-sessions/)
  useEffect(() => {
    if (import.meta.env.DEV) (window as unknown as { __locstepLoadRecording?: unknown }).__locstepLoadRecording = setRecording
  }, [])

  return (
    <div className="lab min-h-full bg-[#0b0e14] text-white [color-scheme:dark]">
      <header className="border-b border-white/10 px-6 py-4">
        <div className="mx-auto flex max-w-7xl items-baseline gap-3">
          <h1 className="text-xl font-semibold tracking-tight">
            Tracking <span className="text-cyan-400">Lab</span>
          </h1>
          <p className="text-sm text-white/50">Pose + tape-marker tracking and 3D gait replay</p>
        </div>
      </header>

      <main className="mx-auto grid max-w-7xl gap-8 px-6 py-6 xl:grid-cols-2">
        <section>
          <h2 className="mb-3 text-sm font-medium uppercase tracking-wider text-white/50">1 · Live tracking</h2>
          <PoseTracker onRecording={show} onSaved={setSession} />

          <div className="mb-3 mt-8 flex items-center gap-2">
            <h2 className="mr-auto text-sm font-medium uppercase tracking-wider text-white/50">
              Live two-camera 3D <span className="normal-case tracking-normal text-white/30">(phone + laptop)</span>
            </h2>
            <button className="btn btn-ghost" onClick={() => setTwoCam((v) => !v)}>
              {twoCam ? 'Hide' : 'Add second camera'}
            </button>
          </div>
          {twoCam && <LiveTwoCam onRecording={show} onSaved={setSession} />}

          <div className="mb-3 mt-8 flex items-center gap-2">
            <h2 className="mr-auto text-sm font-medium uppercase tracking-wider text-white/50">
              3 · Two-camera 3D <span className="normal-case tracking-normal text-white/30">(upload side + front clips)</span>
            </h2>
            <button className="btn btn-ghost" onClick={() => setTwoView((v) => !v)}>
              {twoView ? 'Hide' : 'Open'}
            </button>
          </div>
          {twoView && <TwoViewPanel onRecording={show} />}
        </section>

        <section>
          <div className="mb-3 flex items-center gap-2">
            <h2 className="mr-auto text-sm font-medium uppercase tracking-wider text-white/50">2 · 3D replay</h2>
            {import.meta.env.DEV && (
              <SessionPicker
                onRecording={(rec, name) => {
                  setRecording(rec)
                  setSession(name)
                }}
              />
            )}
            <span className="text-xs text-white/40">Demo walk:</span>
            <button className="btn btn-ghost" onClick={() => show(makeDemoRecording())}>
              Typical
            </button>
            <button
              className="btn btn-ghost"
              onClick={() => show(makeDemoRecording({ prostheticSide: 'right' }))}
            >
              Prosthetic (R)
            </button>
          </div>
          {import.meta.env.DEV && session && (
            <div className="mb-3">
              <TrackingSource key={session} session={session} onRecording={setRecording} />
            </div>
          )}
          {recording ? (
            <Suspense fallback={<div className="h-[520px] animate-pulse rounded-xl bg-white/5" />}>
              <LegReplay3D recording={recording} />
            </Suspense>
          ) : (
            <div className="grid h-[520px] place-items-center rounded-xl border border-dashed border-white/15 text-center text-sm text-white/40">
              <div>
                <p className="text-white/70">No recording yet</p>
                <p>Hit ● Record (or "Analyze whole clip") and walk across the frame.</p>
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  )
}

/** Dev only: reload a recording saved in debug-sessions/ (rebuilt with the current code). */
function SessionPicker({ onRecording }: { onRecording: (rec: Recording, session: string) => void }) {
  const [sessions, setSessions] = useState<string[]>([])
  const [status, setStatus] = useState<string | null>(null)
  const refresh = () => {
    listSessions().then(setSessions)
  }
  const load = async (name: string) => {
    if (!name) return
    setStatus('loading…')
    try {
      const { recording, kind } = await loadSession(name)
      if (recording) {
        onRecording(recording, name)
        setStatus(kind)
      } else setStatus('no usable frames')
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <span className="flex items-center gap-2">
      <select
        className="btn btn-ghost max-w-56"
        value=""
        onFocus={refresh}
        onMouseDown={refresh}
        onChange={(e) => load(e.target.value)}
        aria-label="saved session"
      >
        <option value="">Load saved session…</option>
        {sessions.map((n) => (
          <option key={n} value={n}>
            {new Date(n.replace(/^(\d+-\d+-\d+)-(\d+)-(\d+)-(\d+)$/, '$1T$2:$3:$4Z')).toLocaleString()}
          </option>
        ))}
      </select>
      {status && <span className="text-xs text-white/40">{status}</span>}
    </span>
  )
}
