import { useEffect, useRef, useState, type RefObject } from 'react'
import { FilesetResolver, GestureRecognizer } from '@mediapipe/tasks-vision'
import type { Lm } from './cleanup'
import type { Side } from './landmarks'
import { WASM_URL } from './usePoseLandmarker'

/**
 * "Thumbs up to start" for the walking capture.
 *
 * The person stands a few metres back so the camera sees them head to toe; at that distance
 * the hand is only ~50 px wide, too small for a hand detector run on the whole frame. So:
 *  1. the pose model (already running) says when a hand is raised and held still: wrist
 *     clearly above its elbow, at chest height or higher
 *  2. that hand is cropped around the wrist at full camera resolution
 *  3. MediaPipe's on-device gesture recognizer reads the close-up every tick. It is the
 *     gate: when it reads a thumbs up, Gemini is asked at once; while it confidently reads
 *     something else, Gemini is not asked; when it can't tell, Gemini is asked after a
 *     moment and then less and less often
 *  4. Gemini looks at that one close-up (POST /coach/gesture, ~1 s) and has the final say
 *  5. only when Gemini can't be reached, or is slow while the recognizer keeps reading a
 *     clear thumbs up, does the recognizer decide on its own
 */

export interface RaisedHand {
  side: Side
  /** crop square in video pixels */
  x: number
  y: number
  size: number
}

const ARM = {
  left: { shoulder: 11, elbow: 13, wrist: 15, hip: 23 },
  right: { shoulder: 12, elbow: 14, wrist: 16, hip: 24 },
} as const
const MIN_VIS = 0.3
/** forearm at least this far above horizontal (0.25 = 15°): the wrist above the elbow */
const MIN_LIFT = 0.25
/** the wrist no lower than this far down the torso from the shoulder (about belly height or above) */
const MAX_DROP = 0.75

/**
 * A raised hand (forearm pointing up, hand at chest height or above), in video pixels: the
 * higher one, or `prefer` while it stays up. With both hands up (two thumbs up) the higher one
 * can change from frame to frame; sticking to one keeps the close-up still.
 */
export function raisedHand(img: Lm[], W: number, H: number, prefer?: Side | null): RaisedHand | null {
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
    if (lift < MIN_LIFT) continue
    // a hand swinging by the hip or resting on it is not a signal: it has to be up by the chest
    const s = img[ARM[side].shoulder]
    const hip = img[ARM[side].hip]
    const torso = s && hip && s.visibility >= 0.4 && hip.visibility >= 0.4 ? Math.abs(hip.y - s.y) * H : 0
    if (s && s.visibility >= 0.4 && (w.y - s.y) * H > (torso ? MAX_DROP * torso : forearm)) continue
    // the hand sits just past the wrist, along the forearm; a forearm pointing at the camera
    // looks short, so the torso sets a floor for the crop
    const cx = w.x * W + 0.45 * dx
    const cy = w.y * H + 0.45 * dy
    const size = Math.min(Math.max(1.6 * Math.max(forearm, 0.42 * torso), 0.1 * H), H)
    const hand = { side, x: cx - size / 2, y: cy - size / 2, size, lift: side === prefer ? Infinity : lift }
    if (!best || hand.lift > best.lift) best = hand
  }
  return best && { side: best.side, x: best.x, y: best.y, size: best.size }
}

/** px of the close-up sent to Gemini (and read on the device) */
const CROP_PX = 256

/** Close-up of the hand, upscaled so a small hand is still easy to read. Draws into `into` when given. */
export function cropHand(video: HTMLVideoElement, hand: RaisedHand, out = CROP_PX, into?: HTMLCanvasElement): HTMLCanvasElement {
  const c = into ?? document.createElement('canvas')
  if (c.width !== out || c.height !== out) c.width = c.height = out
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

// ---------- when to ask Gemini ----------

/** hand held this still, this long, before anything is asked (skips a hand passing by the face) */
const STILL_MS = 150
/** moving further than this (in crop sizes) restarts the stillness clock */
const STILL_MOVE = 0.5
/** the pose can drop a frame or two: the hand counts as lowered only after this long without it */
const LOWER_GRACE_MS = 400
/** recognizer reads Thumb_Up at least this surely, this many ticks in a row: ask Gemini at once */
const THUMB_MIN_SCORE = 0.4
const THUMB_STREAK = 2
/** recognizer is sure it is something else: don't ask. A far-away thumbs up often reads as a fist, so a fist needs more */
const OTHER_MIN_SCORE = 0.75
const FIST_MIN_SCORE = 0.92
const OTHER_GESTURES = new Set(['Open_Palm', 'Victory', 'Pointing_Up', 'Thumb_Down', 'ILoveYou', 'Closed_Fist'])
/** recognizer can't tell but a hand stays raised: ask after this long, then wait longer each time */
const UNSURE_FIRST_MS = 600
const UNSURE_BACKOFF_MS = [1200, 2000, 3000]
/** after Gemini says no, leave it alone this long (unless the recognizer newly reads a thumbs up) */
const AFTER_NO_MS = 1000
/** two asks are never closer than this */
const MIN_GAP_MS = 700
/** hard cap on uploads */
const MAX_ASKS_PER_MIN = 20
/** Gemini taking this long while the recognizer keeps reading a clear thumbs up: the recognizer decides */
const SLOW_MS = 1500
const STRONG_MIN_SCORE = 0.7
/** on-device only: this many Thumb_Up reads in a row */
const LOCAL_STREAK = 3
const LOCAL_MIN_SCORE = 0.6
/** after Gemini fails, wait this long before trying it again */
const OFFLINE_RETRY_MS = 15_000

export interface GateInput {
  /** ms on any steady clock */
  now: number
  /** the raised hand's crop square (any units), or null when no hand is raised */
  hand: { x: number; y: number; size: number } | null
  /** what the on-device recognizer reads in the crop; null while it is not loaded */
  local: LocalGesture | null
}

export interface GateDecision {
  /** send the current close-up to Gemini now (the gate counts it as in flight until `answer`) */
  ask: boolean
  /** the recognizer decides on its own: Gemini is unreachable, or slow while the thumbs up is clear */
  confirm: boolean
  /** a hand is up (allowing for a dropped frame or two) */
  raised: boolean
}

/**
 * Decides when a close-up is worth sending to Gemini. No camera, timers or network in here,
 * so it can be stepped through in a test: feed it every tick, tell it each answer.
 */
export class ThumbsGate {
  private lastSeen: number | null = null
  private raisedSince: number | null = null
  private still: { x: number; y: number; since: number } | null = null
  private thumbStreak = 0
  private thumbSince = 0
  private strongStreak = 0
  private localStreak = 0
  private unsureAsks = 0
  private askedAt: number | null = null
  private inFlight = false
  private lastNo: number | null = null
  private offlineUntil = 0
  /** times of the asks in the last minute, for the cap */
  private asks: number[] = []
  private sent = 0

  /** Gemini has been unreachable recently: the recognizer is deciding */
  offline(now: number) {
    return now < this.offlineUntil
  }
  get checking() {
    return this.inFlight
  }
  /** uploads so far */
  get uploads() {
    return this.sent
  }

  tick({ now, hand, local }: GateInput): GateDecision {
    if (!hand) {
      const raised = this.lastSeen !== null && now - this.lastSeen < LOWER_GRACE_MS
      if (!raised) this.lower()
      return { ask: false, confirm: false, raised }
    }
    this.lastSeen = now
    this.raisedSince ??= now
    const cx = hand.x + hand.size / 2
    const cy = hand.y + hand.size / 2
    if (!this.still || Math.hypot(cx - this.still.x, cy - this.still.y) > STILL_MOVE * hand.size) this.still = { x: cx, y: cy, since: now }
    const heldStill = now - this.still.since >= STILL_MS

    const thumb = local?.gesture === 'Thumb_Up'
    if (thumb && local.score >= THUMB_MIN_SCORE) {
      if (this.thumbStreak === 0) this.thumbSince = now
      this.thumbStreak++
    } else this.thumbStreak = 0
    this.strongStreak = thumb && local.score >= STRONG_MIN_SCORE ? this.strongStreak + 1 : 0
    this.localStreak = thumb && local.score >= LOCAL_MIN_SCORE ? this.localStreak + 1 : 0
    const other = !!local && OTHER_GESTURES.has(local.gesture) && local.score >= (local.gesture === 'Closed_Fist' ? FIST_MIN_SCORE : OTHER_MIN_SCORE)

    const quiet = { ask: false, confirm: false, raised: true }
    // the recognizer reading a clear thumbs up several times running is enough on its own
    if (this.strongStreak >= LOCAL_STREAK) return { ...quiet, confirm: true }
    if (this.offline(now)) return { ...quiet, confirm: this.localStreak >= LOCAL_STREAK }
    if (this.inFlight) return { ...quiet, confirm: now - (this.askedAt ?? now) > SLOW_MS && this.strongStreak >= LOCAL_STREAK }
    if (!heldStill) return quiet
    if (this.askedAt !== null && now - this.askedAt < MIN_GAP_MS) return quiet
    while (this.asks.length && now - this.asks[0] >= 60_000) this.asks.shift()
    if (this.asks.length >= MAX_ASKS_PER_MIN) return quiet

    let ask = false
    if (this.thumbStreak >= THUMB_STREAK) {
      // at once; after a "no" only when the thumbs up is new, or enough time has passed
      ask = this.lastNo === null || this.thumbSince > this.lastNo || now - this.lastNo >= AFTER_NO_MS
    } else if (!other && this.thumbStreak === 0) {
      // can't tell from here: ask after a moment, then back off
      const wait = this.unsureAsks === 0 ? UNSURE_FIRST_MS : UNSURE_BACKOFF_MS[Math.min(this.unsureAsks - 1, UNSURE_BACKOFF_MS.length - 1)]
      const since = this.unsureAsks === 0 || this.askedAt === null ? this.raisedSince : this.askedAt
      ask = now - since >= wait && (this.lastNo === null || now - this.lastNo >= AFTER_NO_MS)
      if (ask) this.unsureAsks++
    }
    if (!ask) return quiet
    this.inFlight = true
    this.askedAt = now
    this.asks.push(now)
    this.sent++
    return { ask: true, confirm: false, raised: true }
  }

  /** Gemini's answer to the last ask: 'no', or 'unreachable' when the request failed (a yes ends the watch) */
  answer(now: number, verdict: 'no' | 'unreachable') {
    this.inFlight = false
    if (verdict === 'no') this.lastNo = now
    else this.offlineUntil = now + OFFLINE_RETRY_MS
  }

  private lower() {
    this.lastSeen = null
    this.raisedSince = null
    this.still = null
    this.thumbStreak = 0
    this.strongStreak = 0
    this.localStreak = 0
    this.unsureAsks = 0
  }
}

// ---------- the hook ----------

export interface GeminiVerdict {
  thumbsUp: boolean
  confidence: number
  seen: string
  ms: number
}

export interface ThumbsUpStatus {
  /**
   * watching: no hand up · hand-raised: a hand is up, nothing asked yet · checking: Gemini is
   * looking · not-yet: Gemini said it is not a thumbs up (stays while the hand is up, and a
   * moment after) · confirmed: go
   */
  phase: 'off' | 'watching' | 'hand-raised' | 'checking' | 'not-yet' | 'confirmed'
  hand: Side | null
  /** the last close-up that was checked (data URL) */
  crop: string | null
  local: LocalGesture | null
  gemini: GeminiVerdict | null
  /** Gemini couldn't be reached; the on-device recognizer decides */
  offline: boolean
  confirmedBy: 'gemini' | 'on-device' | null
  /** close-ups sent to Gemini since watching began */
  uploads: number
}

const OFF: ThumbsUpStatus = { phase: 'off', hand: null, crop: null, local: null, gemini: null, offline: false, confirmedBy: null, uploads: 0 }

const TICK_MS = 150
const GEMINI_MIN_CONFIDENCE = 0.45
/** give up on a request after this long (the gate then treats Gemini as unreachable for a while) */
const REQUEST_TIMEOUT_MS = 6000
/** keep "not a thumbs up yet" on screen this long after the hand goes down */
const NOT_YET_HOLD_MS = 2500
const JPEG_QUALITY = 0.8

async function askGemini(image: string, signal: AbortSignal): Promise<GeminiVerdict | null> {
  try {
    const r = await fetch('/coach/gesture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
    if (!r.ok) return null
    return (await r.json()) as GeminiVerdict
  } catch {
    return null
  }
}

/**
 * Watches for a thumbs up while `enabled`, and calls `onConfirmed` once per confirmation.
 * `pose` is the latest live pose (updated outside React): image landmarks in the MediaPipe-33
 * layout, null when no one is in view. Disabling it cancels any check in flight.
 */
export function useThumbsUp(
  videoRef: RefObject<HTMLVideoElement | null>,
  pose: RefObject<{ img: Lm[] } | null>,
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

    const gate = new ThumbsGate()
    const cancel = new AbortController()
    // one canvas for every tick's close-up, read by the recognizer and sent to Gemini
    const canvas = document.createElement('canvas')
    let s: ThumbsUpStatus = { ...OFF, phase: 'watching' }
    const publish = (next: Partial<ThumbsUpStatus>) => {
      // skip the re-render when nothing visible changed (most ticks)
      let changed = false
      for (const k of Object.keys(next) as (keyof ThumbsUpStatus)[]) {
        const a = s[k]
        const b = next[k]
        const same = k === 'local' ? (a as LocalGesture | null)?.gesture === (b as LocalGesture | null)?.gesture && Math.abs(((a as LocalGesture | null)?.score ?? 0) - ((b as LocalGesture | null)?.score ?? 0)) < 0.05 : a === b
        if (!same) changed = true
      }
      if (!changed) return
      s = { ...s, ...next }
      if (!stopped) setStatus(s)
    }
    /** when Gemini last said no */
    let saidNoAt = -Infinity

    const confirm = (by: 'gemini' | 'on-device') => {
      publish({ phase: 'confirmed', confirmedBy: by })
      stopped = true
      cancel.abort()
      clearInterval(id)
      confirmRef.current(s)
    }

    const id = setInterval(() => {
      if (stopped) return
      const video = videoRef.current
      const frame = pose.current
      const now = performance.now()
      const hand = video && frame && video.videoWidth ? raisedHand(frame.img, video.videoWidth, video.videoHeight, s.hand) : null
      let local: LocalGesture | null = null
      if (video && hand) {
        cropHand(video, hand, CROP_PX, canvas)
        if (rec) local = readGesture(rec, canvas)
      }
      const decision = gate.tick({ now, hand, local })
      const offline = gate.offline(now)

      if (!decision.raised) {
        // keep Gemini's last "not yet" on screen for a moment while they adjust
        const holdNotYet = s.phase === 'not-yet' && now - saidNoAt < NOT_YET_HOLD_MS
        if (!gate.checking && !holdNotYet) publish({ phase: 'watching', hand: null, local: null, offline })
        return
      }
      if (!hand) return // a dropped frame: wait for the next one
      publish({ hand: hand.side, local, offline, ...(gate.checking && !decision.ask ? {} : { phase: s.phase === 'not-yet' ? 'not-yet' : 'hand-raised' }) })

      if (decision.confirm) {
        // Gemini is unreachable or slow, and the recognizer has read a clear thumbs up several times running
        publish({ crop: canvas.toDataURL('image/jpeg', JPEG_QUALITY) })
        confirm('on-device')
        return
      }
      if (!decision.ask) return
      const image = canvas.toDataURL('image/jpeg', JPEG_QUALITY)
      publish({ phase: 'checking', crop: image, uploads: gate.uploads })
      void askGemini(image, cancel.signal).then((v) => {
        if (stopped) return
        const at = performance.now()
        if (!v) {
          gate.answer(at, 'unreachable')
          publish({ phase: 'hand-raised', offline: true })
          return
        }
        publish({ gemini: v, offline: false })
        if (v.thumbsUp && v.confidence >= GEMINI_MIN_CONFIDENCE) confirm('gemini')
        else {
          gate.answer(at, 'no')
          saidNoAt = at
          publish({ phase: 'not-yet' })
        }
      })
    }, TICK_MS)

    return () => {
      stopped = true
      clearInterval(id)
      cancel.abort()
      setStatus(OFF)
    }
  }, [enabled, videoRef, pose])

  if (!enabled) return OFF
  return status.phase === 'off' ? { ...OFF, phase: 'watching' } : status
}
