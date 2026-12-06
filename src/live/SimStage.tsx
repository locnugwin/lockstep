import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useState, type Ref } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { BodyRig, LASER, loadBodyMesh, type BodyMesh, type ProstheticLevel } from '@/components/bodyRig';
import { gaitMetrics } from '@/pose/gaitMetrics';
import { LEG, LM, type Recording, type Side } from '@/pose/landmarks';
import { LiveLift, type LivePoseFeed } from '@/pose/liveLift';
import { toSceneFrames, type SceneFrame } from '@/pose/sceneFrames';
import { ElasticControls } from './elasticControls';
import type { BodyPart, DebriefSide, PagePoint, SimFlare, SimHandle } from './types';

/**
 * The 3D body of /live: one canvas that shows the walker live while the cameras run, then the
 * recorded walk as a replay the coach talks over (SimHandle: play / pause / flare / view /
 * project). It fills its container and follows it as it is resized.
 *
 * The floor moves under the legs. In the replay the body really travels (planted feet stay
 * put) and the camera follows it, so the grid streams past; live there is no position in the
 * room, so the grid is scrolled by the planted foot's motion instead.
 *
 * Drawn on demand: nothing is rendered while a paused replay, or a live view with no new
 * pose, sits idle.
 */

/** SimHandle, plus a few read-outs for tools (the /dev/sim playground) */
export interface SimStageHandle extends SimHandle {
  /** replay time (s) and whether it is running */
  time(): number;
  playing(): boolean;
  /** smoothed cost of a frame: our update, and the draw calls (ms, CPU side), and frames drawn so far */
  stats(): { update: number; render: number; frames: number; };
}

interface Props {
  ref?: Ref<SimHandle>;
  mode: 'live' | 'replay';
  feed: LivePoseFeed;
  recording: Recording | null;
  /** leg drawn as a prosthesis (default: the recording's) */
  prosthetic?: Side | null;
  level?: ProstheticLevel;
  /** sizes the stage (default: fills its parent, rounded) */
  className?: string;
  /** fading trails behind the ankles in the replay */
  trails?: boolean;
}

const BG = '#030806';
const D2R = Math.PI / 180;
/** half the vertical field of view (the 40° the replay has always had)... */
const TAN_V = Math.tan(20 * D2R);
/** ...narrowed in a wide, short stage so the view never gets wider than this (the grid would smear) */
const TAN_H_MAX = Math.tan(42 * D2R);
/** what the camera looks at, and half of what must fit top to bottom (m) */
const LOOK_Y = 0.56;
const BODY_HALF_H = 0.66;
/** camera framings, relative to the way the walker faces (azimuth toward their right) */
const VIEWS = {
  angle: { azimuth: 0.9, polar: 1.36, halfWidth: 0.46 },
  side: { azimuth: Math.PI / 2 - 0.1, polar: 1.48, halfWidth: 0.56 },
  front: { azimuth: 0.12, polar: 1.46, halfWidth: 0.38 },
} as const;
type View = keyof typeof VIEWS;

/** seconds over which a pose eases into the next after a cut (loop restart, seek, live → replay) */
const BLEND_S = 0.3;
/** the camera follows the walker's steady pace exactly (learned over the first), and closes any gap over the second (s) */
const PACE_S = 0.4;
const FOLLOW_S = 0.3;
/** how fast the camera swings round when the walker turns back (1/s) */
const SWING_W = 4.2;
/** the floor pattern repeats every this many metres, so its scroll can wrap and run forever */
const FLOOR_PERIOD = 8;
const PRINTS = 8;
/** a landing ripple lasts this long (s) */
const RIPPLE_S = 0.9;
/** live: a foot must be this much lower (m) than the planted one to take over */
const CONTACT_SWITCH = 0.012;
/** live: fastest believable floor speed (m/s), smoothing (s), and below this it is standing still */
const GROUND_MAX = 2.6;
const GROUND_SMOOTH_S = 0.14;
const GROUND_REST = 0.05;
const TRAIL_SAMPLES = 56;
const TRAIL_SECONDS = 1.3;

const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const smooth01 = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------------------
// The recorded walk, ready to play
// ---------------------------------------------------------------------------
interface Walk {
  frames: SceneFrame[];
  duration: number;
  /** the walk itself, without the setup before it: what plays by default */
  range: [number, number];
  /** heel strikes, in time order */
  strikes: { t: number; side: Side; }[];
  /** which way the walker faces (radians about y, 0 = +x): constant over each pass, until `until` */
  headings: { until: number; angle: number; }[];
  /** -1 when the skeleton came out mirrored (its left leg is on the right of the way it walks) */
  leftSign: 1 | -1;
}

function headingAt(w: Walk, t: number) {
  for (const h of w.headings) if (t < h.until) return h.angle;
  return w.headings[w.headings.length - 1].angle;
}

function prepareWalk(rec: Recording, prosthetic: Side | null): Walk | null {
  const gait = gaitMetrics(rec, prosthetic);
  const frames = toSceneFrames(rec, true, { prosthetic, gait });
  if (frames.length < 2) return null;
  const duration = frames[frames.length - 1].t;
  const to = Math.min(duration, gait.end + 0.5);
  const range: [number, number] = to > gait.start + 0.5 ? [gait.start, to] : [0, duration];

  // one heading per pass (scene z is the recording's -z), switching halfway through the turn between
  const headings: Walk['headings'] = [];
  gait.passes.forEach((p, i) => {
    let angle = Math.atan2(-p.heading[1], p.heading[0]);
    const prev = headings[i - 1];
    if (prev) angle = prev.angle + wrapPi(angle - prev.angle);
    const next = gait.passes[i + 1];
    headings.push({ until: next ? (p.t1 + next.t0) / 2 : Infinity, angle });
  });
  if (!headings.length) {
    // no clean pass: the way the feet point on the whole
    let x = 0;
    let z = 0;
    for (const f of frames) {
      x += f.p[LM.L_TOE].x + f.p[LM.R_TOE].x - f.p[LM.L_HEEL].x - f.p[LM.R_HEEL].x;
      z += f.p[LM.L_TOE].z + f.p[LM.R_TOE].z - f.p[LM.L_HEEL].z - f.p[LM.R_HEEL].z;
    }
    headings.push({ until: Infinity, angle: Math.atan2(z, x) });
  }
  const walk: Walk = { frames, duration, range, strikes: [], headings, leftSign: 1 };
  let vote = 0;
  for (const f of frames) {
    const a = headingAt(walk, f.t);
    // the left hip should be to the left of the heading (cos a, sin a), which is (sin a, -cos a)
    vote += Math.sign((f.p[LM.L_HIP].x - f.p[LM.R_HIP].x) * Math.sin(a) - (f.p[LM.L_HIP].z - f.p[LM.R_HIP].z) * Math.cos(a));
  }
  walk.leftSign = vote >= 0 ? 1 : -1;
  for (const e of gait.events) if (e.kind === 'heelStrike') walk.strikes.push({ t: e.t, side: e.side });
  return walk;
}

/** index of the frame at or before t, and (in `mix`) how far toward the next one t is */
let mix = 0;
function locate(frames: SceneFrame[], t: number) {
  let lo = 0;
  let hi = frames.length - 1;
  if (t <= frames[0].t) hi = 0;
  else if (t >= frames[hi].t) lo = hi;
  else
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].t <= t) lo = mid;
      else hi = mid;
    }
  const a = frames[lo];
  const b = frames[hi];
  mix = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return lo;
}

/** the pose at time t, written into `out` */
function sample(frames: SceneFrame[], t: number, out: THREE.Vector3[]) {
  const lo = locate(frames, t);
  const a = frames[lo].p;
  const b = frames[Math.min(frames.length - 1, lo + 1)].p;
  for (let i = 0; i < out.length; i++) out[i].lerpVectors(a[i], b[i], mix);
}

/** replay clock: loops [from, to] */
class PlaybackClock {
  t = 0;
  playing = false;
  speed = 1;
  from = 0;
  to = 0;
  /** the time moved other than by playing on (the loop restarted, or a seek): the scene re-joins */
  jumped = false;

  advance(dt: number) {
    if (!this.playing || this.to <= this.from) return;
    this.t += dt * this.speed;
    if (this.t > this.to) {
      this.t = this.from + ((this.t - this.to) % (this.to - this.from));
      this.jumped = true;
    }
  }

  loop(from: number, to: number, speed: number) {
    // already going round this stretch: carry on rather than start it again
    const same = this.playing && Math.abs(from - this.from) < 1e-3 && Math.abs(to - this.to) < 1e-3 && this.t >= from && this.t <= to;
    this.from = from;
    this.to = to;
    this.speed = speed;
    this.playing = true;
    if (!same) this.seek(from);
  }

  seek(t: number) {
    if (t === this.t) return;
    this.t = t;
    this.jumped = true;
  }
}

// ---------------------------------------------------------------------------
// The floor: the laser grid, drawn by one shader so it can scroll, fade round the walker at
// any aspect ratio, and show where feet have landed
// ---------------------------------------------------------------------------
const FLOOR_VERT = /* glsl */ `
varying vec2 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const FLOOR_FRAG = /* glsl */ `
uniform vec2 uScroll;   // how far the ground has moved under the scene (wrapped to the pattern)
uniform vec2 uCenter;   // the walker
uniform float uFade;    // the floor has faded out this far from them (m)
uniform float uTime;
uniform vec3 uCell;
uniform vec3 uSection;
uniform vec3 uPrint;
uniform vec4 uPrints[${PRINTS}];    // xy: where a foot landed (world xz), z: when, w: 0 = unused
uniform vec2 uPrintDir[${PRINTS}];  // the way that foot pointed
varying vec2 vWorld;

float gridLines(vec2 c, float size, float thickness) {
  vec2 r = c / size;
  vec2 w = fwidth(r);
  vec2 g = abs(fract(r - 0.5) - 0.5) / w;
  float line = 1.0 - min(min(g.x, g.y) + 1.0 - thickness, 1.0);
  // lines closer together than a couple of pixels would smear into a haze: let them go
  return line * (1.0 - smoothstep(0.12, 0.5, max(w.x, w.y)));
}
float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 c = vWorld - uScroll;
  float d = distance(vWorld, uCenter);
  float fade = pow(1.0 - min(d / uFade, 1.0), 1.5);

  float cell = gridLines(c, 0.1, 1.0);
  float section = gridLines(c, 0.5, 2.0);
  vec3 lineColor = mix(uCell, uSection, min(1.0, 2.0 * section));
  float lines = min(1.0, cell + section);
  lines = mix(0.75 * lines, lines, section) * fade;

  // a few tiles faintly lit, so the eye has something to follow as the floor streams past
  vec2 tile = c / 0.5;
  vec2 inTile = abs(fract(tile) - 0.5);
  float lit = step(0.87, hash(mod(floor(tile), ${(FLOOR_PERIOD / 0.5).toFixed(1)})));
  float tiles = lit * 0.06 * (1.0 - smoothstep(0.42, 0.5, max(inTile.x, inTile.y))) * fade;

  // a soft pool of light under the walker
  float pool = exp(-d * d * 1.3) * 0.07;

  // where feet landed: a ripple spreading out, and the sole's print fading behind
  float prints = 0.0;
  for (int i = 0; i < ${PRINTS}; i++) {
    vec4 p = uPrints[i];
    float age = uTime - p.z;
    if (p.w <= 0.0 || age < 0.0 || age > 3.4) continue;
    vec2 q = vWorld - p.xy;
    vec2 dir = uPrintDir[i];
    vec2 l = vec2(dot(q, dir), dot(q, vec2(-dir.y, dir.x)));
    float sole = 1.0 - smoothstep(0.03, 0.055, length(vec2(max(abs(l.x) - 0.075, 0.0), l.y)));
    prints += sole * 0.26 * (1.0 - smoothstep(0.4, 3.4, age));
    float ring = 1.0 - smoothstep(0.0, 0.006 + 0.014 * age, abs(length(q) - 0.07 - 0.5 * age));
    prints += ring * 0.3 * (1.0 - smoothstep(0.0, ${RIPPLE_S.toFixed(2)}, age));
  }
  prints *= min(1.0, fade * 3.0);

  float a = clamp(lines + tiles + pool + prints, 0.0, 1.0);
  vec3 rgb = (lineColor * lines + uSection * (tiles + pool) + uPrint * prints) / max(a, 1e-4);
  gl_FragColor = vec4(rgb, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

class Floor {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  /** how far the ground has moved under the scene (m), kept within one pattern */
  private readonly scroll = new THREE.Vector2();
  private readonly prints: THREE.Vector4[];
  private readonly dirs: THREE.Vector2[];
  private next = 0;
  /** when the last foot landed (floor clock, s) */
  lastPrint = -10;

  constructor() {
    this.prints = Array.from({ length: PRINTS }, () => new THREE.Vector4(0, 0, 0, 0));
    this.dirs = Array.from({ length: PRINTS }, () => new THREE.Vector2(1, 0));
    const material = new THREE.ShaderMaterial({
      vertexShader: FLOOR_VERT,
      fragmentShader: FLOOR_FRAG,
      uniforms: {
        uScroll: { value: this.scroll },
        uCenter: { value: new THREE.Vector2() },
        uFade: { value: 9 },
        uTime: { value: 0 },
        uCell: { value: new THREE.Color('#166534') },
        uSection: { value: new THREE.Color('#4ade80') },
        uPrint: { value: new THREE.Color('#86f7b4') },
        uPrints: { value: this.prints },
        uPrintDir: { value: this.dirs },
      },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -1;
  }

  /** each frame: keep the floor under the walker */
  place(x: number, z: number, fade: number, time: number) {
    const u = this.mesh.material.uniforms;
    (u.uCenter.value as THREE.Vector2).set(x, z);
    u.uFade.value = fade;
    u.uTime.value = time;
    this.mesh.position.set(x, 0, z);
    this.mesh.scale.setScalar(2 * fade + 1);
  }

  /** the ground (and the prints on it) slides by (dx, dz) */
  slide(dx: number, dz: number) {
    const s = this.scroll;
    s.set((((s.x + dx) % FLOOR_PERIOD) + FLOOR_PERIOD) % FLOOR_PERIOD, (((s.y + dz) % FLOOR_PERIOD) + FLOOR_PERIOD) % FLOOR_PERIOD);
    for (let i = 0; i < PRINTS; i++) {
      this.prints[i].x += dx;
      this.prints[i].y += dz;
    }
  }

  /**
   * The scene cut to another moment: the walker was at (ox, oz) and is now at (nx, nz), turned by
   * `turn`. Carry the ground along so the grid under them does not jump (it looks the same
   * after any quarter turn), and the prints with it.
   */
  rejoin(ox: number, oz: number, nx: number, nz: number, turn: number) {
    const s = this.scroll;
    // the pattern point under the old spot, turned by the nearest quarter turn, goes under the new one
    let ux = ox - s.x;
    let uz = oz - s.y;
    for (let i = ((Math.round(turn / (Math.PI / 2)) % 4) + 4) % 4; i > 0; i--) {
      const x = ux;
      ux = -uz;
      uz = x;
    }
    s.set(0, 0);
    this.slide(nx - ux, nz - uz);
    const cos = Math.cos(turn);
    const sin = Math.sin(turn);
    for (let i = 0; i < PRINTS; i++) {
      // (slide carried the prints along with the scroll: put them where they belong outright)
      const p = this.prints[i];
      const dx = p.x - (nx - ux) - ox;
      const dz = p.y - (nz - uz) - oz;
      p.x = nx + dx * cos - dz * sin;
      p.y = nz + dx * sin + dz * cos;
      const d = this.dirs[i];
      d.set(d.x * cos - d.y * sin, d.x * sin + d.y * cos);
    }
  }

  /** a foot landed at (x, z), pointing along (dx, dz) */
  print(x: number, z: number, dx: number, dz: number, time: number) {
    const l = Math.hypot(dx, dz);
    if (l < 1e-4) return;
    this.prints[this.next].set(x, z, time, 1);
    this.dirs[this.next].set(dx / l, dz / l);
    this.next = (this.next + 1) % PRINTS;
    this.lastPrint = time;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

/** a fading line behind an ankle (replay) */
function makeTrail(color: string) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL_SAMPLES * 3), 3));
  const base = new THREE.Color(color);
  const colors = new Float32Array(TRAIL_SAMPLES * 3);
  for (let s = 0; s < TRAIL_SAMPLES; s++) {
    const fade = Math.pow(1 - s / TRAIL_SAMPLES, 1.6) * 0.8;
    colors.set([base.r * fade, base.g * fade, base.b * fade], s * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
  line.frustumCulled = false;
  line.visible = false;
  return line;
}

// ---------------------------------------------------------------------------
// The simulation: everything in the scene and how it moves, outside React
// ---------------------------------------------------------------------------
const FEET = [LEG.left.heel, LEG.left.toe, LEG.right.heel, LEG.right.toe];
const SIDES = ['left', 'right'] as const;
const vec = () => new THREE.Vector3();
const scratch = vec();

class Sim {
  readonly root = new THREE.Group();
  readonly fog = new THREE.Fog(BG, 4, 11);
  readonly handle: SimStageHandle;
  /** told when the live body appears / disappears, and when the user takes hold of the view */
  private onSeen: ((seen: boolean) => void) | null = null;
  private onGrab: (() => void) | null = null;

  private readonly clock = new PlaybackClock();
  private readonly floor = new Floor();
  private readonly trails = [makeTrail(LASER.left), makeTrail(LASER.right)];
  private showTrails = true;
  private rig: BodyRig | null = null;
  private flare: SimFlare | null = null;
  private controls: ElasticControls | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private el: HTMLElement | null = null;
  private invalidate: () => void = () => {};
  private readonly reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  private mode: 'live' | 'replay' = 'live';
  private walk: Walk | null = null;
  private feed: LivePoseFeed | null = null;
  private readonly lift = new LiveLift();
  private feedVersion = -1;
  private seen = false;

  /** the pose: as tracked / recorded, as drawn (easing in after a cut), and what it eases from */
  private readonly pts = Array.from({ length: 33 }, vec);
  private readonly shown = Array.from({ length: 33 }, vec);
  private readonly from = Array.from({ length: 33 }, vec);
  private blend = 0;
  /** something has been drawn to ease from */
  private hasPose = false;
  /** the scene must re-join at the next pose (mode or recording changed) */
  private cut = true;
  private drawnT = NaN;
  private prevT = 0;
  private trailFrom = 0;
  /** hip centre over the floor, of the last pose */
  private hipX = 0;
  private hipZ = 0;
  /** the floor point the camera follows: the hips, without their surge at every step */
  private readonly anchor = new THREE.Vector2();
  /** the walker's steady pace (m/s), and where the hips were last frame */
  private readonly pace = new THREE.Vector2();
  private readonly hipWas = new THREE.Vector2();
  /** the way the walker faces: where it is heading, and the camera's eased copy */
  private headingGoal = 0;
  private heading = 0;
  private headingV = 0;

  /** live: which foot is planted, where each foot was last pose, the floor's speed */
  private stance: Side = 'left';
  private readonly footWas = { left: new THREE.Vector2(), right: new THREE.Vector2() };
  private haveFeet = false;
  private readonly ground = new THREE.Vector2();
  private poseT = 0;
  private poseWall = 0;
  /** live: smoothed toe-ahead-of-heel direction, for which way they face */
  private facing = 1;

  private view: View = 'angle';
  private viewSide: DebriefSide | null = null;
  private prosthetic: Side | null = null;
  private width = 1;
  private height = 1;
  private fit = 2;

  private readonly t0 = performance.now();
  private readonly viewProjection = new THREE.Matrix4();
  /** the canvas on the page (client px), cached between resizes and scrolls */
  private readonly rect = { left: 0, top: 0, width: 1, height: 1 };
  private rectAt = 0;
  /** CSS transitions / animations running on something that contains the stage: it may be moving */
  private moving = 0;
  private readonly points: PagePoint[] = Array.from({ length: 8 }, () => ({ x: 0, y: 0 }));
  private pointAt = 0;
  private readonly perf = { update: 0, render: 0, frames: 0 };
  /** the last frame asked for another (so frames are coming back to back) */
  private continuous = false;
  private readonly slow = { ms: 16, run: 0, told: false };

  constructor() {
    this.root.add(this.floor.mesh, ...this.trails);
    this.handle = {
      play: (range, speed) => this.play(range ?? null, speed),
      pause: (at) => this.pause(at),
      resume: () => {
        this.clock.playing = true;
        this.invalidate();
      },
      setFlare: (flare) => {
        this.flare = flare;
        this.applyFlare();
        this.invalidate();
      },
      setView: (view, side) => this.setView(view, side ?? null, true),
      project: (part, side) => this.project(part, side),
      time: () => this.clock.t,
      playing: () => this.mode === 'replay' && this.clock.playing,
      stats: () => this.perf,
    };
  }

  // ------------------------------------------------------------------ set-up
  /** the canvas is there: take the camera and listen for the user; returns the undo */
  attach(camera: THREE.PerspectiveCamera, el: HTMLElement, invalidate: () => void) {
    this.camera = camera;
    this.el = el;
    this.invalidate = invalidate;
    const controls = new ElasticControls(camera, el, invalidate);
    controls.onGrab = () => this.onGrab?.();
    controls.onReset = () => this.setView(this.view, this.viewSide, true);
    this.controls = controls;
    this.setView(this.view, this.viewSide, false);

    // where the canvas is on the page, for project(): measured on resize / scroll, and every
    // frame while something around it is animating
    const measure = () => this.measure();
    const started = (e: Event) => {
      if (e.target instanceof Node && e.target.contains(el)) this.moving++;
    };
    const ended = (e: Event) => {
      if (e.target instanceof Node && e.target.contains(el)) {
        this.moving = Math.max(0, this.moving - 1);
        this.measure();
      }
    };
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    const starts = ['transitionrun', 'animationstart'] as const;
    const ends = ['transitionend', 'transitioncancel', 'animationend', 'animationcancel'] as const;
    for (const n of starts) document.addEventListener(n, started);
    for (const n of ends) document.addEventListener(n, ended);
    this.measure();
    invalidate();
    return () => {
      controls.dispose();
      this.controls = null;
      this.camera = null;
      this.el = null;
      this.invalidate = () => {};
      this.moving = 0;
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, { capture: true });
      for (const n of starts) document.removeEventListener(n, started);
      for (const n of ends) document.removeEventListener(n, ended);
    };
  }

  setBody(mesh: BodyMesh, prosthetic: Side | null, level: ProstheticLevel) {
    if (this.rig) {
      this.root.remove(this.rig.group);
      this.rig.dispose();
    }
    this.prosthetic = prosthetic;
    this.rig = new BodyRig(mesh, 'laser', { ghost: false, opacity: 0.95, prosthetic, level });
    this.rig.reducedMotion = this.reducedMotion;
    this.rig.setVisible(false);
    this.root.add(this.rig.group);
    this.applyFlare();
    // draw the new body in the pose the old one had
    this.drawnT = NaN;
    this.feedVersion = -1;
    this.invalidate();
  }

  setFeed(feed: LivePoseFeed) {
    this.feed = feed;
    this.feedVersion = -1;
    this.lift.reset();
    this.invalidate();
    // the tracker asks for a frame whenever it has a new pose
    return feed.listen(() => {
      if (this.mode === 'live') this.invalidate();
    });
  }

  setWalk(walk: Walk | null) {
    this.walk = walk;
    this.cut = true;
    this.drawnT = NaN;
    // a new recording: play the walk itself, round and round
    if (walk) {
      this.clock.playing = false;
      this.clock.loop(walk.range[0], walk.range[1], 1);
    }
    this.invalidate();
  }

  setMode(mode: 'live' | 'replay') {
    if (mode === this.mode) return;
    this.mode = mode;
    this.cut = true;
    this.drawnT = NaN;
    this.feedVersion = -1;
    if (mode === 'live') this.lift.reset();
    else if (this.seen) {
      this.seen = false;
      this.onSeen?.(false);
    }
    this.invalidate();
  }

  listen(onSeen: (seen: boolean) => void, onGrab: () => void) {
    this.onSeen = onSeen;
    this.onGrab = onGrab;
  }

  /** frames have been coming slowly for a while (delta: seconds since the last one): say so, once */
  tooSlow(delta: number) {
    const s = this.slow;
    if (s.told || !this.continuous || delta < 0.003 || delta > 0.2) return false;
    s.ms += (delta * 1000 - s.ms) * 0.05;
    s.run = s.ms > 25 ? s.run + 1 : 0;
    return (s.told = s.run > 90);
  }

  setTrails(on: boolean) {
    this.showTrails = on;
    this.invalidate();
  }

  /** the stage's size (CSS px) changed: keep the legs filling it */
  resize(width: number, height: number) {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.frameBody(false);
    this.measure();
  }

  dispose() {
    this.rig?.dispose();
    this.floor.dispose();
    for (const t of this.trails) {
      t.geometry.dispose();
      (t.material as THREE.Material).dispose();
    }
  }

  noteRender(ms: number) {
    this.perf.render += (ms - this.perf.render) * 0.05;
    this.perf.frames++;
  }

  // ------------------------------------------------------------------ SimHandle
  private play(range: [number, number] | null, speed?: number) {
    const w = this.walk;
    if (!w) return;
    if (range) {
      const t0 = Math.min(Math.max(0, range[0]), Math.max(0, w.duration - 0.2));
      this.clock.loop(t0, Math.min(w.duration, Math.max(range[1], t0 + 0.2)), speed ?? 0.5);
    } else this.clock.loop(w.range[0], w.range[1], speed ?? 1);
    this.invalidate();
  }

  private pause(at?: number) {
    this.clock.playing = false;
    if (at !== undefined && this.walk) this.clock.seek(Math.min(this.walk.duration, Math.max(0, at)));
    this.invalidate();
  }

  private applyFlare() {
    const f = this.flare;
    this.rig?.setFlare(f ? f.part : null, f?.side ?? null, f?.level ?? 0);
  }

  private setView(view: View, side: DebriefSide | null, glide: boolean) {
    this.view = view;
    this.viewSide = side;
    const c = this.controls;
    if (!c) return;
    if (glide && c.grabbed) return;
    const v = VIEWS[view];
    // toward the leg in question: the walker's right is at +azimuth (unless the skeleton is mirrored)
    const leftSign = this.mode === 'replay' && this.walk ? this.walk.leftSign : 1;
    const toward = (side ?? this.prosthetic ?? 'right') === 'left' ? -leftSign : leftSign;
    this.frameBody(glide);
    if (glide) c.glideTo(v.azimuth * toward, v.polar, LOOK_Y);
    else c.jumpTo(v.azimuth * toward, v.polar, LOOK_Y);
  }

  /** field of view and camera distance for the stage's shape, so the legs fill it without clipping */
  private frameBody(keepDistance: boolean) {
    const cam = this.camera;
    if (!cam) return;
    const aspect = this.width / this.height;
    const tanV = Math.min(TAN_V, TAN_H_MAX / aspect);
    cam.fov = (2 * Math.atan(tanV)) / D2R;
    cam.aspect = aspect;
    cam.updateProjectionMatrix();
    this.fit = 1.04 * Math.max(BODY_HALF_H / tanV, VIEWS[this.view].halfWidth / (tanV * aspect));
    this.controls?.setFrame(this.height, this.fit, keepDistance);
  }

  private measure() {
    const el = this.el;
    if (!el) return;
    const r = el.getBoundingClientRect();
    this.rect.left = r.left;
    this.rect.top = r.top;
    this.rect.width = r.width;
    this.rect.height = r.height;
    this.rectAt = performance.now();
  }

  /**
   * Where a body part is on the page right now. Called every frame by the avatar, so nothing is
   * allocated: the point returned is one of a few that are reused (read it, don't keep it).
   * A part outside the stage is reported at the stage's edge.
   */
  private project(part: BodyPart, side: DebriefSide | null): PagePoint | null {
    const rig = this.rig;
    if (!rig || !rig.drawn || !this.el) return null;
    if (!rig.jointWorld(part, side, scratch)) return null;
    const e = this.viewProjection.elements;
    if (e[3] * scratch.x + e[7] * scratch.y + e[11] * scratch.z + e[15] <= 0) return null; // behind the camera
    scratch.applyMatrix4(this.viewProjection);
    if (this.moving > 0 && performance.now() - this.rectAt > 12) this.measure();
    const r = this.rect;
    const out = this.points[(this.pointAt = (this.pointAt + 1) & 7)];
    out.x = r.left + Math.min(1, Math.max(0, scratch.x * 0.5 + 0.5)) * r.width;
    out.y = r.top + Math.min(1, Math.max(0, 0.5 - scratch.y * 0.5)) * r.height;
    return out;
  }

  // ------------------------------------------------------------------ every frame
  /** Advance by dt seconds and place everything; asks for another frame while anything moves. */
  frame(dtRaw: number) {
    const started = performance.now();
    const dt = Math.min(0.1, Math.max(0, dtRaw));
    const time = (started - this.t0) / 1000;
    const replay = this.mode === 'replay' && this.walk !== null;
    let more = false;

    const rig = this.rig;
    if (rig) more = replay ? this.stepReplay(rig, dt, time) : this.stepLive(rig, dt, time);

    // the camera's floor point moves at the walker's steady pace and eases onto the hips: they
    // stay centred while walking, and the surge of each step shows against a floor that streams evenly
    if (dt > 0) {
      const k = 1 - Math.exp(-dt / PACE_S);
      this.pace.x += ((this.hipX - this.hipWas.x) / dt - this.pace.x) * k;
      this.pace.y += ((this.hipZ - this.hipWas.y) / dt - this.pace.y) * k;
      const c = 1 - Math.exp(-dt / FOLLOW_S);
      this.anchor.x += this.pace.x * dt + (this.hipX - this.anchor.x) * c;
      this.anchor.y += this.pace.y * dt + (this.hipZ - this.anchor.y) * c;
    }
    this.hipWas.set(this.hipX, this.hipZ);
    if (Math.abs(this.hipX - this.anchor.x) + Math.abs(this.hipZ - this.anchor.y) > 1e-3 || this.pace.lengthSq() > 1e-6) more = true;

    // ...and swings round with them when they turn back (critically damped)
    {
      const e = Math.exp(-SWING_W * dt);
      const d = this.heading - this.headingGoal;
      const j = (this.headingV + SWING_W * d) * dt;
      this.heading = this.headingGoal + (d + j) * e;
      this.headingV = (this.headingV - SWING_W * j) * e;
      if (Math.abs(d) > 1e-3 || Math.abs(this.headingV) > 1e-3) more = true;
    }

    const c = this.controls;
    let distance = this.fit;
    if (c) {
      c.anchor.set(this.anchor.x, 0, this.anchor.y);
      c.heading = this.heading;
      if (c.update(dt)) more = true;
      distance = c.distance;
    }
    // fog and the floor's fade keep their distance from wherever the camera is
    this.fog.near = distance + 2.5;
    this.fog.far = distance + 10;
    this.floor.place(this.anchor.x, this.anchor.y, Math.max(8, distance * 1.5), time);
    if (replay && time - this.floor.lastPrint < RIPPLE_S) more = true;

    if (rig) {
      if (rig.tick(dt)) more = true;
      this.drawTrails(replay && rig.drawn);
    }
    const cam = this.camera;
    if (cam) this.viewProjection.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse.copy(cam.matrixWorld).invert());

    this.continuous = more;
    if (more) this.invalidate();
    this.perf.update += (performance.now() - started - this.perf.update) * 0.05;
  }

  /** the recorded walk at the clock's time; true while it is playing */
  private stepReplay(rig: BodyRig, dt: number, time: number): boolean {
    const w = this.walk!;
    const c = this.clock;
    c.advance(dt);
    const cut = c.jumped || this.cut;
    if (c.t !== this.drawnT || cut || this.blend > 0) {
      const p = this.pts;
      sample(w.frames, c.t, p);
      const hx = (p[LM.L_HIP].x + p[LM.R_HIP].x) / 2;
      const hz = (p[LM.L_HIP].z + p[LM.R_HIP].z) / 2;
      const heading = headingAt(w, c.t);
      if (cut) {
        this.rejoin(hx, hz, heading);
        this.trailFrom = c.t;
        // the pace they keep from here on (over the next half second of the walk), so the camera is in step at once
        const ahead = Math.min(w.duration, c.t + 0.5);
        if (c.playing && ahead > c.t + 0.05) {
          const f = w.frames[locate(w.frames, ahead)].p;
          const k = c.speed / (ahead - c.t);
          this.pace.set(((f[LM.L_HIP].x + f[LM.R_HIP].x) / 2 - hx) * k, ((f[LM.L_HIP].z + f[LM.R_HIP].z) / 2 - hz) * k);
        } else this.pace.set(0, 0);
      } else {
        this.headingGoal = heading;
        // feet that landed since the last frame leave a print
        if (c.playing)
          for (let i = 0; i < w.strikes.length && w.strikes[i].t <= c.t; i++)
            if (w.strikes[i].t > this.prevT) this.printFoot(p, w.strikes[i].side, time);
      }
      c.jumped = false;
      this.cut = false;
      this.hipX = hx;
      this.hipZ = hz;
      this.prevT = this.drawnT = c.t;
      rig.update(this.ease(p, dt));
    }
    return c.playing || this.blend > 0;
  }

  /** the live pose when the tracker has a new one; the floor scrolls with the planted foot */
  private stepLive(rig: BodyRig, dt: number, time: number): boolean {
    const feed = this.feed;
    const p = this.pts;
    const now = performance.now();
    if (feed && feed.version !== this.feedVersion) {
      this.feedVersion = feed.version;
      const world = this.lift.update(feed);
      if (!!world !== this.seen) {
        this.seen = !!world;
        this.onSeen?.(this.seen);
      }
      if (!world) {
        rig.setVisible(false);
        this.hasPose = false;
        this.haveFeet = false;
        this.ground.set(0, 0);
        return false;
      }
      // MediaPipe world (y down, left +z) → three.js (y up), feet on the floor
      for (let i = 0; i < p.length; i++) p[i].set(world[i].x, -world[i].y, -world[i].z);
      let floor = Infinity;
      for (let i = 0; i < FEET.length; i++) floor = Math.min(floor, p[FEET[i]].y);
      for (let i = 0; i < p.length; i++) p[i].y -= floor;
      const hx = (p[LM.L_HIP].x + p[LM.R_HIP].x) / 2;
      const hz = (p[LM.L_HIP].z + p[LM.R_HIP].z) / 2;

      // which way they face: with two cameras the body is in the room's frame and turns round
      const toes = p[LM.L_TOE].x + p[LM.R_TOE].x - p[LM.L_HEEL].x - p[LM.R_HEEL].x;
      this.facing += (Math.sign(toes) * Math.min(1, Math.abs(toes) / 0.1) - this.facing) * 0.12;
      const liveHeading = this.facing < -0.4 ? Math.PI : this.facing > 0.4 ? 0 : Math.abs(wrapPi(this.headingGoal)) > Math.PI / 2 ? Math.PI : 0;
      if (this.cut) {
        this.rejoin(hx, hz, liveHeading);
        this.haveFeet = false;
        this.ground.set(0, 0);
      } else this.headingGoal += wrapPi(liveHeading - this.headingGoal);
      this.cut = false;
      this.hipX = hx;
      this.hipZ = hz;

      this.groundSpeed(p, hx, hz, feed.views.side?.t ?? now / 1000, time);
      this.poseWall = now;
      rig.update(this.ease(p, dt));
    } else if (now - this.poseWall > 250) {
      // no new pose for a while: the floor coasts to a stop
      this.ground.multiplyScalar(Math.exp(-dt / 0.2));
    }
    // the ground under a standing person stays still
    const speed = this.ground.length();
    const go = smooth01((speed - GROUND_REST * 0.6) / (GROUND_REST * 1.4));
    if (rig.drawn && go > 0) this.floor.slide(this.ground.x * go * dt, this.ground.y * go * dt);
    return this.blend > 0;
  }

  /**
   * Live floor speed: the lower foot is planted, so the way it moves relative to the hips is
   * the way the ground moves. Smoothed and clamped; a new planted foot leaves a print.
   */
  private groundSpeed(p: THREE.Vector3[], hx: number, hz: number, t: number, time: number) {
    const was = this.footWas;
    const dtPose = Math.min(0.25, Math.max(1 / 120, t - this.poseT));
    this.poseT = t;
    const lowL = Math.min(p[LEG.left.heel].y, p[LEG.left.toe].y);
    const lowR = Math.min(p[LEG.right.heel].y, p[LEG.right.toe].y);
    const other: Side = this.stance === 'left' ? 'right' : 'left';
    const landed = (other === 'left' ? lowL : lowR) < (other === 'left' ? lowR : lowL) - CONTACT_SWITCH;
    if (landed) {
      this.stance = other;
      if (this.haveFeet) this.printFoot(p, other, time);
    }
    const l = LEG[this.stance];
    const fx = (p[l.heel].x + p[l.toe].x) / 2 - hx;
    const fz = (p[l.heel].z + p[l.toe].z) / 2 - hz;
    if (this.haveFeet) {
      let vx = (fx - was[this.stance].x) / dtPose;
      let vz = (fz - was[this.stance].y) / dtPose;
      // mostly along the way they walk: sideways foot motion is sway and noise
      const cos = Math.cos(this.headingGoal);
      const sin = Math.sin(this.headingGoal);
      const along = vx * cos + vz * sin;
      const across = (-vx * sin + vz * cos) * 0.4;
      vx = along * cos - across * sin;
      vz = along * sin + across * cos;
      const v = Math.hypot(vx, vz);
      if (v > GROUND_MAX) {
        vx *= GROUND_MAX / v;
        vz *= GROUND_MAX / v;
      }
      const k = 1 - Math.exp(-dtPose / GROUND_SMOOTH_S);
      this.ground.x += (vx - this.ground.x) * k;
      this.ground.y += (vz - this.ground.y) * k;
    }
    was.left.set((p[LEG.left.heel].x + p[LEG.left.toe].x) / 2 - hx, (p[LEG.left.heel].z + p[LEG.left.toe].z) / 2 - hz);
    was.right.set((p[LEG.right.heel].x + p[LEG.right.toe].x) / 2 - hx, (p[LEG.right.heel].z + p[LEG.right.toe].z) / 2 - hz);
    this.haveFeet = true;
  }

  private printFoot(p: THREE.Vector3[], side: Side, time: number) {
    const heel = p[LEG[side].heel];
    const toe = p[LEG[side].toe];
    this.floor.print((heel.x + toe.x) / 2, (heel.z + toe.z) / 2, toe.x - heel.x, toe.z - heel.z, time);
  }

  /**
   * The scene cuts to another pose (the loop restarted, a seek, live ↔ replay): the walker is
   * suddenly elsewhere, maybe facing another way. Move the camera's anchor, the ground and the
   * camera's heading by the same step, so on screen they stay where they were and only the pose
   * changes, and that eases over a moment.
   */
  private rejoin(hx: number, hz: number, heading: number) {
    const turn = heading - this.headingGoal;
    const cos = Math.cos(turn);
    const sin = Math.sin(turn);
    const ax = this.anchor.x - this.hipX;
    const az = this.anchor.y - this.hipZ;
    this.anchor.set(hx + ax * cos - az * sin, hz + ax * sin + az * cos);
    this.floor.rejoin(this.hipX, this.hipZ, hx, hz, turn);
    this.pace.set(this.pace.x * cos - this.pace.y * sin, this.pace.x * sin + this.pace.y * cos);
    this.hipWas.set(hx, hz);
    this.heading += turn;
    this.headingGoal = heading;
    if (this.hasPose && this.rig?.drawn) {
      // ease from the pose on screen, carried over relative to the hips
      for (let i = 0; i < this.from.length; i++) {
        const s = this.shown[i];
        const dx = s.x - this.hipX;
        const dz = s.z - this.hipZ;
        this.from[i].set(dx * cos - dz * sin, s.y, dx * sin + dz * cos);
      }
      this.blend = BLEND_S;
    } else {
      this.blend = 0;
      this.anchor.set(hx, hz);
      this.pace.set(0, 0);
    }
  }

  /** the pose to draw: `p`, eased in from the one before a cut */
  private ease(p: THREE.Vector3[], dt: number): THREE.Vector3[] {
    const out = this.shown;
    this.blend = Math.max(0, this.blend - dt);
    const e = smooth01(1 - this.blend / BLEND_S);
    const hx = (p[LM.L_HIP].x + p[LM.R_HIP].x) / 2;
    const hz = (p[LM.L_HIP].z + p[LM.R_HIP].z) / 2;
    for (let i = 0; i < out.length; i++) {
      if (e >= 1) out[i].copy(p[i]);
      else {
        const f = this.from[i];
        out[i].set(f.x + hx + (p[i].x - f.x - hx) * e, f.y + (p[i].y - f.y) * e, f.z + hz + (p[i].z - f.z - hz) * e);
      }
    }
    this.hasPose = true;
    return out;
  }

  /** where the ankles have just been (replay only: live has no position in the room) */
  private drawTrails(on: boolean) {
    const show = on && this.showTrails && this.blend === 0;
    const w = this.walk;
    for (let k = 0; k < 2; k++) {
      const line = this.trails[k];
      line.visible = show;
      if (!show || !w) continue;
      const toe = LEG[SIDES[k]].ankle;
      const pos = line.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let s = 0; s < TRAIL_SAMPLES; s++) {
        // never back across the last cut: the walker was somewhere else before it
        const t = Math.max(this.trailFrom, this.clock.t - (s / (TRAIL_SAMPLES - 1)) * TRAIL_SECONDS);
        const lo = locate(w.frames, t);
        const a = w.frames[lo].p[toe];
        const b = w.frames[Math.min(w.frames.length - 1, lo + 1)].p[toe];
        pos.setXYZ(s, a.x + (b.x - a.x) * mix, a.y + (b.y - a.y) * mix, a.z + (b.z - a.z) * mix);
      }
      pos.needsUpdate = true;
    }
  }
}

// ---------------------------------------------------------------------------
// React
// ---------------------------------------------------------------------------
/** shown once per page load */
let hinted = false;

export default function SimStage({ ref, mode, feed, recording, prosthetic, level, className, trails = true }: Props) {
  const [sim] = useState(() => new Sim());
  const [mesh, setMesh] = useState<BodyMesh | null>(null);
  const [meshError, setMeshError] = useState<string | null>(null);
  const [seen, setSeen] = useState(false);
  const [hint, setHint] = useState(() => !hinted);
  useEffect(() => {
    loadBodyMesh().then(setMesh, (e: unknown) => setMeshError(String(e)));
  }, []);

  const side = prosthetic === undefined ? (recording?.prostheticSide ?? null) : prosthetic;
  const bodyLevel: ProstheticLevel = level ?? (recording?.limb?.side === side && recording?.limb?.level === 'transtibial' ? 'below-knee' : 'above-knee');
  const walk = useMemo(() => (recording ? prepareWalk(recording, side) : null), [recording, side]);
  const replay = mode === 'replay' && walk !== null;

  useImperativeHandle(ref, () => sim.handle, [sim]);
  useEffect(() => {
    if (mesh) sim.setBody(mesh, side, bodyLevel);
  }, [sim, mesh, side, bodyLevel]);
  useEffect(() => sim.setFeed(feed), [sim, feed]);
  useEffect(() => sim.setWalk(walk), [sim, walk]);
  useEffect(() => sim.setMode(replay ? 'replay' : 'live'), [sim, replay]);
  useEffect(() => sim.setTrails(trails), [sim, trails]);
  useEffect(() => {
    sim.listen(setSeen, () => {
      hinted = true;
      setHint(false);
    });
    // GPU buffers are rebuilt on the next draw if the stage comes back (StrictMode)
    return () => sim.dispose();
  }, [sim]);
  useEffect(() => {
    const id = setTimeout(() => {
      hinted = true;
      setHint(false);
    }, 7000);
    return () => clearTimeout(id);
  }, []);

  return (
    <div className={className ?? 'relative h-full w-full'}>
      <div className="relative h-full w-full overflow-hidden rounded-[inherit] bg-[#030806]" style={className ? undefined : { borderRadius: 16 }}>
        <Canvas
          frameloop="demand"
          dpr={[1, 1.5]}
          camera={{ fov: 40, near: 0.05, far: 80, position: [1.4, 0.9, 1.85] }}
          gl={{ antialias: true, alpha: false, powerPreference: 'high-performance' }}
        >
          <color attach="background" args={[BG]} />
          <primitive object={sim.fog} attach="fog" />
          <Stage sim={sim} />
        </Canvas>
        <div
          className={`pointer-events-none absolute right-3 bottom-2.5 rounded-full bg-white/10 px-3 py-1 text-[11px] whitespace-nowrap text-white/60 transition-opacity duration-700 ${hint && mesh ? 'opacity-100' : 'opacity-0'}`}
          aria-hidden
        >
          Drag to look around
        </div>
        {mesh && !replay && !seen && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center text-xs text-white/35">Waiting for you to step into view…</div>
        )}
        {!mesh && !meshError && <div className="pointer-events-none absolute inset-0 grid place-items-center text-xs text-white/35">Loading body model…</div>}
        {meshError && <div className="absolute bottom-3 left-3 text-xs text-red-400">Body model failed to load: {meshError}</div>}
      </div>
    </div>
  );
}

/** Inside the canvas: hands the camera to the simulation, draws it, and keeps the canvas the size of its box. */
function Stage({ sim }: { sim: Sim; }) {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const camera = useThree((s) => s.camera);
  const invalidate = useThree((s) => s.invalidate);
  const get = useThree((s) => s.get);

  useLayoutEffect(() => {
    const detach = sim.attach(camera as THREE.PerspectiveCamera, gl.domElement, invalidate);
    // Follow the box ourselves, and redraw in the same frame it changed size: left to the
    // canvas' own (asynchronous) measuring, a box that is being animated shows a stretched or
    // blank canvas for a frame at every step.
    const box = gl.domElement.parentElement;
    const fit = () => {
      if (!box) return;
      const r = box.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const s = get();
      if (s.size.width !== r.width || s.size.height !== r.height) s.setSize(r.width, r.height, r.top, r.left);
      sim.resize(r.width, r.height);
      sim.frame(0);
      gl.render(scene, camera);
    };
    const observer = new ResizeObserver(fit);
    if (box) observer.observe(box);
    fit();
    return () => {
      observer.disconnect();
      detach();
    };
  }, [sim, gl, scene, camera, invalidate, get]);

  // we render ourselves (priority 1), so a frame is our update followed by exactly one draw
  useFrame((state, delta) => {
    // drop to 1× pixels if frames keep coming slowly (an integrated GPU at a big size)
    if (sim.tooSlow(delta) && state.viewport.dpr > 1) state.setDpr(1);
    sim.frame(delta);
    const t = performance.now();
    gl.render(scene, camera);
    sim.noteRender(performance.now() - t);
  }, 1);

  return <primitive object={sim.root} />;
}
