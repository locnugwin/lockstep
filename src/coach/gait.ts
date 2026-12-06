import { LEG, LM, kneeFlexion, type Point, type Recording, type Side } from '../pose/landmarks';

/**
 * Gait events and per-step numbers from a cleaned recording (world landmarks: metres,
 * hip-centred, y down). Works whichever way the person faces the camera:
 *  - the walking direction is perpendicular to the hip line, and "forward" is the way the
 *    toes point, so turns at the end of a pass are found and cut out;
 *  - heel strike = heel furthest ahead of the pelvis, toe-off = toe furthest behind it
 *    (Zeni et al. 2008), which needs no global position, only hip-centred landmarks.
 * Side-view captures give the sagittal numbers (step length, timing, knee bend); a real
 * front view or two cameras add the frontal ones (step width, lean, hip hike, swing-out).
 */

export const SIDES: Side[] = ['left', 'right'];
export const otherSide = (s: Side): Side => (s === 'left' ? 'right' : 'left');
/** +1 when the side's outward direction is the lateral axis (which points to the left hip) */
export const outwardSign = (s: Side) => (s === 'left' ? 1 : -1);

// thresholds (seconds / metres / degrees); tuned on synthetic walks, check against real ones
const MAX_GAP_S = 0.25; // a longer gap in tracking splits a walking bout
const TURN_TRIM_S = 0.5; // ignore this long either side of a turn
const MIN_BOUT_S = 1.2;
const TURN_DEG = 60; // hip line rotating this much within TURN_SPAN_S is a turn
const TURN_SPAN_S = 1;
const PEAK_HALF_WINDOW_S = 0.2;
const MIN_SAME_EVENT_GAP_S = 0.45;
const MIN_PROMINENCE_M = 0.06;
const MIN_SAGITTAL_RANGE_M = 0.15; // ankle-to-ankle excursion that shows a side view of walking
const MIN_FRONTAL_STD_M = 0.0015; // lifted side views have exactly constant depth for the legs
/** sudden knee bend while standing on the leg; normal loading bend is excluded */
export const GIVE_WAY_DEG = 15;
/** a give-way this big, or a sudden trunk pitch, counts as a near fall */
export const NEAR_FALL_DEG = 25;
const STUMBLE_TRUNK_DEG = 20;

export interface Step {
  /** leg that just landed */
  side: Side;
  /** heel strike time (s since recording start) and frame index */
  t: number;
  i: number;
  bout: number;
  /** heel-to-heel distance along the walking direction at strike (m) */
  length: number | null;
  /** since the other leg's previous strike (s) */
  time: number | null;
  /** to this leg's next strike (s) */
  stride: number | null;
  /** standing on this leg after this strike, and swinging before it (s) */
  stance: number | null;
  swing: number | null;
  /** ankle spacing at strike ÷ hip width (frontal) */
  widthRatio: number | null;
  /** peak knee bend (°) in the swing that ends here, and in early stance after it */
  kneeSwingPeak: number | null;
  kneeLoadPeak: number | null;
  /** during the swing that ends here (frontal unless noted) */
  circumduction: number | null; // outward ankle travel ÷ hip width
  hipHikeDeg: number | null; // this side's hip above the other
  vault: number | null; // other foot's heel rise ÷ leg length (sagittal)
}

export interface GiveWay {
  side: Side;
  t: number;
  /** extra knee bend (°) beyond what's normal for this leg at that point of stance */
  extraDeg: number;
}

export interface Bout {
  t0: number;
  t1: number;
  sagittal: boolean;
  frontal: boolean;
}

export interface GaitAnalysis {
  fps: number;
  duration: number;
  bouts: Bout[];
  turns: number[];
  steps: Step[];
  giveWays: GiveWay[];
  stumbles: { t: number; trunkDeg: number }[];
  hipWidth: number;
  /** mean knee/ankle visibility per side, 0–1 */
  visibility: Record<Side, number>;
  sagittal: boolean;
  frontal: boolean;
  series: {
    t: number[];
    knee: Record<Side, number[]>;
    /** trunk angle from vertical (°): forward along the walk, sideways toward the left */
    trunkForward: number[];
    trunkLateral: number[];
    /** shoulder-centre offset sideways from the hips (m, toward the left) */
    trunkShift: number[];
    /** foot is on the ground */
    inStance: Record<Side, boolean[]>;
  };
}

const median = (xs: number[]) => {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const mean = (xs: number[]) => {
  const v = xs.filter(Number.isFinite);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
};
const std = (xs: number[]) => {
  const v = xs.filter(Number.isFinite);
  if (v.length < 2) return NaN;
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
};
const deg = (rad: number) => (rad * 180) / Math.PI;

/** centred moving average over [a, b], ignoring NaN */
function smooth(xs: number[], half: number, a = 0, b = xs.length - 1) {
  const out = xs.slice();
  for (let i = a; i <= b; i++) {
    let s = 0;
    let n = 0;
    for (let k = Math.max(a, i - half); k <= Math.min(b, i + half); k++)
      if (Number.isFinite(xs[k])) {
        s += xs[k];
        n++;
      }
    out[i] = n ? s / n : NaN;
  }
  return out;
}

/** local maxima in [a, b] with a minimum prominence and spacing */
function peaks(xs: number[], a: number, b: number, half: number, promHalf: number, minGap: number, minProm: number) {
  const found: number[] = [];
  for (let i = a + 2; i <= b - 2; i++) {
    if (!Number.isFinite(xs[i])) continue;
    let isMax = true;
    for (let k = Math.max(a, i - half); k <= Math.min(b, i + half) && isMax; k++) if (xs[k] > xs[i]) isMax = false;
    if (!isMax) continue;
    // two-sided prominence: how far it drops on each side before anything higher (within the
    // window), so a wiggle on the way down from a real peak doesn't count
    let loL = xs[i];
    for (let k = i - 1; k >= Math.max(a, i - promHalf) && !(xs[k] > xs[i]); k--) if (xs[k] < loL) loL = xs[k];
    let loR = xs[i];
    for (let k = i + 1; k <= Math.min(b, i + promHalf) && !(xs[k] > xs[i]); k++) if (xs[k] < loR) loR = xs[k];
    if (xs[i] - Math.max(loL, loR) < minProm) continue;
    const prev = found.at(-1);
    if (prev !== undefined && i - prev < minGap) {
      if (xs[i] > xs[prev]) found[found.length - 1] = i;
      continue;
    }
    found.push(i);
  }
  return found;
}

export function analyzeGait(rec: Recording): GaitAnalysis {
  const frames = rec.frames;
  const n = frames.length;
  const t = frames.map((f) => f.t);
  const fps = n > 1 ? 1 / median(t.slice(1).map((v, i) => v - t[i])) : 30;
  const sec = (s: number) => Math.max(1, Math.round(s * fps));
  const P = (i: number, lm: number): Point => frames[i].world[lm];

  // ---- walking direction ---------------------------------------------------------------
  // lateral axis from the hip line (smoothed: hips are noisy in depth), forward perpendicular
  const latRaw = frames.map((_, i) => [P(i, LM.L_HIP)[0] - P(i, LM.R_HIP)[0], P(i, LM.L_HIP)[2] - P(i, LM.R_HIP)[2]]);
  const lx = smooth(latRaw.map((v) => v[0]), sec(0.5));
  const lz = smooth(latRaw.map((v) => v[1]), sec(0.5));
  const lat = lx.map((x, i) => {
    const m = Math.hypot(x, lz[i]) || 1;
    return [x / m, lz[i] / m];
  });
  const axis = lat.map(([x, z]) => [z, -x]);
  // which way along the axis the toes point, decided with hindsight so only real turns flip it
  const facingRaw = frames.map((_, i) => {
    let d = 0;
    for (const s of SIDES) {
      const toe = P(i, LEG[s].toe);
      const heel = P(i, LEG[s].heel);
      d += (toe[0] - heel[0]) * axis[i][0] + (toe[2] - heel[2]) * axis[i][1];
    }
    return Math.abs(d) > 0.03 ? Math.sign(d) : 0;
  });
  const facingSum = smooth(facingRaw, sec(0.35));
  let cur = Math.sign(facingSum.find((v) => v !== 0) ?? 1) || 1;
  const facing = facingSum.map((v) => (v !== 0 ? (cur = Math.sign(v)) : cur));
  const fwdAxis = axis.map(([x, z], i) => [x * facing[i], z * facing[i]]);

  const hip = (i: number) => {
    const l = P(i, LM.L_HIP);
    const r = P(i, LM.R_HIP);
    return [(l[0] + r[0]) / 2, (l[1] + r[1]) / 2, (l[2] + r[2]) / 2];
  };
  const fwd = (i: number, p: Point) => {
    const h = hip(i);
    return (p[0] - h[0]) * fwdAxis[i][0] + (p[2] - h[2]) * fwdAxis[i][1];
  };
  const side_ = (i: number, p: Point) => {
    const h = hip(i);
    return (p[0] - h[0]) * lat[i][0] + (p[2] - h[2]) * lat[i][1];
  };
  const up = (i: number, p: Point) => -(p[1] - hip(i)[1]);
  const along = (lm: number, f: (i: number, p: Point) => number) => frames.map((_, i) => f(i, P(i, lm)));

  // ---- turns ---------------------------------------------------------------------------
  // Forward follows the hip line, so it turns with the body; a turn shows up as the hip
  // line rotating (3-D tracking), the toes flipping against it, or, for clips lifted from
  // 2-D (constant depth), the hip line's apparent length jumping as the body faces the camera.
  const heading: number[] = [];
  for (let i = 0; i < n; i++) {
    const h = Math.atan2(lx[i], lz[i]);
    const prev = heading[i - 1] ?? h;
    let d = h - (((prev % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI));
    d = ((d + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
    heading.push(i ? prev + d : h);
  }
  const hipSep = frames.map((_, i) => Math.hypot(latRaw[i][0], latRaw[i][1]));
  const sepTypical = median(hipSep);
  const span = sec(TURN_SPAN_S / 2);
  const turning = frames.map(
    (_, i) =>
      Math.abs(heading[Math.min(n - 1, i + span)] - heading[Math.max(0, i - span)]) > (TURN_DEG * Math.PI) / 180 ||
      Math.abs(hipSep[i] - sepTypical) > 0.4 * sepTypical ||
      (i > 0 && facing[i] !== facing[i - 1]),
  );
  const turns: number[] = [];
  for (let i = 0; i < n; ) {
    if (!turning[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && turning[j + 1]) j++;
    turns.push((t[i] + t[j]) / 2);
    i = j + 1;
  }

  // ---- bouts: continuous tracking, no turning, turns trimmed ------------------------------
  const cuts: { a: number; b: number }[] = [];
  let start = 0;
  for (let i = 1; i <= n; i++) {
    const gap = i < n && t[i] - t[i - 1] > MAX_GAP_S;
    if (i === n || gap) {
      cuts.push({ a: start, b: i - 1 });
      start = i;
    }
  }
  const excluded = frames.map((_, i) => turning[i] || turns.some((tt) => Math.abs(tt - t[i]) < TURN_TRIM_S));
  const bouts: Bout[] = [];
  const boutRanges: { a: number; b: number }[] = [];
  for (const c of cuts)
    for (let i = c.a; i <= c.b; ) {
      if (excluded[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 <= c.b && !excluded[j + 1]) j++;
      if (t[j] - t[i] >= MIN_BOUT_S) boutRanges.push({ a: i, b: j });
      i = j + 1;
    }

  // ---- per-frame series ------------------------------------------------------------------
  const heelF = { left: along(LEG.left.heel, fwd), right: along(LEG.right.heel, fwd) };
  const toeF = { left: along(LEG.left.toe, fwd), right: along(LEG.right.toe, fwd) };
  const ankleLat = { left: along(LEG.left.ankle, side_), right: along(LEG.right.ankle, side_) };
  const heelUp = { left: along(LEG.left.heel, up), right: along(LEG.right.heel, up) };
  const toeUp = { left: along(LEG.left.toe, up), right: along(LEG.right.toe, up) };
  const hipUp = { left: along(LEG.left.hip, up), right: along(LEG.right.hip, up) };
  const knee = {
    left: smooth(frames.map((f) => kneeFlexion(f.world, 'left')), 2),
    right: smooth(frames.map((f) => kneeFlexion(f.world, 'right')), 2),
  };
  const shoulder = (i: number): Point => {
    const l = P(i, LM.L_SHOULDER);
    const r = P(i, LM.R_SHOULDER);
    return [(l[0] + r[0]) / 2, (l[1] + r[1]) / 2, (l[2] + r[2]) / 2, 1];
  };
  const trunkForward = frames.map((_, i) => deg(Math.atan2(fwd(i, shoulder(i)), up(i, shoulder(i)))));
  const trunkLateral = frames.map((_, i) => deg(Math.atan2(side_(i, shoulder(i)), up(i, shoulder(i)))));
  const trunkShift = frames.map((_, i) => side_(i, shoulder(i)));
  const hipWidth = median(frames.map((_, i) => Math.abs(side_(i, P(i, LM.L_HIP)) - side_(i, P(i, LM.R_HIP))))) || 0.18;
  const legLength = {
    left: median(frames.map((_, i) => Math.hypot(...[0, 1, 2].map((k) => P(i, LEG.left.ankle)[k] - P(i, LEG.left.hip)[k])))),
    right: median(frames.map((_, i) => Math.hypot(...[0, 1, 2].map((k) => P(i, LEG.right.ankle)[k] - P(i, LEG.right.hip)[k])))),
  };
  const visibility = {
    left: mean(frames.map((f) => Math.min(f.world[LEG.left.knee][3], f.world[LEG.left.ankle][3]))),
    right: mean(frames.map((f) => Math.min(f.world[LEG.right.knee][3], f.world[LEG.right.ankle][3]))),
  };

  // ---- events per bout -------------------------------------------------------------------
  type Ev = { side: Side; i: number; bout: number };
  const strikes: Ev[] = [];
  const offs: Ev[] = [];
  boutRanges.forEach(({ a, b }, bi) => {
    const sep = heelF.left.slice(a, b + 1).map((v, k) => v - heelF.right[a + k]).sort((x, y) => x - y);
    const range = sep.length ? sep[Math.floor(sep.length * 0.95)] - sep[Math.floor(sep.length * 0.05)] : 0;
    const sagittal = range > MIN_SAGITTAL_RANGE_M;
    const frontal = SIDES.every((s) => std(ankleLat[s].slice(a, b + 1)) > MIN_FRONTAL_STD_M);
    bouts.push({ t0: t[a], t1: t[b], sagittal, frontal });
    if (!sagittal) return;
    for (const s of SIDES) {
      const h = smooth(heelF[s], 2, a, b);
      const o = smooth(toeF[s], 2, a, b).map((v) => -v);
      const args = [a, b, sec(PEAK_HALF_WINDOW_S), sec(0.6), sec(MIN_SAME_EVENT_GAP_S), MIN_PROMINENCE_M] as const;
      for (const i of peaks(h, ...args)) strikes.push({ side: s, i, bout: bi });
      for (const i of peaks(o, ...args)) offs.push({ side: s, i, bout: bi });
    }
  });
  strikes.sort((x, y) => x.i - y.i);
  offs.sort((x, y) => x.i - y.i);

  const inStance = { left: new Array<boolean>(n).fill(false), right: new Array<boolean>(n).fill(false) };
  const nextOff = (s: Side, after: number, before: number) => offs.find((e) => e.side === s && e.i > after && e.i < before);
  const prevOff = (s: Side, before: number, after: number) => offs.findLast((e) => e.side === s && e.i < before && e.i > after);

  // stance spans first: the vault baseline needs them
  const sameNext = (k: number) => strikes.slice(k + 1).find((e) => e.side === strikes[k].side && e.bout === strikes[k].bout);
  const sameNextI = strikes.map((_, k) => sameNext(k)?.i);
  strikes.forEach((e, k) => {
    const end = sameNextI[k] ?? Math.min(n - 1, e.i + sec(1.5));
    const off = nextOff(e.side, e.i, end);
    if (off) for (let i = e.i; i <= off.i; i++) inStance[e.side][i] = true;
  });
  // flat-foot heel-above-toe level per side, from the first half of each stance
  const heelToeBase = { left: NaN, right: NaN };
  for (const s of SIDES) {
    const vals: number[] = [];
    strikes.forEach((e, k) => {
      if (e.side !== s) return;
      const off = nextOff(s, e.i, sameNextI[k] ?? n);
      if (!off) return;
      for (let i = e.i + Math.round((off.i - e.i) * 0.2); i <= e.i + Math.round((off.i - e.i) * 0.5); i++) vals.push(heelUp[s][i] - toeUp[s][i]);
    });
    heelToeBase[s] = median(vals);
  }

  const steps: Step[] = strikes.map((e, k) => {
    const s = e.side;
    const o = otherSide(s);
    const prevSame = strikes.slice(0, k).findLast((x) => x.side === s && x.bout === e.bout);
    const prevContra = strikes.slice(0, k).findLast((x) => x.side === o && x.bout === e.bout && (!prevSame || x.i > prevSame.i));
    const nextSame = sameNextI[k];
    const off = nextOff(s, e.i, nextSame ?? Math.min(n, e.i + sec(1.5)));
    const swingStart = prevOff(s, e.i, prevSame?.i ?? Math.max(-1, e.i - sec(1.5)));
    const length = heelF[s][e.i] - heelF[o][e.i];
    const bout = bouts[e.bout];

    let kneeSwingPeak: number | null = null;
    let circumduction: number | null = null;
    let hipHikeDeg: number | null = null;
    let vault: number | null = null;
    if (swingStart) {
      const a = swingStart.i;
      const b = e.i;
      kneeSwingPeak = Math.max(...knee[s].slice(a, b + 1));
      if (bout.frontal) {
        const base = ankleLat[s][a] * outwardSign(s);
        circumduction = (Math.max(...ankleLat[s].slice(a, b + 1).map((v) => v * outwardSign(s))) - base) / hipWidth;
        hipHikeDeg = Math.max(...hipUp[s].slice(a, b + 1).map((v, j) => deg(Math.atan2(v - hipUp[o][a + j], hipWidth))));
      }
      const m0 = a + Math.round((b - a) * 0.25);
      const m1 = a + Math.round((b - a) * 0.75);
      if (Number.isFinite(heelToeBase[o]) && m1 > m0)
        vault = Math.max(0, Math.max(...heelUp[o].slice(m0, m1 + 1).map((v, j) => v - toeUp[o][m0 + j])) - heelToeBase[o]) / legLength[o];
    }
    const stance = off ? t[off.i] - t[e.i] : null;
    const loadEnd = off ? e.i + Math.round((off.i - e.i) * 0.35) : e.i + sec(0.2);

    return {
      side: s,
      t: t[e.i],
      i: e.i,
      bout: e.bout,
      length: length > 0 ? length : null,
      time: prevContra ? t[e.i] - t[prevContra.i] : null,
      stride: nextSame !== undefined ? t[nextSame] - t[e.i] : null,
      stance,
      swing: swingStart ? t[e.i] - t[swingStart.i] : null,
      widthRatio: bout.frontal ? Math.abs(ankleLat[s][e.i] - ankleLat[o][e.i]) / hipWidth : null,
      kneeSwingPeak,
      kneeLoadPeak: Math.max(...knee[s].slice(e.i, loadEnd + 1)),
      circumduction,
      hipHikeDeg,
      vault,
    };
  });

  // ---- knee giving way while standing on the leg -----------------------------------------
  // Each stance's knee curve against this leg's own typical one (median, on a 0–100% stance
  // clock), so it fits whatever this knee normally does: a rotationplasty, mechanical or
  // anatomical knee all bend differently as they take weight. The last part of stance is
  // left out: the knee normally starts bending there for the next swing.
  const giveWays: GiveWay[] = [];
  const BINS = 40;
  const CHECK_UNTIL = 0.75;
  for (const s of SIDES) {
    const stances = steps
      .filter((x) => x.side === s && x.stance !== null && x.stance > 0.15)
      .map((x) => ({ a: x.i, b: x.i + Math.round(x.stance! * fps) }))
      .filter(({ b }) => b < n);
    if (stances.length < 4) continue;
    const curves = stances.map(({ a, b }) =>
      Array.from({ length: BINS }, (_, k) => {
        const x = a + ((b - a) * k) / (BINS - 1);
        const lo = Math.floor(x);
        const hi = Math.min(b, lo + 1);
        return knee[s][lo] + (knee[s][hi] - knee[s][lo]) * (x - lo);
      }),
    );
    const typical = Array.from({ length: BINS }, (_, k) => median(curves.map((c) => c[k])));
    curves.forEach((c, j) => {
      let worst = { extra: 0, k: 0 };
      for (let k = 0; k < BINS * CHECK_UNTIL; k++) if (c[k] - typical[k] > worst.extra) worst = { extra: c[k] - typical[k], k };
      if (worst.extra < GIVE_WAY_DEG) return;
      const { a, b } = stances[j];
      giveWays.push({ side: s, t: t[a + Math.round(((b - a) * worst.k) / (BINS - 1))], extraDeg: worst.extra });
    });
  }

  // ---- sudden trunk pitch (stumble) --------------------------------------------------------
  const stumbles: { t: number; trunkDeg: number }[] = [];
  const w = sec(0.3);
  for (const { a, b } of boutRanges)
    for (let i = a; i + w <= b; i++) {
      const d = Math.abs(trunkForward[i + w] - trunkForward[i]);
      if (d >= STUMBLE_TRUNK_DEG && !stumbles.some((x) => Math.abs(x.t - t[i + w]) < 1)) stumbles.push({ t: t[i + w], trunkDeg: d });
    }

  return {
    fps,
    duration: rec.duration,
    bouts,
    turns,
    steps,
    giveWays: giveWays.sort((x, y) => x.t - y.t),
    stumbles,
    hipWidth,
    visibility,
    sagittal: bouts.some((b) => b.sagittal),
    frontal: bouts.some((b) => b.frontal),
    series: { t, knee, trunkForward, trunkLateral, trunkShift, inStance },
  };
}

export { mean, median, std };
