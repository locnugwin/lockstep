/**
 * How the coach's voice is tuned, as set in the developer settings on /live (press "s").
 * Kept in this browser's localStorage and sent with every line of speech; anything left
 * unset falls back to the avatar's own voice if it has one (src/avatar/characters), and
 * then to the coach server's defaults (src/mastra/routes.ts).
 */

export type VoiceConfig = {
  /** ElevenLabs voice id; empty = the avatar's own voice, else the server's default */
  voiceId: string;
  /** ElevenLabs model id; empty = the server's default model */
  modelId: string;
  /** send the settings below; when off, the voice's own saved settings apply */
  tune: boolean;
  stability: number;
  similarityBoost: number;
  style: number;
  speed: number;
  useSpeakerBoost: boolean;
};

export const VOICE_DEFAULTS: VoiceConfig = {
  voiceId: '',
  modelId: '',
  tune: false,
  stability: 0.5,
  similarityBoost: 0.75,
  style: 0,
  speed: 1,
  useSpeakerBoost: true,
};

const KEY = 'lockstep.voice';

export function loadVoiceConfig(): VoiceConfig {
  try {
    return { ...VOICE_DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return VOICE_DEFAULTS;
  }
}

export function saveVoiceConfig(config: VoiceConfig) {
  try {
    localStorage.setItem(KEY, JSON.stringify(config));
  } catch {
    // storage unavailable (private window): the settings still apply until reload
  }
}

/**
 * The body for POST /coach/speak: the line plus whatever the settings override.
 * `ownVoiceId` is the voice of the avatar speaking, used when the settings name none.
 */
export function speechRequest(text: string, ownVoiceId?: string, config: VoiceConfig = loadVoiceConfig()) {
  const { modelId, tune, stability, similarityBoost, style, speed, useSpeakerBoost } = config;
  const voiceId = config.voiceId.trim() || ownVoiceId;
  return {
    text,
    ...(voiceId ? { voiceId } : {}),
    ...(modelId.trim() ? { modelId: modelId.trim() } : {}),
    ...(tune ? { voiceSettings: { stability, similarityBoost, style, speed, useSpeakerBoost } } : {}),
  };
}
