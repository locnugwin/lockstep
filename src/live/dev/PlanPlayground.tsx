import { useEffect, useRef } from 'react';
import type { PlanCard } from '@/coach/liveDebriefTypes';
import { PlanPanel } from '@/live/PlanPanel';

/**
 * Dev playground (/dev/plan): the plan panel on a dark stage like the 3D view.
 *
 *   ?set=1|2|3      which sample plan (together they cover all eight demos); default: all three side by side
 *   ?active=1       index of the card Melissa is showing      ?done=0,2   indexes already shown
 *   ?w=380&h=760    one panel at that size (omit h for its natural height)
 *   ?view=sizes     the chosen set at a spread of sizes, from 300 x 520 to a wide, short one
 *   ?phase=0.4      freeze every pictogram (active or not) at that point in its loop (0..1), for stills
 *   ?motion=reduce  pretend prefers-reduced-motion is on
 *   ?all=1          animate every card's pictogram at once (the panel never does this): a stress test
 *   ?overCanvas=1   one panel docked right over a full-window canvas redrawn every frame (WebGL; =2d for a
 *                   2D canvas), like the 3D view it sits on in /live: for measuring what the panel costs;
 *                   &n=3 docks three copies, &n=0 none
 */

const SETS: { title: string; exercises: PlanCard[] }[] = [
  {
    title: "This week's plan",
    exercises: [
      {
        id: 'sit-to-stand',
        name: 'Sit-to-stand squats',
        category: 'strength',
        howTo: 'Feet hip-width apart. Sit back as if into a chair, weight even on both sides, then stand tall.',
        sets: 3,
        reps: 10,
        holdSeconds: null,
        minutes: null,
        daysPerWeek: 5,
        why: 'for that knee wobble',
        change: '+1 set',
        demo: 'squat',
      },
      {
        id: 'single-leg-balance',
        name: 'Single-leg balance on the prosthetic side',
        category: 'balance',
        howTo: 'Next to a counter for support. Stand on the prosthetic side and hold.',
        sets: 3,
        reps: null,
        holdSeconds: 20,
        minutes: null,
        daysPerWeek: 4,
        why: 'to trust the prosthetic side',
        change: null,
        demo: 'balance',
      },
      {
        id: 'marching',
        name: 'Marching on the spot',
        category: 'gait',
        howTo: 'Lift each knee to hip height in a steady left-right rhythm, standing tall.',
        sets: 1,
        reps: null,
        holdSeconds: null,
        minutes: 2,
        daysPerWeek: 7,
        why: 'to clear the foot in swing',
        change: null,
        demo: 'march',
      },
    ],
  },
  {
    title: 'Rotationplasty home program',
    exercises: [
      {
        id: 'band-side-steps',
        name: 'Banded side steps',
        category: 'strength',
        howTo: 'Band above the knees. Small steps sideways, keeping the trunk upright.',
        sets: 3,
        reps: 10,
        holdSeconds: null,
        minutes: null,
        daysPerWeek: 3,
        why: 'for the sideways trunk lean',
        change: null,
        demo: 'side-step',
      },
      {
        id: 'weight-shifts',
        name: 'Weight shifts at the counter',
        category: 'balance',
        howTo: 'Hands on a counter. Shift your weight onto the prosthetic side, hold, and come back to the middle.',
        sets: 1,
        reps: null,
        holdSeconds: null,
        minutes: 5,
        daysPerWeek: 7,
        why: 'to load the prosthetic side',
        change: '+3 min',
        demo: 'weight-shift',
      },
      {
        id: 'knee-range-stretch',
        name: 'Knee range stretch',
        category: 'mobility',
        howTo: 'Gently take the knee to the end of its bend, hold, then to the end of its straightening, hold.',
        sets: 2,
        reps: null,
        holdSeconds: 30,
        minutes: null,
        daysPerWeek: 7,
        why: 'for a fuller knee bend',
        change: null,
        demo: 'stretch',
      },
    ],
  },
  {
    title: 'Two to add this week',
    exercises: [
      {
        id: null,
        name: 'Heel raises',
        category: 'strength',
        howTo: 'Holding a counter, rise onto your toes, pause at the top, and lower slowly.',
        sets: 3,
        reps: 12,
        holdSeconds: null,
        minutes: null,
        daysPerWeek: 5,
        why: 'for a stronger push-off',
        change: null,
        demo: 'heel-raise',
      },
      {
        id: null,
        name: 'Step-ups, prosthetic side leading',
        category: 'gait',
        howTo: 'Prosthetic foot on a low step. Push up until you stand tall on it, then lower back down with control.',
        sets: 2,
        reps: 8,
        holdSeconds: 2,
        minutes: null,
        daysPerWeek: 3,
        why: 'for the knee giving way',
        change: 'new this week',
        demo: 'step-up',
      },
    ],
  },
];

const SIZES: [number, number][] = [
  [300, 520],
  [340, 640],
  [380, 760],
  [420, 900],
  [460, 520],
  [720, 400],
];

/** A full-window canvas that redraws every frame, standing in for the live 3D view. */
function BusyCanvas({ kind }: { kind: 'webgl' | '2d' }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    const gl = kind === 'webgl' ? canvas.getContext('webgl') : null;
    let frame = 0;
    if (gl) {
      // a moving grid floor, drawn in the fragment shader over the whole window
      const compile = (type: number, src: string) => {
        const sh = gl.createShader(type)!;
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        return sh;
      };
      const prog = gl.createProgram()!;
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }'));
      gl.attachShader(
        prog,
        compile(
          gl.FRAGMENT_SHADER,
          `precision mediump float; uniform float t; uniform vec2 r;
           void main() { vec2 uv = gl_FragCoord.xy / r; vec2 g = abs(fract(vec2(uv.x * 24.0 + t * 0.6, uv.y * 15.0 - t * 0.4)) - 0.5);
             float line = smoothstep(0.46, 0.5, max(g.x, g.y)); vec3 base = mix(vec3(0.06, 0.07, 0.09), vec3(0.17, 0.2, 0.26), uv.y + 0.15 * sin(t + uv.x * 6.0));
             gl_FragColor = vec4(base + line * vec3(0.1, 0.2, 0.25), 1.0); }`,
        ),
      );
      gl.linkProgram(prog);
      gl.useProgram(prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'p');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.uniform2f(gl.getUniformLocation(prog, 'r'), canvas.width, canvas.height);
      const time = gl.getUniformLocation(prog, 't');
      const draw = (ms: number) => {
        gl.uniform1f(time, ms / 1000);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
    } else {
      const ctx = canvas.getContext('2d')!;
      const draw = (ms: number) => {
        const { width, height } = canvas;
        ctx.fillStyle = `hsl(${220 + 12 * Math.sin(ms / 900)} 22% 12%)`;
        ctx.fillRect(0, 0, width, height);
        ctx.strokeStyle = 'rgb(136 192 208 / 0.25)';
        ctx.beginPath();
        const shift = (ms / 30) % 60;
        for (let x = -60 + shift; x < width; x += 60) {
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
        }
        for (let y = -60 + shift; y < height; y += 60) {
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
        }
        ctx.stroke();
        frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
    }
    canvas.dataset.kind = gl ? 'webgl' : '2d';
    return () => cancelAnimationFrame(frame);
  }, [kind]);
  return <canvas ref={ref} className="fixed inset-0 h-full w-full" />;
}

const num = (v: string | null) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

export default function PlanPlayground() {
  const q = new URLSearchParams(window.location.search);
  const set = num(q.get('set'));
  const active = num(q.get('active'));
  const done = (q.get('done') ?? '')
    .split(',')
    .map((s) => num(s.trim()))
    .filter((n): n is number => n !== null);
  const w = num(q.get('w'));
  const h = num(q.get('h'));
  const phase = num(q.get('phase'));
  const view = q.get('view');
  const reduce = q.get('motion') === 'reduce';
  const overCanvas = q.get('overCanvas');

  // dev-only overrides: hold every loop at one phase, run them all, or act as if reduced motion were on
  const overrides = (
    <>
      {q.get('all') === '1' ? (
        <style>{`.pp-slot .pp-j { animation: var(--a) var(--d) ease-in-out calc(var(--d) * var(--k) * -1) infinite; will-change: transform; } .pp-slot .pp-tick { animation: var(--a) var(--d) linear calc(var(--d) * var(--k) * -1) infinite; will-change: opacity; }`}</style>
      ) : null}
      {phase !== null ? (
        <style>{`.pp-slot .pp-j { animation: var(--a) var(--d) ease-in-out calc(var(--d) * ${-phase}) infinite paused !important; } .pp-slot .pp-tick { animation: var(--a) var(--d) linear calc(var(--d) * ${-phase}) infinite paused !important; }`}</style>
      ) : null}
      {reduce ? (
        <style>{`.pp-slot, .pp-head { animation: none !important; } .pp-ping { animation: none !important; opacity: 0; } .pp-slot .pp-j, .pp-slot .pp-tick { animation: none !important; }`}</style>
      ) : null}
    </>
  );

  if (overCanvas) {
    const plan = SETS[Math.max(1, Math.min(SETS.length, set ?? 1)) - 1];
    return (
      <div className="relative h-full overflow-hidden bg-black">
        {overrides}
        <BusyCanvas kind={overCanvas === '2d' ? '2d' : 'webgl'} />
        {/* ?n=3 docks several copies side by side (a stress test), ?n=0 none (the canvas alone) */}
        {Array.from({ length: num(q.get('n')) ?? 1 }, (_, i) => (
          <PlanPanel
            key={i}
            className="absolute top-6"
            title={plan.title}
            exercises={plan.exercises}
            active={active}
            done={done}
            style={{ right: 24 + i * ((w ?? 400) + 16), width: w ?? 400, height: h ?? undefined }}
          />
        ))}
      </div>
    );
  }

  const chosen = set ? [SETS[Math.max(1, Math.min(SETS.length, set)) - 1]] : SETS;
  const panels: { plan: (typeof SETS)[number]; size: [number | null, number | null] }[] =
    view === 'sizes' ? SIZES.map((size) => ({ plan: chosen[0], size })) : chosen.map((plan) => ({ plan, size: [w, h] }));

  return (
    <div
      className="min-h-full w-max min-w-full p-8"
      style={{ background: 'radial-gradient(120% 90% at 30% 20%, #2b3242 0%, #171a22 60%, #0f1116 100%)' }}
    >
      {overrides}
      <div className="flex flex-wrap items-start gap-10">
        {panels.map(({ plan, size }, i) => (
          <div key={i} className="flex flex-col gap-2">
            <span className="font-mono text-xs text-white/50">
              {size[0] ?? 380} x {size[1] ?? 'auto'}
            </span>
            <PlanPanel
              title={plan.title}
              exercises={plan.exercises}
              active={active}
              done={done}
              style={{ width: size[0] ?? undefined, height: size[1] ?? undefined }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
