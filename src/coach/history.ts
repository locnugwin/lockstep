import type { MetricKey } from './types';

/** A finished earlier session, summarised for comparison. */
export type PastSession = {
  id: string;
  date: string;
  steps: number;
  values: Partial<Record<MetricKey, number>>;
  note: string;
};

/** Mock history for the demo user: steady progress since the band work started. */
export const DEMO_HISTORY: PastSession[] = [
  {
    id: 'past-2026-11-14',
    date: '2026-11-14',
    steps: 38,
    values: {
      walkingSpeed: 0.78, cadence: 96, stepLengthSI: 14.2, stanceTimeSI: 12.5, swingTimeSI: 15.1,
      prostheticStancePct: 58, swingKneeFlexionRatio: 0.52, stanceKneeGiveWay: 2, stepTimeCV: 0.09,
    },
    note: 'First session after starting the banded knee exercises.',
  },
  {
    id: 'past-2026-11-25',
    date: '2026-11-25',
    steps: 44,
    values: {
      walkingSpeed: 0.83, cadence: 100, stepLengthSI: 11.0, stanceTimeSI: 9.8, swingTimeSI: 13.4,
      prostheticStancePct: 61, swingKneeFlexionRatio: 0.57, stanceKneeGiveWay: 1, stepTimeCV: 0.07,
    },
    note: 'Knee bend in swing improving; one give-way late in the walk.',
  },
];
