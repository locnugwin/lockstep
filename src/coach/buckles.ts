import { detectDeviations, type Deviation } from '../pose/deviations';
import { gaitMetrics } from '../pose/gaitMetrics';
import type { Recording, Side } from '../pose/landmarks';

/** a knee buckling (giving way under load) while the walker stands on that leg */
export interface Buckle {
  side: Side;
  /** the moment of deepest bend (s) */
  t: number;
  /** the stance it happened in starts and ends here (s) */
  t0: number;
  t1: number;
  /** deepest knee bend it held (°) */
  peakDeg: number;
  /** how far past this leg's typical stance bend (°) */
  extraDeg: number;
  severity: 'mild' | 'marked';
}

/** the swinging leg travelling out to the side and back (circumduction, a "kick-out") */
export interface SwingOut {
  side: Side;
  /** the moment it was furthest out (s) */
  t: number;
  /** the swing runs from here to here (s) */
  t0: number;
  t1: number;
  /** how far the foot's path bulged out to the side (cm) */
  cm: number;
}

/** a buckle this little past the leg's usual stance bend (°) is not reported (real ones: 11-36) */
const MIN_EXTRA_DEG = 8;
/**
 * a swing-out smaller than this (cm) is not reported: on normal walks the form check's
 * detector found a few at 8-12 cm (most often the first step from standing); deliberate
 * swing-outs on real captures were mostly 13-19 cm
 */
const MIN_SWING_OUT_CM = 13;

/**
 * Knee buckles and swing-outs in a walk, from the form check's detector (src/pose/deviations.ts).
 *
 * Buckles: a stance knee bent past the norm and past that leg's own usual bend, coming on as the
 * leg takes weight, or still bent at midstance. Judged against the walker's prosthetic side and
 * level when the recording carries them. With the prosthetic side known, only that leg is
 * reported: on real captures every sound-leg "buckle" was the tracker swapping left and right,
 * and the coach crying wolf mid-walk is worse than missing a rare sound-leg buckle.
 *
 * Swing-outs: the swinging foot's path bulging out to the side (or the thigh swinging out),
 * on either leg (anyone can kick a leg out).
 */
export function findFormEvents(rec: Recording): { buckles: Buckle[]; swingOuts: SwingOut[]; deviations: Deviation[] } {
  if (rec.frames.length < 30) return { buckles: [], swingOuts: [], deviations: [] };
  const prosthetic = rec.limb?.side ?? rec.prostheticSide ?? null;
  const gait = gaitMetrics(rec);
  const result = detectDeviations(rec, gait, { prosthetic, aboveKnee: rec.limb?.level === 'transfemoral' });
  const typical: Partial<Record<Side, number>> = {};
  for (const s of result.stats) if (s.kind === 'kneeBuckle') typical[s.side] = s.typical;
  const keptBuckles = result.items.filter(
    (i) => i.kind === 'kneeBuckle' && (!prosthetic || i.side === prosthetic) && i.value - (Number.isFinite(typical[i.side]) ? typical[i.side]! : 0) >= MIN_EXTRA_DEG,
  );
  const keptSwings = result.items.filter((i) => i.kind === 'circumduction' && i.value >= MIN_SWING_OUT_CM);
  const buckles = keptBuckles
    .map((i) => ({
      side: i.side,
      t: i.tPeak ?? i.t0,
      t0: i.t0,
      t1: i.t1,
      peakDeg: i.value,
      extraDeg: Math.max(0, i.value - (Number.isFinite(typical[i.side]) ? typical[i.side]! : 0)),
      severity: i.severity === 'marked' ? ('marked' as const) : ('mild' as const),
    }));
  const swingOuts = keptSwings.map((i) => ({ side: i.side, t: i.tPeak ?? i.t0, t0: i.t0, t1: i.t1, cm: i.value }));
  // the form check's own findings behind them, for drawing the corrected walk (formCorrection.ts)
  return { buckles, swingOuts, deviations: [...keptBuckles, ...keptSwings] };
}

/** the knee buckles of findFormEvents */
export const findBuckles = (rec: Recording): Buckle[] => findFormEvents(rec).buckles;
