/**
 * Animates a coach avatar's SVG parts. Nothing is a baked animation: every frame the rig
 * springs the body, hands, eyes and mouth toward wherever the calls below last sent them,
 * so the coach can be driven from code (moveTo, pointAt, bounce, cheer, wave, speaking).
 *
 * The avatar is drawn in its own units with the ground at y = 90 and x = 0 down its middle;
 * `x`, `y` and `scale` place it in the surrounding SVG. Parts are found by `data-av`.
 *
 * Every avatar has a shadow and the nested jump > tilt > squash groups. Hands, a face, eyes
 * and a mouth are driven when they are there. Whatever else a character has (a tail, a cap,
 * a jaw, a propeller) is its own business: its animator is handed a RigFrame each frame,
 * moves those parts itself, and can pose the body and hands in return. `act` starts one of
 * a character's own named moves, which its animator plays out.
 */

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
};

type Side = 'l' | 'r';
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

const GROUND = 90;
const SIDES: Side[] = ['l', 'r'];
export const now = () => performance.now() / 1000;
const ease = (rate: number, dt: number) => 1 - Math.exp(-dt * rate);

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
