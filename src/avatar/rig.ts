/**
 * Animates Melissa, the coach avatar. Nothing is a baked animation: every frame the rig works
 * out a pose (from where she is going, what she is acting out, what she points at, or her own
 * idle whims) and springs her SVG parts toward it, so she can be driven from code.
 *
 * `MelissaRig` is the roaming coach of /live (src/live/Melissa.tsx): she lives on a layer over
 * the whole page, gets about by pogo hops, and can leap between zones, point at things, act
 * out exercises and tow a panel in. Given another avatar's shape and animator
 * (src/avatar/characters) it moves that drawing instead, with all of the same: a soft body
 * squashes where her pylon telescopes, one on legs walks and bends its knees, a floater glides.
 * `AvatarRig` below it is the older, boxed-in rig that src/components/CoachAvatar.tsx and the
 * avatar picker's portraits still use.
 *
 * She is drawn in her own units with the ground at y = 90 and x = 0 down her middle. Parts
 * are found by `data-av`.
 *
 * Every `AvatarRig` avatar has a shadow and the nested jump > tilt > squash groups. Hands, a
 * face, eyes and a mouth are driven when they are there. Whatever else a character has (a tail,
 * a cap, a jaw, a propeller) is its own business: its animator is handed a RigFrame each frame,
 * moves those parts itself, and can pose the body and hands in return. `act` starts one of a
 * character's own named moves, which its animator plays out (src/avatar/characters).
 */

import type { MelissaMove, PagePoint, PageRect } from '@/live/types';

type Side = 'l' | 'r';

const GROUND = 90;
const SIDES: Side[] = ['l', 'r'];
const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
/** pulls her back down, in avatar units per second squared */
const GRAVITY = 1700;

export const now = () => performance.now() / 1000;
const ease = (rate: number, dt: number) => 1 - Math.exp(-dt * rate);
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const mix = (a: number, b: number, u: number) => a + (b - a) * u;
const smooth = (u: number) => {
  const v = clamp(u, 0, 1);
  return v * v * (3 - 2 * v);
};
/** 0 → 1 → 0: rises over [a, b], stays up until c, falls by d */
const hill = (u: number, a: number, b: number, c: number, d: number) => (u < b ? smooth((u - a) / (b - a)) : u > c ? 1 - smooth((u - c) / (d - c)) : 1);
const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
const sign = (v: number) => (v < 0 ? -1 : 1);

// ------------------------------------------------------------------ Melissa on the loose

/** everything about her posture that is a single number; `tp` is where it is headed, `cp` where it is */
type Pose = {
  /** pylon length change: negative crouches (the pogo spring), positive stands tall */
  ext: number;
  /** socket squash: positive is flatter and wider */
  squash: number;
  /** degrees, the whole body about the foot */
  tilt: number;
  /** degrees, everything above the ankle while the shoe stays flat */
  lean: number;
  /** degrees the shoe's heel lifts, pivoting on the toe (the body rides up with the ankle) */
  heel: number;
  /** degrees the toe droops in the air */
  toe: number;
  /** degrees of tumble about her middle */
  spin: number;
  /** height off the ground */
  air: number;
  /** on-the-spot shifts while acting something out: sideways, and the level of the ground under her */
  ox: number;
  oy: number;
  lookX: number;
  lookY: number;
  happy: number;
  squint: number;
  shadowX: number;
  shadowY: number;
  /** how visible the step she hops onto is */
  step: number;
};

const pose = (): Pose => ({ ext: 0, squash: 0, tilt: 0, lean: 0, heel: 0, toe: 0, spin: 0, air: 0, ox: 0, oy: 0, lookX: 0, lookY: 0, happy: 0, squint: 0, shadowX: 0, shadowY: 0, step: 0 });

type HandState = {
  /** null for an avatar with no hands (the skull) */
  el: SVGGElement | null;
  finger: SVGGraphicsElement | null;
  /** the turn one of the avatar's own moves gives it, degrees */
  rot: number;
  /** where it is in the units of the group it is drawn in (the same as x, y for Melissa) */
  lx: number;
  ly: number;
  sign: number;
  // where it is now, in her units
  x: number;
  y: number;
  /** how far the finger is out, 0–1 */
  p: number;
  ang: number;
  g: number;
  // this frame's orders: a spot relative to her chest, or something to reach for
  tx: number;
  ty: number;
  free: boolean;
  aim: boolean;
  ax: number;
  ay: number;
  point: number;
  reach: number;
  stop: number;
  grip: number;
};

type Move = MelissaMove | 'wiggle' | 'dust' | 'look' | 'tiptoe';
type Act = 'none' | 'move' | 'own' | 'goto' | 'leap' | 'tow' | 'bars' | 'stomp';

/** how long each move takes when not told otherwise (seconds), and how many times it repeats */
const MOVES: Record<Move, [number, number]> = {
  squat: [3.9, 3],
  balance: [3.8, 1],
  'heel-raise': [3.9, 3],
  'side-step': [3.8, 1],
  march: [3.6, 6],
  'weight-shift': [4, 2],
  stretch: [4.2, 1],
  'step-up': [4.2, 2],
  cheer: [1.7, 3],
  wave: [1.6, 1],
  nod: [1.1, 2],
  think: [2.6, 1],
  peek: [2.2, 1],
  wiggle: [0.9, 1],
  dust: [0.95, 1],
  look: [1.6, 1],
  tiptoe: [1.5, 1],
};

/** what she gets up to on her own, and how often */
type IdleKind = Move | 'wander' | 'bounce' | `own:${string}`;
const IDLE: [IdleKind, number][] = [
  ['wander', 5],
  ['bounce', 1.6],
  ['look', 2.4],
  ['wiggle', 1.4],
  ['weight-shift', 1.4],
  ['wave', 1],
  ['peek', 1.1],
  ['stretch', 0.9],
  ['tiptoe', 1],
  ['think', 0.5],
];
/** the quiet ones, for while she talks or when motion should be kept down */
const IDLE_CALM: [IdleKind, number][] = [
  ['look', 3],
  ['weight-shift', 1.5],
  ['nod', 0.8],
  ['tiptoe', 0.6],
];

const SIDE_STEPS = [0, -1, 1, -1, 0];
/** resting hand, relative to her chest */
const REST_X = 88;
const REST_Y = 6;
const CHEST_Y = -65;
const SHADOW = 66;
/** the step she hops onto: how far ahead it is, and how high */
const STEP_X = 98;
const STEP_H = 30;
/** how far from her middle the pulling hand holds on, and how far below it her foot is */
const TOW_X = 100;
const TOW_Y = 138;
/**
 * The parallel bars, drawn in a three-quarter view (see Melissa.tsx): the far rail sits up the
 * screen and a touch smaller, the near rail down the screen and a touch bigger, and she walks
 * the floor line between them. Each rail's floor line (in her units from the walkway), its
 * scale, and how high the rails are.
 */
export const BAR_FAR_Y = -26;
export const BAR_FAR_K = 0.93;
export const BAR_NEAR_Y = 22;
export const BAR_NEAR_K = 1.03;
export const BAR_RAIL = 128;
/** the far side sits this much to the right of the near side, in all (the slant of the view) */
export const BAR_SLANT = 16;
/** how far in from a rail's end its posts stand */
export const BAR_POST = 18;
/** she walks between two spots this far in from the rail ends: just inside the posts, and clear of the zone's edge */
const BAR_MOUTH = 40;

export class MelissaRig {
  /** the spot on the page under her foot */
  x: number;
  y: number;
  scale: number;
  /** true while real speech audio plays; `level` (0–1) is its loudness, set every frame */
  speaking = false;
  level = 0;
  /** move the mouth without audio (a muted or unplayable line) */
  miming = false;
  /** keep travel and idling low-key (prefers-reduced-motion) */
  reduced = false;
  /** just above her head, smoothed: where the caption sits */
  capX: number;
  capY: number;
  /**
   * While she points: which side of the target she stands on (-1 left, 1 right, 0 not pointing),
   * the target, and the x her caption should keep to her side of so it does not cover it.
   */
  shy = 0;
  shyX = 0;
  shyY = 0;
  shyEdge = 0;

  private t = 0;
  private vw: number;
  private vh: number;
  private resizedAt = -9;
  // her zone, and inside it: where she can stand, and the floor she wanders on
  private zx = 0;
  private zy = 0;
  private zw = 0;
  private zh = 0;
  private base = 1;
  private ax0 = 0;
  private ax1 = 0;
  private ay0 = 0;
  private ay1 = 0;
  private fy0 = 0;

  // travel: hop by hop toward dest
  private destX: number;
  private destY: number;
  private hop = 0;
  private hopT = 0;
  private hopAir = 0;
  private hopH = 0;
  private hopK = 0;
  private hopDir = 0;
  private hx0 = 0;
  private hy0 = 0;
  private hx1 = 0;
  private hy1 = 0;
  private bounces = 0;
  private stride = 92;
  private rolling = false;
  private heavy = false;
  private face = 1;
  private flip = 1;

  private readonly tp = pose();
  private readonly cp = pose();
  private vExt = 0;
  private vTilt = 0;
  private vSquash = 0;
  private vFall = 0;
  private falling = false;
  private lagged = 0;
  private lv = 0;
  private lookOn = false;
  private chestX = 0;
  private chestY = CHEST_Y;
  private happyUntil = 0;
  private blinkAt = 1 + Math.random() * 3;
  private gazeAt = 0;
  private gazeX = 4;
  private gazeY = -1;
  private pointerX = 0;
  private pointerY = 0;
  private pointerAt = -99;
  private greeted = -99;

  // what she is doing
  private doing: Act = 'none';
  private actT = 0;
  private actDur = 0;
  private actMove: Move = 'wave';
  private actReps = 1;
  private actIdle = false;
  private actVar = 0;
  private done: (() => void) | null = null;
  private dir = 1;
  private roomL = 0;
  private roomR = 0;
  private stepAt = 0;

  private idle = true;
  private idleAt = 0.7;
  private idleGap = 1;
  private idleLast: IdleKind = 'look';
  private readonly idleKinds: [IdleKind, number][];

  private pointFn: (() => PagePoint | null) | null = null;
  private ptX = 0;
  private ptY = 0;
  private ptSeen = false;
  private ptSide = 0;
  private ptSettled = false;
  private ptHand = 1;
  // the box of the thing the target is on (the replayed legs): she keeps off it
  private avoidFn: (() => PageRect | null) | null = null;
  private avOn = false;
  private fleeing = false;
  private avX0 = 0;
  private avX1 = 0;
  private avY0 = 0;
  private avY1 = 0;

  // the leap between zones
  private lx0 = 0;
  private ly0 = 0;
  private lx1 = 0;
  private ly1 = 0;
  private ls0 = 1;
  private ls1 = 1;
  private leapAir = 1;
  private leapApex = 0;
  private leapDir = 1;
  private leapSpin = true;
  private leapStage = 0;

  // towing
  private towFn: ((hand: PagePoint) => void) | null = null;
  private towFromX = 0;
  private towFromY = 0;
  private towToX = 0;
  private towToY = 0;
  private towDir = 1;
  private towStage = 0;
  private towSlipX = 0;
  private towSlipY = 0;
  private towTotal = 1;
  private readonly towAt: PagePoint = { x: 0, y: 0 };

  // the parallel bars: where they stand, and her walk through them
  private barX = 0;
  private barY = 0;
  private barS = 1;
  private barL = 300;
  private barDir = 1;
  private barFrom = 0;
  private barSteps = 5;
  private barStride = 50;
  private barBeat = 0.36;
  private barPace = 1;
  private barStage = 0;
  // and how far up they are: shown or not, the posts' height, the rails' drop, the whole thing's fade
  private barsOn = false;
  private barsQuick = false;
  private barsDrawn = false;
  private barPop = 0;
  private barPost = 0;
  private vBarPost = 0;
  private barDrop = -50;
  private vBarDrop = 0;
  private barRailIn = 0;
  private barFade = 0;
  private handBack = false;

  // jumping on something: the thing, where she is in the gag, and the two ballistic hops (on and off)
  private stompFn: (() => PageRect | null) | null = null;
  private stompLand: ((n: number) => void) | null = null;
  private stompN = 3;
  private stompStage = 0;
  private stompCount = 0;
  private stompDown = false;
  private stompDone = false;
  private stompFloor = 0;
  private stompX0 = 0;
  private stompY0 = 0;
  private stompX1 = 0;
  private stompTop0 = 0;
  private stompG = 0;
  private stompV = 0;
  private stompT = 1;
  private shadowDim = 1;

  // another avatar than Melissa herself: how its body is held, what moves its own parts, and its own moves
  private readonly shape: RigShape | null;
  private readonly animate: Animator | null;
  private readonly own: { id: string; ms: number }[];
  private bp: BodyPose = {};
  private ownName = '';
  // getting about on legs or in the air rather than by hops
  private going = 0;
  private goDir = 0;
  private phase = 0;
  private hover = 0;
  private lastUp = 0;
  private vy = 0;

  private readonly parts: {
    root: SVGGElement;
    air: SVGGElement;
    spin: SVGGElement;
    tilt: SVGGElement;
    shoe: SVGGElement | null;
    upper: SVGGElement;
    pylon: SVGRectElement | null;
    top: SVGGElement;
    squash: SVGGElement;
    face: SVGGElement | null;
    shadow: SVGEllipseElement;
    step: SVGGElement;
    eyes: SVGGElement[];
    eyeAt: [number, number][];
    smile: SVGElement | null;
    open: SVGEllipseElement | null;
    /** hands that are behind her body for now (the one on the far rail) are drawn in here */
    back: SVGGElement;
    barsFar: SVGGElement;
    barsNear: SVGGElement;
    barShadow: SVGEllipseElement;
    barPosts: SVGGElement[];
    barRails: SVGGElement[];
    barSpans: SVGRectElement[];
    barEnds: SVGGElement[];
    barGrip: SVGElement;
  };
  private readonly hands: Record<Side, HandState>;

  /**
   * `layer` is the SVG that holds her (in page pixels); she starts in the middle of the zone's floor.
   * `body` is given for any avatar but Melissa herself (src/avatar/characters): the same rig then
   * moves that drawing, and the avatar's animator moves whatever else it has.
   */
  constructor(
    layer: SVGSVGElement,
    zone: PageRect,
    viewport: { w: number; h: number },
    body?: { shape: RigShape; animate?: (root: SVGGElement) => Animator; moves?: { id: string; ms: number }[] },
  ) {
    const opt = <T extends Element>(name: string) => layer.querySelector<T>(`[data-av="${name}"]`);
    const q = <T extends Element>(name: string) => {
      const el = opt<T>(name);
      if (!el) throw new Error(`The avatar is missing its ${name} part`);
      return el;
    };
    const shape = (this.shape = body?.shape ?? null);
    this.own = body?.moves ?? [];
    this.idleKinds = [...IDLE, ...this.own.map((m): [IdleKind, number] => [`own:${m.id}`, 1.5])];
    const eyes = [...layer.querySelectorAll<SVGGElement>('[data-av="eye"]')];
    this.parts = {
      root: q('root'),
      air: q('air'),
      spin: q('spin'),
      tilt: q('tilt'),
      shoe: shape ? null : q('shoe'),
      upper: q('upper'),
      pylon: shape ? null : q('pylon'),
      top: q('top'),
      squash: q('squash'),
      face: opt('face'),
      shadow: q('shadow'),
      step: q('step'),
      eyes,
      eyeAt: eyes.map((eye) => {
        const [x, y] = (eye.dataset.o ?? '0,0').split(',');
        return [Number(x), Number(y)];
      }),
      smile: opt('smile'),
      open: opt('open'),
      back: q('back'),
      barsFar: q('bars-far'),
      barsNear: q('bars-near'),
      barShadow: q('bar-shadow'),
      barPosts: [...layer.querySelectorAll<SVGGElement>('[data-av="bar-post"]')],
      barRails: [...layer.querySelectorAll<SVGGElement>('[data-av="bar-rail"]')],
      barSpans: [...layer.querySelectorAll<SVGRectElement>('[data-bar-span]')],
      barEnds: [...layer.querySelectorAll<SVGGElement>('[data-bar-end]')],
      barGrip: q('bar-grip'),
    };
    const hand = (side: Side): HandState => {
      const s = side === 'l' ? -1 : 1;
      return {
        el: shape ? opt(`hand-${side}`) : q(`hand-${side}`),
        finger: shape ? opt(`finger-${side}`) : q(`finger-${side}`),
        rot: 0,
        lx: 0,
        ly: 0,
        sign: s,
        x: shape ? shape.hands[side][0] : s * REST_X,
        y: shape ? shape.hands[side][1] : CHEST_Y + REST_Y,
        p: 0,
        ang: 0,
        g: 0,
        tx: 0,
        ty: 0,
        free: true,
        aim: false,
        ax: 0,
        ay: 0,
        point: 0,
        reach: 112,
        stop: 34,
        grip: 0,
      };
    };
    this.hands = { l: hand('l'), r: hand('r') };
    this.vw = viewport.w;
    this.vh = viewport.h;
    this.fit(zone);
    this.x = this.destX = (this.ax0 + this.ax1) / 2;
    this.y = this.destY = (this.fy0 + this.ay1) / 2;
    this.scale = this.base * this.depth(this.y);
    this.capX = this.x;
    this.capY = this.y - 240 * this.scale;
    if (shape) this.chestY = shape.shoulderY;
    this.animate = body?.animate?.(this.parts.root) ?? null;
  }

  /** how this avatar gets about: Melissa and most others hop */
  private get gait() {
    return this.shape?.gait ?? 'hop';
  }

  // ---------------------------------------------------------------- commands

  /** the page was resized */
  viewport(w: number, h: number) {
    this.vw = w;
    this.vh = h;
    this.resizedAt = this.t;
  }

  /**
   * Give her a new zone. 'quiet' just keeps her inside it (a resize), 'walk' pogos her over,
   * 'leap' is one big jump; the last two resolve when she has landed in it.
   */
  zone(zone: PageRect, how: 'quiet' | 'walk' | 'leap'): Promise<void> {
    if (how === 'quiet') {
      // the bars would be left standing in the wrong place
      if (this.doing === 'bars') this.cancel();
      // keep her place in the zone as it moves or stretches under her
      const fx = (this.x - this.ax0) / Math.max(1, this.ax1 - this.ax0);
      const fy = (this.y - this.fy0) / Math.max(1, this.ay1 - this.fy0);
      this.fit(zone);
      if ((this.doing === 'none' || this.actIdle) && !this.pointFn) {
        const dx = mix(this.ax0, this.ax1, clamp(fx, 0, 1)) - this.x;
        const dy = mix(this.fy0, this.ay1, clamp(fy, 0, 1)) - this.y;
        if (this.t - this.resizedAt < 0.6 || Math.hypot(dx, dy) < 160) {
          // a resize: she goes with the page
          this.x += dx;
          this.y += dy;
          this.hx0 += dx;
          this.hx1 += dx;
          this.hy0 += dy;
          this.hy1 += dy;
          this.capX += dx;
          this.capY += dy;
        }
        // anything bigger she covers on foot
        this.destX += dx;
        this.destY += dy;
      }
      return Promise.resolve();
    }
    const started = this.begin(how === 'leap' ? 'leap' : 'goto');
    this.fit(zone);
    if (how === 'walk') {
      this.destX = clamp(this.x, this.ax0, this.ax1);
      this.destY = clamp(this.y, this.fy0, this.ay1);
      return started;
    }
    this.lx0 = this.x;
    this.ly0 = this.y;
    this.ls0 = this.scale;
    this.lx1 = (this.ax0 + this.ax1) / 2;
    this.ly1 = (this.fy0 + this.ay1) / 2;
    this.ls1 = this.base * this.depth(this.ly1);
    const far = Math.hypot(this.lx1 - this.lx0, this.ly1 - this.ly0);
    this.leapDir = Math.abs(this.lx1 - this.lx0) > 8 ? sign(this.lx1 - this.lx0) : this.face;
    this.face = this.leapDir;
    this.leapAir = this.reduced ? 0.55 : clamp(0.66 + far / 1500, 0.72, 1.25);
    // high, but not off the top of the page
    const headroom = Math.min(this.ly0, this.ly1) - 250 * Math.max(this.ls0, this.ls1) - 12;
    this.leapApex = this.reduced ? 40 : Math.max(60, Math.min(clamp(far * 0.34, 140, 310), headroom));
    this.leapSpin = !this.reduced && far > 160 && this.leapApex > 110;
    this.leapStage = 0;
    return started;
  }

  /** pogo over to a spot (where her foot should be), kept inside her zone */
  goTo(x: number, y = this.y): Promise<void> {
    const started = this.begin('goto');
    this.destX = clamp(x, this.ax0, this.ax1);
    this.destY = clamp(y, this.ay0, this.ay1);
    return started;
  }

  /** `avoid` gives the page box of the whole thing the target is on, for her to stand clear of */
  pointAt(target: (() => PagePoint | null) | null, avoid: (() => PageRect | null) | null = null) {
    if (target && (this.actIdle || this.doing === 'bars' || this.doing === 'stomp')) this.cancel();
    if (!target && this.pointFn) this.idleAt = this.t + 0.5;
    this.pointFn = target;
    this.avoidFn = target ? avoid : null;
    this.avOn = false;
    this.fleeing = false;
    this.ptSeen = false;
    this.ptSide = 0;
    this.ptSettled = false;
  }

  /** act something out on the spot: an exercise or gesture, or one of this avatar's own moves */
  perform(move: string, ms?: number): Promise<void> {
    const own = this.own.find((m) => m.id === move);
    if (!own && !(move in MOVES)) return Promise.resolve();
    const started = this.begin(own ? 'own' : 'move');
    if (own) this.playOwn(own.id, (ms ?? own.ms) / 1000, false);
    else this.play(move as Move, ms === undefined ? undefined : ms / 1000);
    return started;
  }

  /** one of the avatar's own moves, when it has nothing else to do (src/avatar/characters call this) */
  act(name: string, ms: number) {
    if (this.pointFn || (this.doing !== 'none' && !this.actIdle)) return;
    this.cancel();
    this.halt();
    this.playOwn(name, ms / 1000, true);
  }

  /** look pleased for a while */
  smile(ms = 1200) {
    this.happyUntil = Math.max(this.happyUntil, this.t + ms / 1000);
  }

  private playOwn(name: string, seconds: number, idle: boolean) {
    this.doing = 'own';
    this.actIdle = idle;
    this.ownName = name;
    this.actT = 0;
    this.actDur = Math.max(0.2, seconds);
  }

  /** see MelissaHandle.tow; `onMove` gets the same object every frame */
  tow(from: PagePoint, to: PagePoint, onMove: (hand: PagePoint) => void): Promise<void> {
    const started = this.begin('tow');
    this.towFn = onMove;
    this.towFromX = from.x;
    this.towFromY = from.y;
    this.towToX = to.x;
    this.towToY = to.y;
    const across = to.x - from.x;
    this.towDir = Math.abs(across) > 20 ? sign(across) : from.x > this.x ? -1 : 1;
    this.towStage = 0;
    this.towStance(from.x, from.y);
    return started;
  }

  /**
   * Show the walk: parallel bars pop up on the floor of her zone and she walks their length and
   * back, a hand on each rail. Resolves when the bars have folded away (or a newer order cuts in).
   */
  walkBars(ms?: number): Promise<void> {
    const started = this.begin('bars');
    // the walkway runs along the floor line she is already on, so she never has to cross a rail to get in
    const low = this.zy + this.zh - 42 * this.base;
    this.barY = clamp(this.y, Math.min(this.fy0, low), Math.max(this.fy0, low));
    const sc = (this.barS = this.base * this.depth(this.barY));
    this.barL = clamp(this.zw - 128, 190, 560) / sc;
    this.barX = this.zx + this.zw / 2;
    // in at the nearer end
    this.barDir = this.x <= this.barX ? 1 : -1;
    const walk = this.barL - 2 * BAR_MOUTH;
    this.barFrom = this.barX - (this.barDir * walk * sc) / 2;
    // small careful steps at an easy walking cadence
    this.barSteps = clamp(Math.round(walk / 46), 3, 7);
    this.barStride = walk / this.barSteps;
    this.barBeat = clamp(2.1 / this.barSteps, 0.3, 0.42);
    const usual = 0.9 + 0.35 + 2 * this.barSteps * this.barBeat + 0.38 + 0.8 + 0.4;
    this.barPace = ms === undefined ? 1 : clamp((ms / 1000 - 0.9) / (usual - 0.9), 0.4, 3);
    this.barStage = 0;
    this.destX = this.barFrom;
    this.destY = this.barY;

    // stand the bars up from nothing
    this.barsOn = true;
    this.barsQuick = false;
    this.barPop = 0;
    this.barPost = this.vBarPost = this.vBarDrop = this.barRailIn = 0;
    this.barDrop = -50;
    const half = this.barL / 2;
    for (const span of this.parts.barSpans) {
      span.setAttribute('x', String(-half));
      span.setAttribute('width', String(this.barL));
    }
    for (const end of this.parts.barEnds) {
      const side = Number(end.dataset.barEnd);
      // a rail end is drawn for the left and mirrored for the right; a board just sits under its posts
      end.setAttribute('transform', end.dataset.barAt === 'board' ? `translate(${side * (half - BAR_POST)} 0)` : `translate(${side * half} 0) scale(${-side} 1)`);
    }
    this.parts.barShadow.setAttribute('rx', String(half + 14));
    return started;
  }

  /**
   * Jump on something, Luxo-lamp style: pogo over beside it, one leap onto the middle of its
   * top, `bounces` weighty bounces (`onLand(n)` on the frame of each landing, n from 1), a
   * pleased pause, and a hop off to the side with more room. The box is read every frame, so
   * she rides it down as it is squashed. Resolves once she is off it.
   */
  stomp(target: () => PageRect | null, onLand: (n: number) => void, bounces = 3): Promise<void> {
    const started = this.begin('stomp');
    this.stompFn = target;
    this.stompLand = onLand;
    this.stompN = this.reduced ? 1 : clamp(Math.round(bounces), 1, 8);
    this.stompStage = 0;
    this.stompCount = 0;
    this.stompDone = false;
    // she comes at it from her own floor line, and goes back down to it afterwards
    this.stompFloor = clamp(this.y, this.fy0, this.ay1);
    const box = this.stompBox();
    if (!box) return started;
    const cx = box.x + box.w / 2;
    const off = box.w / 2 + 118 * this.base;
    const side = this.x < cx ? -1 : 1;
    let x = clamp(cx + side * off, this.ax0, this.ax1);
    // no room on her side of it: come from the other
    if (Math.abs(x - cx) < box.w / 2 + 30 * this.base) x = clamp(cx - side * off, this.ax0, this.ax1);
    this.destX = x;
    this.destY = this.stompFloor;
    return started;
  }

  setIdle(on: boolean) {
    this.idle = on;
    if (!on && this.actIdle) this.cancel();
    this.idleAt = this.t + 0.4;
  }

  /** she is about to say something: stop wandering off and drop whatever she was fiddling with */
  attention() {
    if (this.actIdle) this.cancel();
    if (this.doing === 'none' && !this.pointFn) this.halt();
    this.idleAt = this.t + rand(1.2, 2);
  }

  /** a happy little hop (a tap, the end of a line) */
  cheerUp(bounces = 1) {
    this.happyUntil = this.t + 1.1;
    if (this.doing === 'none' || this.actIdle) this.bounces = Math.max(this.bounces, bounces);
  }

  pointer(x: number, y: number) {
    this.pointerX = x;
    this.pointerY = y;
    this.pointerAt = this.t;
  }

  /** resolve whatever is pending; the rig is being thrown away */
  dispose() {
    this.cancel();
    this.pointFn = null;
    // leave the drawing as it was found, for whoever builds the next rig on it
    this.setHandBack(false);
    this.barFade = 0;
    this.parts.barsFar.style.display = this.parts.barsNear.style.display = 'none';
  }

  // ---------------------------------------------------------------- frame

  update(dt: number) {
    const p = this.tp;
    const { l, r } = this.hands;
    this.t += dt;
    const t = this.t;

    // the neutral pose: breathing, hands floating at rest. Whoever is in charge below overrides it.
    p.ext = Math.sin(t * 2.1) * 1.3;
    p.squash = p.tilt = p.lean = p.heel = p.toe = p.spin = p.air = p.ox = p.oy = 0;
    p.squint = p.shadowX = p.shadowY = p.step = 0;
    p.happy = t < this.happyUntil ? 1 : 0;
    this.lookOn = false;
    this.shy = 0;
    for (const side of SIDES) {
      const h = this.hands[side];
      h.tx = h.sign * REST_X;
      h.ty = REST_Y + Math.sin(t * 1.7 + (h.sign > 0 ? 1.3 : 0)) * 3;
      h.free = true;
      h.aim = false;
      h.point = 0;
      h.grip = 0;
    }

    if (this.actIdle && (this.pointFn || !this.idle)) this.cancel();
    if (this.doing !== 'none') this.runAct(dt);
    else if (this.pointFn) this.runPoint(dt);
    else if (this.idle) this.runIdle();

    // left to herself she stays in her zone (it may have just been resized)
    if (this.doing === 'none' || this.actIdle) {
      this.destX = clamp(this.destX, this.ax0, this.ax1);
      this.destY = clamp(this.destY, this.ay0, this.ay1);
    }
    // (up on something she is stomping she keeps her size: it is not further away, just higher)
    if (this.doing !== 'leap' && !(this.doing === 'stomp' && this.stompStage > 1)) this.scale += (this.base * this.depth(this.y) - this.scale) * ease(6, dt);

    this.travel(dt);

    // talking: the mouth follows the voice, the body sways, free hands take turns gesturing
    const talking = this.speaking || this.miming;
    const voice = this.speaking ? this.level : this.miming ? Math.abs(Math.sin(t * 17)) * (0.5 + 0.3 * Math.sin(t * 5.3)) : 0;
    this.lv += (voice - this.lv) * ease(talking ? 28 : 12, dt);
    if (talking) {
      p.lean += Math.sin(t * 1.3) * 2.5;
      p.squash -= this.lv * 0.03;
      const lead = Math.floor(t / 1.3) % 2 === 0 ? l : r;
      for (const side of SIDES) {
        const h = this.hands[side];
        if (!h.free) continue;
        h.ty -= h === lead ? 14 + this.lv * 30 : this.lv * 8;
        if (h === lead) h.tx -= h.sign * 6;
      }
    }

    // eyes: on whatever she is busy with, else the pointer when it is close, else a wandering gaze
    if (!this.lookOn) {
      const near = t - this.pointerAt < 3 && Math.hypot(this.pointerX - this.x, this.pointerY - (this.y - 150 * this.scale)) < 340 * this.scale + 60;
      if (near) this.lookAt(this.pointerX, this.pointerY);
      else {
        if (t > this.gazeAt) {
          // mostly toward the cameras and the 3D view on her right, sometimes at you
          this.gazeAt = t + rand(1.1, 3);
          const roll = Math.random();
          this.gazeX = roll < 0.45 ? rand(3.5, 5.5) : roll < 0.75 ? rand(-1, 1) : rand(-5, -2.5);
          this.gazeY = rand(-2.5, 1.2);
        }
        p.lookX = this.gazeX;
        p.lookY = this.gazeY;
      }
    }

    this.settle(dt);
    this.draw(dt);
  }

  // ---------------------------------------------------------------- travel

  /** Pogo toward dest: wind up, a ballistic hop, a springy landing; short moves are one small hop. */
  private travel(dt: number) {
    const p = this.tp;
    const s = this.scale;
    if (this.gait !== 'hop' && this.hop === 0) {
      // on legs or in the air: steadily over, striding or leaning into the glide; a bounce is still a hop on the spot
      const dx = this.destX - this.x;
      const dy = this.destY - this.y;
      const far = Math.hypot(dx, dy);
      const walks = this.gait === 'walk';
      let amount = 0;
      if (far > 2.5) {
        const pace = Math.min((far / s) * 3 + 70, this.fleeing ? 520 : 330) * (walks ? 0.62 : 1) * (this.heavy ? 0.5 : 1) * (this.reduced ? 0.7 : 1);
        const step = Math.min(far, pace * s * dt);
        this.x += (dx / far) * step;
        this.y += (dy / far) * step;
        this.phase += dt * (walks ? 9 : 11);
        amount = Math.min(1, far / (30 * s));
        if (Math.abs(dx) > 16 * s && this.doing !== 'tow' && (this.doing !== 'none' || !this.pointFn)) this.face = sign(dx);
        this.goDir += (dx / far - this.goDir) * ease(8, dt);
        p.tilt += (dx / far) * (walks ? 3 : 11) * amount;
        if (walks) p.air = Math.max(p.air, Math.abs(Math.cos(this.phase)) * 3 * amount);
      } else this.phase = 0;
      this.going += (amount - this.going) * ease(12, dt);
      if (far > 2.5 || this.bounces <= 0) return;
    }
    if (this.hop === 0) {
      const dx = this.destX - this.x;
      const dy = this.destY - this.y;
      const far = Math.hypot(dx, dy);
      const go = far > 2.5;
      if (!go && this.bounces <= 0) return;
      // a long trip is covered in a few big bounds rather than a dozen little hops
      if (!this.rolling) this.stride = this.fleeing ? 240 : clamp(far / s / 4, 92, 240);
      this.rolling = go;
      const reach = this.heavy ? 70 : this.stride;
      const stride = reach * s;
      const hops = go ? Math.ceil(far / stride) : 1;
      this.hx0 = this.x;
      this.hy0 = this.y;
      this.hx1 = go ? this.x + dx / hops : this.x;
      this.hy1 = go ? this.y + dy / hops : this.y;
      const k = go ? clamp(far / hops / (92 * s), 0.25, 1) : 0.7;
      this.hopK = k;
      this.hopH = (this.heavy ? 14 : 11 + 21 * k + (reach - 92) * 0.17) * (this.reduced ? 0.4 : 1);
      this.hopAir = Math.sqrt((8 * this.hopH) / GRAVITY) * (this.heavy ? 1.15 : 1);
      this.hopDir = go && Math.abs(dx) > 6 ? sign(dx) : 0;
      // she turns to face where she is going (unless her eyes are on a load or on what she points at)
      if (go && Math.abs(dx) > 16 * s && this.doing !== 'tow' && (this.doing !== 'none' || !this.pointFn)) this.face = sign(dx);
      if (!go) this.bounces--;
      this.hopT = 0;
      this.hop = 1;
    }
    this.hopT += dt;
    const k = this.hopK;
    if (this.hop === 1) {
      // wind up: the pylon compresses
      const v = this.hopT / (this.heavy ? 0.14 : 0.09);
      p.ext -= (6 + 10 * k) * smooth(v * 1.5);
      p.squash += 0.03 + 0.05 * k;
      p.tilt += this.hopDir * 3 * k;
      if (v >= 1) {
        this.hop = 2;
        this.hopT = 0;
        this.vExt += 70;
      }
    } else if (this.hop === 2) {
      const u = Math.min(1, this.hopT / this.hopAir);
      this.x = mix(this.hx0, this.hx1, u);
      this.y = mix(this.hy0, this.hy1, u);
      p.air = Math.max(p.air, this.hopH * 4 * u * (1 - u));
      // stretched and leaning into it on the way up, swinging the foot through to land
      p.ext += 2 + 5 * k;
      p.squash -= 0.05 * k;
      p.tilt += this.hopDir * (8 - 11 * u) * k;
      p.toe += 14 * Math.sin(Math.PI * u) * k;
      if (this.gait === 'hop') {
        this.going += ((this.hopDir ? 1 : 0) - this.going) * ease(12, dt);
        this.goDir += (this.hopDir - this.goDir) * ease(8, dt);
        this.phase += dt * 11;
      }
      if (u >= 1) {
        this.hop = 3;
        this.hopT = 0;
        this.vExt -= 150 + 210 * k;
        this.vSquash += 2.2 * k;
        this.vTilt -= this.hopDir * 55 * k;
      }
    } else {
      const more = Math.hypot(this.destX - this.x, this.destY - this.y) > 2.5;
      if (!more) this.rolling = false;
      if (this.gait === 'hop' && !more) this.going += -this.going * ease(12, dt);
      if (this.hopT >= (more || this.bounces > 0 ? (this.heavy ? 0.11 : 0.07) : 0.14)) this.hop = 0;
    }
  }

  private get arrived() {
    return this.hop === 0 && this.bounces <= 0 && Math.hypot(this.destX - this.x, this.destY - this.y) <= 2.5;
  }

  /** stop where the current hop lands */
  private halt() {
    if (this.hop === 2) {
      this.destX = this.hx1;
      this.destY = this.hy1;
    } else {
      this.destX = this.x;
      this.destY = this.y;
      if (this.hop === 1) this.hop = 0;
    }
    this.bounces = 0;
  }

  // ---------------------------------------------------------------- acts

  private begin(act: Act): Promise<void> {
    this.cancel();
    this.halt();
    this.doing = act;
    this.actT = 0;
    this.actIdle = false;
    return new Promise<void>((resolve) => {
      this.done = resolve;
    });
  }

  private resolve() {
    const done = this.done;
    this.done = null;
    done?.();
  }

  /** drop the current act where it stands (its promise resolves) */
  private cancel() {
    if (this.doing === 'none') return;
    const c = this.cp;
    // keep her where the act had put her, rather than snapping back
    this.x += c.ox * this.scale;
    this.y += c.oy * this.scale;
    c.ox = c.oy = c.shadowY = 0;
    c.spin = 0;
    if (this.doing === 'stomp') {
      // cut short while up on the thing: she drops back to her floor line
      const drop = this.stompStage > 1 ? this.stompFloor - this.y : 0;
      if (drop > 4) {
        c.air += drop / this.scale;
        this.y = this.destY = this.stompFloor;
      }
      this.stompFn = this.stompLand = null;
    }
    this.falling = c.air > 2 && this.hop !== 2;
    if (this.doing !== 'goto') this.halt();
    this.heavy = false;
    this.towFn = null;
    if (this.barsOn) {
      // cut short: the bars go at once
      this.barsOn = false;
      this.barsQuick = true;
    }
    this.setHandBack(false);
    this.doing = 'none';
    this.actIdle = false;
    this.idleAt = this.t + rand(0.5, 1.2);
    this.resolve();
  }

  /** start acting out a move (an idle one when `idle`) */
  private play(move: Move, seconds?: number, idle = false, variant = 0) {
    const [usual, reps] = MOVES[move];
    const dur = seconds ?? usual;
    this.doing = 'move';
    this.actIdle = idle;
    this.actMove = move;
    this.actT = 0;
    this.actDur = Math.max(0.2, dur);
    // a shorter run does fewer repeats rather than rushing them
    this.actReps = Math.max(1, Math.round(reps * Math.min(1, (dur / usual) * 1.15)));
    this.actVar = variant;
    const s = this.scale;
    this.dir = this.face;
    this.roomL = Math.max(18, (this.x - Math.min(this.ax0, this.x)) / s);
    this.roomR = Math.max(18, (Math.max(this.ax1, this.x) - this.x) / s);
    if (move === 'step-up') {
      // the step goes on the side with room for it
      const ahead = this.dir > 0 ? this.vw - this.x : this.x;
      if (ahead < 170 * s) this.dir = this.face = -this.dir;
      this.stepAt = this.x + this.dir * STEP_X * s;
    }
  }

  private runAct(dt: number) {
    this.actT += dt;
    if (this.doing === 'move') {
      const u = Math.min(1, this.actT / this.actDur);
      this.pose(this.actMove, u);
      if (u >= 1) this.cancel();
    } else if (this.doing === 'own') {
      // the avatar's animator plays it out (see draw); the body just stands by
      if (this.actT >= this.actDur) this.cancel();
    } else if (this.doing === 'goto') {
      this.lookAt(this.destX + this.face * 200, this.destY - 150 * this.scale);
      if (this.arrived) this.cancel();
    } else if (this.doing === 'leap') this.runLeap();
    else if (this.doing === 'bars') this.runBars();
    else if (this.doing === 'stomp') this.runStomp();
    else this.runTow();
  }

  /** the box of the thing being stomped, or null (and the act is over) if it has gone */
  private stompBox(): PageRect | null {
    let box: PageRect | null = null;
    try {
      box = this.stompFn ? this.stompFn() : null;
    } catch {
      // the page took it away
    }
    if (box && Number.isFinite(box.x + box.y + box.w + box.h)) return box;
    this.cancel();
    return null;
  }

  /**
   * A hop that gains `rise` px (negative: a drop) and peaks `over` px above the higher end: works out
   * the throw and the pull for a clean parabola over 0–1, and how long it should take to look real.
   */
  private stompArc(rise: number, over: number) {
    const peak = Math.max(rise, 0) + over;
    // height(u) = v·u − g·u²/2, with height(1) = rise and a top of `peak`
    const g = 2 * (2 * peak - rise + 2 * Math.sqrt(peak * (peak - rise)));
    this.stompG = g;
    this.stompV = rise + g / 2;
    this.stompT = clamp(0.8 * Math.sqrt(g / (GRAVITY * this.scale)), 0.36, 0.9);
  }

  private stompNext() {
    this.stompStage++;
    this.actT = 0;
  }

  /** The gag itself; see stomp(). */
  private runStomp() {
    const box = this.stompBox();
    if (!box) return;
    const p = this.tp;
    const { l, r } = this.hands;
    const s = this.scale;
    const T = this.actT;
    const cx = box.x + box.w / 2;
    const top = box.y;
    const d = this.face;
    if (this.stompStage === 0) {
      // over to beside it
      this.lookAt(cx, top);
      if (!this.arrived) return;
      this.face = cx >= this.x ? 1 : -1;
      this.stompNext();
    } else if (this.stompStage === 1) {
      // wind up, eyes on the top of it
      const v = T / (this.reduced ? 0.16 : 0.28);
      const c = smooth(v * 1.3);
      p.ext -= 38 * c;
      p.squash += 0.1 * c;
      p.tilt -= d * 6 * c;
      this.put(l, -76 - d * 14, 42, c);
      this.put(r, 76 - d * 14, 42, c);
      this.lookAt(cx, top);
      if (v >= 1) {
        this.stompX0 = this.x;
        this.stompY0 = this.y;
        this.stompTop0 = top;
        this.stompArc(this.y - top, (this.reduced ? 22 : 74) * s);
        this.vExt += 240;
        this.stompNext();
      }
    } else if (this.stompStage === 2) {
      // one clean arc onto the middle of its top (following it, should it move meanwhile)
      const u = Math.min(1, T / this.stompT);
      this.x = this.destX = mix(this.stompX0, cx, u);
      this.y = this.destY = this.stompY0 - (this.stompV * u - (this.stompG * u * u) / 2) + (top - this.stompTop0) * u;
      const fall = smooth((u - 0.45) / 0.5);
      p.ext += mix(12, -6, fall);
      p.squash -= 0.08 * (1 - fall);
      p.tilt += d * mix(9, -4, fall);
      p.toe = 14;
      this.put(l, -100, mix(-44, 4, fall), 1);
      this.put(r, 100, mix(-44, 4, fall), 1);
      this.lookAt(cx, top);
      if (u >= 1) {
        this.touchdown(cx, top, 1.1);
        this.stompNext();
      }
    } else if (this.stompStage === 3) {
      // the bounces: a deliberate crouch, straight up, and down hard, each a little harder than the last
      this.x = this.destX = cx;
      this.y = this.destY = top;
      const n = this.stompCount + 1;
      const k = this.reduced ? 0.5 : 0.85 + 0.15 * n;
      const WIND = 0.17;
      const AIR = 0.33;
      // the first one waits a moment for the landing to settle
      const t = T - (n === 1 ? 0.2 : 0);
      this.put(l, -96, 14, 1);
      this.put(r, 96, 14, 1);
      if (t < 0) {
        this.eyes(d * 1.5, 5);
      } else if (t < WIND) {
        const c = smooth(t / WIND);
        p.ext -= 30 * k * c;
        p.squash += 0.11 * k * c;
        this.eyes(d * 1.5, 5);
        this.stompDown = false;
      } else if (this.reduced) {
        // no bouncing: one firm press
        if (!this.stompDown) this.landed(1);
        p.ext -= 26 * (1 - smooth((t - WIND) / 0.3));
        this.eyes(d * 1.5, 5);
        if (t > WIND + 0.36) this.stompNext();
      } else if (!this.stompDown) {
        const u = Math.min(1, (t - WIND) / AIR);
        p.air = (54 + 12 * Math.min(n, 4)) * 4 * u * (1 - u);
        // tall on the way up, leaning over it and looking down on the way back
        const fall = smooth((u - 0.5) * 2);
        p.ext += mix(11, -4, fall);
        p.squash -= 0.07 * (1 - fall);
        p.lean += d * 7 * fall;
        p.toe = 12 * Math.sin(Math.PI * u);
        this.put(l, -100, mix(-18, 10, fall), 1);
        this.put(r, 100, mix(-18, 10, fall), 1);
        this.eyes(d * 1.5, mix(1, 5.5, fall));
        if (u >= 1) {
          this.touchdown(cx, top, k);
          this.landed(n);
        }
      } else {
        this.eyes(d * 1.5, 5);
        if (t >= WIND + AIR + 0.05) {
          this.stompCount = n;
          this.actT = 0;
          if (n >= this.stompN) this.stompNext();
        }
      }
    } else if (this.stompStage === 4) {
      // standing on the flattened thing: a look down at it, then a pleased one at you, hands on hips
      this.x = this.destX = cx;
      this.y = this.destY = top;
      const v = T / 0.45;
      const proud = smooth((v - 0.35) / 0.25);
      this.put(l, -60, 35, proud);
      this.put(r, 60, 35, proud);
      if (v < 0.5) this.eyes(d * 1.5, 5.5);
      else {
        this.eyes(0, 0.5);
        p.happy = 1;
      }
      if (v >= 1) {
        // off to the side with more room, down to her own floor line
        const side = cx - this.zx >= this.zx + this.zw - cx ? -1 : 1;
        this.stompX0 = cx;
        this.stompY0 = top;
        this.stompX1 = clamp(cx + side * (box.w / 2 + 112 * this.base), this.ax0, this.ax1);
        this.face = this.stompX1 >= cx ? 1 : -1;
        this.stompArc(top - this.stompFloor, (this.reduced ? 10 : 26) * s);
        this.stompNext();
      }
    } else if (this.stompStage === 5) {
      // a light hop off
      const WIND = 0.1;
      if (T < WIND) {
        this.x = this.destX = cx;
        this.y = this.destY = top;
        p.ext -= 14 * smooth(T / WIND);
        p.happy = 1;
        return;
      }
      const u = Math.min(1, (T - WIND) / this.stompT);
      this.x = this.destX = mix(this.stompX0, this.stompX1, u);
      this.y = this.destY = this.stompY0 - (this.stompV * u - (this.stompG * u * u) / 2);
      p.ext += 6;
      p.tilt += this.face * mix(7, -3, u);
      p.toe = 12;
      p.happy = 1;
      this.put(l, -98, -20, 1);
      this.put(r, 98, -20, 1);
      // her foot is clear of it: the page can let it spring back
      if (!this.stompDone && (Math.abs(this.x - cx) > box.w / 2 + 24 * s || u > 0.6)) {
        this.stompDone = true;
        this.resolve();
      }
      if (u >= 1) {
        this.x = this.destX = this.stompX1;
        this.y = this.destY = this.stompFloor;
        this.vExt -= 300;
        this.vSquash += 2.4;
        this.vTilt -= this.face * 50;
        this.happyUntil = this.t + 0.9;
        this.stompNext();
      }
    } else if (T > 0.16) this.cancel();
  }

  /** her foot is down on the thing: plant it there and take the knock */
  private touchdown(cx: number, top: number, k: number) {
    this.x = this.destX = cx;
    this.y = this.destY = top;
    this.tp.air = 0;
    this.vExt -= 330 * k;
    this.vSquash += 2.8 * k;
    this.stompDown = true;
  }

  /** tell the page, on the frame of the landing */
  private landed(n: number) {
    this.stompDown = true;
    try {
      this.stompLand?.(n);
    } catch {
      // the page's squash is its own business
    }
  }

  /** a hand on each rail: `far` and `near` are how far ahead of her (in her units) each one holds */
  private hold(dir: number, far: number, near: number, grip: number, liftFar: number, liftNear: number) {
    const { l, r } = this.hands;
    const s = this.barS;
    // never past the end of a rail
    const farEnd = (this.barL / 2) * BAR_FAR_K - 10;
    const nearEnd = (this.barL / 2) * BAR_NEAR_K - 10;
    const fx = this.barX + clamp((this.x - this.barX) / s + dir * far, BAR_SLANT / 2 - farEnd, BAR_SLANT / 2 + farEnd) * s;
    const nx = this.barX + clamp((this.x - this.barX) / s + dir * near, -BAR_SLANT / 2 - nearEnd, -BAR_SLANT / 2 + nearEnd) * s;
    this.reach(l, fx, this.barY + (BAR_FAR_Y - BAR_FAR_K * BAR_RAIL - 7 - liftFar) * s);
    this.reach(r, nx, this.barY + (BAR_NEAR_Y - BAR_NEAR_K * BAR_RAIL - 7 - liftNear) * s);
    l.reach = r.reach = 420;
    l.grip = r.grip = grip;
  }

  /** The demonstration walk: to the bars, in, along to the far end, a turn, back, a flourish, and the bars fold away. */
  private runBars() {
    const p = this.tp;
    const { l, r } = this.hands;
    const s = this.barS;
    const pace = this.barPace;
    const n = this.barSteps;
    const T = this.actT;
    if (this.barStage === 0) {
      // the bars are going up; she makes for the nearer end and watches them arrive
      this.lookAt(this.barX, this.barY - 120 * s);
      if (this.arrived) this.face = this.barDir;
      if (this.arrived && T > 0.62) this.barNext();
    } else if (this.barStage === 1) {
      // take hold of both rails
      const v = T / (0.35 * pace);
      this.face = this.barDir;
      this.hold(this.barDir, 50 + this.barStride, 6, smooth(v * 1.6), 0, 0);
      p.ext -= 7 * hill(v, 0, 0.4, 0.6, 1);
      p.happy = 1;
      this.eyes(this.barDir * 4, -0.5);
      if (v >= 1) this.barNext();
    } else if (this.barStage === 2 || this.barStage === 4) {
      // walk: little hops with the weight rolling from side to side, one hand sliding forward as the other holds
      const dir = this.barStage === 2 ? this.barDir : -this.barDir;
      const from = this.barStage === 2 ? this.barFrom : this.barFrom + this.barDir * (this.barL - 2 * BAR_MOUTH) * s;
      const beat = this.barBeat * pace;
      const half = this.barStride / 2;
      this.face = dir;
      this.y = this.destY = this.barY;
      p.happy = 1;
      this.eyes(dir * 4, -0.5);
      if (this.reduced) {
        // no bouncing: one smooth pass
        const u = smooth(T / (n * beat));
        this.x = this.destX = from + dir * this.barStride * n * s * u;
        this.hold(dir, 50 + half, 6 + half, 1, 0, 0);
        if (T >= n * beat) {
          this.barStage = 4;
          this.barNext();
        }
        return;
      }
      const i = Math.min(n - 1, Math.floor(T / beat));
      const v = clamp(T / beat - i, 0, 1);
      const a = this.beat(v, 0.2, 0.74, 8, 0);
      this.x = this.destX = from + dir * this.barStride * s * (i + a);
      const sway = (i % 2 ? 1 : -1) * Math.sin(Math.PI * v);
      p.tilt += 3.4 * sway;
      p.lean += dir * 3;
      const slide = Math.sin(Math.PI * a) * 7;
      if (i % 2 === 0) this.hold(dir, 50 + this.barStride * (1 - a), 6 + this.barStride * a * 0.6, 1, 0, slide);
      else this.hold(dir, 50 + this.barStride * a, 6 + this.barStride * (1 - a) * 0.6, 1, slide, 0);
      if (T >= n * beat) this.barNext();
    } else if (this.barStage === 3) {
      // at the far end: a little pivot hop, and round she goes
      const v = T / (0.38 * pace);
      this.beat(clamp(v, 0, 1), 0.25, 0.8, 13, 0);
      this.face = v < 0.45 ? this.barDir : -this.barDir;
      p.happy = 1;
      if (v >= 1) this.barNext();
    } else if (this.barStage === 5) {
      // back where she started: a proud little flourish
      const v = clamp(T / (0.8 * pace), 0, 1);
      const env = hill(v, 0, 0.2, 0.8, 1);
      if (!this.reduced) this.beat(v, 0.15, 0.7, 16, 0);
      this.put(l, -66 + Math.sin(this.t * 16 - 1) * 4, -78, env);
      this.put(r, 66 + Math.sin(this.t * 16 + 1) * 4, -78, env);
      p.happy = 1;
      if (v >= 1) {
        this.barsOn = false;
        this.barNext();
      }
    } else {
      // the bars fold away; the walk is done when they have gone
      p.happy = 1;
      if (this.barFade < 0.02) this.cancel();
    }
  }

  private barNext() {
    this.barStage++;
    this.actT = 0;
  }

  /** The bars themselves: posts spring up out of the boards, the rails drop on with a bounce; later they lift off and sink away. */
  private drawBars(dt: number) {
    const { parts } = this;
    if (!this.barsOn && this.barFade < 0.02) {
      if (this.barsDrawn) {
        this.barsDrawn = false;
        parts.barsFar.style.display = parts.barsNear.style.display = 'none';
        this.setHandBack(false);
      }
      return;
    }
    const s = this.barS;
    if (this.barsOn) this.barPop += dt;
    const railsOn = this.barsOn && this.barPop > 0.2;
    if (this.reduced) {
      // no springing about: they are simply there, or not
      this.barPost = this.barsOn ? 1 : 0;
      this.barDrop = 0;
    } else {
      const steps = dt > 0.02 ? 2 : 1;
      const h = dt / steps;
      for (let i = 0; i < steps; i++) {
        this.vBarPost += (300 * ((this.barsOn ? 1 : 0) - this.barPost) - 19 * this.vBarPost) * h;
        this.barPost = Math.max(0, this.barPost + this.vBarPost * h);
        this.vBarDrop += (380 * ((railsOn ? 0 : this.barsOn ? -50 : -34) - this.barDrop) - 15 * this.vBarDrop) * h;
        this.barDrop += this.vBarDrop * h;
      }
    }
    this.barRailIn += ((railsOn ? 1 : 0) - this.barRailIn) * ease(railsOn ? 18 : 12, dt);
    this.barFade += ((this.barsOn ? 1 : 0) - this.barFade) * ease(this.barsOn ? 16 : this.barsQuick ? 22 : 9, dt);

    if (!this.barsDrawn) {
      this.barsDrawn = true;
      parts.barsFar.style.display = parts.barsNear.style.display = '';
    }
    // she is between the rails only while she is on the walkway's floor line
    const inside = this.doing === 'bars' && this.barStage > 0 && this.barStage < 6;
    this.setHandBack(inside && this.barStage !== 3 && this.barStage !== 5);
    const place = `translate(${this.barX} ${this.barY}) scale(${s})`;
    parts.barsFar.setAttribute('transform', place);
    parts.barsNear.setAttribute('transform', place);
    parts.barsFar.setAttribute('opacity', String(this.barFade));
    parts.barsNear.setAttribute('opacity', String(this.barFade));
    for (const post of parts.barPosts) post.setAttribute('transform', `scale(1 ${this.barPost})`);
    for (const rail of parts.barRails) {
      rail.setAttribute('transform', `translate(0 ${this.barDrop})`);
      rail.setAttribute('opacity', String(this.barRailIn));
    }
    // her fingers wrap over the near rail, which is otherwise in front of her hand
    const r = this.hands.r;
    parts.barGrip.setAttribute('opacity', String(inside && r.aim && !this.shape ? r.g : 0));
    parts.barGrip.setAttribute('transform', `translate(${((this.x + (this.cp.ox + r.x) * this.scale - this.barX) / s + BAR_SLANT / 2) / BAR_NEAR_K} 0)`);
  }

  /** put the left hand behind her body (it holds the far rail) or back in front */
  private setHandBack(back: boolean) {
    // only Melissa's hands float free of her body; another avatar's stay where its arms are
    if (back === this.handBack || this.shape || !this.hands.l.el) return;
    this.handBack = back;
    (back ? this.parts.back : this.parts.spin).appendChild(this.hands.l.el);
  }

  /** One big jump to the new zone: crouch, launch, tumble, squash down, a little settling hop. */
  private runLeap() {
    const p = this.tp;
    const { l, r } = this.hands;
    const d = this.leapDir;
    const CROUCH = this.reduced ? 0.18 : 0.36;
    const T = this.actT;
    if (T < CROUCH) {
      const v = T / CROUCH;
      const c = smooth(v * 1.25);
      p.ext -= 42 * c;
      p.squash += 0.1 * c;
      p.tilt -= d * 7 * c;
      this.put(l, -74 - d * 16, 44, c);
      this.put(r, 74 - d * 16, 44, c);
      this.lookAt(this.lx1, this.ly1 - 200);
    } else if (T < CROUCH + this.leapAir) {
      if (this.leapStage === 0) {
        // take off from wherever she actually ended up crouching
        this.leapStage = 1;
        this.lx0 = this.x;
        this.ly0 = this.y;
        this.ls0 = this.scale;
        this.vExt += 260;
      }
      const u = (T - CROUCH) / this.leapAir;
      this.x = this.destX = mix(this.lx0, this.lx1, u);
      this.y = this.destY = mix(this.ly0, this.ly1, u);
      this.scale = mix(this.ls0, this.ls1, smooth(u));
      p.air = (this.leapApex / this.scale) * 4 * u * (1 - u);
      const tuck = hill(u, 0.14, 0.4, 0.6, 0.86);
      p.spin = this.leapSpin ? d * 360 * smooth((u - 0.1) / 0.76) : d * 16 * Math.sin(TAU * u);
      p.ext += mix(13, -16, tuck);
      p.squash += mix(-0.1, 0.05, tuck);
      p.tilt += d * 10 * (1 - tuck) * (u < 0.5 ? 1 : -0.6);
      p.toe = 16;
      p.happy = 1;
      this.put(l, -104, -40 + Math.sin(this.t * 19) * 5, 1);
      this.put(r, 104, -40 - Math.sin(this.t * 19) * 5, 1);
      this.lookAt(this.lx1, this.ly1);
    } else {
      if (this.leapStage < 2) {
        // touchdown: this is when the leap counts as done
        this.leapStage = 2;
        this.x = this.destX = this.lx1;
        this.y = this.destY = this.ly1;
        this.scale = this.ls1;
        this.cp.spin = 0;
        this.vExt -= 430;
        this.vSquash += 3.4;
        this.vTilt -= d * 80;
        this.bounces = this.reduced ? 0 : 1;
        this.happyUntil = this.t + 1.2;
        this.resolve();
      }
      const v = (T - CROUCH - this.leapAir) / 0.3;
      const c = 1 - smooth(v);
      p.ext -= 26 * c;
      this.put(l, -108, 16, c);
      this.put(r, 108, 16, c);
      if (v >= 1 && this.arrived) this.cancel();
    }
  }

  /** where she stands to hold something at (hx, hy): ahead of it, on the side it is going */
  private towStance(hx: number, hy: number) {
    const s = this.base;
    this.destX = clamp(hx + this.towDir * TOW_X * s, 64 * s, this.vw - 64 * s);
    this.destY = clamp(hy + TOW_Y * s, 250 * s, this.vh - 8);
  }

  /** Go and fetch: hop to the thing, reach back and grab it, haul it over leaning into the pull, let go. */
  private runTow() {
    const p = this.tp;
    const c = this.cp;
    const s = this.scale;
    // the load is behind her as she pulls: that side's hand holds it
    const side = -this.towDir;
    const h = side < 0 ? this.hands.l : this.hands.r;
    const other = side < 0 ? this.hands.r : this.hands.l;
    const at = this.towAt;
    if (this.towStage === 0) {
      this.lookAt(this.towFromX, this.towFromY);
      if (this.arrived) this.towNext();
      return;
    }
    const handX = this.x + c.ox * s + h.x * s;
    const handY = this.y + (h.y - GROUND + c.oy - c.air) * s;
    this.face = side;
    if (this.towStage === 1) {
      // reach back for it
      const v = this.actT / 0.42;
      this.reach(h, this.towFromX, this.towFromY);
      p.lean += side * 9 * smooth(v);
      this.lookAt(this.towFromX, this.towFromY);
      if (v >= 1) {
        this.towSlipX = this.towFromX - handX;
        this.towSlipY = this.towFromY - handY;
        this.towNext();
      }
    } else if (this.towStage === 2) {
      // take hold and take up the strain
      const v = this.actT / 0.4;
      this.reach(h, this.towFromX, this.towFromY);
      h.grip = 1;
      p.lean += mix(side * 9, -side * 8, smooth(v));
      p.ext -= 18 * hill(v, 0, 0.5, 0.7, 1.3);
      p.squash += 0.07 * smooth(v);
      p.squint = 0.7;
      this.put(other, -side * 96, 22, smooth(v));
      this.lookAt(this.towFromX, this.towFromY);
      at.x = handX + this.towSlipX;
      at.y = handY + this.towSlipY;
      this.towFn?.(at);
      if (v >= 1) {
        this.heavy = true;
        this.towStance(this.towToX, this.towToY);
        this.towTotal = Math.max(1, Math.hypot(this.destX - this.x, this.destY - this.y));
        this.towNext();
      }
    } else if (this.towStage === 3) {
      // haul: backwards, leaning away from the load, the arm stretched out behind
      const left = Math.hypot(this.destX - this.x, this.destY - this.y);
      const e = smooth(1 - left / this.towTotal);
      p.tilt += this.towDir * 12;
      p.squint = 0.6;
      p.lookX = side * 5;
      p.lookY = 1;
      this.lookOn = true;
      // the load is heavy: the hand stays level while she bobs
      this.put(h, side * 118, 14 + c.air, 1);
      h.grip = 1;
      this.put(other, -side * 100, 10 - c.air * 0.4, 1);
      at.x = handX + this.towSlipX * (1 - e);
      at.y = handY + this.towSlipY * (1 - e);
      this.towFn?.(at);
      if (this.arrived) this.towNext();
    } else if (this.towStage === 4) {
      // ease it into place and let go
      const v = Math.min(1, this.actT / 0.3);
      const e = smooth(v);
      this.put(h, side * 118, 14, 1 - e);
      h.grip = 1 - e;
      at.x = mix(handX, this.towToX, e);
      at.y = mix(handY, this.towToY, e);
      this.towFn?.(at);
      if (v >= 1) {
        this.heavy = false;
        this.towFn = null;
        this.resolve();
        this.towNext();
      }
    } else {
      // job done: dust the hands off
      const u = Math.min(1, this.actT / MOVES.dust[0]);
      this.pose('dust', u);
      if (u >= 1) this.cancel();
    }
  }

  private towNext() {
    this.towStage++;
    this.actT = 0;
  }

  // ---------------------------------------------------------------- pointing

  /**
   * Stand beside the target, on the side with more room, and keep a finger and both eyes on it.
   * When the target is on something bigger (the avoid box), stand clear of the whole thing and
   * send the hand out across it instead.
   */
  private runPoint(dt: number) {
    let pt: PagePoint | null = null;
    let box: PageRect | null = null;
    try {
      pt = this.pointFn!();
      if (this.avoidFn) box = this.avoidFn();
    } catch {
      // the thing she was pointing at has gone
    }
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      this.ptX = pt.x;
      this.ptY = pt.y;
      this.ptSeen = true;
    }
    if (box && box.w > 0 && box.h > 0 && Number.isFinite(box.x + box.y + box.w + box.h)) {
      const x1 = box.x + box.w;
      const y1 = box.y + box.h;
      if (!this.avOn) {
        this.avOn = true;
        this.avX0 = box.x;
        this.avX1 = x1;
        this.avY0 = box.y;
        this.avY1 = y1;
      } else {
        // the box grows at once and shrinks slowly: swinging legs keep the room they have just used
        const k = ease(1.2, dt);
        this.avX0 = Math.min(box.x, this.avX0 + (box.x - this.avX0) * k);
        this.avX1 = Math.max(x1, this.avX1 + (x1 - this.avX1) * k);
        this.avY0 = Math.min(box.y, this.avY0 + (box.y - this.avY0) * k);
        this.avY1 = Math.max(y1, this.avY1 + (y1 - this.avY1) * k);
      }
    } else this.avOn = false;
    const seen = this.ptSeen;
    const boxed = this.avOn;
    // nothing to point at yet, but she can already get off the thing it will be on
    if (!seen && !boxed) return;

    const p = this.tp;
    const s = this.base;
    const tx = seen ? this.ptX : (this.avX0 + this.avX1) / 2;
    const ty = seen ? this.ptY : this.y - 138 * s;
    // where she would stand on each side, and how much room the zone leaves there (negative: none).
    // Clear of a box means her whole body outside it, with a little slack so a swaying box does not chase her.
    const gap = (boxed ? 150 : 236) * s;
    const clear = 96 * s;
    const xl = boxed ? Math.min(tx - gap, this.avX0 - clear) : tx - gap;
    const xr = boxed ? Math.max(tx + gap, this.avX1 + clear) : tx + gap;
    const roomL = xl - this.ax0;
    const roomR = this.ax1 - xr;
    if (this.ptSide === 0) {
      // more room wins, with a little loyalty to the side she is already on (no hopping across the thing for nothing)
      const here = 80 * s;
      this.ptSide = roomL + (this.x <= xl + here ? here : 0) >= roomR + (this.x >= xr - here ? here : 0) ? -1 : 1;
      if (roomL >= 0 !== roomR >= 0) this.ptSide = roomL >= 0 ? -1 : 1;
    }
    // change sides only when this one has run out of room and the other is clearly better
    else if (this.ptSide < 0 ? roomL < 0 && roomR > roomL + 60 : roomR < 0 && roomL > roomR + 60) this.ptSide = -this.ptSide;
    const beside = (this.ptSide < 0 ? roomL : roomR) >= -12 * s;
    const sx = clamp(this.ptSide < 0 ? xl : xr, this.ax0, this.ax1);
    let sy = clamp(ty + 138 * s, this.ay0, this.ay1);
    if (boxed && !beside) {
      // no room beside the thing at all: under it if she fits there, else above it
      if (this.avY1 + 246 * s <= this.ay1) sy = Math.max(sy, this.avY1 + 246 * s);
      else if (this.avY0 - 16 * s >= this.ay0) sy = Math.min(sy, this.avY0 - 16 * s);
    }
    // no room beside the target: stand under it rather than in front of it
    if (Math.abs(sx - tx) < 72 * s && ty > sy - 250 * s && ty < sy + 12) sy = Math.min(this.ay1, ty + 268 * s);
    if (boxed && beside && this.x + 72 * s > this.avX0 && this.x - 72 * s < this.avX1) {
      // she is standing on the thing: straight out sideways in one big bound, before anything else
      if (!this.fleeing || Math.abs(sx - this.destX) > 40 * s) {
        this.fleeing = true;
        this.rolling = false;
        this.destX = sx;
        this.destY = this.hop === 2 ? this.hy1 : this.y;
      }
      this.ptSettled = false;
    } else {
      this.fleeing = false;
      // she stays put while the target wanders a little, but never where the thing has grown into her
      const crowded = boxed && beside && this.destX + 72 * s > this.avX0 && this.destX - 72 * s < this.avX1;
      if (!this.ptSettled || crowded || Math.hypot(sx - this.destX, sy - this.destY) > 78 * s) {
        this.destX = sx;
        this.destY = sy;
        this.ptSettled = true;
      }
    }
    p.ext += Math.sin(this.t * 4.4) * 1.8;
    if (!seen) return;

    const dx = tx - this.x;
    if (Math.abs(dx) > 14 * this.scale) this.ptHand = sign(dx);
    if (Math.abs(dx) > 26 * this.scale) this.face = sign(dx);
    const h = this.ptHand < 0 ? this.hands.l : this.hands.r;
    this.reach(h, tx, ty);
    h.point = 1;
    // standing clear of a box, the hand flies out across it as far as the target is
    h.reach = boxed ? 640 : 196;
    // the fingertip stops a little short, so a glowing joint stays in view
    h.stop = 60;
    this.lookAt(tx, ty);
    // for the caption: keep to her side of the target (and of the whole thing, when there is one)
    this.shy = -this.ptHand;
    this.shyX = tx;
    this.shyY = ty;
    this.shyEdge = this.shy < 0 ? (boxed ? Math.min(this.avX0, tx - 28) : tx - 28) : boxed ? Math.max(this.avX1, tx + 28) : tx + 28;
  }

  // ---------------------------------------------------------------- idling

  /** Between tasks: wander the floor, fidget, look about. Never the same thing twice running. */
  private runIdle() {
    const t = this.t;
    if (!this.arrived) {
      this.idleAt = Math.max(this.idleAt, t + this.idleGap);
      return;
    }
    const calm = this.reduced || this.speaking || this.miming;
    // back down to the floor after pointing at something high up
    if (this.y < this.fy0 - 6) {
      this.destY = rand(this.fy0, this.ay1);
      return;
    }
    if (t < this.idleAt) {
      // someone has come over: say hello, once per visit
      const near = t - this.pointerAt < 0.6 && Math.hypot(this.pointerX - this.x, this.pointerY - (this.y - 150 * this.scale)) < 170 * this.scale;
      if (near && !calm && t - this.greeted > 14) {
        this.greeted = t;
        this.face = sign(this.pointerX - this.x);
        this.play('wave', 1.3, true);
        this.idleLast = 'wave';
      }
      return;
    }
    const kinds = calm ? IDLE_CALM : this.idleKinds;
    let total = 0;
    for (const kind of kinds) if (kind[0] !== this.idleLast) total += kind[1];
    let roll = Math.random() * total;
    let pick = kinds[0][0];
    for (const kind of kinds) {
      if (kind[0] === this.idleLast) continue;
      pick = kind[0];
      roll -= kind[1];
      if (roll <= 0) break;
    }
    this.idleLast = pick;
    this.idleGap = calm ? rand(1.4, 2.6) : rand(0.6, 1.5);
    this.idleAt = t + this.idleGap;
    if (pick.startsWith('own:')) {
      const own = this.own.find((m) => `own:${m.id}` === pick);
      if (own) this.playOwn(own.id, own.ms / 1000, true);
    } else if (pick === 'wander') {
      // somewhere else on the floor, not just a shuffle
      const span = this.ax1 - this.ax0;
      let x = rand(this.ax0, this.ax1);
      if (Math.abs(x - this.x) < Math.min(70 * this.scale, span * 0.3)) x = this.x < (this.ax0 + this.ax1) / 2 ? rand(this.x + span * 0.3, this.ax1) : rand(this.ax0, this.x - span * 0.3);
      this.destX = clamp(x, this.ax0, this.ax1);
      this.destY = rand(this.fy0, this.ay1);
    } else if (pick === 'bounce') {
      this.bounces = Math.random() < 0.5 ? 1 : 2;
      if (Math.random() < 0.5) this.happyUntil = t + 0.9;
    } else if (pick === 'look') {
      this.play('look', rand(1.3, 2), true, Math.floor(Math.random() * 3));
    } else if (pick === 'weight-shift') this.play('weight-shift', calm ? 3 : 2.2, true);
    else if (pick === 'stretch') this.play('stretch', 2.8, true);
    else if (pick === 'think') this.play('think', 2, true);
    else if (pick === 'peek') {
      // toward the cameras and the 3D view
      this.face = 1;
      this.play('peek', 2, true);
    } else this.play(pick as Move, undefined, true);
  }

  // ---------------------------------------------------------------- poses

  /** send a hand to a spot relative to her chest (`k` blends from wherever it would have been) */
  private put(h: HandState, x: number, y: number, k: number) {
    h.tx += (x - h.tx) * k;
    h.ty += (y - h.ty) * k;
    if (k > 0.05) h.free = false;
  }

  /** stretch a hand toward a spot on the page */
  private reach(h: HandState, px: number, py: number) {
    const c = this.cp;
    h.aim = true;
    h.free = false;
    h.ax = (px - this.x) / this.scale - c.ox;
    h.ay = (py - this.y) / this.scale + GROUND + c.air - c.oy;
    h.point = 0;
    h.reach = 150;
    h.stop = 0;
  }

  /** turn her eyes to a spot on the page */
  private lookAt(px: number, py: number) {
    const dx = (px - this.x) / this.scale;
    const dy = (py - this.y) / this.scale + GROUND + this.cp.air + 72;
    const len = Math.hypot(dx, dy) || 1;
    const max = Math.min(6, len * 0.08);
    this.tp.lookX = (dx / len) * max;
    this.tp.lookY = (dy / len) * max;
    this.lookOn = true;
  }

  private eyes(x: number, y: number) {
    this.tp.lookX = x;
    this.tp.lookY = y;
    this.lookOn = true;
  }

  /** a hop inside one beat of a move: wind up until `a`, in the air until `b`, then settle; returns 0–1 through the air */
  private beat(v: number, a: number, b: number, height: number, lean: number) {
    const p = this.tp;
    if (v < a) {
      const c = smooth(v / a);
      p.ext -= (6 + height * 0.35) * c;
      p.squash += 0.05 * c;
      p.tilt += lean * 4 * c;
      return 0;
    }
    if (v < b) {
      const u = (v - a) / (b - a);
      p.air = height * 4 * u * (1 - u);
      p.ext += 5;
      p.squash -= 0.04;
      p.tilt += lean * (5 - 8 * u);
      p.toe = 12 * Math.sin(Math.PI * u);
      return u;
    }
    p.ext -= (4 + height * 0.3) * (1 - smooth((v - b) / (1 - b)));
    return 1;
  }

  /** The pose `u` (0–1) of the way through a move. Every move reads as the exercise on one leg and two floating hands. */
  private pose(move: Move, u: number) {
    const p = this.tp;
    const t = this.t;
    const d = this.dir;
    const { l, r } = this.hands;
    const front = d > 0 ? r : l;
    const back = d > 0 ? l : r;
    const reps = this.actReps;
    switch (move) {
      case 'squat': {
        // slow and deep: the pylon telescopes down, the hands float out and up for balance as she sinks
        const k = hill((u * reps) % 1, 0.04, 0.42, 0.58, 0.94);
        p.ext -= 41 * k;
        p.squash += 0.09 * k;
        p.lean += d * 4 * k;
        this.put(l, -90 - 18 * k, 4 - 30 * k, 1);
        this.put(r, 90 + 18 * k, 4 - 30 * k, 1);
        this.eyes(d * 2, 1 + 2 * k);
        break;
      }
      case 'balance': {
        // arms out like a tightrope walker, one long lean with tiny corrections, then a proud settle
        const hold = hill(u, 0, 0.14, 0.72, 0.82);
        const out = smooth(u / 0.1) * (1 - smooth((u - 0.8) / 0.06));
        const proud = hill(u, 0.82, 0.88, 0.95, 1);
        const a = d * hold * (13 + 1.8 * Math.sin(t * 5.1) + 1.1 * Math.sin(t * 8.3 + 1));
        p.lean += a * 0.75;
        p.tilt += a * 0.3;
        p.squint = 0.35 * hold;
        this.put(l, -116, -6 + a * 1.5 + Math.sin(t * 9) * 1.5, out);
        this.put(r, 116, -6 - a * 1.5 - Math.sin(t * 9) * 1.5, out);
        this.put(l, -60, 35, proud);
        this.put(r, 60, 35, proud);
        p.ext += 8 * hill(u, 0.84, 0.88, 0.9, 0.98);
        if (proud > 0.4) p.happy = 1;
        this.eyes(d * 2 * hold, -1);
        break;
      }
      case 'tiptoe':
      case 'heel-raise': {
        // up onto the toe of the trainer: the heel pivots up, the body rides up and stretches
        const k = hill((u * reps) % 1, 0.06, 0.36, 0.64, 0.94);
        p.heel = 31 * k;
        p.ext += 9 * k;
        p.squash -= 0.05 * k;
        p.tilt += Math.sin(t * 7) * 0.9 * k;
        this.put(l, -98, 2 - 14 * k, 1);
        this.put(r, 98, 2 - 14 * k, 1);
        this.eyes(d, -2.5 * k);
        break;
      }
      case 'side-step': {
        // hands on hips; left, right, left, and back to the middle
        const n = SIDE_STEPS.length - 1;
        const i = Math.min(n - 1, Math.floor(u * n));
        const v = u * n - i;
        const from = clamp(SIDE_STEPS[i] * 50, -this.roomL, this.roomR);
        const to = clamp(SIDE_STEPS[i + 1] * 50, -this.roomL, this.roomR);
        const going = to === from ? 0 : sign(to - from);
        const a = this.beat(v, 0.36, 0.78, 24, going);
        p.ox = mix(from, to, a);
        const hips = hill(u, 0, 0.06, 0.94, 1);
        this.put(l, -60, 35, hips);
        this.put(r, 60, 35, hips);
        this.eyes(going * 4, 1);
        break;
      }
      case 'march': {
        // hop, hop, hop on the spot, the arms pumping in turn
        const v = (u * reps) % 1;
        const a = this.beat(v, 0.16, 0.78, 15, 0);
        const sw = Math.cos(Math.PI * (u * reps - 0.47));
        const up = Math.max(0, sw);
        const down = Math.max(0, -sw);
        const env = hill(u, 0, 0.05, 0.95, 1);
        p.tilt += 3.5 * sw * env;
        p.toe = 12 * Math.sin(Math.PI * a);
        this.put(l, -82 + 10 * up, 6 - 42 * up + 12 * down, env);
        this.put(r, 82 - 10 * down, 6 - 42 * down + 12 * up, env);
        this.eyes(d * 2, 0);
        break;
      }
      case 'weight-shift': {
        // foot planted, the weight rolls slowly from side to side and the shadow goes with it
        const w = Math.sin(u * reps * TAU) * hill(u, 0, 0.12, 0.88, 1);
        p.lean += 13 * w;
        p.tilt += 2 * w;
        p.shadowX = 30 * w;
        p.ext -= 3 * Math.abs(w);
        this.put(l, -86 - 4 * w, 8 - 9 * w, 1);
        this.put(r, 86 - 4 * w, 8 + 9 * w, 1);
        this.eyes(3 * w, 0.5);
        break;
      }
      case 'stretch': {
        // hands up over the head, then a long lean each way
        const up = hill(u, 0, 0.14, 0.86, 1);
        const lean = -15 * hill(u, 0.16, 0.3, 0.42, 0.53) + 15 * hill(u, 0.53, 0.66, 0.78, 0.9);
        p.lean += lean;
        p.ext += 9 * up;
        p.squash -= 0.04 * up;
        this.put(l, -24 + lean * 2.4, -122 + Math.abs(lean) * 1.4, up);
        this.put(r, 24 + lean * 2.4, -122 + Math.abs(lean) * 1.4, up);
        if (up > 0.6) p.happy = 1;
        break;
      }
      case 'step-up': {
        // up onto a step, stand tall, back down
        const v = (u * reps) % 1;
        p.step = hill(u, 0, 0.05, 0.93, 1);
        if (v < 0.36) {
          const a = this.beat(v / 0.36, 0.4, 0.99, 24, d);
          p.ox = d * STEP_X * a;
          p.oy = -STEP_H * smooth(a * 1.4);
          p.shadowY = a > 0.45 ? 0 : -p.oy;
        } else if (v < 0.62) {
          const c = (v - 0.36) / 0.26;
          const proud = hill(c, 0.2, 0.36, 0.84, 1);
          p.ox = d * STEP_X;
          p.oy = -STEP_H;
          p.ext += -12 * (1 - smooth(c * 5)) + 5 * proud;
          this.put(l, -60, 35, proud);
          this.put(r, 60, 35, proud);
          if (proud > 0.5) p.happy = 1;
        } else {
          const a = this.beat((v - 0.62) / 0.38, 0.2, 0.68, 12, -d);
          p.ox = d * STEP_X * (1 - a);
          p.oy = -STEP_H * (1 - smooth(a * 1.3 - 0.3));
          p.shadowY = a > 0.5 ? -p.oy : 0;
        }
        this.eyes(d * 3, v < 0.3 ? -2 : 1);
        break;
      }
      case 'cheer': {
        const v = (u * reps) % 1;
        const env = hill(u, 0, 0.08, 0.9, 1);
        this.beat(v, 0.14, 0.84, 30, 0);
        p.happy = 1;
        this.put(l, -78 + Math.sin(t * 16 - 1) * 5, -84, env);
        this.put(r, 78 + Math.sin(t * 16 + 1) * 5, -84, env);
        break;
      }
      case 'wave': {
        const env = hill(u, 0, 0.14, 0.84, 1);
        this.put(front, d * (90 + Math.sin(t * 13) * 13), -54, env);
        p.lean -= d * 3 * env;
        p.happy = 1;
        break;
      }
      case 'nod': {
        const k = hill((u * reps) % 1, 0.05, 0.35, 0.45, 0.9);
        p.lean += d * 9 * k;
        p.ext -= 9 * k;
        this.eyes(d, 2 * k);
        break;
      }
      case 'think': {
        // a hand to the chin, eyes up and away
        const k = hill(u, 0, 0.14, 0.84, 1);
        this.put(front, d * 16, 32 + Math.sin(t * 6) * 1.5, k);
        this.put(back, -d * 60, 35, k);
        p.lean -= d * 4 * k;
        p.squint = 0.3 * k;
        this.eyes(-d * 4 * k, -5 * k);
        break;
      }
      case 'peek': {
        // up on the toe, leaning right out, a hand shading the eyes
        const k = hill(u, 0, 0.22, 0.7, 1);
        p.lean += d * 20 * k;
        p.heel = 10 * k;
        p.ext -= 6 * k;
        this.put(front, d * 38, -36, k);
        this.put(back, -d * 98, 22, k);
        this.eyes(d * 6 * k, 0);
        break;
      }
      case 'wiggle': {
        const env = hill(u, 0, 0.15, 0.8, 1);
        const w = Math.sin(u * TAU * 3);
        p.tilt += 7 * w * env;
        p.happy = 1;
        this.put(l, -84, -6 + 8 * w, env);
        this.put(r, 84, -6 - 8 * w, env);
        break;
      }
      case 'dust': {
        const k = hill(u, 0, 0.12, 0.74, 0.86);
        const s = Math.sin(t * 24);
        this.put(l, -16, 12 + 12 * s, k);
        this.put(r, 16, 12 - 12 * s, k);
        p.happy = 1;
        if (u > 0.7) this.beat((u - 0.7) / 0.3, 0.2, 0.8, 14, 0);
        break;
      }
      case 'look': {
        const env = hill(u, 0, 0.14, 0.86, 1);
        if (this.actVar === 0) {
          // over at the cameras and the 3D view
          this.eyes(5.5 * env, -1);
          p.lean += 3 * env;
        } else if (this.actVar === 1) {
          // a slow look round: left, up, right
          this.eyes(-5.5 * hill(u, 0, 0.12, 0.34, 0.46) + 5.5 * hill(u, 0.5, 0.62, 0.88, 1), -4 * hill(u, 0.3, 0.42, 0.5, 0.62));
        } else {
          // at you, leaning in a little
          this.eyes(0, 1.5 * env);
          p.ext -= 5 * env;
          p.lean += d * 2 * env;
        }
        break;
      }
    }
  }

  // ---------------------------------------------------------------- springs and drawing

  /** her zone changed: work out her size in it and where she may stand */
  private fit(zone: PageRect) {
    this.zx = zone.x;
    this.zy = zone.y;
    this.zw = Math.max(1, zone.w);
    this.zh = Math.max(1, zone.h);
    // a tall column all to herself (her side of the page) lets her be bigger than a shared stage does
    const cap = this.zh > this.zw * 1.3 ? 1.4 : 1.1;
    const s = (this.base = clamp(Math.min(this.zw / 330, this.zh / 430), 0.42, cap));
    const side = Math.min(this.zw / 2, 100 * s + 6);
    this.ax0 = this.zx + side;
    this.ax1 = this.zx + this.zw - side;
    this.ay1 = this.zy + this.zh - 8 - 6 * s;
    // high enough up the zone for her head and the caption to still fit in it
    this.ay0 = Math.min(this.ay1, this.zy + 250 * s + 70);
    // the floor she wanders on is the bottom strip
    this.fy0 = Math.max(this.ay0, this.ay1 - Math.max(30, this.zh * 0.17));
  }

  /** a little smaller toward the back of the floor */
  private depth(y: number) {
    return 0.9 + 0.1 * clamp((y - this.fy0) / Math.max(1, this.ay1 - this.fy0), 0, 1);
  }

  private settle(dt: number) {
    const p = this.tp;
    const c = this.cp;
    // the bouncy parts are real springs, so landings wobble and settle
    const steps = dt > 0.02 ? 2 : 1;
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      this.vExt += (520 * (p.ext - c.ext) - 22 * this.vExt) * h;
      c.ext += this.vExt * h;
      this.vTilt += (300 * (p.tilt - c.tilt) - 20 * this.vTilt) * h;
      c.tilt += this.vTilt * h;
      this.vSquash += (320 * (p.squash - c.squash) - 15 * this.vSquash) * h;
      c.squash += this.vSquash * h;
    }
    c.ext = clamp(c.ext, -54, 22);
    c.squash = clamp(c.squash, -0.2, 0.3);
    c.lean += (p.lean - c.lean) * ease(9, dt);
    c.heel += (p.heel - c.heel) * ease(12, dt);
    c.toe += (p.toe - c.toe) * ease(16, dt);
    c.lookX += (p.lookX - c.lookX) * ease(9, dt);
    c.lookY += (p.lookY - c.lookY) * ease(9, dt);
    c.squint += (p.squint - c.squint) * ease(10, dt);
    c.shadowX += (p.shadowX - c.shadowX) * ease(8, dt);
    c.shadowY += (p.shadowY - c.shadowY) * ease(14, dt);
    c.step += (p.step - c.step) * ease(9, dt);
    c.happy = p.happy;
    c.ox = p.ox;
    c.oy = p.oy;
    c.spin = p.spin;
    // height is set outright by whatever is throwing her; dropped in mid-air (an act cut short), she falls
    if (this.falling && p.air <= 0) {
      this.vFall += GRAVITY * dt;
      c.air = Math.max(0, c.air - this.vFall * dt);
      if (c.air === 0) {
        this.falling = false;
        this.vExt -= 200;
      }
    } else {
      c.air = p.air;
      this.falling = false;
      this.vFall = 0;
    }
    this.flip += (this.face - this.flip) * ease(16, dt);
  }

  private draw(dt: number) {
    const c = this.cp;
    const { parts, shape } = this;
    const s = this.scale;
    const t = this.t;
    // turning is a paper flip of the body; it never quite reaches edge-on
    const flip = Math.abs(this.flip) < 0.1 ? (this.flip < 0 ? -0.1 : 0.1) : this.flip;
    // only an avatar drawn side-on needs turning round
    const f = shape && !shape.turns ? 1 : flip;
    const gait = this.gait;
    const pose = this.bp;
    // a floater hangs in the air, except while it is throwing its weight about
    const hang = gait === 'float' && this.doing !== 'stomp' ? (shape?.hover?.[0] ?? 16) + Math.sin(t * 1.9) * (shape?.hover?.[1] ?? 4) : 0;
    this.hover += (hang - this.hover) * ease(6, dt);
    const lift = this.hover + (pose.lift ?? 0);
    const up = c.air - c.oy;
    this.lagged += (up - this.lagged) * ease(10, dt);
    const lag = clamp((up - this.lagged) * 0.55, -16, 16);
    if (dt > 0) this.vy += ((up - this.lastUp) / dt - this.vy) * ease(20, dt);
    this.lastUp = up;

    const shift = pose.dx ?? 0;
    parts.root.setAttribute('transform', `translate(${this.x + (c.ox + shift) * s} ${this.y}) scale(${s}) translate(0 ${-GROUND})`);
    parts.air.setAttribute('transform', `translate(0 ${-(up + lift)})`);
    this.drawBars(dt);
    if (this.handBack) parts.back.setAttribute('transform', `translate(${this.x + c.ox * s} ${this.y}) scale(${s}) translate(0 ${-GROUND - up})`);

    // where a hand's spot (in the spin group's units) is in the units its own group is drawn in
    let local = (x: number, y: number): [number, number] => [x, y];
    let world = local;
    let turn = 0;
    let drop = 0;
    if (!shape) {
      // Melissa herself: lifting the heel swings the ankle up and forward about the toe; the body rides on the ankle
      const ha = c.heel * DEG;
      const ankleX = 46 - 46 * Math.cos(ha) + 18 * Math.sin(ha);
      const ankleY = 18 - 46 * Math.sin(ha) - 18 * Math.cos(ha);
      const squash = c.squash;
      parts.spin.setAttribute('transform', `rotate(${c.spin} 0 -25)`);
      parts.tilt.setAttribute('transform', `rotate(${c.tilt} 0 ${GROUND})`);
      parts.shoe!.setAttribute('transform', `scale(${f} 1) rotate(${c.heel} 46 ${GROUND}) rotate(${c.toe} 0 72)`);
      parts.upper.setAttribute('transform', `translate(${f * ankleX} ${ankleY}) rotate(${c.lean} 0 72) scale(${f} 1)`);
      parts.pylon!.setAttribute('y', String(6 - c.ext));
      parts.pylon!.setAttribute('height', String(66 + c.ext));
      parts.top.setAttribute('transform', `translate(0 ${-c.ext})`);
      parts.squash.setAttribute('transform', `translate(0 -2) scale(${1 + squash * 0.8} ${1 - squash}) translate(0 2)`);
      // her chest, roughly: the hands hang off it so they follow every lean and crouch
      const a = (c.lean + c.tilt) * DEG;
      this.chestX = f * ankleX + (137 + c.ext) * Math.sin(a) + 18 * Math.sin(c.tilt * DEG);
      this.chestY = 72 + ankleY - (137 + c.ext) * Math.cos(a);
    } else {
      // Any other avatar. Melissa's pylon telescopes; these take the same crouch and stretch their own
      // way: a soft body squashes, one on legs sinks and bends its knees, a floater dips in the air.
      const [cx, cy] = shape.center ?? [0, -30];
      const give = shape.squash ?? 1;
      let squash = c.squash * give;
      let rise = 0;
      let sink = 0;
      if (gait === 'hop') squash += -c.ext / 170 - (c.heel / 31) * 0.1;
      else if (gait === 'walk') {
        sink = clamp(-c.ext * 0.9, 0, 50);
        rise = (shape.foot ?? 0) * Math.sin(c.heel * DEG) + Math.max(0, c.ext) * 0.25;
        squash *= 0.6;
      } else {
        sink = -c.ext * 0.6 - c.heel * 0.3;
        squash += -c.ext / 600;
      }
      squash = clamp(squash, -0.24, 0.42);
      // a floater turns about its middle, anything standing leans from its feet
      const py = gait === 'float' ? cy : GROUND;
      turn = c.tilt + c.lean + (pose.lean ?? 0);
      drop = sink - rise;
      const more = (pose.spin ?? 0) !== 0 || (pose.grow ?? 1) !== 1 ? `translate(${cx} ${cy}) rotate(${pose.spin ?? 0}) scale(${pose.grow ?? 1}) translate(${-cx} ${-cy})` : '';
      parts.spin.setAttribute('transform', `rotate(${c.spin} ${cx} ${cy})`);
      parts.tilt.setAttribute('transform', `rotate(${turn} 0 ${py})`);
      parts.upper.setAttribute('transform', `translate(0 ${drop}) scale(${f} 1)`);
      parts.top.setAttribute('transform', more);
      const sy = gait === 'float' ? cy : GROUND;
      parts.squash.setAttribute('transform', `translate(0 ${sy}) scale(${1 + squash * 0.8} ${1 - squash}) translate(0 ${-sy})`);

      const a = turn * DEG;
      const sin = Math.sin(a);
      const cos = Math.cos(a);
      // the shoulders ride on the body: down with a crouch or a squash, round with a lean
      const sh = sy + (shape.shoulderY - sy) * (1 - squash) + drop;
      this.chestX = -(sh - py) * sin;
      this.chestY = py + (sh - py) * cos;
      world = (x, y) => {
        const lx = x * f;
        const ly = y + drop - py;
        return [lx * cos - ly * sin, py + lx * sin + ly * cos];
      };
      local = (x, y) => {
        const wy = y - py;
        return [(x * cos + wy * sin) / f, py - x * sin + wy * cos - drop];
      };
    }

    // the shadow shrinks and fades as she leaves the ground
    const high = Math.max(0, c.air + c.shadowY + lift);
    parts.shadow.setAttribute('cx', String(c.shadowX));
    parts.shadow.setAttribute('cy', String(92 + c.oy + c.shadowY));
    parts.shadow.setAttribute('rx', String((shape?.shadow ?? SHADOW) * (1 - Math.min(0.6, high / 170)) * (c.oy < -4 ? 0.72 : 1)));
    // off her own floor (up on a letter) she has no ground to cast one on
    const grounded = !(this.doing === 'stomp' && this.stompStage > 1 && this.stompStage < 6);
    this.shadowDim += ((grounded ? 1 : 0) - this.shadowDim) * ease(grounded ? 30 : 14, dt);
    parts.shadow.setAttribute('opacity', String(0.26 * (1 - Math.min(0.7, high / 330)) * this.shadowDim));

    if (c.step > 0.01) {
      parts.step.style.display = '';
      parts.step.setAttribute('transform', `translate(${this.stepAt} ${this.y}) scale(${s})`);
      parts.step.setAttribute('opacity', String(c.step));
    } else parts.step.style.display = 'none';

    for (const side of SIDES) {
      const h = this.hands[side];
      let gx = this.chestX + h.tx;
      let gy = this.chestY + h.ty;
      let sx = this.chestX + h.sign * 30;
      let rot = 0;
      if (shape) {
        // Melissa's hand poses, scaled to this avatar's own reach and hung from where its hands rest
        const rest = shape.hands[side];
        const k = shape.handScale ?? 1;
        gx = this.chestX + (h.tx / REST_X) * Math.abs(rest[0]);
        gy = this.chestY + rest[1] - shape.shoulderY + (h.ty - REST_Y) * k;
        sx = this.chestX + h.sign * shape.shoulder;
      }
      const held = pose.hands?.[side];
      if (held) {
        // one of its own moves has the hand
        [gx, gy] = world(held[0], held[1]);
        rot = held[2] ?? 0;
      } else if (h.aim) {
        // reach out from the shoulder toward the target, stopping short of covering it
        const vx = h.ax - sx;
        const vy = h.ay - this.chestY;
        const len = Math.hypot(vx, vy) || 1;
        const reach = clamp(len - h.stop, Math.min(44, len), h.reach);
        gx = sx + (vx / len) * reach;
        gy = this.chestY + (vy / len) * reach;
        h.ang = Math.atan2(vy, vx);
      }
      if (shape?.arm) {
        // a hand on a real arm gets no further than the arm is long
        const far = Math.hypot(gx - sx, gy - this.chestY);
        if (far > shape.arm) {
          gx = sx + ((gx - sx) / far) * shape.arm;
          gy = this.chestY + ((gy - this.chestY) / far) * shape.arm;
        }
      }
      const rate = ease(h.aim || h.grip > 0 ? 16 : 11, dt);
      h.x += (gx - h.x) * rate;
      h.y += (gy - h.y) * rate;
      h.p += ((held ? 0 : h.point) - h.p) * ease(9, dt);
      h.g += (h.grip - h.g) * ease(14, dt);
      h.rot += (rot - h.rot) * ease(11, dt);
      const loose = (1 - h.p) * (1 - h.g);
      const [lx, ly] = local(h.x, h.y + lag * loose);
      h.lx = lx;
      h.ly = ly;
      h.el?.setAttribute('transform', `translate(${lx} ${ly}) rotate(${h.p > 0.02 ? h.ang / DEG - turn : h.rot}) scale(${1 - 0.14 * h.g})`);
      if (h.finger) {
        h.finger.setAttribute('transform', `scale(${Math.max(0.001, h.p)} 1)`);
        h.finger.style.visibility = h.p > 0.03 ? 'visible' : 'hidden';
      }
    }

    parts.face?.setAttribute('transform', `translate(${c.lookX * sign(f)} ${c.lookY})`);
    if (t > this.blinkAt + 0.13) this.blinkAt = t + 1.6 + Math.random() * 3.6;
    const blink = t > this.blinkAt ? 0.1 : 1 - 0.5 * c.squint;
    const happy = c.happy > 0.5;
    for (let i = 0; i < parts.eyes.length; i++) {
      const eye = parts.eyes[i];
      const [ex, ey] = parts.eyeAt[i];
      (eye.firstElementChild as SVGElement).style.display = happy ? 'none' : '';
      (eye.lastElementChild as SVGElement).style.display = happy ? '' : 'none';
      eye.setAttribute('transform', `translate(${ex} ${ey}) scale(1 ${happy ? 1 : blink}) translate(${-ex} ${-ey})`);
    }
    const talking = this.speaking || this.miming;
    if (parts.smile) parts.smile.style.display = talking ? 'none' : '';
    if (parts.open) {
      parts.open.style.display = talking ? '' : 'none';
      const [shut, wide] = shape?.mouth ?? [1.2, 8];
      if (talking) parts.open.setAttribute('ry', String(shut + this.lv * wide));
    }

    // the avatar's own parts (a tail, a jaw, a propeller), and whatever it asks of the body in return
    if (this.animate) {
      const { l, r } = this.hands;
      const own = this.doing === 'own';
      const move = this.doing === 'move' ? this.actMove : null;
      let pointing: Point | null = null;
      if (this.doing === 'none' && this.pointFn && this.ptSeen) {
        const [px, py] = local((this.ptX - this.x) / s - c.ox, (this.ptY - this.y) / s + GROUND + up + lift);
        pointing = { x: px, y: py };
      }
      this.bp =
        this.animate({
          t,
          dt,
          voice: this.lv,
          talking,
          happy,
          cheering: move === 'cheer',
          waving: move === 'wave',
          pointing,
          moving: this.going,
          dir: this.goDir,
          stride: this.phase,
          air: up + lift,
          vy: this.vy,
          tilt: turn,
          look: { x: c.lookX * sign(f), y: c.lookY },
          hands: { l: { x: l.lx, y: l.ly }, r: { x: r.lx, y: r.ly } },
          act: own ? this.ownName : null,
          actT: own ? this.actT : 0,
          actP: own ? Math.min(1, this.actT / this.actDur) : 0,
          move,
          sink: drop,
          heel: c.heel,
          grip: Math.max(l.g, r.g),
        }) ?? {};
    }

    // the caption rides above her head (or her hands, when they are up there): it follows her
    // about, but not every little hop
    // (a hand that has flown off to point or pull does not count)
    const { l, r } = this.hands;
    const head = shape ? shape.shoulderY - (shape.top ?? shape.shoulderY - 80) + 6 : 80;
    const top = Math.min(this.chestY - head, l.aim || !l.el ? 0 : l.y - 20, r.aim || !r.el ? 0 : r.y - 20);
    const headX = this.x + (c.ox + this.chestX * 0.6) * s;
    const headY = this.y + (top - GROUND + c.oy - c.air * 0.55 - lift) * s;
    this.capX += (headX - this.capX) * ease(9, dt);
    this.capY += (headY - this.capY) * ease(7, dt);
  }
}

// ------------------------------------------------------------------ the boxed-in rig (CoachAvatar)

export type RigShape = {
  /** resting hand positions, in avatar units */
  hands: { l: [number, number]; r: [number, number] };
  /** where the arms would attach: pointing reaches out from here */
  shoulder: number;
  shoulderY: number;
  /** ground shadow half-width */
  shadow: number;
  /** how far a hand travels toward what it points at */
  reach?: number;
  /** how it gets around: hopping (the default), walking on its legs, or gliding in the air */
  gait?: 'hop' | 'walk' | 'float';
  /** a floater's height off the ground, and how far it bobs around that */
  hover?: [number, number];
  /** where the right hand goes to cheer and to wave (the left mirrors it); default: lifted from rest */
  cheer?: [number, number];
  wave?: [number, number];
  /** hands on real arms can't get further than this from the shoulder */
  arm?: number;
  /** how much the hands drift at rest, and gesture while talking (1 = Melissa) */
  sway?: number;
  gesture?: number;
  /** take-off speed of a bounce, and how much it squashes on landing (1 = Melissa) */
  spring?: number;
  squash?: number;
  /** height of the open mouth: closed, and how much the voice adds */
  mouth?: [number, number];
  /** the point a pose's spin and grow turn about */
  center?: [number, number];
  // ---- used by MelissaRig, the roaming rig of /live
  /** the top of its head, for the caption to sit above (default: 80 above the shoulders) */
  top?: number;
  /** how far a hand moves for each unit Melissa's would (1 = as far; less for short arms) */
  handScale?: number;
  /** drawn side-on, so it turns round to face the way it is going */
  turns?: boolean;
  /** on legs: the length of its foot, which is how far a heel raise lifts it */
  foot?: number;
};

type Point = { x: number; y: number };
type Hand = { el: SVGGElement | null; finger: SVGGraphicsElement | null; x: number; y: number; p: number; ang: number; rot: number };

/** What the rig is doing this frame, for a character's animator to move its own parts by. */
export type RigFrame = {
  t: number;
  dt: number;
  /** loudness of the voice right now, smoothed, 0–1 */
  voice: number;
  talking: boolean;
  happy: boolean;
  cheering: boolean;
  waving: boolean;
  /** what is being pointed at, in avatar units */
  pointing: Point | null;
  /** travelling: how much (0–1), which way (-1 left to 1 right), and where in the step */
  moving: number;
  dir: number;
  stride: number;
  /** height off the ground, and how fast that is changing (up is positive) */
  air: number;
  vy: number;
  /** current lean, in degrees */
  tilt: number;
  /** where the eyes are turned, a few units either way */
  look: Point;
  /** where the hands are, in the tilt group's units */
  hands: Record<Side, Point>;
  /** the character's own move being played, how long it has run (s) and how far through it is (0–1) */
  act: string | null;
  actT: number;
  actP: number;
  // ---- only from MelissaRig, the roaming rig of /live
  /** the exercise or gesture being acted out (squat, march, wave ...) */
  move?: string | null;
  /** how far the body has sunk toward its feet in a crouch, for an avatar on legs to bend its knees by */
  sink?: number;
  /** degrees the heels are lifted */
  heel?: number;
  /** how firmly the hands grip something (the parallel bars, a panel being pulled), 0–1 */
  grip?: number;
};

/** What an animator can ask of the body in return. Hands are [x, y, degrees?]. */
export type BodyPose = {
  /** extra height off the ground */
  lift?: number;
  /** sideways shift */
  dx?: number;
  /** extra lean about the feet, degrees */
  lean?: number;
  /** turn and scale about the shape's center */
  spin?: number;
  grow?: number;
  /** take over a hand */
  hands?: Partial<Record<Side, [number, number, number?]>>;
};

export type Animator = (frame: RigFrame) => BodyPose | void;

export class AvatarRig {
  x: number;
  y: number;
  scale: number;
  /** true while real speech audio plays; `level` (0–1) is its loudness, set every frame */
  speaking = false;
  level = 0;

  private tx: number;
  private ty: number;
  private jump = 0;
  private vj = 0;
  private squash = 0;
  private vSquash = 0;
  private queue = 0;
  private phase = 0;
  private hop = 0;
  private tilt = 0;
  private walk = 0;
  private dir = 0;
  private lagged = 0;
  private lastUp = 0;
  private vy = 0;
  private lv = 0;
  private point: Point | null = null;
  private lookTarget: Point | null = null;
  private lx = 0;
  private ly = 0;
  private waveUntil = 0;
  private cheerUntil = 0;
  private happyUntil = 0;
  private talkUntil = 0;
  private blinkAt = now() + 1 + Math.random() * 3;
  private actName: string | null = null;
  private actFrom = 0;
  private actUntil = 0;
  private pose: BodyPose = {};

  private readonly root: SVGGElement;
  private readonly shape: RigShape;
  private readonly animate: Animator | undefined;
  private readonly parts: {
    jump: SVGGElement;
    tilt: SVGGElement;
    squash: SVGGElement;
    shadow: SVGEllipseElement;
    face: SVGGElement | null;
    eyes: SVGGElement[];
    smile: SVGElement | null;
    open: SVGEllipseElement | null;
  };
  private readonly hands: Record<Side, Hand>;

  constructor(root: SVGGElement, shape: RigShape, at: Point & { scale: number }, animate?: Animator) {
    this.root = root;
    this.shape = shape;
    this.animate = animate;
    this.x = this.tx = at.x;
    this.y = this.ty = at.y;
    this.scale = at.scale;
    const find = <T extends Element>(name: string) => root.querySelector<T>(`[data-av="${name}"]`);
    const q = <T extends Element>(name: string) => {
      const el = find<T>(name);
      if (!el) throw new Error(`Avatar is missing its ${name} part`);
      return el;
    };
    this.parts = {
      jump: q('jump'),
      tilt: q('tilt'),
      squash: q('squash'),
      shadow: q('shadow'),
      face: find('face'),
      eyes: [...root.querySelectorAll<SVGGElement>('[data-av="eye"]')],
      smile: find('smile'),
      open: find('open'),
    };
    const hand = (side: Side): Hand => ({
      el: find(`hand-${side}`),
      finger: find(`finger-${side}`),
      x: shape.hands[side][0],
      y: shape.hands[side][1],
      p: 0,
      ang: 0,
      rot: 0,
    });
    this.hands = { l: hand('l'), r: hand('r') };
  }

  /** hop over to a spot */
  moveTo(x: number, y = this.ty) {
    this.tx = x;
    this.ty = y;
  }
  /** put it somewhere at once (e.g. after the panel resizes) */
  place(x: number, y: number, scale: number) {
    this.tx += x - this.x;
    this.x = x;
    this.y = this.ty = y;
    this.scale = scale;
  }
  get moving() {
    return Math.hypot(this.tx - this.x, this.ty - this.y) > 1.5;
  }
  /** point a hand (and the eyes) at a spot in the surrounding SVG */
  pointAt(x: number, y: number) {
    this.point = { x, y };
  }
  stopPoint() {
    this.point = null;
  }
  lookAt(target: Point | null) {
    this.lookTarget = target;
  }
  bounce(times = 1) {
    this.queue += times;
  }
  cheer() {
    const t = now();
    this.queue += 3;
    this.cheerUntil = t + 1.5;
    this.happyUntil = t + 1.9;
  }
  wave(ms = 1500) {
    this.waveUntil = this.happyUntil = now() + ms / 1000;
  }
  smile(ms = 1200) {
    this.happyUntil = now() + ms / 1000;
  }
  /** move the mouth without audio, e.g. when speech could not be played */
  mime(ms = 2000) {
    this.talkUntil = now() + ms / 1000;
  }
  /** play one of the character's own moves (its animator knows them by name) */
  act(name: string, ms: number) {
    this.actName = name;
    this.actFrom = now();
    this.actUntil = this.actFrom + ms / 1000;
  }
  get acting() {
    return now() < this.actUntil;
  }

  private local(p: Point): Point {
    return { x: (p.x - this.x) / this.scale, y: (p.y - this.y) / this.scale };
  }

  update(dt: number, t: number) {
    const { shape, parts } = this;
    const gait = shape.gait ?? 'hop';

    // travel toward the target: hopping and rocking, striding, or leaning into a glide
    const dx = this.tx - this.x;
    const dy = this.ty - this.y;
    const dist = Math.hypot(dx, dy);
    let hopTarget = 0;
    let tiltTarget = 0;
    let amount = 0;
    if (dist > 1.5) {
      const step = Math.min(dist, Math.min(dist * 3 + 70, 330) * (gait === 'walk' ? 0.6 : 1) * this.scale * dt);
      this.x += (dx / dist) * step;
      this.y += (dy / dist) * step;
      this.phase += dt * (gait === 'walk' ? 9 : 11);
      amount = Math.min(1, dist / 30);
      if (gait === 'hop') {
        hopTarget = Math.abs(Math.sin(this.phase)) * 9 * amount;
        tiltTarget = ((dx / dist) * 6 + Math.sin(this.phase) * 6) * amount;
      } else if (gait === 'walk') {
        hopTarget = Math.abs(Math.cos(this.phase)) * 3 * amount;
        tiltTarget = (dx / dist) * 3 * amount;
      } else {
        tiltTarget = (dx / dist) * 11 * amount;
      }
    } else {
      this.phase = 0;
    }
    this.walk += (amount - this.walk) * ease(12, dt);
    this.dir += ((amount > 0 ? dx / dist : 0) - this.dir) * ease(8, dt);

    const mimed = t < this.talkUntil;
    const talking = this.speaking || mimed;
    const voice = this.speaking ? this.level : mimed ? Math.abs(Math.sin(t * 17)) * (0.5 + 0.3 * Math.sin(t * 5.3)) : 0;
    this.lv += (voice - this.lv) * ease(talking ? 28 : 12, dt);
    if (talking) tiltTarget += Math.sin(t * 1.3) * 2.5;
    this.hop += (hopTarget - this.hop) * ease(14, dt);
    this.tilt += (tiltTarget - this.tilt) * ease(14, dt);

    // bounce: ballistic jump, stretch in the air, squash on landing
    const spring = shape.spring ?? 430;
    if (this.queue > 0 && this.jump === 0 && this.vj === 0) {
      this.vj = spring;
      this.queue--;
    }
    let air = 0;
    if (this.vj !== 0 || this.jump > 0) {
      this.vj -= 1700 * dt;
      this.jump += this.vj * dt;
      air = -0.09 * Math.min(1, Math.abs(this.vj) / spring);
      if (this.jump <= 0) {
        this.jump = 0;
        this.vj = 0;
        this.vSquash += 3.4;
        air = 0;
      }
    }
    this.vSquash += (-320 * this.squash - 15 * this.vSquash) * dt;
    this.squash += this.vSquash * dt;
    // breathing, plus a pulse with each syllable
    const sq = (this.squash + air) * (shape.squash ?? 1) + Math.sin(t * 2.1) * 0.012 - this.lv * 0.035;
    const hover = gait === 'float' ? (shape.hover?.[0] ?? 16) + Math.sin(t * 1.9) * (shape.hover?.[1] ?? 4) : 0;
    const up = this.jump + this.hop + hover;
    this.lagged += (up - this.lagged) * ease(10, dt);
    const lag = (up - this.lagged) * 0.55;
    if (dt > 0) this.vy += ((up - this.lastUp) / dt - this.vy) * ease(20, dt);
    this.lastUp = up;

    // hands: held by the character's own move, else cheer, point, wave, talk with them, or float at rest
    const target = this.point && this.local(this.point);
    const cheering = t < this.cheerUntil;
    const waving = t < this.waveUntil;
    const held = this.pose.hands;
    const cheerAt = shape.cheer ?? [shape.hands.r[0] * 0.86, shape.hands.r[1] - 66];
    const waveAt = shape.wave ?? [shape.hands.r[0] + 2, shape.hands.r[1] - 60];
    const gesture = shape.gesture ?? 1;
    for (const side of SIDES) {
      const hand = this.hands[side];
      const sign = side === 'l' ? -1 : 1;
      const rest = shape.hands[side];
      const sx = sign * shape.shoulder;
      const sy = shape.shoulderY;
      let gx = rest[0];
      let gy = rest[1] + Math.sin(t * 1.7 + (sign > 0 ? 1.3 : 0)) * 3 * (shape.sway ?? 1);
      let rot = 0;
      let pointing = 0;
      const hold = held?.[side];
      if (hold) {
        [gx, gy] = hold;
        rot = hold[2] ?? 0;
      } else if (cheering) {
        gx = sign * cheerAt[0] + Math.sin(t * 16 + sign) * 5;
        gy = cheerAt[1];
      } else if (target && (target.x >= 0 ? 'r' : 'l') === side) {
        const vx = target.x - sx;
        const vy = target.y - sy;
        const len = Math.hypot(vx, vy) || 1;
        const reach = Math.max(Math.min(48, shape.arm ?? 48), Math.min(len - 24, shape.reach ?? 110));
        gx = sx + (vx / len) * reach;
        gy = sy + (vy / len) * reach;
        hand.ang = Math.atan2(vy, vx);
        pointing = 1;
      } else if (side === 'r' && waving) {
        gx = waveAt[0] + Math.sin(t * 13) * 13;
        gy = waveAt[1];
      } else if (talking) {
        // the hands take turns gesturing, lifting with the voice
        const lead = Math.floor(t / 1.3) % 2 === (side === 'l' ? 0 : 1);
        gy -= (lead ? 14 + this.lv * 30 : this.lv * 8) * gesture;
        gx -= lead ? sign * 6 * gesture : 0;
      }
      if (shape.arm) {
        const far = Math.hypot(gx - sx, gy - sy);
        if (far > shape.arm) {
          gx = sx + ((gx - sx) / far) * shape.arm;
          gy = sy + ((gy - sy) / far) * shape.arm;
        }
      }
      hand.x += (gx - hand.x) * ease(11, dt);
      hand.y += (gy - hand.y) * ease(11, dt);
      hand.p += (pointing - hand.p) * ease(9, dt);
      hand.rot += (rot - hand.rot) * ease(11, dt);
      if (hand.el) {
        const turn = hand.p > 0.02 ? (hand.ang * 180) / Math.PI : hand.rot;
        hand.el.setAttribute('transform', `translate(${hand.x} ${hand.y + lag}) rotate(${turn})`);
      }
      if (hand.finger) {
        hand.finger.setAttribute('transform', `scale(${Math.max(0.001, hand.p)} 1)`);
        hand.finger.style.visibility = hand.p > 0.03 ? 'visible' : 'hidden';
      }
    }

    // eyes follow what is being pointed at, else whatever lookAt was given
    const look = target ?? (this.lookTarget && this.local(this.lookTarget));
    let gx = 0;
    let gy = 0;
    if (look) {
      const len = Math.hypot(look.x, look.y) || 1;
      const max = Math.min(6, len * 0.08);
      gx = (look.x / len) * max;
      gy = (look.y / len) * max;
    }
    this.lx += (gx - this.lx) * ease(9, dt);
    this.ly += (gy - this.ly) * ease(9, dt);
    parts.face?.setAttribute('transform', `translate(${this.lx} ${this.ly})`);

    if (t > this.blinkAt + 0.13) this.blinkAt = t + 1.6 + Math.random() * 3.6;
    const blink = t > this.blinkAt ? 0.1 : 1;
    const happy = t < this.happyUntil;
    for (const eye of parts.eyes) {
      const [ex, ey] = (eye.dataset.o ?? '0,0').split(',');
      (eye.firstElementChild as SVGElement).style.display = happy ? 'none' : '';
      (eye.lastElementChild as SVGElement).style.display = happy ? '' : 'none';
      eye.setAttribute('transform', `translate(${ex} ${ey}) scale(1 ${happy ? 1 : blink}) translate(${-ex} ${-ey})`);
    }

    if (parts.smile) parts.smile.style.display = talking ? 'none' : '';
    if (parts.open) {
      parts.open.style.display = talking ? '' : 'none';
      const [shut, wide] = shape.mouth ?? [1.2, 8];
      if (talking) parts.open.setAttribute('ry', String(shut + this.lv * wide));
    }

    // the character's own parts, and whatever it asks of the body in return
    const acting = t < this.actUntil;
    this.pose =
      this.animate?.({
        t,
        dt,
        voice: this.lv,
        talking,
        happy,
        cheering,
        waving,
        pointing: target,
        moving: this.walk,
        dir: this.dir,
        stride: this.phase,
        air: up,
        vy: this.vy,
        tilt: this.tilt,
        look: { x: this.lx, y: this.ly },
        hands: { l: { x: this.hands.l.x, y: this.hands.l.y + lag }, r: { x: this.hands.r.x, y: this.hands.r.y + lag } },
        act: acting ? this.actName : null,
        actT: acting ? t - this.actFrom : 0,
        actP: acting ? Math.min(1, (t - this.actFrom) / (this.actUntil - this.actFrom)) : 0,
      }) ?? {};
    const { lift = 0, dx: shift = 0, lean = 0, spin = 0, grow = 1 } = this.pose;
    const [cx, cy] = shape.center ?? [0, -30];
    const turned = spin !== 0 || grow !== 1 ? ` translate(${cx} ${cy}) rotate(${spin}) scale(${grow}) translate(${-cx} ${-cy})` : '';

    this.root.setAttribute('transform', `translate(${this.x} ${this.y}) scale(${this.scale})`);
    parts.jump.setAttribute('transform', `translate(${shift} ${-(up + lift)})`);
    parts.tilt.setAttribute('transform', `rotate(${this.tilt + lean} 0 ${GROUND})${turned}`);
    parts.squash.setAttribute('transform', `translate(0 ${GROUND}) scale(${1 + sq * 0.8} ${1 - sq}) translate(0 ${-GROUND})`);
    parts.shadow.setAttribute('rx', String(shape.shadow * (1 - Math.min(0.5, Math.max(0, up + lift) / 130))));
  }
}
