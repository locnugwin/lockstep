import { z } from 'zod';
import type { AmputationLevel } from '../pose/limb';

export type { AmputationLevel };

// metrics

export const METRIC_KEYS = [
  // step length w/ side view
  'stepLengthSI', // % difference in step length
  // walking speed w/ side view
  'walkingSpeed', // m/s
  'cadence', // steps per minute
  // stance phase w/ side view
  'stanceTimeSI', // % difference in stance time
  'prostheticStancePct', // % spent on prosthetic leg
  // swing phase w/ side view
  'swingTimeSI', // % difference in swing time
  // knee w/ side view
  'swingKneeFlexionRatio', // peak swing knee bend, prosthetic ÷ sound side
  'stanceKneeGiveWay', // prosthetic knee giving way while standing on it
  // compensation patterns
  'trunkLeanLateralDeg', // front view (lean toward prosthetic side)
  'trunkLeanForwardDeg', // side view (leaning forward)
  'hipHikeDeg', // front view
  'circumductionRatio', // front view (swinging outward)
  'vaultingRatio', // side view (heel rise during prosthetic swing)
  'stepWidthRatio', // front view (ankle spacing)
  // stability w/ any view
  'stepTimeCV', // step-to-step timing variability
  'hesitationCount', // pauses mid-walk
  'nearFallEvents', // stumbles or sudden buckling
  'swayIndex', // sway
] as const;

export type MetricKey = (typeof METRIC_KEYS)[number];

// only determined when side is known
export const SIDE_SPECIFIC: ReadonlySet<MetricKey> = new Set([
  'prostheticStancePct',
  'trunkLeanLateralDeg',
  'hipHikeDeg',
  'circumductionRatio',
  'vaultingRatio',
  'swingKneeFlexionRatio',
  'stanceKneeGiveWay',
]);

export const metricValueSchema = z.object({
  value: z.number(),
  confidence: z.number().min(0).max(1),
});

export const metricSnapshotSchema = z.object({
  ts: z.string().describe('ISO timestamp'),
  view: z.enum(['side', 'front']),
  steps: z.number().int().min(0).optional(),
  values: z.partialRecord(z.enum(METRIC_KEYS), metricValueSchema),
});
export type MetricSnapshot = z.infer<typeof metricSnapshotSchema>;

// camera status

export const cameraStatusSchema = z.object({
  ts: z.string(),
  personInFrame: z.boolean(),
  view: z.enum(['side', 'front', 'unknown']),
  visible: z.object({
    shoulders: z.boolean(),
    hips: z.boolean(),
    knees: z.boolean(),
    ankles: z.boolean(),
    feet: z.boolean(),
  }),
  lighting: z.enum(['good', 'dim', 'backlit']),
  distance: z.enum(['too-close', 'ok', 'too-far']),
});
export type CameraStatus = z.infer<typeof cameraStatusSchema>;

// people

export type Side = 'left' | 'right';

export type Profile = {
  userId: string;
  firstName: string;
  /** how the first name sounds, spelled so a text-to-speech voice gets it right ("Lock" for Loc) */
  saidAs?: string;
  /** drives knee tracking, which playbook readings apply, and the coach's framing (see pose/limb) */
  amputationLevel: AmputationLevel;
  /** side-specific feedback is hidden while this is null */
  prostheticSide: Side | null;
  prosthesis: string | null;
  assistiveDevice: 'none' | 'cane' | 'crutches' | 'walker';
  therapist: string | null;
  prosthetist: string | null;
};

// playbook

export type PlaybookEntry = {
  id: string;
  title: string;
  area: FocusArea;
  /** amputation levels this reading applies to; omit for all */
  levels?: AmputationLevel[];
  plainLanguage: string;
  // thresholds, unfortunately i am not a clinician
  notable: { metric: MetricKey; comparator: 'gt' | 'lt'; threshold: number }[];
  // approved wording
  cues: string[];
  // compensation can be helpful
  mayBeHelpfulBecause?: string;
  referTo: 'pt' | 'prosthetist' | 'both';
};

export const FOCUS_AREAS = ['stepLength', 'walkingSpeed', 'stancePhase', 'swingPhase', 'compensations', 'stability'] as const;
export type FocusArea = (typeof FOCUS_AREAS)[number];

// safety

export const safetySchema = z.object({
  action: z.enum(['continue', 'pause', 'stop']),
  severity: z.enum(['info', 'urgent', 'emergency']).nullable(),
  rule: z.string().nullable(),
  /** Fixed wording the coach must say word for word. */
  message: z.string().nullable(),
  /** Who the concern should be passed to, if anyone. */
  referTo: z.enum(['pt', 'prosthetist']).nullable(),
});
export type SafetyDecision = z.infer<typeof safetySchema>;

// records

export type PatientReport = {
  ts: string;
  sessionId: string;
  topic: 'pain' | 'socket-comfort' | 'skin' | 'fit' | 'sock-ply' | 'confidence' | 'other';
  text: string;
  painLevel?: number;
  sockPly?: number;
};

export type ClinicianReferral = {
  ts: string;
  sessionId: string;
  audience: 'pt' | 'prosthetist';
  reason: string;
  evidence?: string;
  /** the debrief finding behind it, if any */
  findingId?: string;
};
