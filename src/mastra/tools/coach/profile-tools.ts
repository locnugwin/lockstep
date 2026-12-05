import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { coachStore } from '../../../coach/store';
import { userOf } from './context';

export const getPatientProfileTool = createTool({
  id: 'get-patient-profile',
  description:
    "The patient's first name, amputation level, prosthetic side (null until confirmed), prosthesis, assistive device and care team. Call at the start of every session.",
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const profile = await coachStore.getProfile(userOf(context));
    return {
      profile,
      sideConfirmed: !!profile?.prostheticSide,
      note: profile?.prostheticSide ? null : 'Ask which side has the prosthesis, then call confirm-prosthetic-side.',
    };
  },
});

export const confirmProstheticSideTool = createTool({
  id: 'confirm-prosthetic-side',
  description:
    'Save which side has the prosthesis, ONLY after the patient has said it. Side-specific observations stay hidden until this is set.',
  inputSchema: z.object({
    side: z.enum(['left', 'right']),
    patientWords: z.string().describe("What the patient said, e.g. 'it's my left leg'"),
  }),
  execute: async ({ side }, context) => {
    const profile = await coachStore.updateProfile(userOf(context), { prostheticSide: side });
    return { saved: true, prostheticSide: profile.prostheticSide };
  },
});
