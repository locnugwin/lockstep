import type { MetricKey } from './types';

// mock home exercise program

export type Exercise = {
  id: string;
  name: string;
  category: 'strength' | 'mobility' | 'balance' | 'gait';
  howTo: string;
  /** one of reps / holdSeconds / minutes per set */
  dose: { sets: number; reps?: number; holdSeconds?: number; minutes?: number };
  daysPerWeek: number;
  /** measurements this exercise is meant to help, so findings can point at it */
  addresses: MetricKey[];
};

export type TrainingPlan = {
  id: string;
  title: string;
  prescribedBy: string;
  updatedAt: string;
  goals: string[];
  exercises: Exercise[];
};

export const DEMO_PLAN: TrainingPlan = {
  id: 'plan-demo',
  title: 'Rotationplasty home program',
  prescribedBy: 'Thomas Waller, PT',
  updatedAt: '2026-11-20',
  goals: [
    'Control the knee through stance without it giving way',
    'Bend the knee enough in swing to clear the foot without swinging the leg out',
    'Even step length and rhythm between both legs',
  ],
  exercises: [
    {
      id: 'band-knee-extension',
      name: 'Banded knee extension (push)',
      category: 'strength',
      howTo: 'Band looped around the foot. Press into the band to straighten the knee (pointing the foot), then return slowly.',
      dose: { sets: 3, reps: 15 },
      daysPerWeek: 5,
      addresses: ['stanceKneeGiveWay', 'nearFallEvents', 'stanceTimeSI', 'prostheticStancePct'],
    },
    {
      id: 'band-knee-flexion',
      name: 'Banded knee flexion (pull)',
      category: 'strength',
      howTo: 'Band anchored the other way. Pull against it to bend the knee (foot toward the shin), then return slowly.',
      dose: { sets: 3, reps: 15 },
      daysPerWeek: 5,
      addresses: ['swingKneeFlexionRatio', 'swingTimeSI', 'circumductionRatio', 'vaultingRatio', 'hipHikeDeg'],
    },
    {
      id: 'knee-range-stretch',
      name: 'Knee range stretch',
      category: 'mobility',
      howTo: 'Gently take the knee to the end of its bend, hold, then to the end of its straightening, hold.',
      dose: { sets: 2, holdSeconds: 30 },
      daysPerWeek: 7,
      addresses: ['swingKneeFlexionRatio', 'swingTimeSI', 'circumductionRatio', 'vaultingRatio'],
    },
    {
      id: 'band-side-steps',
      name: 'Banded side steps',
      category: 'strength',
      howTo: 'Band above the knees. Small steps sideways, keeping the trunk upright.',
      dose: { sets: 3, reps: 10 },
      daysPerWeek: 3,
      addresses: ['trunkLeanLateralDeg', 'stepWidthRatio'],
    },
    {
      id: 'bridges',
      name: 'Bridges',
      category: 'strength',
      howTo: 'Lying on your back, knees bent, lift the hips and lower slowly.',
      dose: { sets: 3, reps: 12 },
      daysPerWeek: 3,
      addresses: ['stepLengthSI', 'trunkLeanForwardDeg'],
    },
    {
      id: 'weight-shifts',
      name: 'Weight shifts at the counter',
      category: 'balance',
      howTo: 'Hands on a counter. Shift your weight onto the prosthetic side, hold, and come back to the middle.',
      dose: { sets: 1, minutes: 2 },
      daysPerWeek: 7,
      addresses: ['prostheticStancePct', 'stanceTimeSI', 'swayIndex'],
    },
    {
      id: 'single-leg-balance',
      name: 'Single-leg balance on the prosthetic side',
      category: 'balance',
      howTo: 'Next to a counter for support. Stand on the prosthetic side and hold.',
      dose: { sets: 3, holdSeconds: 20 },
      daysPerWeek: 4,
      addresses: ['stanceKneeGiveWay', 'swayIndex', 'nearFallEvents', 'prostheticStancePct'],
    },
    {
      id: 'even-steps',
      name: 'Even-step walking',
      category: 'gait',
      howTo: 'Walk along tape marks placed one even step apart, keeping a steady left-right rhythm.',
      dose: { sets: 1, minutes: 5 },
      daysPerWeek: 4,
      addresses: ['stepLengthSI', 'stepTimeCV', 'cadence', 'swingTimeSI'],
    },
  ],
};
