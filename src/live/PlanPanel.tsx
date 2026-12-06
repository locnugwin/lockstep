import type { CSSProperties, ReactNode, Ref } from 'react';
import type { ExerciseMove, PlanCard } from '@/coach/liveDebriefTypes';

/**
 * The training plan panel Melissa drags in from the right at the end of the debrief (/live).
 * Purely presentational: the page positions and translates the root, this draws what is on it.
 * Nothing here is read aloud (Melissa says it all), so every card is a picture first: a looping
 * pictogram of the move, the dose as a glyph, the week as dots.
 *
 * Styling lives in one stylesheet below rather than in utility classes because nearly all of it
 * depends on container queries (a card re-lays itself out by its own height) and keyframes.
 */

export type PlanPanelProps = {
  ref?: Ref<HTMLDivElement>;
  title: string;
  exercises: PlanCard[];
  /** index of the card Melissa is acting out, or null */
  active: number | null;
  /** indexes already shown */
  done?: number[];
  className?: string;
  style?: CSSProperties;
};

type Vars = CSSProperties & Record<`--${string}`, string | number>;

// one colour per category, from the Nord aurora set (the red is kept for the trainer)
const CATEGORY: Record<PlanCard['category'], { base: string; deep: string }> = {
  strength: { base: '#d08770', deep: '#a5553d' },
  mobility: { base: '#a3be8c', deep: '#577a42' },
  balance: { base: '#b48ead', deep: '#85587e' },
  gait: { base: '#8fbcbb', deep: '#387c7a' },
};

/** which of the 7 days get this exercise: spread as evenly as the count allows, starting Monday */
function weekDays(daysPerWeek: number): boolean[] {
  const n = Math.max(0, Math.min(7, Math.round(daysPerWeek)));
  return Array.from({ length: 7 }, (_, i) => Math.floor((i * n) / 7) !== Math.floor(((i - 1) * n) / 7));
}

export function PlanPanel({ ref, title, exercises, active, done = [], className, style }: PlanPanelProps) {
  const weeks = exercises.map((e) => weekDays(e.daysPerWeek));
  const busyDays = Array.from({ length: 7 }, (_, d) => weeks.some((w) => w[d])).filter(Boolean).length;
  const summary = `${exercises.length} ${exercises.length === 1 ? 'exercise' : 'exercises'} · ${busyDays === 7 ? 'every day' : `${busyDays} days`}`;

  return (
    <div ref={ref} className={`pp ${className ?? ''}`} style={style}>
      {/* React 19 hoists and de-duplicates this, so several panels share one copy */}
      <style href="lockstep-plan-panel" precedence="default">
        {CSS}
      </style>
      <div className="pp-shell">
        {/* where Melissa's hand holds the panel; the page can find it by the data attribute */}
        <div className="pp-rail" aria-hidden="true">
          <span className="pp-grip" data-plan-handle="" />
        </div>
        <div className="pp-body">
          <header className="pp-head">
            <div className="pp-head-text">
              <h2 className="pp-title">{title}</h2>
              <p className="pp-sub">{summary}</p>
            </div>
            <WeekGrid exercises={exercises} weeks={weeks} active={active} />
          </header>
          <ol className="pp-list">
            {exercises.map((card, i) => (
              <Card
                key={`${i}-${card.id ?? card.name}`}
                card={card}
                index={i}
                week={weeks[i]}
                state={active === i ? 'active' : done.includes(i) ? 'done' : active === null ? 'idle' : 'rest'}
              />
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ card

/** active: Melissa is showing it. idle: nothing is being shown, so every pictogram ticks over slowly.
 *  rest: another card is being shown, hold the key pose. done: already shown. */
type CardState = 'active' | 'idle' | 'rest' | 'done';

function Card({ card, index, week, state }: { card: PlanCard; index: number; week: boolean[]; state: CardState }) {
  const colour = CATEGORY[card.category] ?? CATEGORY.strength;
  const dose = doseText(card);
  const days = week.filter(Boolean).length;
  const slotStyle: Vars = { '--i': index, '--cat': colour.base, '--cat-deep': colour.deep };
  return (
    <li className="pp-slot" data-state={state} style={slotStyle}>
      <article
        className="pp-card"
        aria-current={state === 'active' ? 'step' : undefined}
        aria-label={`${card.name}: ${dose.main}${dose.unit ? ` ${dose.unit}` : ''}, ${days === 7 ? 'every day' : `${days} days a week`}`}
      >
        {card.change ? <span className="pp-change">{card.change}</span> : null}

        <div className="pp-tile">
          <Pictogram move={card.demo} />
          <span className="pp-cat">{card.category}</span>
          {state === 'active' ? (
            <span className="pp-status pp-status-live" aria-hidden="true">
              <span className="pp-ping" />
              <MelissaMark />
            </span>
          ) : state === 'done' ? (
            <span className="pp-status pp-status-done" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <path d="M3.6 8.4 L6.7 11.3 L12.4 4.9" fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
          ) : null}
        </div>

        <h3 className="pp-name">{card.name}</h3>
        <p className="pp-how">{card.howTo}</p>

        <div className="pp-dose" aria-hidden="true">
          <DoseGlyph card={card} />
          <div className="pp-dose-text">
            <div className="pp-dose-main">
              {dose.main}
              {dose.unit ? <span className="pp-dose-unit">{dose.unit}</span> : null}
            </div>
            <div className="pp-week">
              <svg viewBox="0 0 68 8" className="pp-week-dots">
                {week.map((on, d) =>
                  on ? (
                    <circle key={d} cx={4 + d * 10} cy={4} r={3.6} fill="var(--cat-deep)" />
                  ) : (
                    <circle key={d} cx={4 + d * 10} cy={4} r={2.7} fill="none" stroke="#b9c3d3" strokeWidth={1.5} />
                  ),
                )}
              </svg>
              <span className="pp-week-n">{days === 7 ? 'daily' : `${days} days`}</span>
            </div>
          </div>
        </div>

        {card.why ? (
          <div className="pp-why">
            <PointerMark />
            <span>{card.why}</span>
          </div>
        ) : null}
      </article>
    </li>
  );
}

function doseText(card: PlanCard): { main: string; unit: string } {
  const sets = card.sets > 1 ? `${card.sets} × ` : '';
  if (card.reps != null) return { main: `${sets}${card.reps}`, unit: card.holdSeconds != null ? `reps, ${card.holdSeconds} s hold` : 'reps' };
  if (card.holdSeconds != null) return { main: `${sets}${card.holdSeconds} s`, unit: 'hold' };
  if (card.minutes != null) return { main: `${sets}${card.minutes} min`, unit: '' };
  return { main: `${card.sets}`, unit: card.sets === 1 ? 'set' : 'sets' };
}

/** The dose as a glyph: a ring cut into sets around the rep count, a stopwatch arc for a hold, a dial for minutes. */
function DoseGlyph({ card }: { card: PlanCard }) {
  const sets = Math.max(1, Math.min(8, Math.round(card.sets)));
  if (card.reps != null || (card.holdSeconds == null && card.minutes == null)) {
    const r = 18;
    const around = 2 * Math.PI * r;
    const gap = sets > 1 ? 5 : 0;
    const dash = around / sets - gap;
    return (
      <svg viewBox="0 0 48 48" className="pp-dose-glyph">
        {/* starts at 12 o'clock, half a gap in, so the cuts sit symmetrically */}
        <circle
          cx={24}
          cy={24}
          r={r}
          fill="none"
          stroke="var(--cat-deep)"
          strokeWidth={6}
          strokeDasharray={`${dash} ${gap}`}
          strokeDashoffset={-gap / 2}
          transform="rotate(-90 24 24)"
        />
        <text x={24} y={29.4} textAnchor="middle" className="pp-glyph-num">
          {card.reps ?? card.sets}
        </text>
      </svg>
    );
  }
  if (card.holdSeconds != null) {
    const r = 16.5;
    const around = 2 * Math.PI * r;
    const part = Math.max(0.04, Math.min(1, card.holdSeconds / 60));
    return (
      <svg viewBox="0 0 48 48" className="pp-dose-glyph">
        <rect x={20.6} y={1.4} width={6.8} height={5.6} rx={1.8} fill="var(--pp-soft)" />
        <circle cx={24} cy={27} r={r} fill="#fff" stroke="var(--pp-edge)" strokeWidth={5} />
        <circle
          cx={24}
          cy={27}
          r={r}
          fill="none"
          stroke="var(--cat-deep)"
          strokeWidth={5}
          strokeLinecap="round"
          strokeDasharray={`${part * around} ${around}`}
          transform="rotate(-90 24 27)"
        />
        <text x={24} y={32} textAnchor="middle" className="pp-glyph-num pp-glyph-num-sm">
          {card.holdSeconds}
        </text>
      </svg>
    );
  }
  // minutes: a clock face where a full turn is 12 minutes (an hour for anything longer)
  const minutes = card.minutes ?? 0;
  const turn = Math.max(0.03, Math.min(0.999, minutes / (minutes > 12 ? 60 : 12)));
  const a = turn * 2 * Math.PI;
  const r = 15;
  const hx = 24 + r * Math.sin(a);
  const hy = 24 - r * Math.cos(a);
  return (
    <svg viewBox="0 0 48 48" className="pp-dose-glyph">
      <circle cx={24} cy={24} r={20} fill="#fff" stroke="var(--pp-edge)" strokeWidth={3} />
      <path d={`M24 24 L24 ${24 - r} A${r} ${r} 0 ${turn > 0.5 ? 1 : 0} 1 ${hx.toFixed(2)} ${hy.toFixed(2)} Z`} fill="var(--cat)" />
      {[0, 1, 2, 3].map((q) => (
        <line key={q} x1={24} y1={5.6} x2={24} y2={8.6} stroke="var(--pp-soft)" strokeWidth={1.6} strokeLinecap="round" transform={`rotate(${q * 90} 24 24)`} />
      ))}
      <line x1={24} y1={24} x2={hx} y2={hy} stroke="var(--cat-deep)" strokeWidth={2.8} strokeLinecap="round" />
      <circle cx={24} cy={24} r={2.6} fill="var(--cat-deep)" />
    </svg>
  );
}

/** Melissa's pointing hand (a round palm with one finger out), as on the avatar. */
function PointerMark() {
  return (
    <svg viewBox="0 0 18 12" className="pp-why-mark" aria-hidden="true">
      <rect x={6} y={3.6} width={11.4} height={4.8} rx={2.4} fill="var(--pp-frost-deep)" />
      <circle cx={6} cy={6} r={5.6} fill="var(--pp-frost-deep)" />
    </svg>
  );
}

/** A thumbnail of Melissa's socket and face, for the card she is acting out. */
function MelissaMark() {
  return (
    <svg viewBox="-74 -150 148 152" className="pp-melissa">
      <path
        d="M-62 -128 C-31 -114 31 -118 62 -142 C70 -90 62 -42 46 -16 Q40 -4 24 -2 L-24 -2 Q-40 -4 -46 -16 C-62 -50 -68 -90 -62 -128Z"
        fill="var(--pp-tide)"
      />
      <rect x={-25} y={-88} width={13} height={28} rx={6.5} fill="#fff" />
      <rect x={14} y={-90} width={13} height={28} rx={6.5} fill="#fff" />
      <path d="M-9 -46 Q1 -35 11 -46" fill="none" stroke="#fff" strokeWidth={7} strokeLinecap="round" />
    </svg>
  );
}

/** Header visual: one row per card, one column per day, a mark where that exercise lands. */
function WeekGrid({ exercises, weeks, active }: { exercises: PlanCard[]; weeks: boolean[][]; active: number | null }) {
  const rows = exercises.length;
  if (!rows) return null;
  const col = 11;
  const row = 10;
  return (
    <svg viewBox={`0 0 ${7 * col} ${11 + rows * row}`} className="pp-grid" style={{ aspectRatio: `${7 * col} / ${11 + rows * row}` }} aria-hidden="true">
      {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
        <text key={i} x={i * col + col / 2} y={7.4} textAnchor="middle" className="pp-grid-day">
          {d}
        </text>
      ))}
      {weeks.map((week, r) => (
        <g key={r} opacity={active === null || active === r ? 1 : 0.42} className="pp-grid-row">
          {week.map((on, d) =>
            on ? (
              <rect key={d} x={d * col + 1.4} y={11.6 + r * row} width={col - 2.8} height={row - 2.8} rx={2.6} fill={(CATEGORY[exercises[r].category] ?? CATEGORY.strength).deep} />
            ) : (
              <circle key={d} cx={d * col + col / 2} cy={11.6 + r * row + (row - 2.8) / 2} r={1.3} fill="#b9c3d3" />
            ),
          )}
        </g>
      ))}
    </svg>
  );
}

// ------------------------------------------------------------------ pictograms
//
// A little figure on a 120 x 120 stage with the floor at y = 104: dark head and trunk, Melissa's
// floating hands, one ordinary leg and one prosthetic leg in her colours (blue socket, pylon, red
// trainer). Every part is drawn standing straight; joints are nested <g>s that rotate about their
// rest position, so a chain rooted at a planted foot keeps that foot planted.
//
// Motion is CSS only. Each joint carries its poses as custom properties (--p0, --p1, ...) and one
// of four shared keyframe templates steps through them, so there is one timeline per pictogram:
//   ab   two poses, held at each end          abc  centre, one side (held), other side
//   k4   four evenly spaced poses             k8   eight evenly spaced poses
// --d is the loop length and --k the point in the loop that reads best as a still (the key pose):
// animations start there (negative delay), so a paused card shows it.

const INK = '#3b4252';
const LEG = '#4c566a';
const FAR = '#97a3b8';
const SOCKET = '#5e81ac';
const PYLON = '#81a1c1';
const SHOE = '#bf616a';
const SOLE = '#8a3c46'; // darker than Melissa's pale sole, which reads as a gap under the shoe on a light tile
const HAND = '#88c0d0';
const HAND_FAR = '#6aa5b8';

type Template = 'ab' | 'abc' | 'k4' | 'k8';
type Limb = 'pros' | 'sound' | 'far';

const rot = (...deg: number[]) => deg.map((d) => `rotate(${d}deg)`);
const mov = (...by: [number, number][]) => by.map(([x, y]) => `translate(${x}px, ${y}px)`);

/** A joint: its children turn (or slide) about `at` through the poses `p`. */
function J({ t, at, p, children }: { t: Template; at?: [number, number]; p: string[]; children: ReactNode }) {
  const style: Vars = {};
  if (at) style.transformOrigin = `${at[0]}px ${at[1]}px`;
  p.forEach((pose, i) => {
    style[`--p${i}`] = pose;
  });
  return (
    <g className={`pp-j pp-${t}`} style={style}>
      {children}
    </g>
  );
}

/** hip (x, 52) to knee (x, 74) */
function Thigh({ x, kind }: { x: number; kind: Limb }) {
  if (kind !== 'pros') return <line x1={x} y1={52} x2={x} y2={74} stroke={kind === 'far' ? FAR : LEG} strokeWidth={9} strokeLinecap="round" />;
  return (
    <g>
      <circle cx={x} cy={52} r={6.6} fill={SOCKET} />
      <path d={`M${x - 6.6} 52 C${x - 6.8} 61 ${x - 5.6} 68 ${x - 4.3} 75.4 L${x + 4.3} 75.4 C${x + 5.6} 68 ${x + 6.8} 61 ${x + 6.6} 52 Z`} fill={SOCKET} />
      <path d={`M${x - 3.2} 53 C${x - 3.4} 60 ${x - 2.8} 65 ${x - 2.1} 70`} fill="none" stroke="#fff" strokeOpacity={0.45} strokeWidth={1.8} strokeLinecap="round" />
    </g>
  );
}

/** knee (x, 74) to ankle (x, 96) */
function Shank({ x, kind }: { x: number; kind: Limb }) {
  if (kind !== 'pros') return <line x1={x} y1={74} x2={x} y2={95} stroke={kind === 'far' ? FAR : LEG} strokeWidth={8} strokeLinecap="round" />;
  return (
    <g>
      <rect x={x - 2.6} y={75} width={5.2} height={21.5} fill={PYLON} />
      <rect x={x - 5.4} y={72.4} width={10.8} height={5.8} rx={2.2} fill="#2e3440" />
    </g>
  );
}

/** on the floor under the ankle (x, 96): a side view pointing right, or seen from the front */
function Foot({ x, kind, front }: { x: number; kind: Limb; front?: boolean }) {
  const fill = kind === 'pros' ? SHOE : kind === 'far' ? '#7f8ba1' : INK;
  if (front) {
    return (
      <g>
        <rect x={x - 6.4} y={93.4} width={12.8} height={10.6} rx={5} fill={fill} />
        {kind === 'pros' ? <rect x={x - 6.4} y={101.6} width={12.8} height={2.4} rx={1.2} fill={SOLE} /> : null}
      </g>
    );
  }
  return (
    <g>
      <path d={`M${x - 6.5} 104 v-7.6 q0 -4.2 4.2 -4.2 h5.3 c4.4 2.2 9 4.4 11.2 7.8 q1.8 4 -2.4 4 z`} fill={fill} />
      {kind === 'pros' ? <rect x={x - 6.9} y={101.6} width={22.2} height={2.4} rx={1.2} fill={SOLE} /> : null}
    </g>
  );
}

function Leg({ x, kind, front }: { x: number; kind: Limb; front?: boolean }) {
  return (
    <>
      <Foot x={x} kind={kind} front={front} />
      <Thigh x={x} kind={kind} />
      <Shank x={x} kind={kind} />
    </>
  );
}

/** head and trunk above the hips at (x, 52) */
function Trunk({ x, front }: { x: number; front?: boolean }) {
  return front ? (
    <g>
      <rect x={x - 11.5} y={25} width={23} height={33} rx={10} fill={INK} />
      <circle cx={x} cy={14.2} r={9.6} fill={INK} />
      <circle cx={x - 3.3} cy={13.6} r={1.4} fill="#eceff4" />
      <circle cx={x + 3.3} cy={13.6} r={1.4} fill="#eceff4" />
    </g>
  ) : (
    <g>
      <rect x={x - 8.5} y={25} width={17} height={33} rx={8.5} fill={INK} />
      <circle cx={x + 0.8} cy={14.2} r={9.6} fill={INK} />
      <circle cx={x + 6} cy={13.2} r={1.45} fill="#eceff4" />
    </g>
  );
}

function Hand({ x, y, far }: { x: number; y: number; far?: boolean }) {
  return <circle cx={x} cy={y} r={far ? 4.8 : 5.4} fill={far ? HAND_FAR : HAND} stroke="#fff" strokeOpacity={0.75} strokeWidth={1} />;
}

/** a motion cue: a stroked path in the card's category colour, optionally with an arrowhead at each end */
function Cue({ d, dashed, soft }: { d: string; dashed?: boolean; soft?: boolean }) {
  return (
    <path
      d={d}
      fill="none"
      stroke="var(--cat-deep)"
      strokeOpacity={soft ? 0.45 : 0.9}
      strokeWidth={2.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeDasharray={dashed ? '0.1 4.6' : undefined}
    />
  );
}

const FLOOR = <line x1={7} y1={105.1} x2={113} y2={105.1} stroke={LEG} strokeOpacity={0.3} strokeWidth={1.8} strokeLinecap="round" />;

/** shrink a tall pose about the middle of the floor so it stays on the stage */
const scaled = (s: number) => `translate(60 104) scale(${s}) translate(-60 -104)`;

function Squat() {
  // both ankles planted: shins tip forward, thighs fold back, the trunk leans in and the hands reach out to balance
  const shin = rot(0, 22);
  const thigh = rot(0, -92);
  return (
    <>
      {FLOOR}
      {/* how far the hips drop */}
      <Cue d="M25 46 V66 M20.4 61.2 L25 66.4 L29.6 61.2" />
      <Cue d="M17 72.5 H33" dashed />
      <Foot x={54} kind="far" />
      <J t="ab" at={[54, 96]} p={shin}>
        <Shank x={54} kind="far" />
        <J t="ab" at={[54, 74]} p={thigh}>
          <Thigh x={54} kind="far" />
        </J>
      </J>
      <J t="ab" p={mov([0, 0], [31, -5])}>
        <Hand x={58} y={53} far />
      </J>
      <Foot x={60} kind="pros" />
      <J t="ab" at={[60, 96]} p={shin}>
        <J t="ab" at={[60, 74]} p={thigh}>
          <J t="ab" at={[60, 52]} p={rot(0, 98)}>
            <Trunk x={60} />
          </J>
          <Thigh x={60} kind="pros" />
        </J>
        <Shank x={60} kind="pros" />
      </J>
      <J t="ab" p={mov([0, 0], [31, 0])}>
        <Hand x={63} y={55} />
      </J>
    </>
  );
}

function Balance() {
  // seen from the front: standing on the prosthetic leg, the other knee tucked up, a hold timer filling around
  return (
    <>
      {FLOOR}
      <path d="M18.4 82 A48 48 0 1 1 101.6 82" fill="none" stroke={LEG} strokeOpacity={0.14} strokeWidth={5} strokeLinecap="round" />
      <path className="pp-a pp-fill" d="M18.4 82 A48 48 0 1 1 101.6 82" pathLength={100} fill="none" stroke="var(--cat-deep)" strokeWidth={5} strokeLinecap="round" strokeDasharray="100 100" />
      <g transform={scaled(0.88)}>
        <J t="k4" at={[55.5, 104]} p={rot(-1.6, 1.4, -2.2, 1.8)}>
          <J t="k4" at={[66.5, 52]} p={rot(-38, -43, -36, -41)}>
            <Thigh x={66.5} kind="sound" />
            <J t="k4" at={[66.5, 74]} p={rot(78, 84, 76, 81)}>
              <Shank x={66.5} kind="sound" />
              <Foot x={66.5} kind="sound" front />
            </J>
          </J>
          <Leg x={55.5} kind="pros" front />
          <Trunk x={61} front />
          <J t="k4" p={mov([0, 0], [-1, 4], [1, -2], [0, 3])}>
            <Hand x={32} y={45} />
          </J>
          <J t="k4" p={mov([0, 2], [1, -3], [-1, 3], [0, -2])}>
            <Hand x={90} y={43} />
          </J>
        </J>
      </g>
    </>
  );
}

function HeelRaise() {
  // each foot rolls up onto its toes while the leg above stays upright, so the whole body rises;
  // the wedge under the heels only shows once they are off the floor
  const foot = rot(0, 32);
  const upright = rot(0, -32);
  return (
    <>
      {FLOOR}
      <g transform={scaled(0.92)}>
        <path d="M70 104 H46 L49.2 91.6 Z" fill="var(--cat)" fillOpacity={0.75} />
        <J t="ab" at={[66.5, 104]} p={foot}>
          <Foot x={52.5} kind="far" />
          <J t="ab" at={[52.5, 96]} p={upright}>
            <Thigh x={52.5} kind="far" />
            <Shank x={52.5} kind="far" />
          </J>
        </J>
        <J t="ab" at={[72, 104]} p={foot}>
          <Foot x={58} kind="pros" />
          <J t="ab" at={[58, 96]} p={upright}>
            <Hand x={56} y={53} far />
            <Trunk x={58} />
            <Thigh x={58} kind="pros" />
            <Shank x={58} kind="pros" />
            <Hand x={61} y={55} />
          </J>
        </J>
        {/* heels come up */}
        <Cue d="M33 103 V84 M28.4 89.2 L33 84 L37.6 89.2" />
      </g>
    </>
  );
}

function SideStep() {
  // seen from the front: step out, shift across, bring the other foot in; then the same back again
  const body = mov([0, 0], [0, 0], [9, 1], [18, 0], [18, 0], [18, 0], [9, 1], [0, 0]);
  return (
    <>
      {FLOOR}
      <Cue d="M36 113.5 H84 M41 109.6 L36 113.5 L41 117.4 M79 109.6 L84 113.5 L79 117.4" />
      <J t="k8" p={body}>
        <J t="k8" at={[56.5, 52]} p={rot(0, -24, -12, 0, 0, 0, -12, -24)}>
          <Leg x={56.5} kind="sound" front />
        </J>
        <J t="k8" at={[45.5, 52]} p={rot(0, 0, 12, 24, 0, 24, 12, 0)}>
          <Leg x={45.5} kind="pros" front />
        </J>
        <Trunk x={51} front />
        <J t="k8" p={mov([0, 0], [3, -2], [1, 0], [-2, -1], [0, 0], [-3, -2], [-1, 0], [2, -1])}>
          <Hand x={31} y={50} />
          <Hand x={71} y={50} />
        </J>
      </J>
    </>
  );
}

function March() {
  // on the spot: one knee up to hip height, then the other, hands swinging against the legs
  const bob = mov([0, 0], [0, -1.6], [0, 0], [0, -1.6]);
  return (
    <>
      {FLOOR}
      <Cue d="M76 48 H104" dashed />
      <Cue d="M95 74 V58 M90.6 62.6 L95 57.6 L99.4 62.6" />
      <J t="k4" at={[56, 52]} p={rot(0, 0, 0, -78)}>
        <Thigh x={56} kind="far" />
        <J t="k4" at={[56, 74]} p={rot(0, 0, 0, 90)}>
          <Shank x={56} kind="far" />
          <Foot x={56} kind="far" />
        </J>
      </J>
      <J t="k4" p={bob}>
        <J t="k4" p={mov([0, 0], [15, -9], [0, 0], [-11, -2])}>
          <Hand x={58} y={55} far />
        </J>
        <Trunk x={59} />
      </J>
      <J t="k4" at={[60, 52]} p={rot(0, -78, 0, 0)}>
        <J t="k4" at={[60, 74]} p={rot(0, 90, 0, 0)}>
          <Foot x={60} kind="pros" />
          <Shank x={60} kind="pros" />
        </J>
        <Thigh x={60} kind="pros" />
      </J>
      <J t="k4" p={mov([0, 0], [-12, -3], [0, 0], [14, -10])}>
        <Hand x={61} y={56} />
      </J>
    </>
  );
}

function WeightShift() {
  // seen from the front, feet planted wide: the hips slide over the prosthetic foot (held), then the other.
  // A plumb line shows where the weight is, and the pad under each foot swells as it takes load.
  const lean = rot(0, -13, 10.5);
  const body = mov([0, 0], [-9.8, 0.8], [7.8, 0.6]);
  return (
    <>
      {FLOOR}
      <J t="abc" at={[48, 111]} p={['scale(0.7)', 'scale(1.45)', 'scale(0.36)']}>
        <ellipse cx={48} cy={111} rx={9.5} ry={3.4} fill="var(--cat-deep)" fillOpacity={0.85} />
      </J>
      <J t="abc" at={[72, 111]} p={['scale(0.7)', 'scale(0.36)', 'scale(1.4)']}>
        <ellipse cx={72} cy={111} rx={9.5} ry={3.4} fill="var(--cat-deep)" fillOpacity={0.85} />
      </J>
      <Foot x={48} kind="pros" front />
      <Foot x={72} kind="sound" front />
      <g transform="rotate(8.5 48 96)">
        <J t="abc" at={[48, 96]} p={lean}>
          <Thigh x={48} kind="pros" />
          <Shank x={48} kind="pros" />
        </J>
      </g>
      <g transform="rotate(-8.5 72 96)">
        <J t="abc" at={[72, 96]} p={lean}>
          <Thigh x={72} kind="sound" />
          <Shank x={72} kind="sound" />
        </J>
      </g>
      <J t="abc" p={body}>
        <Trunk x={60} front />
        <Hand x={38} y={49} />
        <Hand x={82} y={49} />
        <path d="M60 62 V100" fill="none" stroke="var(--cat-deep)" strokeWidth={1.8} strokeLinecap="round" strokeDasharray="0.1 4.2" />
        <circle cx={60} cy={104.6} r={2.8} fill="var(--cat-deep)" stroke="#fff" strokeWidth={1} />
      </J>
    </>
  );
}

function Stretch() {
  // sitting on a stool: the prosthetic-side knee goes to the end of its bend, then the end of its
  // straightening, held at each; the fan behind it is the range it sweeps
  return (
    <>
      {FLOOR}
      <path d="M38 83 L36 104 M62 83 L64 104" fill="none" stroke={LEG} strokeOpacity={0.55} strokeWidth={2.6} strokeLinecap="round" />
      <rect x={33} y={79} width={34} height={5} rx={2.5} fill={LEG} fillOpacity={0.6} />
      <path d="M72 74 L65.8 92.1 A19 19 0 0 0 90.9 76 Z" fill="var(--cat)" fillOpacity={0.5} />
      <Cue d="M61.9 104 A32 32 0 0 0 103.8 77.3" dashed soft />
      {/* everything below is drawn standing with the hip at (60, 52), then moved onto the seat */}
      <g transform="translate(-10 22)">
        <g transform="rotate(-90 55 52)">
          <Thigh x={55} kind="far" />
          <g transform="rotate(90 55 74)">
            <Shank x={55} kind="far" />
            <Foot x={55} kind="far" />
          </g>
        </g>
        <Trunk x={60} />
        <g transform="rotate(-90 60 52)">
          <J t="ab" at={[60, 74]} p={rot(108, 6)}>
            <Foot x={60} kind="pros" />
            <Shank x={60} kind="pros" />
          </J>
          <Thigh x={60} kind="pros" />
        </g>
        <Hand x={70} y={47} />
      </g>
    </>
  );
}

function StepUp() {
  // the prosthetic foot stays planted on the box; the body is drawn standing on it (pose B) and
  // folded down from there until the trailing foot reaches the floor behind (pose A)
  return (
    <>
      {FLOOR}
      <g transform={scaled(0.86)}>
        <rect x={62} y={88} width={44} height={16.6} rx={2.4} fill="#fff" stroke={LEG} strokeOpacity={0.55} strokeWidth={1.8} />
        <line x1={62.9} y1={88.9} x2={105.1} y2={88.9} stroke="var(--cat)" strokeWidth={2.6} strokeLinecap="round" />
        <Cue d="M28 86 C28 62 40 52 52 52 M46.6 47.6 L52.6 52 L46.6 56.4" dashed />
        {/* in here the top of the box is the usual floor line (y = 104) */}
        <g transform="translate(16 -16)">
          <Foot x={60} kind="pros" />
          <J t="ab" at={[60, 96]} p={rot(6.25, 0)}>
            <J t="ab" at={[60, 74]} p={rot(-82.85, 0)}>
              <J t="ab" at={[60, 52]} p={rot(85.84, -34)}>
                <Thigh x={60} kind="far" />
                <J t="ab" at={[60, 74]} p={rot(0, 66)}>
                  <Shank x={60} kind="far" />
                  <J t="ab" at={[60, 96]} p={rot(-9.2, 0)}>
                    <Foot x={60} kind="far" />
                  </J>
                </J>
              </J>
              <J t="ab" at={[60, 52]} p={rot(96, 0)}>
                <J t="ab" p={mov([4, 2], [-8, 4])}>
                  <Hand x={61} y={50} far />
                </J>
                <Trunk x={60} />
                <J t="ab" p={mov([-2, 6], [8, -2])}>
                  <Hand x={63} y={50} />
                </J>
              </J>
              <Thigh x={60} kind="pros" />
            </J>
            <Shank x={60} kind="pros" />
          </J>
        </g>
      </g>
    </>
  );
}

/** loop length (s), key pose (fraction of the loop) and drawing for each move */
const PICTOGRAMS: Record<ExerciseMove, { d: number; k: number; draw: () => ReactNode }> = {
  squat: { d: 3.4, k: 0.55, draw: Squat },
  balance: { d: 6, k: 0.62, draw: Balance },
  'heel-raise': { d: 2.8, k: 0.55, draw: HeelRaise },
  'side-step': { d: 5.2, k: 0.25, draw: SideStep },
  march: { d: 2.3, k: 0.25, draw: March },
  'weight-shift': { d: 5, k: 0.38, draw: WeightShift },
  stretch: { d: 5, k: 0.55, draw: Stretch },
  'step-up': { d: 3.6, k: 0.55, draw: StepUp },
};

function Pictogram({ move }: { move: ExerciseMove }) {
  const pic = PICTOGRAMS[move] ?? PICTOGRAMS.squat;
  const Draw = pic.draw;
  const timing: Vars = { '--d': `${pic.d}s`, '--k': pic.k };
  return (
    <svg viewBox="2.5 3 115 115" className="pp-fig" style={timing} data-move={move} aria-hidden="true">
      <Draw />
    </svg>
  );
}

// ------------------------------------------------------------------ styles

const CSS = `
/* What the page may want to override (size, display) sits in Tailwind's lowest layers so its
   utility classes win; everything else is unlayered so the reset cannot touch it. */
@layer base {
  .pp { display: flex; width: 380px; max-width: 100%; box-sizing: border-box; }
}

.pp-shell {
  --pp-ink: var(--color-ink, #2e3440);
  --pp-soft: var(--color-ink-soft, #4c566a);
  --pp-tide: var(--color-tide, #5e81ac);
  --pp-canvas: var(--color-canvas, #eceff4);
  --pp-panel: var(--color-panel, #e5e9f0);
  --pp-edge: var(--color-panel-edge, #d8dee9);
  --pp-frost-deep: #5fa3b6;
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  box-sizing: border-box;
  border-radius: 26px;
  background: var(--pp-canvas);
  color: var(--pp-ink);
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.5) inset, 0 30px 70px -18px rgb(0 0 0 / 0.6), 0 6px 18px -6px rgb(0 0 0 / 0.35);
  font-family: var(--font-sans, ui-sans-serif, system-ui, sans-serif);
  line-height: 1.25;
  text-align: left;
}
.pp-shell *, .pp-shell *::before, .pp-shell *::after { box-sizing: border-box; }

/* the left edge is a rail with a grip, like the pull of a drawer */
.pp-rail {
  flex: 0 0 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 26px 0 0 26px;
  background: linear-gradient(90deg, #dfe4ec, var(--pp-panel));
  border-right: 1px solid var(--pp-edge);
}
.pp-grip {
  width: 10px;
  height: 76px;
  border-radius: 5px;
  background:
    radial-gradient(circle, #fff 1.5px, transparent 1.9px) center / 10px 10px repeat-y,
    #98a4b9;
  box-shadow: 0 1px 0 #fff, 0 0 0 1px rgb(46 52 64 / 0.1);
}

.pp-body {
  container: pp / inline-size;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 12px 12px 10px;
}

.pp-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 2px 0 4px;
  animation: pp-fade 0.45s ease-out both;
}
.pp-head-text { min-width: 0; }
.pp-title {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.15;
  text-wrap: balance;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.pp-sub { margin: 3px 0 0; font-size: 12.5px; font-weight: 500; color: var(--pp-soft); white-space: nowrap; }
.pp-grid { flex: none; width: 88px; height: auto; }
.pp-grid-day { font-size: 7.4px; font-weight: 700; fill: var(--pp-soft); }
.pp-grid-row { transition: opacity 0.3s; }

.pp-list {
  flex: 1 1 auto;
  min-height: 0;
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 11px;
}

/* each slot is a size container, so a card lays itself out by the room it was given */
.pp-slot {
  container: ppcard / size;
  flex: 1 1 180px;
  min-width: 0;
  min-height: 134px;
  /* no taller than the stacked layout can fill at this panel width */
  max-height: calc(73cqw + 152px);
  --pp-play: paused;
  --pp-slow: 1;
  animation: pp-enter 0.55s cubic-bezier(0.22, 1, 0.36, 1) both;
  animation-delay: calc(140ms + var(--i) * 85ms);
}
.pp-slot[data-state='active'] { --pp-play: running; }
.pp-slot[data-state='idle'] { --pp-play: running; --pp-slow: 2.4; }

.pp-card {
  --tile: clamp(86px, min(46cqw, calc(100cqw - 190px), calc(100cqh - 44px)), 200px);
  position: relative;
  height: 100%;
  display: grid;
  grid-template-columns: var(--tile) minmax(0, 1fr);
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  grid-template-areas: 'tile name' 'tile how' 'tile dose' 'tile why';
  column-gap: 12px;
  row-gap: 4px;
  padding: 10px 12px 10px 10px;
  border-radius: 20px;
  background: #fff;
  box-shadow: 0 0 0 1px var(--pp-edge), 0 1px 2px rgb(46 52 64 / 0.06);
  transition: transform 0.35s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.35s, background-color 0.35s;
}
.pp-slot[data-state='active'] .pp-card {
  transform: translate(-5px, -1px);
  box-shadow: 0 0 0 3px var(--pp-tide), 0 14px 28px -10px rgb(46 52 64 / 0.5);
}
.pp-slot[data-state='done'] .pp-card { background: #f6f8fb; box-shadow: 0 0 0 1px var(--pp-edge); }
.pp-slot[data-state='done'] .pp-name,
.pp-slot[data-state='done'] .pp-how,
.pp-slot[data-state='done'] .pp-dose,
.pp-slot[data-state='done'] .pp-why { opacity: 0.62; }
.pp-slot[data-state='done'] .pp-fig { opacity: 0.8; filter: saturate(0.6); }

.pp-tile {
  grid-area: tile;
  position: relative;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  padding-bottom: 6px;
  border-radius: 13px;
  background: color-mix(in srgb, var(--cat) 17%, #fff);
  overflow: hidden;
}
.pp-fig { display: block; width: 100%; aspect-ratio: 1; flex: 0 1 auto; min-height: 0; transition: opacity 0.35s, filter 0.35s; }
.pp-cat {
  flex: none;
  padding: 2px 8px 2.5px;
  border-radius: 99px;
  background: #fff;
  color: var(--cat-deep);
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.2;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--cat) 45%, transparent);
}

.pp-status {
  position: absolute;
  top: 5px;
  left: 5px;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  display: grid;
  place-items: center;
}
.pp-status > svg { position: relative; width: 62%; height: 62%; }
.pp-status-live { background: #fff; box-shadow: 0 0 0 2px var(--pp-tide); }
.pp-status-done { background: #7fa267; box-shadow: 0 0 0 2px #fff; }
.pp-status-done > svg { width: 72%; height: 72%; }
.pp-ping {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background: var(--pp-tide);
  animation: pp-ping 2s ease-out infinite;
}

.pp-name {
  grid-area: name;
  margin: 1px 0 0;
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: -0.005em;
  line-height: 1.16;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.pp-how {
  grid-area: how;
  margin: 0;
  font-size: 12px;
  line-height: 1.3;
  color: var(--pp-soft);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

.pp-dose { grid-area: dose; align-self: center; min-width: 0; display: flex; align-items: center; gap: 9px; }
.pp-dose-glyph { flex: none; width: 40px; height: 40px; }
.pp-glyph-num { font-size: 16px; font-weight: 800; fill: var(--pp-ink); font-variant-numeric: tabular-nums; }
.pp-glyph-num-sm { font-size: 14.5px; }
.pp-dose-text { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
/* the unit drops under the number when the column is too narrow for both */
.pp-dose-main { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 5px; font-size: 16px; font-weight: 800; line-height: 1; white-space: nowrap; font-variant-numeric: tabular-nums; }
.pp-dose-unit { font-size: 11.5px; font-weight: 600; color: var(--pp-soft); }
/* the day count only shows when it fits beside the dots: otherwise it wraps out of sight */
.pp-week { display: flex; flex-wrap: wrap; align-items: center; column-gap: 6px; row-gap: 8px; height: 15px; overflow: hidden; }
.pp-week-dots { flex: none; width: 68px; height: 8px; }
.pp-week-n { font-size: 11px; font-weight: 600; line-height: 15px; color: var(--pp-soft); white-space: nowrap; }

.pp-why {
  grid-area: why;
  justify-self: start;
  max-width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 5px;
  padding: 3px 9px 3.5px 6px;
  border-radius: 11px;
  background: color-mix(in srgb, var(--color-frost, #88c0d0) 22%, #fff);
  color: #33606e;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.2;
}
.pp-why > span { min-width: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.pp-why-mark { flex: none; width: 15px; height: 10px; margin-top: 2px; }

/* what changed since last week: a bright sticker straddling the card's top edge */
.pp-change {
  position: absolute;
  z-index: 1;
  top: -9px;
  right: 12px;
  max-width: 62%;
  padding: 2.5px 8px 3px;
  border-radius: 7px;
  background: #ebcb8b;
  color: var(--pp-ink);
  font-size: 11.5px;
  font-weight: 800;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transform: rotate(2.5deg);
  box-shadow: 0 0 0 2px var(--pp-canvas), 0 2px 5px rgb(46 52 64 / 0.25);
}

/* tight cards: one line each of how-to and why, no day count */
@container ppcard (max-height: 158px) {
  .pp-how { -webkit-line-clamp: 1; }
  .pp-why > span { -webkit-line-clamp: 1; }
  .pp-dose-glyph { width: 36px; height: 36px; }
}
/* tight and narrow: Melissa says the how-to anyway, so its line goes to the reason instead */
@container ppcard (max-height: 158px) and (max-width: 300px) {
  .pp-how { display: none; }
  .pp-why > span { -webkit-line-clamp: 2; }
}
/* roomier rows: bigger type */
@container ppcard (min-height: 200px) and (min-width: 300px) {
  .pp-card { row-gap: 6px; padding: 12px 14px 12px 12px; }
  .pp-name { font-size: 17px; }
  .pp-how { font-size: 13px; -webkit-line-clamp: 3; }
  .pp-dose-glyph { width: 48px; height: 48px; }
  .pp-dose-main { font-size: 18px; }
  .pp-why { font-size: 12.5px; }
}
/* tall cards (sooner when narrow): a poster. Name on top, the picture beside the dose, words underneath */
@container ppcard (min-height: 300px), (min-height: 236px) and (max-width: 300px) {
  .pp-card {
    --tile: clamp(100px, min(56cqw, calc(100cqw - 136px), calc(100cqh - 152px)), 250px);
    grid-template-rows: auto minmax(0, 1fr) auto auto;
    grid-template-areas: 'name name' 'tile dose' 'how how' 'why why';
    column-gap: 16px;
    row-gap: 8px;
    padding: 13px 14px 12px;
  }
  .pp-name { margin: 0 0 1px 2px; font-size: clamp(17px, 5.6cqw, 20px); }
  .pp-how { margin-left: 2px; font-size: 13px; -webkit-line-clamp: 2; }
  .pp-dose { flex-direction: column; align-items: flex-start; gap: 10px; }
  .pp-dose-glyph { width: clamp(52px, 21cqw, 80px); height: auto; aspect-ratio: 1; }
  .pp-dose-main { flex-direction: column; row-gap: 5px; font-size: clamp(18px, 6.4cqw, 24px); }
  .pp-dose-unit { font-size: 12.5px; }
  .pp-dose-text { gap: 9px; }
  .pp-week { flex-direction: column; flex-wrap: nowrap; align-items: flex-start; row-gap: 4px; height: auto; overflow: visible; }
  .pp-week-dots { width: min(84px, 100%); height: 10px; }
  .pp-why { font-size: 12.5px; }
  .pp-status { width: 30px; height: 30px; top: 7px; left: 7px; }
}

/* a wide, short panel: cards side by side, each as a poster */
@container pp (min-width: 620px) {
  .pp-list { flex-direction: row; }
  .pp-slot { flex: 1 1 0; min-height: 300px; max-height: 440px; }
}

/* pictogram joints: one loop per figure, started at its key pose */
.pp-j, .pp-a {
  animation-duration: calc(var(--d) * var(--pp-slow));
  animation-delay: calc(var(--d) * var(--pp-slow) * var(--k) * -1);
  animation-iteration-count: infinite;
  animation-timing-function: ease-in-out;
  animation-play-state: var(--pp-play);
}
.pp-ab { animation-name: pp-ab; }
.pp-abc { animation-name: pp-abc; }
.pp-k4 { animation-name: pp-k4; }
.pp-k8 { animation-name: pp-k8; }
.pp-fill { animation-name: pp-fill; animation-timing-function: linear; }

@keyframes pp-ab {
  0%, 8% { transform: var(--p0); }
  46%, 64% { transform: var(--p1); }
  100% { transform: var(--p0); }
}
@keyframes pp-abc {
  0%, 4% { transform: var(--p0); }
  28%, 48% { transform: var(--p1); }
  72%, 84% { transform: var(--p2); }
  100% { transform: var(--p0); }
}
@keyframes pp-k4 {
  0%, 100% { transform: var(--p0); }
  25% { transform: var(--p1); }
  50% { transform: var(--p2); }
  75% { transform: var(--p3); }
}
@keyframes pp-k8 {
  0%, 100% { transform: var(--p0); }
  12.5% { transform: var(--p1); }
  25% { transform: var(--p2); }
  37.5% { transform: var(--p3); }
  50% { transform: var(--p4); }
  62.5% { transform: var(--p5); }
  75% { transform: var(--p6); }
  87.5% { transform: var(--p7); }
}
@keyframes pp-fill {
  0% { stroke-dashoffset: 100; }
  90%, 100% { stroke-dashoffset: 0; }
}
@keyframes pp-enter {
  from { opacity: 0; transform: translateX(34px); }
  to { opacity: 1; transform: none; }
}
@keyframes pp-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes pp-ping {
  0% { transform: scale(1); opacity: 0.4; }
  70%, 100% { transform: scale(1.7); opacity: 0; }
}

@media (prefers-reduced-motion: reduce) {
  .pp-slot, .pp-head { animation: none; }
  .pp-card, .pp-fig, .pp-grid-row { transition: none; }
  .pp-ping { animation: none; opacity: 0; }
  /* every figure holds its key pose */
  .pp-j, .pp-a { animation-play-state: paused; }
}
`;
