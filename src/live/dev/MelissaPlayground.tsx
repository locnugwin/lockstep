import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { CHARACTERS, chooseCharacter, useCharacter } from '@/avatar/characters';
import { Melissa } from '@/live/Melissa';
import type { MelissaHandle, MelissaMove, PagePoint, PageRect } from '@/live/types';

/**
 * Dev playground (/dev/melissa): Melissa on her own, with a stand-in page around her: a light
 * zone on the left, a dark panel for the 3D view with a dot to point at, and a card to tow in.
 *
 * Everything can also be driven from the URL, so a headless screenshot can catch a state:
 *   ?avatar=dog          which avatar (an id from src/avatar/characters; it is remembered, as in the developer settings)
 *   ?do=squat            any move, one of the avatar's own (gasp, wag ...), or point | unpoint | tow | bars (&ms=) | hop | walk | home | goto (&to=x,y) | wait; several with commas, run in turn
 *   ?say=Hello+there     a line to speak (&tone=worry, &mute=1)
 *   ?at=500              ms to wait before starting (default 500)
 *   ?idle=0              no idling, so poses are repeatable
 *   ?zone=sim            start in the dark panel (&w=450 sets the width of the left zone in px)
 *   ?dot=0.5,0.4         where the dot is in the panel (fractions), &orbit=1 to keep it circling
 *   ?avoid=1             the dot sits on a stand-in for the replayed legs that she must not stand on
 *                        (&box=280,420,0.5,0.3: its size in px, and where in it the dot is)
 *   ?hint=Tap+Melissa    the quiet prompt above her head
 *   ?do=stomp            she jumps on the test block (&block=x,y puts its bottom centre there, in page px; &bounces=3)
 */

const MOVES: MelissaMove[] = ['squat', 'balance', 'heel-raise', 'side-step', 'march', 'weight-shift', 'stretch', 'step-up', 'cheer', 'wave', 'nod', 'think', 'peek'];
const LINES = [
  "Hi, I'm Melissa, your Lockstep coach. We'll take this one step at a time, together.",
  'Lovely steady rhythm there. Your hips stayed level, and that knee is tracking much better than last week.',
  'Watch this bit: the prosthetic side lands a little short, so the next step has to hurry to catch up.',
];
const CARD_W = 320;

const rectOf = (el: HTMLElement | null): PageRect => {
  const r = el?.getBoundingClientRect();
  return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : { x: 0, y: 0, w: 480, h: 800 };
};

export default function MelissaPlayground() {
  const [params] = useState(() => new URLSearchParams(location.search));
  const [asked] = useState(() => {
    const id = params.get('avatar');
    if (id) chooseCharacter(id);
    return id;
  });
  void asked;
  const character = useCharacter();
  const melissa = useRef<MelissaHandle>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  const simRef = useRef<HTMLDivElement>(null);
  const dotRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const blockRef = useRef<HTMLDivElement>(null);
  const debugRef = useRef<HTMLLIElement>(null);
  // the dot, as fractions of the dark panel; read every frame while she points at it
  const dot = useRef({ fx: 0.45, fy: 0.42, orbit: params.get('orbit') === '1', drag: false });
  const [where, setWhere] = useState<'left' | 'sim'>(params.get('zone') === 'sim' ? 'sim' : 'left');
  const [zone, setZone] = useState<PageRect | null>(null);
  const [text, setText] = useState(LINES[0]);
  const [worry, setWorry] = useState(params.get('tone') === 'worry');
  const [muted, setMuted] = useState(params.get('mute') === '1');
  const [idle, setIdle] = useState(params.get('idle') !== '0');
  const [pointing, setPointing] = useState(false);
  const [orbit, setOrbit] = useState(dot.current.orbit);
  const [avoid, setAvoid] = useState(params.get('avoid') === '1');
  const [log, setLog] = useState<string[]>([]);
  const [taps, setTaps] = useState(0);
  // where the block to stomp on stands: its bottom centre, in page px
  const [blockAt] = useState(() => {
    const [bx, by] = (params.get('block') ?? '').split(',').map(Number);
    return Number.isFinite(bx) && Number.isFinite(by) ? [bx, by] : [230, 460];
  });

  const note = (line: string) => setLog((l) => [...l.slice(-5), line]);
  /** run something on her and note how long its promise took */
  const timed = async (name: string, run: () => Promise<void>) => {
    const t0 = performance.now();
    await run();
    note(`${name}: ${((performance.now() - t0) / 1000).toFixed(2)} s`);
  };

  // her zone follows the layout
  useLayoutEffect(() => {
    const measure = () => setZone(rectOf(where === 'sim' ? simRef.current : leftRef.current));
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [where]);

  // the dot: placed by fractions, circling when asked
  useEffect(() => {
    const [fx, fy] = (params.get('dot') ?? '').split(',').map(Number);
    if (Number.isFinite(fx) && Number.isFinite(fy)) Object.assign(dot.current, { fx, fy });
    const given = (params.get('box') ?? '').split(',').map(Number);
    const boxSize = [280, 420, 0.5, 0.3].map((usual, i) => (Number.isFinite(given[i]) && params.get('box') ? given[i] : usual));
    let frames = 0;
    let frame = requestAnimationFrame(function draw(ms) {
      const d = dot.current;
      const sim = simRef.current;
      const el = dotRef.current;
      if (sim && el) {
        const ox = d.orbit && !d.drag ? Math.cos(ms / 900) * 0.16 : 0;
        const oy = d.orbit && !d.drag ? Math.sin(ms / 900) * 0.2 : 0;
        el.style.left = `${(d.fx + ox) * 100}%`;
        el.style.top = `${(d.fy + oy) * 100}%`;
        // the stand-in legs go wherever the dot goes
        const box = boxRef.current;
        if (box) {
          const [bw, bh, bx, by] = boxSize;
          box.style.width = `${bw}px`;
          box.style.height = `${bh}px`;
          box.style.left = `${(d.fx + ox) * sim.clientWidth - bw * bx}px`;
          box.style.top = `${(d.fy + oy) * sim.clientHeight - bh * by}px`;
        }
      }
      if (debugRef.current) debugRef.current.textContent = `frame ${++frames} at ${Math.round(ms)} ms, window ${window.innerWidth}x${window.innerHeight}`;
      frame = requestAnimationFrame(draw);
    });
    return () => cancelAnimationFrame(frame);
  }, [params]);

  const dotPoint = (): PagePoint | null => {
    const r = dotRef.current?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  };
  const dragDot = (e: PointerEvent<HTMLDivElement>) => {
    if (!dot.current.drag) return;
    const r = simRef.current!.getBoundingClientRect();
    dot.current.fx = (e.clientX - r.left) / r.width;
    dot.current.fy = (e.clientY - r.top) / r.height;
  };

  const boxRect = (): PageRect | null => {
    const r = boxRef.current?.getBoundingClientRect();
    return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  };
  const point = (on: boolean, off = avoid) => {
    setPointing(on);
    melissa.current?.pointAt(on ? dotPoint : null, off ? { avoid: boxRect } : undefined);
  };
  const hop = (to: 'left' | 'sim', leap: boolean) => {
    setWhere(to);
    return timed(leap ? 'leap' : 'walk', () => melissa.current!.setZone(rectOf(to === 'sim' ? simRef.current : leftRef.current), { hop: leap }));
  };
  const placeCard = (hand: PagePoint) => {
    if (cardRef.current) cardRef.current.style.transform = `translateX(${hand.x - 8}px)`;
  };
  const tow = () => {
    const y = window.innerHeight * 0.52;
    const from = { x: window.innerWidth - 6, y };
    placeCard(from);
    return timed('tow', () => melissa.current!.tow(from, { x: window.innerWidth - CARD_W - 16, y }, placeCard));
  };
  /** the gag for the home page: she jumps on the block, which squashes a bit more at each landing and springs back after */
  const stomp = () => {
    const block = blockRef.current!;
    const lands: { n: number; ms: number; gap: number }[] = [];
    (window as unknown as { lands?: typeof lands }).lands = lands;
    const t0 = performance.now();
    const box = () => {
      const r = block.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    };
    block.style.transition = 'transform 110ms cubic-bezier(0.2, 0.9, 0.3, 1)';
    return timed('stomp', () =>
      melissa.current!.stomp(
        box,
        (n) => {
          // for checking: when it landed, and how far her foot was from the top of the block at that moment
          const entry = { n, ms: Math.round(performance.now() - t0), gap: NaN };
          lands.push(entry);
          const top = box().y;
          requestAnimationFrame(() => {
            // as drawn on the landing frame: her foot line, less any height she still has
            const num = (name: string, re: RegExp) => Number(document.querySelector(`[data-av="${name}"]`)?.getAttribute('transform')?.match(re)?.[1]);
            entry.gap = Math.round((num('root', /translate\([-\d.e]+ ([-\d.e]+)/) + num('air', /translate\(0 ([-\d.e]+)/) - top) * 10) / 10;
          });
          block.style.transform = `scaleY(${[0.75, 0.5, 0.12][n - 1] ?? 0.12})`;
        },
        params.get('bounces') ? { bounces: Number(params.get('bounces')) } : undefined,
      ),
    ).then(() => {
      block.style.transition = 'transform 520ms cubic-bezier(0.3, 1.9, 0.4, 0.9)';
      block.style.transform = '';
    });
  };
  const say = (line: string) => timed('speak', () => melissa.current!.speak(line, worry ? { tone: 'worry' } : undefined));

  const act = (name: string): Promise<void> => {
    const m = melissa.current!;
    if (name === 'point') return Promise.resolve(point(true));
    if (name === 'unpoint') return Promise.resolve(point(false));
    if (name === 'tow') return tow();
    if (name === 'stomp') return stomp();
    if (name === 'bars') return timed('walkBars', () => m.walkBars(params.get('ms') ? { ms: Number(params.get('ms')) } : undefined));
    if (name === 'hop') return hop('sim', true);
    if (name === 'walk') return hop('sim', false);
    if (name === 'home') return hop('left', true);
    if (name === 'goto') {
      const [gx, gy] = (params.get('to') ?? '60,560').split(',').map(Number);
      return timed('goTo', () => m.goTo(gx, gy));
    }
    if (name === 'wait') return new Promise((resolve) => setTimeout(resolve, 1000));
    if (MOVES.includes(name as MelissaMove) || name === 'bounce' || character.moves.some((own) => own.id === name)) return timed(name, () => m.perform(name));
    return Promise.resolve();
  };
  const actRef = useRef(act);
  const sayRef = useRef(say);
  useEffect(() => {
    actRef.current = act;
    sayRef.current = say;
  });

  // the URL's script, once she is on the page
  const ready = zone !== null;
  useEffect(() => {
    if (!ready) return;
    const m = melissa.current!;
    // for poking at her from the console (and from scripted checks)
    (window as unknown as { melissa?: MelissaHandle }).melissa = m;
    m.setMuted(params.get('mute') === '1');
    m.setIdle(params.get('idle') !== '0');
    const todo = (params.get('do') ?? '').split(',').filter(Boolean);
    const line = params.get('say');
    if (!todo.length && !line) return;
    let live = true;
    const timer = setTimeout(async () => {
      if (line) void sayRef.current(line);
      for (const name of todo) {
        if (!live) return;
        await actRef.current(name);
      }
    }, Number(params.get('at') ?? 500));
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ready, params]);

  const button = 'rounded-md border border-panel-edge bg-white px-2 py-1 text-xs font-medium text-ink hover:bg-tide-soft';
  const on = 'rounded-md border border-tide bg-tide px-2 py-1 text-xs font-medium text-white';

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-canvas text-ink">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-panel-edge bg-panel px-3 py-2">
        <select value={character.id} onChange={(e) => chooseCharacter(e.target.value)} className={button} aria-label="Avatar">
          {CHARACTERS.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        {MOVES.map((move) => (
          <button key={move} type="button" className={button} onClick={() => void act(move)}>
            {move}
          </button>
        ))}
        {character.moves.map((move) => (
          <button key={move.id} type="button" className={on} onClick={() => void act(move.id)}>
            {move.label}
          </button>
        ))}
        <span className="mx-1 h-5 w-px bg-panel-edge" />
        <button type="button" className={pointing ? on : button} onClick={() => point(!pointing)}>
          point at dot
        </button>
        <button
          type="button"
          className={orbit ? on : button}
          onClick={() => {
            dot.current.orbit = !orbit;
            setOrbit(!orbit);
          }}
        >
          dot orbits
        </button>
        <button
          type="button"
          className={avoid ? on : button}
          onClick={() => {
            setAvoid(!avoid);
            if (pointing) point(true, !avoid);
          }}
        >
          keep off the legs
        </button>
        <button type="button" className={button} onClick={() => void act('bars')}>
          walk the bars
        </button>
        <button type="button" className={button} onClick={() => void stomp()}>
          stomp
        </button>
        <button type="button" className={button} onClick={() => void tow()}>
          tow card
        </button>
        <button type="button" className={button} onClick={() => placeCard({ x: window.innerWidth + 8, y: 0 })}>
          hide card
        </button>
        <button type="button" className={button} onClick={() => void hop(where === 'sim' ? 'left' : 'sim', true)}>
          leap to {where === 'sim' ? 'left' : 'panel'}
        </button>
        <button type="button" className={button} onClick={() => void hop(where === 'sim' ? 'left' : 'sim', false)}>
          walk to {where === 'sim' ? 'left' : 'panel'}
        </button>
        <button type="button" className={button} onClick={() => void timed('goTo', () => melissa.current!.goTo(Math.random() * window.innerWidth, Math.random() * window.innerHeight))}>
          goTo random
        </button>
        <button
          type="button"
          className={idle ? on : button}
          onClick={() => {
            melissa.current?.setIdle(!idle);
            setIdle(!idle);
          }}
        >
          idle
        </button>
        <span className="mx-1 h-5 w-px bg-panel-edge" />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void say(text)}
          aria-label="Line to speak"
          className="min-w-48 flex-1 rounded-md border border-panel-edge bg-white px-2 py-1 text-xs"
        />
        <button type="button" className={button} onClick={() => void say(text)}>
          speak
        </button>
        <button type="button" className={button} onClick={() => LINES.forEach((line) => melissa.current?.prefetch(line))}>
          prefetch samples
        </button>
        {LINES.map((line, i) => (
          <button key={line} type="button" className={button} onClick={() => void say(line)} title={line}>
            line {i + 1}
          </button>
        ))}
        <button type="button" className={button} onClick={() => melissa.current?.stop()}>
          stop
        </button>
        <button type="button" className={worry ? on : button} onClick={() => setWorry(!worry)}>
          worry tone
        </button>
        <button
          type="button"
          className={muted ? on : button}
          onClick={() => {
            melissa.current?.setMuted(!muted);
            setMuted(!muted);
          }}
        >
          muted
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1">
        <div ref={leftRef} className="relative w-1/3 shrink-0" style={params.get('w') ? { width: Number(params.get('w')) } : undefined}>
          <p className="p-4 text-sm text-ink-soft">
            Her zone (the left third). Taps: {taps}
            <br />
            The buttons under her still work through the layer:{' '}
            <button type="button" className={button} onClick={() => note('clicked through the layer')}>
              click me
            </button>
          </p>
          <ul className="absolute bottom-2 left-3 text-[11px] leading-4 text-ink-soft/80">
            {log.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
            <li>zone {zone ? `${Math.round(zone.x)},${Math.round(zone.y)} ${Math.round(zone.w)}x${Math.round(zone.h)}` : 'not measured'}</li>
            <li ref={debugRef} />
          </ul>
        </div>
        <div
          ref={simRef}
          className="relative min-w-0 flex-1 overflow-hidden rounded-tl-3xl bg-[#1b2230]"
          onPointerMove={dragDot}
          onPointerUp={() => (dot.current.drag = false)}
        >
          <p className="p-4 text-sm text-white/50">The 3D view stands here. Drag the dot.</p>
          {avoid ? (
            <div ref={boxRef} className="pointer-events-none absolute rounded-3xl border border-dashed border-white/25 bg-white/5 text-center text-[11px] leading-6 text-white/40">
              the legs
            </div>
          ) : null}
          <div
            ref={dotRef}
            onPointerDown={(e) => {
              dot.current.drag = true;
              e.currentTarget.parentElement?.setPointerCapture(e.pointerId);
            }}
            className="absolute size-5 -translate-x-1/2 -translate-y-1/2 cursor-grab touch-none rounded-full bg-amber-400 ring-4 ring-amber-400/25"
          />
        </div>
        {/* something to jump on: stands in for a letter of the wordmark on the home page */}
        <div
          ref={blockRef}
          style={{ left: blockAt[0] - 45, top: blockAt[1] - 110, width: 90, height: 110, transformOrigin: 'bottom' }}
          className="pointer-events-none fixed rounded-xl bg-tide/80 text-center text-5xl leading-[110px] font-bold text-white"
        >
          k
        </div>
        {/* the card she tows in from off the right edge */}
        <div
          ref={cardRef}
          style={{ width: CARD_W, transform: 'translateX(100vw)' }}
          className="absolute top-[18%] bottom-[12%] left-0 rounded-2xl border border-panel-edge bg-white p-5 shadow-xl"
        >
          <span className="absolute top-1/2 left-1.5 h-10 w-1.5 -translate-y-1/2 rounded-full bg-panel-edge" />
          <h2 className="text-lg font-semibold">Training plan</h2>
          <p className="mt-2 text-sm text-ink-soft">A card for her to haul in. Its left edge follows her pulling hand.</p>
        </div>
      </div>

      {zone ? <Melissa ref={melissa} zone={zone} onTap={() => setTaps((n) => n + 1)} hint={params.get('hint') ?? (taps ? null : 'Tap Melissa to say hello')} /> : null}
    </div>
  );
}
