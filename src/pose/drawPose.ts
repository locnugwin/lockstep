import { PoseLandmarker } from '@mediapipe/tasks-vision'
import { LEG, LOWER_BODY, SIDE_COLORS } from './landmarks'

const LEFT_IDS = new Set<number>(Object.values(LEG.left))
const RIGHT_IDS = new Set<number>(Object.values(LEG.right))

/** Clean-up marks joints it couldn't repair with visibility 0: don't draw them. */
const HIDE_BELOW = 0.05

/**
 * Draws a MediaPipe-33 skeleton (body + legs, no face) onto a canvas sized to the video's
 * intrinsic resolution. Legs are coloured by side; joint dots by confidence.
 */
export function drawPose(
  ctx: CanvasRenderingContext2D,
  pts: { x: number; y: number; visibility: number }[],
  w: number,
  h: number,
) {
  const scale = Math.max(w, h) / 1000
  ctx.lineCap = 'round'

  for (const { start, end } of PoseLandmarker.POSE_CONNECTIONS) {
    if (start <= 10 || end <= 10) continue // skip face
    const a = pts[start]
    const b = pts[end]
    if (a.visibility < HIDE_BELOW || b.visibility < HIDE_BELOW) continue // known-bad joint
    const lower = LOWER_BODY.has(start) && LOWER_BODY.has(end)
    ctx.strokeStyle = lower
      ? LEFT_IDS.has(start)
        ? SIDE_COLORS.left
        : RIGHT_IDS.has(start)
          ? SIDE_COLORS.right
          : '#e5e7eb'
      : 'rgba(255,255,255,0.45)'
    ctx.lineWidth = (lower ? 5 : 3) * scale
    ctx.globalAlpha = Math.min(a.visibility, b.visibility) < 0.5 ? 0.35 : 1
    ctx.beginPath()
    ctx.moveTo(a.x * w, a.y * h)
    ctx.lineTo(b.x * w, b.y * h)
    ctx.stroke()
  }
  ctx.globalAlpha = 1

  pts.forEach((p, i) => {
    if (i <= 10 || p.visibility < HIDE_BELOW) return
    const lower = LOWER_BODY.has(i)
    const r = (lower ? 9 : 5) * scale
    // colour encodes confidence: red (unsure) → green (confident)
    ctx.fillStyle = `hsl(${Math.round(Math.max(0, Math.min(1, p.visibility)) * 120)} 90% 55%)`
    ctx.strokeStyle = 'rgba(0,0,0,0.7)'
    ctx.lineWidth = 2 * scale
    ctx.beginPath()
    ctx.arc(p.x * w, p.y * h, r, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  })
}
