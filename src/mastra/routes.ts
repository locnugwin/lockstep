import type { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import type { Debrief } from '../coach/debrief';
import { DEMO_HISTORY } from '../coach/history';
import { DebriefAssembler, buildDebriefPrompt, pickAnchors } from '../coach/liveDebrief';
import type { DebriefStep, DebriefStreamLine } from '../coach/liveDebriefTypes';
import { analyzeSession } from '../coach/session';
import { DEMO_USER_ID, coachStore, newSessionId } from '../coach/store';
import { archiveSession } from '../coach/tiger';
import type { Limb } from '../pose/limb';
import { elevenlabs } from './elevenlabs';
import { thumbsUpSchema } from './agents/gesture-agent';
import { videoCheckSchema } from './agents/video-check-agent';

/**
 * The app's API (the browser reaches it through Vite's /coach proxy):
 *   GET  /coach/profile                 who is walking and their training plan
 *   POST /coach/sessions                analyse a captured walk  { recording } → { sessionId, session }
 *   GET  /coach/sessions/:id            recording, analysis, steps and debrief (if made)
 *   POST /coach/sessions/:id/debrief    the coach's debrief (cached; ?fresh=1 to redo)
 *   POST /coach/live-debrief            { recording, events?, source?, timeOffset? } → the spoken debrief, streamed as NDJSON
 *                                       (one DebriefStreamLine per line; the first step is out in well under a second).
 *                                       source 'upload' (from /assess) words it for an uploaded video, whose clock starts
 *                                       timeOffset seconds before the recording's
 *   POST /coach/video-check             { images, duration } (frames of an uploaded video) → does it show someone walking? (Gemini)
 *   POST /coach/speak                   a line of the coach's speech  { text, voiceId?, modelId?, voiceSettings? } → MP3 audio (ElevenLabs)
 *   GET  /coach/voice                   the default voice and model
 *   POST /coach/gesture                 { image } (a close-up of the raised hand) → is this a thumbs up? (Gemini; starts the capture)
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

// Sockie's voice. Any ElevenLabs voice id works; ELEVENLABS_VOICE_ID overrides this one.
// Flash is the low-latency model: a short line comes back in well under a second.
const VOICE_ID = process.env.ELEVENLABS_VOICE_ID ?? 'TMYsyMESG0dSanUpS1g6';
const VOICE_MODEL = process.env.ELEVENLABS_MODEL_ID ?? process.env.ELEVENLABS_MODEL ?? 'eleven_v3_conversational';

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

// what the safety watch noticed during the capture (SafetyEvent in src/coach/liveCoach.ts)
const time = z.number().min(0).max(3600);
const safetyEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('give-way'), t: time, side: z.enum(['left', 'right']), extraDeg: z.number() }),
  z.object({ kind: z.literal('swing-out'), t: time, side: z.enum(['left', 'right']), cm: z.number() }),
  z.object({ kind: z.literal('stumble'), t: time, trunkDeg: z.number() }),
  z.object({ kind: z.literal('fall'), t: time }),
  z.object({ kind: z.literal('lost'), t: time }),
]);
// focus 'swing-outs': the review leaves knee buckles out (the judges' demo)
// source 'upload': a video from /assess, whose clock starts timeOffset seconds before the recording's
const liveDebriefSchema = z.object({
  recording: recordingSchema,
  events: z.array(safetyEventSchema).max(50).optional(),
  focus: z.enum(['all', 'swing-outs']).optional(),
  source: z.enum(['live', 'upload']).optional(),
  timeOffset: z.number().min(0).max(3600).optional(),
});

// The live debrief has to keep talking: if the model has not finished a step this soon after
// being asked, or goes quiet for this long mid-stream, the rest comes from templates.
const FIRST_STEP_MS = 3500;
const STALL_MS = 6000;
const LATE = Symbol('late');
/** the promise's value, or LATE when it takes longer than `ms` */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
const hasGoogleKey = () => !!(process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY);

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

/**
 * A line as it is sent to the voice: the person's name respelled the way they say it (the voice
 * reads "Loc" as "lock" one time and "lowk" the next; captions keep the real spelling).
 */
async function aloud(text: string): Promise<string> {
  const profile = await coachStore.getProfile(DEMO_USER_ID).catch(() => null);
  if (!profile?.saidAs || !profile.firstName) return text;
  const name = profile.firstName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`\\b${name}\\b`, 'g'), profile.saidAs);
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
      const stored = { id, userId, recording, session, steps: gait.steps, debrief: null };
      await coachStore.saveSession(stored);
      const mastra = c.get('mastra');
      archiveSession(stored, { source: 'capture' }, mastra.getLogger()); // a copy for later analysis; not waited for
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

  registerApiRoute('/coach/live-debrief', {
    method: 'POST',
    handler: async (c) => {
      const started = Date.now();
      const body = liveDebriefSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: 'Expected { recording, events? } with at least 10 frames', issues: body.error.issues.slice(0, 5) }, 400);
      const mastra = c.get('mastra');
      const log = mastra.getLogger();
      const clientGone = c.req.raw.signal;
      const stop = new AbortController();
      const encoder = new TextEncoder();

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let open = true;
          const send = (line: DebriefStreamLine) => {
            if (!open) return;
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
            } catch {
              open = false; // the page went away
            }
          };
          const sendSteps = (steps: DebriefStep[]) => steps.forEach((step) => send({ type: 'step', step }));

          void (async () => {
            let assembler: DebriefAssembler | null = null;
            const marks: Record<string, number> = {};
            try {
              // the walk's numbers first: deterministic and quick (tens of milliseconds)
              const userId = DEMO_USER_ID;
              const [profile, plan] = await Promise.all([coachStore.getProfile(userId), coachStore.getTrainingPlan(userId)]);
              const limb: Limb | null = profile?.prostheticSide ? { side: profile.prostheticSide, level: profile.amputationLevel } : null;
              const recording = { ...body.data.recording, prostheticSide: limb?.side, limb: limb ?? undefined };
              const { session, gait } = analyzeSession(recording, { limb, plan });
              marks.analysed = Date.now() - started;
              const id = newSessionId();
              const anchors = pickAnchors({ gait, session, events: body.data.events, focus: body.data.focus, timeOffset: body.data.timeOffset });
              assembler = new DebriefAssembler({ anchors, session, plan, firstName: profile?.firstName ?? null });

              // ask the model before anything else waits on the disk: its first words are what the person is waiting for
              const giveUp = AbortSignal.any([clientGone, stop.signal]);
              const asked = Date.now();
              // last session's numbers, so "better than last week" can be true where it is known
              const lastWeek = userId === DEMO_USER_ID ? [...DEMO_HISTORY].sort((a, b) => b.date.localeCompare(a.date))[0]?.values : null;
              const prompt = buildDebriefPrompt({ firstName: profile?.firstName ?? null, session, anchors, plan, lastWeek, source: body.data.source });
              const ask = () =>
                mastra.getAgent('debriefAgent').stream(prompt, {
                  abortSignal: giveUp,
                  maxSteps: 1,
                  // thinking would only delay the first word; the rules are enforced in code
                  providerOptions: { google: { thinkingConfig: { thinkingLevel: 'minimal' } } },
                  modelSettings: { temperature: 0.8, maxOutputTokens: 1800, maxRetries: 0 },
                });
              // without a key the whole debrief comes from templates
              const asking = hasGoogleKey() ? ask() : null;
              asking?.catch(() => {}); // handled below, once the intro is out

              // saved like any other session (the replay and the old debrief page can load it), but
              // the slow written debrief is not started: this stream is the debrief
              const stored = { id, userId, recording, session, steps: gait.steps, debrief: null };
              await coachStore.saveSession(stored);
              // a copy for later analysis; not waited for
              archiveSession(stored, { source: body.data.source ?? 'live', events: body.data.events }, log);
              send({ type: 'session', sessionId: id });
              marks.session = Date.now() - started;
              // said at once, while the model is still thinking
              send({ type: 'step', step: assembler.intro() });

              if (asking) {
                try {
                  const answer = await within(asking, asked + FIRST_STEP_MS - Date.now());
                  if (answer === LATE) throw new Error(`no answer within ${FIRST_STEP_MS} ms`);
                  const reader = answer.textStream.getReader();
                  let buffer = '';
                  let lastStep: number | null = null;
                  let pending: ReturnType<typeof reader.read> | null = null;
                  const take = (line: string) => {
                    const steps = assembler!.push(line);
                    // a line that made nothing was broken or broke a rule: worth seeing when tuning the prompt
                    if (!steps.length && line.includes('{')) log.warn(`Live debrief ${id}: dropped ${line.trim().slice(0, 240)}`);
                    if (!steps.length) return;
                    if (lastStep === null) marks.firstModelStep = Date.now() - started;
                    lastStep = Date.now();
                    sendSteps(steps);
                  };
                  while (!assembler.done && !giveUp.aborted) {
                    pending ??= reader.read();
                    const deadline = lastStep === null ? asked + FIRST_STEP_MS : lastStep + STALL_MS;
                    const chunk = await within(pending, deadline - Date.now());
                    if (chunk === LATE) {
                      pending.catch(() => {}); // it is about to be aborted
                      log.warn(`Live debrief ${id}: model ${lastStep === null ? 'slow to start' : 'stalled'}, finishing from templates`);
                      break;
                    }
                    pending = null;
                    if (chunk.done) {
                      take(buffer); // a last line without a newline
                      break;
                    }
                    buffer += chunk.value;
                    const lines = buffer.split('\n');
                    buffer = lines.pop() ?? '';
                    lines.forEach(take);
                  }
                } catch (e) {
                  if (!clientGone.aborted) log.warn(`Live debrief ${id}: model failed (${e instanceof Error ? e.message : e}), finishing from templates`);
                }
              }
              // whatever is still missing: never leave the debrief short
              sendSteps(assembler.finish());
              send({ type: 'done', source: assembler.source });
              marks.total = Date.now() - started;
              log.info(`Live debrief ${id}: ${assembler.source}, ms ${JSON.stringify(marks)}`);
            } catch (e) {
              const why = e instanceof Error ? e.message : String(e);
              log.error(`Live debrief failed: ${why}`);
              if (assembler) {
                sendSteps(assembler.finish());
                send({ type: 'done', source: assembler.source });
              } else send({ type: 'error', message: `Could not look at that walk: ${why.slice(0, 200)}` });
            } finally {
              stop.abort(); // stop the model if it is still going
              if (open) {
                open = false;
                try {
                  controller.close();
                } catch {
                  // already closed by the client
                }
              }
            }
          })();
        },
        cancel() {
          stop.abort();
        },
      });
      return new Response(stream, {
        headers: {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          // keep proxies (Vite's dev proxy, nginx) from holding lines back
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
        },
      });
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
      const { voiceId, modelId, voiceSettings } = body.data;
      const text = await aloud(body.data.text);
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
      // a JPEG data URL from the browser: the raised hand close-up. The older shape
      // { images: [close-up, whole frame?] } still works.
      const dataUrl = z.string().regex(/^data:image\/(jpeg|png|webp);base64,/).max(1_500_000);
      const body = z
        .union([z.object({ image: dataUrl }).transform((b) => [b.image]), z.object({ images: z.array(dataUrl).min(1).max(2) }).transform((b) => b.images)])
        .safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: 'Expected { image } (a close-up of the raised hand) as an image data URL' }, 400);
      if (!hasGoogleKey()) return c.json({ error: 'GOOGLE_API_KEY is not set' }, 503);
      const started = Date.now();
      try {
        const res = await c.get('mastra').getAgent('gestureAgent').generate(
          [
            {
              role: 'user',
              content: [
                ...body.data.map((image) => ({ type: 'image' as const, image, mimeType: image.slice(5, image.indexOf(';')) })),
                { type: 'text' as const, text: 'Is this person giving a thumbs up?' },
              ],
            },
          ],
          {
            structuredOutput: { schema: thumbsUpSchema },
            // a yes/no look at one picture: answer fast, the person is waiting
            providerOptions: { google: { thinkingConfig: { thinkingLevel: 'minimal' } } },
            modelSettings: { temperature: 0, timeout: { totalMs: 6000 } },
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

  registerApiRoute('/coach/video-check', {
    method: 'POST',
    handler: async (c) => {
      // a few small JPEG frames spread over the uploaded video, in time order
      const dataUrl = z.string().regex(/^data:image\/(jpeg|png|webp);base64,/).max(1_500_000);
      const body = z
        .object({ images: z.array(dataUrl).min(1).max(8), duration: z.number().positive().max(36000) })
        .safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: 'Expected { images, duration }: up to 8 frames of the video as image data URLs' }, 400);
      if (!hasGoogleKey()) return c.json({ error: 'GOOGLE_API_KEY is not set' }, 503);
      const started = Date.now();
      const { images, duration } = body.data;
      try {
        const res = await c.get('mastra').getAgent('videoCheckAgent').generate(
          [
            {
              role: 'user',
              content: [
                ...images.map((image) => ({ type: 'image' as const, image, mimeType: image.slice(5, image.indexOf(';')) })),
                { type: 'text' as const, text: `These are ${images.length} frames, in order, from a ${Math.round(duration)} second video. Does it show a person walking?` },
              ],
            },
          ],
          {
            structuredOutput: { schema: videoCheckSchema },
            providerOptions: { google: { thinkingConfig: { thinkingLevel: 'minimal' } } },
            modelSettings: { temperature: 0, timeout: { totalMs: 12000 } },
          },
        );
        if (!res.object) return c.json({ error: 'No answer from the model' }, 502);
        return c.json({ ...res.object, ms: Date.now() - started });
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        c.get('mastra').getLogger().warn(`Video check failed: ${why}`);
        return c.json({ error: `Video check unavailable: ${why.slice(0, 300)}` }, 502);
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
        const audio = await elevenlabs.textToSpeech.convert(VOICE_ID, { text: await aloud(body.data.text), modelId: VOICE_MODEL, outputFormat: 'mp3_44100_128' });
        return new Response(audio, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } });
      } catch (e) {
        c.get('mastra').getLogger().error(`TTS failed: ${e}`);
        return c.json({ error: 'Voice unavailable' }, 502);
      }
    },
  }),
];
