/**
 * The spoken debrief on /live: a short list of steps Melissa walks through over the 3D replay,
 * streamed from the server one step at a time (so the first can be said at once).
 * Types only, shared by the server (src/mastra) and the page (src/live): keep it import-free.
 */

export type DebriefSide = 'left' | 'right';

/** what Melissa points at on the replayed body */
export type BodyPart = 'hip' | 'knee' | 'ankle' | 'foot' | 'socket' | 'trunk';

/** moves Melissa can act out herself (src/avatar/rig.ts) to show an exercise */
export type ExerciseMove = 'squat' | 'balance' | 'heel-raise' | 'side-step' | 'march' | 'weight-shift' | 'stretch' | 'step-up';

/** the step a correction redoes: a knee buckle (in that stance) or a swing-out (in that swing) */
export interface CorrectedMoment {
  kind: 'buckle' | 'swing-out';
  side: DebriefSide;
  /** seconds into the recording */
  t: number;
}

/** a stretch of the recording to replay while a point is made */
export interface DebriefFocus {
  part: BodyPart;
  side: DebriefSide | null;
  /** seconds into the recording; looped in slow motion */
  t0: number;
  t1: number;
  /** freeze the replay on this moment (seconds) instead of looping, when set */
  pauseAt: number | null;
  /** inflammation-style glow on the part: 0 none, 1 orange, 2 red */
  flare: 0 | 1 | 2;
  view: 'angle' | 'side' | 'front';
}

/** one exercise on the plan panel */
export interface PlanCard {
  /** id in the training plan (src/coach/plan.ts) when it is one of its exercises */
  id: string | null;
  name: string;
  category: 'strength' | 'mobility' | 'balance' | 'gait';
  /** one short line, said the way a coach would */
  howTo: string;
  sets: number;
  reps: number | null;
  holdSeconds: number | null;
  minutes: number | null;
  daysPerWeek: number;
  /** why it is on the plan today, a few words ("for that knee wobble") */
  why: string;
  /** what changed from last week's plan, a few words, or null when unchanged */
  change: string | null;
  demo: ExerciseMove;
}

export type DebriefStep =
  /** over the replay playing through: sets the scene */
  | { kind: 'intro'; say: string }
  /** one thing noticed: 2-3 positive, 1-2 negative (a 'hardware' one is about the prosthesis, not the person) */
  | {
      kind: 'point';
      tone: 'positive' | 'negative' | 'hardware';
      title: string;
      say: string;
      focus: DebriefFocus;
      stat: { label: string; value: string; delta: string | null } | null;
      /**
       * for a knee buckle or a swing-out: said after `say`, while the same step done right plays
       * beside theirs (SimHandle.setCompare): how to step instead
       */
      correction?: { title: string; say: string; moment: CorrectedMoment } | null;
    }
  /** Melissa pulls the training plan panel in */
  | { kind: 'plan'; say: string; title: string; exercises: PlanCard[] }
  /** Melissa acts out exercise `index` of the plan step's cards */
  | { kind: 'exercise'; say: string; index: number; demo: ExerciseMove }
  | { kind: 'outro'; say: string };

/** lines of the NDJSON stream from POST /coach/live-debrief */
export type DebriefStreamLine =
  | { type: 'session'; sessionId: string }
  | { type: 'step'; step: DebriefStep }
  | { type: 'done'; source: 'model' | 'fallback' | 'mixed' }
  | { type: 'error'; message: string };
