import { useEffect, useMemo, useRef, useState } from 'react';
import SimStage, { type SimStageHandle } from '@/live/SimStage';
import type { BodyPart, DebriefSide } from '@/live/types';
import type { ProstheticLevel } from '@/components/bodyRig';
import type { Lm } from '@/pose/cleanup';
import { makeDemoRecording } from '@/pose/demoGait';
import type { Recording, Side } from '@/pose/landmarks';
import { LivePoseFeed } from '@/pose/liveLift';

/**
 * Dev playground (/dev/sim): the 3D body on its own, with a synthetic walker (src/pose/demoGait)
 * standing in for the cameras and the recording. Every button has a URL parameter, so a state
 * can be opened (and screenshotted) directly:
 *
 *   ?mode=live|replay            ?pros=right|left|none      ?level=above|below
 *   ?size=large|strip|full|tall|thin  the stage's box (the toggle animates between them); ?shift=1 slides it aside
 *   ?view=side:left              angle | side | front, and the leg it is about
 *   ?flare=knee:left:2           part : side (left | right | mid) : level (1 orange, 2 red)
 *   ?dot=knee:left               a DOM dot kept on project(part, side)
 *   ?range=3.2-4.4@0.5           loop a stretch at a speed        ?t=3.6   freeze at a time
 *   ?trails=0   ?cams=1          no toe trails; a side camera only for the live feed
 *   ?grab=pan:260:-40 | zoom:900 | orbit:200:0   pull the view with a synthetic drag / wheel and hold it
 */

const PARTS: BodyPart[] = ['hip', 'knee', 'ankle', 'foot', 'socket', 'trunk'];
const VIEWS = ['angle', 'side', 'front'] as const;
type View = (typeof VIEWS)[number];
type Size = 'large' | 'strip' | 'full' | 'tall' | 'thin';
/** strip and full are what /live uses: a wide strip under the cameras, then the whole window */
const SIZES: Record<Size, string> = {
  large: 'h-[min(78vh,760px)] w-full',
  strip: 'h-[370px] w-[1150px]',
  full: 'h-[calc(100vh-24px)] w-[calc(100vw-24px)]',
  tall: 'h-[min(78vh,760px)] w-[340px]',
  thin: 'h-[150px] w-full',
};
const WALK_SECONDS = 19;
const TURN_EVERY = 6.2;

const sideOf = (s: string | undefined): DebriefSide | null => (s === 'left' || s === 'right' ? s : null);

/** the demo walker as a camera would see it: the side camera looks along z, the front one along -x */
function demoFeedFrames(prosthetic: Side | null) {
  const rec = makeDemoRecording({ seconds: WALK_SECONDS, fps: 30, prostheticSide: prosthetic ?? undefined, turnEvery: TURN_EVERY });
  return rec.frames.map((f) => {
    // they walk back and forth across the side camera's picture
    const lap = (f.t % (2 * TURN_EVERY)) / TURN_EVERY;
    const across = 0.5 + 0.22 * (lap < 1 ? lap * 2 - 1 : 3 - lap * 2);
    const side: Lm[] = f.world.map((p) => ({ x: across + p[0] * 0.42, y: 0.5 + p[1] * 0.42, z: 0, visibility: p[3] }));
    const front: Lm[] = f.world.map((p) => ({ x: 0.5 + p[2] * 0.42, y: 0.5 + p[1] * 0.42, z: 0, visibility: p[3] }));
    return { side, front };
  });
}

export default function SimPlayground() {
  const q = useMemo(() => new URLSearchParams(window.location.search), []);
  const sim = useRef<SimStageHandle>(null);
  const stage = useRef<HTMLDivElement>(null);
  const dotEl = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<'live' | 'replay'>(q.get('mode') === 'live' ? 'live' : 'replay');
  const [pros, setPros] = useState<Side | null>(q.get('pros') === 'none' ? null : q.get('pros') === 'left' ? 'left' : 'right');
  const [level, setLevel] = useState<ProstheticLevel>(q.get('level') === 'below' ? 'below-knee' : 'above-knee');
  const [size, setSize] = useState<Size>((q.get('size') as Size) in SIZES ? (q.get('size') as Size) : 'large');
  const [trails, setTrails] = useState(q.get('trails') !== '0');
  const [shift, setShift] = useState(q.get('shift') === '1');
  const [flare, setFlare] = useState(() => {
    const [part, side, lvl] = (q.get('flare') ?? '').split(':');
    return PARTS.includes(part as BodyPart) ? { part: part as BodyPart, side: sideOf(side), level: (lvl === '1' ? 1 : 2) as 1 | 2 } : null;
  });
  const [view, setView] = useState<{ view: View; side: DebriefSide | null; }>(() => {
    const [v, side] = (q.get('view') ?? 'angle').split(':');
    return { view: VIEWS.includes(v as View) ? (v as View) : 'angle', side: sideOf(side) };
  });
  const [dot, setDot] = useState<{ part: BodyPart; side: DebriefSide | null; } | null>(() => {
    const [part, side] = (q.get('dot') ?? '').split(':');
    return PARTS.includes(part as BodyPart) ? { part: part as BodyPart, side: sideOf(side) } : null;
  });
  const [readout, setReadout] = useState('');

  const recording: Recording = useMemo(
    () => makeDemoRecording({ seconds: WALK_SECONDS, prostheticSide: pros ?? undefined, turnEvery: TURN_EVERY, giveWayAt: pros ? [3.05] : [] }),
    [pros],
  );

  // the "cameras": push the demo walker's 2-D poses at 30 Hz
  const [feed] = useState(() => new LivePoseFeed());
  const oneCam = q.get('cams') === '1';
  useEffect(() => {
    const frames = demoFeedFrames(pros);
    const t0 = performance.now();
    const id = setInterval(() => {
      const t = (performance.now() - t0) / 1000;
      const f = frames[Math.floor(t * 30) % frames.length];
      if (!oneCam) feed.push('front', f.front, 1, t);
      feed.push('side', f.side, 1, t);
    }, 33);
    return () => {
      clearInterval(id);
      feed.clear();
    };
  }, [feed, pros, oneCam]);

  // window.sim: the handle, for poking at from the console (and from headless test scripts)
  useEffect(() => {
    const w = window as unknown as { sim?: SimStageHandle | null; };
    w.sim = sim.current;
    return () => {
      w.sim = null;
    };
  }, []);

  // the buttons' state → the handle (also how the URL parameters get applied)
  useEffect(() => sim.current?.setFlare(flare), [flare]);
  useEffect(() => sim.current?.setView(view.view, view.side), [view]);
  useEffect(() => {
    const s = sim.current;
    if (!s || mode !== 'replay') return;
    const range = q.get('range')?.match(/^([\d.]+)-([\d.]+)(?:@([\d.]+))?$/);
    if (range) s.play([Number(range[1]), Number(range[2])], range[3] ? Number(range[3]) : undefined);
    if (q.get('t')) s.pause(Number(q.get('t')));
  }, [q, mode, recording]);

  // ?grab=…: pull the view with synthetic pointer / wheel events and hold it there (for stills of the rubber band)
  useEffect(() => {
    const [kind, a, b] = (q.get('grab') ?? '').split(':');
    if (!kind) return;
    const id = setTimeout(() => {
      const el = stage.current?.querySelector('canvas');
      if (!el) return;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (kind === 'zoom') {
        for (let i = 0; i < 12; i++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: Number(a) / 12, bubbles: true, cancelable: true }));
        // keep the wheel "turning" so it does not let go
        if (b === 'hold') setInterval(() => el.dispatchEvent(new WheelEvent('wheel', { deltaY: 0.001, bubbles: true, cancelable: true })), 60);
        return;
      }
      const init = { pointerId: 7, pointerType: 'mouse', bubbles: true, button: kind === 'pan' ? 2 : 0, buttons: 1 };
      el.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: x, clientY: y }));
      for (let i = 1; i <= 10; i++) el.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: x + (Number(a) * i) / 10, clientY: y + (Number(b) * i) / 10 }));
      if (q.get('release')) setTimeout(() => el.dispatchEvent(new PointerEvent('pointerup', { ...init, clientX: x + Number(a), clientY: y + Number(b) })), Number(q.get('release')));
    }, 1200);
    return () => clearTimeout(id);
  }, [q]);

  // the dot follows project() every frame; the read-out is refreshed a few times a second
  useEffect(() => {
    let raf = 0;
    let last = 0;
    let frames = 0;
    let drawn = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      frames++;
      const s = sim.current;
      const el = dotEl.current;
      const p = dot && s ? s.project(dot.part, dot.side) : null;
      if (el) {
        el.style.opacity = p ? '1' : '0';
        if (p) el.style.transform = `translate(${p.x}px, ${p.y}px)`;
      }
      if (s && now - last > 500) {
        const st = s.stats();
        const fps = ((st.frames - drawn) * 1000) / (now - last);
        setReadout(
          `t ${s.time().toFixed(2)} s ${s.playing() ? '▶' : '⏸'} · cam ${s.camera().azimuth.toFixed(0)}° ${s.camera().distance.toFixed(2)} m · drawn ${fps.toFixed(0)}/s of ${((frames * 1000) / (now - last)).toFixed(0)} · update ${st.update.toFixed(2)} ms · draw ${st.render.toFixed(2)} ms${p ? ` · dot ${p.x.toFixed(0)}, ${p.y.toFixed(0)}` : ''}`,
        );
        drawn = st.frames;
        frames = 0;
        last = now;
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [dot]);

  const btn = (on: boolean) =>
    `rounded-lg border px-2.5 py-1 text-xs transition ${on ? 'border-tide bg-tide text-white' : 'border-panel-edge bg-white/60 text-ink-soft hover:bg-white'}`;
  const group = 'flex flex-wrap items-center gap-1.5';
  const label = 'mr-1 text-[11px] font-semibold tracking-wide text-ink-soft uppercase';

  return (
    <div className="flex min-h-full flex-col gap-3 p-4">
      <div className={`relative z-10 flex flex-wrap items-center gap-x-5 gap-y-2 ${size === 'full' && q.get('ui') !== '1' ? 'hidden' : ''}`}>
        <div className={group}>
          <span className={label}>Mode</span>
          {(['live', 'replay'] as const).map((m) => (
            <button key={m} className={btn(mode === m)} onClick={() => setMode(m)}>
              {m}
            </button>
          ))}
        </div>
        <div className={group}>
          <span className={label}>Replay</span>
          <button className={btn(false)} onClick={() => sim.current?.play(null, 1)}>
            walk 1×
          </button>
          <button className={btn(false)} onClick={() => sim.current?.play([2.6, 4.2], 0.5)}>
            2.6–4.2 s ½×
          </button>
          <button className={btn(false)} onClick={() => sim.current?.play([8, 9.5], 0.25)}>
            8–9.5 s ¼×
          </button>
          <button className={btn(false)} onClick={() => sim.current?.pause()}>
            pause
          </button>
          <button className={btn(false)} onClick={() => sim.current?.pause(3.05)}>
            pause at 3.05
          </button>
          <button className={btn(false)} onClick={() => sim.current?.resume()}>
            resume
          </button>
        </div>
        <div className={group}>
          <span className={label}>View</span>
          {VIEWS.flatMap((v) =>
            ([null, 'left', 'right'] as const).map((s) => (
              <button key={`${v}${s}`} className={btn(view.view === v && view.side === s)} onClick={() => setView({ view: v, side: s })}>
                {v}
                {s ? ` ${s[0].toUpperCase()}` : ''}
              </button>
            )),
          )}
        </div>
        <div className={group}>
          <span className={label}>Size</span>
          {(Object.keys(SIZES) as Size[]).map((s) => (
            <button key={s} className={btn(size === s)} onClick={() => setSize(s)}>
              {s}
            </button>
          ))}
        </div>
        <div className={group}>
          <span className={label}>Prosthesis</span>
          {([null, 'left', 'right'] as const).map((s) => (
            <button key={String(s)} className={btn(pros === s)} onClick={() => setPros(s)}>
              {s ?? 'none'}
            </button>
          ))}
          {(['above-knee', 'below-knee'] as const).map((l) => (
            <button key={l} className={btn(level === l)} onClick={() => setLevel(l)}>
              {l}
            </button>
          ))}
          <button className={btn(trails)} onClick={() => setTrails((v) => !v)}>
            trails
          </button>
        </div>
        <div className={group}>
          <span className={label}>Box</span>
          <button className={btn(shift)} onClick={() => setShift((v) => !v)}>
            slide aside
          </button>
        </div>
      </div>
      <div className={`relative z-10 flex flex-wrap items-center gap-x-5 gap-y-2 ${size === 'full' && q.get('ui') !== '1' ? 'hidden' : ''}`}>
        <div className={group}>
          <span className={label}>Flare</span>
          <button className={btn(!flare)} onClick={() => setFlare(null)}>
            none
          </button>
          {PARTS.map((part) => (
            <button key={part} className={btn(flare?.part === part)} onClick={() => setFlare((f) => ({ part, side: f?.side ?? null, level: f?.level ?? 2 }))}>
              {part}
            </button>
          ))}
          <span className="mx-1 text-ink-soft/40">·</span>
          {([null, 'left', 'right'] as const).map((s) => (
            <button key={String(s)} className={btn(!!flare && flare.side === s)} onClick={() => setFlare((f) => (f ? { ...f, side: s } : f))}>
              {s ?? 'mid'}
            </button>
          ))}
          <span className="mx-1 text-ink-soft/40">·</span>
          {([1, 2] as const).map((l) => (
            <button key={l} className={btn(flare?.level === l)} onClick={() => setFlare((f) => (f ? { ...f, level: l } : f))}>
              {l === 1 ? 'orange' : 'red'}
            </button>
          ))}
        </div>
        <div className={group}>
          <span className={label}>Dot</span>
          <button className={btn(!dot)} onClick={() => setDot(null)}>
            off
          </button>
          {PARTS.map((part) => (
            <button key={part} className={btn(dot?.part === part)} onClick={() => setDot((d) => ({ part, side: d?.side ?? null }))}>
              {part}
            </button>
          ))}
          <span className="mx-1 text-ink-soft/40">·</span>
          {([null, 'left', 'right'] as const).map((s) => (
            <button key={String(s)} className={btn(!!dot && dot.side === s)} onClick={() => setDot((d) => (d ? { ...d, side: s } : d))}>
              {s ?? 'mid'}
            </button>
          ))}
        </div>
        <span className="font-mono text-[11px] text-ink-soft tabular-nums">{readout}</span>
      </div>

      {/* the stage's box: changing size animates, as the page does when the cameras fold away; "slide aside" moves it
          without resizing it (an ancestor's transform), which project() must follow too */}
      <div className={`transition-transform duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${shift ? 'translate-x-40 translate-y-10' : ''}`}>
        <div
          ref={stage}
          className={`mx-auto max-w-full transition-[width,height] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${SIZES[size]} ${size === 'full' ? 'fixed top-3 left-3 z-0' : ''}`}
        >
          <SimStage ref={sim} mode={mode} feed={feed} recording={recording} prosthetic={pros} level={level} trails={trails} />
        </div>
      </div>

      {/* where project() says the part is: should sit on the joint */}
      <div ref={dotEl} className="pointer-events-none fixed top-0 left-0 z-10 opacity-0" aria-hidden>
        <div className="-mt-[7px] -ml-[7px] h-[14px] w-[14px] rounded-full border-2 border-white bg-fuchsia-500 shadow-[0_0_0_1px_rgba(0,0,0,0.5)]" />
      </div>
    </div>
  );
}
