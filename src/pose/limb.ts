import type { Side } from './landmarks'

/**
 * Who is in front of the camera, as far as tracking and gait analysis need to know.
 * Everything that differs between amputation levels hangs off this, so the same pipeline
 * gives tailored readings for each person instead of assuming one kind of prosthesis.
 */
export const AMPUTATION_LEVELS = ['transfemoral', 'transtibial', 'rotationplasty', 'unknown'] as const
export type AmputationLevel = (typeof AMPUTATION_LEVELS)[number]

export interface Limb {
  side: Side
  level: AmputationLevel
}

export interface LimbGeometry {
  /**
   * What bends at the "knee" landmark on the prosthetic side.
   *  - mechanical: a prosthetic knee joint (transfemoral), no muscle control of its own
   *  - anatomical: the person's own knee (transtibial)
   *  - ankle-as-knee: rotationplasty; the ankle is turned 180° and works as the knee, so
   *    pointing the foot straightens it and pulling the foot up bends it
   */
  knee: 'mechanical' | 'anatomical' | 'ankle-as-knee'
  /**
   * Shift of the tracked knee point along the thigh line, in shin lengths. Pose models put a
   * transfemoral knee at the bottom of the socket, where an anatomical knee would be; the
   * prosthesis bends lower down (~0.17 shin lengths on ProGait's clinician-checked labels).
   * Rotationplasty and transtibial knees are where the model looks for them, so no shift.
   */
  kneeShift: number
}

export const LIMB_GEOMETRY: Record<AmputationLevel, LimbGeometry> = {
  transfemoral: { knee: 'mechanical', kneeShift: 0.17 },
  transtibial: { knee: 'anatomical', kneeShift: 0 },
  rotationplasty: { knee: 'ankle-as-knee', kneeShift: 0 },
  unknown: { knee: 'anatomical', kneeShift: 0 },
}
