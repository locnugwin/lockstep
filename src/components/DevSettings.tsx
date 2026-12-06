import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CHARACTERS, SHARED_MOVES, chooseCharacter, useCharacter, type Character } from '@/avatar/characters';
import { AvatarRig, now } from '@/avatar/rig';
import { CAPTURE_SECONDS, getWalkSeconds, onWalkSeconds, setWalkSeconds } from '@/coach/liveCoach';
import { VOICE_DEFAULTS, loadVoiceConfig, saveVoiceConfig, type VoiceConfig } from '@/avatar/voiceConfig';

/** ElevenLabs models worth comparing, most expressive last. Any other id can be typed in. */
const MODELS = [
  ['eleven_flash_v2_5', 'Flash v2.5 (fastest, flattest)'],
  ['eleven_turbo_v2_5', 'Turbo v2.5'],
  ['eleven_multilingual_v2', 'Multilingual v2 (natural, slower)'],
  ['eleven_v3', 'v3 (expressive, takes [tags])'],
  ['eleven_v3_conversational', 'v3 conversational'],
] as const;

const SAMPLE = "Nice work on that last stretch. Let's take a breath, and then try a few more steps together.";

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/**
 * Developer settings for the walk and the coach's avatar and voice: a side panel on /live that
 * opens and closes with the "s" key (Escape also closes it). The walk length applies to the
 * next walk. Picking an avatar swaps it at once, and its moves can be tried from here. Voice changes save as you make them and apply to the
 * next line the coach says, so you can tweak, press Speak, and compare by ear.
 */
export function DevSettings({ onSpeak, onMove }: { onSpeak: (text: string) => void; onMove: (move: string) => void }) {
  const character = useCharacter();
  const walkSeconds = useSyncExternalStore(onWalkSeconds, getWalkSeconds);
  // what is typed, which may be blank or half-written; a valid number is saved as it is typed
  const [walkText, setWalkText] = useState(() => String(getWalkSeconds()));
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState(loadVoiceConfig);
  const [text, setText] = useState(SAMPLE);
  const [server, setServer] = useState<{ voiceId: string; modelId: string } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') setOpen(false);
      else if (e.key.toLowerCase() === 's' && !isTyping(e.target)) setOpen((was) => !was);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // what the server uses when a field is left blank, shown as the placeholders
  useEffect(() => {
    if (!open || server) return;
    fetch('/coach/voice')
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => body && setServer(body))
      .catch(() => {});
  }, [open, server]);

  if (!open) return null;

  const update = (patch: Partial<VoiceConfig>) => {
    const next = { ...config, ...patch };
    setConfig(next);
    saveVoiceConfig(next);
  };
  const listed = config.modelId === '' || MODELS.some(([id]) => id === config.modelId);
  const speak = () => text.trim() && onSpeak(text.trim());

  return (
    <aside
      role="dialog"
      aria-label="Developer settings"
      className="fixed top-4 right-4 bottom-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] flex-col rounded-3xl border border-panel-edge bg-canvas shadow-2xl"
    >
      <header className="flex items-center justify-between px-5 pt-4 pb-2">
        <h2 className="text-lg font-semibold">Developer settings</h2>
        <button type="button" onClick={() => setOpen(false)} className="rounded-full px-3 py-1 text-sm text-ink-soft hover:bg-panel">
          Close (S)
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pb-4">
        <Field label="Walk length (seconds)" hint={`Applies to the next walk. Default ${CAPTURE_SECONDS}; under about 10 is too short to review.`}>
          <input
            type="number"
            min={1}
            step={1}
            inputMode="decimal"
            value={walkText}
            onChange={(e) => {
              setWalkText(e.target.value);
              const n = Number(e.target.value);
              if (e.target.value.trim() && Number.isFinite(n) && n >= 1) setWalkSeconds(n);
            }}
            onBlur={() => setWalkText(String(walkSeconds))}
            className={`${input} font-mono`}
          />
        </Field>

        <fieldset>
          <legend className="mb-1 font-medium">Avatar</legend>
          <div className="grid grid-cols-3 gap-2">
            {CHARACTERS.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => chooseCharacter(c.id)}
                aria-pressed={c === character}
                className={`rounded-2xl border-2 px-1 pt-1 pb-1.5 text-xs leading-tight transition ${
                  c === character ? 'border-tide bg-tide-soft font-medium' : 'border-panel-edge bg-panel hover:border-frost'
                }`}
              >
                <Portrait character={c} />
                {c.label}
              </button>
            ))}
          </div>
          <span className="mt-1 block text-sm text-ink-soft">
            {character.voiceId ? `${character.name} has a voice of their own.` : 'Speaks in the default coach voice.'}
          </span>
        </fieldset>

        <fieldset>
          <legend className="mb-1 font-medium">Moves</legend>
          <div className="flex flex-wrap gap-1.5">
            {[...character.moves, ...SHARED_MOVES].map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => onMove(m.id)}
                className="rounded-full border border-panel-edge bg-panel px-3 py-1 text-sm transition hover:border-tide hover:bg-tide-soft"
              >
                {m.label}
              </button>
            ))}
          </div>
        </fieldset>

        <Field
          label="Voice ID"
          hint={`From your ElevenLabs voice library. Blank uses ${character.voiceId ? `${character.name}'s own voice` : 'the server default'}.`}
        >
          <input
            value={config.voiceId}
            onChange={(e) => update({ voiceId: e.target.value })}
            placeholder={character.voiceId ?? server?.voiceId ?? 'Server default'}
            spellCheck={false}
            className={`${input} font-mono`}
          />
        </Field>

        <Field label="Model" hint="v3 models read bracketed cues such as [warmly] or [laughs] as direction.">
          <select
            value={listed ? config.modelId : 'other'}
            onChange={(e) => update({ modelId: e.target.value === 'other' ? 'eleven_' : e.target.value })}
            className={input}
          >
            <option value="">Server default{server ? ` (${server.modelId})` : ''}</option>
            {MODELS.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
            <option value="other">Other…</option>
          </select>
          {!listed && (
            <input
              value={config.modelId}
              onChange={(e) => update({ modelId: e.target.value })}
              aria-label="Model ID"
              spellCheck={false}
              className={`${input} mt-2 font-mono`}
            />
          )}
        </Field>

        <label className="flex items-start gap-3 rounded-2xl border border-panel-edge bg-panel p-3">
          <input type="checkbox" checked={config.tune} onChange={(e) => update({ tune: e.target.checked })} className="mt-1 size-4 accent-tide" />
          <span>
            <span className="font-medium">Override voice settings</span>
            <span className="block text-sm text-ink-soft">Off: the settings saved with the voice in ElevenLabs apply.</span>
          </span>
        </label>

        <fieldset disabled={!config.tune} className="flex flex-col gap-4 disabled:opacity-45">
          <Slider
            label="Stability"
            hint="Lower is more expressive and varied; higher is steadier and flatter."
            value={config.stability}
            onChange={(stability) => update({ stability })}
          />
          <Slider
            label="Similarity"
            hint="How closely to follow the cloned recording. Too high copies its noise."
            value={config.similarityBoost}
            onChange={(similarityBoost) => update({ similarityBoost })}
          />
          <Slider
            label="Style"
            hint="Exaggerates the original speaker's delivery. Slower, and can add artefacts."
            value={config.style}
            onChange={(style) => update({ style })}
          />
          <Slider label="Speed" hint="1 is normal pace." min={0.7} max={1.2} value={config.speed} onChange={(speed) => update({ speed })} />
          <label className="flex items-center gap-3">
            <input
              type="checkbox"
              checked={config.useSpeakerBoost}
              onChange={(e) => update({ useSpeakerBoost: e.target.checked })}
              className="size-4 accent-tide"
            />
            <span className="font-medium">Speaker boost</span>
            <span className="text-sm text-ink-soft">sharper likeness, slightly slower</span>
          </label>
        </fieldset>

        <Field label="Test line" hint="Ctrl+Enter speaks it. Errors from ElevenLabs show under the avatar.">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) speak();
            }}
            rows={4}
            maxLength={600}
            className={`${input} resize-none`}
          />
        </Field>
      </div>

      <footer className="flex gap-3 border-t border-panel-edge px-5 py-4">
        <button
          type="button"
          onClick={speak}
          className="flex-1 rounded-full border-2 border-frost bg-frost px-5 py-2.5 font-medium transition hover:border-ink hover:bg-ink hover:text-white"
        >
          Speak
        </button>
        <button
          type="button"
          onClick={() => {
            update(VOICE_DEFAULTS);
            setWalkSeconds(CAPTURE_SECONDS);
            setWalkText(String(CAPTURE_SECONDS));
          }}
          className="rounded-full border-2 border-tide px-5 py-2.5 font-medium transition hover:bg-tide-soft"
        >
          Reset
        </button>
      </footer>
    </aside>
  );
}

const input =
  'w-full rounded-xl border border-panel-edge bg-white px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-tide';

/** A still of an avatar for the picker: drawn by its own rig, standing at rest. */
function Portrait({ character }: { character: Character }) {
  const pose = (root: SVGGElement | null) => {
    if (root) new AvatarRig(root, character.shape, { x: 0, y: 0, scale: 1 }, character.animate?.(root)).update(0, now());
  };
  return (
    <svg viewBox="-125 -150 250 250" className="mx-auto h-16 w-16" aria-hidden="true">
      <g ref={pose}>
        <character.Art />
      </g>
    </svg>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block font-medium">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-sm text-ink-soft">{hint}</span> : null}
    </label>
  );
}

function Slider(props: { label: string; hint: string; value: number; onChange: (v: number) => void; min?: number; max?: number }) {
  const { label, hint, value, onChange, min = 0, max = 1 } = props;
  return (
    <label className="block">
      <span className="mb-1 flex items-baseline justify-between">
        <span className="font-medium">{label}</span>
        <span className="font-mono text-sm tabular-nums">{value.toFixed(2)}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={0.05}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-tide"
      />
      <span className="block text-sm text-ink-soft">{hint}</span>
    </label>
  );
}
