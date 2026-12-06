import type { VideoCheck } from '../mastra/agents/video-check-agent';

/**
 * Whether Melissa can review an uploaded video, and what she says when she can't.
 *
 * Two looks decide it. Before tracking, a few frames go to Gemini (POST /coach/video-check):
 * a confident "that's a cat" ends things at once. After tracking, the numbers decide: a
 * person has to be seen for much of the video, their legs well enough to build a walk from,
 * and enough steps taken to measure. Either look can turn a video down; both are needed to
 * let one through (the model's "walking" is never enough on its own).
 */

export type RejectReason = 'unplayable' | 'too-short' | 'no-person' | 'not-walking' | 'legs-hidden' | 'too-dark';

export interface Rejection {
  kind: 'rejected';
  reason: RejectReason;
  /** what the video shows, in the model's words ("a dog running on a beach"), when it looked */
  seen: string | null;
  /** a short heading for the page */
  headline: string;
  /** one or two sentences for the page, saying why */
  detail: string;
  /** what Melissa says, line by line */
  say: string[];
}

/** a model answer this sure (0-1) that it is not a walk turns the video down before tracking */
export const SURE_NOT_WALKING = 0.6;
/** fewer steps than this is not a walk Melissa can measure */
export const MIN_STEPS = 4;
/** share of the analysed frames a person has to be found in */
export const MIN_SEEN = 0.25;
/** shorter than this (s) is too short to hold a few steps */
export const MIN_VIDEO_S = 3;

/** what Melissa needs instead, shown under every rejection */
export const WHAT_I_NEED = [
  'A video of you walking, at your usual pace, for at least 10 seconds',
  'Your whole body in view, head to toe, feet included',
  'Filmed from the side if you can, with the camera held still',
  'Good light, and just you walking (others can be in the background)',
];

/** the model's description, ready to go after "It looks like" */
export function cleanSeen(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim().replace(/[.!\s]+$/, '').replace(/^it (looks|seems) like\s+/i, '');
  if (!s || s.length > 110 || /[<>{}]/.test(s)) return null;
  s = s[0].toLowerCase() + s.slice(1);
  return s;
}

/** Turned down before tracking: the model is sure there is no walk to review. */
export function rejectFromCheck(check: VideoCheck | null): RejectReason | null {
  if (!check || check.confidence < SURE_NOT_WALKING) return null;
  if (check.problem === 'no-person' || check.problem === 'not-a-video-of-a-person') return 'no-person';
  if (check.verdict === 'not-walking') return check.problem === 'too-dark' ? 'too-dark' : 'not-walking';
  if (check.problem === 'too-dark') return 'too-dark';
  return null;
}

export interface TrackedFacts {
  /** share of analysed frames with a person found */
  seenShare: number;
  /** a recording could be built from the legs (and its length, s) */
  recordingSeconds: number | null;
  /** steps counted in it */
  steps: number;
  /** the model's look, if it answered */
  check: VideoCheck | null;
}

/** Turned down after tracking: what the numbers say, with the model's look as a tie-breaker. */
export function rejectFromTracking({ seenShare, recordingSeconds, steps, check }: TrackedFacts): RejectReason | null {
  if (seenShare < MIN_SEEN) return check?.problem === 'too-dark' ? 'too-dark' : 'no-person';
  if (recordingSeconds === null || recordingSeconds < MIN_VIDEO_S) return 'legs-hidden';
  if (steps < MIN_STEPS) return check?.problem === 'legs-hidden' ? 'legs-hidden' : 'not-walking';
  // the model leaned "not walking" and the walk found is thin: believe both
  if (check?.verdict === 'not-walking' && check.confidence >= 0.4 && steps < MIN_STEPS * 2) return 'not-walking';
  return null;
}

const ASK = "Could you upload a video of you walking, with your whole body in view from head to toe? Then I'll go through it with you.";

/** the page's copy and Melissa's lines for a video she can't review */
export function rejection(reason: RejectReason, opts: { name?: string | null; seen?: string | null; steps?: number; seconds?: number } = {}): Rejection {
  const name = opts.name ? `, ${opts.name}` : '';
  const seen = cleanSeen(opts.seen);
  const looks = seen ? `It looks like ${seen}` : null;
  const base = { kind: 'rejected' as const, reason, seen };
  switch (reason) {
    case 'unplayable':
      return {
        ...base,
        headline: "I can't open this video",
        detail: "Your browser can't play this file, so I can't look at it. MP4 (H.264) works best; most phones can share a video as MP4.",
        say: [`I'm sorry${name}, I can't open that video, so I can't review it.`, 'Could you try it again as an MP4? Most phones can share a video that way.'],
      };
    case 'too-short':
      return {
        ...base,
        headline: 'This video is too short to review',
        detail: `It's only about ${Math.max(1, Math.round(opts.seconds ?? 0))} second${Math.round(opts.seconds ?? 0) === 1 ? '' : 's'} long. I need at least ten seconds of walking to see how your steps line up.`,
        say: [`That video's a little too short for me${name}. I need at least ten seconds of walking to see how your steps line up.`, ASK],
      };
    case 'no-person':
      return {
        ...base,
        headline: "I couldn't find anyone walking in this video",
        detail: `${looks ? `${looks}. ` : "I couldn't find a person in most of it. "}I can only review videos of someone walking, so I can't give you feedback or recommendations on this one.`,
        say: [`I'm sorry${name}, I can't review this one. ${looks ? `${looks}, and` : "I couldn't find a person in it, and"} I can only look at videos of someone walking.`, ASK],
      };
    case 'not-walking': {
      const counted =
        opts.steps !== undefined && !seen
          ? `I could see you, but I only counted ${opts.steps === 0 ? 'no' : opts.steps === 1 ? 'one' : opts.steps} step${opts.steps === 1 ? '' : 's'}`
          : null;
      return {
        ...base,
        headline: "This doesn't look like a walk",
        detail: `${looks ? `${looks}, not someone walking. ` : counted ? `${counted}, which isn't enough walking to measure. ` : ''}I can only review a walk, so I can't give you feedback or recommendations on this video.`,
        say: [
          `I can't review this one${name}. ${looks ? `${looks}, not someone walking.` : counted ? `${counted}, so there isn't enough walking for me to look at.` : "I couldn't see any walking in it."}`,
          "I can only give feedback on a walk. Could you upload a video of you walking, at your usual pace, for at least ten seconds?",
        ],
      };
    }
    case 'legs-hidden':
      return {
        ...base,
        headline: "I can't see your legs clearly enough",
        detail: "I can see someone, but not their legs and feet for long enough to measure a walk. Everything I look at is in how your legs and feet move, so they need to stay in view.",
        say: [`I can see you${name}, but not your legs and feet clearly enough to review that walk.`, 'Could you film it again from a bit further back, so I can see you from head to toe the whole time?'],
      };
    case 'too-dark':
      return {
        ...base,
        headline: "It's too dark to see the walk",
        detail: `${looks ? `${looks}, but it` : 'This video'} is too dark or blurry for me to follow your legs, so I can't review it.`,
        say: [`I'm sorry${name}, that video is too dark for me to follow your steps, so I can't review it.`, 'Could you film it again somewhere brighter, with your whole body in view?'],
      };
  }
}
