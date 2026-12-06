import { useEffect, useRef, useState } from 'react'
import type { Recording } from '@/pose/landmarks'
import { loadSession } from '@/pose/debugSession'
import { nativeRecording, type NativeTrack } from '@/pose/nativeSession'
import { loadLegIdentity } from '@/pose/legIdentity'

/** the native tracker's status endpoint (tools/native-track/server.py, `npm run native`) */
const NATIVE_STATUS = 'http://localhost:5200/status'
const NATIVE_MODEL = 'x'

type Source = 'browser' | 'native'
interface NativeStatus {
  ready: boolean
  session: string | null
  progress: number
  done: Record<string, number>
  failed: Record<string, string>
}

/**
 * Dev only: switch the 3D replay of a saved session between the browser's live tracking and
 * the native tracker's (larger RTMPose-x model on every video frame, run on this computer's
 * GPU / Neural Engine in the background as soon as the recording is saved).
 */
export default function TrackingSource({ session, onRecording }: { session: string; onRecording: (rec: Recording) => void }) {
  const [source, setSource] = useState<Source>('browser')
  const [status, setStatus] = useState<NativeStatus | null | 'offline'>(null)
  const [nativeReady, setNativeReady] = useState<{ seconds: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // both 3D builds, once made (the page remounts this per session: key={session})
  const cache = useRef<{ browser?: Recording; native?: Recording }>({})

  // poll until the native tracking for this session exists
  useEffect(() => {
    if (nativeReady) return
    let stop = false
    let timer = 0
    const check = async () => {
      const file = await fetch(`/__debug/file?session=${session}&file=native-${NATIVE_MODEL}.json`).catch(() => null)
      if (stop) return
      if (file?.ok) {
        const N = (await file.json()) as NativeTrack
        if (!stop) setNativeReady({ seconds: N.seconds })
        return
      }
      const st = await fetch(NATIVE_STATUS)
        .then((r) => r.json() as Promise<NativeStatus>)
        .catch(() => 'offline' as const)
      if (stop) return
      setStatus(st)
      timer = window.setTimeout(check, 1000)
    }
    void check()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [session, nativeReady])

  const pick = async (s: Source) => {
    if (s === source) return
    setError(null)
    try {
      const c = cache.current
      let rec = s === 'native' ? c.native : c.browser
      if (!rec) {
        if (s === 'browser') rec = (await loadSession(session)).recording ?? undefined
        else {
          const [S, N] = await Promise.all(
            ['session.json', `native-${NATIVE_MODEL}.json`].map((f) =>
              fetch(`/__debug/file?session=${session}&file=${f}`).then((r) => r.json()),
            ),
          )
          rec = nativeRecording(S, N as NativeTrack, await loadLegIdentity(session)) ?? undefined
        }
        if (!rec) throw new Error('not enough tracked frames')
        c[s] = rec
      }
      setSource(s)
      onRecording(rec)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  let note: string
  if (nativeReady) note = `tracked in ${nativeReady.seconds.toFixed(0)} s`
  else if (status === 'offline') note = 'native tracker not running (npm run native)'
  else if (status?.failed[session]) note = `native tracking failed: ${status.failed[session]}`
  else if (status?.session === session) note = `tracking… ${Math.round(status.progress * 100)}%`
  else if (status && !status.ready) note = 'native tracker loading models…'
  else note = 'waiting for the videos…'

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-white/50">
      <span>Tracking:</span>
      <div className="inline-flex overflow-hidden rounded-lg border border-white/15">
        <button
          className={`px-2.5 py-1 ${source === 'browser' ? 'bg-cyan-500/20 text-cyan-300' : 'hover:bg-white/5'}`}
          onClick={() => pick('browser')}
          title="What the browser tracked live during the recording"
        >
          Live (browser)
        </button>
        <button
          className={`border-l border-white/15 px-2.5 py-1 disabled:opacity-40 ${source === 'native' ? 'bg-cyan-500/20 text-cyan-300' : 'hover:bg-white/5'}`}
          onClick={() => pick('native')}
          disabled={!nativeReady}
          title="Larger pose model (RTMPose-x) on every frame of the saved videos, run natively on this computer"
        >
          Accurate (native)
        </button>
      </div>
      <span>{note}</span>
      {error && <span className="text-red-400">{error}</span>}
    </div>
  )
}
