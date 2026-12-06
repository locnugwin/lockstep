import { createRef, useEffect, useMemo, useState, type RefObject } from 'react';
import type { Lm, RawFrame } from '@/pose/cleanup';
import { makeDemoRecording } from '@/pose/demoGait';
import { drawPose } from '@/pose/drawPose';
import type { Point, Side } from '@/pose/landmarks';
import type { Limb } from '@/pose/limb';
import type { Buckle, SwingOut } from '@/coach/buckles';

type FormEvents = { buckles: Buckle[]; swingOuts: SwingOut[] };
import { LivePoseFeed, type LiveView } from '@/pose/liveLift';
import { LiveSmoother } from '@/pose/oneEuro';
import { RtmPose, liftToWorld } from '@/pose/rtmpose';
import { SpikeGuard } from '@/pose/spikeGuard';
import { GAP_S, NOTHING_KEPT, buildCapture, packFrames, unpackRecording, type FromCaptureWorker, type ToCaptureWorker } from './buildCapture';
import type { CamState, CamStatus, CaptureResult, LiveCams } from './types';

export { buildCapture };

/**
 * The cameras of the /live page: two of them, started without being asked, both tracked on the
 * native pose server (in the browser when it isn't running), feeding the live 3D body and the
 * timed capture.
 *
 *   pickCameras     which device is camera 1 (the laptop) and camera 2 (the phone)
 *   makeFakeWalker  ?fake=1 / ?fake=2: a synthetic walker instead of cameras, for testing
 *   buildCapture    the kept frames of a capture -> a Recording (buildCapture.ts, run in captureWorker.ts)
 *   LiveCamEngine   everything that runs outside React (streams, tracking, feed, capture)
 *   useLiveCams     the hook the page uses
 *
 * Each camera runs its own loop (new video frame -> pose -> overlay / feed / capture), and the
 * two loops' requests overlap on the pose server's socket, so neither camera waits for the
 * other's pre-processing. Frames are read straight from the <video> into the small model
 * inputs: no full-frame copies.
 */

/** seconds on the page's monotonic clock: the one clock every camera's frames are stamped with */
const now = () => performance.now() / 1000;

// ---------------------------------------------------------------- which camera is which

/** the part of MediaDeviceInfo the choice needs */
export interface CamDevice {
  deviceId: string;
  label: string;
}

/** localStorage `lockstep.cams`: pick a camera by a piece of its name instead */
export interface CamOverride {
  cam1?: string;
  cam2?: string;
}

/** a laptop's infrared (face unlock) camera: a grey picture nothing can be tracked in */
const INFRARED = /\bIR\b|infrared/i;
/** not a camera of its own: a v4l2loopback / virtual device something else feeds pictures into */
const LOOPBACK = /pixel camera|scuba cat|loopback|virtual|dummy|\bobs\b|droidcam|iriun|\bcamo\b/i;
const PHONE = /pixel|phone|android|droidcam|iriun|\bcamo\b|continuity/i;
/** a looping picture with nobody to track in it: only better than an empty tile */
const FILLER = /scuba cat/i;
const LAPTOP = /usb webcam/i;
const BUILT_IN = /webcam|integrated|built-in|facetime|hd camera/i;

const laptopRank = (label: string) =>
  !LOOPBACK.test(label) ? (LAPTOP.test(label) ? 0 : BUILT_IN.test(label) ? 1 : 2) : FILLER.test(label) ? 5 : PHONE.test(label) ? 3 : 4;
const phoneRank = (label: string) => (FILLER.test(label) ? 3 : PHONE.test(label) ? 0 : LOOPBACK.test(label) ? 2 : 1);

/**
 * Camera 1 is the laptop's own webcam (never its infrared camera, and never a loopback device
 * while a real camera exists). Camera 2's candidates come best first: the phone, then any
 * other real camera, then other loopback devices (the picture-only filler last); the caller
 * takes the first that really delivers frames.
 */
export function pickCameras(devices: CamDevice[], override: CamOverride = {}): { cam1: CamDevice | null; cam2: CamDevice[] } {
  const usable = devices.filter((d) => !INFRARED.test(d.label));
  const named = (part?: string) => (part ? usable.filter((d) => d.label.toLowerCase().includes(part.toLowerCase())) : []);
  const by = (rank: (label: string) => number) => (a: CamDevice, b: CamDevice) => rank(a.label) - rank(b.label);
  const cam1 = named(override.cam1)[0] ?? [...usable].sort(by(laptopRank))[0] ?? null;
  // an override may name the very camera that is camera 1 (one camera shown twice, for testing)
  const forced = named(override.cam2);
  const rest = usable.filter((d) => d !== cam1 && !forced.includes(d)).sort(by(phoneRank));
  return { cam1, cam2: [...forced, ...rest] };
}

/** a camera that only shows a picture (the looping cat): shown in its tile, never tracked */
export const pictureOnly = (label: string) => FILLER.test(label);

/** "USB webcam: USB webcam (0c45:6366)" -> "USB webcam" */
export function camName(label: string): string {
  const base = label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim();
  return base.split(': ')[0] || 'Camera';
}

function readOverride(): CamOverride {
  try {
    const o: unknown = JSON.parse(localStorage.getItem('lockstep.cams') ?? '{}');
    return o && typeof o === 'object' ? (o as CamOverride) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- synthetic walker (?fake=1)

/** the synthetic cameras' picture shape */
export const FAKE_ASPECT = 16 / 9;
/** one stride of the demo gait at cadence 100 */
const STRIDE_S = 1.2;
const GAIT_FPS = 120;
/** one walk across, the turnaround after it, and the walking speed (m/s) that fits the stride */
const PASS_S = 3.6;
const TURN_S = 0.8;
const SPEED = 0.95;
const CYCLE_S = 2 * (PASS_S + TURN_S);
/** side camera: image heights per metre (head to ankles fill a little over half the frame) */
const SIDE_SCALE = 0.37;
/** front camera: the same at its distance from the middle of the walkway (m), and where the hips sit */
const FRONT_SCALE = 0.355;
const FRONT_DISTANCE = 6;
const FRONT_HIP_Y = 0.46;
/** a stumble: the trunk pitches forward this far (degrees) as the knee gives way */
const STUMBLE_LEAN_DEG = 32;

const smoothstep = (u: number) => {
  const c = Math.min(1, Math.max(0, u));
  return c * c * (3 - 2 * c);
};
const wrap = (t: number, period: number) => ((t % period) + period) % period;
/** the joints the pose model reports (the rest of the 33 sit on the nose, unseen: see HALPE_TO_MP) */
const TRACKED = [0, 2, 5, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32];
/** shoulders, arms and head: what leans when the trunk pitches */
const UPPER = [0, 2, 5, 7, 8, 11, 12, 13, 14, 15, 16];

export interface FakeWalker {
  /** both cameras' image landmarks (MediaPipe-33 layout, normalised) at time t (s) */
  at(t: number): { side: Lm[]; front: Lm[] };
  /** make the prosthetic knee give way, with a lurch of the trunk, at the first good moment from t on; returns when */
  stumbleAt(t: number): number;
}

/**
 * A walker made from the demo gait (demoGait.ts), given a head, swinging arms and a walkway:
 * back and forth across the side camera, toward and away from the front camera, turning round
 * at each end. What comes out has the shape the pose model's output has, so everything after
 * the model (overlay, live 3D, capture, analysis) runs as it does on a real person.
 */
export function makeFakeWalker(prosthetic: Side = 'left'): FakeWalker {
  const gait = (seconds: number, giveWayAt: number[] = []) =>
    makeDemoRecording({ seconds, fps: GAIT_FPS, cadence: 100, prostheticSide: prosthetic, giveWayAt }).frames;
  const stride = gait(STRIDE_S);
  let trip: { t: number; from: number; frames: { world: Point[] }[] } | null = null;

  /** which way the body faces (radians about the vertical): 0 along the walkway, pi coming back */
  const yawAt = (t: number) => {
    const u = wrap(t, CYCLE_S);
    if (u < PASS_S) return 0;
    if (u < PASS_S + TURN_S) return Math.PI * smoothstep((u - PASS_S) / TURN_S);
    if (u < 2 * PASS_S + TURN_S) return Math.PI;
    return Math.PI * (1 + smoothstep((u - 2 * PASS_S - TURN_S) / TURN_S));
  };
  // where the hips are along the walkway: walking speed along the way the body faces, summed
  // over one out-and-back cycle (the turns cancel out, so it closes)
  const STEPS = Math.round(CYCLE_S * 240);
  const way = new Float32Array(STEPS + 1);
  way[0] = (-SPEED * PASS_S) / 2;
  for (let k = 0; k < STEPS; k++) way[k + 1] = way[k] + (SPEED * Math.cos(yawAt((k + 0.5) / 240))) / 240;
  const wayAt = (t: number) => {
    const f = wrap(t, CYCLE_S) * 240;
    const i = Math.min(STEPS - 1, Math.floor(f));
    return way[i] + (way[i + 1] - way[i]) * (f - i);
  };

  const body: Point[] = Array.from({ length: 33 }, () => [0, 0, 0, 0]);
  /** the demo gait's legs and shoulders at a time on its own clock, between its frames */
  const legs = (frames: { world: Point[] }[], tl: number) => {
    const f = Math.max(0, tl * GAIT_FPS);
    const i = Math.min(frames.length - 2, Math.floor(f));
    const u = Math.min(1, f - i);
    const a = frames[i].world;
    const b = frames[i + 1].world;
    for (let k = 11; k < 33; k++) for (let c = 0; c < 3; c++) body[k][c] = a[k][c] + (b[k][c] - a[k][c]) * u;
  };

  const at = (t: number) => {
    const dt = trip ? t - trip.t : Infinity;
    if (trip && Math.abs(dt) < STRIDE_S / 2) legs(trip.frames, trip.from + dt);
    else legs(stride, wrap(t, STRIDE_S));
    // arms swing against the legs, bent a little at the elbow
    const swing = 0.35 * Math.cos((2 * Math.PI * t) / STRIDE_S);
    for (const [shoulder, elbow, wrist, a] of [
      [11, 13, 15, -swing],
      [12, 14, 16, swing],
    ]) {
      const s = body[shoulder];
      body[elbow] = [s[0] + 0.29 * Math.sin(a), s[1] + 0.29 * Math.cos(a), s[2] * 1.15, 0];
      body[wrist] = [body[elbow][0] + 0.26 * Math.sin(a + 0.3), body[elbow][1] + 0.26 * Math.cos(a + 0.3), s[2] * 1.2, 0];
    }
    body[0] = [0.1, -0.66, 0, 0];
    body[2] = [0.085, -0.69, 0.032, 0];
    body[5] = [0.085, -0.69, -0.032, 0];
    body[7] = [0, -0.675, 0.075, 0];
    body[8] = [0, -0.675, -0.075, 0];
    // a stumble pitches everything above the hips forward, fast, then recovers
    const lean = trip && dt > 0 && dt < 1.2 ? ((STUMBLE_LEAN_DEG * Math.PI) / 180) * smoothstep((dt - 0.05) / 0.2) * (1 - smoothstep((dt - 0.4) / 0.7)) : 0;
    if (lean) {
      const c = Math.cos(lean);
      const s = Math.sin(lean);
      for (const k of UPPER) {
        const [x, y] = body[k];
        body[k][0] = x * c - y * s;
        body[k][1] = x * s + y * c;
      }
    }
    const yaw = yawAt(t);
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const along = wayAt(t);
    const hidden = (): Lm => ({ x: 0, y: 0, z: 0, visibility: 0 });
    const side = Array.from({ length: 33 }, hidden);
    const front = Array.from({ length: 33 }, hidden);
    for (const k of TRACKED) {
      const [x, y, z] = body[k];
      const xr = along + x * cy - z * sy;
      const zr = x * sy + z * cy;
      side[k] = { x: 0.5 + (xr * SIDE_SCALE) / FAKE_ASPECT, y: 0.5 + y * SIDE_SCALE, z: 0, visibility: 0.92 };
      // the front camera stands past the far end of the walkway: nearer means bigger
      const s = (FRONT_SCALE * FRONT_DISTANCE) / (FRONT_DISTANCE - xr);
      front[k] = { x: 0.5 + (zr * s) / FAKE_ASPECT, y: FRONT_HIP_Y + y * s, z: 0, visibility: 0.92 };
    }
    for (const view of [side, front]) for (let k = 0; k < 33; k++) if (!view[k].visibility) view[k] = { x: view[0].x, y: view[0].y, z: 0, visibility: 0 };
    return { side, front };
  };

  const stumbleAt = (from: number) => {
    // while the prosthetic leg is taking weight, in the middle of a walk across (not a turn)
    const offset = prosthetic === 'right' ? 0.5 : 0;
    let t = from;
    for (let k = 0; k < 60 * CYCLE_S; k++, t += 1 / 60) {
      const phase = wrap(t / STRIDE_S + offset, 1);
      const steady = yawAt(t - 1) === yawAt(t + 1.3) && Math.abs(Math.sin(yawAt(t))) < 1e-6;
      if (steady && Math.abs(phase - 0.25) < 0.02) break;
    }
    const from0 = STRIDE_S + wrap(t, STRIDE_S);
    trip = { t, from: from0, frames: gait(3 * STRIDE_S, [from0]) };
    return t;
  };

  return { at, stumbleAt };
}

// ---------------------------------------------------------------- the engine

/** give a camera this long to open, and again to show its first frame, before moving on */
const OPEN_TIMEOUT_MS = 3000;
/** try a camera that didn't work again after this long (and at once when devices change) */
const RETRY_S = 6;
/** look for a better camera 2 (the phone being plugged in) this often */
const MANAGE_EVERY_S = 4;
/** a live camera with no new frame for this long has gone away */
const STALL_S = 4;
/** with no one in a camera, look again only this often (s): finding a person is the costly step */
const LOOK_AGAIN_S = [0.2, 0.4];
/** camera 1 is owed this many tracked frames a second before camera 2 gets an equal share of a busy pose server */
const LEAD_FPS = 23;
/** while someone is tracked, re-run the person detector every this many frames (boxes follow the pose in between) */
const DET_EVERY = 20;
/** a pose stays "current" this long (s) */
const FRESH_S = 0.5;
/** the other camera must see the person better for this long (s) before it becomes the primary */
const PRIMARY_HOLD_S = 1.5;
const PRIMARY_MARGIN = 0.12;
/** camera 2 must have (or have lost) the walker this long (s) before the cameras' live-3D roles change */
const ROLE_HOLD_S = 0.4;
/** a mid-capture buckle check not answered by then is given up (the next one can start) */
const BUCKLE_CHECK_TIMEOUT_MS = 4000;
/** building on the page (no worker): wait this long after the capture ends first (see finishCapture) */
const BUILD_AFTER_MS = 150;
/** a worker that hasn't answered in this long is given up on, and the page builds the recording itself */
const WORKER_TIMEOUT_MS = 6000;
/** the overlay is drawn at up to this many lines: plenty for dots and bones, cheap to composite */
const OVERLAY_LINES = 540;
const QUALITY_JOINTS = [0, 11, 12, 23, 24, 25, 26, 27, 28];

/**
 * 960x540 rather than 720p: the pose model looks at a 192x256 crop and the tiles are small, so
 * the extra pixels only cost time (every new video frame is converted for the canvas in full:
 * ~10 ms at 720p in Chromium on this laptop, per camera, on the main thread).
 */
const SIZE = { width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 30 } };
const MISSING = ['Camera not connected', 'Phone camera not connected'];
const RVFC = typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

type LivePose = { t: number; img: Lm[]; world: Lm[] | null };

interface Slot {
  status: CamStatus;
  label: string;
  stream: MediaStream | null;
  deviceId: string;
  /** a filler picture: shown, not tracked (the pose model finds "people" in a dancing cat) */
  pictureOnly: boolean;
  /** the <video> the stream is playing in (the tile's), and a token that ends its frame loop */
  el: HTMLVideoElement | null;
  loop: number;
  lastFrameAt: number;
  /** a video frame has arrived that hasn't been analysed */
  fresh: boolean;
  /** a pose request for this camera is on its way */
  busy: boolean;
  /** the tracker is following someone here (else it has to look for a person first) */
  tracking: boolean;
  lastTry: number;
  /** when the last pose came back, and how many a second lately */
  lastDone: number;
  rate: number;
  detected: boolean;
  seenAt: number;
  /** when the current unbroken run of detections began */
  seenSince: number;
  pose: LivePose | null;
  /** how well the person is seen (0..1): share of head, trunk and leg joints confidently in frame */
  quality: number;
  aspect: number;
  guard: SpikeGuard;
  smooth: LiveSmoother;
  done: number;
  fps: number;
}

const newSlot = (): Slot => ({
  status: 'starting',
  label: 'Starting camera…',
  stream: null,
  deviceId: '',
  pictureOnly: false,
  el: null,
  loop: 0,
  lastFrameAt: 0,
  fresh: false,
  busy: false,
  tracking: false,
  lastTry: -Infinity,
  lastDone: 0,
  rate: 0,
  detected: false,
  seenAt: -Infinity,
  seenSince: -Infinity,
  pose: null,
  quality: 0,
  aspect: 16 / 9,
  guard: new SpikeGuard(),
  smooth: new LiveSmoother(),
  done: 0,
  fps: 0,
});

const inFrame = (p: Lm) => p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1;
const stopStream = (s: MediaStream | null) => s?.getTracks().forEach((t) => t.stop());
const onScreen = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
};

/** true once the stream has shown a picture (a loopback device nothing feeds never does) */
function showsPicture(stream: MediaStream, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      clearInterval(poll);
      v.srcObject = null;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), ms);
    const poll = setInterval(() => {
      if (v.readyState >= 2 && v.videoWidth > 0) finish(true);
    }, 50);
    v.srcObject = stream;
    v.play().catch(() => {});
  });
}

export interface LiveCamsView {
  cams: [CamState, CamState];
  backend: string;
}

/** Everything about the cameras that lives outside React. One per page; `start` / `stop` with the page. */
export class LiveCamEngine {
  readonly videoRefs: LiveCams['videoRefs'] = [createRef<HTMLVideoElement>(), createRef<HTMLVideoElement>()];
  readonly overlayRefs: LiveCams['overlayRefs'] = [createRef<HTMLCanvasElement>(), createRef<HTMLCanvasElement>()];
  readonly primaryVideoRef: RefObject<HTMLVideoElement | null> = createRef<HTMLVideoElement>();
  readonly primaryPoseRef: RefObject<LivePose | null> = createRef<LivePose>();
  readonly feed = new LivePoseFeed();
  /** 0 with real cameras; 1 or 2 synthetic views (?fake=) */
  readonly fake: 0 | 1 | 2;
  private stumble: boolean;
  private slots: [Slot, Slot] = [newSlot(), newSlot()];
  private backend = 'starting…';
  private limb: Limb | undefined;
  private walker: FakeWalker | null = null;

  private stopped = true;
  /** bumped on every start / stop, so work begun before it knows it is stale */
  private run = 0;
  private onChange: ((v: LiveCamsView) => void) | null = null;
  private published = '';
  private timers: ReturnType<typeof setInterval>[] = [];
  private fpsSince = 0;
  private managedAt = 0;

  private rtm: RtmPose | null = null;
  /** the native server takes both cameras' requests at once; in the browser the model runs one at a time */
  private parallel = false;
  private inFlight = 0;
  private turn = 0;
  /** poses camera 1 has finished since camera 2 last started one */
  private leadDone = 0;
  private errors = 0;

  private managing = false;
  private manageAgain = false;
  private denied = false;
  private probing = false;
  /** a better camera 2 than the one showing might still turn up */
  private wantBetter = true;
  /** cameras that didn't work, and when to try them again */
  private retryAt = new Map<string, number>();
  /** cameras being opened that haven't answered yet (e.g. a permission prompt still showing) */
  private opening = new Set<string>();
  /** streams opened but not placed yet: the permission probe, or one that answered late */
  private spare = new Map<string, MediaStream>();

  private primary = 0;
  private betterSince: number | null = null;
  /** which camera's pose is pushed as the live 3D's 'side' view (see route) */
  private sideCam = 0;

  private cap = { on: false, t0: 0, duration: 0, frames: [[], []] as [RawFrame[], RawFrame[]] };
  private listeners = new Set<(f: RawFrame) => void>();
  /** builds the recording off the main thread (captureWorker.ts); null until a capture starts */
  private worker: Worker | null = null;
  /** the worker failed once: build on the page from now on */
  private workerBroken = false;
  private builds = new Map<number, (r: { result: CaptureResult; ms: number } | null) => void>();
  private buildId = 0;
  /** the buckle check in flight (at most one), resolved by the worker's answer */
  private bucklesPending: { id: number; resolve: (b: FormEvents | null) => void } | null = null;

  constructor(search = typeof location === 'undefined' ? '' : location.search) {
    const q = new URLSearchParams(search);
    const fake = q.get('fake');
    this.fake = fake === '2' ? 2 : fake === '1' ? 1 : 0;
    this.stumble = q.get('stumble') === '1';
    if (this.fake) this.walker = makeFakeWalker();
  }

  // ---------- life cycle ----------

  start(onChange: (v: LiveCamsView) => void): () => void {
    this.onChange = onChange;
    this.stopped = false;
    const run = ++this.run;
    if (import.meta.env.DEV) (globalThis as { __liveCams?: unknown }).__liveCams = this;
    if (this.fake) this.startFake();
    else {
      void this.loadTracker(run);
      void this.manage();
      navigator.mediaDevices?.addEventListener('devicechange', this.onDeviceChange);
    }
    this.fpsSince = now();
    this.timers.push(setInterval(this.housekeeping, 400));
    this.publish();
    return () => this.stop();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.run++;
    this.onChange = null;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (!this.fake) navigator.mediaDevices?.removeEventListener('devicechange', this.onDeviceChange);
    for (const i of [0, 1]) {
      this.closeSlot(i);
      this.slots[i] = newSlot();
    }
    for (const s of this.spare.values()) stopStream(s);
    this.spare.clear();
    this.retryAt.clear();
    this.cap.on = false;
    this.primaryVideoRef.current = null;
    this.primaryPoseRef.current = null;
    this.feed.clear();
    void this.rtm?.release();
    this.rtm = null;
    this.endWorker(false);
    this.inFlight = 0;
    this.backend = 'starting…';
    this.published = '';
  }

  setLimb(limb: Limb | undefined) {
    if (this.fake && limb?.side !== this.limb?.side) this.walker = makeFakeWalker(limb?.side);
    this.limb = limb;
  }

  /** what React shows: the two cameras' state and where tracking runs */
  view(): LiveCamsView {
    const cam = (s: Slot): CamState => ({ status: s.status, label: s.label, detected: s.detected, fps: Math.round(s.fps) });
    return { cams: [cam(this.slots[0]), cam(this.slots[1])], backend: this.backend };
  }

  private publish() {
    const v = this.view();
    const key = JSON.stringify(v);
    if (key === this.published) return;
    this.published = key;
    this.onChange?.(v);
  }

  private setCam(i: number, status: CamStatus, label: string) {
    this.slots[i].status = status;
    this.slots[i].label = label;
    this.publish();
  }

  private housekeeping = () => {
    const t = now();
    const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
    const window_ = t - this.fpsSince;
    this.slots.forEach((s, i) => {
      // the tile may have been mounted, or mounted again somewhere else, since last time
      this.bind(i);
      // a hidden page or a tile that is off screen gets no video frames: not the camera's fault
      if (!visible || !s.el || !onScreen(s.el)) s.lastFrameAt = t;
      else if (s.stream && t - s.lastFrameAt > STALL_S) this.failSlot(i);
      if (s.detected && t - s.seenAt > 1) {
        s.detected = false;
        this.drawOverlay(i, null);
      }
      if (window_ >= 0.5) {
        s.fps = s.done / window_;
        s.done = 0;
      }
    });
    if (window_ >= 0.5) this.fpsSince = t;
    this.choosePrimary(t);
    this.publish();
    if (!this.fake && t - this.managedAt > MANAGE_EVERY_S && (!this.slots[0].stream || this.wantBetter)) void this.manage();
  };

  // ---------- cameras ----------

  private onDeviceChange = () => {
    // something was plugged in or out: everything is worth another try right away
    this.retryAt.clear();
    void this.manage();
  };

  /** Open what should be open: camera 1, and the best camera 2 that really delivers frames. */
  private manage = async () => {
    if (this.stopped || this.denied) return;
    if (this.managing) {
      this.manageAgain = true;
      return;
    }
    this.managing = true;
    this.managedAt = now();
    const run = this.run;
    try {
      const devices = await this.listCameras(run);
      if (!devices || run !== this.run) return;
      const pick = pickCameras(devices, readOverride());
      const [a, b] = this.slots;
      if (a.stream && !devices.some((d) => d.deviceId === a.deviceId)) this.closeSlot(0);
      if (!a.stream) {
        if (!pick.cam1) this.setCam(0, 'missing', 'No camera found');
        else {
          const got = await this.open(pick.cam1, run);
          if (run !== this.run) return;
          if (got instanceof MediaStream) this.assign(0, pick.cam1, got);
          else if (got) this.setCam(0, got.status, got.label);
        }
      }
      // camera 2: anything better than what is showing now
      if (b.stream && !devices.some((d) => d.deviceId === b.deviceId)) this.closeSlot(1);
      const current = b.stream ? pick.cam2.findIndex((d) => d.deviceId === b.deviceId) : -1;
      const better = current < 0 ? pick.cam2 : pick.cam2.slice(0, current);
      for (const candidate of better) {
        if (candidate.deviceId === a.deviceId && candidate.deviceId === pick.cam1?.deviceId && a.stream) {
          // the same camera twice (an override asked for it): share the stream
          this.closeSlot(1);
          this.assign(1, candidate, a.stream.clone());
          break;
        }
        const got = await this.open(candidate, run);
        if (run !== this.run) return;
        if (!(got instanceof MediaStream)) continue;
        this.closeSlot(1);
        this.assign(1, candidate, got);
        break;
      }
      if (!b.stream) this.setCam(1, 'missing', MISSING[1]);
      this.wantBetter = !b.stream || pick.cam2.findIndex((d) => d.deviceId === b.deviceId) !== 0;
    } finally {
      this.managing = false;
      if (this.manageAgain && !this.stopped) {
        // asked again meanwhile (a camera answered late, or the page restarted the engine)
        this.manageAgain = false;
        void this.manage();
      } else {
        // the permission probe's stream, if it wasn't a camera we wanted
        for (const s of this.spare.values()) stopStream(s);
        this.spare.clear();
      }
    }
  };

  /** the video inputs, with their names (which browsers only give once a camera has been allowed) */
  private async listCameras(run: number): Promise<CamDevice[] | null> {
    const md = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
    if (!md?.enumerateDevices) {
      for (const i of [0, 1]) this.setCam(i, 'error', 'This browser cannot use cameras here');
      return null;
    }
    const list = async () => (await md.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    let cams = await list();
    if (cams.some((d) => !d.label) && !this.slots[0].stream) {
      if (this.probing) return null;
      this.probing = true;
      try {
        // no time limit: the browser may be showing its permission prompt
        const probe = await md.getUserMedia({ video: SIZE, audio: false });
        const id = probe.getVideoTracks()[0]?.getSettings().deviceId;
        if (id && !this.stopped) this.spare.set(id, probe);
        else stopStream(probe);
        if (run !== this.run) return null;
      } catch (e) {
        if (run !== this.run) return null;
        const name = e instanceof DOMException ? e.name : '';
        this.denied = name === 'NotAllowedError' || name === 'SecurityError';
        const [status, label]: [CamStatus, string] = this.denied
          ? ['error', 'Camera permission was denied. Allow it in the address bar, then reload.']
          : name === 'NotFoundError'
            ? ['missing', 'No camera found']
            : ['error', name === 'NotReadableError' ? 'The camera is in use by another app' : e instanceof Error ? e.message : String(e)];
        this.setCam(0, status, label);
        this.setCam(1, status === 'error' ? 'error' : 'missing', status === 'error' ? label : MISSING[1]);
        return null;
      } finally {
        this.probing = false;
      }
      cams = await list();
    }
    return cams.map((d) => ({ deviceId: d.deviceId, label: d.label }));
  }

  /**
   * A stream from this camera that is really showing pictures, or what to say instead; null
   * when it is not this camera's turn to be tried (it failed a moment ago, or is still opening).
   */
  private async open(dev: CamDevice, run: number): Promise<MediaStream | { status: CamStatus; label: string } | null> {
    const fail = (status: CamStatus, label: string, retryIn = RETRY_S) => {
      this.retryAt.set(dev.deviceId, now() + retryIn);
      return { status, label };
    };
    let stream = this.spare.get(dev.deviceId) ?? null;
    this.spare.delete(dev.deviceId);
    if (!stream) {
      if (this.opening.has(dev.deviceId) || (this.retryAt.get(dev.deviceId) ?? 0) > now()) return null;
      this.opening.add(dev.deviceId);
      const asked = navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: dev.deviceId }, ...SIZE }, audio: false });
      // a loopback device with nothing feeding it can leave this hanging for ever
      const answer = await Promise.race([
        asked.then(
          (s) => s,
          (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
        ),
        new Promise<null>((r) => setTimeout(() => r(null), OPEN_TIMEOUT_MS)),
      ]);
      if (answer === null) {
        // if it does answer later (say, a permission prompt was showing), use it then
        void asked.then(
          (s) => {
            this.opening.delete(dev.deviceId);
            if (this.stopped) return stopStream(s);
            this.spare.set(dev.deviceId, s);
            this.retryAt.delete(dev.deviceId);
            void this.manage();
          },
          () => this.opening.delete(dev.deviceId),
        );
        return fail('missing', MISSING[0]);
      }
      this.opening.delete(dev.deviceId);
      if (answer instanceof Error) {
        if (answer.name === 'NotAllowedError') return fail('error', 'Camera permission was denied. Allow it in the address bar, then reload.', Infinity);
        if (answer.name === 'NotReadableError') return fail('error', 'The camera is in use by another app');
        return fail('missing', MISSING[0]);
      }
      stream = answer;
    }
    const shows = run === this.run && (await showsPicture(stream, OPEN_TIMEOUT_MS));
    if (run !== this.run) {
      stopStream(stream);
      return null;
    }
    if (!shows) {
      stopStream(stream);
      return fail('missing', MISSING[0]);
    }
    return stream;
  }

  private assign(i: number, dev: CamDevice, stream: MediaStream) {
    const s = this.slots[i];
    s.stream = stream;
    s.deviceId = dev.deviceId;
    s.pictureOnly = pictureOnly(dev.label);
    s.lastFrameAt = now();
    for (const track of stream.getVideoTracks())
      track.addEventListener('ended', () => {
        if (this.slots[i].stream === stream) this.failSlot(i);
      });
    this.setCam(i, 'live', camName(dev.label));
    this.bind(i);
  }

  /** a camera that was working stopped: say so, and keep trying to get it (or another) back */
  private failSlot(i: number) {
    this.retryAt.set(this.slots[i].deviceId, now() + RETRY_S / 2);
    this.closeSlot(i);
    this.setCam(i, 'missing', MISSING[i]);
    void this.manage();
  }

  private closeSlot(i: number) {
    const s = this.slots[i];
    stopStream(s.stream);
    s.stream = null;
    s.deviceId = '';
    s.loop++;
    if (s.el) s.el.srcObject = null;
    s.el = null;
    s.fresh = s.tracking = s.detected = false;
    s.pose = null;
    s.fps = 0;
    this.drawOverlay(i, null);
    const view: LiveView | null = i === this.sideCam ? 'side' : i === 0 ? 'front' : null;
    if (view && this.feed.views[view]) this.feed.push(view, null, s.aspect, now());
  }

  /** play camera i's stream in its tile's <video> (whenever either changes) and watch its frames */
  private bind(i: number) {
    const s = this.slots[i];
    const el = this.videoRefs[i].current;
    if (s.el !== el) {
      if (s.el && s.el.srcObject === s.stream) s.el.srcObject = null;
      s.el = el;
      s.loop++;
    }
    if (!el || this.fake || el.srcObject === s.stream) return;
    el.srcObject = s.stream;
    if (!s.stream) return;
    el.muted = true;
    el.play().catch(() => {});
    s.lastFrameAt = now();
    this.watch(i, el, ++s.loop);
  }

  private watch(i: number, el: HTMLVideoElement, token: number) {
    const s = this.slots[i];
    let lastTime = -1;
    const onFrame = () => {
      if (s.loop !== token || this.stopped) return;
      // without requestVideoFrameCallback: every display frame, so check the picture changed
      if (RVFC || el.currentTime !== lastTime) {
        lastTime = el.currentTime;
        s.lastFrameAt = now();
        s.fresh = true;
        this.pump(i);
      }
      schedule();
    };
    const schedule = () => (RVFC ? el.requestVideoFrameCallback(onFrame) : requestAnimationFrame(onFrame));
    schedule();
  }

  // ---------- tracking ----------

  private async loadTracker(run: number) {
    try {
      // RtmPose uses the native pose server when one is running, else onnxruntime in the browser
      const rtm = await RtmPose.create('tiny');
      if (run !== this.run) return void rtm.release();
      rtm.detEvery = DET_EVERY;
      this.rtm = rtm;
      this.errors = 0;
      this.parallel = rtm.backend.startsWith('native');
      this.backend = this.parallel ? rtm.backend : `browser ${rtm.backend.toLowerCase()}`;
    } catch (e) {
      if (run !== this.run) return;
      console.warn('Pose tracking could not start:', e);
      this.backend = 'tracking unavailable';
      setTimeout(() => run === this.run && void this.loadTracker(run), 5000);
    }
    this.publish();
  }

  /** start a pose request for camera i if it has a new frame and nothing is in the way */
  private pump(i: number) {
    const rtm = this.rtm;
    const s = this.slots[i];
    const el = s.el;
    if (!rtm || this.stopped || s.busy || !s.fresh || s.pictureOnly || !el || el.readyState < 2 || !el.videoWidth) return;
    if (!this.parallel && this.inFlight > 0) return;
    const t = now();
    if (!s.tracking && t - s.lastTry < LOOK_AGAIN_S[i]) return;
    if (i === 1 && this.parallel) {
      // When the pose server can't keep up with both (the 3D view shares its GPU), the cameras
      // take turns, and camera 1 gets two turns to camera 2's one while it is short of
      // LEAD_FPS. When camera 1 has nothing to do, camera 2 never waits.
      const lead = this.slots[0];
      const turns = lead.rate >= LEAD_FPS ? 1 : 2;
      if (lead.tracking && (lead.busy || lead.fresh) && this.leadDone < turns) return;
      this.leadDone = 0;
    }
    const W = el.videoWidth;
    const H = el.videoHeight;
    const run = this.run;
    s.busy = true;
    s.fresh = false;
    s.lastTry = t;
    this.inFlight++;
    // reads the frame out of the <video> before it returns; only the model run is awaited
    rtm
      .estimate(el, W, H, `cam${i}`)
      .then(
        (r) => {
          if (run !== this.run) return;
          this.errors = 0;
          s.tracking = !!r;
          // poses per second lately (a running average over about a quarter of a second)
          const done = now();
          s.rate += 0.15 * (1 / Math.max(1e-3, done - s.lastDone) - s.rate);
          s.lastDone = done;
          this.onPose(i, r ? r.img : null, W / H, t);
        },
        (e: unknown) => run === this.run && this.trackerFailed(e),
      )
      .finally(() => {
        if (run !== this.run) return;
        s.busy = false;
        this.inFlight--;
        if (this.parallel) {
          if (i === 0) this.leadDone++;
          this.pump(0);
          this.pump(1);
          return;
        }
        // one model run at a time: camera 1 gets two turns in three, so camera 2 can't starve it
        this.turn = (this.turn + 1) % 3;
        const first = this.turn === 2 ? 1 : 0;
        this.pump(first);
        this.pump(1 - first);
      });
  }

  private trackerFailed(e: unknown) {
    if (++this.errors < 3) return console.warn('pose estimate failed', e);
    // e.g. the native server was stopped: start over (which falls back to the browser)
    console.warn('Pose tracking stopped, starting it again:', e);
    void this.rtm?.release();
    this.rtm = null;
    this.backend = 'starting…';
    this.publish();
    const run = this.run;
    setTimeout(() => run === this.run && void this.loadTracker(run), 1000);
  }

  /**
   * One tracked frame of camera i (or null: nobody there), from the model or the synthetic
   * walker: spike guard and smoothing as in the tracking lab, then the overlay, the live 3D
   * feed, the primary-camera choice and the capture.
   */
  onPose(i: number, raw: Lm[] | null, aspect: number, t: number) {
    const s = this.slots[i];
    s.done++;
    if (!raw) {
      if (s.detected) this.drawOverlay(i, null);
      s.detected = false;
      s.pose = null;
      this.route(i, null, aspect, t);
      this.choosePrimary(t);
      return;
    }
    if (t - s.seenAt > ROLE_HOLD_S) {
      // back after a break: don't smooth from where they were before it
      s.guard.reset();
      s.smooth.reset();
      s.seenSince = t;
    }
    const g = s.guard.apply(raw, liftToWorld(raw, aspect), aspect, t);
    const img = s.smooth.apply(g.img, t);
    s.pose = { t, img, world: g.world };
    s.seenAt = t;
    s.detected = true;
    s.aspect = aspect;
    let q = 0;
    for (const k of QUALITY_JOINTS) if (inFrame(img[k])) q += img[k].visibility;
    s.quality = q / QUALITY_JOINTS.length;
    this.drawOverlay(i, img);
    this.route(i, img, aspect, t);
    this.choosePrimary(t);

    const cap = this.cap;
    if (!cap.on || t < cap.t0) return;
    const kept = cap.frames[i];
    const prev = kept[kept.length - 1];
    const frame: RawFrame = { t: t - cap.t0, img: g.img, world: g.world };
    // mark a break in tracking, so the clean-up doesn't join the frames either side of it
    if (prev?.img && frame.t - prev.t > GAP_S) kept.push({ t: prev.t + 1 / 30, img: null, world: null });
    kept.push(frame);
    // The safety watch reads knee bend and trunk pitch, which only a side view shows: so it gets
    // the camera serving as the side view (camera 2 while it has the walker, else camera 1,
    // which is then also the primary).
    if (i === this.sideCam) for (const fn of this.listeners) fn(frame);
  }

  /**
   * The live 3D takes a 'side' view (which it can lift on its own) and an optional 'front'
   * view. Camera 1 is the front and camera 2 (the phone) the side; while camera 2 has no one,
   * camera 1 stands in as the side view so one camera is enough.
   */
  private route(i: number, img: Lm[] | null, aspect: number, t: number) {
    const feed = this.feed;
    const phone = this.slots[1];
    if (this.sideCam === 1 && t - phone.seenAt > ROLE_HOLD_S) this.sideCam = 0;
    else if (this.sideCam === 0 && phone.detected && t - phone.seenSince > ROLE_HOLD_S) this.sideCam = 1;
    const view: LiveView | null = i === this.sideCam ? 'side' : i === 0 ? 'front' : null;
    if (view) {
      if (img) feed.push(view, img, aspect, t);
      // a missed frame or two is not "gone": the body would blink out and take a moment to return
      else if (feed.views[view] && t - this.slots[i].seenAt > ROLE_HOLD_S) feed.push(view, null, aspect, t);
    }
    if (this.sideCam === 0 && feed.views.front) feed.push('front', null, aspect, t);
  }

  /** Point the primary refs at the camera that sees the person best (camera 1 on ties), without flip-flopping. */
  private choosePrimary(t: number) {
    const score = (k: number) => (this.slots[k].detected && t - this.slots[k].seenAt < FRESH_S ? this.slots[k].quality : 0);
    const other = 1 - this.primary;
    const better = other === 0 ? score(0) >= score(1) - 0.02 : score(1) > score(0) + PRIMARY_MARGIN;
    if (!better) this.betterSince = null;
    else if (this.betterSince === null) this.betterSince = t;
    else if (t - this.betterSince >= PRIMARY_HOLD_S) {
      this.primary = other;
      this.betterSince = null;
    }
    const p = this.slots[this.primary];
    this.primaryVideoRef.current = p.el ?? this.videoRefs[this.primary].current;
    this.primaryPoseRef.current = p.pose && t - p.pose.t < FRESH_S ? p.pose : null;
  }

  private drawOverlay(i: number, img: Lm[] | null) {
    const canvas = this.overlayRefs[i].current;
    if (!canvas) return;
    if (!img) return void canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    const el = this.slots[i].el;
    // the video's shape (so `object-cover` crops both alike), at a size that is cheap to redraw
    const H = this.fake ? OVERLAY_LINES : Math.min(OVERLAY_LINES, el?.videoHeight || 0);
    const W = Math.round(H * (this.fake ? FAKE_ASPECT : el && el.videoHeight ? el.videoWidth / el.videoHeight : 0));
    if (!W || !H) return;
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    drawPose(ctx, img, W, H);
  }

  // ---------- synthetic walker ----------

  private startFake() {
    const two = this.fake === 2;
    this.backend = 'synthetic walker';
    this.setCam(0, 'live', two ? 'Synthetic front view' : 'Synthetic side view');
    if (two) this.setCam(1, 'live', 'Synthetic side view');
    else this.setCam(1, 'missing', MISSING[1]);
    this.timers.push(
      setInterval(() => {
        if (!this.walker) return;
        const t = now();
        const { side, front } = this.walker.at(t);
        if (two) this.onPose(1, side, FAKE_ASPECT, t);
        this.onPose(0, two ? front : side, FAKE_ASPECT, t);
      }, 1000 / 30),
    );
  }

  // ---------- capture ----------

  /** start keeping frames (t = 0 now); `t` is only passed by tests */
  startCapture = (t = now()) => {
    this.cap = { on: true, t0: t, duration: 0, frames: [[], []] };
    if (this.stumble) this.walker?.stumbleAt(t + 12);
    // load the worker now, so it is ready long before the capture ends
    this.startWorker();
  };

  captureElapsed = (t = now()) => (this.cap.on ? t - this.cap.t0 : this.cap.duration);

  onCaptureFrame = (fn: (f: RawFrame) => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  checkForm = (t = now()): Promise<FormEvents | null> => {
    const cap = this.cap;
    if (!cap.on || this.bucklesPending) return Promise.resolve(null);
    this.startWorker();
    if (!this.worker) return Promise.resolve(null);
    const id = ++this.buildId;
    return new Promise<FormEvents | null>((resolve) => {
      // a check that never comes back doesn't block the next one for long
      const timer = setTimeout(() => {
        if (this.bucklesPending?.id !== id) return;
        this.bucklesPending = null;
        resolve(null);
      }, BUCKLE_CHECK_TIMEOUT_MS);
      this.bucklesPending = {
        id,
        resolve: (b) => {
          clearTimeout(timer);
          resolve(b);
        },
      };
      try {
        // the frames so far, packed (copies: the capture keeps its own)
        const packed: [ReturnType<typeof packFrames>, ReturnType<typeof packFrames>] = [packFrames(cap.frames[0]), packFrames(cap.frames[1])];
        const aspect: [number, number] = [this.slots[0].aspect, this.slots[1].aspect];
        this.post({ type: 'buckles', id, frames: packed, aspect, duration: t - cap.t0, limb: this.limb }, packed.flatMap((p) => [p.t.buffer, p.data.buffer]));
      } catch {
        clearTimeout(timer);
        this.bucklesPending = null;
        resolve(null);
      }
    });
  };

  finishCapture = async (t = now()): Promise<CaptureResult> => {
    const cap = this.cap;
    if (!cap.on) return { recording: null, source: 'single', problem: NOTHING_KEPT };
    cap.on = false;
    cap.duration = t - cap.t0;
    const frames = cap.frames;
    cap.frames = [[], []];
    const aspect: [number, number] = [this.slots[0].aspect, this.slots[1].aspect];
    const t0 = performance.now();
    let built = await this.buildInWorker(frames, aspect, cap.duration);
    const where = built ? 'worker' : 'page';
    if (!built) {
      // No worker (it failed to load, threw, or timed out): build here. It is one 0.4-0.9 s
      // block of work, so let what the page does next (the coach starting her sentence) get
      // going first.
      await new Promise((r) => setTimeout(r, BUILD_AFTER_MS));
      const t1 = performance.now();
      const result = buildCapture(frames, aspect, cap.duration, this.limb);
      built = { result, ms: performance.now() - t1 };
    }
    if (import.meta.env.DEV)
      (globalThis as { __liveCapture?: unknown }).__liveCapture = {
        where,
        buildMs: Math.round(built.ms),
        totalMs: Math.round(performance.now() - t0),
        frames: frames.map((f) => f.length),
        duration: cap.duration,
        source: built.result.source,
        problem: built.result.problem,
        recorded: built.result.recording?.duration ?? 0,
      };
    return built.result;
  };

  private startWorker() {
    if (this.worker || this.workerBroken || typeof Worker === 'undefined') return;
    try {
      const worker = new Worker(new URL('./captureWorker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e: MessageEvent<FromCaptureWorker>) => {
        const t0 = performance.now();
        const msg = e.data;
        if (msg.type === 'ready') return;
        if (msg.type === 'buckles') {
          if (this.bucklesPending?.id === msg.id) {
            this.bucklesPending.resolve({ buckles: msg.buckles, swingOuts: msg.swingOuts });
            this.bucklesPending = null;
          }
          return;
        }
        if (msg.type === 'failed') console.warn('Building the recording in the worker failed, building on the page:', msg.error);
        const built = msg.type === 'built' ? { result: { source: msg.source, problem: msg.problem, recording: msg.recording && unpackRecording(msg.recording) }, ms: msg.ms } : null;
        if (import.meta.env.DEV) (globalThis as { __liveCaptureReceiveMs?: number }).__liveCaptureReceiveMs = performance.now() - t0;
        this.builds.get(msg.id)?.(built);
        this.builds.delete(msg.id);
      };
      // it could not be loaded, or threw outside a build
      worker.onerror = (e) => {
        console.warn('The recording worker is not usable, building on the page instead:', e.message);
        this.endWorker(true);
      };
      this.worker = worker;
      this.post({ type: 'warm' });
    } catch (e) {
      console.warn('The recording worker could not be started, building on the page instead:', e);
      this.workerBroken = true;
    }
  }

  private post(msg: ToCaptureWorker, transfer: Transferable[] = []) {
    this.worker?.postMessage(msg, transfer);
  }

  /** stop the worker; whoever is waiting on it builds on the page instead */
  private endWorker(broken: boolean) {
    this.worker?.terminate();
    this.worker = null;
    this.workerBroken ||= broken;
    for (const resolve of this.builds.values()) resolve(null);
    this.builds.clear();
  }

  /** the recording, built in the worker; null when that can't be done (the caller then builds it) */
  private buildInWorker(frames: [RawFrame[], RawFrame[]], aspect: [number, number], duration: number) {
    this.startWorker();
    if (!this.worker) return Promise.resolve(null);
    const id = ++this.buildId;
    return new Promise<{ result: CaptureResult; ms: number } | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.builds.has(id)) return;
        console.warn('The recording worker took too long, building on the page instead');
        this.endWorker(true);
      }, WORKER_TIMEOUT_MS);
      this.builds.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      try {
        // flat arrays, handed over without a copy (the frames themselves stay here for the fallback)
        const t0 = performance.now();
        const packed: [ReturnType<typeof packFrames>, ReturnType<typeof packFrames>] = [packFrames(frames[0]), packFrames(frames[1])];
        if (import.meta.env.DEV) (globalThis as { __liveCapturePackMs?: number }).__liveCapturePackMs = performance.now() - t0;
        this.post({ type: 'build', id, frames: packed, aspect, duration, limb: this.limb }, packed.flatMap((p) => [p.t.buffer, p.data.buffer]));
      } catch (e) {
        console.warn('Could not hand the capture to the worker, building on the page instead:', e);
        this.endWorker(true);
      }
    });
  }

  cancelCapture = () => {
    this.cap = { on: false, t0: 0, duration: 0, frames: [[], []] };
  };
}

// ---------------------------------------------------------------- the hook

/**
 * Two cameras, started on mount and released on unmount, tracked natively, with the live
 * two-view pose feed and the timed capture. `?fake=1` (one view) or `?fake=2` in the page URL
 * swaps the cameras for a synthetic walker; `&stumble=1` trips it 12 s into a capture.
 */
export function useLiveCams(opts: { limb?: Limb } = {}): LiveCams {
  const [engine] = useState(() => new LiveCamEngine());
  const [view, setView] = useState(() => engine.view());
  useEffect(() => engine.start(setView), [engine]);
  const side = opts.limb?.side;
  const level = opts.limb?.level;
  useEffect(() => engine.setLimb(side && level ? { side, level } : undefined), [engine, side, level]);
  return useMemo(
    () => ({
      cams: view.cams,
      backend: view.backend,
      videoRefs: engine.videoRefs,
      overlayRefs: engine.overlayRefs,
      feed: engine.feed,
      primaryVideoRef: engine.primaryVideoRef,
      primaryPoseRef: engine.primaryPoseRef,
      startCapture: () => engine.startCapture(),
      captureElapsed: () => engine.captureElapsed(),
      onCaptureFrame: engine.onCaptureFrame,
      checkForm: () => engine.checkForm(),
      finishCapture: () => engine.finishCapture(),
      cancelCapture: engine.cancelCapture,
    }),
    [engine, view],
  );
}
