import { lazy, Suspense, useState } from 'react'
import PoseTracker from '@/components/PoseTracker'
import TwoViewPanel from '@/components/TwoViewPanel'
import LiveTwoCam from '@/components/LiveTwoCam'
import type { Recording } from '@/pose/landmarks'
import { makeDemoRecording } from '@/pose/demoGait'

// three.js is heavy; only load it once there's something to replay.
const LegReplay3D = lazy(() => import('@/components/LegReplay3D'))

export default function TrackingLabPage() {
  const [recording, setRecording] = useState<Recording | null>(null)
  // the two-camera panel loads its own model instance, so only mount it on request
  const [twoView, setTwoView] = useState(false)
  const [twoCam, setTwoCam] = useState(false)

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
          <PoseTracker onRecording={setRecording} />

          <div className="mb-3 mt-8 flex items-center gap-2">
            <h2 className="mr-auto text-sm font-medium uppercase tracking-wider text-white/50">
              Live two-camera 3D <span className="normal-case tracking-normal text-white/30">(phone + laptop)</span>
            </h2>
            <button className="btn btn-ghost" onClick={() => setTwoCam((v) => !v)}>
              {twoCam ? 'Hide' : 'Add second camera'}
            </button>
          </div>
          {twoCam && <LiveTwoCam onRecording={setRecording} />}

          <div className="mb-3 mt-8 flex items-center gap-2">
            <h2 className="mr-auto text-sm font-medium uppercase tracking-wider text-white/50">
              3 · Two-camera 3D <span className="normal-case tracking-normal text-white/30">(upload side + front clips)</span>
            </h2>
            <button className="btn btn-ghost" onClick={() => setTwoView((v) => !v)}>
              {twoView ? 'Hide' : 'Open'}
            </button>
          </div>
          {twoView && <TwoViewPanel onRecording={setRecording} />}
        </section>

        <section>
          <div className="mb-3 flex items-center gap-2">
            <h2 className="mr-auto text-sm font-medium uppercase tracking-wider text-white/50">2 · 3D replay</h2>
            <span className="text-xs text-white/40">Demo walk:</span>
            <button className="btn btn-ghost" onClick={() => setRecording(makeDemoRecording())}>
              Typical
            </button>
            <button
              className="btn btn-ghost"
              onClick={() => setRecording(makeDemoRecording({ prostheticSide: 'right' }))}
            >
              Prosthetic (R)
            </button>
          </div>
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
