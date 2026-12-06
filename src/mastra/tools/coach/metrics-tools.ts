import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { changesOverSession, observe } from '../../../coach/observations';
import { coachStore } from '../../../coach/store';
import { sessionOf, userOf } from './context';

export const getGaitObservationsTool = createTool({
  id: 'get-gait-observations',
  description:
    'Latest observations for step length, walking speed, stance phase, swing phase, compensation patterns and stability. Each reading has a value, a confidence and a status: "typical", "notable", "cant-tell" (do not guess, check the camera) or "needs-side" (confirm the prosthetic side first). Notable items come with an approved cue and, for compensations, why the pattern may be helpful for this person.',
  inputSchema: z.object({
    view: z.enum(['side', 'front']).optional().describe('Limit to one camera view; omit for the latest of either'),
  }),
  execute: async ({ view }, context) => {
    const sessionId = sessionOf(context);
    const [profile, range, safety] = await Promise.all([
      coachStore.getProfile(userOf(context)),
      coachStore.snapshotRange(sessionId, view),
      coachStore.getSafetyEvent(sessionId),
    ]);
    return {
      safety,
      view: range.latest?.view ?? null,
      measuredAt: range.latest?.ts ?? null,
      steps: range.latest?.steps ?? null,
      areas: observe(range.latest, profile?.prostheticSide ?? null, profile?.amputationLevel),
    };
  },
});

export const getSessionChangesTool = createTool({
  id: 'get-session-changes',
  description:
    'How each measurement has changed from the start of this session to now: "improving", "about-the-same" or "changed". Use it to notice consistency and to celebrate specific progress.',
  inputSchema: z.object({ view: z.enum(['side', 'front']).default('side') }),
  execute: async ({ view }, context) => {
    const sessionId = sessionOf(context);
    const [profile, range, safety] = await Promise.all([
      coachStore.getProfile(userOf(context)),
      coachStore.snapshotRange(sessionId, view),
      coachStore.getSafetyEvent(sessionId),
    ]);
    return {
      safety,
      view,
      snapshotsThisSession: range.count,
      startedAt: range.first?.ts ?? null,
      changes: changesOverSession(range.first, range.latest, profile?.prostheticSide ?? null),
    };
  },
});
