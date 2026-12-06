import type { PlanCard } from '@/coach/liveDebriefTypes';
import { PlanPanel } from '@/live/PlanPanel';

/**
 * Dev playground (/dev/plan): the plan panel on a dark stage like the 3D view.
 *
 *   ?set=1|2|3      which sample plan (together they cover all eight demos); default: all three side by side
 *   ?active=1       index of the card Melissa is showing      ?done=0,2   indexes already shown
 *   ?w=380&h=760    one panel at that size (omit h for its natural height)
 *   ?view=sizes     the chosen set at a spread of sizes, from 300 x 520 to a wide, short one
 *   ?phase=0.4      freeze every pictogram at that point in its loop (0..1), for stills
 *   ?motion=reduce  pretend prefers-reduced-motion is on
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

  const chosen = set ? [SETS[Math.max(1, Math.min(SETS.length, set)) - 1]] : SETS;
  const panels: { plan: (typeof SETS)[number]; size: [number | null, number | null] }[] =
    view === 'sizes' ? SIZES.map((size) => ({ plan: chosen[0], size })) : chosen.map((plan) => ({ plan, size: [w, h] }));

  return (
    <div
      className="min-h-full w-max min-w-full p-8"
      style={{ background: 'radial-gradient(120% 90% at 30% 20%, #2b3242 0%, #171a22 60%, #0f1116 100%)' }}
    >
      {/* dev-only overrides: hold every loop at one phase, or act as if reduced motion were on */}
      {phase !== null ? (
        <style>{`.pp-j, .pp-a { animation-play-state: paused !important; animation-delay: calc(var(--d) * var(--pp-slow) * ${-phase}) !important; }`}</style>
      ) : null}
      {reduce ? (
        <style>{`.pp-slot, .pp-head { animation: none !important; } .pp-ping { animation: none !important; opacity: 0; } .pp-j, .pp-a { animation-play-state: paused !important; }`}</style>
      ) : null}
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
