import type { ComponentType, ReactNode } from 'react';
import type { Animator, AvatarRig, RigShape } from '@/avatar/rig';

/** One of a character's own moves: its animator plays it out, and `also` is what the rest of the rig does meanwhile. */
export type Move = { id: string; label: string; ms: number; also?: (rig: AvatarRig) => void };

/** The room an avatar has to wander in: how far left and right it may stand, and the panel's width. */
export type Stage = { min: number; max: number; width: number };

/**
 * A coach avatar: how it looks (Art, drawn with the ground at y = 90), how the rig holds it
 * (shape), what it does with its own parts (animate, moves, idle) and how it sounds.
 */
export type Character = {
  id: string;
  /** who the coach is, on screen and in their own lines */
  name: string;
  /** what the avatar picker calls it */
  label: string;
  /** ElevenLabs voice of its own; without one it has the coach server's default voice */
  voiceId?: string;
  shape: RigShape;
  Art: ComponentType;
  /** looks up the character's own parts once, and returns what moves them every frame */
  animate?: (root: SVGGElement) => Animator;
  moves: Move[];
  /** something to do while nobody is talking */
  idle: (rig: AvatarRig, stage: Stage) => void;
  /** how a line is met as it starts, and once it has been said in full */
  onSpeak?: (rig: AvatarRig) => void;
  onSpoken?: (rig: AvatarRig) => void;
  /** what it says when tapped */
  tapLines: string[];
};

/** The groups every avatar is built from: `children` squash with the body, `loose` parts (hands) don't. */
export function Body({ shadow, children, loose }: { shadow: number; children: ReactNode; loose?: ReactNode }) {
  return (
    <>
      <ellipse data-av="shadow" cx={0} cy={92} rx={shadow} ry={7} className="fill-ink" opacity={0.13} />
      <g data-av="jump">
        <g data-av="tilt">
          <g data-av="squash">{children}</g>
          {loose}
        </g>
      </g>
    </>
  );
}

/** An eye the rig blinks and, when happy, swaps for its smiling shape. */
export function Eye({ x, y, open, happy }: { x: number; y: number; open: ReactNode; happy: ReactNode }) {
  return (
    <g data-av="eye" data-o={`${x},${y}`}>
      <g>{open}</g>
      <g style={{ display: 'none' }}>{happy}</g>
    </g>
  );
}

/** Finds a character's own parts by `data-av`. */
export function finder(root: SVGGElement) {
  return <T extends SVGElement = SVGGElement>(name: string) => {
    const el = root.querySelector<T>(`[data-av="${name}"]`);
    if (!el) throw new Error(`Avatar is missing its ${name} part`);
    return el;
  };
}

export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const smooth = (x: number) => {
  const c = clamp(x);
  return c * c * (3 - 2 * c);
};
/** 0 → 1 → 0 across a move: eases in over its first `edge`, holds, and eases out over its last. */
export const hold = (p: number, edge = 0.25) => smooth(Math.min(p / edge, (1 - p) / edge));
/** follow a value at `rate` per second */
export const toward = (from: number, to: number, rate: number, dt: number) => from + (to - from) * (1 - Math.exp(-dt * rate));

/** Where the elbow (or knee) of a two-bone limb from a to b sits; `bend` picks the side it folds to. */
export function joint(ax: number, ay: number, bx: number, by: number, upper: number, lower: number, bend: 1 | -1): [number, number] {
  const dx = bx - ax;
  const dy = by - ay;
  const full = Math.hypot(dx, dy) || 0.01;
  const d = Math.min(full, upper + lower - 0.01);
  const along = (upper * upper - lower * lower + d * d) / (2 * d);
  const out = Math.sqrt(Math.max(0, upper * upper - along * along)) * bend;
  return [ax + (dx / full) * along - (dy / full) * out, ay + (dy / full) * along + (dx / full) * out];
}

/** Pick one of several things to do, by weight. */
export function pick(options: [weight: number, run: () => void][]) {
  let roll = Math.random() * options.reduce((sum, [w]) => sum + w, 0);
  for (const [weight, run] of options) {
    roll -= weight;
    if (roll <= 0) return run();
  }
}

/** Start one of a character's own moves. */
export function play(rig: AvatarRig, move: Move) {
  rig.act(move.id, move.ms);
  move.also?.(rig);
}

/** Idle moves any avatar can make. */
export const stroll = (rig: AvatarRig, stage: Stage) => rig.moveTo(stage.min + Math.random() * (stage.max - stage.min));
export function glance(rig: AvatarRig, stage: Stage, ms = 1600) {
  // toward the live feed, to the right of the coach panel
  rig.lookAt({ x: stage.width + 300, y: rig.y - 40 });
  setTimeout(() => rig.lookAt(null), ms);
}
