/** Dev-server session capture for the tracking lab (see the debugSessions plugin in vite.config.ts). */
import type { RawFrame } from './cleanup'
import type { Recording, Side } from './landmarks'
import { buildRecording } from './recording'
import { aboveKnee, buildTwoCamRecording } from './twoView'
import { applyLegIdentity, loadLegIdentity } from './legIdentity'

/** Dev server only: write a file of a recorded session to debug-sessions/<session>/ (see vite.config.ts). */
export function saveDebug(session: string, file: string, body: Blob | string) {
  return fetch(`/__debug/save?session=${session}&file=${file}`, { method: 'POST', body }).catch(() => {})
}
export const round4 = (_: string, v: unknown) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v)

export function videoMime() {
  // H.264 first: hardware-encoded on Macs, so recording doesn't slow the pose tracking down
  for (const m of ['video/webm;codecs=h264', 'video/mp4;codecs=avc1', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'])
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m
  return ''
}


/** Records a camera stream to a video blob (H.264 where available). */
export class StreamRecorder {
  private rec: MediaRecorder
  private chunks: Blob[] = []
  /** performance.now() seconds when recording started */
  readonly start: number

  constructor(stream: MediaStream, mime: string) {
    this.rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3_000_000 })
    this.rec.ondataavailable = (e) => {
      if (e.data.size) this.chunks.push(e.data)
    }
    this.rec.start(1000)
    this.start = performance.now() / 1000
  }

  /** stop and resolve with the video (and a file extension for it) */
  stop(): Promise<{ blob: Blob; ext: string }> {
    return new Promise((resolve) => {
      const done = () => {
        const type = this.rec.mimeType || 'video/webm'
        resolve({ blob: new Blob(this.chunks, { type }), ext: type.includes('mp4') ? 'mp4' : 'webm' })
      }
      if (this.rec.state === 'inactive') return done()
      this.rec.addEventListener('stop', done, { once: true })
      this.rec.stop()
    })
  }
}

/** a session folder name from the current time, e.g. 2026-12-05-16-23-10 */
export const sessionName = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')

/** saved sessions on the dev server, newest first */
export async function listSessions(): Promise<string[]> {
  const res = await fetch('/__debug/list').catch(() => null)
  return res?.ok ? res.json() : []
}

/**
 * Load a saved session and rebuild its 3-D recording from the raw tracking with the
 * current code (so fixes apply to old recordings too).
 */
export async function loadSession(name: string): Promise<{ recording: Recording | null; kind: 'single' | 'two-camera' }> {
  const res = await fetch(`/__debug/file?session=${name}&file=session.json`)
  if (!res.ok) throw new Error(`session ${name} not found`)
  const S = await res.json()
  const knee: Side | undefined = S.prostheticKnee ?? undefined
  const legs = await loadLegIdentity(name)
  const fix = (view: string, frames: RawFrame[]) => applyLegIdentity(frames, legs?.views[view]?.browser)
  if (S.kind === 'single') {
    const { recording } = buildRecording(fix('video', S.raw as RawFrame[]), { aspect: S.aspect, lifted: S.lifted, limb: aboveKnee(knee) })
    return { recording, kind: 'single' }
  }
  const raw = { side: fix('side', S.raw.side), front: fix('front', S.raw.front) }
  const { recording } = buildTwoCamRecording(raw, S.aspect, S.duration, knee, S.fps ?? 30)
  return { recording, kind: 'two-camera' }
}
