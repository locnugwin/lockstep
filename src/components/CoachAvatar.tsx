import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState, type PointerEvent, type Ref } from 'react';
import { AvatarRig, now, type RigShape } from '@/avatar/rig';
import { createVoice } from '@/avatar/voice';

export type CoachAvatarHandle = {
  /** say a line out loud (ElevenLabs), with the avatar's mouth and hands moving to it */
  speak(text: string): Promise<void>;
  /** cut off whatever is being said */
  stop(): void;
};

/** Placeholder lines for tapping Melissa, until the live coach supplies its own. */
const TAP_LINES = [
  "Hi, I'm Melissa, your Lockstep coach. We'll take this one step at a time, together.",
  "There's no rush. A steady, comfortable pace is exactly right.",
  'If anything feels sore or unsteady, stop and rest. That always comes first.',
  "Every step counts. I'm glad you're here.",
];

// Melissa, the coach: the socket from the Lockstep logo on a long pylon, in a red trainer.
// Drawn with the ground at y = 90; see src/avatar/rig.ts for how the parts move.
const SHAPE: RigShape = { hands: { l: [-88, -59], r: [88, -59] }, shoulder: 34, shoulderY: -65, shadow: 66 };
const SOCKET =
  'M-62 -128 C-31 -114 31 -118 62 -142 C70 -90 62 -42 46 -16 Q40 -4 24 -2 L-24 -2 Q-40 -4 -46 -16 C-62 -50 -68 -90 -62 -128Z';
const SHOE = 'M-23 86 L-23 71 Q-23 67 -18 67 L12 67 C20 70 31 73 39 77 Q47 80 47 86Z';
const RED = '#bf616a';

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

export function CoachAvatar({ ref, fallback }: CoachAvatarProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<SVGGElement>(null);
  const rigRef = useRef<AvatarRig | null>(null);
  const busy = useRef(false);
  const turn = useRef(0);
  const taps = useRef(0);
  const [voice] = useState(createVoice);
  const [caption, setCaption] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [greeted, setGreeted] = useState(false);
  const clip = useId();

  // the rig: built once, redrawn every frame, kept inside the panel as it resizes
  useEffect(() => {
    const box = boxRef.current!;
    const start = layout(box.clientWidth, box.clientHeight);
    const rig = new AvatarRig(rootRef.current!, SHAPE, { x: box.clientWidth / 2, y: start.y, scale: start.scale });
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
  }, [voice]);

  // a life of its own between lines: wander, bounce, glance at the live feed, wave
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let timer = setTimeout(function idle() {
      const rig = rigRef.current;
      const box = boxRef.current;
      if (rig && box && !busy.current && !document.hidden) {
        const { min, max } = layout(box.clientWidth, box.clientHeight);
        const roll = Math.random();
        if (roll < 0.5) rig.moveTo(min + Math.random() * (max - min));
        else if (roll < 0.7) rig.bounce(Math.random() < 0.5 ? 1 : 2);
        else if (roll < 0.88) {
          rig.lookAt({ x: box.clientWidth + 300, y: rig.y - 40 });
          setTimeout(() => rig.lookAt(null), 1600);
        } else rig.wave(1300);
      }
      timer = setTimeout(idle, 2200 + Math.random() * 3800);
    }, 1500);
    return () => clearTimeout(timer);
  }, []);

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
      rig.bounce(1);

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
        rig.smile(1100);
        rig.bounce(1);
      }
      // resolve once the line has been said; its caption lingers a little longer
      setTimeout(() => {
        if (turn.current === mine) setCaption(null);
      }, 2500);
    },
    [voice, fallback],
  );

  const stop = useCallback(() => {
    turn.current++;
    voice.stop();
    busy.current = false;
    if (rigRef.current) rigRef.current.speaking = false;
    setCaption(null);
  }, [voice]);

  useImperativeHandle(ref, () => ({ speak, stop }), [speak, stop]);

  function follow(e: PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    rigRef.current?.lookAt({ x: e.clientX - box.left, y: e.clientY - box.top });
  }

  return (
    <div ref={boxRef} className="absolute inset-0" onPointerMove={follow} onPointerLeave={() => rigRef.current?.lookAt(null)}>
      <svg className="h-full w-full" aria-hidden="true">
        <g ref={rootRef}>
          <ellipse data-av="shadow" cx={0} cy={92} rx={SHAPE.shadow} ry={7} className="fill-ink" opacity={0.13} />
          <g data-av="jump">
            <g data-av="tilt">
              <g data-av="squash">
                {/* pylon and adapter */}
                <rect x={-7} y={6} width={14} height={66} className="fill-[#81a1c1]" />
                <rect x={-17} y={-4} width={34} height={12} rx={4} className="fill-ink" />
                {/* red trainer */}
                <clipPath id={clip}>
                  <path d={SHOE} />
                </clipPath>
                <path d={SHOE} fill={RED} />
                <g clipPath={`url(#${clip})`} className="fill-canvas stroke-canvas">
                  <circle cx={46} cy={89} r={12} stroke="none" />
                  <rect x={-23} y={67} width={7} height={30} stroke="none" />
                  <path d="M6 86 L13 72 M14 86 L21 74" strokeWidth={3.2} fill="none" />
                </g>
                <rect x={-24.5} y={84} width={73} height={6.5} rx={3.2} className="fill-canvas" />
                {/* socket */}
                <path d={SOCKET} className="fill-tide" />
                <path d="M-48 -100 C-48 -70 -42 -46 -32 -26" fill="none" stroke="white" strokeOpacity={0.5} strokeWidth={6} strokeLinecap="round" />
                <g data-av="face">
                  <Eye x={-18.6} y={-73.8} />
                  <Eye x={20.6} y={-75.8} />
                  <path data-av="smile" d="M-6 -53.8 Q1 -46.8 8 -53.8" fill="none" className="stroke-canvas" strokeWidth={3.5} strokeLinecap="round" />
                  <ellipse data-av="open" cx={1} cy={-50.8} rx={5.6} ry={5} className="fill-canvas" style={{ display: 'none' }} />
                </g>
              </g>
              <Hand side="l" />
              <Hand side="r" />
            </g>
          </g>
        </g>
      </svg>

      <button
        type="button"
        onClick={() => void speak(TAP_LINES[taps.current++ % TAP_LINES.length])}
        aria-label="Hear from Melissa, your coach"
        className="absolute inset-0 cursor-pointer rounded-3xl focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-tide"
      />

      <p
        aria-live="polite"
        className={`pointer-events-none absolute inset-x-6 top-5 text-center text-base font-medium text-balance transition-opacity duration-300 md:text-lg ${
          caption ? 'text-ink opacity-100' : greeted ? 'opacity-0' : 'text-ink-soft opacity-100'
        }`}
      >
        {caption ?? (greeted ? '' : 'Tap Melissa to say hello')}
      </p>
      {problem ? (
        <p role="status" className="pointer-events-none absolute bottom-3 left-4 right-4 text-xs text-ink-soft">
          Voice unavailable: {problem}
        </p>
      ) : null}
    </div>
  );
}

function Eye({ x, y }: { x: number; y: number }) {
  return (
    <g data-av="eye" data-o={`${x},${y}`}>
      <rect x={x - 5} y={y - 11} width={10} height={22} rx={5} className="fill-canvas" />
      <path
        d={`M${x - 8} ${y + 3} Q${x} ${y - 9} ${x + 8} ${y + 3}`}
        fill="none"
        className="stroke-canvas"
        strokeWidth={4.5}
        strokeLinecap="round"
        style={{ display: 'none' }}
      />
    </g>
  );
}

function Hand({ side }: { side: 'l' | 'r' }) {
  return (
    <g data-av={`hand-${side}`} className="fill-frost">
      <rect data-av={`finger-${side}`} x={2} y={-5} width={24} height={10} rx={5} />
      <circle r={13} />
    </g>
  );
}
