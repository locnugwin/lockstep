import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { coachStore } from '../../../coach/store';
import { sessionOf, userOf } from './context';

const r2 = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);

export const getFindingDetailTool = createTool({
  id: 'get-finding-detail',
  description:
    'Step-by-step numbers around one finding of this walk: each step near that moment with its side, time, length, stance and swing time, and knee bend in swing and while taking weight. Use it to be specific ("that step was 12 cm shorter than the one before"). Never quote a number that is not in a finding or in this result.',
  inputSchema: z.object({ findingId: z.string().describe('e.g. "f2"') }),
  execute: async ({ findingId }, context) => {
    const stored = await coachStore.getSession(sessionOf(context));
    const finding = stored?.session.findings.find((f) => f.id === findingId);
    if (!stored || !finding) return { error: `No finding "${findingId}" in this session.` };
    const steps = stored.steps
      .filter((s) => s.t >= finding.at.t0 - 1.5 && s.t <= finding.at.t1 + 1.5)
      .map((s) => ({
        side: s.side,
        t: r2(s.t),
        lengthCm: s.length === null ? null : Math.round(s.length * 100),
        stanceS: r2(s.stance),
        swingS: r2(s.swing),
        kneeBendInSwingDeg: s.kneeSwingPeak === null ? null : Math.round(s.kneeSwingPeak),
        kneeBendTakingWeightDeg: s.kneeLoadPeak === null ? null : Math.round(s.kneeLoadPeak),
      }));
    return { finding, steps };
  },
});

export const getPastSessionsTool = createTool({
  id: 'get-past-sessions',
  description:
    "This person's earlier sessions, newest first, with their main measurements. Use it to point out progress over time (\"your knee bends more in swing than two weeks ago\"), only when the same measurement is in both.",
  inputSchema: z.object({}),
  execute: async (_input, context) => ({ sessions: await coachStore.history(userOf(context), sessionOf(context)) }),
});
