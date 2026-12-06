/**
 * The coach avatars, and which one is on screen. The choice is made in the developer
 * settings on /live (press "s") and kept in this browser's localStorage. Whichever is chosen
 * is the roaming coach everywhere Melissa is (src/live/Melissa.tsx), with all she can do.
 */

import { useSyncExternalStore } from 'react';
import { bunny } from './bunny';
import { clyde } from './clyde';
import { dog } from './dog';
import { emoji } from './emoji';
import { melissa } from './melissa';
import type { Character } from './parts';
import { skull } from './skull';

export type { Character, Move } from './parts';

/** The first is the default. */
export const CHARACTERS: Character[] = [melissa, clyde, dog, emoji, skull, bunny];

/** Moves every avatar makes in its own way, besides the ones it lists itself (the exercises are on /dev/melissa). */
export const SHARED_MOVES = [
  { id: 'wave', label: 'Wave' },
  { id: 'cheer', label: 'Cheer' },
  { id: 'bounce', label: 'Bounce' },
  { id: 'nod', label: 'Nod' },
  { id: 'think', label: 'Think' },
  { id: 'peek', label: 'Peek' },
  { id: 'stretch', label: 'Stretch' },
  { id: 'squat', label: 'Squat' },
  { id: 'march', label: 'March' },
];

const KEY = 'lockstep.avatar';
const listeners = new Set<() => void>();

function stored(): Character {
  let id: string | null = null;
  try {
    id = localStorage.getItem(KEY);
  } catch {
    // storage unavailable (private window)
  }
  return CHARACTERS.find((c) => c.id === id) ?? CHARACTERS[0];
}

let current = stored();

export function chooseCharacter(id: string) {
  const next = CHARACTERS.find((c) => c.id === id);
  if (!next || next === current) return;
  current = next;
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // storage unavailable: the choice still holds until reload
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

/** The avatar currently chosen; re-renders when the choice changes. */
export function useCharacter(): Character {
  return useSyncExternalStore(subscribe, () => current);
}
