/**
 * The coach's voice in the browser: asks the coach server (POST /coach/speak, which calls
 * ElevenLabs) for a line of speech in the voice set up in the developer settings (or else
 * the avatar's own), plays it, and reports how loud it is right now so the avatar's mouth
 * and hands can move with it.
 */

import { speechRequest } from './voiceConfig';

export type Voice = {
  /**
   * Say a line, replacing whatever is being said. Resolves true once it has been spoken in
   * full, false if another line or stop() cut it off; rejects if the speech can't be made
   * or played. `onStart` fires when the audio actually begins.
   */
  speak(text: string, onStart?: () => void): Promise<boolean>;
  stop(): void;
  /** loudness of the audio playing right now, 0–1 (0 when silent) */
  level(): number;
};

/** `ownVoiceId`: the ElevenLabs voice of the avatar speaking, when it has one of its own. */
export function createVoice(ownVoiceId?: string): Voice {
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let source: AudioBufferSourceNode | null = null;
  let current: AbortController | null = null;
  const samples = new Uint8Array(1024);

  function audio() {
    if (!ctx) {
      ctx = new AudioContext();
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.connect(ctx.destination);
    }
    return ctx;
  }

  function stop() {
    current?.abort();
    current = null;
    if (source) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // not started yet
      }
      source = null;
    }
  }

  async function speak(text: string, onStart?: () => void) {
    stop();
    const mine = new AbortController();
    current = mine;
    const context = audio();
    // browsers keep audio suspended until the page has been clicked or tapped
    const resumed = context.state === 'running' ? Promise.resolve() : context.resume();

    let buffer: AudioBuffer;
    try {
      const res = await fetch('/coach/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(speechRequest(text, ownVoiceId)),
        signal: mine.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
      }
      buffer = await context.decodeAudioData(await res.arrayBuffer());
    } catch (err) {
      if (mine.signal.aborted) return false;
      throw err;
    }
    if (mine.signal.aborted) return false;

    const blocked = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('The browser is blocking sound until you click the page')), 1500),
    );
    await Promise.race([resumed, blocked]);
    if (mine.signal.aborted) return false;

    return new Promise<boolean>((resolve) => {
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(analyser!);
      node.onended = () => {
        if (source === node) source = null;
        resolve(true);
      };
      mine.signal.addEventListener('abort', () => resolve(false));
      source = node;
      onStart?.();
      node.start();
    });
  }

  function level() {
    if (!analyser || !source) return 0;
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (const s of samples) {
      const v = (s - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / samples.length) * 4.5);
  }

  return { speak, stop, level };
}
