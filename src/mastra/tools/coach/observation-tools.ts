import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { screenPain, screenUtterance } from '../../../coach/safety';
import { coachStore } from '../../../coach/store';
import { sessionOf, userOf } from './context';

export const logPatientReportTool = createTool({
  id: 'log-patient-report',
  description:
    'Save something the patient shared about pain, socket comfort, skin, fit, sock ply or confidence. Always pass their exact words. Returns a safety decision: if safety.message is set, say it word for word. If safety.referTo is set, also call refer-to-clinician.',
  inputSchema: z.object({
    topic: z.enum(['pain', 'socket-comfort', 'skin', 'fit', 'sock-ply', 'confidence', 'other']),
    patientWords: z.string(),
    painLevel: z.number().min(0).max(10).optional().describe('Only if the patient gave a number'),
    sockPly: z.number().min(0).max(20).optional(),
  }),
  execute: async ({ topic, patientWords, painLevel, sockPly }, context) => {
    const sessionId = sessionOf(context);
    await coachStore.addReport(userOf(context), { ts: new Date().toISOString(), sessionId, topic, text: patientWords, painLevel, sockPly });

    const byWords = screenUtterance(patientWords);
    const byPain = screenPain(painLevel);
    const rank = { continue: 0, pause: 1, stop: 2 } as const;
    const safety = rank[byPain.action] > rank[byWords.action] ? byPain : byWords;

    if (safety.action !== 'continue') {
      await coachStore.setSafetyEvent(sessionId, { ...safety, ts: new Date().toISOString() });
    }
    return { saved: true, safety };
  },
});
