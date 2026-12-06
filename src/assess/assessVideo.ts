import { analyzeGait } from '@/coach/gait';
import { checkVideo, getProfile, streamLiveDebrief } from '@/coach/client';
import type { DebriefStep } from '@/coach/liveDebriefTypes';
import type { VideoCheck } from '@/mastra/agents/video-check-agent';
import { analyzeVideo, ensureDuration } from '@/pose/analyzeVideo';
import type { RawFrame } from '@/pose/cleanup';
import type { Recording } from '@/pose/landmarks';
import type { Limb } from '@/pose/limb';
import { buildRecording } from '@/pose/recording';
import type { PoseEstimator } from '@/pose/usePoseLandmarker';
import { MIN_VIDEO_S, rejectFromCheck, rejectFromTracking, rejection, type Rejection } from './walkCheck';

/**
 * An uploaded video → Melissa's review of it, or her reason for not giving one (/assess).
 *
 *   opening   the browser has to be able to play it, and it has to be long enough
 *   checking  a few frames go to Gemini: is this someone walking at all? (in the background)
 *   tracking  every frame through the pose model, the same one /live uses (the long part)
 *   building  the clean 3-D walk, and the gate: a person, legs, and enough steps
 *   notes     the same streamed debrief as /live, worded for an uploaded video
 *
 * Progress is reported as one 0-1 figure weighted by how long each part really takes, so the
 * ring on the page moves with the work rather than a timer: a longer video takes longer.
 */

export type AssessPhase = 'opening' | 'checking' | 'tracking' | 'building' | 'notes';

export interface AssessProgress {
  phase: AssessPhase;
  /** the whole job, 0-1 */
  fraction: number;
  /** a line under the ring, e.g. "0:12 of 0:30" */
  detail: string | null;
  /** seconds left, when it can be told */
  eta: number | null;
}

export interface Person {
  firstName: string | null;
  limb: Limb | null;
  therapist: string | null;
  prosthetist: string | null;
}

/** where the walker's joints are in the video, frame by frame (for Melissa to point at) */
export interface VideoPoses {
  /** video time (s) of each frame */
  t: Float32Array;
  /** per frame, x and y (0-1 of the video's width and height) of each of POSE_JOINTS; NaN where unseen */
  xy: Float32Array;
}

/** MediaPipe-33 indices kept in VideoPoses: shoulders, hips, knees, ankles, heels, toes */
export const POSE_JOINTS = [11, 12, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32] as const;

export interface Review {
  kind: 'review';
  steps: DebriefStep[];
  /** video time (s) at which the recording, and so every time in the steps, starts */
  offset: number;
  /** how much of the video was looked at, and how long it is (s) */
  analysedSeconds: number;
  videoSeconds: number;
  poses: VideoPoses;
  /** the walk in 3-D, replayed beside the video */
  recording: Recording;
  person: Person;
  /** who wrote the notes: the model, the templates, or both */
  source: 'model' | 'fallback' | 'mixed' | null;
}

export type AssessResult = Review | Rejection;

/** longer videos are reviewed from their first minute */
export const MAX_ANALYSE_S = 60;
const FPS = 30;
const CHECK_FRAMES = 6;
/** shares of the ring: opening + checking, tracking, building; the notes take the rest */
const W_OPEN = 0.06;
const W_TRACK = 0.8;
const W_BUILD = 0.04;
/** about how many steps a debrief has (intro, five points, plan, two or three exercises, outro) */
const USUAL_STEPS = 10;

/** later than any timestamp given to a pose model before (MediaPipe wants them rising) */
let lastTimestampMs = 0;

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

class Aborted extends Error {
  constructor() {
    super('Assessment cancelled');
    this.name = 'AbortError';
  }
}
const check = (signal: AbortSignal) => {
  if (signal.aborted) throw new Aborted();
};

/** wait for one of the video's events; rejects on its error event or after `ms` */
function videoEvent(video: HTMLVideoElement, name: 'loadedmetadata' | 'loadeddata' | 'seeked', ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      video.removeEventListener(name, onOk);
      video.removeEventListener('error', onErr);
      if (ok) resolve();
      else reject(new Error(`video ${name} failed`));
    };
    const onOk = () => done(true);
    const onErr = () => done(false);
    const timer = setTimeout(() => done(false), ms);
    video.addEventListener(name, onOk);
    video.addEventListener('error', onErr);
  });
}

/** Can the browser play this, and how long is it? null when it can't. */
async function openVideo(video: HTMLVideoElement): Promise<number | null> {
  try {
    if (video.error) return null;
    if (video.readyState < 1) await videoEvent(video, 'loadedmetadata', 15000);
    if (video.readyState < 2) await videoEvent(video, 'loadeddata', 15000);
    await ensureDuration(video);
  } catch {
    return null;
  }
  // some files open (audio, or a codec the browser can't decode) but have no picture
  if (!video.videoWidth || !video.videoHeight || !Number.isFinite(video.duration)) return null;
  return video.duration;
}

async function seekTo(video: HTMLVideoElement, t: number) {
  if (Math.abs(video.currentTime - t) < 1e-3) return;
  const seeked = videoEvent(video, 'seeked', 8000);
  video.currentTime = t;
  await seeked;
}

/** a few small frames spread over the part that will be analysed, for the walking check */
async function sampleFrames(video: HTMLVideoElement, seconds: number, signal: AbortSignal): Promise<string[]> {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 448 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];
  const out: string[] = [];
  for (let i = 0; i < CHECK_FRAMES; i++) {
    check(signal);
    await seekTo(video, ((i + 0.5) / CHECK_FRAMES) * seconds);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    out.push(canvas.toDataURL('image/jpeg', 0.72));
  }
  return out;
}

function packPoses(frames: RawFrame[]): VideoPoses {
  const t = new Float32Array(frames.length);
  const xy = new Float32Array(frames.length * POSE_JOINTS.length * 2).fill(NaN);
  frames.forEach((f, i) => {
    t[i] = f.t;
    if (!f.img) return;
    POSE_JOINTS.forEach((j, k) => {
      const p = f.img![j];
      if (!p || p.visibility < 0.2) return;
      xy[(i * POSE_JOINTS.length + k) * 2] = p.x;
      xy[(i * POSE_JOINTS.length + k) * 2 + 1] = p.y;
    });
  });
  return { t, xy };
}

async function whoIsWalking(): Promise<Person> {
  try {
    const { profile } = await getProfile();
    if (!profile) throw new Error('no profile');
    return {
      firstName: profile.firstName || null,
      limb: profile.prostheticSide ? { side: profile.prostheticSide, level: profile.amputationLevel } : null,
      therapist: profile.therapist,
      prosthetist: profile.prosthetist,
    };
  } catch {
    return { firstName: null, limb: null, therapist: null, prosthetist: null };
  }
}

export interface AssessOptions {
  /** the pose model, once it has loaded */
  estimator: () => Promise<PoseEstimator>;
  signal: AbortSignal;
  onProgress: (p: AssessProgress) => void;
}

/**
 * Review the video in `video` (loaded from the upload, muted; it is seeked about, so keep it
 * off screen). Resolves with the review or the reason there is none; rejects only when
 * something broke (the server is down, say) or `signal` aborts it.
 */
export async function assessVideo(video: HTMLVideoElement, { estimator, signal, onProgress }: AssessOptions): Promise<AssessResult> {
  const person = whoIsWalking();
  const say = (phase: AssessPhase, fraction: number, detail: string | null = null, eta: number | null = null) =>
    onProgress({ phase, fraction: Math.min(1, Math.max(0, fraction)), detail, eta });

  // ---- opening
  say('opening', 0.01);
  const duration = await openVideo(video);
  check(signal);
  const name = (await person).firstName;
  if (duration === null) return rejection('unplayable', { name });
  if (duration < MIN_VIDEO_S) return rejection('too-short', { name, seconds: duration });
  const seconds = Math.min(duration, MAX_ANALYSE_S);

  // ---- checking: a few frames to the model, answered while the tracking runs
  say('checking', 0.02, 'Taking a first look');
  // filled in by the model's answer whenever it comes (an early "no" also stops the tracking)
  const verdict: { looked: VideoCheck | null; early: Rejection | null } = { looked: null, early: null };
  const tracking = new AbortController();
  const stopTracking = () => tracking.abort();
  signal.addEventListener('abort', stopTracking, { once: true });
  const frames = await sampleFrames(video, seconds, signal).catch((e: unknown) => {
    if (signal.aborted) throw e;
    return [] as string[];
  });
  const lookedAt: Promise<VideoCheck | null> = frames.length
    ? checkVideo(frames, duration, signal)
        .then((answer) => {
          verdict.looked = answer;
          const reason = rejectFromCheck(answer);
          if (reason) {
            verdict.early = rejection(reason, { name, seen: answer.seen });
            tracking.abort();
          }
          return answer;
        })
        .catch(() => null) // no key, or the model is down: the tracking decides alone
    : Promise.resolve(null);

  say('checking', 0.04, 'Getting the pose model ready');
  const model = await estimator();
  check(signal);

  // ---- tracking
  const total = Math.max(1, Math.floor(seconds * FPS));
  const startedAt = performance.now();
  say('tracking', W_OPEN, `0:00 of ${clock(seconds)}`);
  let tracked: Awaited<ReturnType<typeof analyzeVideo>>;
  try {
    tracked = await analyzeVideo(video, model, {
      fps: FPS,
      maxSeconds: seconds,
      startTimestampMs: lastTimestampMs + 1,
      signal: tracking.signal,
      onProgress: (done) => {
        const spent = (performance.now() - startedAt) / 1000;
        const left = done > 15 ? ((total - done) * spent) / done : null;
        say('tracking', W_OPEN + (W_TRACK * done) / total, `${clock((done / total) * seconds)} of ${clock(seconds)}`, left);
      },
    });
  } finally {
    signal.removeEventListener('abort', stopTracking);
  }
  const raw = tracked.frames;
  lastTimestampMs = Math.max(lastTimestampMs, tracked.lastTimestampMs);
  check(signal);
  if (verdict.early) return verdict.early;

  // ---- building, and the gate
  say('building', W_OPEN + W_TRACK, 'Building your walk in 3D');
  await new Promise((r) => setTimeout(r, 30)); // let the ring show it before the build takes the thread
  const profile = await person;
  const { recording, clean, start } = buildRecording(raw, { aspect: video.videoWidth / video.videoHeight, lifted: !!model.toWorld, limb: profile.limb ?? undefined });
  const seenShare = raw.length ? raw.filter((f) => f.img).length / raw.length : 0;
  const steps = recording ? analyzeGait(recording).steps.length : 0;
  // the model has had the whole tracking to answer; give it a moment more if it is still out
  await Promise.race([lookedAt, new Promise((r) => setTimeout(r, 2500))]);
  check(signal);
  if (verdict.early) return verdict.early;
  const reason = rejectFromTracking({ seenShare, recordingSeconds: recording?.duration ?? null, steps, check: verdict.looked });
  if (reason || !recording) {
    // the model's description only helps when it did not see a walk ("It looks like a person walking, not someone walking")
    const seen = verdict.looked && verdict.looked.verdict !== 'walking' ? verdict.looked.seen : null;
    return rejection(reason ?? 'legs-hidden', { name, seen, steps });
  }

  // ---- notes: Melissa's debrief, streamed as on /live
  const base = W_OPEN + W_TRACK + W_BUILD;
  say('notes', base, 'Melissa is watching your video');
  const debrief: DebriefStep[] = [];
  let source: Review['source'] = null;
  let failed: string | null = null;
  await streamLiveDebrief(recording, {
    source: 'upload',
    timeOffset: start,
    signal,
    onLine: (line) => {
      if (line.type === 'step') {
        debrief.push(line.step);
        say('notes', base + (1 - base) * Math.min(0.95, debrief.length / USUAL_STEPS), 'Melissa is writing up her notes');
      } else if (line.type === 'done') source = line.source;
      else if (line.type === 'error') failed = line.message;
    },
  });
  check(signal);
  if (!debrief.length) throw new Error(failed ?? "Melissa couldn't put her notes together. Please try again.");
  say('notes', 1, 'Ready');

  return {
    kind: 'review',
    steps: debrief,
    offset: start,
    analysedSeconds: seconds,
    videoSeconds: duration,
    poses: packPoses(clean),
    recording,
    person: profile,
    source,
  };
}
