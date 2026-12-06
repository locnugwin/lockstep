import type { Lm, RawFrame } from '../pose/cleanup';
import type { Point, Recording } from '../pose/landmarks';
import type { Buckle, SwingOut } from './buckles';
import { analyzeGait } from './gait';
import { words } from './liveDebrief';

/**
 * The coach during the timed capture on /live. Everything here runs in the browser with no
 * model in the loop: lines are written ahead of time, and safety comes from the same gait
 * analysis the debrief uses, run on the last few seconds.
 */

/** how long the walk lasts unless the developer settings say otherwise */
export const CAPTURE_SECONDS = 30;
export const COUNTDOWN_SECONDS = 3;

// ---------- how long the walk is ----------

const WALK_KEY = 'lockstep.walkSeconds';
const walkListeners = new Set<() => void>();
let walkSeconds: number | null = null;

const validSeconds = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? v : CAPTURE_SECONDS);

/** The length of the walk in seconds: set in the developer settings on /live, kept in this browser. */
export function getWalkSeconds(): number {
  if (walkSeconds === null) {
    try {
      walkSeconds = validSeconds(JSON.parse(localStorage.getItem(WALK_KEY) ?? 'null'));
    } catch {
      walkSeconds = CAPTURE_SECONDS;
    }
  }
  return walkSeconds;
}

/** Applies to the next walk; one already under way keeps the length it started with. */
export function setWalkSeconds(seconds: number) {
  walkSeconds = validSeconds(seconds);
  try {
    localStorage.setItem(WALK_KEY, JSON.stringify(walkSeconds));
  } catch {
    // storage unavailable (private window): the setting still applies until reload
  }
  for (const fn of walkListeners) fn();
}

/** for useSyncExternalStore */
export function onWalkSeconds(fn: () => void) {
  walkListeners.add(fn);
  return () => void walkListeners.delete(fn);
}

// ---------- getting in position ----------

export interface PositionCheck {
  ok: boolean;
  /** what to fix first, said the way the coach would say it */
  advice: string | null;
  checks: { label: string; ok: boolean }[];
}

const vis = (p: Lm | undefined, min = 0.45) => !!p && p.visibility >= min;

/** Is the whole person in view, from head to feet, at a usable size? (image landmarks) */
export function checkPosition(img: Lm[] | null): PositionCheck {
  if (!img) {
    return { ok: false, advice: 'Step into view of the camera.', checks: [{ label: 'In view', ok: false }, { label: 'Head to feet', ok: false }, { label: 'Distance', ok: false }] };
  }
  const head = img[0];
  const ankles = [img[27], img[28]];
  const feetIn = ankles.every((a) => vis(a) && a.y < 0.97);
  const headIn = vis(head, 0.3) && head.y > 0.02;
  const top = head.y;
  const bottom = Math.max(ankles[0].y, ankles[1].y);
  const height = bottom - top;
  const tooClose = height > 0.9 || !feetIn;
  const tooFar = height < 0.35;
  const checks = [
    { label: 'In view', ok: true },
    { label: 'Head to feet', ok: feetIn && headIn },
    { label: 'Distance', ok: !tooClose && !tooFar },
  ];
  let advice: string | null = null;
  if (!feetIn) advice = 'Step back a little so I can see your feet.';
  else if (!headIn) advice = 'Step back a little so I can see all of you.';
  else if (tooClose) advice = 'Take a step or two back from the camera.';
  else if (tooFar) advice = 'Come a little closer to the camera.';
  return { ok: !advice, advice, checks };
}

// ---------- what the coach says ----------

export const lines = {
  hello: (name: string) => `Hi ${name}! Turn on your camera and stand where it can see you from head to toe.`,
  /** said when Melissa is tapped: who she is, then what to do */
  intro: (name: string, seconds = CAPTURE_SECONDS) => [
    `Hi ${name}! I'm Melissa, your walking coach. We're going to take a ${words(seconds)} second walk together.`,
    "Step back until I can see all of you in the cameras, head to toe. When you're in frame and ready, give me a big thumbs up.",
  ],
  ready: "Perfect, I can see all of you. Give me a thumbs up when you're ready to walk.",
  /** now and then while waiting for the thumbs up (the person is in frame) */
  reminders: [
    "Whenever you're ready, give me a big thumbs up.",
    "Take your time. A thumbs up when you're settled, and we'll start.",
    "I can see you nicely. Thumbs up when you're ready to walk.",
    "No rush at all. Hold a thumbs up up high when you want to begin.",
  ],
  /** now and then while waiting, when no one is in view */
  comeIn: [
    "Step into view of the cameras so I can see all of you, then give me a thumbs up.",
    "I can't quite see you yet. Come into frame, head to toe, and give me a thumbs up when you're ready.",
  ],
  notThumbsUp: "I see your hand. Make it a thumbs up when you're ready.",
  confirmed: 'Got it! Starting in three, two, one.',
  /** on /live, after the thumbs up: she walks a set of parallel bars to show what is wanted */
  demo: "Got it! Here's the idea. Walk to the end, turn around, and come back, just like this. Nice and easy, at your own pace.",
  /** then the 3-2-1 */
  yourTurn: 'Your turn!',
  /** said one a second, each with its number on the screen */
  count: ['Three.', 'Two.', 'One.'],
  go: 'Go ahead and walk, nice and natural, at your usual pace. Turn around whenever you need to.',
  /** the start of the walk on /live (the demo has already explained it) */
  off: 'Off you go! Nice and natural, and turn around whenever you need to.',
  /**
   * Said at these seconds into a capture of `seconds`: spread over the walk as they are over
   * thirty seconds, with the last one three seconds from the end. A walk too short to fit
   * them all drops the ones that would crowd the start or each other.
   */
  during: (seconds = CAPTURE_SECONDS) => {
    const k = seconds / CAPTURE_SECONDS;
    const all = [
      { at: Math.round(9 * k), text: 'Looking good. Keep that steady rhythm.' },
      { at: Math.round(16 * k), text: "Halfway there. You're doing great." },
      { at: Math.round(23 * k), text: 'Nice and tall through your chest.' },
      { at: seconds - 3, text: 'Last few steps.' },
    ];
    const kept: typeof all = [];
    for (const d of all) if (d.at >= 3 && d.at - (kept[kept.length - 1]?.at ?? -99) >= 4) kept.push(d);
    return kept;
  },
  done: (name: string) => `And stop. Great work, ${name}! Give me a moment to look at that walk.`,
  /** the end of the walk on /live: short, the replay comes up while she says it */
  wrap: (name: string) => `And stop! Lovely work, ${name}. Let's look at it together.`,
  again: "Ready when you are. Give me a thumbs up and we'll go again.",
  /** a knee buckling: said in turn, a different one each time */
  giveWay: [
    'Whoa, careful! Are you okay? Take a second to get steady before you keep going.',
    'Easy there! That knee gave a little. Steady yourself, then carry on when you feel ready.',
    "Careful, that knee buckled again. Slow it down, there's no rush.",
    'Whoa! Take your time. Let that leg settle under you before the next step.',
  ],
  /** a leg swung out to the side: coaching, not worry (said in turn, a different one each time) */
  swingOut: [
    'I saw that leg swing out to the side. Try to bring it straight through.',
    'That one swung wide. Keep the foot travelling straight ahead.',
    'Swinging out again. Think knee forward, foot straight under you.',
    'And again, that leg went wide. Bend the knee a little more as it comes through.',
  ],
  /** a stumble: said in turn, a different one each time */
  stumble: [
    'Careful there! Steady yourself first. There is no rush.',
    'Whoa, steady! Get your balance back, then keep going.',
    'Easy! Find your footing first. Nice and slow.',
    "Careful! Take a breath and steady yourself. I'm watching.",
  ],
  lost: "I've lost sight of you. Step back into view when you can.",
  fall: "Are you okay? Stay where you are and take your time. I've stopped the recording.",
  stopped: "No problem, I've stopped. We can try again whenever you're ready.",
};

// ---------- safety during the capture ----------

export type SafetyEvent =
  | { kind: 'give-way'; t: number; side: 'left' | 'right'; extraDeg: number }
  | { kind: 'swing-out'; t: number; side: 'left' | 'right'; cm: number }
  | { kind: 'stumble'; t: number; trunkDeg: number }
  | { kind: 'fall'; t: number }
  | { kind: 'lost'; t: number };

/** seconds of walking re-analysed each check (enough stances for each leg's usual knee curve) */
const WINDOW_S = 12;
const LOST_AFTER_S = 2.5;
/** frames each side in the smoothing average */
const SMOOTH = 2;
/** torso this far from upright (shoulders vs hips, in the image) for this long: on the floor */
const FALL_TORSO_DEG = 60;
const FALL_HOLD_S = 0.6;

function torsoTiltDeg(img: Lm[]): number | null {
  const [ls, rs, lh, rh] = [img[11], img[12], img[23], img[24]];
  if (![ls, rs, lh, rh].every((p) => vis(p, 0.4))) return null;
  const dx = (ls.x + rs.x - lh.x - rh.x) / 2;
  const dy = (ls.y + rs.y - lh.y - rh.y) / 2;
  return (Math.atan2(Math.abs(dx), -dy) * 180) / Math.PI;
}

/**
 * Feed it every tracked frame during the capture; `check()` (about once a second) returns
 * safety events not reported before (falls, stumbles, losing the walker). Knee buckles and
 * swing-outs need the walk so far built from both cameras, which is done off the page
 * (useLiveCams checkForm): `buckleEvents()` / `swingOutEvents()` turn what that finds into
 * events, each reported once.
 */
export class SafetyWatch {
  private frames: RawFrame[] = [];
  private reported = new Set<string>();
  private lastSeen = 0;
  private lostSaid = false;
  private tiltedSince: number | null = null;

  add(f: RawFrame) {
    this.frames.push(f);
    if (f.img && f.world) {
      this.lastSeen = f.t;
      this.lostSaid = false;
      const tilt = torsoTiltDeg(f.img);
      this.tiltedSince = tilt !== null && tilt > FALL_TORSO_DEG ? (this.tiltedSince ?? f.t) : null;
    }
  }

  check(now: number): SafetyEvent[] {
    const out: SafetyEvent[] = [];
    if (this.tiltedSince !== null && this.lastSeen - this.tiltedSince >= FALL_HOLD_S && this.once(`fall`)) out.push({ kind: 'fall', t: this.tiltedSince });
    if (now - this.lastSeen > LOST_AFTER_S && now > LOST_AFTER_S && !this.lostSaid) {
      this.lostSaid = true;
      out.push({ kind: 'lost', t: now });
    }
    const rec = this.window(now);
    if (rec) {
      const g = analyzeGait(rec, { form: false });
      for (const s of g.stumbles) if (this.once(`st:${s.t.toFixed(1)}`, s.t)) out.push({ kind: 'stumble', t: s.t, trunkDeg: s.trunkDeg });
    }
    return out;
  }

  /** knee buckles found in the walk so far -> events for the ones not reported before */
  buckleEvents(buckles: Buckle[]): SafetyEvent[] {
    const out: SafetyEvent[] = [];
    for (const b of buckles)
      if (this.once(`gw:${b.side}:${b.t.toFixed(1)}`, b.t)) out.push({ kind: 'give-way', t: b.t, side: b.side, extraDeg: b.extraDeg });
    return out;
  }

  /** the swing-outs the last check found, waiting to be seen again */
  private swingsSeen: SwingOut[] = [];

  /**
   * swing-outs found in the walk so far -> events for the ones not reported before. One counts
   * once two checks in a row have found it: a single check on the walk so far (most of all
   * early on, with few steps to judge against) sometimes sees one in a normal step.
   */
  swingOutEvents(swingOuts: SwingOut[]): SafetyEvent[] {
    const out: SafetyEvent[] = [];
    const before = this.swingsSeen;
    this.swingsSeen = swingOuts;
    for (const o of swingOuts.filter((x) => before.some((b) => b.side === x.side && Math.abs(b.t - x.t) < 0.4)))
      if (this.once(`so${o.side[0]}:${o.t.toFixed(1)}`, o.t)) out.push({ kind: 'swing-out', t: o.t, side: o.side, cm: Math.round(o.cm) });
    return out;
  }

  private window(now: number): Recording | null {
    const recent = this.frames.filter((f) => f.t >= now - WINDOW_S && f.world);
    if (recent.length < 60) return null;
    // a short centred average: live landmarks jitter more than the cleaned-up clip the debrief uses
    const frames = recent.map((f, i) => {
      const near = recent.slice(Math.max(0, i - SMOOTH), i + SMOOTH + 1);
      const world = f.world!.map((p, j) => {
        const avg = (k: 'x' | 'y' | 'z') => near.reduce((a, g) => a + g.world![j][k], 0) / near.length;
        return [avg('x'), avg('y'), avg('z'), p.visibility] as Point;
      });
      return { t: f.t, world };
    });
    return { frames, duration: frames[frames.length - 1].t - frames[0].t, createdAt: 0 };
  }

  /** true the first time an event is seen (and not near one already reported) */
  private once(key: string, t?: number): boolean {
    if (this.reported.has(key)) return false;
    if (t !== undefined) {
      for (const k of this.reported) {
        const kt = Number(k.split(':').pop());
        if (k.startsWith(key.split(':')[0]) && Math.abs(kt - t) < 1.5) return false;
      }
    }
    this.reported.add(key);
    return true;
  }
}
