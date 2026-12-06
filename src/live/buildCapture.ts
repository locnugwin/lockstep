import type { Lm, RawFrame } from '@/pose/cleanup';
import type { Point, PoseFrame, Recording } from '@/pose/landmarks';
import type { Limb } from '@/pose/limb';
import { buildRecording } from '@/pose/recording';
import { buildTwoCamRecording } from '@/pose/twoView';
import type { Buckle, SwingOut } from '@/coach/buckles';
import type { CaptureResult } from './types';

/**
 * The frames kept during a /live capture -> the Recording. No React and no DOM in here (or in
 * anything it imports): it runs in captureWorker.ts, and on the page only when the worker can't.
 */

/** a pause in a camera's tracking longer than this (s) is marked as "no one seen" in what is kept */
export const GAP_S = 0.25;
/** both cameras must have tracked the walker for this share of the capture to fuse them */
const TWO_VIEW_SHARE = 0.5;
/** less walking than this (s) is not worth reviewing */
const MIN_REVIEW_S = 5;
const NOT_ENOUGH = "I couldn't see your legs clearly enough to review that walk. Check that your feet stay in view and try again.";
export const NOTHING_KEPT = "I didn't catch any of that walk. Step back so I can see you from head to toe and try again.";

/** share of the capture a camera was tracking the walker's legs */
function trackedShare(frames: RawFrame[], duration: number): number {
  let seen = 0;
  let prev: RawFrame | null = null;
  for (const f of frames) {
    const legs = f.img ? (f.img[25].visibility + f.img[26].visibility + f.img[27].visibility + f.img[28].visibility) / 4 : 0;
    const ok = legs >= 0.35;
    if (ok && prev) seen += Math.min(GAP_S, f.t - prev.t);
    prev = ok ? f : null;
  }
  return duration > 0 ? seen / duration : 0;
}

/**
 * The frames kept during a capture (camera 1 = front, camera 2 = side, one clock) -> the
 * recording: fused from both views when both tracked the walker for at least half of it,
 * else from the camera that saw more.
 */
export function buildCapture(frames: [RawFrame[], RawFrame[]], aspect: [number, number], duration: number, limb?: Limb): CaptureResult {
  const share = frames.map((f) => trackedShare(f, duration));
  if (Math.max(share[0], share[1]) === 0) return { recording: null, source: 'single', problem: NOTHING_KEPT };
  if (Math.min(share[0], share[1]) >= TWO_VIEW_SHARE) {
    // the lab's two-camera builder only knows above-knee prostheses (it moves the knee point
    // down the socket), so only tell it the side for those; the full limb is set afterwards
    const aboveKnee = limb?.level === 'transfemoral' ? limb.side : undefined;
    const { recording } = buildTwoCamRecording({ side: frames[1], front: frames[0] }, { side: aspect[1], front: aspect[0] }, duration, aboveKnee);
    if (recording && recording.duration >= MIN_REVIEW_S)
      return { recording: { ...recording, prostheticSide: limb?.side, limb }, source: 'two-view', problem: null };
  }
  const best = share[1] > share[0] ? 1 : 0;
  const { recording } = buildRecording(frames[best], { aspect: aspect[best], lifted: true, limb });
  if (!recording || recording.duration < MIN_REVIEW_S) return { recording: null, source: 'single', problem: NOT_ENOUGH };
  return { recording, source: 'single', problem: null };
}

// ---------------------------------------------------------------- to and from the worker

/**
 * A camera's kept frames as two flat arrays, which are handed to the worker without a copy
 * (thirty seconds of two cameras is ~120 000 small objects otherwise, cloned on the page).
 * `data` holds 33 image landmarks then 33 world landmarks per frame, 4 numbers each; a frame
 * with no one in it is all NaN.
 */
export interface PackedFrames {
  t: Float64Array;
  data: Float64Array;
}
const PER_FRAME = 33 * 4 * 2;

export function packFrames(frames: RawFrame[]): PackedFrames {
  const t = new Float64Array(frames.length);
  const data = new Float64Array(frames.length * PER_FRAME);
  frames.forEach((f, i) => {
    t[i] = f.t;
    let o = i * PER_FRAME;
    if (!f.img || !f.world) return void data.fill(NaN, o, o + PER_FRAME);
    for (const list of [f.img, f.world])
      for (let k = 0; k < 33; k++) {
        const p = list[k];
        data[o++] = p.x;
        data[o++] = p.y;
        data[o++] = p.z;
        data[o++] = p.visibility;
      }
  });
  return { t, data };
}

export function unpackFrames({ t, data }: PackedFrames): RawFrame[] {
  const list = (o: number): Lm[] => Array.from({ length: 33 }, (_, k) => ({ x: data[o + 4 * k], y: data[o + 4 * k + 1], z: data[o + 4 * k + 2], visibility: data[o + 4 * k + 3] }));
  return Array.from(t, (time, i) => {
    const o = i * PER_FRAME;
    return Number.isNaN(data[o]) ? { t: time, img: null, world: null } : { t: time, img: list(o), world: list(o + PER_FRAME / 2) };
  });
}

/** The recording on its way back, flat for the same reason (cloning it took the page ~50 ms). */
export interface PackedRecording {
  rest: Omit<Recording, 'frames' | 'raw'>;
  frames: PackedPoses;
  raw: PackedPoses | null;
}
interface PackedPoses {
  t: Float64Array;
  /** 33 joints x [x, y, z, visibility] per frame */
  world: Float64Array;
  lowConfidence: Uint8Array;
}

const packPoses = (frames: PoseFrame[]): PackedPoses => {
  const t = new Float64Array(frames.length);
  const world = new Float64Array(frames.length * 132);
  const lowConfidence = new Uint8Array(frames.length);
  frames.forEach((f, i) => {
    t[i] = f.t;
    lowConfidence[i] = f.lowConfidence ? 1 : 0;
    for (let k = 0, o = i * 132; k < 33; k++, o += 4) world.set(f.world[k], o);
  });
  return { t, world, lowConfidence };
};

const unpackPoses = ({ t, world, lowConfidence }: PackedPoses): PoseFrame[] => {
  const out: PoseFrame[] = new Array(t.length);
  for (let i = 0; i < t.length; i++) {
    const joints: Point[] = new Array(33);
    for (let k = 0, o = i * 132; k < 33; k++, o += 4) joints[k] = [world[o], world[o + 1], world[o + 2], world[o + 3]];
    out[i] = lowConfidence[i] ? { t: t[i], world: joints, lowConfidence: true } : { t: t[i], world: joints };
  }
  return out;
};

export function packRecording(rec: Recording): { packed: PackedRecording; transfer: ArrayBufferLike[] } {
  const { frames, raw, ...rest } = rec;
  const packed: PackedRecording = { rest, frames: packPoses(frames), raw: raw ? packPoses(raw) : null };
  const buffers = (p: PackedPoses | null) => (p ? [p.t.buffer, p.world.buffer, p.lowConfidence.buffer] : []);
  return { packed, transfer: [...buffers(packed.frames), ...buffers(packed.raw)] };
}

export function unpackRecording({ rest, frames, raw }: PackedRecording): Recording {
  return { ...rest, frames: unpackPoses(frames), ...(raw ? { raw: unpackPoses(raw) } : {}) };
}

export type ToCaptureWorker =
  /** sent as soon as a capture starts: answered with 'ready' once the worker's code is loaded */
  | { type: 'warm' }
  | { type: 'build'; id: number; frames: [PackedFrames, PackedFrames]; aspect: [number, number]; duration: number; limb?: Limb }
  /** mid-capture: the frames so far, checked for knee buckles and swing-outs (answered with 'buckles') */
  | { type: 'buckles'; id: number; frames: [PackedFrames, PackedFrames]; aspect: [number, number]; duration: number; limb?: Limb };

export type FromCaptureWorker =
  | { type: 'ready' }
  | { type: 'built'; id: number; source: CaptureResult['source']; problem: string | null; recording: PackedRecording | null; ms: number }
  | { type: 'failed'; id: number; error: string }
  | { type: 'buckles'; id: number; buckles: Buckle[]; swingOuts: SwingOut[]; ms: number };
