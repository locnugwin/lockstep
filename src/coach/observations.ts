import { PLAYBOOK } from './playbook';
import { SIDE_SPECIFIC, type AmputationLevel, type CameraStatus, type FocusArea, type MetricKey, type MetricSnapshot, type Side } from './types';

export const MIN_CONFIDENCE = 0.6;

export const LABELS: Record<MetricKey, { label: string; unit: string }> = {
  stepLengthSI: { label: 'difference in step length between legs', unit: '%' },
  walkingSpeed: { label: 'walking speed', unit: 'm/s' },
  cadence: { label: 'steps per minute', unit: 'steps/min' },
  stanceTimeSI: { label: 'difference in standing time between legs', unit: '%' },
  prostheticStancePct: { label: 'share of each stride spent on the prosthetic leg', unit: '%' },
  swingTimeSI: { label: 'difference in swing time between legs', unit: '%' },
  swingKneeFlexionRatio: { label: 'knee bend in swing on the prosthetic side, compared with the other knee', unit: '×' },
  stanceKneeGiveWay: { label: 'times the prosthetic knee gave way while standing on it', unit: 'count' },
  trunkLeanLateralDeg: { label: 'sideways lean toward the prosthetic side', unit: '°' },
  trunkLeanForwardDeg: { label: 'forward lean', unit: '°' },
  hipHikeDeg: { label: 'hip lift on the prosthetic side', unit: '°' },
  circumductionRatio: { label: 'outward swing of the prosthetic leg (relative to hip width)', unit: '×' },
  vaultingRatio: { label: 'sound-side heel rise during prosthetic swing (relative to leg length)', unit: '×' },
  stepWidthRatio: { label: 'foot spacing relative to hip width', unit: '×' },
  stepTimeCV: { label: 'step-to-step timing variability', unit: 'ratio' },
  hesitationCount: { label: 'pauses mid-walk', unit: 'count' },
  nearFallEvents: { label: 'stumbles or near falls', unit: 'count' },
  swayIndex: { label: 'body sway', unit: 'index' },
};

const AREA_METRICS: Record<FocusArea, MetricKey[]> = {
  stepLength: ['stepLengthSI'],
  walkingSpeed: ['walkingSpeed', 'cadence'],
  stancePhase: ['stanceTimeSI', 'prostheticStancePct', 'stanceKneeGiveWay'],
  swingPhase: ['swingTimeSI', 'swingKneeFlexionRatio'],
  compensations: ['trunkLeanLateralDeg', 'trunkLeanForwardDeg', 'hipHikeDeg', 'circumductionRatio', 'vaultingRatio', 'stepWidthRatio'],
  stability: ['stepTimeCV', 'hesitationCount', 'nearFallEvents', 'swayIndex'],
};

const NEEDS_VIEW: Partial<Record<MetricKey, 'side' | 'front'>> = {
  stepLengthSI: 'side', walkingSpeed: 'side', cadence: 'side', stanceTimeSI: 'side', prostheticStancePct: 'side',
  swingTimeSI: 'side', trunkLeanForwardDeg: 'side', vaultingRatio: 'side', swingKneeFlexionRatio: 'side', stanceKneeGiveWay: 'side',
  trunkLeanLateralDeg: 'front', hipHikeDeg: 'front', circumductionRatio: 'front', stepWidthRatio: 'front',
};

export type Reading = {
  metric: MetricKey;
  label: string;
  value: number | null;
  unit: string;
  confidence: number | null;
  status: 'typical' | 'notable' | 'cant-tell' | 'needs-side';
  why?: string;
};

export type AreaObservation = {
  area: FocusArea;
  status: 'steady' | 'notable' | 'cant-tell';
  readings: Reading[];
  notable: { title: string; plainLanguage: string; cue: string; mayBeHelpfulBecause?: string }[];
};

export function isNotable(metric: MetricKey, value: number, level: AmputationLevel) {
  for (const entry of PLAYBOOK) {
    if (entry.levels && !entry.levels.includes(level)) continue;
    for (const n of entry.notable) {
      if (n.metric !== metric) continue;
      if (n.comparator === 'gt' ? value > n.threshold : value < n.threshold) return entry;
    }
  }
  return null;
}

export function observe(snapshot: MetricSnapshot | undefined, side: Side | null, level: AmputationLevel = 'unknown'): AreaObservation[] {
  return (Object.keys(AREA_METRICS) as FocusArea[]).map((area) => {
    const readings: Reading[] = [];
    const notable = new Map<string, AreaObservation['notable'][number]>();

    for (const metric of AREA_METRICS[area]) {
      const meta = LABELS[metric];
      const r = snapshot?.values[metric];
      if (SIDE_SPECIFIC.has(metric) && !side) {
        readings.push({ metric, ...meta, value: null, confidence: null, status: 'needs-side', why: 'Confirm which side has the prosthesis first.' });
        continue;
      }
      if (!r || r.confidence < MIN_CONFIDENCE) {
        const view = NEEDS_VIEW[metric];
        readings.push({
          metric, ...meta, value: r?.value ?? null, confidence: r?.confidence ?? null, status: 'cant-tell',
          why: !r ? (view && snapshot?.view !== view ? `Needs a ${view} view of the walk.` : 'Not measured yet.') : 'Low confidence: the body may be partly out of view.',
        });
        continue;
      }
      const entry = isNotable(metric, r.value, level);
      readings.push({ metric, ...meta, value: r.value, confidence: r.confidence, status: entry ? 'notable' : 'typical' });
      if (entry && !notable.has(entry.id)) {
        notable.set(entry.id, { title: entry.title, plainLanguage: entry.plainLanguage, cue: entry.cues[0], mayBeHelpfulBecause: entry.mayBeHelpfulBecause });
      }
    }

    const known = readings.filter((r) => r.status === 'typical' || r.status === 'notable');
    const status: AreaObservation['status'] = known.length === 0 ? 'cant-tell' : notable.size ? 'notable' : 'steady';
    return { area, status, readings, notable: [...notable.values()] };
  });
}

// change over the session
export const HIGHER_IS_BETTER = new Set<MetricKey>(['walkingSpeed', 'cadence', 'prostheticStancePct', 'swingKneeFlexionRatio']);
// about the same: under 10% relative change, or under these absolute amounts
const MEANINGFUL = 0.1;
const MEANINGFUL_ABS: Partial<Record<MetricKey, number>> = {
  stepLengthSI: 3, stanceTimeSI: 3, swingTimeSI: 3, prostheticStancePct: 2, walkingSpeed: 0.05, cadence: 3,
  swingKneeFlexionRatio: 0.05, trunkLeanLateralDeg: 2, trunkLeanForwardDeg: 2, hipHikeDeg: 2, circumductionRatio: 0.05,
  vaultingRatio: 0.01, stepWidthRatio: 0.1, stepTimeCV: 0.02, swayIndex: 0.02,
};

export type MetricChange = {
  metric: MetricKey;
  label: string;
  start: number;
  now: number;
  direction: 'improving' | 'about-the-same' | 'changed';
};

export function changesOverSession(first: MetricSnapshot | undefined, latest: MetricSnapshot | undefined, side: Side | null): MetricChange[] {
  if (!first || !latest || first === latest) return [];
  const out: MetricChange[] = [];
  for (const metric of Object.keys(LABELS) as MetricKey[]) {
    if (SIDE_SPECIFIC.has(metric) && !side) continue;
    const a = first.values[metric];
    const b = latest.values[metric];
    if (!a || !b || a.confidence < MIN_CONFIDENCE || b.confidence < MIN_CONFIDENCE) continue;
    const base = Math.max(Math.abs(a.value), 1e-6);
    const rel = (b.value - a.value) / base;
    const better = HIGHER_IS_BETTER.has(metric) ? rel > 0 : rel < 0;
    out.push({
      metric,
      label: LABELS[metric].label,
      start: a.value,
      now: b.value,
      direction: Math.abs(rel) < MEANINGFUL || Math.abs(b.value - a.value) < (MEANINGFUL_ABS[metric] ?? 0) ? 'about-the-same' : better ? 'improving' : 'changed',
    });
  }
  return out;
}

// camera

export function cameraAdvice(c: CameraStatus | undefined): { ready: boolean; advice: string[] } {
  if (!c) return { ready: false, advice: ['The camera has not sent anything yet. Check that the camera is on and allowed in the browser.'] };
  const advice: string[] = [];
  if (!c.personInFrame) advice.push('Step into view of the camera.');
  if (c.distance === 'too-close') advice.push('Move a few steps farther from the camera so your whole body fits.');
  if (c.distance === 'too-far') advice.push('Move a little closer to the camera.');
  if (!c.visible.feet || !c.visible.ankles) advice.push('Make sure your feet and ankles are in view, for example by tilting the camera down a little.');
  if (!c.visible.hips || !c.visible.shoulders) advice.push('Make sure your hips and shoulders are in view.');
  if (c.lighting === 'dim') advice.push('Turn on more light if you can.');
  if (c.lighting === 'backlit') advice.push('Try not to have a bright window behind you.');
  if (c.view === 'unknown') advice.push('Walk either across the camera (side view) or toward it (front view).');
  return { ready: advice.length === 0, advice };
}
