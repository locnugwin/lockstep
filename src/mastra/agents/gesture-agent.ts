import { Agent } from '@mastra/core/agent';
import { z } from 'zod';

/**
 * Confirms the "thumbs up to start" gesture on /live. The browser only asks once the pose
 * model sees a raised hand held still and its on-device recognizer thinks it may be a thumbs
 * up, and sends one small close-up of that hand (cropped around the wrist, ~256 px).
 */

export const thumbsUpSchema = z.object({
  thumbsUp: z.boolean().describe('true only for a clear, deliberate thumbs up'),
  confidence: z.number().min(0).max(1),
  hand: z.enum(['left', 'right', 'both', 'none']).describe("the person's own hand, if a thumbs up is shown"),
  seen: z.string().describe('a few words on what the hand is doing, e.g. "thumb up, fist closed" or "open palm, waving"'),
});
export type ThumbsUpCheck = z.infer<typeof thumbsUpSchema>;

export const gestureAgent = new Agent({
  id: 'gesture-agent',
  name: 'Gesture check',
  description: 'Decides whether a camera frame shows a deliberate thumbs up (the signal to start a walking capture).',
  instructions: `You look at camera images of a person standing a few metres from a webcam. They give a thumbs up when they are ready to start walking.

You get a close-up of the hand the person raised, cropped from the camera frame, so it can be small and a little blurry (a second image, if present, is the whole frame for context).

Answer thumbsUp = true only for a clear thumbs up: a closed fist with the thumb pointing upward. These are NOT a thumbs up: an open palm or wave, a pointing finger, a peace sign, a thumb pointing sideways or down, a hand scratching the face or holding something, or a hand too blurry to tell. When you are unsure, answer false with a low confidence.`,
  // a yes/no look at one close-up while the person waits: flash-lite answers in ~1 s (3.8 flash
  // took ~5 s for a yes) and got real photos right, including blurry, far-away hands
  model: 'google/gemini-3.5-flash-lite',
});
