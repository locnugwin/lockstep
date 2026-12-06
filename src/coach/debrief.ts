import { z } from 'zod';
import type { Exercise, TrainingPlan } from './plan';
import type { Finding, SessionAnalysis } from './session';
import type { ClinicianReferral } from './types';

/**
 * The spoken debrief after a capture. The coach writes a draft (debriefDraftSchema); the
 * server then enforces the rules in code (finalizeDebrief) instead of trusting the model:
 * only real findings, every safety event mentioned, and only small plan changes that cite
 * findings, all of them suggestions for the PT to review.
 */

const doseSchema = z.object({
  sets: z.number().int(),
  reps: z.number().int().nullable(),
  holdSeconds: z.number().int().nullable(),
  minutes: z.number().int().nullable(),
});

export const debriefDraftSchema = z.object({
  opening: z.string().describe('Spoken greeting and a one-sentence overview of how the walk went'),
  segments: z
    .array(
      z.object({
        findingId: z.string().describe('id of the finding this is about, e.g. "f2"; its moment replays while this is spoken'),
        say: z.string().describe('1 to 3 short spoken sentences about this finding'),
      }),
    )
    .describe('In the order to present them'),
  planChanges: z
    .array(
      z.object({
        action: z.enum(['adjust', 'add']),
        exerciseId: z.string().nullable().describe('existing exercise id when adjusting; null when adding'),
        newExercise: z
          .object({ name: z.string(), category: z.enum(['strength', 'mobility', 'balance', 'gait']), howTo: z.string() })
          .nullable()
          .describe('only when adding'),
        dose: doseSchema.nullable().describe('the new dose; null to keep it'),
        daysPerWeek: z.number().int().nullable().describe('the new days per week; null to keep it'),
        reason: z.string().describe('one spoken sentence on why, tied to what you saw'),
        findingIds: z.array(z.string()).describe('the findings behind this change'),
      }),
    )
    .describe('Small suggested changes to the training plan, at most 3'),
  closing: z.string().describe('Spoken encouragement to finish'),
});
export type DebriefDraft = z.infer<typeof debriefDraftSchema>;

export type Dose = Exercise['dose'];
export type PlanChange = {
  action: 'adjust' | 'add';
  exerciseId: string;
  name: string;
  category: Exercise['category'];
  howTo: string;
  before: { dose: Dose; daysPerWeek: number } | null;
  after: { dose: Dose; daysPerWeek: number };
  reason: string;
  findingIds: string[];
};

export type Debrief = {
  sessionId: string;
  createdAt: string;
  /** model: written by the coach; fallback: the model failed, so built from the findings */
  source: 'model' | 'fallback';
  opening: string;
  segments: { findingId: string; say: string }[];
  closing: string;
  planChanges: PlanChange[];
  /** plan changes are suggestions until this person (the PT) approves them */
  reviewer: string | null;
  referrals: ClinicianReferral[];
  /** what the guardrails changed in the draft, for transparency */
  notes: string[];
};

const MAX_CHANGES = 3;
const MAX_ADDS = 1;
// largest change to one exercise in one debrief: "minor adjustments"
const STEP = { sets: 1, reps: 5, holdSeconds: 15, minutes: 3, daysPerWeek: 1 };
// a new exercise starts gently
const NEW_MAX = { sets: 3, reps: 15, holdSeconds: 45, minutes: 10, daysPerWeek: 5 };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const nudge = (from: number | undefined, to: number | null | undefined, step: number, lo: number, hi: number) =>
  to === null || to === undefined ? from : from === undefined ? undefined : clamp(clamp(to, from - step, from + step), lo, hi);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'new-exercise';
const sameDose = (a: Dose, b: Dose) => a.sets === b.sets && a.reps === b.reps && a.holdSeconds === b.holdSeconds && a.minutes === b.minutes;

/** a finding only a prosthetist should act on (device behaviour): never a reason to change exercise */
const deviceOnly = (f: Finding) => f.referTo === 'prosthetist';

export function spokenFallback(f: Finding): string {
  const when = `At ${f.at.label}`;
  if (f.kind === 'strength') return `${when}, nice work: ${f.summary}.`;
  return `${when}, ${f.summary}.${f.cue ? ` ${f.cue}` : ''}`;
}

export function finalizeDebrief(
  draft: DebriefDraft | null,
  ctx: { sessionId: string; session: SessionAnalysis; plan: TrainingPlan | null; referrals: ClinicianReferral[]; firstName: string },
): Debrief {
  const notes: string[] = [];
  const findings = new Map(ctx.session.findings.map((f) => [f.id, f]));
  const source: Debrief['source'] = draft ? 'model' : 'fallback';
  if (!draft) notes.push('The coach could not write this debrief, so it was built from the findings.');

  // segments: real findings only, once each, and every safety event said out loud
  const segments: Debrief['segments'] = [];
  for (const s of draft?.segments ?? []) {
    if (!findings.has(s.findingId)) notes.push(`Dropped a segment about unknown finding "${s.findingId}".`);
    else if (segments.some((x) => x.findingId === s.findingId)) notes.push(`Merged a repeated segment for ${s.findingId}.`);
    else if (s.say.trim()) segments.push({ findingId: s.findingId, say: s.say.trim() });
  }
  for (const f of ctx.session.findings) {
    const missing = !segments.some((s) => s.findingId === f.id);
    if (missing && (f.kind === 'event' || !draft)) {
      segments.push({ findingId: f.id, say: spokenFallback(f) });
      if (draft) notes.push(`Added ${f.id} (${f.title}): safety events are always mentioned.`);
    }
  }

  // plan changes: small, grounded in findings, never driven by device-only findings
  const planChanges: PlanChange[] = [];
  const exercises = new Map((ctx.plan?.exercises ?? []).map((e) => [e.id, e]));
  let adds = 0;
  for (const c of draft?.planChanges ?? []) {
    if (planChanges.length >= MAX_CHANGES) {
      notes.push('Kept only the first 3 plan changes.');
      break;
    }
    const cited = c.findingIds.filter((id) => findings.has(id));
    if (!cited.length) {
      notes.push(`Dropped a plan change with no real finding behind it ("${c.reason}").`);
      continue;
    }
    if (cited.every((id) => deviceOnly(findings.get(id)!))) {
      notes.push(`Dropped a plan change based only on something for the prosthetist (${cited.join(', ')}).`);
      continue;
    }
    if (c.action === 'adjust') {
      const ex = c.exerciseId ? exercises.get(c.exerciseId) : undefined;
      if (!ex) {
        notes.push(`Dropped an adjustment to unknown exercise "${c.exerciseId}".`);
        continue;
      }
      if (planChanges.some((p) => p.exerciseId === ex.id)) continue;
      const d = ex.dose;
      const dose: Dose = {
        sets: nudge(d.sets, c.dose?.sets, STEP.sets, 1, 6) ?? d.sets,
        reps: nudge(d.reps, c.dose?.reps, STEP.reps, 1, 30),
        holdSeconds: nudge(d.holdSeconds, c.dose?.holdSeconds, STEP.holdSeconds, 5, 120),
        minutes: nudge(d.minutes, c.dose?.minutes, STEP.minutes, 1, 20),
      };
      const daysPerWeek = nudge(ex.daysPerWeek, c.daysPerWeek, STEP.daysPerWeek, 1, 7) ?? ex.daysPerWeek;
      if (sameDose(dose, d) && daysPerWeek === ex.daysPerWeek) continue;
      const asked = c.dose ?? {};
      if (Object.entries(asked).some(([k, v]) => v !== null && v !== dose[k as keyof Dose]) || (c.daysPerWeek !== null && c.daysPerWeek !== daysPerWeek))
        notes.push(`Scaled back the change to ${ex.name} to a small step.`);
      planChanges.push({
        action: 'adjust', exerciseId: ex.id, name: ex.name, category: ex.category, howTo: ex.howTo,
        before: { dose: d, daysPerWeek: ex.daysPerWeek }, after: { dose, daysPerWeek }, reason: c.reason, findingIds: cited,
      });
    } else {
      if (!c.newExercise || adds >= MAX_ADDS) {
        notes.push(c.newExercise ? 'Kept only one new exercise.' : 'Dropped an "add" with no exercise.');
        continue;
      }
      adds++;
      const dose: Dose = {
        sets: clamp(c.dose?.sets ?? 2, 1, NEW_MAX.sets),
        ...(c.dose?.minutes ? { minutes: clamp(c.dose.minutes, 1, NEW_MAX.minutes) } : c.dose?.holdSeconds ? { holdSeconds: clamp(c.dose.holdSeconds, 5, NEW_MAX.holdSeconds) } : { reps: clamp(c.dose?.reps ?? 10, 1, NEW_MAX.reps) }),
      };
      let id = slug(c.newExercise.name);
      while (exercises.has(id)) id += '-new';
      planChanges.push({
        action: 'add', exerciseId: id, name: c.newExercise.name, category: c.newExercise.category, howTo: c.newExercise.howTo,
        before: null, after: { dose, daysPerWeek: clamp(c.daysPerWeek ?? 3, 1, NEW_MAX.daysPerWeek) }, reason: c.reason, findingIds: cited,
      });
    }
  }

  const reviewer = ctx.plan?.prescribedBy ?? null;
  return {
    sessionId: ctx.sessionId,
    createdAt: new Date().toISOString(),
    source,
    opening: draft?.opening.trim() || `Nice work, ${ctx.firstName}. Let's look at that walk together.`,
    segments,
    closing:
      draft?.closing.trim() ||
      `That's the walk. ${planChanges.length && reviewer ? `I've suggested a couple of small changes for ${reviewer} to look over. ` : ''}Keep it up.`,
    planChanges,
    reviewer,
    referrals: ctx.referrals,
    notes,
  };
}
