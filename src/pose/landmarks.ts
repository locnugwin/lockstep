import type { Limb } from './limb'

// MediaPipe Pose landmark indices (subject's own left/right).
export const LM = {
  L_SHOULDER: 11,
  R_SHOULDER: 12,
  L_HIP: 23,
  R_HIP: 24,
  L_KNEE: 25,
  R_KNEE: 26,
  L_ANKLE: 27,
  R_ANKLE: 28,
  L_HEEL: 29,
  R_HEEL: 30,
  L_TOE: 31, // "foot index"
  R_TOE: 32,
} as const

export type Side = 'left' | 'right'

export const SIDE_COLORS = { left: '#22d3ee', right: '#fb923c' } as const

export const LEG: Record<Side, { hip: number; knee: number; ankle: number; heel: number; toe: number }> = {
  left: { hip: LM.L_HIP, knee: LM.L_KNEE, ankle: LM.L_ANKLE, heel: LM.L_HEEL, toe: LM.L_TOE },
  right: { hip: LM.R_HIP, knee: LM.R_KNEE, ankle: LM.R_ANKLE, heel: LM.R_HEEL, toe: LM.R_TOE },
}

/** Landmarks we care about for gait; drawn larger on the overlay. */
export const LOWER_BODY = new Set<number>(
  Object.values(LEG).flatMap((l) => Object.values(l)),
)

/** [x, y, z, visibility] */
export type Point = [number, number, number, number]

export interface PoseFrame {
  /** seconds since recording started */
  t: number
  /** MediaPipe world landmarks: metres, origin at hip centre, y down. */
  world: Point[]
  /**
   * Joint angles are unreliable here: the legs were partly out of frame, or (one camera
   * only) the walker faced the camera or turned, so the knee bend lay along the camera's
   * line of sight and couldn't be measured.
   */
  lowConfidence?: boolean
}

export interface Recording {
  frames: PoseFrame[]
  duration: number
  createdAt: number
  /** Known prosthetic side, if any (pre-selects the 3D rig). */
  prostheticSide?: Side
  /** Prosthetic side and amputation level, when the person is known (drives gait analysis). */
  limb?: Limb
  /**
   * The same take before any 3-D clean-up (no resampling, smoothing, fixed bones, steadied
   * pelvis or rebuilt feet), on the same clock: for comparing against the raw tracking.
   */
  raw?: PoseFrame[]
}

/** Interior angle at b (degrees) for the 3D points a-b-c. */
export function angleAt(a: Point, b: Point, c: Point): number {
  const v1 = [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  const v2 = [c[0] - b[0], c[1] - b[1], c[2] - b[2]]
  const dot = v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]
  const n1 = Math.hypot(v1[0], v1[1], v1[2])
  const n2 = Math.hypot(v2[0], v2[1], v2[2])
  if (n1 === 0 || n2 === 0) return NaN
  return (Math.acos(Math.min(1, Math.max(-1, dot / (n1 * n2)))) * 180) / Math.PI
}

/** Knee flexion in degrees (0 = straight leg). */
export function kneeFlexion(pts: Point[], side: Side): number {
  const l = LEG[side]
  return 180 - angleAt(pts[l.hip], pts[l.knee], pts[l.ankle])
}

/** Hip flexion relative to the trunk (0 = standing straight). */
export function hipFlexion(pts: Point[], side: Side): number {
  const l = LEG[side]
  const shoulder = side === 'left' ? LM.L_SHOULDER : LM.R_SHOULDER
  return 180 - angleAt(pts[shoulder], pts[l.hip], pts[l.knee])
}
