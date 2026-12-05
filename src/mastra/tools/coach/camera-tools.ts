import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { cameraAdvice } from '../../../coach/observations';
import { coachStore } from '../../../coach/store';
import { sessionOf } from './context';

export const getCameraStatusTool = createTool({
  id: 'get-camera-status',
  description:
    'Whether the patient is in frame, which body parts are visible, the camera view (side or front), lighting and distance, plus plain advice. Call before observing, and whenever observations come back as "cant-tell".',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const status = await coachStore.getCameraStatus(sessionOf(context));
    return { status: status ?? null, ...cameraAdvice(status) };
  },
});
