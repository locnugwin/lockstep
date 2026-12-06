import { useEffect, useId, useImperativeHandle, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { MelissaRig, now } from '@/avatar/rig';
import { createVoice } from '@/avatar/voice';
import { createSpeaker, readingTime, silentSpeaker, type Speaker } from '@/coach/voice';
import type { MelissaHandle, PagePoint, PageRect } from '@/live/types';

/**
 * Melissa, the coach: the socket from the Lockstep logo on a long pylon, in a red trainer, with
 * two floating hands. She is not in a box: she is drawn on a see-through layer over the whole
 * page and roams the `zone` her parent gives her (src/avatar/rig.ts moves her). Only her body
 * takes clicks; everything under the layer stays usable.
 *
 * What she says runs word by word in a bubble above her head, in time with her voice
 * (ElevenLabs through /coach/speak, else the browser's voice, else mouthed in silence).
 */

type MelissaProps = {
  ref?: Ref<MelissaHandle>;
  /** the part of the page she lives in; keep it up to date as the layout changes */
  zone: PageRect;
  onTap?: () => void;
  /** a quiet prompt above her head while she is not speaking, e.g. "Tap Melissa to say hello" */
  hint?: string | null;
  className?: string;
};

// Drawn with the ground at y = 90, as in src/components/CoachAvatar.tsx.
const SOCKET =
  'M-62 -128 C-31 -114 31 -118 62 -142 C70 -90 62 -42 46 -16 Q40 -4 24 -2 L-24 -2 Q-40 -4 -46 -16 C-62 -50 -68 -90 -62 -128Z';
const SHOE = 'M-23 86 L-23 71 Q-23 67 -18 67 L12 67 C20 70 31 73 39 77 Q47 80 47 86Z';
const RED = '#bf616a';

/** how long a finished line stays up, and the most lines of it on show at once */
const LINGER = 2;
const LINES = 3;
const EDGE = 8;

/**
 * The running caption. Every word of the line is laid out at once (invisible) so its place
 * is known, then words are switched on as the voice reaches them; older lines scroll away.
 * All of it is written straight to the DOM from the animation frame, never through React.
 */
class Caption {
  private state: 'off' | 'waiting' | 'running' | 'done' = 'off';
  private words: HTMLSpanElement[] = [];
  private starts: number[] = [];
  private line: number[] = [];
  private right: number[] = [];
  private shown = 0;
  private clock: () => number = () => 0;
  private since = 0;
  private hideAt = 0;
  private lineH = 24;
  private fullW = 0;
  // the size of the text window: where it is headed, and where it is
  private w = 0;
  private h = 0;
  private cw = 0;
  private ch = 0;
  private dodging = false;
  private slide = 0;
  private hintOn = false;
  private hintW = 0;
  private hintH = 0;
  private hintStale = true;
  private readonly bubble: HTMLDivElement;
  private readonly clip: HTMLDivElement;
  private readonly text: HTMLParagraphElement;
  private readonly dots: HTMLSpanElement;
  private readonly tail: HTMLSpanElement;
  private readonly hint: HTMLDivElement;

  constructor(bubble: HTMLDivElement, hint: HTMLDivElement) {
    const q = <T extends HTMLElement>(name: string) => bubble.querySelector<T>(`[data-cap="${name}"]`)!;
    this.bubble = bubble;
    this.clip = q('clip');
    this.text = q('text');
    this.dots = q('dots');
    this.tail = q('tail');
    this.hint = hint;
  }

  /** a new line is coming: lay its words out, hidden, and wait for the voice */
  begin(line: string, tone: 'worry' | undefined) {
    const parts = line.split(/\s+/).filter(Boolean);
    this.words = parts.map((word) => {
      const span = document.createElement('span');
      span.textContent = word;
      span.style.opacity = '0';
      span.style.transition = 'opacity 140ms';
      return span;
    });
    this.text.replaceChildren(...this.words.flatMap((span, i) => (i ? [' ', span] : [span])));
    this.text.style.transform = '';
    this.bubble.dataset.tone = tone ?? '';
    this.lineH = parseFloat(getComputedStyle(this.text).lineHeight) || 24;
    this.fullW = this.text.offsetWidth;
    this.line = this.words.map((span) => Math.round(span.offsetTop / this.lineH));
    this.right = this.words.map((span) => span.offsetLeft + span.offsetWidth);
    this.shown = 0;
    // a bubble still up from the last line shows the waiting dots at once, rather than going blank
    this.dots.style.opacity = this.state === 'off' ? '0' : '1';
    this.state = 'waiting';
    this.since = now();
    this.w = 26;
    this.h = this.lineH;
  }

  /** the voice has started: `seconds` is how long the line lasts, `clock` how far into it we are */
  start(seconds: number, clock: () => number) {
    if (this.state === 'off') return;
    // each word takes time in proportion to its length, with a breath after punctuation
    let total = 0;
    const weights = this.words.map((span) => {
      const word = span.textContent ?? '';
      const weight = 1.5 + word.replace(/[^\p{L}\p{N}]/gu, '').length + (/[.!?…]["')\]]?$/.test(word) ? 7 : /[,;:—–]$/.test(word) ? 3.5 : 0);
      total += weight;
      return weight;
    });
    // recorded speech has a little silence at each end
    const lead = Math.min(0.1, seconds * 0.04);
    const span = Math.max(0.1, seconds - lead - Math.min(0.3, seconds * 0.1));
    let before = 0;
    this.starts = weights.map((weight) => {
      const at = lead + (before / total) * span;
      before += weight;
      return at;
    });
    this.clock = clock;
    this.state = 'running';
    this.dots.style.opacity = '0';
    this.bubble.style.opacity = '1';
  }

  /** the line has been said: show whatever is left of it, then fade */
  end() {
    if (this.state === 'off') return;
    this.reveal(this.words.length);
    this.state = 'done';
    this.hideAt = now() + LINGER;
  }

  /** take it down now */
  clear() {
    this.state = 'off';
    this.bubble.style.opacity = '0';
  }

  setHint(on: boolean) {
    this.hintOn = on;
    this.hintStale = true;
  }

  private reveal(upTo: number) {
    if (upTo <= this.shown) return;
    for (let i = this.shown; i < upTo; i++) this.words[i].style.opacity = '1';
    this.shown = upTo;
    const last = this.line[upTo - 1] ?? 0;
    const first = Math.max(0, last - (LINES - 1));
    this.h = (last - first + 1) * this.lineH;
    // the first line grows with its words; after that the bubble is as wide as the text
    this.w = last > 0 ? this.fullW : this.right[upTo - 1] ?? 26;
    this.text.style.transform = `translateY(${-first * this.lineH}px)`;
  }

  /** every animation frame: the caption sits just above her head, clear of what she points at */
  frame(dt: number, rig: MelissaRig, vw: number, vh: number) {
    const t = now();
    const x = rig.capX;
    const y = rig.capY;
    if (this.state === 'waiting' && t - this.since > 0.3) {
      // the voice is taking a moment: show that she is about to speak
      this.dots.style.opacity = '1';
      this.bubble.style.opacity = '1';
    } else if (this.state === 'running') {
      const at = this.clock() + 0.05;
      let upTo = this.shown;
      while (upTo < this.words.length && this.starts[upTo] <= at) upTo++;
      this.reveal(upTo);
    } else if (this.state === 'done' && t > this.hideAt) this.clear();

    if (this.state !== 'off') {
      const k = 1 - Math.exp(-dt * 28);
      const cw = Math.abs(this.w - this.cw) < 0.5 ? this.w : this.cw + (this.w - this.cw) * k;
      const ch = Math.abs(this.h - this.ch) < 0.5 ? this.h : this.ch + (this.h - this.ch) * k;
      if (cw !== this.cw) this.clip.style.width = `${(this.cw = cw)}px`;
      if (ch !== this.ch) this.clip.style.height = `${(this.ch = ch)}px`;
      // padding (px-4 py-2.5) plus the border
      const width = this.cw + 34;
      const height = this.ch + 22;
      let left = Math.max(EDGE, Math.min(vw - width - EDGE, x - width / 2));
      const top = Math.max(EDGE, Math.min(vh - height - EDGE, y - height - 14));
      // about to sit on the spot she is pointing at: slide over to her side of it (and of the
      // whole thing it is on), as far as still leaves the tail above her head
      let goal = 0;
      if (rig.shy !== 0) {
        const pad = this.dodging ? 60 : 26;
        this.dodging = rig.shyX > left - pad && rig.shyX < left + width + pad && rig.shyY > top - pad && rig.shyY < top + height + pad;
        if (this.dodging) goal = rig.shy < 0 ? Math.min(0, Math.max(rig.shyEdge, x + 30) - (left + width)) : Math.max(0, Math.min(rig.shyEdge, x - 30) - left);
      } else this.dodging = false;
      this.slide += (goal - this.slide) * (1 - Math.exp(-dt * 10));
      left = Math.max(EDGE, Math.min(vw - width - EDGE, left + this.slide));
      this.bubble.style.transform = `translate(${left}px,${top}px)`;
      this.tail.style.transform = `translateX(${Math.max(14, Math.min(width - 28, x - left - 7))}px) rotate(45deg)`;
    }

    const hinting = this.hintOn && this.state === 'off';
    if (this.hintStale) {
      this.hintStale = false;
      this.hintW = this.hint.offsetWidth;
      this.hintH = this.hint.offsetHeight;
    }
    this.hint.style.opacity = hinting ? '1' : '0';
    if (hinting) {
      const left = Math.max(EDGE, Math.min(vw - this.hintW - EDGE, x - this.hintW / 2));
      const top = Math.max(EDGE, Math.min(vh - this.hintH - EDGE, y - this.hintH - 10));
      this.hint.style.transform = `translate(${left}px,${top}px)`;
    }
  }
}

type Speech = {
  /** goes up with every line and every stop, so a line that was cut off knows to keep quiet */
  turn: number;
  settle: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  wake: (() => void) | null;
  muted: boolean;
  /** the stand-in voice, fetched the first time ElevenLabs lets us down */
  backup: Promise<Speaker> | null;
  live: Speaker | null;
};

export function Melissa({ ref, zone, onTap, hint = null, className }: MelissaProps) {
  const layerRef = useRef<SVGSVGElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  const rigRef = useRef<MelissaRig | null>(null);
  const captionRef = useRef<Caption | null>(null);
  const speech = useRef<Speech>({ turn: 0, settle: null, timer: undefined, wake: null, muted: false, backup: null, live: null });
  // standing orders from the parent, kept here so they outlive a rebuilt rig (React's strict mode remounts once)
  const orders = useRef<{ idle: boolean; point: (() => PagePoint | null) | null; avoid: (() => PageRect | null) | null; zone: PageRect | null }>({
    idle: true,
    point: null,
    avoid: null,
    zone: null,
  });
  const [voice] = useState(createVoice);
  const [firstZone] = useState(zone);
  const clip = useId();

  // the rig and the caption: built once, redrawn every frame
  useEffect(() => {
    const rig = new MelissaRig(layerRef.current!, orders.current.zone ?? firstZone, { w: window.innerWidth, h: window.innerHeight });
    rig.setIdle(orders.current.idle);
    rig.pointAt(orders.current.point, orders.current.avoid);
    const caption = new Caption(bubbleRef.current!, hintRef.current!);
    rigRef.current = rig;
    captionRef.current = caption;
    const sp = speech.current;

    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const calm = () => {
      rig.reduced = motion.matches;
    };
    calm();
    motion.addEventListener('change', calm);
    const resize = () => {
      rig.viewport(window.innerWidth, window.innerHeight);
      caption.setHint(hintRef.current!.textContent !== '');
    };
    const pointer = (e: PointerEvent) => rig.pointer(e.clientX, e.clientY);
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', pointer, { passive: true });

    // a hidden tab gets no frames, and the step is capped, so nothing piles up while away
    let last = now();
    let frame = requestAnimationFrame(function draw() {
      const t = now();
      const dt = Math.min(0.05, t - last);
      last = t;
      rig.level = voice.level();
      rig.update(dt);
      caption.frame(dt, rig, window.innerWidth, window.innerHeight);
      frame = requestAnimationFrame(draw);
    });
    rig.update(0);

    return () => {
      cancelAnimationFrame(frame);
      motion.removeEventListener('change', calm);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', pointer);
      // let go of anything still waiting on her
      sp.turn++;
      voice.stop();
      sp.live?.stop();
      clearTimeout(sp.timer);
      sp.wake?.();
      sp.settle?.();
      sp.settle = sp.wake = sp.live = null;
      rig.dispose();
      caption.clear();
      rigRef.current = captionRef.current = null;
    };
  }, [voice, firstZone]);

  // the parent moved or resized her zone: stay inside it, no drama
  const { x, y, w, h } = zone;
  useEffect(() => {
    orders.current.zone = { x, y, w, h };
    void rigRef.current?.zone(orders.current.zone, 'quiet');
  }, [x, y, w, h]);

  useEffect(() => {
    captionRef.current?.setHint(Boolean(hint));
  }, [hint]);

  useImperativeHandle(ref, () => {
    const sp = speech.current;

    /** end the line being said, if any: its promise resolves now */
    function hush() {
      sp.turn++;
      voice.stop();
      sp.live?.stop();
      sp.live = null;
      clearTimeout(sp.timer);
      sp.wake?.();
      sp.wake = null;
      const rig = rigRef.current;
      if (rig) rig.speaking = rig.miming = false;
      const settle = sp.settle;
      sp.settle = null;
      settle?.();
    }

    const wait = (seconds: number) =>
      new Promise<void>((resolve) => {
        sp.wake = resolve;
        sp.timer = setTimeout(resolve, seconds * 1000);
      });

    async function say(text: string, tone: 'worry' | undefined, mine: number) {
      const rig = rigRef.current!;
      const caption = captionRef.current!;
      const live = () => sp.turn === mine && rigRef.current === rig;
      const seconds = readingTime(text) / 1000;
      /** no recorded voice: run the caption and the mouth off the wall clock at reading pace */
      const mouthed = () => {
        const from = now();
        rig.miming = true;
        caption.start(seconds, () => now() - from);
      };
      caption.begin(text, tone);
      rig.attention();

      let said = false;
      if (!sp.muted) {
        try {
          said = await voice.speak(text, (length) => {
            if (!live()) return;
            rig.speaking = true;
            caption.start(length, voice.elapsed);
          });
        } catch (err) {
          if (!live()) return;
          // the browser wants a click before any sound: mouth the line. Anything else: try the stand-in voice.
          if (!(err instanceof Error && err.name === 'AudioBlockedError')) {
            sp.backup ??= createSpeaker().catch(() => silentSpeaker());
            const speaker = await sp.backup;
            if (!live()) return;
            if (speaker.engine !== 'none' && !sp.muted) {
              sp.live = speaker;
              mouthed();
              // some browsers never say when their own voice has finished (or never start)
              await Promise.race([speaker.speak(text), wait(seconds * 1.5 + 2.5)]);
              said = true;
            }
          }
        }
        if (!live()) return;
      }
      if (!said) {
        mouthed();
        await wait(seconds);
        if (!live()) return;
      }

      rig.speaking = rig.miming = false;
      sp.live = null;
      caption.end();
      if (tone !== 'worry') rig.cheerUp();
      const settle = sp.settle;
      sp.settle = null;
      settle?.();
    }

    const handle: MelissaHandle = {
      speak(text, opts) {
        hush();
        const line = text.trim();
        if (!rigRef.current || !captionRef.current || !line) return Promise.resolve();
        const mine = ++sp.turn;
        return new Promise<void>((resolve) => {
          sp.settle = resolve;
          void say(line, opts?.tone, mine);
        });
      },
      prefetch(text) {
        // nothing to fetch for a line that will only be mouthed
        if (!sp.muted && text.trim()) voice.prefetch(text.trim());
      },
      stop() {
        hush();
        captionRef.current?.clear();
      },
      setMuted(muted) {
        sp.muted = muted;
        // a line already playing carries on in silence, mouth and caption still in time
        voice.setMuted(muted);
        if (muted) sp.live?.stop();
      },
      setZone(next, opts) {
        orders.current.zone = { x: next.x, y: next.y, w: next.w, h: next.h };
        return rigRef.current?.zone(next, opts?.hop ? 'leap' : 'walk') ?? Promise.resolve();
      },
      goTo: (gx, gy) => rigRef.current?.goTo(gx, gy) ?? Promise.resolve(),
      pointAt(target, opts) {
        orders.current.point = target;
        orders.current.avoid = target ? (opts?.avoid ?? null) : null;
        rigRef.current?.pointAt(target, orders.current.avoid);
      },
      perform: (move, ms) => rigRef.current?.perform(move, ms) ?? Promise.resolve(),
      tow: (from, to, onMove) => rigRef.current?.tow(from, to, onMove) ?? Promise.resolve(),
      setIdle(on) {
        orders.current.idle = on;
        rigRef.current?.setIdle(on);
      },
    };
    return handle;
  }, [voice]);

  function tap() {
    rigRef.current?.cheerUp();
    onTap?.();
  }
  function key(e: KeyboardEvent) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    tap();
  }

  return (
    <>
      <svg ref={layerRef} className={`pointer-events-none fixed inset-0 z-[60] h-full w-full ${className ?? ''}`}>
        {/* the step she hops onto for a step-up, shown only then */}
        <g data-av="step" style={{ display: 'none' }}>
          <rect x={-52} y={-30} width={104} height={32} rx={6} className="fill-frost/30 stroke-tide/60" strokeWidth={2} strokeDasharray="7 5" />
        </g>
        <g data-av="root">
          {/* a mid grey, so it darkens the light page and still shows, faintly lighter, on the dark 3D view */}
          <ellipse data-av="shadow" cx={0} cy={92} rx={66} ry={7} fill="#6b7385" opacity={0.26} />
          <g data-av="air">
            <g
              data-av="spin"
              {...(onTap
                ? { role: 'button', tabIndex: 0, 'aria-label': 'Melissa, your coach', onClick: tap, onKeyDown: key, style: { pointerEvents: 'auto', cursor: 'pointer' } }
                : { 'aria-hidden': true })}
              className="outline-offset-8 outline-tide focus-visible:outline-2"
            >
              <g data-av="tilt">
                <g data-av="upper">
                  {/* easier to tap than a thin pylon */}
                  <rect x={-24} y={0} width={48} height={70} fill="transparent" />
                  <rect data-av="pylon" x={-7} y={6} width={14} height={66} className="fill-[#81a1c1]" />
                  <g data-av="top">
                    <rect x={-17} y={-4} width={34} height={12} rx={4} className="fill-ink" stroke="white" strokeOpacity={0.22} strokeWidth={1} />
                    <g data-av="squash">
                      <path d={SOCKET} className="fill-tide" />
                      <path d="M-48 -100 C-48 -70 -42 -46 -32 -26" fill="none" stroke="white" strokeOpacity={0.5} strokeWidth={6} strokeLinecap="round" />
                      <g data-av="face">
                        <Eye x={-18.6} y={-73.8} />
                        <Eye x={20.6} y={-75.8} />
                        <path data-av="smile" d="M-6 -53.8 Q1 -46.8 8 -53.8" fill="none" className="stroke-canvas" strokeWidth={3.5} strokeLinecap="round" />
                        <ellipse data-av="open" cx={1} cy={-50.8} rx={5.6} ry={5} className="fill-canvas" style={{ display: 'none' }} />
                      </g>
                    </g>
                  </g>
                </g>
                {/* the red trainer, its own part so the heel can lift */}
                <g data-av="shoe">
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
                </g>
              </g>
              <Hand side="l" />
              <Hand side="r" />
            </g>
          </g>
        </g>
      </svg>

      <div
        ref={bubbleRef}
        data-tone=""
        className="group pointer-events-none fixed top-0 left-0 z-[61] rounded-2xl border border-panel-edge bg-white px-4 py-2.5 opacity-0 shadow-lg shadow-ink/20 transition-opacity duration-300 data-[tone=worry]:border-amber-400 data-[tone=worry]:bg-amber-50"
      >
        <div data-cap="clip" className="relative overflow-hidden">
          <p
            data-cap="text"
            aria-live="polite"
            className="relative w-max max-w-[min(19rem,calc(100vw-3.5rem))] text-[17px] leading-[1.4] font-medium text-ink transition-transform duration-300 group-data-[tone=worry]:text-amber-950"
          />
          <span data-cap="dots" className="absolute top-0 left-0 animate-pulse text-[17px] leading-[1.4] font-bold tracking-widest text-ink-soft opacity-0">
            …
          </span>
        </div>
        <span
          data-cap="tail"
          className="absolute -bottom-[7px] left-0 size-3 rounded-[2px] border-r border-b border-panel-edge bg-white group-data-[tone=worry]:border-amber-400 group-data-[tone=worry]:bg-amber-50"
        />
      </div>
      <div
        ref={hintRef}
        className="pointer-events-none fixed top-0 left-0 z-[61] w-max max-w-[min(16rem,calc(100vw-1rem))] rounded-full border border-panel-edge/80 bg-white/85 px-3.5 py-1.5 text-center text-sm text-ink-soft opacity-0 shadow-sm transition-opacity duration-500"
      >
        {hint}
      </div>
    </>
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
      <rect data-av={`finger-${side}`} x={2} y={-5} width={29} height={10} rx={5} />
      <circle r={13} />
    </g>
  );
}
