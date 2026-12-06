import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useState, type Ref } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { BodyRig, loadBodyMesh, type BodyMesh, type BodyPalette, type ProstheticLevel } from '@/components/bodyRig';
import { findFormEvents } from '@/coach/buckles';
import { correctedRecording } from '@/pose/formCorrection';
import { phases, type Deviation } from '@/pose/deviations';
import type { CorrectedMoment } from '@/coach/liveDebriefTypes';
import { gaitMetrics, type GaitResult } from '@/pose/gaitMetrics';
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
 * The camera follows where the walker is, never which way they face: it looks from a fixed
 * direction until the user orbits it or the page asks for a view (setView), and the walker
 * turns round in front of it.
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
  /** where the camera is: degrees round the walker (in the room, 0 = from +x), degrees from overhead, metres away */
  camera(): { azimuth: number; polar: number; distance: number; };
  /** live: the velocity the floor is scrolling at (m/s along the room's x and z) */
  ground(): { x: number; y: number; };
}

interface Props {
  ref?: Ref<SimHandle>;
  mode: 'live' | 'replay';
  feed: LivePoseFeed;
  recording: Recording | null;
  /** leg drawn as a prosthesis (default: the recording's) */
  prosthetic?: Side | null;
  /** which leg is DRAWN as a prosthesis, when that should differ from `prosthetic` (looks only: the walk is not re-read) */
  look?: Side | null;
  level?: ProstheticLevel;
  /** sizes the stage (default: fills its parent, rounded) */
  className?: string;
  /** fading trails behind the ankles in the replay */
  trails?: boolean;
}

/**
 * The stage's colours: the app's Nord palette (src/index.css) after dark. The body glows by
 * adding light, so the stage stays dark: polar night, with the floor in the frost blues.
 */
interface Look {
  /** backdrop: top and bottom of the gradient, and a soft light behind the walker */
  top: string;
  bottom: string;
  glow: string;
  glowAlpha: number;
  /** floor: fine and major grid lines, lit tiles and the pool of light, footprints */
  cell: string;
  cellAlpha: number;
  section: string;
  sectionAlpha: number;
  sectionWidth: number;
  tileAlpha: number;
  poolAlpha: number;
  print: string;
  body: BodyPalette;
}
const LOOK: Look = {
  top: '#2e3440',
  bottom: '#242933',
  glow: '#5e81ac',
  glowAlpha: 0.13,
  cell: '#5e81ac',
  cellAlpha: 0.3,
  section: '#88c0d0',
  sectionAlpha: 0.55,
  sectionWidth: 1.5,
  tileAlpha: 0.05,
  poolAlpha: 0.1,
  print: '#88c0d0',
  // frost and aurora green legs (still told apart at a glance), pale hardware; a little stronger than on black
  body: { left: '#88c0d0', right: '#a3be8c', torso: '#8fbcbb', hardware: '#eceff4', strength: 1.15 },
};
const D2R = Math.PI / 180;
/** half the vertical field of view (the 40° the replay has always had)... */
const TAN_V = Math.tan(20 * D2R);
/** ...narrowed in a wide, short stage so the view never gets wider than this (the grid would smear) */
const TAN_H_MAX = Math.tan(42 * D2R);
/** what the camera looks at, and half of what must fit top to bottom (m) */
const LOOK_Y = 0.56;
const BODY_HALF_H = 0.66;
/** the corrected body stands this far (m) to the right of the walker on screen */
const COMPARE_GAP = 0.85;
/** and is drawn in this one colour (Nord aurora purple: apart from the frost and green legs and the flare's orange) */
const COMPARE_TINT = '#b48ead';
/**
 * Camera framings, relative to the way the walker faces when setView is called (azimuth toward
 * their right). The camera then stays where it was put: the walker turns in front of it.
 */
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
  /** what it was made from, for the corrected walk */
  rec: Recording;
  gait: GaitResult;
  prosthetic: Side | null;
  /**
   * the same walk with each knee buckle and swing-out done right (src/pose/formCorrection.ts),
   * built when first needed (null: built, nothing to correct; undefined: not built yet)
   */
  fixed?: SceneFrame[] | null;
  /** the form check's findings, and corrected walks made for a moment it didn't flag (by key) */
  deviations?: Deviation[];
  fixedFor?: Map<string, SceneFrame[] | null>;
}

/**
 * The corrected walk for one moment the review talks about. A buckle or swing-out the form check
 * didn't flag (the review made it from a stumble, or from what the live check saw) is corrected
 * in the stance or swing around that moment.
 */
function fixedForMoment(w: Walk, m: CorrectedMoment | null | undefined): SceneFrame[] | null {
  const base = fixedFrames(w);
  if (!m) return base;
  const kind = m.kind === 'buckle' ? 'kneeBuckle' : 'circumduction';
  const flagged = (w.deviations ?? []).some((d) => d.kind === kind && d.side === m.side && m.t >= d.t0 - 0.3 && m.t <= d.t1 + 0.3);
  if (flagged) return base;
  const key = `${m.kind}:${m.side}:${m.t.toFixed(2)}`;
  const cache = (w.fixedFor ??= new Map());
  if (cache.has(key)) return cache.get(key)!;
  let out: SceneFrame[] | null = base;
  try {
    const { stance, swing } = phases(w.rec, w.gait);
    const mine = (m.kind === 'buckle' ? stance : swing).filter((p) => p.side === m.side);
    // the step it happened in: from the foot's own lift-off and landing around it when it has
    // them (a step the form check left out, e.g. the first from standing), else the nearest
    // checked one, else the half second around the moment (seen live before any walking was)
    const [lift, land] = m.kind === 'buckle' ? (['heelStrike', 'toeOff'] as const) : (['toeOff', 'heelStrike'] as const);
    const ev = w.gait.events.filter((e) => e.side === m.side);
    const a = ev.filter((e) => e.kind === lift && e.t <= m.t + 0.1).pop();
    const b = a && ev.find((e) => e.kind === land && e.t > a.t);
    const own = a && b && b.t - a.t < 1.5 && m.t <= b.t + 0.1 ? { side: m.side, t0: a.t, t1: b.t } : null;
    const near = mine.find((p) => m.t >= p.t0 && m.t <= p.t1) ?? mine.sort((x, y) => Math.abs((x.t0 + x.t1) / 2 - m.t) - Math.abs((y.t0 + y.t1) / 2 - m.t))[0];
    const ph = own ?? (near && Math.abs((near.t0 + near.t1) / 2 - m.t) < 1 ? near : { side: m.side, t0: Math.max(0, m.t - 0.3), t1: m.t + 0.3 });
    {
      const extra = { kind, side: m.side, t0: ph.t0, t1: ph.t1 } as Deviation;
      const aboveKnee = w.rec.limb?.level === 'transfemoral' ? (w.rec.limb.side ?? w.prosthetic) : null;
      out = toSceneFrames(correctedRecording(w.rec, [...(w.deviations ?? []), extra], { aboveKnee }), true, { prosthetic: w.prosthetic, gait: w.gait });
    }
  } catch (e) {
    console.warn('Building the corrected step failed:', e);
  }
  cache.set(key, out);
  return out;
}

/** the corrected walk: undefined → built now */
function fixedFrames(w: Walk): SceneFrame[] | null {
  if (w.fixed !== undefined) return w.fixed;
  try {
    const { deviations } = findFormEvents(w.rec);
    w.deviations = deviations;
    const aboveKnee = w.rec.limb?.level === 'transfemoral' ? (w.rec.limb.side ?? w.prosthetic) : null;
    w.fixed = deviations.length ? toSceneFrames(correctedRecording(w.rec, deviations, { aboveKnee }), true, { prosthetic: w.prosthetic, gait: w.gait }) : null;
  } catch (e) {
    console.warn('Building the corrected walk failed:', e);
    w.fixed = null;
  }
  return w.fixed;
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
  const walk: Walk = { frames, duration, range, strikes: [], headings, leftSign: 1, rec, gait, prosthetic };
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
// The floor: a grid, drawn by one shader so it can scroll, fade round the walker at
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
uniform vec4 uAlpha;    // fine lines, major lines, lit tiles, pool of light
uniform float uWidth;   // major lines (px)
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

  float section = gridLines(c, 0.5, uWidth);
  float cell = gridLines(c, 0.1, 1.0) * (1.0 - section);
  float fine = cell * uAlpha.x * fade;
  float major = section * uAlpha.y * fade;

  // a few tiles faintly lit, so the eye has something to follow as the floor streams past
  vec2 tile = c / 0.5;
  vec2 inTile = abs(fract(tile) - 0.5);
  float lit = step(0.87, hash(mod(floor(tile), ${(FLOOR_PERIOD / 0.5).toFixed(1)})));
  float tiles = lit * uAlpha.z * (1.0 - smoothstep(0.42, 0.5, max(inTile.x, inTile.y))) * fade;

  // a soft pool of light under the walker
  float pool = exp(-d * d * 1.1) * uAlpha.w;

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

  float a = clamp(fine + major + tiles + pool + prints, 0.0, 1.0);
  vec3 rgb = (uCell * fine + uSection * (major + tiles + pool) + uPrint * prints) / max(a, 1e-4);
  gl_FragColor = vec4(rgb, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/** the backdrop: a soft vertical gradient with a light behind the walker, drawn behind everything */
const BACKDROP_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 1.0, 1.0);
}`;
const BACKDROP_FRAG = /* glsl */ `
uniform vec3 uTop;
uniform vec3 uBottom;
uniform vec3 uGlow;
uniform float uGlowAlpha;
uniform float uAspect;
varying vec2 vUv;
void main() {
  vec3 c = mix(uBottom, uTop, smoothstep(0.0, 1.0, vUv.y));
  // the light stays roundish however wide the stage is
  vec2 q = (vUv - vec2(0.5, 0.56)) * vec2(min(uAspect, 2.4), 1.0);
  c += uGlow * uGlowAlpha * exp(-dot(q, q) * 2.6);
  // a breath of noise, so the dark gradient does not band
  c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
  #include <colorspace_fragment>
}`;

function makeBackdrop(look: Look) {
  const material = new THREE.ShaderMaterial({
    vertexShader: BACKDROP_VERT,
    fragmentShader: BACKDROP_FRAG,
    uniforms: {
      uTop: { value: new THREE.Color(look.top) },
      uBottom: { value: new THREE.Color(look.bottom) },
      uGlow: { value: new THREE.Color(look.glow) },
      uGlowAlpha: { value: look.glowAlpha },
      uAspect: { value: 1 },
    },
    depthTest: false,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  return mesh;
}

class Floor {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  /** how far the ground has moved under the scene (m), kept within one pattern */
  private readonly scroll = new THREE.Vector2();
  private readonly prints: THREE.Vector4[];
  private readonly dirs: THREE.Vector2[];
  private next = 0;
  /** when the last foot landed (floor clock, s) */
  lastPrint = -10;

  constructor(look: Look) {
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
        uCell: { value: new THREE.Color(look.cell) },
        uSection: { value: new THREE.Color(look.section) },
        uPrint: { value: new THREE.Color(look.print) },
        uAlpha: { value: new THREE.Vector4(look.cellAlpha, look.sectionAlpha, look.tileAlpha, look.poolAlpha) },
        uWidth: { value: look.sectionWidth },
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
   * The scene cut to another moment: the walker was at (ox, oz) and is now at (nx, nz). Carry the
   * ground along so the grid under them does not jump; the prints go with it, unless the walker
   * now faces another way (they would be footprints nobody left).
   */
  rejoin(ox: number, oz: number, nx: number, nz: number, turned: boolean) {
    this.slide(nx - ox, nz - oz);
    if (turned) for (let i = 0; i < PRINTS; i++) this.prints[i].w = 0;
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
  readonly fog: THREE.Fog;
  readonly handle: SimStageHandle;
  /** told when the live body appears / disappears, and when the user takes hold of the view */
  private onSeen: ((seen: boolean) => void) | null = null;
  private onGrab: (() => void) | null = null;

  private readonly clock = new PlaybackClock();
  private readonly floor: Floor;
  private readonly backdrop: ReturnType<typeof makeBackdrop>;
  private readonly trails: THREE.Line[];
  private showTrails = true;
  private rig: BodyRig | null = null;
  /** the corrected walk beside the walker's own, when asked for (setCompare) */
  private compareRig: BodyRig | null = null;
  private compare = false;
  private compareFrames: SceneFrame[] | null = null;
  /** how far the pair is shifted from the walker's own place, eased (camera centres between them) */
  private readonly compareShift = new THREE.Vector3();
  private readonly compareGoal = new THREE.Vector3();
  private readonly comparePts = Array.from({ length: 33 }, vec);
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
  /**
   * The way the walker faces now (radians about y, 0 = +x), and whether their left is on the
   * left of it (-1: a mirrored skeleton). Only used to aim a view when setView asks for one and
   * to carry a pose across a cut: it never turns the camera.
   */
  private bodyHeading = 0;
  private leftSign = 1;
  /** live: the way the toes point, lightly smoothed */
  private readonly toes = new THREE.Vector2(1, 0);
  /** a view asked for with setView, aimed once this frame's pose is known (1 glide, 2 jump) */
  private viewPending = 0;

  /** live: which foot is planted, where each foot was last pose, the floor's speed */
  private stance: Side = 'left';
  private readonly footWas = { left: new THREE.Vector2(), right: new THREE.Vector2() };
  private haveFeet = false;
  private readonly ground = new THREE.Vector2();
  private poseT = 0;
  private poseWall = 0;

  private view: View = 'angle';
  private viewSide: DebriefSide | null = null;
  private prosthetic: Side | null = null;
  private width = 1;
  private height = 1;
  private fit = 2;

  private readonly t0 = performance.now();
  private readonly viewProjection = new THREE.Matrix4();
  /** the stage on the page (client px): read again whenever project() is asked */
  private readonly rect = { left: 0, top: 0, width: 1, height: 1 };
  private readonly points: PagePoint[] = Array.from({ length: 8 }, () => ({ x: 0, y: 0 }));
  private pointAt = 0;
  private readonly perf = { update: 0, render: 0, frames: 0 };
  private readonly cameraOut = { azimuth: 0, polar: 0, distance: 0 };
  /** the last frame asked for another (so frames are coming back to back) */
  private continuous = false;
  private readonly slow = { ms: 16, run: 0, told: false };

  constructor() {
    const look = LOOK;
    this.fog = new THREE.Fog(look.bottom, 4, 11);
    this.floor = new Floor(look);
    this.backdrop = makeBackdrop(look);
    this.trails = [makeTrail(look.body.left), makeTrail(look.body.right)];
    this.root.add(this.backdrop, this.floor.mesh, ...this.trails);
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
      setCompare: (on, moment) => this.setCompare(on, moment ?? null),
      project: (part, side) => this.project(part, side),
      time: () => this.clock.t,
      playing: () => this.mode === 'replay' && this.clock.playing,
      stats: () => this.perf,
      camera: () => {
        const c = this.controls;
        this.cameraOut.azimuth = c ? c.azimuthNow / D2R : 0;
        this.cameraOut.polar = c ? c.polarNow / D2R : 0;
        this.cameraOut.distance = c ? c.distance : 0;
        return this.cameraOut;
      },
      ground: () => this.ground,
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

    this.measure();
    invalidate();
    return () => {
      controls.dispose();
      this.controls = null;
      this.camera = null;
      this.el = null;
      this.invalidate = () => {};
    };
  }

  setBody(mesh: BodyMesh, prosthetic: Side | null, level: ProstheticLevel) {
    if (this.rig) {
      this.root.remove(this.rig.group);
      this.rig.dispose();
    }
    this.prosthetic = prosthetic;
    this.rig = new BodyRig(mesh, 'laser', { ghost: false, opacity: 0.95, prosthetic, level, palette: LOOK.body });
    this.rig.reducedMotion = this.reducedMotion;
    this.rig.setVisible(false);
    this.root.add(this.rig.group);
    if (this.compareRig) {
      this.root.remove(this.compareRig.group);
      this.compareRig.dispose();
    }
    this.compareRig = new BodyRig(mesh, 'laser', { ghost: false, opacity: 0.9, prosthetic, level, palette: LOOK.body, tint: COMPARE_TINT });
    this.compareRig.reducedMotion = this.reducedMotion;
    this.compareRig.setVisible(false);
    this.root.add(this.compareRig.group);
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
    this.compare = false;
    // a new recording: play the walk itself, round and round
    if (walk) {
      this.clock.playing = false;
      this.clock.loop(walk.range[0], walk.range[1], 1);
      // the corrected walk is built a moment later, off the busy start of the replay
      setTimeout(() => {
        if (this.walk === walk) fixedFrames(walk);
      }, 2500);
    }
    this.invalidate();
  }

  setMode(mode: 'live' | 'replay') {
    if (mode === this.mode) return;
    this.mode = mode;
    this.cut = true;
    this.compare = false;
    this.compareShift.set(0, 0, 0);
    this.compareRig?.setVisible(false);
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
    this.compareRig?.dispose();
    this.floor.dispose();
    this.backdrop.geometry.dispose();
    this.backdrop.material.dispose();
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

  /** the corrected walk beside the walker's own (when there is anything to correct) */
  private setCompare(on: boolean, moment: CorrectedMoment | null) {
    const w = this.walk;
    this.compareFrames = on && w ? fixedForMoment(w, moment) : null;
    this.compare = !!this.compareFrames;
    // the framing widens to take both bodies
    this.frameBody(true);
    this.invalidate();
  }

  private applyFlare() {
    const f = this.flare;
    this.rig?.setFlare(f ? f.part : null, f?.side ?? null, f?.level ?? 0);
  }

  /**
   * Frame the body: aimed in the next frame, when the pose that goes with any play() / pause()
   * made in the same breath is known. The camera is placed in the room, from the way the walker
   * faces at that moment (so `side` is the named leg's side), and then left there.
   */
  private setView(view: View, side: DebriefSide | null, glide: boolean) {
    this.view = view;
    this.viewSide = side;
    if (glide && this.controls?.grabbed) return; // the user is holding the scene: theirs
    this.viewPending = glide ? 1 : 2;
    this.invalidate();
  }

  private aimView() {
    const c = this.controls;
    const glide = this.viewPending === 1;
    if (!c) return;
    this.viewPending = 0;
    if (glide && c.grabbed) return;
    const v = VIEWS[this.view];
    // toward the leg in question: the walker's right is at +azimuth (unless the skeleton is mirrored)
    const toward = (this.viewSide ?? this.prosthetic ?? 'right') === 'left' ? -this.leftSign : this.leftSign;
    const azimuth = this.bodyHeading + v.azimuth * toward;
    this.frameBody(glide);
    if (glide) c.glideTo(azimuth, v.polar, LOOK_Y);
    else c.jumpTo(azimuth, v.polar, LOOK_Y);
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
    this.backdrop.material.uniforms.uAspect.value = aspect;
    const halfWidth = VIEWS[this.view].halfWidth + (this.compare ? COMPARE_GAP / 2 + 0.1 : 0);
    this.fit = 1.04 * Math.max(BODY_HALF_H / tanV, halfWidth / (tanV * aspect));
    this.controls?.setFrame(this.height, this.fit, keepDistance);
  }

  private measure() {
    // the canvas' box rather than the canvas: the box is where this frame will be painted, while
    // the canvas itself is only resized to it later in the frame
    const el = this.el?.parentElement ?? this.el;
    if (!el) return;
    const r = el.getBoundingClientRect();
    this.rect.left = r.left;
    this.rect.top = r.top;
    this.rect.width = r.width;
    this.rect.height = r.height;
    // Seen mid-frame while the box is being resized (project() is asked before the canvas is):
    // frame the body for the new shape now, as the draw later this frame will, so the point
    // returned is where the part is about to be painted, not where it was
    if (r.width >= 1 && r.height >= 1 && (Math.abs(r.width - this.width) > 0.5 || Math.abs(r.height - this.height) > 0.5)) {
      this.width = r.width;
      this.height = r.height;
      this.frameBody(false);
      this.controls?.update(0);
      this.snapshotCamera();
    }
  }

  /** remember the camera as it is, for project() */
  private snapshotCamera() {
    const cam = this.camera;
    if (cam) this.viewProjection.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse.copy(cam.matrixWorld).invert());
  }

  /**
   * Where a body part is on the page right now. Called every frame by the avatar, so it is kept
   * cheap: the point returned is one of a few that are reused (read it, don't keep it).
   * A part outside the stage is reported at the stage's edge.
   */
  private project(part: BodyPart, side: DebriefSide | null): PagePoint | null {
    const rig = this.rig;
    if (!rig || !rig.drawn || !this.el) return null;
    if (!rig.jointWorld(part, side, scratch)) return null;
    const e = this.viewProjection.elements;
    if (e[3] * scratch.x + e[7] * scratch.y + e[11] * scratch.z + e[15] <= 0) return null; // behind the camera
    scratch.applyMatrix4(this.viewProjection);
    // the stage can be moved by layout or a transform we never hear about (a sibling folding
    // away, an ancestor animating), so look every time: one rectangle read, cheap while layout is clean
    this.measure();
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

    // The camera follows where the walker is, never which way they face: its direction is only
    // ever changed by the user, or by setView (aimed here, once, and then held).
    if (this.viewPending) this.aimView();
    const c = this.controls;
    let distance = this.fit;
    if (c) {
      c.anchor.set(this.anchor.x + this.compareShift.x, 0, this.anchor.y + this.compareShift.z);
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
    this.snapshotCamera();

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
        this.leftSign = w.leftSign;
        this.trailFrom = c.t;
        // the pace they keep from here on (over the next half second of the walk), so the camera is in step at once
        const ahead = Math.min(w.duration, c.t + 0.5);
        if (c.playing && ahead > c.t + 0.05) {
          const f = w.frames[locate(w.frames, ahead)].p;
          const k = c.speed / (ahead - c.t);
          this.pace.set(((f[LM.L_HIP].x + f[LM.R_HIP].x) / 2 - hx) * k, ((f[LM.L_HIP].z + f[LM.R_HIP].z) / 2 - hz) * k);
        } else this.pace.set(0, 0);
      } else {
        this.bodyHeading = heading;
        this.leftSign = w.leftSign;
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
    return this.stepCompare(dt) || c.playing || this.blend > 0;
  }

  /** the corrected body: in step with the walker, COMPARE_GAP to their right on screen; true while it moves */
  private stepCompare(dt: number): boolean {
    const rig = this.compareRig;
    const fixed = this.compare ? this.compareFrames : null;
    // to the right of the walker as the camera sees them now (the user may orbit)
    this.compareGoal.set(0, 0, 0);
    if (fixed && this.camera) {
      this.compareGoal.setFromMatrixColumn(this.camera.matrixWorld, 0).setY(0);
      if (this.compareGoal.lengthSq() > 1e-6) this.compareGoal.normalize().multiplyScalar(COMPARE_GAP / 2);
    }
    const k = 1 - Math.exp(-dt / 0.25);
    this.compareShift.lerp(this.compareGoal, dt > 0 ? k : 1);
    const moving = this.compareShift.distanceToSquared(this.compareGoal) > 1e-6;
    if (!rig) return moving;
    if (!fixed) {
      rig.setVisible(false);
      return moving;
    }
    rig.setVisible(true);
    // the walker's own place as drawn (the eased pose), so the pair stays side by side through a cut
    const p = this.comparePts;
    sample(fixed, this.clock.t, p);
    const own = this.pts;
    const dx = (this.shown[LM.L_HIP].x + this.shown[LM.R_HIP].x - own[LM.L_HIP].x - own[LM.R_HIP].x) / 2 + this.compareShift.x * 2;
    const dz = (this.shown[LM.L_HIP].z + this.shown[LM.R_HIP].z - own[LM.L_HIP].z - own[LM.R_HIP].z) / 2 + this.compareShift.z * 2;
    for (const v of p) {
      v.x += dx;
      v.z += dz;
    }
    rig.update(p);
    return moving;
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

      // which way they face (the way the toes point): the body turns in front of a camera that stays put
      this.toes.x += (p[LM.L_TOE].x + p[LM.R_TOE].x - p[LM.L_HEEL].x - p[LM.R_HEEL].x - this.toes.x) * 0.25;
      this.toes.y += (p[LM.L_TOE].z + p[LM.R_TOE].z - p[LM.L_HEEL].z - p[LM.R_HEEL].z - this.toes.y) * 0.25;
      const liveHeading = this.toes.lengthSq() > 4e-4 ? Math.atan2(this.toes.y, this.toes.x) : this.bodyHeading;
      if (this.cut) {
        this.rejoin(hx, hz, liveHeading);
        this.haveFeet = false;
        this.ground.set(0, 0);
      } else this.bodyHeading = liveHeading;
      this.leftSign = (p[LM.L_HIP].x - p[LM.R_HIP].x) * Math.sin(liveHeading) - (p[LM.L_HIP].z - p[LM.R_HIP].z) * Math.cos(liveHeading) >= 0 ? 1 : -1;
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
      // across the body (along the line of the hips) a foot's motion is mostly sway and noise: keep less of it
      const ux = p[LM.L_HIP].x - p[LM.R_HIP].x;
      const uz = p[LM.L_HIP].z - p[LM.R_HIP].z;
      const ul = ux * ux + uz * uz;
      if (ul > 1e-6) {
        const across = ((vx * ux + vz * uz) / ul) * 0.6;
        vx -= ux * across;
        vz -= uz * across;
      }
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
   * suddenly elsewhere, maybe facing another way. The camera's floor point and the ground move
   * by the same step, so on screen the walker stays where they were; the camera does not turn,
   * so if they now face another way they are simply seen facing it, and the pose eases from the
   * old one (turned to match) over a moment.
   */
  private rejoin(hx: number, hz: number, heading: number) {
    const turn = wrapPi(heading - this.bodyHeading);
    const cos = Math.cos(turn);
    const sin = Math.sin(turn);
    this.anchor.set(hx + this.anchor.x - this.hipX, hz + this.anchor.y - this.hipZ);
    this.floor.rejoin(this.hipX, this.hipZ, hx, hz, Math.abs(turn) > 0.6);
    this.pace.set(this.pace.x * cos - this.pace.y * sin, this.pace.x * sin + this.pace.y * cos);
    this.hipWas.set(hx, hz);
    this.bodyHeading = heading;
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

export default function SimStage({ ref, mode, feed, recording, prosthetic, look, level, className, trails = true }: Props) {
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
  const drawn = look === undefined ? side : look;
  useEffect(() => {
    if (mesh) sim.setBody(mesh, drawn, bodyLevel);
  }, [sim, mesh, drawn, bodyLevel]);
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
      <div className="relative h-full w-full overflow-hidden overscroll-none rounded-[inherit]" style={{ background: LOOK.bottom, ...(className ? null : { borderRadius: 24 }) }}>
        <Canvas
          frameloop="demand"
          flat
          dpr={[1, 1.5]}
          camera={{ fov: 40, near: 0.05, far: 80, position: [1.4, 0.9, 1.85] }}
          gl={{ antialias: true, alpha: false, powerPreference: 'high-performance' }}
        >
          <color attach="background" args={[LOOK.bottom]} />
          <primitive object={sim.fog} attach="fog" />
          <Stage sim={sim} />
        </Canvas>
        <div
          className={`pointer-events-none absolute right-4 bottom-3.5 rounded-full bg-canvas/10 px-3.5 py-1.5 text-xs font-medium whitespace-nowrap text-canvas/80 backdrop-blur-md transition-opacity duration-700 ${hint && mesh ? 'opacity-100' : 'opacity-0'}`}
          aria-hidden
        >
          Drag to look around
        </div>
        {mesh && !replay && !seen && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-canvas/50">Waiting for you to step into view…</div>
        )}
        {!mesh && !meshError && <div className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-canvas/50">Loading body model…</div>}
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
