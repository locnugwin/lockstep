import { useCallback, useEffect, useImperativeHandle, useRef, useState, type PointerEvent, type Ref } from 'react';
import { useCharacter, type Character } from '@/avatar/characters';
import { play } from '@/avatar/characters/parts';
import { AvatarRig, now } from '@/avatar/rig';
import { createVoice } from '@/avatar/voice';

export type CoachAvatarHandle = {
  /** say a line out loud (ElevenLabs), with the avatar's mouth and hands moving to it */
  speak(text: string): Promise<void>;
  /** cut off whatever is being said */
  stop(): void;
  /** make a move by name: one of the avatar's own, or wave, cheer, bounce, point, walk */
  perform(move: string): void;
};

/** Fit the avatar (about 300 units tall with room to jump) to the panel, standing near its floor. */
function layout(width: number, height: number) {
  const scale = Math.max(0.35, Math.min(1.3, (height - 64) / 300, width / 330));
  const margin = 106 * scale;
  return { scale, y: height - 18 - 92 * scale, min: margin, max: Math.max(margin, width - margin) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type CoachAvatarProps = {
  ref?: Ref<CoachAvatarHandle>;
  /** speaks a line some other way when ElevenLabs can't (e.g. the browser's own voice); the avatar mouths along */
  fallback?: (text: string) => Promise<void>;
};

/** The coach on screen: whichever avatar is chosen in the developer settings (src/avatar/characters). */
export function CoachAvatar(props: CoachAvatarProps) {
  const character = useCharacter();
  // a different avatar is a different drawing, rig and voice: start afresh
  return <Avatar key={character.id} character={character} {...props} />;
}

function Avatar({ character, ref, fallback }: CoachAvatarProps & { character: Character }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<SVGGElement>(null);
  const rigRef = useRef<AvatarRig | null>(null);
  const busy = useRef(false);
  const turn = useRef(0);
  const taps = useRef(0);
  const [voice] = useState(() => createVoice(character.voiceId));
  const [caption, setCaption] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [greeted, setGreeted] = useState(false);

  // the rig: built once, redrawn every frame, kept inside the panel as it resizes
  useEffect(() => {
    const box = boxRef.current!;
    const start = layout(box.clientWidth, box.clientHeight);
    const root = rootRef.current!;
    const rig = new AvatarRig(root, character.shape, { x: box.clientWidth / 2, y: start.y, scale: start.scale }, character.animate?.(root));
    rigRef.current = rig;

    const resize = new ResizeObserver(() => {
      const l = layout(box.clientWidth, box.clientHeight);
      rig.place(Math.min(l.max, Math.max(l.min, rig.x)), l.y, l.scale);
    });
    resize.observe(box);

    let last = now();
    let frame = requestAnimationFrame(function draw() {
      const t = now();
      rig.level = voice.level();
      rig.update(Math.min(0.05, t - last), t);
      last = t;
      frame = requestAnimationFrame(draw);
    });
    rig.update(0, last);

    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      voice.stop();
      rigRef.current = null;
    };
  }, [voice, character]);

  // a life of its own between lines: each avatar has its own ways of passing the time
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let timer = setTimeout(function idle() {
      const rig = rigRef.current;
      const box = boxRef.current;
      if (rig && box && !busy.current && !rig.acting && !document.hidden) {
        const { min, max } = layout(box.clientWidth, box.clientHeight);
        character.idle(rig, { min, max, width: box.clientWidth });
      }
      timer = setTimeout(idle, 2200 + Math.random() * 3800);
    }, 1500);
    return () => clearTimeout(timer);
  }, [character]);

  const speak = useCallback(
    async (text: string) => {
      const rig = rigRef.current;
      if (!rig) return;
      const mine = ++turn.current;
      busy.current = true;
      setGreeted(true);
      setCaption(text);
      setProblem(null);
      rig.speaking = false;
      rig.moveTo(rig.x); // stand still to talk
      rig.lookAt(null);
      if (character.onSpeak) character.onSpeak(rig);
      else rig.bounce(1);

      let finished: boolean;
      try {
        finished = await voice.speak(text, () => {
          rig.speaking = true;
        });
      } catch (err) {
        if (turn.current !== mine) return;
        // no audio: still show the line and mouth it for about as long as it takes to read
        setProblem(err instanceof Error ? err.message : String(err));
        const ms = 900 + text.length * 55;
        rig.mime(ms);
        await (fallback ? fallback(text) : sleep(ms));
        if (turn.current !== mine) return;
        finished = true;
      }
      if (turn.current !== mine) return;
      rig.speaking = false;
      busy.current = false;
      if (finished) {
        if (character.onSpoken) character.onSpoken(rig);
        else {
          rig.smile(1100);
          rig.bounce(1);
        }
      }
      // resolve once the line has been said; its caption lingers a little longer
      setTimeout(() => {
        if (turn.current === mine) setCaption(null);
      }, 2500);
    },
    [voice, fallback, character],
  );

  const stop = useCallback(() => {
    turn.current++;
    voice.stop();
    busy.current = false;
    if (rigRef.current) rigRef.current.speaking = false;
    setCaption(null);
  }, [voice]);

  const perform = useCallback(
    (move: string) => {
      const rig = rigRef.current;
      const box = boxRef.current;
      if (!rig || !box) return;
      const own = character.moves.find((m) => m.id === move);
      if (own) play(rig, own);
      else if (move === 'wave') rig.wave();
      else if (move === 'cheer') rig.cheer();
      else if (move === 'bounce') rig.bounce(2);
      else if (move === 'point') {
        // toward the live feed, to the right of the coach panel
        rig.pointAt(box.clientWidth + 300, rig.y - 60 * rig.scale);
        setTimeout(() => rig.stopPoint(), 1800);
      } else if (move === 'walk') {
        const { min, max } = layout(box.clientWidth, box.clientHeight);
        rig.moveTo(rig.x < (min + max) / 2 ? max : min);
      }
    },
    [character],
  );

  useImperativeHandle(ref, () => ({ speak, stop, perform }), [speak, stop, perform]);

  function follow(e: PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    rigRef.current?.lookAt({ x: e.clientX - box.left, y: e.clientY - box.top });
  }

  return (
    <div ref={boxRef} className="absolute inset-0" onPointerMove={follow} onPointerLeave={() => rigRef.current?.lookAt(null)}>
      <svg className="h-full w-full" aria-hidden="true">
        <g ref={rootRef}>
          <character.Art />
        </g>
      </svg>

      <button
        type="button"
        onClick={() => void speak(character.tapLines[taps.current++ % character.tapLines.length])}
        aria-label={`Hear from ${character.name}, your coach`}
        className="absolute inset-0 cursor-pointer rounded-3xl focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-tide"
      />

      <p
        aria-live="polite"
        className={`pointer-events-none absolute inset-x-6 top-5 text-center text-base font-medium text-balance transition-opacity duration-300 md:text-lg ${
          caption ? 'text-ink opacity-100' : greeted ? 'opacity-0' : 'text-ink-soft opacity-100'
        }`}
      >
        {caption ?? (greeted ? '' : `Tap ${character.name} to say hello`)}
      </p>
      {problem ? (
        <p role="status" className="pointer-events-none absolute bottom-3 left-4 right-4 text-xs text-ink-soft">
          Voice unavailable: {problem}
        </p>
      ) : null}
    </div>
  );
}
