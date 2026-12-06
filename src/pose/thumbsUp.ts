import { useEffect, useRef, useState, type RefObject } from 'react'
import { FilesetResolver, GestureRecognizer } from '@mediapipe/tasks-vision'
import type { Lm } from './cleanup'
import type { Side } from './landmarks'
import type { LivePoseFrame } from './useLivePose'
import { WASM_URL } from './usePoseLandmarker'

/**
 * "Thumbs up to start" for the walking capture.
 *
 * The person stands a few metres back so the camera sees them head to toe; at that distance
 * the hand is only ~50 px wide, too small for a hand detector run on the whole frame. So:
 *  1. the pose model (already running) says when a hand is raised: wrist above its elbow
 *  2. that hand is cropped around the wrist at full camera resolution
 *  3. Gemini looks at the close-up (plus a small whole frame for context) and says whether
 *     it's a thumbs up (POST /coach/gesture, ~1 s)
 *  4. MediaPipe's on-device gesture recognizer reads the same close-up, shown alongside and
 *     used on its own only when Gemini can't be reached
 */

export interface RaisedHand {
  side: Side
  /** crop square in video pixels */
  x: number
  y: number
  size: number
}

const ARM = { left: { elbow: 13, wrist: 15 }, right: { elbow: 14, wrist: 16 } } as const
const MIN_VIS = 0.4

/** The higher of the person's raised hands (wrist well above its elbow), in video pixels. */
export function raisedHand(img: Lm[], W: number, H: number): RaisedHand | null {
  let best: (RaisedHand & { lift: number }) | null = null
  for (const side of ['left', 'right'] as const) {
    const e = img[ARM[side].elbow]
    const w = img[ARM[side].wrist]
    if (!e || !w || e.visibility < MIN_VIS || w.visibility < MIN_VIS) continue
    const dx = (w.x - e.x) * W
    const dy = (w.y - e.y) * H
    const forearm = Math.hypot(dx, dy)
    if (forearm < 0.03 * H) continue
    const lift = -dy / forearm // 1 = forearm straight up
    // a thumbs up is often held across the chest, so only ask for the wrist a bit above the elbow
    if (lift < 0.25) continue
    // the hand sits just past the wrist, along the forearm
    const cx = w.x * W + 0.45 * dx
    const cy = w.y * H + 0.45 * dy
    const size = Math.min(Math.max(1.8 * forearm, 0.1 * H), H)
    const hand = { side, x: cx - size / 2, y: cy - size / 2, size, lift }
    if (!best || hand.lift > best.lift) best = hand
  }
  return best && { side: best.side, x: best.x, y: best.y, size: best.size }
}

/** JPEG close-up of the hand, upscaled so a small hand is still easy to read. */
export function cropHand(video: HTMLVideoElement, hand: RaisedHand, out = 320): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = c.height = out
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, out, out)
  // clamp to the frame, keeping the square's scale
  const W = video.videoWidth
  const H = video.videoHeight
  const sx = Math.max(0, hand.x)
  const sy = Math.max(0, hand.y)
  const sw = Math.min(W, hand.x + hand.size) - sx
  const sh = Math.min(H, hand.y + hand.size) - sy
  if (sw > 0 && sh > 0) {
    const k = out / hand.size
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(video, sx, sy, sw, sh, (sx - hand.x) * k, (sy - hand.y) * k, sw * k, sh * k)
  }
  return c
}

export function wholeFrame(video: HTMLVideoElement, width = 480): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = width
  c.height = Math.round((width * video.videoHeight) / Math.max(1, video.videoWidth))
  c.getContext('2d')!.drawImage(video, 0, 0, c.width, c.height)
  return c
}

// ---------- on-device gesture recognizer ----------

const GESTURE_MODEL =
  'https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/latest/gesture_recognizer.task'

let recognizer: Promise<GestureRecognizer | null> | null = null
function loadRecognizer() {
  recognizer ??= (async () => {
    try {
      const fileset = await FilesetResolver.forVisionTasks(WASM_URL)
      // CPU: small crops a few times a second, and the GPU is busy with the pose model
      return await GestureRecognizer.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: GESTURE_MODEL, delegate: 'CPU' },
        runningMode: 'IMAGE',
        numHands: 1,
      })
    } catch (e) {
      console.warn('On-device gesture recognizer unavailable', e)
      return null
    }
  })()
  return recognizer
}

export interface LocalGesture {
  /** MediaPipe's label: Thumb_Up, Open_Palm, Pointing_Up, Closed_Fist, Victory, … or None */
  gesture: string
  score: number
}

function readGesture(r: GestureRecognizer, crop: HTMLCanvasElement): LocalGesture {
  const top = r.recognize(crop).gestures[0]?.[0]
  return top ? { gesture: top.categoryName || 'None', score: top.score } : { gesture: 'No hand found', score: 0 }
}

// ---------- the gate ----------

export interface GeminiVerdict {
  thumbsUp: boolean
  confidence: number
  seen: string
  ms: number
}

export interface ThumbsUpStatus {
  phase: 'off' | 'watching' | 'hand-raised' | 'checking' | 'not-yet' | 'confirmed'
  hand: Side | null
  /** the last close-up that was checked (data URL) */
  crop: string | null
  local: LocalGesture | null
  gemini: GeminiVerdict | null
  /** Gemini couldn't be reached; the on-device recognizer decides */
  offline: boolean
  confirmedBy: 'gemini' | 'on-device' | null
}

const OFF: ThumbsUpStatus = { phase: 'off', hand: null, crop: null, local: null, gemini: null, offline: false, confirmedBy: null }

const TICK_MS = 200
/** hand held up this long before asking Gemini (skips a hand passing by the face) */
const HOLD_MS = 300
/** at most one Gemini check this often */
const CHECK_EVERY_MS = 900
const GEMINI_MIN_CONFIDENCE = 0.6
/** on-device only (offline): this many Thumb_Up reads in a row */
const LOCAL_STREAK = 3
const LOCAL_MIN_SCORE = 0.6
/** after Gemini fails, wait this long before trying it again */
const OFFLINE_RETRY_MS = 15_000

async function askGemini(images: string[]): Promise<GeminiVerdict | null> {
  try {
    const r = await fetch('/coach/gesture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ images }),
      signal: AbortSignal.timeout(12_000),
    })
    if (!r.ok) return null
    return (await r.json()) as GeminiVerdict
  } catch {
    return null
  }
}

/**
 * Watches for a thumbs up while `enabled`, and calls `onConfirmed` once per confirmation.
 * `pose` is the latest live pose frame (updated outside React).
 */
export function useThumbsUp(
  videoRef: RefObject<HTMLVideoElement | null>,
  pose: RefObject<LivePoseFrame | null>,
  { enabled, onConfirmed }: { enabled: boolean; onConfirmed: (s: ThumbsUpStatus) => void },
): ThumbsUpStatus {
  const [status, setStatus] = useState<ThumbsUpStatus>(OFF)
  const confirmRef = useRef(onConfirmed)
  useEffect(() => {
    confirmRef.current = onConfirmed
  }, [onConfirmed])

  useEffect(() => {
    if (!enabled) return
    let stopped = false
    let rec: GestureRecognizer | null = null
    void loadRecognizer().then((r) => (rec = r))

    let s: ThumbsUpStatus = { ...OFF, phase: 'watching' }
    const publish = (next: Partial<ThumbsUpStatus>) => {
      s = { ...s, ...next }
      if (!stopped) setStatus(s)
    }

    let raisedSince: number | null = null
    let lastCheck = 0
    let inFlight = false
    let offlineUntil = 0
    let localStreak = 0

    const confirm = (by: 'gemini' | 'on-device') => {
      publish({ phase: 'confirmed', confirmedBy: by })
      stopped = true
      confirmRef.current(s)
    }

    const id = setInterval(() => {
      if (stopped) return
      const video = videoRef.current
      const frame = pose.current
      const now = performance.now()
      const hand = video && frame && video.videoWidth ? raisedHand(frame.img, video.videoWidth, video.videoHeight) : null
      if (!video || !hand) {
        raisedSince = null
        localStreak = 0
        // keep Gemini's last "not yet" on screen for a moment while they adjust
        const holdNotYet = s.phase === 'not-yet' && now - lastCheck < 2500
        if (!holdNotYet && s.phase !== 'checking' && s.phase !== 'watching') publish({ phase: 'watching', hand: null, local: null })
        return
      }
      raisedSince ??= now
      const crop = cropHand(video, hand)
      const local = rec ? readGesture(rec, crop) : null
      localStreak = local?.gesture === 'Thumb_Up' && local.score >= LOCAL_MIN_SCORE ? localStreak + 1 : 0
      if (!inFlight) publish({ phase: s.phase === 'not-yet' ? 'not-yet' : 'hand-raised', hand: hand.side, local })
      else publish({ local })

      const offline = now < offlineUntil
      if (offline) {
        if (localStreak >= LOCAL_STREAK) {
          publish({ crop: crop.toDataURL('image/jpeg', 0.85) })
          confirm('on-device')
        }
        return
      }
      if (inFlight || now - raisedSince < HOLD_MS || now - lastCheck < CHECK_EVERY_MS) return
      inFlight = true
      lastCheck = now
      const cropUrl = crop.toDataURL('image/jpeg', 0.85)
      publish({ phase: 'checking', crop: cropUrl })
      void askGemini([cropUrl, wholeFrame(video).toDataURL('image/jpeg', 0.7)]).then((v) => {
        inFlight = false
        if (stopped) return
        if (!v) {
          offlineUntil = performance.now() + OFFLINE_RETRY_MS
          publish({ phase: 'hand-raised', offline: true })
          return
        }
        publish({ gemini: v, offline: false })
        if (v.thumbsUp && v.confidence >= GEMINI_MIN_CONFIDENCE) confirm('gemini')
        else publish({ phase: 'not-yet' })
      })
    }, TICK_MS)

    return () => {
      stopped = true
      clearInterval(id)
      setStatus(OFF)
    }
  }, [enabled, videoRef, pose])

  if (!enabled) return OFF
  return status.phase === 'off' ? { ...OFF, phase: 'watching' } : status
}
