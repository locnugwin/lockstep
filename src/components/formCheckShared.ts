import type { Deviation, DeviationKind } from '@/pose/deviations'

/** colours and names shared by the form check's panel, 3D markers and knee chart */
export const ISSUE_COLOR: Record<DeviationKind, string> = { kneeBuckle: '#ff4d6d', circumduction: '#c084fc' }
export const ISSUE_NAME: Record<DeviationKind, string> = { kneeBuckle: 'Knee buckle', circumduction: 'Swinging out' }
/** the "how it should look" body */
export const CORRECTED_COLOR = '#38bdf8'

export type FormView = 'off' | 'overlay' | 'side'
export type Practice = 'none' | 'buckle' | 'swing'

/** how far beside you (to the right on screen) the corrected body stands in side-by-side view (m) */
export const SIDE_BY_SIDE_M = 0.9

export const issueKey = (d: Deviation) => `${d.kind}-${d.side}-${d.t0.toFixed(2)}`

