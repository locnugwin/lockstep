import type { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import type { Debrief } from '../coach/debrief';
import { analyzeSession } from '../coach/session';
import { DEMO_USER_ID, coachStore, newSessionId } from '../coach/store';
import type { Limb } from '../pose/limb';
import { elevenlabs } from './elevenlabs';
import { thumbsUpSchema } from './agents/gesture-agent';

/**
 * The app's API (the browser reaches it through Vite's /coach proxy):
 *   GET  /coach/profile                 who is walking and their training plan
 *   POST /coach/sessions                analyse a captured walk  { recording } → { sessionId, session }
 *   GET  /coach/sessions/:id            recording, analysis, steps and debrief (if made)
 *   POST /coach/sessions/:id/debrief    the coach's debrief (cached; ?fresh=1 to redo)
 *   POST /coach/speak                   a line of the coach's speech  { text, voiceId?, modelId?, voiceSettings? } → MP3 audio (ElevenLabs)
 *   GET  /coach/voice                   the default voice and model
 *   POST /coach/gesture                 { images } → is this a thumbs up? (Gemini; starts the capture)
 *   GET  /coach/tts                     { available } whether the coach's voice (ElevenLabs) is set up
 *   POST /coach/tts                     { text } → audio/mpeg in the coach's voice (plain; the fallback speaker in src/coach/voice.ts)
 * The debrief takes the coach ~30–60 s, so it starts as soon as a session is saved and the
 * debrief request just waits for it.
 * One demo user for now; analysis always uses the stored profile's limb, not the client's.
 */

const point = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const recordingSchema = z.object({
  frames: z.array(z.object({ t: z.number(), world: z.array(point).min(33) })).min(10).max(20000),
  duration: z.number().positive(),
  createdAt: z.number(),
});

// Melissa's voice. Any ElevenLabs voice id works; ELEVENLABS_VOICE_ID overrides this one.
// Flash is the low-latency model: a short line comes back in well under a second.
const VOICE_ID = process.env.ELEVENLABS_VOICE_ID ?? 'TMYsyMESG0dSanUpS1g6';
const VOICE_MODEL = process.env.ELEVENLABS_MODEL_ID ?? process.env.ELEVENLABS_MODEL ?? 'eleven_flash_v2_5';

// A line to speak. The voice, model and tuning are optional overrides, set from the
// developer settings on /live (press "s"); without them the defaults above apply.
const unit = z.number().min(0).max(1);
const speechSchema = z.object({
  text: z.string().trim().min(1).max(600),
  voiceId: z.string().regex(/^[A-Za-z0-9]{8,40}$/).optional(),
  modelId: z.string().regex(/^[a-z0-9_.]{3,60}$/).optional(),
  voiceSettings: z
    .object({ stability: unit, similarityBoost: unit, style: unit, speed: z.number().min(0.5).max(2), useSpeakerBoost: z.boolean() })
    .partial()
    .optional(),
});

const inFlight = new Map<string, Promise<Debrief>>();

function runDebrief(mastra: Mastra, sessionId: string): Promise<Debrief> {
  let p = inFlight.get(sessionId);
  if (!p) {
    p = (async () => {
      const run = await mastra.getWorkflow('debriefWorkflow').createRun();
      const result = await run.start({ inputData: { sessionId } });
      if (result.status !== 'success') throw new Error(`Debrief workflow ${result.status}`);
      return result.result.debrief;
    })().finally(() => inFlight.delete(sessionId));
    inFlight.set(sessionId, p);
  }
  return p;
}

// ElevenLabs voice; without ELEVENLABS_API_KEY the browser speaks with its own voice instead
const ttsAvailable = () => !!process.env.ELEVENLABS_API_KEY;

export const coachRoutes = [
  registerApiRoute('/coach/profile', {
    method: 'GET',
    handler: async (c) => {
      const [profile, plan] = await Promise.all([coachStore.getProfile(DEMO_USER_ID), coachStore.getTrainingPlan(DEMO_USER_ID)]);
      return c.json({ profile, plan });
    },
  }),

  registerApiRoute('/coach/sessions', {
    method: 'POST',
    handler: async (c) => {
      const body = z.object({ recording: recordingSchema }).safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: 'Expected { recording } with at least 10 frames', issues: body.error.issues.slice(0, 5) }, 400);
      const userId = DEMO_USER_ID;
      const [profile, plan] = await Promise.all([coachStore.getProfile(userId), coachStore.getTrainingPlan(userId)]);
      const limb: Limb | null = profile?.prostheticSide ? { side: profile.prostheticSide, level: profile.amputationLevel } : null;
      const recording = { ...body.data.recording, prostheticSide: limb?.side, limb: limb ?? undefined };
      const { session, gait } = analyzeSession(recording, { limb, plan });
      const id = newSessionId();
      await coachStore.saveSession({ id, userId, recording, session, steps: gait.steps, debrief: null });
      const mastra = c.get('mastra');
      runDebrief(mastra, id).catch((e) => mastra.getLogger().error(`Debrief ${id} failed: ${e}`));
      return c.json({ sessionId: id, session }, 201);
    },
  }),

  registerApiRoute('/coach/sessions/:id', {
    method: 'GET',
    handler: async (c) => {
      const stored = await coachStore.getSession(c.req.param('id'));
      return stored ? c.json(stored) : c.json({ error: 'No such session' }, 404);
    },
  }),

  registerApiRoute('/coach/sessions/:id/debrief', {
    method: 'POST',
    handler: async (c) => {
      const sessionId = c.req.param('id');
      const stored = await coachStore.getSession(sessionId);
      if (!stored) return c.json({ error: 'No such session' }, 404);
      if (stored.debrief && !c.req.query('fresh')) return c.json(stored.debrief);
      try {
        return c.json(await runDebrief(c.get('mastra'), sessionId));
      } catch (e) {
        return c.json({ error: `Debrief failed: ${e instanceof Error ? e.message : e}` }, 500);
      }
    },
  }),

  registerApiRoute('/coach/voice', {
    method: 'GET',
    handler: async (c) => c.json({ voiceId: VOICE_ID, modelId: VOICE_MODEL }),
  }),

  registerApiRoute('/coach/speak', {
    method: 'POST',
    handler: async (c) => {
      const body = speechSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        const where = body.error.issues[0]?.path.join('.') || 'body';
        return c.json({ error: `Expected { text } of 1 to 600 characters, plus optional voice options (problem: ${where})` }, 400);
      }
      const { text, voiceId, modelId, voiceSettings } = body.data;
      try {
        const audio = await elevenlabs.textToSpeech.stream(
          voiceId ?? VOICE_ID,
          { text, modelId: modelId ?? VOICE_MODEL, voiceSettings, outputFormat: 'mp3_44100_128' },
          { abortSignal: c.req.raw.signal },
        );
        return new Response(audio, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } });
      } catch (e) {
        c.get('mastra').getLogger().error(`Speech failed: ${e}`);
        // ElevenLabs explains itself in the response body (unknown voice, bad setting for the model, quota)
        const detail = (e as { body?: { detail?: { message?: unknown } | string } }).body?.detail;
        const why = typeof detail === 'string' ? detail : typeof detail?.message === 'string' ? detail.message : e instanceof Error ? e.message : String(e);
        return c.json({ error: `ElevenLabs: ${why}` }, 502);
      }
    },
  }),

  registerApiRoute('/coach/gesture', {
    method: 'POST',
    handler: async (c) => {
      // JPEG data URLs from the browser: the raised hand close-up, then (optionally) the whole frame
      const dataUrl = z.string().regex(/^data:image\/(jpeg|png|webp);base64,/).max(1_500_000);
      const body = z.object({ images: z.array(dataUrl).min(1).max(2) }).safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: 'Expected { images: [hand close-up, whole frame?] } as image data URLs' }, 400);
      if (!process.env.GOOGLE_API_KEY && !process.env.GOOGLE_GENERATIVE_AI_API_KEY) return c.json({ error: 'GOOGLE_API_KEY is not set' }, 503);
      const started = Date.now();
      try {
        const res = await c.get('mastra').getAgent('gestureAgent').generate(
          [
            {
              role: 'user',
              content: [
                ...body.data.images.map((image) => ({ type: 'image' as const, image, mimeType: image.slice(5, image.indexOf(';')) })),
                { type: 'text' as const, text: 'Is this person giving a thumbs up?' },
              ],
            },
          ],
          {
            structuredOutput: { schema: thumbsUpSchema },
            // a yes/no look at one picture: answer fast, the person is waiting
            providerOptions: { google: { thinkingConfig: { thinkingLevel: 'minimal' } } },
            modelSettings: { temperature: 0, timeout: { totalMs: 10_000 } },
          },
        );
        if (!res.object) return c.json({ error: 'No answer from the model' }, 502);
        return c.json({ ...res.object, ms: Date.now() - started });
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        c.get('mastra').getLogger().warn(`Thumbs-up check failed: ${why}`);
        return c.json({ error: `Gesture check unavailable: ${why.slice(0, 300)}` }, 502);
      }
    },
  }),

  registerApiRoute('/coach/tts', {
    method: 'GET',
    handler: async (c) => c.json({ available: ttsAvailable() }),
  }),

  registerApiRoute('/coach/tts', {
    method: 'POST',
    handler: async (c) => {
      if (!ttsAvailable()) return c.json({ error: 'ELEVENLABS_API_KEY is not set' }, 501);
      const body = z.object({ text: z.string().min(1).max(2000) }).safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: 'Expected { text } (up to 2000 characters)' }, 400);
      try {
        // imported here so the client is only created when the key is set
        const { elevenlabs } = await import('./elevenlabs');
        const audio = await elevenlabs.textToSpeech.convert(VOICE_ID, { text: body.data.text, modelId: VOICE_MODEL, outputFormat: 'mp3_44100_128' });
        return new Response(audio, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } });
      } catch (e) {
        c.get('mastra').getLogger().error(`TTS failed: ${e}`);
        return c.json({ error: 'Voice unavailable' }, 502);
      }
    },
  }),
];
