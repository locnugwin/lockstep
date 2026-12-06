import { RequestContext } from '@mastra/core/request-context';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { debriefDraftSchema, finalizeDebrief, type Debrief } from '../../coach/debrief';
import { coachStore } from '../../coach/store';
import { USER_ID_KEY } from '../agents/coach-agent';

/**
 * Debrief for one captured walk: the coach drafts what to say and which plan changes to
 * suggest, then code enforces the rules (see coach/debrief finalizeDebrief). If the model
 * fails, the debrief is built from the findings so the demo never dead-ends.
 */

const loadSession = createStep({
  id: 'load-session',
  inputSchema: z.object({ sessionId: z.string() }),
  outputSchema: z.object({ sessionId: z.string(), userId: z.string(), prompt: z.string() }),
  execute: async ({ inputData: { sessionId } }) => {
    const stored = await coachStore.getSession(sessionId);
    if (!stored) throw new Error(`No session ${sessionId}`);
    const plan = await coachStore.getTrainingPlan(stored.userId);
    const { session } = stored;
    const context = {
      walk: {
        seconds: session.duration,
        steps: session.steps,
        turns: session.turns,
        cameraView: session.view.frontal && session.view.sagittal ? 'side and front' : session.view.sagittal ? 'side' : 'front',
        measurements: Object.fromEntries(Object.entries(session.values).map(([k, v]) => [k, v!.value])),
        firstHalfVsSecondHalf: session.changes.filter((c) => c.direction !== 'about-the-same'),
      },
      findings: session.findings,
      trainingPlan: plan && {
        prescribedBy: plan.prescribedBy,
        goals: plan.goals,
        exercises: plan.exercises.map(({ id, name, dose, daysPerWeek, addresses }) => ({ id, name, dose, daysPerWeek, addresses })),
      },
    };
    return {
      sessionId,
      userId: stored.userId,
      prompt: `Here is the walk I just finished. Give me my debrief.\n\n${JSON.stringify(context, null, 1)}`,
    };
  },
});

const narrate = createStep({
  id: 'narrate',
  inputSchema: loadSession.outputSchema,
  outputSchema: z.object({ sessionId: z.string(), userId: z.string(), draft: debriefDraftSchema.nullable(), error: z.string().nullable() }),
  execute: async ({ inputData: { sessionId, userId, prompt }, mastra }) => {
    const requestContext = new RequestContext();
    requestContext.set(USER_ID_KEY, userId);
    try {
      const res = await mastra.getAgent('coachAgent').generate(prompt, {
        requestContext,
        memory: { thread: sessionId, resource: userId },
        // Gemini can't combine native JSON output with tool calls; the result is still validated
        structuredOutput: { schema: debriefDraftSchema, jsonPromptInjection: true },
        maxSteps: 8,
      });
      return { sessionId, userId, draft: res.object ?? null, error: res.object ? null : 'no structured output' };
    } catch (e) {
      return { sessionId, userId, draft: null, error: e instanceof Error ? e.message : String(e) };
    }
  },
});

const finalize = createStep({
  id: 'finalize',
  inputSchema: narrate.outputSchema,
  outputSchema: z.object({ debrief: z.custom<Debrief>() }),
  execute: async ({ inputData: { sessionId, userId, draft, error }, mastra }) => {
    if (error) mastra.getLogger().warn(`Debrief ${sessionId}: coach failed (${error}); using the findings instead`);
    const stored = await coachStore.getSession(sessionId);
    if (!stored) throw new Error(`No session ${sessionId}`);
    const [plan, profile, referrals] = await Promise.all([
      coachStore.getTrainingPlan(userId),
      coachStore.getProfile(userId),
      coachStore.referrals(userId, sessionId),
    ]);
    const debrief = finalizeDebrief(draft, { sessionId, session: stored.session, plan, referrals, firstName: profile?.firstName ?? 'there' });
    await coachStore.saveSession({ ...stored, debrief });
    return { debrief };
  },
});

export const debriefWorkflow = createWorkflow({
  id: 'debrief-workflow',
  inputSchema: loadSession.inputSchema,
  outputSchema: finalize.outputSchema,
})
  .then(loadSession)
  .then(narrate)
  .then(finalize)
  .commit();
