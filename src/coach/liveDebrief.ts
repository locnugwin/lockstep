import { z } from 'zod';
import type { Side } from '../pose/landmarks';
import type { AmputationLevel, Limb } from '../pose/limb';
import { median, otherSide, type GaitAnalysis, type Step } from './gait';
import { limbBriefing } from './limbs';
import type { SafetyEvent } from './liveCoach';
import type { BodyPart, CorrectedMoment, DebriefFocus, DebriefSide, DebriefStep, ExerciseMove, PlanCard } from './liveDebriefTypes';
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
  s = s.replace(/\bcm\b/g, 'centimetres').replace(/°/g, ' degrees').replace(/%/g, ' percent').replace(/\bsteps\/min\b/g, 'steps per minute').replace(/\bm\/s\b/g, 'metres per second');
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
export const HARDWARE: Record<AmputationLevel, { device: string; noticed: string[]; ask: string[]; seen: RegExp }> = {
  rotationplasty: {
    device:
      "a socket around the rotated foot, held by a thigh cuff with external hinge joints at the sides. The person's own rotated ankle works as the knee: there is NO mechanical knee unit, so never say \"prosthetic knee\"",
    noticed: ['a little extra play in the hinge joint of your prosthesis as you put weight on it', 'the socket shifting slightly as you loaded it'],
    ask: ['look at the hinges and the alignment', 'check the socket and cuff fit'],
    seen: /hinge|socket|cuff/i,
  },
  transfemoral: {
    device: 'a socket on the thigh, a mechanical prosthetic knee unit, a pylon and a foot',
    noticed: ['a little extra give in your prosthetic knee as you put weight on it', 'your prosthetic knee swinging through a little slowly', 'the socket shifting slightly as you loaded it'],
    ask: ["look at the knee's stance control and the alignment", "look at the knee's swing resistance", 'check the socket fit'],
    seen: /knee|socket/i,
  },
  transtibial: {
    device: 'a below-knee socket, a pylon and a foot. The knee is their own: never say "prosthetic knee"',
    noticed: ['the socket pistoning slightly as you put weight on it', 'the socket shifting slightly as you loaded it'],
    ask: ['check the socket fit and the pylon alignment'],
    seen: /socket/i,
  },
  unknown: {
    device: 'a lower-limb prosthesis (the level is not recorded): keep to the socket',
    noticed: ['the socket shifting slightly as you loaded it'],
    ask: ['look at the fit and the alignment'],
    seen: /socket/i,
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

/**
 * The chip title (and where to point) for a device note the model worded: named from what it
 * says it saw, never from the model's spelling. Null when it names nothing that can be seen on
 * this person's device (a guess at the cause, or a part they don't have).
 */
function hardwareTitle(say: string, level: AmputationLevel): { title: string; part: BodyPart } | null {
  const has = (re: RegExp) => re.test(say);
  if (!HARDWARE[level].seen.test(say) || !has(/play|shift|piston|give|gave|mov|slip|loose|slow/i)) return null;
  if (level !== 'transfemoral' && has(/prosthetic knee|knee unit|stance control|swing resistance/i)) return null;
  if (has(/hinge/i)) return { title: 'Hinge joint play', part: 'knee' };
  if (has(/piston/i)) return { title: 'Socket pistoning', part: 'socket' };
  if (level === 'transfemoral' && has(/knee/i)) return has(/swing|slow/i) ? { title: 'Knee swing resistance', part: 'knee' } : { title: 'Prosthetic knee give', part: 'knee' };
  return { title: 'Socket shifting', part: 'socket' };
}

/** what a point about each kind of anchor has to be talking about, so the words fit the title and number beside them */
const TOPIC: Partial<Record<AnchorKind, RegExp>> = {
  'knee-bend': /knee/i,
  'give-way': /knee/i,
  'swing-out': /swing|swung|side|wide|out\b/i,
  stumble: /stumbl|trip|tipp|pitch|caught|balance/i,
  trunk: /upper body|trunk|chest|torso|posture|sway|lean|shoulder|cent(re|er) of mass/i,
  'uneven-step': /step|stride/i,
  'heel-strike': /heel|foot|land/i,
  steady: /stride|step|timing|rhythm|pace/i,
  cadence: /rhythm|cadence|steps (a|per) minute|pace|tempo/i,
  turn: /turn/i,
  stance: /prosthe|weight|stood|stand|\bside\b|\bleg\b/i,
  'quick-off': /prosthe|weight|stood|stand|\bside\b|\bleg\b|step/i,
  loading: /knee|weight|load/i,
};

/** the unit of a number on screen ("29°" → "°"), or of the first number in a comparison; null for a bare number */
const unitOf = (text: string) => text.match(/\d\s*(°|cm|%|steps\/min|s\b)/)?.[1] ?? null;

/** "three centimeters longer than last week" → "3 cm longer than last week": chips read better with digits */
function chipText(delta: string): string {
  return delta
    .replace(new RegExp(`\\b(${NUMBER_RE})\\b`, 'gi'), (m) => String(WORD_TO_NUMBER.get(m.toLowerCase()) ?? m))
    .replace(/(\d)\s*percent/gi, '$1%')
    .replace(/(\d)\s*centimet(?:re|er)s?/gi, '$1 cm')
    .replace(/(\d)\s*degrees?/gi, '$1°')
    .replace(/(\d)\s*seconds?/gi, '$1 s')
    .replace(/steps (?:a|per) minute/gi, 'steps/min')
    .trim();
}

// ---------------------------------------------------------------- words back to numbers, and checks on what the model says

const NUMBER_WORDS = Array.from({ length: 61 }, (_, k) => words(k));
const WORD_TO_NUMBER = new Map(NUMBER_WORDS.map((w, k) => [w, k]));
const NUMBER_RE = [...NUMBER_WORDS].sort((a, b) => b.length - a.length).join('|');
/** "about thirteen seconds in", "at twelve seconds", "the sixteen second mark": a time of the walk, not a duration */
const TIME_OF_WALK = new RegExp(`(\\b(?:at|about|around|near|after|roughly|approximately|by)\\s+(?:about\\s+|around\\s+|roughly\\s+)?(?:the\\s+)?)(${NUMBER_RE})(\\s+seconds?\\b(?:\\s+(?:in|into|mark)\\b)?)|\\b(${NUMBER_RE})(\\s+seconds?\\s+(?:in|into|mark)\\b)`, 'gi');

/**
 * The model's line with any time of the walk made the anchor's own ("about thirteen seconds
 * in"); null when it names a time for something that has none (praise for the whole walk).
 */
function rightTime(say: string, a: Anchor): string | null {
  let named = false;
  const want = words(Math.round(a.t));
  const out = say.replace(TIME_OF_WALK, (_m, lead: string | undefined, n1: string | undefined, tail1: string | undefined, n2: string | undefined, tail2: string | undefined) => {
    named = true;
    return n1 !== undefined ? `${lead}${want}${tail1}` : `${/^[A-Z]/.test(n2 ?? '') ? cap(want) : want}${tail2}`;
  });
  return named && (a.wholeWalk || Math.round(a.t) < 2) ? null : out;
}

const UP = /\+\s*\d|\b(more|faster|quicker|higher|longer|deeper|bigger|further|up)\b/i;
const DOWN = /[-\u2212]\s*\d|\b(less|fewer|slower|lower|shorter|smaller|down)\b/i;
const SAME = /\b(usual|usually|same as|the same|unchanged|no change|typical|normal|as always|right on)\b/i;
/** which way a comparison points, when it says */
const direction = (text: string): 'up' | 'down' | null => (UP.test(text) === DOWN.test(text) ? null : UP.test(text) ? 'up' : 'down');

/**
 * Does the on-screen comparison with last week fit what is being said? It must be a
 * comparison, must not sit next to "your usual", must point the same way as the spoken
 * comparison, and must not quote a different amount. When in doubt the answer is no.
 */
export function deltaFits(say: string, delta: string): boolean {
  if (!/last (week|time)|\bthan\b|\bvs\b/i.test(delta)) return false;
  if (SAME.test(say)) return false;
  const compared = say.split(/(?<=[.!?])\s+/).filter((x) => /last (week|time)|than before|improv|progress/i.test(x)).join(' ');
  const a = direction(delta);
  const b = compared ? direction(compared) : null;
  if (a && b && a !== b) return false;
  const shown = (delta.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  const spoken = [...compared.toLowerCase().matchAll(new RegExp(`\\b(${NUMBER_RE})\\b`, 'g'))].map((m) => WORD_TO_NUMBER.get(m[1])!);
  if (shown.length && spoken.length && !shown.some((x) => spoken.includes(Math.round(x)))) return false;
  return true;
}

// ---------------------------------------------------------------- anchors

export type AnchorKind =
  | 'knee-bend'
  | 'give-way'
  | 'swing-out'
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
  | 'finish'
  | 'calm';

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
  /** about the walk as a whole: its replay window is only an example, so no time is named */
  wholeWalk: boolean;
  /** how to say when it happened ("about thirteen seconds in"), from `t`; null for a whole-walk anchor */
  timePhrase: string | null;
  /** measurements behind it, for choosing exercises */
  metrics: MetricKey[];
  /** what to say about it when the model is not there */
  copy: { positive?: PointCopy; negative?: PointCopy };
}

type Draft = Omit<Anchor, 'id' | 't0' | 't1' | 'must' | 'hardware' | 'pause' | 'wholeWalk' | 'timePhrase'> & { before: number; after: number; must?: boolean; hardware?: boolean; pause?: boolean; wholeWalk?: boolean };

/** praise keeps this far (s) from a knee giving way or a stumble: nobody is "nice and steady" a second after tripping */
const CLEAR_S = 3;
/** and its replay never comes within this (s) of one, or of a swing-out */
const PRAISE_GAP_S = 0.5;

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
  /** 'swing-outs': the review goes over swing-outs only, no knee buckle (the judges' demo) */
  focus?: ReviewFocus;
  /**
   * Seconds to add to the recording's clock when saying when something happened: an uploaded
   * video's recording starts where the walker was first seen, not at 0:00 of the video.
   */
  timeOffset?: number;
}

export type ReviewFocus = 'all' | 'swing-outs';

/**
 * Notable moments of this walk, in time order (ids a1, a2, ...). Always at least five, even
 * for a clean walk or a poor capture: the extremes are picked, however mild they are.
 */
export function pickAnchors({ gait: g, session, events = [], focus = 'all', timeOffset = 0 }: AnchorInput): Anchor[] {
  /** "about twelve seconds in", on the clock the person watches (the video's, for an upload) */
  const sayAt = (at: number) => secondsIn(at + timeOffset);
  const limb = session.limb;
  const P = limb?.side ?? null;
  const { t, knee, trunkForward, trunkLateral } = g.series;
  const n = t.length;
  const D = Math.max(1, Math.min(g.duration, n ? t[n - 1] : g.duration));
  const rand = seeded(n * 31 + g.steps.length * 7 + r0(D * 100));
  const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const walking = t.map((ti) => !g.bouts.length || g.bouts.some((b) => ti >= b.t0 && ti <= b.t1));
  const drafts: Draft[] = [];

  // ---- the scares first: a knee giving way, a stumble (from the analysis, plus what the live watch caught)
  const giveWays: { t: number; side: Side; extraDeg: number }[] = g.giveWays.map((w) => ({ t: w.t, side: w.side, extraDeg: w.extraDeg }));
  for (const e of events)
    if (e.kind === 'give-way' && e.t >= 0 && e.t <= D && !giveWays.some((w) => w.side === e.side && Math.abs(w.t - e.t) < 1.5)) giveWays.push({ t: e.t, side: e.side, extraDeg: e.extraDeg });
  const stumbles: { t: number; trunkDeg: number | null }[] = g.stumbles.map((s) => ({ t: s.t, trunkDeg: s.trunkDeg }));
  for (const e of events)
    if ((e.kind === 'stumble' || e.kind === 'fall') && e.t >= 0 && e.t <= D && !stumbles.some((s) => Math.abs(s.t - e.t) < 1.5))
      stumbles.push({ t: e.t, trunkDeg: e.kind === 'stumble' ? e.trunkDeg : null });
  const scares = [...giveWays.map((w) => w.t), ...stumbles.map((s) => s.t)];
  // a leg swinging out to the side (a swing-out, circumduction), from the analysis plus what the live watch caught
  const swingOuts: { t: number; side: Side; cm: number }[] = g.swingOuts.map((o) => ({ ...o }));
  for (const e of events)
    if (e.kind === 'swing-out' && e.t >= 0 && e.t <= D && !swingOuts.some((o) => o.side === e.side && Math.abs(o.t - e.t) < 0.8)) swingOuts.push({ t: e.t, side: e.side, cm: e.cm });
  /** every step that went wrong (a buckle, a swing-out, a stumble): praise never replays one */
  const faults = [...scares, ...swingOuts.map((o) => o.t)];
  /** the stretch [a, b] is well away from every fault */
  const clear = (a: number, b: number) => faults.every((x) => b < x - CLEAR_S || a > x + CLEAR_S);
  /** the candidates away from the scares; all of them when none is (only for things that are not praise) */
  const preferClear = <T,>(xs: T[], span: (x: T) => [number, number]) => {
    const calm = xs.filter((x) => clear(...span(x)));
    return calm.length ? calm : xs;
  };

  /** index of the largest value of f over the walking frames that are away from the scares */
  const argmax = (f: (i: number) => number, before = 0.9, after = 0.6) => {
    let k = -1;
    let best = -Infinity;
    for (let i = 0; i < n; i++) {
      if (!walking[i] || !clear(t[i] - before, t[i] + after)) continue;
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
            positive: { title: 'Good knee bend', say: `Your ${side} knee is bending nicely as it swings through here, about ${words(deg)} degrees. That bend is what clears your foot.`, stat: { ...stat, delta: `+${between(3, 6)}° vs last week` } },
            negative: { title: 'Shallow knee bend', say: `Your ${side} knee only bent about ${words(deg)} degrees as it swung through here, less than your other knee. A little more bend gives your foot more room to clear the floor.`, stat: { ...stat, delta: other !== null ? `other knee ${other}°` : null } },
          }
        : {
            positive: { title: 'Free knee swing', say: `Look at your ${side} knee here. It bent about ${words(deg)} degrees as your leg swung through, a nice free swing.`, stat: { ...stat, delta: `+${between(2, 4)}° vs last week` } },
            negative: { title: 'Deep knee bend', say: `You bent your ${side} knee a little far here, about ${words(deg)} degrees. Try a slightly smaller, smoother swing.`, stat: { ...stat, delta: null } },
          },
    });
  }

  // ---- one knee buckle at most, so the review stays on it: the worst one; with none, the stumble
  // that looks most like one (the knee that bent furthest past its usual as it took weight). The
  // stumbles themselves were dealt with live, and are not gone over again. With the review on
  // swing-outs only (the judges' demo), there is neither.
  const buckle = focus === 'swing-outs' ? null : worstBuckle();
  if (buckle) {
    const w = buckle;
    const deg = r0(w.extraDeg);
    const lurch = w.stumble ?? stumbles.find((s) => Math.abs(s.t - w.t) < 1.5) ?? null;
    drafts.push({
      kind: 'give-way',
      what: `the ${w.side} knee buckled: it bent ${deg}° more than it normally does while they stood on it${lurch ? `, and the upper body tipped forward${lurch.trunkDeg !== null ? ` ${r0(lurch.trunkDeg)}°` : ''} (a stumble, caught)` : ''}`,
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
      metrics: lurch ? ['stanceKneeGiveWay', 'nearFallEvents', 'swayIndex'] : ['stanceKneeGiveWay', 'nearFallEvents'],
      copy: {
        negative: {
          title: 'Knee buckled',
          say: lurch
            ? `${cap(sayAt(w.t))}, your ${w.side} knee gave a little as you put weight on it, and you tipped forward. You caught yourself well, and that knee is the main thing I'd like us to work on.`
            : `${cap(sayAt(w.t))}, your ${w.side} knee gave a little as you stood on it. You caught it well, and it's the main thing I'd like us to work on.`,
          stat: deg >= 3 ? { label: 'Extra knee bend', value: `${deg}°`, delta: null } : lurch?.trunkDeg != null ? { label: 'Trunk pitch', value: `${r0(lurch.trunkDeg)}°`, delta: null } : null,
        },
      },
    });
  }

  /** the worst buckle; with none, the stumble whose stance knee bent furthest past its usual */
  function worstBuckle(): { t: number; side: Side; extraDeg: number; stumble?: (typeof stumbles)[number] } | null {
    const worst = [...giveWays].sort((x, y) => y.extraDeg - x.extraDeg)[0];
    if (worst) return worst;
    // each leg's usual knee bend while standing on it
    const usual: Record<Side, number> = {
      left: median(knee.left.filter((_, i) => g.series.inStance.left[i] && walking[i])),
      right: median(knee.right.filter((_, i) => g.series.inStance.right[i] && walking[i])),
    };
    let best: { t: number; side: Side; extraDeg: number; stumble: (typeof stumbles)[number]; score: number } | null = null;
    for (const st of stumbles) {
      for (const side of ['left', 'right'] as const) {
        for (let i = 0; i < n; i++) {
          if (t[i] < st.t - 0.8 || t[i] > st.t + 0.4 || !g.series.inStance[side][i] || !finite(knee[side][i])) continue;
          const extra = knee[side][i] - (finite(usual[side]) ? usual[side] : 0);
          // the prosthetic side is the likelier one to give
          const score = extra + (side === P ? 3 : 0);
          if (!best || score > best.score) best = { t: t[i], side, extraDeg: Math.max(0, extra), stumble: st, score };
        }
      }
      // a stumble with no stance seen around it (a lost frame or two): still the prosthetic knee
      if (!best) best = { t: st.t, side: P ?? 'left', extraDeg: 0, stumble: st, score: -Infinity };
    }
    return best && { t: best.t, side: best.side, extraDeg: best.extraDeg, stumble: best.stumble };
  }

  // ---- the worst swing-out
  {
    const worst = [...swingOuts].sort((a, b) => b.cm - a.cm)[0];
    if (worst) {
      const cm = r0(worst.cm);
      const times = swingOuts.filter((o) => o.side === worst.side).length;
      drafts.push({
        kind: 'swing-out',
        what: `the ${worst.side} leg swung out to the side as it came through (circumduction): its foot's path bulged ${cm} cm sideways instead of going straight ahead${times > 1 ? `; that leg did it ${times} times in the walk` : ''}`,
        part: 'foot',
        side: worst.side,
        t: worst.t,
        before: 0.7,
        after: 0.7,
        view: 'front',
        use: 'bad',
        severity: cm >= 15 ? 2 : 1,
        must: true,
        pause: true,
        metrics: ['circumductionRatio'],
        copy: {
          negative: {
            title: 'Leg swung out',
            say: `${cap(sayAt(worst.t))}, your ${worst.side} leg swung out to the side as it came through, about ${words(cm)} centimeters wide${times > 1 ? `, and it did that ${times === 2 ? 'twice' : `${words(times)} times`}` : ''}. Swinging wide costs energy and pulls your balance to the side.`,
            stat: { label: 'Swing out', value: `${cm} cm`, delta: times > 1 ? `${times} times` : null },
          },
        },
      });
    }
  }

  // ---- biggest lean of the trunk: sideways when a front view saw it, else forward
  {
    const series = g.frontal ? trunkLateral : trunkForward;
    const typical = median(series.filter((_, i) => walking[i]));
    // measured away from the scares (those have their own anchor)
    const k = argmax((i) => Math.abs(series[i] - typical), 0.8, 0.8);
    const rest = scares.length ? 'for the rest of the walk ' : '';
    if (k >= 0) {
      const dev = r1(Math.abs(series[k] - typical));
      const whole = Math.max(1, r0(dev));
      const how = g.frontal ? 'to the side' : 'forward';
      const steady = dev < 6;
      drafts.push({
        kind: 'trunk',
        what: steady
          ? `${scares.length ? 'apart from that one moment, ' : ''}the upper body stayed steady: ${rest}it never moved more than ${dev < 1 ? 'a degree' : `${dev}°`} ${how}`
          : `biggest ${g.frontal ? 'side-to-side sway' : 'forward lean'} of the upper body: ${dev}° ${how}`,
        part: 'trunk',
        side: null,
        t: t[k],
        before: 0.8,
        after: 0.8,
        view: g.frontal ? 'front' : 'side',
        use: steady ? 'good' : 'either',
        severity: 1,
        // steadiness is about the walk, not about this second of it
        wholeWalk: steady,
        metrics: ['trunkLeanLateralDeg', 'trunkLeanForwardDeg', 'swayIndex'],
        copy: {
          positive: {
            title: 'Steady trunk',
            say: scares.length
              ? `For the rest of the walk your upper body stayed nice and steady. It hardly moved ${how} at all.`
              : dev < 1
                ? `Your upper body stayed nice and steady. Even here, at its biggest, it barely moved ${how} at all.`
                : `Your upper body stayed nice and steady. Even at its biggest, right here, it only moved about ${words(whole)} ${whole === 1 ? 'degree' : 'degrees'} ${how}.`,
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
    // not the step that was thrown by a stumble: that is the stumble's story
    for (const s of preferClear(steps, (x) => [x.t - 0.8, x.t + 0.6])) {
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
      const calm = clear(uneven.t - 0.8, uneven.t + 0.6);
      drafts.push({
        kind: 'uneven-step',
        what: `most uneven step: this ${uneven.side} step was ${cm} cm; steps with the other leg average ${usual} cm`,
        part: 'foot',
        side: uneven.side,
        t: uneven.t,
        before: 0.8,
        after: 0.6,
        view: 'side',
        use: diff >= 5 || !calm ? 'bad' : 'either',
        severity: 1,
        pause: true,
        metrics: ['stepLengthSI', 'stepTimeCV'],
        copy: {
          positive: diff < 5 && calm ? { title: 'Even steps', say: `Even your most uneven step, this one, was only about ${words(Math.max(1, diff))} centimetres off the others. That's lovely even stepping.`, stat: { ...stat, delta: `${between(2, 4)} cm more even than last week` } } : undefined,
          negative: {
            title: short ? 'Shorter step' : 'Longer step',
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
    const calm = steps.filter((s) => clear(s.t - 0.9, s.t + 0.5));
    const middle = calm.filter((s) => s.t > D / 3 && s.t < (2 * D) / 3);
    let best: Step | null = null;
    for (const s of middle.length >= 2 ? middle : calm) {
      if (!finite(s.length) || s === uneven) continue;
      if (!best || Math.abs(s.length - all) < Math.abs((best.length ?? Infinity) - all)) best = s;
    }
    if (best && finite(best.length)) {
      const cm = r0(best.length * 100);
      drafts.push({
        kind: 'heel-strike',
        what: `a clean heel strike with the ${best.side} foot: it lands well out in front, a ${cm} cm step`,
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
    if (run.some((s) => s.bout !== run[0].bout) || !clear(run[0].t - 0.1, run[4].t + 0.1)) continue;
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
          title: 'Even strides',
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
          title: 'Good rhythm',
          say: `Here you found a really good rhythm, about ${words(cad)} steps a minute. That's a confident, comfortable pace.`,
          stat: { label: 'Cadence', value: `${cad} steps/min`, delta: `+${between(3, 6)} vs last week` },
        },
      },
    });
  }

  // ---- a turn
  if (g.turns.length) {
    const turn = g.turns.filter((x) => x > 1.2 && x < D - 1.2 && clear(x - 1.1, x + 1.1)).reduce<number | null>((best, x) => (best === null || Math.abs(x - D / 2) < Math.abs(best - D / 2) ? x : best), null);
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
    // from the middle of the walk outwards, so that equal steps don't all point at the first one
    const mine = steps.filter((s) => s.side === P).sort((a, b) => Math.abs(a.t - D / 2) - Math.abs(b.t - D / 2));
    const soundStance = median(steps.filter((s) => s.side !== P).map((s) => s.stance ?? NaN));
    const myStance = median(mine.map((s) => s.stance ?? NaN));
    const longest = mine.filter((s) => clear(s.t - 0.3, s.t + (s.stance ?? 0) + 0.3)).reduce<Step | null>((best, s) => (finite(s.stance) && (!best || s.stance > (best.stance ?? 0)) ? s : best), null);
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
    // not the same second as the praise for standing on it
    const apart = mine.filter((s) => !longest || Math.abs(s.t - longest.t) > 2);
    const away = preferClear(apart.length ? apart : mine, (s) => [s.t - 0.6, s.t + 0.8]);
    const shortest = away.reduce<Step | null>((best, s) => (finite(s.stance) && s !== longest && (!best || s.stance < (best.stance ?? Infinity)) ? s : best), null);
    if (shortest && finite(shortest.stance) && Number.isFinite(myStance) && shortest.stance < 0.92 * myStance) {
      const sec = r2(shortest.stance);
      drafts.push({
        kind: 'quick-off',
        what: `quickest step off the ${P} (prosthetic) side: only ${sec} s standing on it (${r2(myStance)} s on most steps)`,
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
            title: 'Hurried step',
            say: `Here you hurried off your prosthetic side a little. Give it a moment longer and let it carry you.`,
            stat: { label: 'Time on prosthetic side', value: `${sec} s`, delta: `usually ${r2(myStance)} s` },
          },
        },
      });
    }
    const loaded = away.reduce<Step | null>((best, s) => (finite(s.kneeLoadPeak) && (!best || s.kneeLoadPeak > (best.kneeLoadPeak ?? -Infinity)) ? s : best), null);
    if (loaded && finite(loaded.kneeLoadPeak)) {
      const deg = r0(loaded.kneeLoadPeak);
      const usual = r0(median(mine.map((s) => s.kneeLoadPeak ?? NaN)));
      drafts.push({
        kind: 'loading',
        what: `the ${P} knee bent a touch more than on other steps as weight came onto the prosthesis: ${deg}° in early stance (${usual}° on most steps)`,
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
            title: 'Knee taking weight',
            say: `As your weight came onto your ${P} side here, that knee bent about ${words(deg)} degrees. Think about standing tall and firm on it.`,
            stat: { label: 'Knee bend on loading', value: `${deg}°`, delta: `usually ${usual}°` },
          },
        },
      });
    }
  }

  // ---- praise never plays over a fault: a stretch whose replay would show a buckle, a swing-out
  // or a stumble can't be praised (when it could be either, it can still be something to work on)
  const showsFault = (d: Draft) => faults.some((x) => x >= d.t - d.before - PRAISE_GAP_S && x <= d.t + d.after + PRAISE_GAP_S);
  for (let i = drafts.length - 1; i >= 0; i--) {
    const d = drafts[i];
    if (!d.copy.positive || !showsFault(d)) continue;
    if (d.use === 'good') drafts.splice(i, 1);
    else {
      d.copy = { negative: d.copy.negative };
      d.use = 'bad';
    }
  }

  // ---- too little to go on (a poor capture): the start and the end of the walk are always there
  const positives = () => drafts.filter((d) => d.copy.positive).length;
  if ((drafts.length < 5 || positives() < 3) && clear(0, 2.5))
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
  if ((drafts.length < 5 || positives() < 3) && clear(D - 2.5, D))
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

  // still short (a brief walk with a scare in the middle): the stretches furthest from any scare
  const calmAt: number[] = [];
  while ((drafts.length < 5 || positives() < 3) && calmAt.length < 5) {
    let best = D / 2;
    let far = -1;
    for (let x = Math.min(1, D / 2); x <= Math.max(D - 1, D / 2); x += 0.25) {
      const d = Math.min(...[...faults, ...calmAt].map((y) => Math.abs(y - x)), Infinity);
      if (d > far) {
        far = d;
        best = x;
      }
    }
    calmAt.push(best);
    drafts.push({
      kind: 'calm',
      what: 'a calm stretch of the walk: tall and in control',
      part: 'trunk',
      side: null,
      t: best,
      // as long a stretch as stays clear of the faults (a walk with one on every step still gets its shortest)
      before: Math.max(0.4, Math.min(1, far - PRAISE_GAP_S)),
      after: Math.max(0.4, Math.min(1, far - PRAISE_GAP_S)),
      view: 'angle',
      use: 'good',
      severity: 1,
      metrics: ['cadence'],
      copy: { positive: { title: 'Walking tall', say: `This stretch looked good. You were walking tall and in control.`, stat: null } },
    });
  }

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
      const wholeWalk = d.wholeWalk ?? false;
      // (the window as it finally is: praise still never shows a fault)
      if (d.copy.positive && faults.some((x) => x >= t0 - PRAISE_GAP_S && x <= t1 + PRAISE_GAP_S)) d = { ...d, copy: { negative: d.copy.negative }, use: 'bad' };
      return { ...d, id: `a${i + 1}`, t: r2(at), t0: r2(t0), t1: r2(t1), must: d.must ?? false, hardware: d.hardware ?? false, pause: d.pause ?? false, wholeWalk, timePhrase: wholeWalk ? null : sayAt(at) };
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

export const DEBRIEF_INSTRUCTIONS = `You are Melissa, a warm walking coach for people who use a lower-limb prosthesis. The person just finished a walk: either a short walk in front of the cameras, or a video of their walk that they uploaded (SOURCE in the message says which). You now talk them through a replay of it, one short step at a time. Everything in "say" is spoken aloud by a text-to-speech voice; nothing is shown as text.

OUTPUT FORMAT: JSON Lines only. One compact JSON object per line. No blank lines, no code fences, no commentary. Write the lines in exactly this order.

1) The points, with the tones in the order given under POINTS in the message. Each is one line like
{"kind":"point","tone":"positive","anchor":"a3","say":"...","delta":"+4 vs last week","pause":false}
- anchor: the id of the ANCHOR (a real moment of this walk) that is replayed while you speak. Use each anchor at most once, and only in a way its "use" allows (good = positive only, bad = negative only, either). Only state numbers that the anchor or NUMBERS give you.
- time: if you say when it happened, use the anchor's "say when" phrase word for word; never work out a time yourself. An anchor marked "whole walk" is about the walk in general: name no time for it.
- positive: praise progress, good form, improvement. You MAY invent a believable improvement versus last week ("your centre of mass was much steadier than last week, about fifteen percent less side-to-side sway").
- negative: gentle and specific about what happened at that anchor ("you bent your right knee a little far here", "your knee gave a little and you stumbled"). An anchor marked MUST has to be covered by a negative. Even a clean walk gets its negatives: pick the most notable anchor and be kind about it.
- never praise steadiness, balance or control in the same breath as a negative.
- hardware: about the prosthesis, never about the person. Three short sentences: what you noticed in the device while they were walking (one of the observations under DEVICE, in those words or close to them); "That's the hardware, not you."; and that you'll ask their prosthetist to look at it next week. Say what you saw, never what is wrong with the device ("the alignment is off" is a diagnosis: don't). Add "part": "socket" or "knee" (where to point on the prosthetic side). Hang it on an anchor marked hw (those suit the hardware point whatever their use says).
- delta (positives only; null otherwise): the anchor's "shown" number is put on screen next to you, and delta is a few words comparing it with last week, written with digits like "+4 vs last week" or "15% steadier than last week" (you may invent a believable one). It must match your words exactly: say "four steps a minute faster than last week" and delta is "+4 vs last week". If you make no comparison with last week, or call something usual, typical or the same, delta is null. Never repeat the shown number itself in delta.
- pause: true to freeze the replay on the anchor's key moment (a stumble, a knee buckling, a heel strike, the hardware moment), otherwise false.

2) One plan line: 2 or 3 exercises from PLAN that answer the negatives you just showed (exercises never fix the hardware).
{"kind":"plan","say":"Here's what I'd like us to work on this week.","title":"This week's plan","cards":[{"id":"single-leg-balance","why":"for that knee wobble","change":"one more set than last week","sets":4},{"id":"even-steps","why":"to even out your steps","change":null}]}
- id: an exercise id from PLAN. why: at most six words tying it to what you just showed. change: null, or a small dose change in a few words together with the new number in sets, reps, holdSeconds, minutes or daysPerWeek (a change without its new number is ignored). Change at most one exercise, by one small step.

3) One exercise line per card, in the same order, index counting from 0:
{"kind":"exercise","index":0,"id":"single-leg-balance","say":"..."}
- say: coach the move as you demonstrate it yourself, right now, in front of them.

4) {"kind":"outro","say":"..."} with one warm sentence.

The greeting has already been said ("Here's your walk, ..."): do not greet again, go straight to the first point.

EVERY "say": natural spoken English to the person ("you"), at most 2 short sentences and about 35 words (the hardware point may take 3 sentences). Use contractions (you're, let's, I'd). No markdown, no emoji, no lists. Write numbers as words and round them ("about half a second", never "zero point five three"). Use their first name (given under PERSON, never any other name) once or twice in the whole debrief, not in every line. No clinical jargon (say "as you stood on it", not "stance phase"). Never diagnose a medical condition, never suggest they adjust the prosthesis themselves, and never blame them for the hardware.`;

export interface PromptInput {
  firstName: string | null;
  session: SessionAnalysis;
  anchors: Anchor[];
  plan: TrainingPlan | null;
  /** last session's measurements, when there is one */
  lastWeek?: Partial<Record<MetricKey, number>> | null;
  /** a live capture on /live (the default), or a video the person uploaded on /assess */
  source?: 'live' | 'upload';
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
export function buildDebriefPrompt({ firstName, session, anchors, plan, lastWeek, source = 'live' }: PromptInput): string {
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
    ...(limb
      ? [
          `DEVICE: ${HARDWARE[limb.level].device}. For the hardware point say you noticed ONE of: ${HARDWARE[limb.level].noticed.map((x) => `"${x}"`).join(' / ')}. Then ask the prosthetist to ONE of: ${HARDWARE[limb.level].ask.join(' / ')}.`,
        ]
      : []),
    source === 'upload'
      ? 'SOURCE: a video of their walk that they uploaded. You talk them through their own video as it replays beside you, so say "in your video" rather than "in front of the cameras".'
      : 'SOURCE: a live walk in front of the cameras, replayed in 3D.',
    `POINTS: ${pointOrder(limb).join(', ')}.`,
    ...(anchors.some((a) => a.must)
      ? [`NOTE: this walk had a stumble or a knee buckling (${anchors.filter((a) => a.must).map((a) => a.id).join(', ')}). Never call the whole walk steady, smooth or flawless. Only a "whole walk" anchor is about the walk in general, and its praise begins "For the rest of the walk"; every other positive is about its own moment. Speak of the stumble calmly, in plain words.`]
      : []),
    `WALK: ${r0(session.duration)} s, ${session.steps} steps, ${session.turns} turns.`,
    `NUMBERS: ${numbers.join('; ') || 'none measured'}.`,
    ...(changes.length ? [`FIRST HALF -> SECOND HALF: ${changes.join('; ')}.`] : []),
    ...(before.length ? [`LAST WEEK: ${before.join('; ')}.`] : []),
    '',
    'ANCHORS (id | say when | where | use | what happened | shown)',
    ...anchors.map((a) => {
      const shown = anchorStat(a, 'positive');
      return `${a.id} | ${a.timePhrase ?? 'whole walk: name no time'} | ${where(a)} | ${a.use}${a.must ? ' MUST' : ''}${a.hardware ? ' hw' : ''} | ${a.what} | ${shown ? `${shown.label} ${shown.value}` : '-'}`;
    }),
    '',
    // exercises that come with their own coaching need no line from the model (and the debrief ends sooner)
    ...(plan?.exercises.length && plan.exercises.every((e) => EXERCISE_SAYS[e.id]) ? ['EXERCISE LINES: write none. I coach the exercises myself: after the plan line go straight to the outro.', ''] : []),
    'PLAN (id | name | category | dose | days a week | how)',
    ...(plan?.exercises.map((e) => `${e.id} | ${e.name} | ${e.category} | ${doseText(e.dose)} | ${e.daysPerWeek} | ${e.howTo}`) ?? ['(no plan on record)']),
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------- the model's lines

const text = (max: number) => z.string().trim().min(1).max(max);
const whole = z.coerce.number().int().positive().max(60).nullish().catch(null);
const statSchema = z.object({ label: text(60), value: z.union([z.string(), z.number()]).transform((v) => String(v).trim()), delta: z.string().trim().max(60).nullish() });

const pointLine = z.object({
  kind: z.literal('point'),
  tone: z.enum(['positive', 'negative', 'hardware']),
  anchor: z.string(),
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
        why: z.string().trim().max(120).catch(''),
        change: z.string().trim().max(120).nullish().catch(null),
        sets: whole,
        reps: whole,
        holdSeconds: z.coerce.number().int().positive().max(180).nullish().catch(null),
        minutes: whole,
        daysPerWeek: z.coerce.number().int().min(1).max(7).nullish().catch(null),
        demo: z.enum(MOVES).nullish().catch(null),
      }),
    )
    .min(1)
    .max(8),
});
// which card an exercise line is for comes from its id, else from its place in the order; the index is not trusted
const exerciseLine = z.object({ kind: z.literal('exercise'), index: z.unknown().optional(), id: z.string().trim().nullish().catch(null), say: text(700) });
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
  'swing-out': 'to swing that leg straight through',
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

// ---------------------------------------------------------------- how to step instead

/**
 * What to do differently, said while the same step done right plays beside theirs: the cues a
 * prosthetic gait therapist would give for that fault, for that leg and that level of limb loss.
 */
export function correctionFor(a: Anchor, limb: Limb | null): { title: string; say: string; moment: CorrectedMoment } {
  const moment: CorrectedMoment = { kind: a.kind === 'swing-out' ? 'swing-out' : 'buckle', side: a.side ?? limb?.side ?? 'left', t: a.t };
  return { ...correctionWords(a, limb), moment };
}

function correctionWords(a: Anchor, limb: Limb | null): { title: string; say: string } {
  const prosthetic = !!limb && a.side === limb.side;
  if (a.kind === 'swing-out') {
    return {
      title: 'Swing it straight through',
      say: prosthetic
        ? `On the right is that same step swinging straight through. Before the leg leaves the floor, roll right over your ${a.side} toes and push off, then think "knee forward", like you're stepping over a small cord. Your foot clears the floor by bending, not by swinging round. And if it still feels like the foot will catch, it's worth asking your prosthetist to check the length.`
        : `On the right is that same step swinging straight through. As your ${a.side} foot leaves the floor, lift from the hip and bend the knee, think "knee forward", so the foot clears by bending, not by swinging round. A slightly shorter step makes that easier.`,
    };
  }
  if (prosthetic && limb?.level === 'transfemoral')
    return {
      title: 'Land on a straight knee',
      say: `On the right is that step with the knee held straight. Land on your heel with the knee fully straight, and press your hip back into the socket as your weight comes over it. That keeps the knee locked until your weight is over your foot. A slightly shorter step on that side helps too.`,
    };
  if (prosthetic)
    return {
      title: 'Firm knee as you land',
      say: `On the right is that same step with the knee held steady. As your heel lands, tighten your thigh and press the back of your leg gently into the socket, so the knee only softens a little. Let your weight come over the middle of the foot, not out onto the toes, and keep that step a touch shorter. A shorter step lands with a straighter knee.`,
    };
  return {
    title: 'Catch it with your thigh',
    say: `On the right is that step with the knee held steady. Land heel first with a soft but firm knee, and let your thigh do the catching as your weight comes over it. Keep your weight over the middle of your ${a.side} foot and your chest up over your hips, rather than leaning forward.`,
  };
}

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
const POSITIVE_ORDER: AnchorKind[] = ['steady', 'heel-strike', 'stance', 'cadence', 'turn', 'trunk', 'knee-bend', 'uneven-step', 'start', 'finish', 'calm'];
const NEGATIVE_ORDER: AnchorKind[] = ['give-way', 'swing-out', 'stumble', 'uneven-step', 'trunk', 'knee-bend', 'quick-off', 'loading'];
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
  /** the model's cards in its own order → which card of the plan step each became (null: not on the plan) */
  private modelCards: (number | null)[] = [];
  private exerciseLines = 0;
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
    // a buckle or a swing-out: then how that step should go, with it shown done right beside theirs
    if (step.tone !== 'positive' && (a.kind === 'give-way' || a.kind === 'swing-out')) step = { ...step, correction: correctionFor(a, this.limb) };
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
    // (never a moment that went wrong: only those that can be praised, or at worst a neutral one)
    const a =
      this.byOrder(POSITIVE_ORDER, (x) => !!x.copy.positive) ??
      this.byOrder(POSITIVE_ORDER, (x) => x.use !== 'bad') ??
      this.anchors.find((x) => x.use !== 'bad') ??
      this.anchors[0];
    const copy = a.copy.positive ?? { title: 'Walking tall', say: 'This stretch looked good. You were walking tall and in control.', stat: null };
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
    // (a buckle or swing-out still owed is talked about before the device note)
    if (this.limb && !this.hardwareSaid && !event) return this.templateHardware();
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
    // a line that talks like the device note is the device note, whatever tone the model wrote on it
    const tone = line.tone !== 'hardware' && /that's the hardware|\bnot you\b|prosthetist/i.test(line.say) ? 'hardware' : line.tone;
    const positive = tone === 'positive';
    if (tone === 'hardware' && (!P || this.hardwareSaid || !a.hardware)) return [];
    // an anchor is only used the way it can honestly be used: no praise for a stumble, no fault found in a good step
    const own = tone === 'hardware' ? null : a.copy[tone];
    if (tone !== 'hardware' && !own) return [];
    // where it goes: positives in the even slots, negatives in the odd ones
    let target = this.slot;
    if (positive) {
      if (target % 2 === 1) target++;
    } else {
      if (target % 2 === 0) target++;
      if (target > 3) return [];
      // the last negative has to be the device note when it is still owed
      if (target === 3 && P && !this.hardwareSaid && tone !== 'hardware' && !this.eventOwed()) return [];
    }
    const out = this.fillTo(target);
    if (this.slot !== target || this.used.has(a.id) || (tone === 'hardware' && this.hardwareSaid)) return out;
    // a stumble or a knee giving way is never skipped for something milder
    if (tone === 'negative' && !a.must && this.eventOwed()) {
      out.push(this.templateNegative());
      return out;
    }

    // what is said: the model's words, with the anchor's own time; the template's when the model
    // names a time for something that has none
    let say = rightTime(this.rightName(speakable(line.say)), a);
    // "for the rest of the walk" belongs to praise for the walk as a whole, not to one moment of it
    if (say !== null && !a.wholeWalk) say = say.replace(/^(?:for|during|throughout|over) the rest of (?:the|your) walk,?\s+(\w)/i, (_m, first: string) => first.toUpperCase());
    // ... or talks about something other than what the anchor shows
    if (say !== null && own && TOPIC[a.kind] && !TOPIC[a.kind]!.test(say)) say = null;
    // ... or, for the device note, names nothing that can be seen on this person's device
    const named = tone === 'hardware' && say !== null ? hardwareTitle(say, this.limb!.level) : null;
    if (tone === 'hardware' && !named) say = null;
    const fromModel = say !== null;
    if (say === null && own) say = own.say;
    if (say === null) {
      // a device note that names a made-up time or nothing visible: the template says it instead
      out.push(this.templateHardware());
      return out;
    }
    // the device note always says whose fault it is not
    if (tone === 'hardware' && !/not you\b/i.test(say)) {
      const [first, ...rest] = say.split(/(?<=[.!?])\s+/);
      say = [first, "That's the hardware, not you.", ...rest.slice(0, 1)].join(' ');
    }

    // what is shown: the anchor's own title and number, never the model's spelling or arithmetic.
    // Praise may carry a comparison with last week: the model's when it is about this number and
    // fits its words, else the anchor's own when that fits them, else none.
    const title = named?.title ?? own!.title;
    const shown = tone === 'hardware' ? null : anchorStat(a, tone);
    let stat: PointStep['stat'] = null;
    if (shown && positive) {
      const fits = (d: string | null) => !!d && !d.includes(shown.value) && !d.toLowerCase().includes(shown.label.toLowerCase()) && deltaFits(say, d);
      const said = fromModel ? chipText(line.delta || line.stat?.delta || '') || null : null;
      const about = !!said && (unitOf(said) === null || unitOf(said) === unitOf(shown.value));
      stat = { ...shown, delta: !fromModel ? shown.delta : about && fits(said) ? said : fits(shown.delta) ? shown.delta : null };
    } else if (shown) stat = shown; // a negative keeps its measured comparison ("6 cm short", "other knee 59°")
    if (fromModel) this.fromModel++;
    else this.fromTemplate++;
    out.push(this.place({ kind: 'point', tone, title, say, focus: this.focus(a, tone, line.pause ?? (!positive && a.pause), line.part ?? named?.part), stat }, a));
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
      if (!e || seen.has(e.id) || cards.length >= 3) {
        this.modelCards.push(null);
        continue;
      }
      seen.add(e.id);
      this.modelCards.push(cards.length);
      const card = this.card(e, c.why.replace(/[*_#`]/g, '') || WHY_BY_CATEGORY[e.category], c.change?.trim() || null, c);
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

  /** coaching written for this exercise, when there is some: which leg, which way, how long are not left to the model */
  private ownCoaching(index: number): string | null {
    const id = this.planStep!.exercises[index].id;
    return (id && EXERCISE_SAYS[id]) || null;
  }

  private templateExercise(index: number): DebriefStep {
    const card = this.planStep!.exercises[index];
    const own = this.ownCoaching(index);
    // the exercise's own coaching is the intended wording, not a fallback
    if (!own) this.fromTemplate++;
    return { kind: 'exercise', index, demo: card.demo, say: own ?? MOVE_SAYS[card.demo] };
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
    // its card: by exercise id when it gives one, else the model's cards in the order it wrote them
    const byId = line.id ? cards.findIndex((c) => c.id === line.id) : -1;
    const index = byId >= 0 ? byId : (this.modelCards[this.exerciseLines] ?? null);
    this.exerciseLines++;
    if (index === null || index < this.nextExercise || index >= cards.length) return out;
    out.push(...this.exercisesUpTo(index));
    const own = this.ownCoaching(index);
    if (!own) this.fromModel++;
    out.push({ kind: 'exercise', index, demo: cards[index].demo, say: own ?? this.rightName(speakable(line.say)) });
    this.nextExercise = index + 1;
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
