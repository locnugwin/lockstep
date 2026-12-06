import { Agent } from '@mastra/core/agent';
import { DEBRIEF_INSTRUCTIONS } from '../../coach/liveDebrief';

/**
 * Melissa's spoken debrief on /live. One streamed call with no tools and no memory: the
 * route (POST /coach/live-debrief) hands it the walk's anchors and the training plan, reads
 * its answer line by line, and sends each step to the page the moment it is complete.
 * Speed is the point (she should be talking within a second or two), so this is the small,
 * fast model with thinking turned down by the route; the rules that matter are enforced in
 * code afterwards (src/coach/liveDebrief.ts DebriefAssembler), not trusted to the model.
 */
export const debriefAgent = new Agent({
  id: 'debrief-agent',
  name: 'Melissa (live debrief)',
  description: 'Streams the spoken debrief of a walk as JSON lines: points over the 3D replay, the training plan, the exercises, a closing line.',
  instructions: DEBRIEF_INSTRUCTIONS,
  model: 'google/gemini-3.5-flash-lite',
});
