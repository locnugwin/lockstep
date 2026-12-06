/**
 * Camera controls for the 3D body (SimStage), mouse and touch:
 *   one finger / left-drag          orbit (no elastic; the camera stays above the floor)
 *   two fingers / right- or shift-drag   pan
 *   pinch / wheel                   zoom
 *   trackpad: two fingers sideways  orbit, like dragging sideways (up-down and pinch zoom)
 *
 * Pan and zoom have rubber-band limits like iOS overscroll: inside the allowed range they
 * follow the fingers 1:1, past it they resist more and more, and on release (or shortly after
 * the last wheel tick) they spring back to the limit. Orbit and pan keep a little momentum.
 *
 * Positions are kept relative to `anchor`, the floor point under the walker (set by the owner
 * every frame): the limits travel with a followed walker and a pan the user made stays put
 * while they walk. Directions are not: the camera's angle is the user's (or `glideTo`'s) and
 * nothing else turns it. Programmatic moves (`glideTo`) yield the moment the user grabs the scene.
 */
import * as THREE from 'three';

/** look-at point: how far it may be panned from the walker (m) */
const PAN_SIDE = 0.9;
const PAN_Y = [0.1, 1.3] as const;
/** camera distance (m) */
const DIST = [1.2, 5.5] as const;
/** the most a pan (m) or a zoom (as a log ratio) can be dragged past its limit */
const PAN_GIVE = 0.45;
const ZOOM_GIVE = 0.4;
/** polar angle from straight up: never under the floor, never quite overhead */
const POLAR = [0.12, Math.PI / 2 - 0.03] as const;
const MIN_CAMERA_Y = 0.05;
/** radians of orbit per pixel dragged (the same in a short strip and a tall view) */
const ORBIT_SPEED = 0.0062;
/** spring that pulls an overshoot back (rad/s, damping ratio: a touch of bounce) */
const SPRING_W = 15;
const SPRING_Z = 0.72;
/** momentum dies away at this rate (1/s) */
const FRICTION = 5.5;
/** a wheel / trackpad gesture is over this long after its last event (ms): the zoom lets go, the orbit coasts */
const WHEEL_RELEASE_MS = 150;
/** a trackpad swipe must travel this far (px) before it is taken as sideways or up-down */
const WHEEL_DEAD_ZONE = 4;
/** a glide settles in roughly 6 / this (s) */
const GLIDE_W = 6.5;

/** x past a limit by `over` is shown this far past it: 1:1 at first, never more than `give` */
const rubber = (over: number, give: number) => over / (1 + Math.abs(over) / give);
const unrubber = (shown: number, give: number) => shown / (1 - Math.min(0.97, Math.abs(shown) / give));
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** One rubber-banded quantity: a pan axis, or the zoom. */
class Axis {
  x: number;
  v = 0;
  lo: number;
  hi: number;
  private readonly give: number;
  /** where the fingers have dragged it to, limits ignored */
  private raw = 0;
  private held = false;
  /** seconds of easing toward the fingers (0: stuck to them; a wheel wants a little) */
  private lag = 0;
  private goal: number | null = null;
  /** the limit that is pulling it back (-1 the low one, 1 the high one), from overshoot until it rests there */
  private pulled = 0;

  constructor(x: number, lo: number, hi: number, give: number) {
    this.x = x;
    this.lo = lo;
    this.hi = hi;
    this.give = give;
  }

  /** take hold: carries on from wherever it is, even mid-bounce */
  grab(lag = 0) {
    if (!this.held) {
      const c = Math.min(this.hi, Math.max(this.lo, this.x));
      this.raw = c + unrubber(this.x - c, this.give);
    }
    this.held = true;
    this.lag = lag;
    this.goal = null;
    this.pulled = 0;
  }

  drag(d: number) {
    this.raw += d;
  }

  release(maxSpeed: number) {
    this.held = false;
    this.v = Math.min(maxSpeed, Math.max(-maxSpeed, this.v));
  }

  glide(to: number) {
    this.goal = Math.min(this.hi, Math.max(this.lo, to));
    this.held = false;
    this.pulled = 0;
  }

  jump(to: number) {
    this.x = to;
    this.v = 0;
    this.goal = null;
    this.held = false;
    this.pulled = 0;
  }

  get gliding() {
    return this.goal !== null;
  }

  /** advance by dt; true while it is still moving */
  step(dt: number): boolean {
    if (this.held) {
      const c = Math.min(this.hi, Math.max(this.lo, this.raw));
      const want = c + rubber(this.raw - c, this.give);
      const x = this.lag > 0 ? this.x + (want - this.x) * (1 - Math.exp(-dt / this.lag)) : want;
      if (dt > 0) this.v += ((x - this.x) / dt - this.v) * Math.min(1, dt / 0.06);
      this.x = x;
      return true;
    }
    if (this.goal !== null) {
      // critically damped toward the goal (exact for any dt)
      const e = Math.exp(-GLIDE_W * dt);
      const d = this.x - this.goal;
      const k = (this.v + GLIDE_W * d) * dt;
      this.x = this.goal + (d + k) * e;
      this.v = (this.v - GLIDE_W * k) * e;
      if (Math.abs(this.x - this.goal) < 1e-4 && Math.abs(this.v) < 1e-3) {
        this.x = this.goal;
        this.v = 0;
        this.goal = null;
        return false;
      }
      return true;
    }
    // free: momentum inside the limits; once past one, a spring to that limit, which keeps
    // hold through its small bounce so the axis comes to rest on the limit, not just inside it
    const n = Math.max(1, Math.ceil(dt / 0.008));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      if (this.x < this.lo) this.pulled = -1;
      else if (this.x > this.hi) this.pulled = 1;
      const over = this.pulled < 0 ? this.x - this.lo : this.pulled > 0 ? this.x - this.hi : 0;
      const a = this.pulled !== 0 ? -SPRING_W * SPRING_W * over - 2 * SPRING_Z * SPRING_W * this.v : -FRICTION * this.v;
      this.v += a * h;
      this.x += this.v * h;
    }
    const over = this.pulled < 0 ? this.x - this.lo : this.pulled > 0 ? this.x - this.hi : 0;
    if (Math.abs(this.v) < 2e-3 && Math.abs(over) < 2e-4) {
      this.v = 0;
      if (this.pulled !== 0) this.x = this.pulled < 0 ? this.lo : this.hi;
      this.pulled = 0;
      return false;
    }
    return true;
  }
}

type Mode = 'idle' | 'orbit' | 'pan' | 'pinch';

export class ElasticControls {
  /** the floor point under the walker: set by the owner */
  readonly anchor = new THREE.Vector3();
  /** what the camera looks at, and from how far (read after `update`) */
  readonly target = new THREE.Vector3();
  distance = 2;
  /** the user took hold of the scene (pointer down or wheel) */
  onGrab: (() => void) | null = null;
  /** double click / double tap: the owner usually goes back to its last framing */
  onReset: (() => void) | null = null;

  private readonly camera: THREE.PerspectiveCamera;
  private readonly el: HTMLElement;
  private readonly onChange: () => void;
  /** camera distance at which the body fits the view: zoom is kept relative to it */
  private fit = 2;
  private viewHeight = 400;
  /** camera direction from the target: azimuth about y in the room (0 = from +x), polar from straight up */
  private azimuth = 0;
  private polar = 1.3;
  private vAz = 0;
  private vPolar = 0;
  private azGoal: number | null = null;
  private polarGoal = 0;
  /** look-at point relative to the anchor, and log(distance / fit) */
  private readonly panX = new Axis(0, -PAN_SIDE, PAN_SIDE, PAN_GIVE);
  private readonly panY = new Axis(0.55, PAN_Y[0], PAN_Y[1], PAN_GIVE);
  private readonly panZ = new Axis(0, -PAN_SIDE, PAN_SIDE, PAN_GIVE);
  private readonly zoom = new Axis(0, -0.4, 0.9, ZOOM_GIVE);

  private mode: Mode = 'idle';
  /** up to two pointers on the canvas */
  private readonly ids = [-1, -1];
  private readonly px = [0, 0];
  private readonly py = [0, 0];
  private lastMove = 0;
  private pinchDist = 0;
  private wheelUntil = 0;
  /**
   * What the wheel / trackpad gesture in progress is doing. Decided once per gesture from its
   * dominant direction, so a sideways swipe that wanders a little never zooms as well.
   */
  private wheeling: 'no' | 'undecided' | 'zoom' | 'orbit' = 'no';
  private wheelX = 0;
  private wheelY = 0;
  private wheelAt = 0;

  constructor(camera: THREE.PerspectiveCamera, el: HTMLElement, onChange: () => void) {
    this.camera = camera;
    this.el = el;
    this.onChange = onChange;
    el.style.touchAction = 'none';
    el.style.overscrollBehavior = 'none';
    el.addEventListener('pointerdown', this.down);
    el.addEventListener('pointermove', this.move);
    el.addEventListener('pointerup', this.up);
    el.addEventListener('pointercancel', this.up);
    el.addEventListener('wheel', this.wheel, { passive: false });
    el.addEventListener('contextmenu', this.noMenu);
    el.addEventListener('dblclick', this.dbl);
  }

  dispose() {
    const el = this.el;
    el.removeEventListener('pointerdown', this.down);
    el.removeEventListener('pointermove', this.move);
    el.removeEventListener('pointerup', this.up);
    el.removeEventListener('pointercancel', this.up);
    el.removeEventListener('wheel', this.wheel);
    el.removeEventListener('contextmenu', this.noMenu);
    el.removeEventListener('dblclick', this.dbl);
  }

  /** the camera's direction from the look-at point: radians about y in the room (0 = from +x), and from straight up */
  get azimuthNow() {
    return this.azimuth;
  }

  get polarNow() {
    return this.polar;
  }

  /** the user has a finger or button down on the scene */
  get grabbed() {
    return this.mode !== 'idle';
  }

  /**
   * The view's height (CSS px), and the camera distance at which the body fits it. The zoom is
   * relative to that, so the camera follows a resize at once; `keepDistance` leaves the camera
   * where it is instead (before a glide to the new fit).
   */
  setFrame(viewHeight: number, fit: number, keepDistance = false) {
    this.viewHeight = Math.max(1, viewHeight);
    if (keepDistance) this.zoom.x += Math.log(this.fit / fit);
    this.fit = fit;
    this.zoom.lo = Math.min(0, Math.log(DIST[0] / fit));
    this.zoom.hi = Math.max(0.2, Math.log(DIST[1] / fit));
  }

  /** Ease to a framing: camera direction (azimuth in the room, polar), looking at `lookY` above the anchor, zoomed to fit. */
  glideTo(azimuth: number, polar: number, lookY: number) {
    if (this.grabbed) return; // the user is holding the scene: theirs
    this.azGoal = this.azimuth + wrapPi(azimuth - this.azimuth);
    this.polarGoal = polar;
    this.vAz = this.vPolar = 0;
    this.panX.glide(0);
    this.panY.glide(lookY);
    this.panZ.glide(0);
    this.zoom.glide(0);
    this.wheeling = 'no';
    this.onChange();
  }

  /** the same, at once */
  jumpTo(azimuth: number, polar: number, lookY: number) {
    this.azimuth = azimuth;
    this.polar = polar;
    this.azGoal = null;
    this.vAz = this.vPolar = 0;
    this.panX.jump(0);
    this.panY.jump(lookY);
    this.panZ.jump(0);
    this.zoom.jump(0);
    this.onChange();
  }

  /** Advance momentum, springs and glides by dt and place the camera; true while anything is still moving. */
  update(dt: number): boolean {
    if (this.wheeling !== 'no' && performance.now() > this.wheelUntil) {
      if (this.wheeling === 'zoom') this.zoom.release(4);
      this.wheeling = 'no';
    }
    let busy = this.grabbed || this.wheeling !== 'no';
    // (each must run: no short-circuit)
    busy = this.panX.step(dt) || busy;
    busy = this.panY.step(dt) || busy;
    busy = this.panZ.step(dt) || busy;
    busy = this.zoom.step(dt) || busy;

    if (this.azGoal !== null) {
      const e = Math.exp(-GLIDE_W * dt);
      let d = this.azimuth - this.azGoal;
      let k = (this.vAz + GLIDE_W * d) * dt;
      this.azimuth = this.azGoal + (d + k) * e;
      this.vAz = (this.vAz - GLIDE_W * k) * e;
      d = this.polar - this.polarGoal;
      k = (this.vPolar + GLIDE_W * d) * dt;
      this.polar = this.polarGoal + (d + k) * e;
      this.vPolar = (this.vPolar - GLIDE_W * k) * e;
      if (Math.abs(this.azimuth - this.azGoal) + Math.abs(this.polar - this.polarGoal) < 2e-4 && Math.abs(this.vAz) + Math.abs(this.vPolar) < 2e-3) {
        this.azimuth = this.azGoal;
        this.polar = this.polarGoal;
        this.azGoal = null;
        this.vAz = this.vPolar = 0;
      } else busy = true;
    } else if (this.mode !== 'orbit' && !(this.wheeling === 'orbit' && performance.now() - this.wheelAt < 40) && (this.vAz !== 0 || this.vPolar !== 0)) {
      // (a sideways swipe coasts as soon as its events stop coming, without waiting for the gesture to time out)
      // momentum after letting go
      this.azimuth += this.vAz * dt;
      this.polar += this.vPolar * dt;
      const f = Math.exp(-FRICTION * dt);
      this.vAz *= f;
      this.vPolar *= f;
      if (Math.abs(this.vAz) + Math.abs(this.vPolar) < 0.01) this.vAz = this.vPolar = 0;
      else busy = true;
    }
    if (this.polar < POLAR[0] || this.polar > POLAR[1]) {
      this.polar = Math.min(POLAR[1], Math.max(POLAR[0], this.polar));
      this.vPolar = 0;
    }

    const t = this.target.set(this.anchor.x + this.panX.x, this.panY.x, this.anchor.z + this.panZ.x);
    const d = (this.distance = this.fit * Math.exp(this.zoom.x));
    const th = this.azimuth;
    const sp = Math.sin(this.polar);
    const cam = this.camera;
    cam.position.set(t.x + d * sp * Math.cos(th), Math.max(MIN_CAMERA_Y, t.y + d * Math.cos(this.polar)), t.z + d * sp * Math.sin(th));
    cam.lookAt(t);
    cam.updateMatrixWorld();
    return busy;
  }

  // ------------------------------------------------------------------ pointers
  private count() {
    return (this.ids[0] >= 0 ? 1 : 0) + (this.ids[1] >= 0 ? 1 : 0);
  }

  private grabAll() {
    this.azGoal = null;
    this.vAz = this.vPolar = 0;
    if (this.wheeling === 'zoom') this.zoom.release(4);
    this.wheeling = 'no';
    this.onGrab?.();
  }

  private startPan() {
    this.panX.grab();
    this.panY.grab();
    this.panZ.grab();
  }

  private endPan() {
    this.panX.release(3);
    this.panY.release(3);
    this.panZ.release(3);
  }

  private readonly down = (e: PointerEvent) => {
    const slot = this.ids[0] < 0 ? 0 : this.ids[1] < 0 ? 1 : -1;
    if (slot < 0) return; // a third finger: ignored
    try {
      this.el.setPointerCapture(e.pointerId);
    } catch {
      // a pointer that is already gone
    }
    this.ids[slot] = e.pointerId;
    this.px[slot] = e.clientX;
    this.py[slot] = e.clientY;
    this.lastMove = performance.now();
    this.grabAll();
    if (this.count() === 2) {
      // second finger: pan with their midpoint, zoom with their spread
      this.mode = 'pinch';
      this.pinchDist = Math.hypot(this.px[0] - this.px[1], this.py[0] - this.py[1]);
      this.startPan();
      this.zoom.grab();
    } else if (e.pointerType === 'mouse' && (e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey)) {
      this.mode = 'pan';
      this.startPan();
    } else this.mode = 'orbit';
    this.onChange();
  };

  private readonly move = (e: PointerEvent) => {
    const slot = e.pointerId === this.ids[0] ? 0 : e.pointerId === this.ids[1] ? 1 : -1;
    if (slot < 0) return;
    const dx = e.clientX - this.px[slot];
    const dy = e.clientY - this.py[slot];
    this.px[slot] = e.clientX;
    this.py[slot] = e.clientY;
    const now = performance.now();
    const dt = Math.max(1, now - this.lastMove) / 1000;
    this.lastMove = now;
    if (this.mode === 'orbit') {
      // dragging right brings the body's far side round to the right
      const da = dx * ORBIT_SPEED;
      const dp = -dy * ORBIT_SPEED;
      this.azimuth += da;
      this.polar = Math.min(POLAR[1], Math.max(POLAR[0], this.polar + dp));
      this.vAz += (da / dt - this.vAz) * 0.5;
      this.vPolar += (dp / dt - this.vPolar) * 0.5;
    } else if (this.mode === 'pan') this.panBy(dx, dy);
    else if (this.mode === 'pinch') {
      // each finger moves the midpoint by half its own movement
      this.panBy(dx / 2, dy / 2);
      const dist = Math.hypot(this.px[0] - this.px[1], this.py[0] - this.py[1]);
      if (dist > 1 && this.pinchDist > 1) this.zoom.drag(-Math.log(dist / this.pinchDist));
      this.pinchDist = dist;
    }
    this.onChange();
  };

  /** move the look-at point so the scene follows the pointer by (dx, dy) pixels */
  private panBy(dx: number, dy: number) {
    const cam = this.camera;
    const s = (2 * this.distance * Math.tan((cam.fov * Math.PI) / 360)) / this.viewHeight;
    const m = cam.matrixWorld.elements; // columns 0 and 1: the camera's right and up
    const wx = (-dx * m[0] + dy * m[4]) * s;
    const wy = (-dx * m[1] + dy * m[5]) * s;
    const wz = (-dx * m[2] + dy * m[6]) * s;
    this.panX.drag(wx);
    this.panY.drag(wy);
    this.panZ.drag(wz);
  }

  private readonly up = (e: PointerEvent) => {
    const slot = e.pointerId === this.ids[0] ? 0 : e.pointerId === this.ids[1] ? 1 : -1;
    if (slot < 0) return;
    this.ids[slot] = -1;
    try {
      this.el.releasePointerCapture(e.pointerId);
    } catch {
      // already released
    }
    if (this.mode === 'pinch') {
      // one finger left: it orbits from here; pan and zoom spring back if they were pulled too far
      this.endPan();
      this.zoom.release(4);
      this.mode = this.count() === 1 ? 'orbit' : 'idle';
      this.vAz = this.vPolar = 0;
    } else if (this.count() === 0) {
      if (this.mode === 'pan') this.endPan();
      // a finger that rested before lifting leaves no momentum
      if (this.mode === 'orbit' && performance.now() - this.lastMove > 90) this.vAz = this.vPolar = 0;
      this.mode = 'idle';
    }
    this.onChange();
  };

  /**
   * Mouse wheel and trackpad. Up-down (and a pinch, which arrives as ctrl+wheel) zooms, with
   * the rubber band; a two-finger swipe sideways orbits exactly as dragging sideways does: the
   * scene follows the fingers (the page would have scrolled by deltaX, so it moves by -deltaX),
   * at the drag's sensitivity, and coasts when the fingers lift.
   */
  private readonly wheel = (e: WheelEvent) => {
    // ours: no page scroll, and no back / forward navigation on a sideways swipe
    e.preventDefault();
    if (this.mode === 'pinch') return;
    const now = performance.now();
    // lines / pages to pixels
    const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1;
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    if (this.wheeling === 'no') {
      // a new gesture: stop any glide or coasting, and see which way it goes
      this.grabAll();
      this.wheeling = 'undecided';
      this.wheelX = this.wheelY = 0;
      this.wheelAt = now;
    }
    this.wheelUntil = now + WHEEL_RELEASE_MS;
    if (this.wheeling === 'undecided') {
      this.wheelX += dx;
      this.wheelY += dy;
      const ax = Math.abs(this.wheelX);
      const ay = Math.abs(this.wheelY);
      if (e.ctrlKey || (ay >= ax && ay >= WHEEL_DEAD_ZONE)) {
        this.wheeling = 'zoom';
        this.zoom.grab(0.07);
        this.wheelZoom(this.wheelY, e.ctrlKey);
      } else if (ax > ay && ax >= WHEEL_DEAD_ZONE) {
        this.wheeling = 'orbit';
        this.wheelOrbit(this.wheelX, now);
      }
    } else if (this.wheeling === 'zoom') this.wheelZoom(dy, e.ctrlKey);
    else this.wheelOrbit(dx, now);
    this.onChange();
  };

  private wheelZoom(px: number, pinch: boolean) {
    // a trackpad pinch arrives as ctrl+wheel with small deltas
    this.zoom.drag(Math.max(-0.6, Math.min(0.6, px * (pinch ? 0.01 : 0.0016))));
  }

  private wheelOrbit(px: number, now: number) {
    const da = -px * ORBIT_SPEED;
    const dt = Math.min(0.1, Math.max(0.004, (now - this.wheelAt) / 1000));
    this.wheelAt = now;
    this.azimuth += da;
    // the speed it is turning at: what it coasts on when the swipe ends
    this.vAz += (Math.max(-12, Math.min(12, da / dt)) - this.vAz) * 0.5;
    this.vPolar = 0;
  }

  private readonly noMenu = (e: Event) => e.preventDefault();

  private readonly dbl = () => this.onReset?.();
}
