import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { coachStore } from '../../../coach/store';
import { sessionOf } from './context';

export const pauseSessionTool = createTool({
  id: 'pause-session',
  description:
    'Pause the walking activity. Use when the patient asks to stop, sounds unsure or fearful, or anything seems unsafe. The app shows a pause until the patient confirms they are steady.',
  inputSchema: z.object({ reason: z.string() }),
  execute: async ({ reason }, context) => {
    const sessionId = sessionOf(context);
    const current = await coachStore.getSafetyEvent(sessionId);
    if (!current || current.action === 'continue') {
      await coachStore.setSafetyEvent(sessionId, {
        action: 'pause',
        severity: 'info',
        rule: 'coach:pause',
        message: null,
        referTo: null,
        ts: new Date().toISOString(),
      });
    }
    return { paused: true, reason };
  },
});
