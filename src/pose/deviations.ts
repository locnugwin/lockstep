import { LEG, LM, kneeFlexion, type Point, type Recording, type Side } from './landmarks'
import type { GaitResult } from './gaitMetrics'

/**
 * Two of the most common mistakes when learning to walk on a leg prosthesis, found per step:
 *
 * KNEE BUCKLE (stance): the knee gives way under load. A natural knee flexes 10–20° just after
 * heel strike (loading response, peak ~15 % of the gait cycle) and is nearly straight again by
 * midstance. A passive above-knee prosthesis is only stable while the ground reaction force
 * passes in front of its knee axis, so it should stay close to straight through stance; flexion
 * that keeps growing under load is the knee buckling (causes: weak hip extensors, landing with
 * the knee unlocked, socket/knee alignment). We measure, per stance (heel strike → toe off),
 * how far the knee bends under load and whether it straightens again by midstance, against
 * the norm for that leg and against the same person's other leg. The hips sinking toward the
 * planted foot supports the call.
 *
 * CIRCUMDUCTION, "swinging out" (swing): the prosthetic leg is carried round in a sideways arc
 * to clear the floor, usually because it behaves as too long (too little knee bend in swing,
 * locked or stiff knee, long prosthesis, lack of confidence bending it). Following Kerrigan et
 * al. (2000), it shows as a larger-than-normal sideways thigh angle in midswing; we also
 * measure the sideways bulge of the foot's path away from the straight line between where it
 * left the floor and where it lands, and the peak knee bend in swing (~60° normally).
 *
 * Thresholds are the clinical norms above, widened for the tracking's noise, and checked
 * against the person's own other leg where that helps (asymmetry is what clinicians look for).
 */

export type DeviationKind = 'kneeBuckle' | 'circumduction'

export interface Deviation {
  kind: DeviationKind
  side: Side
  /** the stance (buckle) or swing (circumduction) this happened in (s) */
  t0: number
  t1: number
  /** the worst moment */
  tPeak: number
  severity: 'mild' | 'marked'
  /** the main measurement: degrees of knee bend under load, or cm of sideways swing */
  value: number
  unit: '°' | 'cm'
  /** one line, plain language */
  summary: string
  /** what normal looks like */
  norm: string
  /** supporting numbers for the curious */
  detail: Record<string, number>
}

/** per side and kind: how many steps were checked, how many showed it, the typical value */
export interface DeviationStats {
  side: Side
  kind: DeviationKind
  checked: number
  flagged: number
  typical: number
}

export interface DeviationResult {
  items: Deviation[]
  stats: DeviationStats[]
}

export interface DeviationOptions {
  /** the prosthetic leg, if any */
  prosthetic?: Side | null
  /** the prosthesis replaces the knee (above-knee): its knee should stay near straight in stance */
  aboveKnee?: boolean
}

// --- knee buckle ---------------------------------------------------------------------------
/** natural knee: loading-response flexion is 10–20°; past this under load it is giving way */
const BUCKLE_NATURAL_DEG = 25
/** the sound leg of a person with a prosthesis: it takes more of the load, and bends more as
 * the other side goes into a buckle (compensation, not its own giving way) */
const BUCKLE_SOUND_DEG = 35
/** a buckle is the knee giving way as the leg takes weight: its peak is looked for in this
 * first share of the stance. Later in stance the knee bends to push off (pre-swing, ~40°),
 * which a late-detected toe-off would otherwise count */
const BUCKLE_LOADING_SHARE = 0.4
/** above-knee prosthesis: should stay near straight; past this under load it is yielding */
const BUCKLE_PROSTHETIC_DEG = 15
/** and the bend must come on under load (rise after heel strike), not be how it landed */
const BUCKLE_MIN_RISE = 8
/** a step that lands with the knee already bent this much is stepping down or stopping, not a
 * knee giving way (real buckles landed at 16-23° and gave way after; a stop landed at 39°),
 * unless it then sinks deep (below) */
const BUCKLE_MAX_AT_STRIKE = 32
/**
 * Deep: the loaded knee bent this far past the limit and past the leg's own usual bend counts
 * however it landed. Buckles acted out hard (a stumble onto the leg) land already bent at 40-60°,
 * and the heel strike is often seen late, so the bend shows no rise after it.
 */
const BUCKLE_DEEP_EXTRA = 15
/**
 * and only once the walking has carried on this long (s) past that stance: coming to a stop
 * looks just like one (a stop on a normal walk: 53° landing at 39°, against acted buckles' 58°
 * at 40°), but the walk ends right after it. Live, this holds a deep buckle back about a second.
 */
const BUCKLE_DEEP_AFTER_S = 1.2
/** bent this much more than the same person's other leg typically bends (asymmetry) */
const BUCKLE_VS_OTHER = 10
/** and past this leg's own usual bend (its 35th-percentile step, so the person's habitual knee
 * bend, e.g. a below-knee socket that keeps the knee a little flexed, is not called a buckle):
 * the peak by this much (°), or the midstance bend by this much */
const BUCKLE_VS_OWN_PEAK = 18
const BUCKLE_VS_OWN_MID = 12
/** the own baseline needs this many steps of that leg */
const OWN_MIN_STEPS = 4
/** "marked": this much past the limit (or the leg's usual bend, if higher) */
const BUCKLE_MARKED_EXTRA = 12

// --- circumduction -------------------------------------------------------------------------
/** sideways bulge of the swing foot's path (m): a straight swing stays within ~2–3 cm */
const ARC_MILD = 0.08
const ARC_MARKED = 0.12
/** midswing thigh abduction beyond its stance value (°), Kerrigan's coronal thigh angle */
const ABD_MILD = 12
/** and more than the other leg's typical swing by this much (m), when both are measured */
const ARC_VS_OTHER = 0.04

const STANCE_S = [0.25, 2.0] as const
const SWING_S = [0.2, 1.0] as const

type V = [number, number, number]
const sub = (a: Point | V, b: Point | V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const median = (v: number[]) => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b)
  return s.length ? s[s.length >> 1] : NaN
}
const other = (s: Side): Side => (s === 'left' ? 'right' : 'left')

function smooth(v: number[], sigma: number) {
  if (sigma <= 0) return v.slice()
  const r = Math.ceil(sigma * 2.5)
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)))
  return v.map((_, i) => {
    let s = 0
    let w = 0
    for (let j = -r; j <= r; j++) {
      const x = v[i + j]
      if (x === undefined || !Number.isFinite(x)) continue
      s += x * k[j + r]
      w += k[j + r]
    }
    return w ? s / w : NaN
  })
}

const idxAt = (F: Recording['frames'], t: number) => {
  let lo = 0
  let hi = F.length - 1
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1
    if (F[m].t <= t) lo = m
    else hi = m
  }
  return Math.abs(F[hi].t - t) < Math.abs(F[lo].t - t) ? hi : lo
}

/** a stance (heel strike → toe off) or swing (toe off → heel strike) of one leg */
export interface Phase {
  side: Side
  t0: number
  t1: number
  i0: number
  i1: number
}

/** gap kept from turns (s) */
const TRANSITION_S = 0.4
/** the first step from standing (s after the walk starts) */
const FIRST_STEP_S = 0.8
/** a knee bend counts only when held this long (s): one-frame tracking spikes are not buckles */
const HOLD_S = 0.15

/** each leg's stances and swings from the gait events, inside the walk, no turns, mostly reliable */
export function phases(rec: Recording, gait: GaitResult): { stance: Phase[]; swing: Phase[] } {
  const F = rec.frames
  const stance: Phase[] = []
  const swing: Phase[] = []
  // steps into and out of a turn, and the first step from standing, are transitions (knees
  // bend more, feet step wide), not the walking pattern being checked
  const inTurn = (a: number, b: number) => gait.turns.some((tr) => a < tr.t1 + TRANSITION_S && b > tr.t0 - TRANSITION_S)
  // (the first swing from standing is still checked for swinging out: only a clear one, 13 cm
  // or more, is reported, and first steps on normal walks came to 12 at most)
  const firstStep = (a: number) => a < gait.start + FIRST_STEP_S
  const unreliable = (i0: number, i1: number) => {
    let n = 0
    for (let i = i0; i <= i1; i++) if (F[i].lowConfidence) n++
    return n > 0.3 * (i1 - i0 + 1)
  }
  for (const side of ['left', 'right'] as const) {
    const ev = gait.events.filter((e) => e.side === side && e.t >= gait.start - 0.1).sort((a, b) => a.t - b.t)
    for (let k = 0; k + 1 < ev.length; k++) {
      const a = ev[k]
      const b = ev[k + 1]
      const d = b.t - a.t
      const i0 = idxAt(F, a.t)
      const i1 = idxAt(F, b.t)
      if (i1 - i0 < 3 || inTurn(a.t, b.t) || unreliable(i0, i1)) continue
      if (a.kind === 'heelStrike' && b.kind === 'toeOff' && d >= STANCE_S[0] && d <= STANCE_S[1] && !firstStep(a.t)) stance.push({ side, t0: a.t, t1: b.t, i0, i1 })
      if (a.kind === 'toeOff' && b.kind === 'heelStrike' && d >= SWING_S[0] && d <= SWING_S[1]) swing.push({ side, t0: a.t, t1: b.t, i0, i1 })
    }
  }
  return { stance, swing }
}

/** knee flexion (°) over the whole recording, lightly smoothed */
function kneeSeries(rec: Recording, side: Side) {
  return smooth(
    rec.frames.map((f) => kneeFlexion(f.world, side)),
    1,
  )
}

/** the body's sideways axis (unit, horizontal, toward the person's left) */
function leftAxis(w: Point[]): V {
  const d = sub(w[LM.L_HIP], w[LM.R_HIP])
  d[1] = 0
  const l = Math.hypot(d[0], d[2]) || 1
  return [d[0] / l, 0, d[2] / l]
}

export interface StanceMeasure {
  phase: Phase
  /** knee bend at heel strike, its peak in the loaded first 60 % of stance, and at midstance (°) */
  atStrike: number
  peak: number
  tPeak: number
  mid: number
  /** how far the hips sank toward the planted ankle during the stance (m) */
  sink: number
}

export interface SwingMeasure {
  phase: Phase
  /** sideways bulge of the foot path away from the straight line between lift-off and landing (m, + outward) */
  arc: number
  tPeak: number
  /** midswing thigh abduction minus its stance value (°, + outward) */
  abduction: number
  /** peak knee bend in the swing (°) */
  kneePeak: number
}

export function measureStances(rec: Recording, stance: Phase[]): StanceMeasure[] {
  const F = rec.frames
  const knee = { left: kneeSeries(rec, 'left'), right: kneeSeries(rec, 'right') }
  return stance.map((ph) => {
    const K = knee[ph.side]
    const l = LEG[ph.side]
    const n = ph.i1 - ph.i0
    // the deepest bend the knee holds for HOLD_S (the highest level it stays above for that long)
    const dt = (F[ph.i1].t - F[ph.i0].t) / Math.max(1, n)
    const w = Math.max(1, Math.round(HOLD_S / Math.max(1e-3, dt)))
    let peak = -Infinity
    let iPeak = ph.i0
    for (let i = ph.i0; i <= ph.i0 + Math.round(BUCKLE_LOADING_SHARE * n); i++) {
      let held = Infinity
      for (let k = i; k < i + w && k <= ph.i1; k++) held = Math.min(held, K[k])
      if (held > peak) {
        peak = held
        iPeak = i
      }
    }
    const iMid = ph.i0 + Math.round(0.45 * n)
    // hips above the planted ankle (y down: ankle y − hip y, hips at the origin)
    const height = (i: number) => F[i].world[l.ankle][1] - (F[i].world[l.hip][1] + F[i].world[LEG[other(ph.side)].hip][1]) / 2
    const h0 = height(ph.i0)
    let hMin = h0
    for (let i = ph.i0; i <= ph.i0 + Math.round(0.6 * n); i++) hMin = Math.min(hMin, height(i))
    return { phase: ph, atStrike: K[ph.i0], peak, tPeak: F[iPeak].t, mid: K[iMid], sink: h0 - hMin }
  })
}

/**
 * The swing foot's sideways bulge per frame (m, + outward), from lift-off to landing (and a
 * couple of frames past it): its sideways position relative to its own hip, above the straight
 * line between its two ends. Each end is the foot's innermost position within a few frames of
 * the detected event, since a stiff-legged swing shifts the events and the line must not start
 * or end out on the arc.
 */
export function swingBulge(rec: Recording, ph: Phase): { i0: number; values: number[] } {
  const F = rec.frames
  const l = LEG[ph.side]
  const out = ph.side === 'left' ? 1 : -1
  const lat = (i: number) => out * dot(sub(F[i].world[l.ankle], F[i].world[l.hip]), leftAxis(F[i].world))
  const innermost = (c: number, before: number, after: number) => {
    let m = Infinity
    for (let i = Math.max(0, c - before); i <= Math.min(F.length - 1, c + after); i++) m = Math.min(m, lat(i))
    return m
  }
  const L0 = innermost(ph.i0, 4, 1)
  const L1 = innermost(ph.i1, 1, 4)
  const j1 = Math.min(F.length - 1, ph.i1 + 2)
  const values: number[] = []
  for (let i = ph.i0; i <= j1; i++) {
    const u = Math.min(1, (i - ph.i0) / Math.max(1, ph.i1 - ph.i0))
    values.push(lat(i) - (L0 + (L1 - L0) * u))
  }
  return { i0: ph.i0, values }
}

export function measureSwings(rec: Recording, swing: Phase[]): SwingMeasure[] {
  const F = rec.frames
  const knee = { left: kneeSeries(rec, 'left'), right: kneeSeries(rec, 'right') }
  return swing.map((ph) => {
    const l = LEG[ph.side]
    const out = ph.side === 'left' ? 1 : -1
    const bulge = swingBulge(rec, ph)
    let arc = -Infinity
    let iPeak = ph.i0
    bulge.values.forEach((d, k) => {
      if (d > arc) {
        arc = d
        iPeak = bulge.i0 + k
      }
    })
    // thigh's sideways angle (frontal plane): outward from vertical, in degrees
    const abd = (i: number) => {
      const th = sub(F[i].world[l.knee], F[i].world[l.hip])
      const s = out * dot(th, leftAxis(F[i].world))
      return (Math.atan2(s, Math.max(1e-6, th[1])) * 180) / Math.PI
    }
    const iMid = ph.i0 + Math.round(0.5 * (ph.i1 - ph.i0))
    const base = (abd(ph.i0) + abd(ph.i1)) / 2
    let kneePeak = -Infinity
    for (let i = ph.i0; i <= ph.i1; i++) kneePeak = Math.max(kneePeak, knee[ph.side][i])
    return { phase: ph, arc, tPeak: F[iPeak].t, abduction: abd(iMid) - base, kneePeak }
  })
}

const sideName = (s: Side, prosthetic?: Side | null) => (s === prosthetic ? `prosthetic (${s})` : `${s}`)

export function detectDeviations(rec: Recording, gait: GaitResult, opts: DeviationOptions = {}): DeviationResult {
  const { stance, swing } = phases(rec, gait)
  const st = measureStances(rec, stance)
  const sw = measureSwings(rec, swing)
  const items: Deviation[] = []
  const stats: DeviationStats[] = []
  const typicalPeak = {
    left: median(st.filter((m) => m.phase.side === 'left').map((m) => m.peak)),
    right: median(st.filter((m) => m.phase.side === 'right').map((m) => m.peak)),
  }
  const typicalArc = {
    left: median(sw.filter((m) => m.phase.side === 'left').map((m) => m.arc)),
    right: median(sw.filter((m) => m.phase.side === 'right').map((m) => m.arc)),
  }
  const typicalSink = median(st.map((m) => m.sink))

  for (const side of ['left', 'right'] as const) {
    const prosthetic = opts.prosthetic === side
    const stiffKnee = prosthetic && !!opts.aboveKnee
    const sound = !!opts.prosthetic && !prosthetic
    const limit = stiffKnee ? BUCKLE_PROSTHETIC_DEG : sound ? BUCKLE_SOUND_DEG : BUCKLE_NATURAL_DEG
    const mine = st.filter((m) => m.phase.side === side)
    const pct = (v: number[], p: number) => {
      const x = v.slice().sort((a, b) => a - b)
      return x.length >= OWN_MIN_STEPS ? x[Math.floor(p * (x.length - 1))] : -Infinity
    }
    const ownPeak = pct(mine.map((m) => m.peak), 0.35)
    const ownMid = pct(mine.map((m) => m.mid), 0.35)
    let flagged = 0
    for (const m of mine) {
      const rise = m.peak - m.atStrike
      const vsOther = Number.isFinite(typicalPeak[other(side)]) ? m.peak - typicalPeak[other(side)] : Infinity
      // bent past the norm, the bend came on under load, and (when we can tell) more than the
      // other leg does; or still bent at midstance, not straightening as a loaded knee should
      const pastNorm = m.peak > limit && rise > BUCKLE_MIN_RISE && vsOther > BUCKLE_VS_OTHER && m.peak - ownPeak > BUCKLE_VS_OWN_PEAK
      const noRecovery = m.mid > limit && m.mid > m.peak - 4 && rise > BUCKLE_MIN_RISE && m.mid - ownMid > BUCKLE_VS_OWN_MID
      const deep = m.peak > limit + BUCKLE_DEEP_EXTRA && m.peak - ownPeak > BUCKLE_DEEP_EXTRA && m.phase.t1 <= gait.end - BUCKLE_DEEP_AFTER_S
      if (!deep && ((!pastNorm && !noRecovery) || m.atStrike > BUCKLE_MAX_AT_STRIKE)) continue
      flagged++
      const marked = m.peak > Math.max(limit, ownPeak) + BUCKLE_MARKED_EXTRA || m.sink > Math.max(0.04, 2 * typicalSink)
      items.push({
        kind: 'kneeBuckle',
        side,
        t0: m.phase.t0,
        t1: m.phase.t1,
        tPeak: m.tPeak,
        severity: marked ? 'marked' : 'mild',
        value: Math.round(m.peak),
        unit: '°',
        summary: `${sideName(side, opts.prosthetic)} knee gave way under load: bent to ${Math.round(m.peak)}° after heel strike${
          noRecovery ? ', still bent at midstance' : ''
        }${m.sink > 0.02 ? `, hips dropped ${Math.round(m.sink * 100)} cm` : ''}`,
        norm: stiffKnee
          ? 'An above-knee prosthesis should stay nearly straight (< ~10°) while you stand on it'
          : 'A natural knee bends 10–20° just after heel strike, then straightens by midstance',
        detail: { atStrike: Math.round(m.atStrike), peak: Math.round(m.peak), midstance: Math.round(m.mid), sinkCm: Math.round(m.sink * 100) },
      })
    }
    stats.push({ side, kind: 'kneeBuckle', checked: mine.length, flagged, typical: Math.round(typicalPeak[side]) })

    const swings = sw.filter((m) => m.phase.side === side)
    let swFlagged = 0
    for (const m of swings) {
      const vsOther = Number.isFinite(typicalArc[other(side)]) ? m.arc - typicalArc[other(side)] : Infinity
      const arcOut = m.arc > ARC_MILD && vsOther > ARC_VS_OTHER
      const thighOut = m.abduction > ABD_MILD && m.arc > ARC_MILD * 0.75
      if (!arcOut && !thighOut) continue
      swFlagged++
      items.push({
        kind: 'circumduction',
        side,
        t0: m.phase.t0,
        t1: m.phase.t1,
        tPeak: m.tPeak,
        severity: m.arc > ARC_MARKED ? 'marked' : 'mild',
        value: Math.round(m.arc * 100),
        unit: 'cm',
        summary: `${sideName(side, opts.prosthetic)} leg swung out ${Math.round(m.arc * 100)} cm to the side${
          m.abduction > ABD_MILD ? `, thigh ${Math.round(m.abduction)}° out at midswing` : ''
        }${m.kneePeak < 45 ? `, knee only bent ${Math.round(m.kneePeak)}° (needs ~60° to clear the floor)` : ''}`,
        norm: 'The swinging foot travels nearly straight forward (within ~2–3 cm), clearing the floor by bending the knee ~60°',
        detail: { arcCm: Math.round(m.arc * 100), thighOutDeg: Math.round(m.abduction), swingKneeDeg: Math.round(m.kneePeak) },
      })
    }
    stats.push({ side, kind: 'circumduction', checked: swings.length, flagged: swFlagged, typical: Math.round(typicalArc[side] * 100) })
  }
  items.sort((a, b) => a.t0 - b.t0)
  return { items, stats }
}
