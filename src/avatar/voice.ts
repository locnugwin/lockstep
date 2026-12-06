/**
 * The coach's voice in the browser: asks the coach server (POST /coach/speak, which calls
 * ElevenLabs) for a line of speech in the voice set up in the developer settings (or else
 * the avatar's own), plays it, and reports how loud it is right now so the avatar's mouth
 * and hands can move with it.
 *
 * Decoded lines are kept in memory (keyed by the text and the voice settings), so a line
 * that was prefetched, or said before, starts at once.
 */

import { speechRequest } from './voiceConfig';

export type Voice = {
  /**
   * Say a line, replacing whatever is being said. Resolves true once it has been spoken in
   * full, false if another line or stop() cut it off; rejects if the speech can't be made
   * or played (`AudioBlockedError` when the browser wants a click first). `onStart` fires
   * when the audio actually begins, with how long the line is in seconds.
   */
  speak(text: string, onStart?: (seconds: number) => void): Promise<boolean>;
  /** fetch and decode a line ahead of time so speak() can start it at once */
  prefetch(text: string): void;
  stop(): void;
  /** loudness of the audio playing right now, 0–1 (0 when silent); still moves when muted */
  level(): number;
  /** seconds of the current line played so far (0 when nothing is playing) */
  elapsed(): number;
  /** silence the output without losing the timing or the loudness the mouth follows */
  setMuted(muted: boolean): void;
};

/** how many decoded lines to keep */
const CACHE_LINES = 40;

/** `ownVoiceId`: the ElevenLabs voice of the avatar speaking, when it has one of its own. */
export function createVoice(ownVoiceId?: string): Voice {
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let gain: GainNode | null = null;
  let source: AudioBufferSourceNode | null = null;
  let startedAt = 0;
  let current: AbortController | null = null;
  let muted = false;
  const samples = new Uint8Array(1024);
  // newest last; a line being fetched is in here too, so asking twice shares one request
  const cache = new Map<string, Promise<AudioBuffer>>();

  function audio() {
    if (!ctx) {
      ctx = new AudioContext();
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      // the mouth listens before the mute, so it keeps moving when the sound is off
      gain = ctx.createGain();
      gain.gain.value = muted ? 0 : 1;
      analyser.connect(gain);
      gain.connect(ctx.destination);
    }
    return ctx;
  }

  function load(text: string): Promise<AudioBuffer> {
    const request = speechRequest(text, ownVoiceId);
    const key = JSON.stringify(request);
    const hit = cache.get(key);
    if (hit) {
      // used again: move to the fresh end
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const context = audio();
    const made = (async () => {
      const res = await fetch('/coach/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
      }
      return context.decodeAudioData(await res.arrayBuffer());
    })();
    cache.set(key, made);
    // a failed line is forgotten so it can be tried again
    made.catch(() => {
      if (cache.get(key) === made) cache.delete(key);
    });
    if (cache.size > CACHE_LINES) cache.delete(cache.keys().next().value!);
    return made;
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

  async function speak(text: string, onStart?: (seconds: number) => void) {
    stop();
    const mine = new AbortController();
    current = mine;
    const context = audio();
    // browsers keep audio suspended until the page has been clicked or tapped
    const resumed = context.state === 'running' ? Promise.resolve() : context.resume();
    // a cut-off line must not wait for its audio to arrive (the fetch carries on, for the cache)
    const cut = new Promise<null>((resolve) => mine.signal.addEventListener('abort', () => resolve(null)));

    let buffer: AudioBuffer | null;
    try {
      buffer = await Promise.race([load(text), cut]);
    } catch (err) {
      if (mine.signal.aborted) return false;
      throw err;
    }
    if (!buffer || mine.signal.aborted) return false;

    if (context.state !== 'running') {
      const blocked = new Promise<never>((_, reject) =>
        setTimeout(() => {
          const err = new Error('The browser is blocking sound until you click the page');
          err.name = 'AudioBlockedError';
          reject(err);
        }, 1500),
      );
      await Promise.race([resumed, blocked]);
      if (mine.signal.aborted) return false;
    }

    const line = buffer;
    return new Promise<boolean>((resolve) => {
      const node = context.createBufferSource();
      node.buffer = line;
      node.connect(analyser!);
      node.onended = () => {
        if (source === node) source = null;
        resolve(true);
      };
      mine.signal.addEventListener('abort', () => resolve(false));
      source = node;
      startedAt = context.currentTime;
      onStart?.(line.duration);
      node.start();
    });
  }

  function prefetch(text: string) {
    load(text).catch(() => {
      // speak() will report it if the line is still wanted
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

  function elapsed() {
    return ctx && source ? ctx.currentTime - startedAt : 0;
  }

  function setMuted(on: boolean) {
    muted = on;
    if (gain) gain.gain.value = on ? 0 : 1;
  }

  return { speak, prefetch, stop, level, elapsed, setMuted };
}
