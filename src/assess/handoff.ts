import type { AssessResult } from './assessVideo';

/**
 * The finished assessment, handed from /assess to /assess/review. Kept in memory rather than
 * in the history entry: it holds the walker's tracked joints, and the video it points at is a
 * blob URL that does not outlive the page anyway (a reload lands on "upload a video").
 */
export interface FinishedAssessment {
  id: string;
  videoUrl: string;
  fileName: string;
  result: AssessResult;
}

let current: FinishedAssessment | null = null;

export function handOff(a: FinishedAssessment) {
  current = a;
}

export function takeOver(id: unknown): FinishedAssessment | null {
  return current && current.id === id ? current : null;
}
