import { Agent } from '@mastra/core/agent';
import { z } from 'zod';

export const thumbsUpSchema = z.object({
  thumbsUp: z.boolean().describe('true only for a clear, deliberate thumbs up'),
  confidence: z.number().min(0).max(1),
  hand: z.enum(['left', 'right', 'both', 'none']).describe("the person's own hand showing a thumbs up: 'both' when both hands do, 'none' when neither does"),
  seen: z.string().describe('a few words on what the hand is doing, e.g. "thumb up, fist closed" or "open palm, waving"'),
});
export type ThumbsUpCheck = z.infer<typeof thumbsUpSchema>;

export const gestureAgent = new Agent({
  id: 'gesture-agent',
  name: 'Gesture check',
  description: 'Decides whether a camera frame shows a deliberate thumbs up (the signal to start a walking capture).',
  instructions: `You look at camera images of a person standing a few metres from a webcam. They give a thumbs up when they are ready to start walking.

You get a close-up of the hand the person raised, cropped from the camera frame, so it can be small and a little blurry (a second image, if present, is the whole frame for context).

People sometimes raise both hands and give two thumbs up. Then the close-up is centred on one hand and the other is often partly in view, or cut off at the edge. Two thumbs up is a thumbs up: answer true with hand = "both". One clear thumbs up is enough even if the other hand is cut off, blurry or doing something else; then name the hand that shows it.

Answer thumbsUp = true only for a clear thumbs up: a closed fist with the thumb pointing upward. These are NOT a thumbs up: an open palm or wave, a pointing finger, a peace sign, a thumb pointing sideways or down, a hand scratching the face or holding something, or a hand too blurry to tell. With two hands in view, judge each one: if neither shows a clear thumbs up, answer false. When you are unsure, answer false with a low confidence.`,
  model: 'google/gemini-3.5-flash-lite',
});
