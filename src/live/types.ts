import type { RefObject } from 'react';
import type { BodyPart, CorrectedMoment, DebriefSide, ExerciseMove } from '@/coach/liveDebriefTypes';
import type { Lm, RawFrame } from '@/pose/cleanup';
import type { Recording } from '@/pose/landmarks';
import type { LivePoseFeed } from '@/pose/liveLift';
import type { Buckle, SwingOut } from '@/coach/buckles';

/**
 * Contracts between the pieces of the /live page (src/pages/LiveDemoPage.tsx):
 *   useLiveCams  two cameras tracked natively, the live 3D feed, and the timed capture
 *   SimStage     the 3D body: live while the cameras run, then a replay Melissa talks over
 *   Melissa      the coach avatar, roaming the page on a layer above everything
 *   PlanPanel    the training plan she pulls in
 */

/** a point on the page (client coordinates, CSS px) */
export interface PagePoint {
  x: number;
  y: number;
}

/** a rectangle on the page (client coordinates, CSS px) */
export interface PageRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// ---------------------------------------------------------------- cameras

export type CamStatus = 'starting' | 'live' | 'missing' | 'error';

export interface CamState {
  status: CamStatus;
  /** device label ("USB webcam", "Pixel camera") or what went wrong */
  label: string;
  /** someone is tracked in this camera right now */
  detected: boolean;
  fps: number;
}

export interface CaptureResult {
  recording: Recording | null;
  /** which tracking made it */
  source: 'two-view' | 'single';
  /** why there is no recording, said the way the coach would */
  problem: string | null;
}

export interface LiveCams {
  cams: [CamState, CamState];
  /** attach to the two <video> elements and the skeleton overlay canvases (same box, object-cover) */
  videoRefs: [RefObject<HTMLVideoElement | null>, RefObject<HTMLVideoElement | null>];
  overlayRefs: [RefObject<HTMLCanvasElement | null>, RefObject<HTMLCanvasElement | null>];
  /** both cameras' poses, for the live 3D body */
  feed: LivePoseFeed;
  /** the camera that sees the person best right now (for the thumbs-up check and position advice) */
  primaryVideoRef: RefObject<HTMLVideoElement | null>;
  /** its latest pose: image landmarks (MediaPipe-33 layout, normalised), null when no one is in view */
  primaryPoseRef: RefObject<{ t: number; img: Lm[]; world: Lm[] | null } | null>;
  /** where inference runs, e.g. "native GPU" or "browser wasm" */
  backend: string;
  /** start keeping frames (t = 0 now) */
  startCapture(): void;
  /** seconds since startCapture */
  captureElapsed(): number;
  /** every frame of the primary camera while capturing (t from capture start): for the safety watch */
  onCaptureFrame(fn: (f: RawFrame) => void): () => void;
  /**
   * Mid-capture: knee buckles and swing-outs in the walk so far (built and checked off the page,
   * in the recording worker). null when a check is already running or there is no worker.
   */
  checkForm(): Promise<{ buckles: Buckle[]; swingOuts: SwingOut[] } | null>;
  /** stop keeping frames and build the recording (two-view when both cameras saw the walker) */
  finishCapture(): Promise<CaptureResult>;
  /** stop keeping frames and throw them away */
  cancelCapture(): void;
}

// ---------------------------------------------------------------- 3D sim

export interface SimFlare {
  part: BodyPart;
  side: DebriefSide | null;
  /** 1 orange, 2 red */
  level: 1 | 2;
}

export interface SimHandle {
  /** replay: loop [t0, t1] (seconds) at `speed` (default 0.5); with no range, play the whole walk at 1× */
  play(range?: [number, number] | null, speed?: number): void;
  /** replay: freeze (at t when given) */
  pause(at?: number): void;
  resume(): void;
  /** glow a body part like an inflammation, or clear it */
  setFlare(flare: SimFlare | null): void;
  /** glide the camera to a framing (the user can still orbit / pan / zoom after) */
  setView(view: 'angle' | 'side' | 'front', side?: DebriefSide | null): void;
  /**
   * replay: show the same walk done right (each knee buckle held firm, each swing-out brought
   * straight through) as a second body beside the walker's own, in step with it; or hide it
   */
  setCompare(on: boolean, moment?: CorrectedMoment | null): void;
  /** where a body part is on the page right now (null before the body is drawn) */
  project(part: BodyPart, side: DebriefSide | null): PagePoint | null;
}

// ---------------------------------------------------------------- Melissa

export type MelissaMove = ExerciseMove | 'cheer' | 'wave' | 'nod' | 'think' | 'peek';

export interface MelissaHandle {
  /** say a line: voice, mouth, and the running caption above her head; resolves when it has been said */
  speak(text: string, opts?: { tone?: 'worry' }): Promise<void>;
  /** fetch a line's audio ahead of time so speak() starts at once */
  prefetch(text: string): void;
  /** cut off whatever is being said */
  stop(): void;
  setMuted(muted: boolean): void;
  /** the part of the page she lives in; with `hop` she leaps there in one big arc */
  setZone(zone: PageRect, opts?: { hop?: boolean }): Promise<void>;
  /** pogo over to a spot in her zone */
  goTo(x: number, y?: number): Promise<void>;
  /**
   * Keep pointing a hand (and her eyes) at a moving spot, standing beside it; null to stop.
   * `avoid` is the thing the spot is on (e.g. the whole replayed body): she stands clear of it.
   */
  pointAt(target: (() => PagePoint | null) | null, opts?: { avoid?: () => PageRect | null }): void;
  /**
   * Act something out on the spot; resolves when done (`ms` overrides its usual length). Besides
   * the exercises and gestures, any of the chosen avatar's own moves (src/avatar/characters) by
   * its id, and 'bounce'. A move this avatar does not have resolves at once.
   */
  perform(move: MelissaMove | (string & {}), ms?: number): Promise<void>;
  /**
   * Pull something in: she goes to `from`, grabs, and hops to `to`; `onMove` is called every
   * frame with her pulling hand's page position so the thing can follow it.
   */
  tow(from: PagePoint, to: PagePoint, onMove: (hand: PagePoint) => void): Promise<void>;
  /**
   * Show the walk: parallel bars pop up in her zone and she walks through them and back;
   * resolves when the bars are gone (a newer order cuts it short).
   */
  walkBars(opts?: { ms?: number }): Promise<void>;
  /**
   * Jump on something: she leaps onto the top of `target` (its box, read every frame, so she
   * rides it down if it is squashed under her), bounces on it `bounces` times (3 by default)
   * with `onLand(n)` called at each landing (n = 1 for the first), then hops off beside it.
   * Resolves once she is off it.
   */
  stomp(target: () => PageRect | null, onLand: (n: number) => void, opts?: { bounces?: number }): Promise<void>;
  /** wander and fidget on her own between tasks (on by default) */
  setIdle(on: boolean): void;
}

export type { BodyPart, DebriefSide, ExerciseMove };
