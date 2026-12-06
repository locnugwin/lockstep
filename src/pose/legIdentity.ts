/**
 * Leg labels corrected from appearance (tools/native-track/legid.py writes legs.json for a
 * saved session): when the two legs look different, e.g. a prosthetic pylon next to a natural
 * shin, the video says which leg is which even where the pose model mixed them up.
 * Per frame: 0 as tracked, 1 knees swapped, 2 feet swapped, 3 both; null = no evidence.
 */
import type { RawFrame } from './cleanup'

export interface LegIdentity {
  separation: Record<string, number>
  views: Record<string, { native?: (number | null)[]; browser?: (number | null)[] }>
}

const KNEES: [number, number][] = [[25, 26]]
const FEET: [number, number][] = [
  [27, 28],
  [29, 30],
  [31, 32],
]

/** frames with their leg labels put right (MediaPipe-33 layout); frames without evidence unchanged */
export function applyLegIdentity(frames: RawFrame[], states: (number | null)[] | undefined): RawFrame[] {
  if (!states?.length) return frames
  return frames.map((f, i) => {
    const s = states[i]
    if (!s || !f.img) return f
    const img = f.img.slice()
    const swap = (pairs: [number, number][]) => {
      for (const [a, b] of pairs) [img[a], img[b]] = [img[b], img[a]]
    }
    if (s & 1) swap(KNEES)
    if (s & 2) swap(FEET)
    return { ...f, img }
  })
}

/** legs.json of a saved session, if the native tracker has made one */
export async function loadLegIdentity(session: string): Promise<LegIdentity | null> {
  const res = await fetch(`/__debug/file?session=${session}&file=legs.json`).catch(() => null)
  if (!res?.ok) return null
  return (await res.json().catch(() => null)) as LegIdentity | null
}
