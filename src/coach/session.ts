import type { Recording, Side } from '../pose/landmarks';
import type { Limb } from '../pose/limb';
import { NEAR_FALL_DEG, analyzeGait, mean, median, otherSide, outwardSign, std, type GaitAnalysis, type Step } from './gait';
import {
  LABELS,
  MIN_CONFIDENCE,
  changesOverSession,
  isNotable,
  observe,
  type AreaObservation,
  type MetricChange,
} from './observations';
import { PLAYBOOK } from './playbook';
import type { TrainingPlan } from './plan';
import type { MetricKey, MetricSnapshot, PlaybookEntry } from './types';

/**
 * One capture, start to finish: gait events → the coach's measurements → timestamped
 * findings (good and not so good) the debrief narrates and replays in 3D. Everything here
 * is deterministic; the coach only puts it into words, so it can't invent numbers or times.
 * What counts as notable, and what it means, comes from the person's limb (amputation
 * level and side) and their training plan.
 */

type Values = MetricSnapshot['values'];

export type Finding = {
  id: string;
  /** event: a single moment (a give-way, a stumble); concern / strength: a pattern, shown at its clearest moment */
  kind: 'event' | 'concern' | 'strength';
  metric: MetricKey;
  title: string;
  /** the numbers in plain words, for the coach to say in its own way */
  summary: string;
  side: Side | null;
  /** where to replay (s into the recording); label is m:ss */
  at: { t: number; t0: number; t1: number; label: string };
  sessionValue: number | null;
  unit: string;
  plainLanguage?: string;
  cue?: string;
  mayBeHelpfulBecause?: string;
  referTo?: PlaybookEntry['referTo'];
  /** training plan exercises aimed at this */
  exercises: string[];
  confidence: number;
};

export type SessionAnalysis = {
  createdAt: string;
  duration: number;
  limb: Limb | null;
  view: { sagittal: boolean; frontal: boolean };
  steps: number;
  bouts: number;
  turns: number;
  values: Values;
  areas: AreaObservation[];
  /** first half of the walk vs the second */
  changes: MetricChange[];
  findings: Finding[];
};

const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const SI = (a: number, b: number) => (Math.abs(a - b) / ((a + b) / 2)) * 100;
export const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

// ---- measurements ----------------------------------------------------------------------

export function computeMetrics(g: GaitAnalysis, limb: Limb | null, range?: [number, number]): Values {
  const values: Values = {};
  const inRange = (t: number) => !range || (t >= range[0] && t < range[1]);
  const put = (k: MetricKey, value: number, confidence: number) => {
    if (Number.isFinite(value) && confidence > 0) values[k] = { value: round(value), confidence: round(clamp01(confidence), 2) };
  };
  const vis = (s: Side) => clamp01(g.visibility[s] / 0.6);
  const both = Math.min(vis('left'), vis('right'));
  const enough = (n: number, need: number) => Math.min(1, n / need);

  const sagSteps = g.steps.filter((s) => inRange(s.t) && g.bouts[s.bout].sagittal);
  const frontSteps = g.steps.filter((s) => inRange(s.t) && g.bouts[s.bout].frontal);
  const P = limb?.side ?? null;
  const [A, B]: [Side, Side] = P ? [P, otherSide(P)] : ['left', 'right'];
  const of = (steps: Step[], s: Side, f: (x: Step) => number | null) =>
    steps.filter((x) => x.side === s).map(f).filter((v): v is number => v !== null && Number.isFinite(v));
  const pair = (f: (x: Step) => number | null) => [of(sagSteps, A, f), of(sagSteps, B, f)] as const;

  // step length, timing
  {
    const [a, b] = pair((x) => x.length);
    put('stepLengthSI', SI(mean(a), mean(b)), enough(Math.min(a.length, b.length), 4) * both);
  }
  {
    let dist = 0;
    let time = 0;
    let count = 0;
    const typical = median(sagSteps.map((x) => x.length ?? NaN));
    for (const bi of new Set(sagSteps.map((x) => x.bout))) {
      const s = sagSteps.filter((x) => x.bout === bi);
      if (s.length < 2) continue;
      dist += s.slice(1).reduce((d, x) => d + (x.length ?? typical), 0);
      time += s.at(-1)!.t - s[0].t;
      count += s.length - 1;
    }
    if (time > 0) {
      put('walkingSpeed', dist / time, enough(count, 6) * both);
      put('cadence', (count / time) * 60, enough(count, 6) * both);
    }
  }
  {
    const [a, b] = pair((x) => x.stance);
    put('stanceTimeSI', SI(mean(a), mean(b)), enough(Math.min(a.length, b.length), 4) * both);
  }
  {
    const [a, b] = pair((x) => x.swing);
    put('swingTimeSI', SI(mean(a), mean(b)), enough(Math.min(a.length, b.length), 4) * both);
  }
  {
    const times = sagSteps.map((x) => x.time).filter((v): v is number => v !== null);
    put('stepTimeCV', std(times) / mean(times), enough(times.length, 8) * both);
    const typical = median(times);
    put('hesitationCount', times.filter((v) => v > 1.7 * typical).length, enough(times.length, 6) * both);
  }
  {
    const nearFalls =
      g.giveWays.filter((x) => inRange(x.t) && x.extraDeg >= NEAR_FALL_DEG).length + g.stumbles.filter((x) => inRange(x.t)).length;
    put('nearFallEvents', nearFalls, both * enough(sagSteps.length, 4));
  }
  {
    const tf = g.series.t.map((t, i) => (inRange(t) && g.bouts.some((b) => b.sagittal && t >= b.t0 && t <= b.t1) ? g.series.trunkForward[i] : NaN));
    const n = tf.filter(Number.isFinite).length;
    put('trunkLeanForwardDeg', median(tf), enough(n, g.fps * 3) * both);
  }

  // frontal: needs a real front view or two cameras
  if (frontSteps.length) {
    const widths = frontSteps.map((x) => x.widthRatio).filter((v): v is number => v !== null);
    put('stepWidthRatio', median(widths), enough(widths.length, 6) * both);
  }

  if (P) {
    const S = otherSide(P);
    // stance share of each stride on the prosthetic side
    const share = of(sagSteps, P, (x) => (x.stance !== null && x.stride ? (x.stance / x.stride) * 100 : null));
    put('prostheticStancePct', mean(share), enough(share.length, 3) * vis(P));
    // knee bend in swing, prosthetic vs sound
    const [kp, ks] = [of(sagSteps, P, (x) => x.kneeSwingPeak), of(sagSteps, S, (x) => x.kneeSwingPeak)];
    put('swingKneeFlexionRatio', median(kp) / median(ks), enough(Math.min(kp.length, ks.length), 3) * Math.min(vis(P), vis(S)));
    const pSteps = sagSteps.filter((x) => x.side === P).length;
    put('stanceKneeGiveWay', g.giveWays.filter((x) => x.side === P && inRange(x.t)).length, enough(pSteps, 4) * vis(P));
    const vault = of(sagSteps, P, (x) => x.vault);
    put('vaultingRatio', median(vault), enough(vault.length, 3) * vis(S));

    if (frontSteps.length) {
      put('hipHikeDeg', median(of(frontSteps, P, (x) => x.hipHikeDeg)), enough(of(frontSteps, P, (x) => x.hipHikeDeg).length, 3) * vis(P));
      const circ = of(frontSteps, P, (x) => x.circumduction);
      put('circumductionRatio', median(circ), enough(circ.length, 3) * vis(P));
      const lean = g.series.t.map((t, i) =>
        inRange(t) && g.series.inStance[P][i] && g.bouts.some((b) => b.frontal && t >= b.t0 && t <= b.t1)
          ? g.series.trunkLateral[i] * outwardSign(P)
          : NaN,
      );
      put('trunkLeanLateralDeg', median(lean), enough(lean.filter(Number.isFinite).length, g.fps * 2) * both);
      // sway: how much the stride-average trunk position wanders (not the normal side-to-side each step)
      const strides = frontSteps.filter((x) => x.side === P && x.stride);
      const shifts = strides.map((x) => {
        const i1 = x.i + Math.round((x.stride ?? 0) * g.fps);
        return mean(g.series.trunkShift.slice(x.i, i1));
      });
      put('swayIndex', std(shifts) / g.hipWidth, enough(shifts.length, 4) * both);
    }
  }
  return values;
}

// ---- moments: the clearest example of a pattern -----------------------------------------

type Moment = { t: number; t0: number; t1: number; describe: string };
type StepSpec = {
  /** P: only the prosthetic leg's steps (or left when unknown); any: both legs */
  who: 'P' | 'any';
  value: (s: Step) => number | null;
  /** higher = clearer example of the problem */
  badness: (v: number, typical: number) => number;
  /** typical value to compare against: the other leg, or all steps */
  compare: 'other' | 'all';
  window: 'swing' | 'strike';
  describe: (v: number, typical: number, side: Side) => string;
};

const f0 = (v: number) => Math.round(v).toString();
/** a session value at sensible precision */
const fv = (v: number) => (Math.abs(v) >= 10 ? f0(v) : Math.abs(v) >= 1 ? v.toFixed(1) : v.toFixed(2));
const f2 = (v: number) => v.toFixed(2);

const STEP_SPECS: Partial<Record<MetricKey, StepSpec>> = {
  stepLengthSI: {
    who: 'any', value: (s) => s.length, badness: (v, c) => Math.abs(v - c), compare: 'other', window: 'strike',
    describe: (v, c, side) => `this ${side} step was ${f0(v * 100)} cm; steps with the other leg average ${f0(c * 100)} cm`,
  },
  stanceTimeSI: {
    who: 'P', value: (s) => s.stance, badness: (v, c) => c - v, compare: 'other', window: 'strike',
    describe: (v, c, side) => `you stood on your ${side} leg for ${f2(v)} s here, versus about ${f2(c)} s on the other leg`,
  },
  prostheticStancePct: {
    who: 'P', value: (s) => s.stance, badness: (v, c) => c - v, compare: 'other', window: 'strike',
    describe: (v, c, side) => `you stood on your ${side} leg for ${f2(v)} s here, versus about ${f2(c)} s on the other leg`,
  },
  swingTimeSI: {
    who: 'P', value: (s) => s.swing, badness: (v, c) => v - c, compare: 'other', window: 'swing',
    describe: (v, c, side) => `your ${side} leg took ${f2(v)} s to swing through, versus about ${f2(c)} s for the other leg`,
  },
  swingKneeFlexionRatio: {
    who: 'P', value: (s) => s.kneeSwingPeak, badness: (v, c) => c - v, compare: 'other', window: 'swing',
    describe: (v, c, side) => `your ${side} knee bent ${f0(v)}° as it swung through; your other knee bends about ${f0(c)}°`,
  },
  circumductionRatio: {
    who: 'P', value: (s) => s.circumduction, badness: (v) => v, compare: 'other', window: 'swing',
    describe: (v, c, side) => `your ${side} foot swung out ${f2(v)} hip-widths on this step; the other foot swings out about ${f2(c)}`,
  },
  hipHikeDeg: {
    who: 'P', value: (s) => s.hipHikeDeg, badness: (v) => v, compare: 'other', window: 'swing',
    describe: (v, c, side) => `your ${side} hip lifted ${f0(v)}° to swing the leg through; the other hip lifts about ${f0(c)}°`,
  },
  vaultingRatio: {
    who: 'P', value: (s) => s.vault, badness: (v) => v, compare: 'other', window: 'swing',
    describe: (_v, _c, side) => `your other heel came up while your ${side} leg swung through`,
  },
  stepWidthRatio: {
    who: 'any', value: (s) => s.widthRatio, badness: (v) => v, compare: 'all', window: 'strike',
    describe: (v, c) => `your feet landed ${f2(v)} hip-widths apart here (typical for you: ${f2(c)})`,
  },
  stepTimeCV: {
    who: 'any', value: (s) => s.time, badness: (v, c) => Math.abs(v - c), compare: 'all', window: 'strike',
    describe: (v, c) => `this step took ${f2(v)} s, against your usual ${f2(c)} s`,
  },
  hesitationCount: {
    who: 'any', value: (s) => s.time, badness: (v, c) => v - c, compare: 'all', window: 'strike',
    describe: (v, c) => `this step took ${f2(v)} s, against your usual ${f2(c)} s`,
  },
};

function stepMoment(metric: MetricKey, g: GaitAnalysis, focus: Side, worst: boolean): Moment | null {
  const spec = STEP_SPECS[metric];
  if (!spec) return null;
  const steps = g.steps.filter((s) => g.bouts[s.bout].sagittal || g.bouts[s.bout].frontal);
  const candidates = steps.filter((s) => (spec.who === 'P' ? s.side === focus : true) && spec.value(s) !== null);
  if (!candidates.length) return null;
  const typicalFor = (s: Step) =>
    median(steps.filter((x) => (spec.compare === 'other' ? x.side !== s.side : true)).map((x) => spec.value(x) ?? NaN));
  let best: { s: Step; score: number } | null = null;
  for (const s of candidates) {
    const score = spec.badness(spec.value(s)!, typicalFor(s)) * (worst ? 1 : -1);
    if (Number.isFinite(score) && (!best || score > best.score)) best = { s, score };
  }
  if (!best) return null;
  const { s } = best;
  const t0 = spec.window === 'swing' ? s.t - (s.swing ?? 0.4) - 0.3 : s.t - 0.8;
  return { t: s.t, t0: Math.max(0, t0), t1: Math.min(g.duration, s.t + 0.6), describe: spec.describe(spec.value(s)!, typicalFor(s), s.side) };
}

function frameMoment(metric: MetricKey, g: GaitAnalysis, focus: Side, worst: boolean): Moment | null {
  const { t } = g.series;
  const series =
    metric === 'trunkLeanForwardDeg'
      ? g.series.trunkForward
      : metric === 'trunkLeanLateralDeg'
        ? g.series.trunkLateral.map((v, i) => (g.series.inStance[focus][i] ? v * outwardSign(focus) : NaN))
        : null;
  const longest = g.bouts.reduce<GaitAnalysis['bouts'][number] | null>((a, b) => (!a || b.t1 - b.t0 > a.t1 - a.t0 ? b : a), null);
  if (!series) {
    if (!longest) return null;
    const mid = (longest.t0 + longest.t1) / 2;
    return { t: mid, t0: Math.max(longest.t0, mid - 1.5), t1: Math.min(longest.t1, mid + 1.5), describe: '' };
  }
  let k = -1;
  for (let i = 0; i < series.length; i++) {
    if (!Number.isFinite(series[i]) || !g.bouts.some((b) => t[i] >= b.t0 && t[i] <= b.t1)) continue;
    if (k < 0 || (worst ? series[i] > series[k] : series[i] < series[k])) k = i;
  }
  if (k < 0) return null;
  const what = metric === 'trunkLeanForwardDeg' ? 'forward' : `toward your ${focus} side`;
  return { t: t[k], t0: Math.max(0, t[k] - 0.75), t1: Math.min(g.duration, t[k] + 0.75), describe: `your upper body leaned ${f0(series[k])}° ${what} here` };
}

const momentFor = (metric: MetricKey, g: GaitAnalysis, focus: Side, worst: boolean) =>
  stepMoment(metric, g, focus, worst) ?? frameMoment(metric, g, focus, worst);

// ---- findings --------------------------------------------------------------------------

/** what to look at first, for picking strengths worth celebrating */
const PRIORITY: MetricKey[] = [
  'swingKneeFlexionRatio', 'stanceKneeGiveWay', 'stepLengthSI', 'prostheticStancePct', 'stanceTimeSI', 'swingTimeSI',
  'stepTimeCV', 'circumductionRatio', 'hipHikeDeg', 'vaultingRatio', 'trunkLeanForwardDeg', 'trunkLeanLateralDeg',
  'stepWidthRatio', 'walkingSpeed', 'cadence', 'swayIndex', 'hesitationCount', 'nearFallEvents',
];
const EVENT_METRICS = new Set<MetricKey>(['stanceKneeGiveWay', 'nearFallEvents']);
/** counts of rare things: one fewer in the second half isn't progress */
const COUNT_METRICS = new Set<MetricKey>([...EVENT_METRICS, 'hesitationCount']);

type Draft = Omit<Finding, 'id'>;

function buildFindings(
  g: GaitAnalysis,
  values: Values,
  areas: AreaObservation[],
  changes: MetricChange[],
  limb: Limb | null,
  plan: TrainingPlan | null,
): Finding[] {
  const focus: Side = limb?.side ?? 'left';
  const level = limb?.level ?? 'unknown';
  const exercisesFor = (m: MetricKey) => plan?.exercises.filter((e) => e.addresses.includes(m)).map((e) => e.id) ?? [];
  const at = (m: Moment | { t: number; t0: number; t1: number }) => ({ t: round(m.t, 2), t0: round(m.t0, 2), t1: round(m.t1, 2), label: clock(m.t) });
  // a reading only the prosthetist should act on (e.g. a mechanical knee) gets no exercises
  const exercisesWhen = (e: PlaybookEntry | null, m: MetricKey) => (e?.referTo === 'prosthetist' ? [] : exercisesFor(m));
  const fromEntry = (e: PlaybookEntry | null) =>
    e ? { plainLanguage: e.plainLanguage, cue: e.cues[0], mayBeHelpfulBecause: e.mayBeHelpfulBecause, referTo: e.referTo } : {};
  const sessionValue = (m: MetricKey) => values[m]?.value ?? null;
  // short name from the playbook ("Step length"), else the long label
  const nameOf = (m: MetricKey) =>
    PLAYBOOK.find((e) => (!e.levels || e.levels.includes(level)) && e.notable.some((n) => n.metric === m))?.title ?? LABELS[m].label;
  const conf = (m: MetricKey) => values[m]?.confidence ?? 0;

  const events: Draft[] = [];
  // the knee giving way: the moments the debrief should never miss
  for (const gw of [...g.giveWays].sort((a, b) => b.extraDeg - a.extraDeg).slice(0, 3)) {
    const prosthetic = gw.side === limb?.side;
    const entry = prosthetic ? isNotable('stanceKneeGiveWay', 1, level) : null;
    events.push({
      kind: 'event',
      metric: gw.extraDeg >= NEAR_FALL_DEG ? 'nearFallEvents' : 'stanceKneeGiveWay',
      title: entry?.title ?? 'Knee gave way',
      summary: `your ${gw.side} knee bent about ${f0(gw.extraDeg)}° more than usual while you were standing on it`,
      side: gw.side,
      at: at({ t: gw.t, t0: Math.max(0, gw.t - 1.2), t1: Math.min(g.duration, gw.t + 0.8) }),
      sessionValue: sessionValue('stanceKneeGiveWay'),
      unit: 'count',
      ...fromEntry(entry),
      referTo: entry?.referTo ?? 'pt',
      exercises: exercisesWhen(entry, 'stanceKneeGiveWay'),
      confidence: Math.min(1, g.visibility[gw.side] / 0.6),
    });
  }
  for (const s of g.stumbles.slice(0, 2))
    events.push({
      kind: 'event',
      metric: 'nearFallEvents',
      title: 'Stumble',
      summary: `your upper body pitched ${f0(s.trunkDeg)}° in under a third of a second`,
      side: null,
      at: at({ t: s.t, t0: Math.max(0, s.t - 1.2), t1: Math.min(g.duration, s.t + 0.8) }),
      sessionValue: sessionValue('nearFallEvents'),
      unit: 'count',
      referTo: 'pt',
      exercises: exercisesFor('nearFallEvents'),
      confidence: conf('nearFallEvents'),
    });
  events.sort((a, b) => a.at.t - b.at.t);

  const concerns: Draft[] = [];
  for (const area of areas)
    for (const r of area.readings) {
      if (r.status !== 'notable' || r.value === null || EVENT_METRICS.has(r.metric)) continue;
      const entry = isNotable(r.metric, r.value, level);
      const m = momentFor(r.metric, g, focus, true);
      if (!m) continue;
      concerns.push({
        kind: 'concern',
        metric: r.metric,
        title: entry?.title ?? r.label,
        summary: [m.describe, `across the walk, ${r.label}: ${fv(r.value)}${r.unit === 'count' ? '' : ` ${r.unit}`}`].filter(Boolean).join('; '),
        side: STEP_SPECS[r.metric]?.who === 'any' ? null : focus,
        at: at(m),
        sessionValue: r.value,
        unit: r.unit,
        ...fromEntry(entry),
        exercises: exercisesWhen(entry, r.metric),
        confidence: r.confidence ?? 0,
      });
    }
  concerns.sort((a, b) => PRIORITY.indexOf(a.metric) - PRIORITY.indexOf(b.metric));

  const strengths: Draft[] = [];
  // getting better over the walk
  for (const c of changes.filter((x) => x.direction === 'improving' && !COUNT_METRICS.has(x.metric)).sort((a, b) => PRIORITY.indexOf(a.metric) - PRIORITY.indexOf(b.metric))) {
    if (strengths.length >= 1) break;
    const m = momentFor(c.metric, g, focus, false);
    if (!m) continue;
    strengths.push({
      kind: 'strength',
      metric: c.metric,
      title: `Better as you went: ${nameOf(c.metric).toLowerCase()}`,
      summary: [`${c.label} went from ${fv(c.start)} in the first half to ${fv(c.now)} in the second`, m.describe].filter(Boolean).join('; '),
      side: null,
      at: at(m),
      sessionValue: sessionValue(c.metric),
      unit: LABELS[c.metric].unit,
      exercises: exercisesFor(c.metric),
      confidence: conf(c.metric),
    });
  }
  // steady where it matters, favouring what the plan is working on
  const typical = areas
    .flatMap((a) => a.readings)
    .filter((r) => r.status === 'typical' && (r.confidence ?? 0) >= MIN_CONFIDENCE && !strengths.some((s) => s.metric === r.metric))
    .sort((a, b) => {
      const planned = (m: MetricKey) => (exercisesFor(m).length ? 0 : 1);
      return planned(a.metric) - planned(b.metric) || PRIORITY.indexOf(a.metric) - PRIORITY.indexOf(b.metric);
    });
  for (const r of typical) {
    if (strengths.length >= 3) break;
    const giveWay = r.metric === 'stanceKneeGiveWay';
    const steps = g.steps.filter((s) => s.side === focus).length;
    const m = momentFor(giveWay ? 'swingKneeFlexionRatio' : r.metric, g, focus, false) ?? momentFor('walkingSpeed', g, focus, false);
    if (!m) continue;
    strengths.push({
      kind: 'strength',
      metric: r.metric,
      title: giveWay ? 'Knee held firm' : `Steady ${nameOf(r.metric).toLowerCase()}`,
      summary: giveWay
        ? `your ${focus} knee held firm on all ${steps} steps you took on it`
        : [m.describe, `across the walk, ${r.label}: ${fv(r.value ?? 0)}${r.unit === 'count' ? '' : ` ${r.unit}`}`].filter(Boolean).join('; '),
      side: giveWay ? focus : null,
      at: at(m),
      sessionValue: r.value,
      unit: r.unit,
      exercises: exercisesFor(r.metric),
      confidence: r.confidence ?? 0,
    });
  }

  return [...events, ...concerns, ...strengths].map((d, i) => ({ id: `f${i + 1}`, ...d }));
}

// ---- whole session ---------------------------------------------------------------------

export function analyzeSession(
  rec: Recording,
  opts: { limb?: Limb | null; plan?: TrainingPlan | null } = {},
): { session: SessionAnalysis; gait: GaitAnalysis } {
  const limb = opts.limb ?? rec.limb ?? (rec.prostheticSide ? { side: rec.prostheticSide, level: 'unknown' as const } : null);
  const g = analyzeGait(rec);
  const values = computeMetrics(g, limb);
  const ts = new Date(rec.createdAt).toISOString();
  const snapshot = (v: Values): MetricSnapshot => ({ ts, view: g.sagittal ? 'side' : 'front', steps: g.steps.length, values: v });
  const mid = g.steps.length ? g.steps[Math.floor(g.steps.length / 2)].t : rec.duration / 2;
  const changes = changesOverSession(
    snapshot(computeMetrics(g, limb, [0, mid])),
    snapshot(computeMetrics(g, limb, [mid, Infinity])),
    limb?.side ?? null,
  );
  const areas = observe(snapshot(values), limb?.side ?? null, limb?.level ?? 'unknown');
  return {
    gait: g,
    session: {
      createdAt: ts,
      duration: round(rec.duration, 2),
      limb,
      view: { sagittal: g.sagittal, frontal: g.frontal },
      steps: g.steps.length,
      bouts: g.bouts.length,
      turns: g.turns.length,
      values,
      areas,
      changes,
      findings: buildFindings(g, values, areas, changes, limb, opts.plan ?? null),
    },
  };
}
