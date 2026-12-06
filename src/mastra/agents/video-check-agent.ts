import { Agent } from '@mastra/core/agent';
import { z } from 'zod';

/**
 * What an uploaded video shows, from a handful of its frames: is it a person walking, which
 * Melissa can review, or something else (a pet, a landscape, someone sitting or dancing)?
 * The page asks before spending a minute tracking the video frame by frame; the tracking
 * itself has the final say on whether there was enough walking to measure.
 */
export const videoCheckSchema = z.object({
  verdict: z
    .enum(['walking', 'not-walking', 'unclear'])
    .describe("'walking' when a person walking on foot is the main thing in the video; 'not-walking' when it clearly is not; 'unclear' when you cannot tell"),
  confidence: z.number().min(0).max(1),
  problem: z
    .enum(['none', 'no-person', 'not-walking', 'legs-hidden', 'too-dark', 'not-a-video-of-a-person'])
    .describe("what stops a walking review: 'none' for a usable walking video; 'no-person' when no person is in it; 'not-walking' when a person is there but not walking (sitting, standing, dancing, running, exercising in place); 'legs-hidden' when someone walks but their legs or feet are mostly out of view or covered; 'too-dark' when it is too dark or blurry to see; 'not-a-video-of-a-person' for screen recordings, slides, cartoons, text and the like"),
  seen: z
    .string()
    .max(120)
    .describe('what the video mainly shows, as a short noun phrase that fits after "It looks like", e.g. "a dog running on a beach", "someone sitting at a desk", "a person walking down a hallway"'),
});
export type VideoCheck = z.infer<typeof videoCheckSchema>;

export const videoCheckAgent = new Agent({
  id: 'video-check-agent',
  name: 'Video check',
  description: 'Decides from a few frames whether an uploaded video shows a person walking, so the walking coach can review it.',
  instructions: `You look at a few frames taken at even intervals from one video that someone uploaded to a walking coach app for people who use a lower-limb prosthesis. The coach can only review a video of a person walking. Decide what the video shows.

Count as walking: a person walking on foot, at any pace, with a limp, unevenly, with a prosthesis, a cane, crutches or a walker, on a treadmill, in a hallway, outdoors, toward or away from the camera or across it. The person may be partly cut off in some frames, and the frames may be blurry.

Not walking: no person at all (a pet, a landscape, an object, a room), a person sitting, lying down, standing still the whole time, dancing, running or jogging, cycling, or doing exercises in place; screen recordings, slides, cartoons and text.

If walking is there but the legs and feet are hidden for most of the frames (only the face or upper body is filmed), answer verdict "walking" with problem "legs-hidden".

Judge the video as a whole: one frame of someone standing still is normal at the start of a walking video. When you are unsure, answer "unclear" with a low confidence rather than guessing. Describe what you saw in plain, neutral words; never describe a person's appearance, identity or body beyond what they are doing.`,
  model: 'google/gemini-3.5-flash-lite',
});
