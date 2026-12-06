import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { coachStore } from '../../../coach/store';
import { sessionOf, userOf } from './context';

export const referToClinicianTool = createTool({
  id: 'refer-to-clinician',
  description:
    'Note a concern for the prosthetist (fit, comfort, socket, skin, sock ply, how the device feels) or the physical therapist (pain, balance, falls, walking pattern). Use instead of ever suggesting changes to the prosthesis, socket, alignment, components, suspension or settings. Tell the patient you have noted it.',
  inputSchema: z.object({
    audience: z.enum(['prosthetist', 'pt']),
    reason: z.string(),
    evidence: z.string().optional().describe("The patient's words or the observation behind it"),
    findingId: z.string().optional().describe('The finding behind it, e.g. "f2"'),
  }),
  execute: async (input, context) => {
    const userId = userOf(context);
    const profile = await coachStore.getProfile(userId);
    const sessionId = sessionOf(context);
    const clinician = input.audience === 'prosthetist' ? profile?.prosthetist ?? 'your prosthetist' : profile?.therapist ?? 'your physical therapist';
    // one note per clinician per finding
    const already = input.findingId
      ? (await coachStore.referrals(userId, sessionId)).some((r) => r.audience === input.audience && r.findingId === input.findingId)
      : false;
    if (!already) await coachStore.addReferral(userId, { ts: new Date().toISOString(), sessionId, ...input });
    return { noted: true, clinician };
  },
});
