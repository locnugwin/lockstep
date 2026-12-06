/**
 * Native tracking results for a saved lab session (tools/native-track: the same pose models
 * as the browser plus the larger RTMPose-x, run on the Mac's GPU / Neural Engine over every
 * video frame). Converted to the browser's raw frames so the same clean-up and 3D build apply.
 */
import type { Lm, RawFrame } from './cleanup'
import type { Recording, Side } from './landmarks'
import { buildRecording } from './recording'
import { HALPE_TO_MP, liftToWorld } from './rtmpose'
import { aboveKnee, buildTwoCamRecording } from './twoView'
import { applyLegIdentity, type LegIdentity } from './legIdentity'

export interface NativeTrack {
  model: string
  /** seconds the native tracker took */
  seconds: number
  views: Record<string, { W: number; H: number; frames: [number, number[] | null][] }>
}

/** 26 Halpe keypoints (x, y normalised, score) → MediaPipe-33 layout, like the browser's model output */
function toMp(flat: number[]): Lm[] {
  const img: Lm[] = Array.from({ length: 33 }, () => ({ x: flat[0], y: flat[1], z: 0, visibility: 0 }))
  for (const [h, m] of HALPE_TO_MP)
    img[m] = { x: flat[h * 3], y: flat[h * 3 + 1], z: 0, visibility: Math.max(0, Math.min(1, flat[h * 3 + 2])) }
  return img
}

/** one camera's native frames on the session's clock (`shift` = when the video started on it) */
function rawFrames(view: NativeTrack['views'][string], shift: number): RawFrame[] {
  const aspect = view.W / view.H
  return view.frames.map(([t, flat]) => {
    if (!flat) return { t: t + shift, img: null, world: null }
    const img = toMp(flat)
    return { t: t + shift, img, world: liftToWorld(img, aspect) }
  })
}

/** The session's 3D rebuilt from native tracking instead of the live browser tracking. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- session.json is loosely typed
export function nativeRecording(S: any, N: NativeTrack, legs?: LegIdentity | null): Recording | null {
  const fix = (view: string, frames: RawFrame[]) => applyLegIdentity(frames, legs?.views[view]?.native)
  const knee: Side | undefined = S.prostheticKnee ?? undefined
  if (S.kind === 'single') {
    const v = N.views.video
    if (!v) return null
    return buildRecording(fix('video', rawFrames(v, 0)), { aspect: v.W / v.H, lifted: true, limb: aboveKnee(knee) }).recording
  }
  const { side, front } = N.views
  if (!side || !front) return null
  const shift = (v: 'side' | 'front') => (S.videoStart ? S.videoStart[v] - S.recStart : 0)
  const raw = { side: fix('side', rawFrames(side, shift('side'))), front: fix('front', rawFrames(front, shift('front'))) }
  const aspect = { side: side.W / side.H, front: front.W / front.H }
  // RTMPose keeps the knees apart: no knee rebuild
  return buildTwoCamRecording(raw, aspect, S.duration, knee, S.fps ?? 30, false).recording
}
