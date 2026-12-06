// The coach's voice in the browser: ElevenLabs through the server when it's set up, else the
// browser's own speech synthesis, else silence (captions still advance at reading pace).

export type VoiceEngine = 'elevenlabs' | 'browser' | 'none';

export interface Speaker {
  engine: VoiceEngine;
  /** resolves when finished or stopped */
  speak(text: string): Promise<void>;
  /** start fetching audio for text that's coming up next */
  prefetch(text: string): void;
  stop(): void;
}

/** about how long it takes to say or read text (ms) */
export const readingTime = (text: string) => Math.max(1500, (text.split(/\s+/).length / 2.6) * 1000);

function silentSpeaker(): Speaker {
  let cancel: (() => void) | null = null;
  return {
    engine: 'none',
    speak: (text) =>
      new Promise((resolve) => {
        const id = setTimeout(resolve, readingTime(text));
        cancel = () => {
          clearTimeout(id);
          resolve();
        };
      }),
    prefetch: () => {},
    stop: () => cancel?.(),
  };
}

function browserSpeaker(): Speaker {
  const synth = window.speechSynthesis;
  // a natural English voice when the system has one
  const pick = () => {
    const voices = synth.getVoices().filter((v) => v.lang.startsWith('en'));
    return voices.find((v) => /samantha|google us english|aria|jenny|zira/i.test(v.name)) ?? voices.find((v) => v.lang === 'en-US') ?? voices[0];
  };
  let done: (() => void) | null = null;
  return {
    engine: 'browser',
    speak: (text) =>
      new Promise((resolve) => {
        synth.cancel();
        const u = new SpeechSynthesisUtterance(text);
        const voice = pick();
        if (voice) u.voice = voice;
        u.rate = 1;
        done = resolve;
        u.onend = () => resolve();
        u.onerror = () => resolve();
        synth.speak(u);
      }),
    prefetch: () => {},
    stop: () => {
      synth.cancel();
      done?.();
    },
  };
}

function elevenLabsSpeaker(fallback: Speaker): Speaker {
  const cache = new Map<string, Promise<string | null>>();
  const audioUrl = (text: string) => {
    let p = cache.get(text);
    if (!p) {
      p = fetch('/coach/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) })
        .then(async (r) => (r.ok ? URL.createObjectURL(await r.blob()) : null))
        .catch(() => null);
      cache.set(text, p);
    }
    return p;
  };
  let audio: HTMLAudioElement | null = null;
  let done: (() => void) | null = null;
  let stopped = false;
  return {
    engine: 'elevenlabs',
    async speak(text) {
      stopped = false;
      const url = await audioUrl(text);
      if (stopped) return;
      if (!url) return fallback.speak(text); // one bad request shouldn't silence the coach
      await new Promise<void>((resolve) => {
        audio = new Audio(url);
        done = resolve;
        audio.onended = () => resolve();
        audio.onerror = () => resolve();
        audio.play().catch(() => resolve());
      });
    },
    prefetch: (text) => void audioUrl(text),
    stop() {
      stopped = true;
      audio?.pause();
      done?.();
      fallback.stop();
    },
  };
}

export async function createSpeaker(): Promise<Speaker> {
  const browser = typeof window !== 'undefined' && 'speechSynthesis' in window ? browserSpeaker() : silentSpeaker();
  try {
    const r = await fetch('/coach/tts');
    if (r.ok && (await r.json()).available) return elevenLabsSpeaker(browser);
  } catch {
    // server down: fall through
  }
  return browser;
}

export { silentSpeaker };
