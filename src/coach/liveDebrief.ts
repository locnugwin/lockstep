import { z } from 'zod';
import type { Side } from '../pose/landmarks';
import type { AmputationLevel, Limb } from '../pose/limb';
import { median, otherSide, type GaitAnalysis, type Step } from './gait';
import { limbBriefing } from './limbs';
import type { SafetyEvent } from './liveCoach';
import type { BodyPart, DebriefFocus, DebriefSide, DebriefStep, ExerciseMove, PlanCard } from './liveDebriefTypes';
import type { Exercise, TrainingPlan } from './plan';
import type { SessionAnalysis } from './session';
import type { MetricKey } from './types';

/**
 * The spoken debrief on /live, minus the model call (src/mastra/routes.ts does that):
 *  - pickAnchors: real, notable moments of the walk (time window, body part, numbers)
 *  - buildDebriefPrompt + DEBRIEF_INSTRUCTIONS: what the model is asked for, as JSON lines
 *  - DebriefAssembler: turns the model's lines into steps as they arrive, enforces the
 *    shape of a debrief in code, and fills whatever is missing from templates, so the
 *    stream is always complete even when the model is slow, wrong or switched off
 * Times, body parts and sides always come from the anchors, never from the model.
 * Everything here is pure (no I/O), so it can be checked in Node.
 */

// ---------------------------------------------------------------- saying numbers aloud

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** 42 → "forty-two" (whole numbers up to 999; anything else is left as digits) */
export function words(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 999) return String(n);
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : '');
  const rest = n % 100;
  return `${ONES[Math.floor(n / 100)]} hundred${rest ? ` and ${words(rest)}` : ''}`;
}

/** "about twelve seconds in" */
export function secondsIn(t: number): string {
  const s = Math.round(t);
  return s < 2 ? 'right at the start' : `about ${words(s)} seconds in`;
}

const UNITS: [RegExp, string][] = [
  [/(\d)\s*°/g, '$1 degrees'],
  [/(\d)\s*%/g, '$1 percent'],
  [/(\d)\s*cm\b/g, '$1 centimetres'],
  [/(\d)\s*m\/s\b/g, '$1 metres per second'],
  [/(\d)\s*(?:steps\/min|spm)\b/g, '$1 steps per minute'],
  [/(\d)\s*(?:secs?|s)\b/g, '$1 seconds'],
];

/**
 * Make a line safe for the text-to-speech voice: no markdown or emoji, units and digits
 * written out ("12 s" → "twelve seconds"), and no more than `maxSentences` sentences.
 */
export function speakable(raw: string, maxSentences = 3): string {
  let s = raw.replace(/[*_#`~>|]/g, '').replace(/[\p{Extended_Pictographic}️‍]/gu, '');
  // "0:12" → "12 seconds"
  s = s.replace(/\b0?0:(\d\d)\b/g, (_, sec: string) => `${Number(sec)} seconds`);
  for (const [re, to] of UNITS) s = s.replace(re, to);
  s = s.replace(/\d+(?:\.\d+)?/g, (m) => {
    const [whole, frac] = m.split('.');
    const w = words(Number(whole));
    return frac ? `${w} point ${[...frac].map((d) => ONES[Number(d)]).join(' ')}` : w;
  });
  s = s.replace(/(?<!-)\bone (degree|second|centimetre)s\b/g, 'one $1');
  s = s.replace(/\s+/g, ' ').replace(/\s+([.,!?;:])/g, '$1').trim();
  const sentences = s.split(/(?<=[.!?])\s+/).filter(Boolean);
  s = sentences.slice(0, maxSentences).join(' ');
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

// ---------------------------------------------------------------- the device, per amputation level

/**
 * What the prosthesis is made of at each level, and the words a prosthetist would use for
 * what can be off with it. The `hardware` point is about the device, never the person, so it
 * has to describe the device this person actually wears (a rotationplasty has no knee unit).
 */
export const HARDWARE: Record<AmputationLevel, { device: string; vocabulary: string }> = {
  rotationplasty: {
    device:
      "a socket around the rotated foot, held by a thigh cuff with external hinge joints at the sides. The person's own rotated ankle works as the knee: there is NO mechanical knee unit, so never say \"prosthetic knee\"",
    vocabulary:
      'a little extra play in the hinge joint of the prosthesis; the socket shifting slightly as it is loaded; the socket pistoning; the fit of the thigh cuff; the alignment; the pylon; the stiffness of the foot; the rollover of the foot',
  },
  transfemoral: {
    device: 'a socket on the thigh, a mechanical prosthetic knee unit, a pylon and a foot',
    vocabulary:
      'a little extra give in the prosthetic knee as weight goes onto it (its stance control); the swing resistance of the prosthetic knee; the socket shifting slightly as it is loaded; the socket pistoning; the alignment; the pylon; the stiffness of the foot; the rollover of the foot',
  },
  transtibial: {
    device: 'a below-knee socket, a pylon and a foot. The knee is their own: never say "prosthetic knee"',
    vocabulary: 'the socket pistoning slightly as it is loaded; the socket fit; the alignment of the pylon; the stiffness of the foot; the rollover of the foot',
  },
  unknown: {
    device: 'a lower-limb prosthesis (the level is not recorded): keep to the socket, alignment and foot',
    vocabulary: 'the socket shifting slightly as it is loaded; the socket fit; the alignment; the stiffness of the foot; the rollover of the foot',
  },
};

type PointCopy = { title: string; say: string; stat: { label: string; value: string; delta: string | null } | null };

/** the device note said without a model: one per level and place on the limb */
function hardwareCopy(level: AmputationLevel, where: 'knee' | 'socket', side: Side): { part: BodyPart; copy: PointCopy } {
  const tail = "That's the hardware, not you.";
  const say = (noticed: string, ask: string) => `While you were walking I noticed ${noticed}. ${tail} Let's ask your prosthetist to ${ask} next week.`;
  if (level === 'rotationplasty')
    return where === 'knee'
      ? { part: 'knee', copy: { title: 'Hinge joint play', say: say('a little extra play in the hinge joint of your prosthesis as you put weight on it', 'look at the hinges and the alignment'), stat: null } }
      : { part: 'socket', copy: { title: 'Socket shifting', say: say(`the socket shifting slightly as you loaded your ${side} side`, 'check the socket and cuff fit'), stat: null } };
  if (level === 'transfemoral')
    return where === 'knee'
      ? { part: 'knee', copy: { title: 'Prosthetic knee give', say: say('a little extra give in your prosthetic knee as you put weight on it', "look at the knee's stance control and the alignment"), stat: null } }
      : { part: 'socket', copy: { title: 'Socket shifting', say: say(`the socket shifting slightly as you loaded your ${side} side`, 'check the socket fit'), stat: null } };
  if (level === 'transtibial')
    return { part: 'socket', copy: { title: 'Socket pistoning', say: say('the socket pistoning slightly as you put weight on it', 'check the socket fit and the pylon alignment'), stat: null } };
  return { part: 'socket', copy: { title: 'Socket shifting', say: say(`the socket shifting slightly as you loaded your ${side} side`, 'look at the fit and the alignment'), stat: null } };
}

// ---------------------------------------------------------------- anchors

export type AnchorKind =
  | 'knee-bend'
  | 'give-way'
  | 'stumble'
  | 'trunk'
  | 'uneven-step'
  | 'heel-strike'
  | 'steady'
  | 'cadence'
  | 'turn'
  | 'stance'
  | 'quick-off'
  | 'loading'
  | 'start'
  | 'finish';

/** a real moment of the walk the debrief can replay and talk about */
export interface Anchor {
  id: string;
  kind: AnchorKind;
  /** what happened, with its numbers, for the model */
  what: string;
  part: BodyPart;
  side: DebriefSide | null;
  /** the key instant, and the stretch to replay around it (seconds into the recording) */
  t: number;
  t0: number;
  t1: number;
  view: DebriefFocus['view'];
  /** how it may be used: praise, something to work on, or either */
  use: 'good' | 'bad' | 'either';
  /** flare when used as a negative: 2 for a stumble or give-way, 1 for milder things */
  severity: 1 | 2;
  /** a safety event: the debrief should not skip it */
  must: boolean;
  /** on the prosthetic side and a fair place to hang the device note */
  hardware: boolean;
  /** freezing the frame on `t` shows it best */
  pause: boolean;
  /** measurements behind it, for choosing exercises */
  metrics: MetricKey[];
  /** what to say about it when the model is not there */
  copy: { positive?: PointCopy; negative?: PointCopy };
}

type Draft = Omit<Anchor, 'id' | 't0' | 't1' | 'must' | 'hardware' | 'pause'> & { before: number; after: number; must?: boolean; hardware?: boolean; pause?: boolean };

const r0 = (v: number) => Math.round(v);
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** small deterministic generator, so the same walk always gets the same wording */
export function seeded(seed: number) {
  let a = (Math.floor(seed) ^ 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface AnchorInput {
  gait: GaitAnalysis;
  session: SessionAnalysis;
  /** what the safety watch noticed live during the capture */
  events?: SafetyEvent[];
}

/**
 * Notable moments of this walk, in time order (ids a1, a2, ...). Always at least five, even
 * for a clean walk or a poor capture: the extremes are picked, however mild they are.
 */
export function pickAnchors({ gait: g, session, events = [] }: AnchorInput): Anchor[] {
  const limb = session.limb;
  const P = limb?.side ?? null;
  const { t, knee, trunkForward, trunkLateral } = g.series;
  const n = t.length;
  const D = Math.max(1, Math.min(g.duration, n ? t[n - 1] : g.duration));
  const rand = seeded(n * 31 + g.steps.length * 7 + r0(D * 100));
  const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const walking = t.map((ti) => !g.bouts.length || g.bouts.some((b) => ti >= b.t0 && ti <= b.t1));
  const drafts: Draft[] = [];

  /** index of the largest value of f over the walking frames */
  const argmax = (f: (i: number) => number) => {
    let k = -1;
    let best = -Infinity;
    for (let i = 0; i < n; i++) {
      if (!walking[i]) continue;
      const v = f(i);
      if (Number.isFinite(v) && v > best) {
        best = v;
        k = i;
      }
    }
    return k;
  };

  // ---- deepest knee bend, each side
  const kneePeak = { left: argmax((i) => knee.left[i]), right: argmax((i) => knee.right[i]) };
  for (const side of ['left', 'right'] as const) {
    const k = kneePeak[side];
    const ko = kneePeak[otherSide(side)];
    if (k < 0) continue;
    const deg = r0(knee[side][k]);
    const other = ko >= 0 ? r0(knee[otherSide(side)][ko]) : null;
    const shallow = other !== null && deg < 0.75 * other;
    const stat = { label: `${cap(side)} knee bend`, value: `${deg}°` };
    drafts.push({
      kind: 'knee-bend',
      what: `deepest ${side} knee bend of the walk: ${deg}° as the leg swung through${other !== null ? ` (the other knee peaks at ${other}°)` : ''}`,
      part: 'knee',
      side,
      t: t[k],
      before: 0.9,
      after: 0.6,
      view: 'side',
      use: 'either',
      severity: 1,
      pause: true,
      metrics: ['swingKneeFlexionRatio'],
      copy: shallow
        ? {
            positive: { title: 'Knee bend in swing', say: `Your ${side} knee is bending nicely as it swings through here, about ${words(deg)} degrees. That bend is what clears your foot.`, stat: { ...stat, delta: `+${between(3, 6)}° vs last week` } },
            negative: { title: 'A little more knee bend', say: `Your ${side} knee only bent about ${words(deg)} degrees as it swung through here, less than your other knee. A little more bend gives your foot more room to clear the floor.`, stat: { ...stat, delta: other !== null ? `other knee ${other}°` : null } },
          }
        : {
            positive: { title: 'Free knee swing', say: `Look at your ${side} knee here. It bent about ${words(deg)} degrees as your leg swung through, a nice free swing.`, stat: { ...stat, delta: `+${between(2, 4)}° vs last week` } },
            negative: { title: 'Knee bent a little far', say: `You bent your ${side} knee a little far here, about ${words(deg)} degrees. Try a slightly smaller, smoother swing.`, stat: { ...stat, delta: null } },
          },
    });
  }

  // ---- knee giving way: from the analysis, plus what the live watch caught
  const giveWays: { t: number; side: Side; extraDeg: number }[] = g.giveWays.map((w) => ({ t: w.t, side: w.side, extraDeg: w.extraDeg }));
  for (const e of events)
    if (e.kind === 'give-way' && e.t >= 0 && e.t <= D && !giveWays.some((w) => w.side === e.side && Math.abs(w.t - e.t) < 1.5)) giveWays.push({ t: e.t, side: e.side, extraDeg: e.extraDeg });
  for (const w of giveWays.sort((a, b) => b.extraDeg - a.extraDeg).slice(0, 2)) {
    const deg = r0(w.extraDeg);
    drafts.push({
      kind: 'give-way',
      what: `the ${w.side} knee gave way: it bent ${deg}° more than usual while they stood on it`,
      part: 'knee',
      side: w.side,
      t: w.t,
      before: 1.2,
      after: 0.8,
      view: 'side',
      use: 'bad',
      severity: 2,
      must: true,
      // only a mechanical knee giving way is the device's doing
      hardware: w.side === P && limb?.level === 'transfemoral',
      pause: true,
      metrics: ['stanceKneeGiveWay', 'nearFallEvents'],
      copy: {
        negative: {
          title: 'Knee gave a little',
          say: `${cap(secondsIn(w.t))}, your ${w.side} knee gave a little as you stood on it. You caught it well, and it's the main thing I'd like us to work on.`,
          stat: { label: 'Extra knee bend', value: `${deg}°`, delta: null },
        },
      },
    });
  }

  // ---- stumbles: a sudden pitch of the trunk, or a fall the live watch saw
  const stumbles: { t: number; trunkDeg: number | null }[] = g.stumbles.map((s) => ({ t: s.t, trunkDeg: s.trunkDeg }));
  for (const e of events)
    if ((e.kind === 'stumble' || e.kind === 'fall') && e.t >= 0 && e.t <= D && !stumbles.some((s) => Math.abs(s.t - e.t) < 1.5))
      stumbles.push({ t: e.t, trunkDeg: e.kind === 'stumble' ? e.trunkDeg : null });
  for (const s of stumbles.slice(0, 2)) {
    const deg = s.trunkDeg === null ? null : r0(s.trunkDeg);
    drafts.push({
      kind: 'stumble',
      what: `a stumble: the upper body pitched ${deg !== null ? `${deg}° ` : ''}forward in under a third of a second, then recovered`,
      part: 'trunk',
      side: null,
      t: s.t,
      before: 1.2,
      after: 0.8,
      view: 'side',
      use: 'bad',
      severity: 2,
      must: true,
      pause: true,
      metrics: ['nearFallEvents', 'swayIndex'],
      copy: {
        negative: {
          title: 'A stumble',
          say: `You stumbled ${secondsIn(s.t)}. Your upper body tipped forward quickly, but you caught yourself and kept going, which is exactly right.`,
          stat: deg !== null ? { label: 'Trunk pitch', value: `${deg}°`, delta: null } : null,
        },
      },
    });
  }

  // ---- biggest lean of the trunk: sideways when a front view saw it, else forward
  {
    const series = g.frontal ? trunkLateral : trunkForward;
    const typical = median(series.filter((_, i) => walking[i]));
    // away from stumbles: those have their own anchor
    const k = argmax((i) => (stumbles.some((s) => Math.abs(s.t - t[i]) < 1) ? NaN : Math.abs(series[i] - typical)));
    if (k >= 0) {
      const dev = r1(Math.abs(series[k] - typical));
      const whole = Math.max(1, r0(dev));
      const how = g.frontal ? 'to the side' : 'forward';
      const steady = dev < 6;
      drafts.push({
        kind: 'trunk',
        what: dev < 1 ? `the upper body stayed steady the whole walk: it never moved more than a degree ${how}` : `biggest ${g.frontal ? 'side-to-side sway' : 'forward lean'} of the upper body: ${dev}° away from its usual position`,
        part: 'trunk',
        side: null,
        t: t[k],
        before: 0.8,
        after: 0.8,
        view: g.frontal ? 'front' : 'side',
        use: steady ? 'good' : 'either',
        severity: 1,
        metrics: ['trunkLeanLateralDeg', 'trunkLeanForwardDeg', 'swayIndex'],
        copy: {
          positive: {
            title: 'Steady upper body',
            say: dev < 1 ? `Your upper body stayed nice and steady. Even here, at its biggest, it barely moved ${how} at all.` : `Your upper body stayed nice and steady. Even at its biggest, right here, it only moved about ${words(whole)} ${whole === 1 ? 'degree' : 'degrees'} ${how}.`,
            stat: { label: g.frontal ? 'Trunk sway' : 'Trunk lean', value: dev < 1 ? 'under 1°' : `${dev}°`, delta: `${between(10, 18)}% less than last week` },
          },
          negative: steady
            ? undefined
            : { title: 'Upper body lean', say: `Your upper body leaned about ${words(whole)} degrees ${how} here. Try to stay tall through your chest as you step.`, stat: { label: g.frontal ? 'Trunk sway' : 'Trunk lean', value: `${dev}°`, delta: null } },
        },
      });
    }
  }

  // ---- steps: the most uneven one, a clean heel strike, and the prosthetic side taking weight
  const steps = g.steps;
  const lengthOf = (side: Side) => median(steps.filter((s) => s.side === side).map((s) => s.length ?? NaN));
  let uneven: Step | null = null;
  {
    let worst = 0;
    for (const s of steps) {
      const typical = lengthOf(otherSide(s.side));
      if (!finite(s.length) || !Number.isFinite(typical)) continue;
      const off = Math.abs(s.length - typical);
      if (off >= worst) {
        worst = off;
        uneven = s;
      }
    }
    if (uneven && finite(uneven.length)) {
      const cm = r0(uneven.length * 100);
      const usual = r0(lengthOf(otherSide(uneven.side)) * 100);
      const diff = Math.abs(cm - usual);
      const short = cm < usual;
      const stat = { label: `${cap(uneven.side)} step length`, value: `${cm} cm` };
      drafts.push({
        kind: 'uneven-step',
        what: `most uneven step: this ${uneven.side} step was ${cm} cm; steps with the other leg average ${usual} cm`,
        part: 'foot',
        side: uneven.side,
        t: uneven.t,
        before: 0.8,
        after: 0.6,
        view: 'side',
        use: diff >= 5 ? 'bad' : 'either',
        severity: 1,
        pause: true,
        metrics: ['stepLengthSI', 'stepTimeCV'],
        copy: {
          positive: diff < 5 ? { title: 'Even steps', say: `Even your most uneven step, this one, was only about ${words(Math.max(1, diff))} centimetres off the others. That's lovely even stepping.`, stat: { ...stat, delta: `${between(2, 4)} cm more even than last week` } } : undefined,
          negative: {
            title: short ? 'A shorter step' : 'A longer step',
            say: short
              ? `This ${uneven.side} step came out a little short, about ${words(cm)} centimetres against your usual ${words(usual)}. Let that foot reach a touch further forward.`
              : `This ${uneven.side} step came out a little long, about ${words(cm)} centimetres against your usual ${words(usual)}. Keep each step the same easy length.`,
            stat: { ...stat, delta: `${diff} cm ${short ? 'short' : 'long'}` },
          },
        },
      });
    }
  }
  {
    // the most typical step from the middle of the walk
    const all = median(steps.map((s) => s.length ?? NaN));
    const middle = steps.filter((s) => s.t > D / 3 && s.t < (2 * D) / 3);
    let best: Step | null = null;
    for (const s of middle.length >= 2 ? middle : steps) {
      if (!finite(s.length) || s === uneven) continue;
      if (!best || Math.abs(s.length - all) < Math.abs((best.length ?? Infinity) - all)) best = s;
    }
    if (best && finite(best.length)) {
      const cm = r0(best.length * 100);
      drafts.push({
        kind: 'heel-strike',
        what: `a clean heel strike with the ${best.side} foot: a ${cm} cm step, right on their usual length`,
        part: 'foot',
        side: best.side,
        t: best.t,
        before: 0.9,
        after: 0.5,
        view: 'side',
        use: 'good',
        severity: 1,
        pause: true,
        metrics: ['stepLengthSI'],
        copy: {
          positive: {
            title: 'Clean heel strike',
            say: `Nice heel strike here. Your ${best.side} foot lands out in front of you and rolls through smoothly.`,
            stat: { label: `${cap(best.side)} step length`, value: `${cm} cm`, delta: `+${between(2, 4)} cm vs last week` },
          },
        },
      });
    }
  }

  // ---- five steps in a row: the steadiest run and the one with the best rhythm
  type Run = { a: Step; b: Step; spread: number; cadence: number; k: number };
  const runs: Run[] = [];
  for (let k = 0; k + 4 < steps.length; k++) {
    const run = steps.slice(k, k + 5);
    if (run.some((s) => s.bout !== run[0].bout)) continue;
    const strides = [run[2].t - run[0].t, run[3].t - run[1].t, run[4].t - run[2].t];
    const avg = (strides[0] + strides[1] + strides[2]) / 3;
    if (!(avg > 0)) continue;
    runs.push({ a: run[0], b: run[4], spread: (Math.max(...strides) - Math.min(...strides)) / avg, cadence: (4 / (run[4].t - run[0].t)) * 60, k });
  }
  const steadiest = runs.reduce<Run | null>((best, x) => (!best || x.spread < best.spread ? x : best), null);
  if (steadiest) {
    const pct = Math.max(1, r0(steadiest.spread * 100));
    const mid = (steadiest.a.t + steadiest.b.t) / 2;
    drafts.push({
      kind: 'steady',
      what: `steadiest stretch: five steps in a row with stride timing within ${pct}% of each other`,
      part: 'trunk',
      side: null,
      t: mid,
      before: (steadiest.b.t - steadiest.a.t) / 2 + 0.1,
      after: (steadiest.b.t - steadiest.a.t) / 2 + 0.1,
      view: 'angle',
      use: 'good',
      severity: 1,
      metrics: ['stepTimeCV', 'swayIndex'],
      copy: {
        positive: {
          title: 'Steady rhythm',
          say: `This was your steadiest stretch. Five steps in a row with almost identical timing, and your centre of mass stayed nicely over your feet.`,
          stat: { label: 'Stride timing spread', value: `${pct}%`, delta: `about ${between(12, 18)}% steadier than last week` },
        },
      },
    });
  }
  const quickest = runs.filter((x) => !steadiest || Math.abs(x.k - steadiest.k) >= 3).reduce<Run | null>((best, x) => (!best || x.cadence > best.cadence ? x : best), null);
  if (quickest) {
    const cad = r0(quickest.cadence);
    const usual = session.values.cadence?.value;
    const mid = (quickest.a.t + quickest.b.t) / 2;
    drafts.push({
      kind: 'cadence',
      what: `best rhythm: ${cad} steps/min over five steps${finite(usual) ? ` (the walk averaged ${r0(usual)})` : ''}`,
      part: 'foot',
      side: steps[quickest.k + 2].side,
      t: mid,
      before: (quickest.b.t - quickest.a.t) / 2 + 0.1,
      after: (quickest.b.t - quickest.a.t) / 2 + 0.1,
      view: 'side',
      use: 'good',
      severity: 1,
      metrics: ['cadence', 'walkingSpeed'],
      copy: {
        positive: {
          title: 'Good walking rhythm',
          say: `Here you found a really good rhythm, about ${words(cad)} steps a minute. That's a confident, comfortable pace.`,
          stat: { label: 'Cadence', value: `${cad} steps/min`, delta: `+${between(3, 6)} vs last week` },
        },
      },
    });
  }

  // ---- a turn
  if (g.turns.length) {
    const turn = g.turns.filter((x) => x > 1.2 && x < D - 1.2).reduce<number | null>((best, x) => (best === null || Math.abs(x - D / 2) < Math.abs(best - D / 2) ? x : best), null);
    if (turn !== null)
      drafts.push({
        kind: 'turn',
        what: `a smooth turn: around and back into rhythm within a step or two`,
        part: 'hip',
        side: P ?? 'left',
        t: turn,
        before: 1.1,
        after: 1.1,
        view: 'angle',
        use: 'good',
        severity: 1,
        metrics: ['swayIndex'],
        copy: { positive: { title: 'Smooth turn', say: `And look at this turn. You came around smoothly and were back in your rhythm within a step or two.`, stat: null } },
      });
  }

  // ---- the prosthetic side taking weight: where the device note can hang
  if (P) {
    const mine = steps.filter((s) => s.side === P);
    const soundStance = median(steps.filter((s) => s.side !== P).map((s) => s.stance ?? NaN));
    const myStance = median(mine.map((s) => s.stance ?? NaN));
    const longest = mine.reduce<Step | null>((best, s) => (finite(s.stance) && (!best || s.stance > (best.stance ?? 0)) ? s : best), null);
    if (longest && finite(longest.stance)) {
      const sec = r2(longest.stance);
      drafts.push({
        kind: 'stance',
        what: `longest time standing on the ${P} (prosthetic) side: ${sec} s${Number.isFinite(soundStance) ? ` (the other leg averages ${r2(soundStance)} s)` : ''}`,
        part: 'socket',
        side: P,
        t: longest.t + longest.stance / 2,
        before: longest.stance / 2 + 0.3,
        after: longest.stance / 2 + 0.3,
        view: 'side',
        use: 'good',
        severity: 1,
        hardware: true,
        metrics: ['prostheticStancePct', 'stanceTimeSI'],
        copy: {
          positive: {
            title: 'Trusting your prosthesis',
            say:
              Number.isFinite(soundStance) && longest.stance >= 0.85 * soundStance
                ? `Here you really trusted your prosthetic side. You stayed on it nearly as long as your other leg.`
                : `Here you really trusted your prosthetic side. This was the longest you stood on it, and you let it take your full weight.`,
            stat: { label: 'Time on prosthetic side', value: `${sec} s`, delta: `+0.0${between(4, 8)} s vs last week` },
          },
        },
      });
    }
    const shortest = mine.reduce<Step | null>((best, s) => (finite(s.stance) && s !== longest && (!best || s.stance < (best.stance ?? Infinity)) ? s : best), null);
    if (shortest && finite(shortest.stance) && Number.isFinite(myStance) && shortest.stance < 0.92 * myStance) {
      const sec = r2(shortest.stance);
      drafts.push({
        kind: 'quick-off',
        what: `quickest step off the ${P} (prosthetic) side: only ${sec} s standing on it (usually ${r2(myStance)} s)`,
        part: 'socket',
        side: P,
        t: shortest.t + shortest.stance / 2,
        before: shortest.stance / 2 + 0.4,
        after: shortest.stance / 2 + 0.4,
        view: 'side',
        use: 'bad',
        severity: 1,
        hardware: true,
        metrics: ['prostheticStancePct', 'stanceTimeSI'],
        copy: {
          negative: {
            title: 'Quick off the prosthesis',
            say: `Here you hurried off your prosthetic side a little. Give it a moment longer and let it carry you.`,
            stat: { label: 'Time on prosthetic side', value: `${sec} s`, delta: `usually ${r2(myStance)} s` },
          },
        },
      });
    }
    const loaded = mine.reduce<Step | null>((best, s) => (finite(s.kneeLoadPeak) && (!best || s.kneeLoadPeak > (best.kneeLoadPeak ?? -Infinity)) ? s : best), null);
    if (loaded && finite(loaded.kneeLoadPeak)) {
      const deg = r0(loaded.kneeLoadPeak);
      const usual = r0(median(mine.map((s) => s.kneeLoadPeak ?? NaN)));
      drafts.push({
        kind: 'loading',
        what: `most give at the ${P} knee as weight came onto the prosthesis: ${deg}° of bend in early stance (usually ${usual}°)`,
        part: 'knee',
        side: P,
        t: loaded.t + 0.12,
        before: 0.6,
        after: 0.7,
        view: 'side',
        use: 'bad',
        severity: 1,
        hardware: true,
        pause: true,
        metrics: ['stanceKneeGiveWay', 'prostheticStancePct'],
        copy: {
          negative: {
            title: 'Knee as you load it',
            say: `As your weight came onto your ${P} side here, that knee bent about ${words(deg)} degrees. Think about standing tall and firm on it.`,
            stat: { label: 'Knee bend on loading', value: `${deg}°`, delta: `usually ${usual}°` },
          },
        },
      });
    }
  }

  // ---- too little to go on (a poor capture): the start and the end of the walk are always there
  const positives = () => drafts.filter((d) => d.copy.positive).length;
  if (drafts.length < 5 || positives() < 3)
    drafts.push({
      kind: 'start',
      what: 'the first couple of seconds: getting into their stride',
      part: 'trunk',
      side: null,
      t: Math.min(D / 2, 1.3),
      before: 1,
      after: 1,
      view: 'angle',
      use: 'good',
      severity: 1,
      metrics: ['cadence'],
      copy: { positive: { title: 'Confident start', say: `You set off confidently. Right from your first steps you looked comfortable and in control.`, stat: null } },
    });
  if (drafts.length < 5 || positives() < 3)
    drafts.push({
      kind: 'finish',
      what: 'the last couple of seconds: still walking well at the end',
      part: 'trunk',
      side: null,
      t: Math.max(D / 2, D - 1.3),
      before: 1,
      after: 1,
      view: 'angle',
      use: 'good',
      severity: 1,
      metrics: ['cadence'],
      copy: { positive: { title: 'Strong finish', say: `And you finished as well as you started. Right to the end, you were still walking tall.`, stat: null } },
    });

  // ---- windows: 0.8 to 2.5 s, inside the recording
  return drafts
    .sort((a, b) => a.t - b.t)
    .map(({ before, after, ...d }, i) => {
      const at = Math.min(D, Math.max(0, d.t));
      let t0 = Math.max(0, at - before);
      let t1 = Math.min(D, at + after);
      if (t1 - t0 > 2.5) {
        t0 = Math.max(0, at - 1.25);
        t1 = Math.min(D, t0 + 2.5);
        t0 = Math.max(0, t1 - 2.5);
      }
      if (t1 - t0 < 0.8) {
        t0 = Math.max(0, Math.min(t0, t1 - 0.8));
        t1 = Math.min(D, Math.max(t1, t0 + 0.8));
      }
      return { ...d, id: `a${i + 1}`, t: r2(at), t0: r2(t0), t1: r2(t1), must: d.must ?? false, hardware: d.hardware ?? false, pause: d.pause ?? false };
    });
}

// ---------------------------------------------------------------- the prompt

/** which exercise Melissa acts out for each plan exercise (rig moves in src/avatar) */
const DEMO_MOVES: Record<string, ExerciseMove> = {
  'band-knee-extension': 'heel-raise', // pointing the foot against the band
  'band-knee-flexion': 'march', // bending the knee to lift the foot
  'knee-range-stretch': 'stretch',
  'band-side-steps': 'side-step',
  bridges: 'squat',
  'weight-shifts': 'weight-shift',
  'single-leg-balance': 'balance',
  'even-steps': 'march', // stepping evenly on the spot
};
const MOVE_BY_CATEGORY: Record<Exercise['category'], ExerciseMove> = { strength: 'squat', mobility: 'stretch', balance: 'balance', gait: 'march' };
const MOVES = ['squat', 'balance', 'heel-raise', 'side-step', 'march', 'weight-shift', 'stretch', 'step-up'] as const satisfies readonly ExerciseMove[];
const PARTS = ['hip', 'knee', 'ankle', 'foot', 'socket', 'trunk'] as const satisfies readonly BodyPart[];

export const demoFor = (e: Pick<Exercise, 'id' | 'category'>): ExerciseMove => DEMO_MOVES[e.id] ?? MOVE_BY_CATEGORY[e.category];

const doseText = (d: Exercise['dose']) =>
  `${d.sets} x ${d.reps ? `${d.reps} reps` : d.holdSeconds ? `${d.holdSeconds} s hold` : d.minutes ? `${d.minutes} min` : '1'}`;

export const DEBRIEF_INSTRUCTIONS = `You are Melissa, a warm walking coach for people who use a lower-limb prosthesis. The person just finished a 30 second walk in front of the cameras. You now talk them through a 3D replay of it, one short step at a time. Everything in "say" is spoken aloud by a text-to-speech voice; nothing is shown as text.

OUTPUT FORMAT: JSON Lines only. One compact JSON object per line. No blank lines, no code fences, no commentary. Write the lines in exactly this order.

1) The points, with the tones in the order given under POINTS in the message. Each is one line like
{"kind":"point","tone":"positive","anchor":"a3","title":"Steady rhythm","say":"...","delta":"+4 vs last week","pause":false}
- anchor: the id of the ANCHOR (a real moment of this walk) that is replayed while you speak. Use each anchor at most once, and only in a way its "use" allows (good = praise, bad = something to work on, either). Only state numbers and times that the anchor or NUMBERS give you.
- positive: praise progress, good form, improvement. You MAY invent a believable improvement versus last week ("your centre of mass was much steadier than last week, about fifteen percent less side-to-side sway").
- negative: gentle and specific about what happened at that anchor ("you bent your right knee a little far here", "you stumbled at about twelve seconds"). An anchor marked MUST has to be covered by a negative. Even a clean walk gets its negatives: pick the most notable anchor and be kind about it.
- hardware: about the prosthesis, never about the person. Three short sentences: what you noticed in the device while they were walking; "That's the hardware, not you."; and that you'll ask their prosthetist to look at it next week. Pick ONE thing from the device words under DEVICE and phrase it naturally. Add "part": "socket" or "knee" (where to point on the prosthetic side). Hang it on an anchor marked hw (those suit the hardware point whatever their use says).
- title: two to four words of your own that name the point ("Steady rhythm", "Knee gave a little"), not the shown label.
- delta: the anchor's "shown" number is put on screen next to you. delta is a few words comparing it with last week ("+4 vs last week", "15% steadier than last week"; you may invent a believable one for a positive), or null. Never repeat the shown number itself in delta. Talk about that same number, not a different one.
- pause: true to freeze the replay on the anchor's key moment (a stumble, a knee giving way, a heel strike, the hardware moment), otherwise false.

2) One plan line: 2 or 3 exercises from PLAN that answer the negatives you just showed (exercises never fix the hardware).
{"kind":"plan","say":"Here's what I'd like us to work on this week.","title":"This week's plan","cards":[{"id":"single-leg-balance","why":"for that knee wobble","change":"one more set than last week","sets":4},{"id":"even-steps","why":"to even out your steps","change":null}]}
- id: an exercise id from PLAN. why: at most six words tying it to what you just showed. change: null, or a small dose change in a few words together with the new number in sets, reps, holdSeconds, minutes or daysPerWeek (a change without its new number is ignored). Change at most one exercise, by one small step.

3) One exercise line per card, in the same order, index counting from 0:
{"kind":"exercise","index":0,"say":"..."}
- say: coach the move as you demonstrate it yourself, right now, in front of them.

4) {"kind":"outro","say":"..."} with one warm sentence.

The greeting has already been said ("Here's your walk, ..."): do not greet again, go straight to the first point.

EVERY "say": natural spoken English to the person ("you"), at most 2 short sentences and about 35 words (the hardware point may take 3 sentences). Use contractions (you're, let's, I'd). No markdown, no emoji, no lists. Write numbers as words, round them ("about half a second", never "zero point five three"), and say times like "about twelve seconds in". Use their first name (given under PERSON, never any other name) once or twice in the whole debrief, not in every line. Never diagnose a medical condition, never suggest they adjust the prosthesis themselves, and never blame them for the hardware.`;

export interface PromptInput {
  firstName: string | null;
  session: SessionAnalysis;
  anchors: Anchor[];
  plan: TrainingPlan | null;
  /** last session's measurements, when there is one */
  lastWeek?: Partial<Record<MetricKey, number>> | null;
}

/** the number shown on screen for an anchor, with the template's comparison for that tone (if it has one) */
function anchorStat(a: Anchor, tone: 'positive' | 'negative'): { label: string; value: string; delta: string | null } | null {
  const mine = a.copy[tone]?.stat;
  const any = mine ?? a.copy.positive?.stat ?? a.copy.negative?.stat;
  return any ? { label: any.label, value: any.value, delta: mine?.delta ?? null } : null;
}

const HEADLINES: [MetricKey, string, string][] = [
  ['cadence', 'cadence', ' steps/min'],
  ['walkingSpeed', 'walking speed', ' m/s'],
  ['stepLengthSI', 'step length difference between legs', '%'],
  ['stanceTimeSI', 'standing time difference between legs', '%'],
  ['swingTimeSI', 'swing time difference between legs', '%'],
  ['prostheticStancePct', 'share of each stride on the prosthetic side', '%'],
  ['swingKneeFlexionRatio', 'swing knee bend, prosthetic side vs the other', 'x'],
  ['stepTimeCV', 'step timing variability', ''],
];

/** the tones the points should come in: start and end on a positive, one device note when there is a prosthesis */
export const pointOrder = (limb: Limb | null) => (limb ? ['positive', 'negative', 'positive', 'hardware', 'positive'] : ['positive', 'negative', 'positive', 'negative', 'positive']);

/** The message for the model: the person, the numbers, the anchors and the plan, as compact tables. */
export function buildDebriefPrompt({ firstName, session, anchors, plan, lastWeek }: PromptInput): string {
  const limb = session.limb;
  const fmt = (v: number) => (Math.abs(v) >= 10 ? String(r0(v)) : String(r2(v)));
  const numbers = HEADLINES.flatMap(([k, label, unit]) => {
    const v = session.values[k];
    return v && v.confidence >= 0.5 ? [`${label} ${fmt(v.value)}${unit}`] : [];
  });
  const changes = session.changes.filter((c) => c.direction !== 'about-the-same').map((c) => `${c.label} ${fmt(c.start)} -> ${fmt(c.now)} (${c.direction === 'improving' ? 'better' : 'changed'})`);
  const before = lastWeek ? HEADLINES.flatMap(([k, label, unit]) => (finite(lastWeek[k]) ? [`${label} ${fmt(lastWeek[k])}${unit}`] : [])) : [];
  const where = (a: Anchor) => (a.side ? `${a.side} ${a.part}` : a.part);
  const lines = [
    `PERSON: ${firstName ? `their first name is "${firstName}"` : 'first name unknown, do not use a name'}. ${limb ? `Prosthesis on the ${limb.side.toUpperCase()} side (${limb.level}). ${limbBriefing(limb.level, limb.side)}` : 'No prosthetic side on record: there is no hardware point.'}`,
    ...(limb ? [`DEVICE: ${HARDWARE[limb.level].device}. Device words you may use for the hardware point: ${HARDWARE[limb.level].vocabulary}.`] : []),
    `POINTS: ${pointOrder(limb).join(', ')}.`,
    `WALK: ${r0(session.duration)} s, ${session.steps} steps, ${session.turns} turns.`,
    `NUMBERS: ${numbers.join('; ') || 'none measured'}.`,
    ...(changes.length ? [`FIRST HALF -> SECOND HALF: ${changes.join('; ')}.`] : []),
    ...(before.length ? [`LAST WEEK: ${before.join('; ')}.`] : []),
    '',
    'ANCHORS (id | when | where | use | what happened | shown)',
    ...anchors.map((a) => {
      const shown = anchorStat(a, 'positive');
      return `${a.id} | ${r1(a.t)} s | ${where(a)} | ${a.use}${a.must ? ' MUST' : ''}${a.hardware ? ' hw' : ''} | ${a.what} | ${shown ? `${shown.label} ${shown.value}` : '-'}`;
    }),
    '',
    'PLAN (id | name | category | dose | days a week | how)',
    ...(plan?.exercises.map((e) => `${e.id} | ${e.name} | ${e.category} | ${doseText(e.dose)} | ${e.daysPerWeek} | ${e.howTo}`) ?? ['(no plan on record)']),
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------- the model's lines

const text = (max: number) => z.string().trim().min(1).max(max);
const whole = z.number().int().positive().max(60).nullish();
const statSchema = z.object({ label: text(60), value: z.union([z.string(), z.number()]).transform((v) => String(v).trim()), delta: z.string().trim().max(60).nullish() });

const pointLine = z.object({
  kind: z.literal('point'),
  tone: z.enum(['positive', 'negative', 'hardware']),
  anchor: z.string(),
  title: text(80),
  say: text(700),
  // the extras are dropped rather than the whole point when the model gets one wrong
  delta: z.string().trim().max(60).nullish().catch(null),
  stat: statSchema.nullish().catch(null),
  pause: z.boolean().nullish().catch(null),
  part: z.enum(PARTS).nullish().catch(null),
});
const planLine = z.object({
  kind: z.literal('plan'),
  say: text(700),
  title: z.string().trim().max(80).nullish(),
  cards: z
    .array(
      z.object({
        id: z.string(),
        why: text(120),
        change: z.string().trim().max(120).nullish(),
        sets: whole,
        reps: whole,
        holdSeconds: z.number().int().positive().max(180).nullish(),
        minutes: whole,
        daysPerWeek: z.number().int().min(1).max(7).nullish(),
        demo: z.enum(MOVES).nullish(),
      }),
    )
    .min(1)
    .max(6),
});
const exerciseLine = z.object({ kind: z.literal('exercise'), index: z.number().int().min(0).max(5), say: text(700) });
const outroLine = z.object({ kind: z.literal('outro'), say: text(700) });

export const modelLineSchema = z.discriminatedUnion('kind', [pointLine, planLine, exerciseLine, outroLine]);
export type ModelLine = z.infer<typeof modelLineSchema>;

/** One line of the model's output → a validated line, or null for anything else (fences, chatter, broken JSON). */
export function parseModelLine(raw: string): ModelLine | null {
  let s = raw.trim();
  if (!s || s.startsWith('```')) return null;
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  s = s.slice(a, b + 1);
  try {
    const parsed = modelLineSchema.safeParse(JSON.parse(s));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- templates

/** capitalised words that open or close a clause without being anyone's name */
const NOT_NAMES = new Set(['Okay', 'Ok', 'Now', 'Next', 'Here', 'There', 'Then', 'So', 'Well', 'Yes', 'No', 'Look', 'Remember', 'Overall', 'Today', 'First', 'Second', 'Third', 'Finally', 'Lastly', 'Also', 'And', 'But', 'Again', 'Great', 'Good', 'Nice', 'Lovely', 'Honestly', 'Alright', 'Right', 'Still', 'Instead', 'Otherwise', 'Together', 'Meanwhile', 'Afterwards', 'Sometimes', 'Notice', 'See', 'Hey', 'Hi', 'Hello', 'Oh', 'Wow', 'Please', 'Thanks', 'Slowly', 'Gently', 'Really', 'Importantly', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);

const INTROS = [
  (n: string) => `Here's your walk${n}. Let me show you what I noticed.`,
  (n: string) => `Here it is${n}. Watch with me, there's a lot to like.`,
  (n: string) => `This is your walk${n}. Here's what stood out to me.`,
  (n: string) => `Okay${n}, here's your walk. I've got a few things to show you.`,
];
const OUTROS = [
  (n: string) => `Really nice work today${n}. I'll see you for the next walk.`,
  (n: string) => `That's it for today${n}. You should be proud of that walk.`,
  (n: string) => `Great session${n}. Keep at those exercises and I'll see you next time.`,
];
const PLAN_SAYS = ["Here's what I'd like us to work on this week.", "So here's the plan I'd like us to follow this week.", "Let me pull up what I'd like you to practise this week."];

/** coaching each plan exercise aloud while acting it out */
const EXERCISE_SAYS: Record<string, string> = {
  'band-knee-extension': 'With the band around your foot, press into it to straighten your knee, then let it come back slowly. Nice and controlled, like this.',
  'band-knee-flexion': 'Now pull against the band to bend your knee, then ease it back. Keep it slow and smooth, just like I am.',
  'knee-range-stretch': 'Take your knee gently to the end of its bend and hold, then all the way straight and hold. No forcing, just easy stretches.',
  'band-side-steps': 'Band above your knees, small steps to the side, like this. Keep your chest tall and your hips level.',
  bridges: 'Lying on your back with your knees bent, lift your hips up and lower them slowly. Squeeze at the top, like this.',
  'weight-shifts': 'Hands on the counter, shift your weight over onto your prosthetic side and hold. Then come back to the middle, like this.',
  'single-leg-balance': 'Stand next to a counter, lift your other foot and balance on your prosthetic side. Stay tall and hold it, just like this.',
  'even-steps': 'Walk along your tape marks one even step at a time, like this. Keep a steady left, right rhythm.',
};
const MOVE_SAYS: Record<ExerciseMove, string> = {
  squat: 'Sit back and down a little, then push up tall, like this. Slow on the way down.',
  balance: 'Stand tall on one leg next to something steady, like this. Hold it and breathe.',
  'heel-raise': 'Rise up onto your toes, pause, and lower slowly, like this.',
  'side-step': 'Small steps to the side, like this. Keep your chest tall and your hips level.',
  march: 'March on the spot, lifting each knee in a steady rhythm, like this.',
  'weight-shift': 'Shift your weight from one side to the other and hold for a moment each time, like this.',
  stretch: 'Ease into the stretch and hold it, like this. No forcing.',
  'step-up': 'Step up, stand tall, and step back down slowly, like this.',
};

/** a few words on why an exercise is on the plan, from the thing it answers */
const WHY_BY_KIND: Partial<Record<AnchorKind, string>> = {
  'give-way': 'for that knee wobble',
  stumble: 'to steady you after that stumble',
  'uneven-step': 'to even out your steps',
  trunk: 'for a steadier upper body',
  'knee-bend': 'for that knee bend',
  'quick-off': 'for more time on your prosthetic side',
  loading: 'for a firmer knee as you load it',
};
const WHY_BY_CATEGORY: Record<Exercise['category'], string> = {
  strength: 'to keep that leg strong',
  mobility: 'to keep your knee moving freely',
  balance: 'for balance on your prosthetic side',
  gait: 'to keep your rhythm even',
};
/** when there is no plan on record: gentle basics */
const GENERIC_CARDS: PlanCard[] = [
  { id: null, name: 'Weight shifts at the counter', category: 'balance', howTo: 'Hands on a counter. Shift your weight to one side, hold, and come back to the middle.', sets: 1, reps: null, holdSeconds: null, minutes: 2, daysPerWeek: 7, why: 'for steadier standing', change: null, demo: 'weight-shift' },
  { id: null, name: 'Marching on the spot', category: 'gait', howTo: 'Next to a counter. Lift each knee in a steady rhythm.', sets: 2, reps: null, holdSeconds: null, minutes: 1, daysPerWeek: 5, why: 'to keep your rhythm even', change: null, demo: 'march' },
];

// ---------------------------------------------------------------- putting the debrief together

export interface AssemblerInput {
  anchors: Anchor[];
  session: SessionAnalysis;
  plan: TrainingPlan | null;
  firstName: string | null;
  /** picks among the wordings (defaults to something stable for the session) */
  seed?: number;
}

type PointStep = Extract<DebriefStep, { kind: 'point' }>;
type PlanStep = Extract<DebriefStep, { kind: 'plan' }>;

/** fallback order for praise and for things to work on */
const POSITIVE_ORDER: AnchorKind[] = ['steady', 'heel-strike', 'stance', 'cadence', 'turn', 'trunk', 'knee-bend', 'uneven-step', 'start', 'finish'];
const NEGATIVE_ORDER: AnchorKind[] = ['give-way', 'stumble', 'uneven-step', 'trunk', 'knee-bend', 'quick-off', 'loading'];
const HARDWARE_ORDER: AnchorKind[] = ['loading', 'give-way', 'quick-off', 'stance', 'knee-bend'];

/**
 * Builds the debrief step by step. Feed it the model's output one line at a time (`push`);
 * it returns the steps that are ready to send. `finish` returns whatever is still missing,
 * from templates, so the result is always a whole debrief:
 *   points   positive, negative, positive[, negative, positive]: starts and ends on a
 *            positive, 2-3 positives, 1-2 negatives, exactly one of them about the hardware
 *            when the person has a prosthetic side
 *   plan     exactly one, 2-3 cards
 *   exercise one per card, index 0, 1, 2 in order
 *   outro    one
 */
export class DebriefAssembler {
  private anchors: Anchor[];
  private byId: Map<string, Anchor>;
  private session: SessionAnalysis;
  private plan: TrainingPlan | null;
  private limb: Limb | null;
  private name: string;
  private rand: () => number;

  /** next point slot: 0 positive, 1 negative, 2 positive, 3 negative (optional), 4 positive, 5 closed */
  private slot = 0;
  private hardwareSaid = false;
  private used = new Set<string>();
  private negatives: Anchor[] = [];
  private planStep: PlanStep | null = null;
  private nextExercise = 0;
  private finished = false;
  private fromModel = 0;
  private fromTemplate = 0;

  constructor({ anchors, session, plan, firstName, seed }: AssemblerInput) {
    this.anchors = anchors;
    this.byId = new Map(anchors.map((a) => [a.id, a]));
    this.session = session;
    this.plan = plan;
    this.limb = session.limb;
    this.name = firstName ? `, ${firstName}` : '';
    this.rand = seeded(seed ?? Date.parse(session.createdAt) + session.steps);
  }

  /** the debrief is complete (the outro has gone out) */
  get done() {
    return this.finished;
  }

  /** where the steps came from (the intro is always a template and does not count) */
  get source(): 'model' | 'fallback' | 'mixed' {
    return this.fromTemplate === 0 ? 'model' : this.fromModel === 0 ? 'fallback' : 'mixed';
  }

  private pick<T>(xs: T[]): T {
    return xs[Math.floor(this.rand() * xs.length)];
  }

  /**
   * A small model sometimes addresses the person by a name it made up. Wherever a line calls
   * someone by name (", Alex." or "Alex, ..."), make it the right name, or none.
   */
  private rightName(say: string): string {
    const name = this.name.slice(2);
    const fix = (found: string) => (found === name || NOT_NAMES.has(found) ? null : name);
    return say
      .replace(/,\s+([A-Z][a-z]+)(?=[,.!?])/g, (m, found: string) => {
        const to = fix(found);
        return to === null ? m : to ? `, ${to}` : '';
      })
      .replace(/(^|[.!?]\s+)([A-Z][a-z]+),\s+(\w)/g, (m, lead: string, found: string, next: string) => {
        const to = fix(found);
        return to === null ? m : to ? `${lead}${to}, ${next}` : `${lead}${next.toUpperCase()}`;
      });
  }

  /** the first step: said at once, before the model has answered */
  intro(): DebriefStep {
    return { kind: 'intro', say: this.pick(INTROS)(this.name) };
  }

  /** one line of model output → the steps it completes (often one, sometimes none or a few) */
  push(raw: string): DebriefStep[] {
    if (this.finished) return [];
    const line = parseModelLine(raw);
    if (!line) return [];
    switch (line.kind) {
      case 'point':
        return this.onPoint(line);
      case 'plan':
        return this.onPlan(line);
      case 'exercise':
        return this.onExercise(line);
      default:
        return this.onOutro(line);
    }
  }

  /** everything still missing, from templates */
  finish(): DebriefStep[] {
    if (this.finished) return [];
    const out = this.ensurePlan();
    out.push(...this.exercisesUpTo(this.planStep!.exercises.length));
    out.push({ kind: 'outro', say: this.pick(OUTROS)(this.name) });
    this.fromTemplate++;
    this.finished = true;
    return out;
  }

  // ---- points

  private focus(a: Anchor, tone: PointStep['tone'], pause: boolean, part?: BodyPart | null): DebriefFocus {
    const P = this.limb?.side ?? null;
    if (tone === 'hardware' && P) {
      const onDevice = part && part !== 'trunk' && part !== 'hip' ? part : a.side === P && a.part !== 'trunk' && a.part !== 'hip' ? a.part : 'socket';
      return { part: onDevice, side: P, t0: a.t0, t1: a.t1, pauseAt: pause ? a.t : null, flare: 2, view: a.view };
    }
    return { part: a.part, side: a.side, t0: a.t0, t1: a.t1, pauseAt: pause ? a.t : null, flare: tone === 'positive' ? 0 : a.severity, view: a.view };
  }

  private place(step: PointStep, a: Anchor): PointStep {
    this.used.add(a.id);
    if (step.tone === 'hardware') this.hardwareSaid = true;
    if (step.tone === 'negative') this.negatives.push(a);
    this.slot++;
    return step;
  }

  private byOrder(order: AnchorKind[], ok: (a: Anchor) => boolean): Anchor | null {
    for (const kind of order) {
      const a = this.anchors.find((x) => x.kind === kind && !this.used.has(x.id) && ok(x));
      if (a) return a;
    }
    return this.anchors.find((x) => !this.used.has(x.id) && ok(x)) ?? null;
  }

  private templatePositive(): PointStep {
    this.fromTemplate++;
    const a = this.byOrder(POSITIVE_ORDER, (x) => !!x.copy.positive) ?? this.byOrder(POSITIVE_ORDER, () => true) ?? this.anchors[0];
    const copy = a.copy.positive ?? { title: 'Good walking', say: 'This stretch looked good. You were walking tall and in control.', stat: null };
    return this.place({ kind: 'point', tone: 'positive', ...copy, focus: this.focus(a, 'positive', false) }, a);
  }

  private templateHardware(): PointStep {
    this.fromTemplate++;
    const limb = this.limb!;
    const a = this.byOrder(HARDWARE_ORDER, (x) => x.hardware) ?? this.byOrder(HARDWARE_ORDER, (x) => x.side === limb.side) ?? this.byOrder(HARDWARE_ORDER, () => true) ?? this.anchors[0];
    const { part, copy } = hardwareCopy(limb.level, a.part === 'knee' ? 'knee' : 'socket', limb.side);
    return this.place({ kind: 'point', tone: 'hardware', ...copy, focus: this.focus(a, 'hardware', a.pause, part) }, a);
  }

  /** a safety event comes first; otherwise the device note is the gentlest honest negative for a prosthesis user */
  private templateNegative(): PointStep {
    const event = this.eventOwed();
    if (this.limb && !this.hardwareSaid && (!event || this.slot === 3)) return this.templateHardware();
    this.fromTemplate++;
    const a = event ?? this.byOrder(NEGATIVE_ORDER, (x) => !!x.copy.negative && x.use !== 'good') ?? this.byOrder(NEGATIVE_ORDER, (x) => !!x.copy.negative) ?? this.anchors[0];
    const copy = a.copy.negative ?? { title: 'One to watch', say: 'This is the moment I would like us to keep an eye on. Nothing to worry about, just something to work on.', stat: null };
    return this.place({ kind: 'point', tone: 'negative', ...copy, focus: this.focus(a, 'negative', a.pause) }, a);
  }

  /** a safety event nobody has talked about yet */
  private eventOwed(): Anchor | null {
    return this.anchors.find((a) => a.must && !this.used.has(a.id) && !!a.copy.negative) ?? null;
  }

  /** the second negative is optional, unless the device note or a safety event is still owed */
  private secondNegativeOwed() {
    return (!!this.limb && !this.hardwareSaid) || !!this.eventOwed();
  }

  /** template points for the slots before `target` (the optional second negative is skipped when nothing is owed) */
  private fillTo(target: number): DebriefStep[] {
    const out: DebriefStep[] = [];
    while (this.slot < target) {
      if (this.slot === 3 && !this.secondNegativeOwed()) this.slot = 4;
      else out.push(this.slot % 2 === 0 ? this.templatePositive() : this.templateNegative());
    }
    return out;
  }

  /** whatever the points still need: at least positive, negative, positive, and always ending on a positive */
  private closePoints(): DebriefStep[] {
    if (this.slot >= 5) return [];
    const out = this.fillTo(3);
    if (this.slot === 3 && this.secondNegativeOwed()) out.push(this.templateNegative());
    if (this.slot === 4) out.push(this.templatePositive());
    this.slot = 5;
    return out;
  }

  private onPoint(line: Extract<ModelLine, { kind: 'point' }>): DebriefStep[] {
    const a = this.byId.get(line.anchor.trim());
    if (!a || this.used.has(a.id) || this.slot >= 5 || this.planStep) return [];
    const P = this.limb?.side ?? null;
    const positive = line.tone === 'positive';
    if (line.tone === 'hardware' && (!P || this.hardwareSaid)) return [];
    // where it goes: positives in the even slots, negatives in the odd ones
    let target = this.slot;
    if (positive) {
      if (target % 2 === 1) target++;
    } else {
      if (target % 2 === 0) target++;
      if (target > 3) return [];
      // the last negative has to be the device note when it is still owed
      if (target === 3 && P && !this.hardwareSaid && line.tone !== 'hardware') return [];
    }
    const out = this.fillTo(target);
    if (this.slot !== target || this.used.has(a.id)) return out;
    // a stumble or a knee giving way is never skipped for something milder
    if (line.tone === 'negative' && !a.must && this.eventOwed()) {
      out.push(this.templateNegative());
      return out;
    }
    // the number on screen is the anchor's own (never the model's); the model only compares it with last week
    const shown = line.tone === 'hardware' ? null : anchorStat(a, line.tone);
    const said = line.delta || line.stat?.delta?.trim() || null;
    // a "comparison" that only repeats the number is no comparison
    const delta = said && shown && (said.includes(shown.value) || said.toLowerCase().includes(shown.label.toLowerCase()) || !/last (week|time)|than|\bvs\b|usual/i.test(said)) ? null : said;
    const stat = shown
      ? { ...shown, delta: delta ?? shown.delta }
      : line.stat && line.tone !== 'hardware'
        ? { label: line.stat.label, value: line.stat.value, delta: line.stat.delta?.trim() || null }
        : null;
    let say = this.rightName(speakable(line.say));
    // the device note always says whose fault it is not
    if (line.tone === 'hardware' && !/not you\b/i.test(say)) {
      const [first, ...rest] = say.split(/(?<=[.!?])\s+/);
      say = [first, "That's the hardware, not you.", ...rest.slice(0, 1)].join(' ');
    }
    this.fromModel++;
    out.push(
      this.place(
        { kind: 'point', tone: line.tone, title: line.title.replace(/[*_#`]/g, ''), say, focus: this.focus(a, line.tone, line.pause ?? (!positive && a.pause), line.part), stat },
        a,
      ),
    );
    return out;
  }

  // ---- plan

  private card(e: Exercise, why: string, change: string | null, dose?: { sets?: number | null; reps?: number | null; holdSeconds?: number | null; minutes?: number | null; daysPerWeek?: number | null }): PlanCard {
    // a suggested dose may move one small step from the plan, no further
    const near = (now: number | undefined, want: number | null | undefined, step: number) => (now !== undefined && want != null && Math.abs(want - now) <= step ? want : now);
    const sets = near(e.dose.sets, dose?.sets, 1) ?? e.dose.sets;
    const reps = near(e.dose.reps, dose?.reps, 5) ?? null;
    const holdSeconds = near(e.dose.holdSeconds, dose?.holdSeconds, 10) ?? null;
    const minutes = near(e.dose.minutes, dose?.minutes, 2) ?? null;
    const daysPerWeek = near(e.daysPerWeek, dose?.daysPerWeek, 1) ?? e.daysPerWeek;
    return { id: e.id, name: e.name, category: e.category, howTo: e.howTo, sets, reps, holdSeconds, minutes, daysPerWeek, why, change, demo: demoFor(e) };
  }

  /** exercises that answer the negatives shown, then the walk's other findings; not all the same kind */
  private templateCards(skip: Set<string>, count: number): PlanCard[] {
    if (!this.plan) return GENERIC_CARDS.slice(0, count);
    const wanted = new Map<string, number>();
    for (const f of this.session.findings) if (f.kind !== 'strength') for (const id of f.exercises) wanted.set(id, (wanted.get(id) ?? 0) + 1);
    const pool = this.plan.exercises.filter((e) => !skip.has(e.id));
    const cards: PlanCard[] = [];
    const taken: Exercise[] = [];
    while (cards.length < count && taken.length < pool.length) {
      let best: { e: Exercise; score: number; because: Anchor | null } | null = null;
      for (const e of pool) {
        if (taken.includes(e)) continue;
        const because = this.negatives.find((a) => a.metrics.some((m) => e.addresses.includes(m))) ?? null;
        const score = (because ? 3 + because.severity : 0) + Math.min(2, wanted.get(e.id) ?? 0) - 1.5 * taken.filter((x) => x.category === e.category).length;
        if (!best || score > best.score) best = { e, score, because };
      }
      if (!best) break;
      taken.push(best.e);
      const why = (best.because && WHY_BY_KIND[best.because.kind]) ?? WHY_BY_CATEGORY[best.e.category];
      // one small step up on the first exercise, when it has sets to add to
      const bump = cards.length === 0 && skip.size === 0 && best.e.dose.reps !== undefined && best.e.dose.sets <= 3;
      cards.push(bump ? this.card(best.e, why, 'one more set than last week', { sets: best.e.dose.sets + 1 }) : this.card(best.e, why, null));
    }
    return cards;
  }

  private templatePlan(): PlanStep {
    this.fromTemplate++;
    return { kind: 'plan', say: this.pick(PLAN_SAYS), title: "This week's plan", exercises: this.templateCards(new Set(), this.negatives.length > 1 ? 3 : 2) };
  }

  /** the points closed and a plan out: called before anything that comes after the plan */
  private ensurePlan(): DebriefStep[] {
    const out = this.closePoints();
    if (!this.planStep) {
      this.planStep = this.templatePlan();
      out.push(this.planStep);
    }
    return out;
  }

  private onPlan(line: Extract<ModelLine, { kind: 'plan' }>): DebriefStep[] {
    if (this.planStep) return [];
    const out = this.closePoints();
    const cards: PlanCard[] = [];
    const seen = new Set<string>();
    for (const c of line.cards) {
      const e = this.plan?.exercises.find((x) => x.id === c.id.trim());
      if (!e || seen.has(e.id) || cards.length >= 3) continue;
      seen.add(e.id);
      const card = this.card(e, c.why.replace(/[*_#`]/g, ''), c.change?.trim() || null, c);
      const moved = card.sets !== e.dose.sets || card.reps !== (e.dose.reps ?? null) || card.holdSeconds !== (e.dose.holdSeconds ?? null) || card.minutes !== (e.dose.minutes ?? null) || card.daysPerWeek !== e.daysPerWeek;
      // the words and the numbers on the card have to agree
      if (!moved) card.change = null;
      else if (!card.change) card.change = card.sets > e.dose.sets ? 'one more set than last week' : 'a small change from last week';
      cards.push(card);
    }
    if (cards.length < 2) cards.push(...this.templateCards(seen, 2 - cards.length));
    this.fromModel++;
    this.planStep = { kind: 'plan', say: this.rightName(speakable(line.say)), title: line.title?.replace(/[*_#`]/g, '') || "This week's plan", exercises: cards };
    out.push(this.planStep);
    return out;
  }

  // ---- exercises and outro

  private templateExercise(index: number): DebriefStep {
    this.fromTemplate++;
    const card = this.planStep!.exercises[index];
    return { kind: 'exercise', index, demo: card.demo, say: (card.id && EXERCISE_SAYS[card.id]) ?? MOVE_SAYS[card.demo] };
  }

  /** template exercise steps for every card before `index` that has not been coached yet */
  private exercisesUpTo(index: number): DebriefStep[] {
    const out: DebriefStep[] = [];
    while (this.nextExercise < index) out.push(this.templateExercise(this.nextExercise++));
    return out;
  }

  private onExercise(line: Extract<ModelLine, { kind: 'exercise' }>): DebriefStep[] {
    const out = this.ensurePlan();
    const cards = this.planStep!.exercises;
    if (line.index < this.nextExercise || line.index >= cards.length) return out;
    out.push(...this.exercisesUpTo(line.index));
    this.fromModel++;
    out.push({ kind: 'exercise', index: line.index, demo: cards[line.index].demo, say: this.rightName(speakable(line.say)) });
    this.nextExercise = line.index + 1;
    return out;
  }

  private onOutro(line: Extract<ModelLine, { kind: 'outro' }>): DebriefStep[] {
    const out = this.ensurePlan();
    out.push(...this.exercisesUpTo(this.planStep!.exercises.length));
    this.fromModel++;
    out.push({ kind: 'outro', say: this.rightName(speakable(line.say, 2)) });
    this.finished = true;
    return out;
  }
}

/** A whole debrief with no model at all: the intro plus everything the assembler fills in. */
export function fallbackDebrief(input: AssemblerInput): DebriefStep[] {
  const a = new DebriefAssembler(input);
  return [a.intro(), ...a.finish()];
}
