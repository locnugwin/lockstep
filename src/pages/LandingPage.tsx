import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import Logo from '../components/Logo';
import { Melissa } from '@/live/Melissa';
import type { MelissaHandle, MelissaMove, PageRect } from '@/live/types';

function Accent({ children }: { children: string }) {
  return (
    <span data-boop="word" className="relative inline-block text-tide">
      {children}
      <span aria-hidden="true" className="absolute inset-x-0 -bottom-3 flex justify-between">
        {[0, 1, 2, 3, 4].map((i) => (
          <span
            key={i}
            className={`h-1.5 w-3.5 animate-fade-in rounded-full bg-frost motion-reduce:animate-none ${
              i % 2 ? 'translate-y-1.5 -rotate-12' : 'rotate-12'
            }`}
            style={{ animationDelay: `${2000 + i * 100}ms` }}
          />
        ))}
      </span>
    </span>
  );
}

export default function LandingPage() {
  return (
    <main className="relative flex h-full flex-col items-center justify-center overflow-hidden px-6 pb-[4vh] font-display font-medium">
      <h1 className="w-full max-w-2xl">
        <Logo className="h-auto w-full overflow-visible" />
      </h1>
      <div className="animate-fade-in [animation-delay:1600ms] motion-reduce:animate-none">
        <p className="mt-8 text-center text-3xl font-medium tracking-tight md:text-5xl">
          Every step, <Accent>together</Accent>.
        </p>
      </div>
      <nav className="mt-10 flex animate-fade-in flex-col-reverse items-center justify-center gap-3 [animation-delay:1600ms] motion-reduce:animate-none sm:flex-row sm:gap-5 md:mt-12">
        <Link
          to="/assess"
          data-boop="button"
          data-say="assess"
          className="rounded-full border-2 border-tide px-7 py-3.5 text-lg font-medium text-ink transition hover:bg-tide-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
        >
          Assess My Performance
        </Link>
        <Link
          to="/live"
          data-boop="button"
          data-say="live"
          className="rounded-full border-2 border-frost bg-frost px-7 py-3.5 text-lg font-medium text-ink transition hover:border-ink hover:bg-ink hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
        >
          Let's Step Together
        </Link>
      </nav>
      <Mascot />
    </main>
  );
}

// ---------------------------------------------------------------------------
// Melissa has the run of the page: she leaps in a couple of seconds after it loads, then hops
// about, points at things, plays with the letters and buttons (now and then jumping on a letter
// until it is flat, then letting it spring back), shows off her moves, and says
// something in her speech bubble now and then (no voice here: nobody has pressed anything yet).
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T,>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];

const MOVES: MelissaMove[] = ['wave', 'cheer', 'squat', 'balance', 'heel-raise', 'side-step', 'march', 'weight-shift', 'stretch', 'step-up', 'nod', 'think', 'peek'];
const LINES = {
  hello: ["Hi! I'm Melissa.", 'Oh, hello! I was just warming up.', "Hi there! I'm Melissa, your walking coach."],
  idle: [
    'Every step, together.',
    'Thirty seconds of walking is all I need.',
    'One leg, great balance.',
    'I never skip leg day. Well. Leg.',
    'Ready when you are!',
    'A little stretch never hurts.',
    "I'll be right beside you the whole way.",
  ],
  letter: ['Boing!', 'I like this one.', 'Nice and sturdy.', 'Do you think it minds?', 'Look at it go!'],
  leg: ["Now that's a good-looking leg.", 'We could be twins!', 'Great alignment on this one.'],
  squish: ['Oops. It bounces right back.', 'Springy!', 'Good as new.', 'Sorry, letter.'],
  word: ['Together. My favourite word.', 'Together is better.'],
  live: ['Press this one and we can walk together.', "This one's my favourite button.", 'Come on, let us step together!'],
  assess: ['Got a video of your walk? This one is for you.', "I'll take a look at any walk you bring me."],
};

/** an element's box on the page */
const boxOf = (el: Element): PageRect => {
  const b = el.getBoundingClientRect();
  return { x: b.left, y: b.top, w: b.width, h: b.height };
};

/** the thing she has just prodded reacts: letters hop, the leg swings, buttons and words wobble */
function boop(el: Element) {
  const kind = (el as HTMLElement).dataset.boop;
  const ease = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
  if (kind === 'letter')
    el.animate(
      [{ transform: 'translateY(0) scale(1, 1)' }, { transform: 'translateY(0) scale(1.08, 0.86)', offset: 0.18 }, { transform: 'translateY(-70px) scale(0.95, 1.08)', offset: 0.5 }, { transform: 'translateY(0) scale(1.06, 0.9)', offset: 0.82 }, { transform: 'translateY(0) scale(1, 1)' }],
      { duration: 720, easing: 'ease-out' },
    );
  else if (kind === 'leg') el.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(-9deg)' }, { transform: 'rotate(6deg)' }, { transform: 'rotate(-3deg)' }, { transform: 'rotate(0deg)' }], { duration: 1100, easing: 'ease-in-out' });
  else el.animate([{ transform: 'scale(1) rotate(0deg)' }, { transform: 'scale(1.12) rotate(-4deg)' }, { transform: 'scale(0.96) rotate(3deg)' }, { transform: 'scale(1.04) rotate(-1deg)' }, { transform: 'scale(1) rotate(0deg)' }], { duration: 700, easing: ease });
}

/** how flat (and how wide) a letter is after each of her bounces on it */
const SQUASH = [
  [1, 1],
  [1.05, 0.76],
  [1.1, 0.52],
  [1.22, 0.1],
] as const;
const scaled = ([x, y]: readonly [number, number]) => `scale(${x}, ${y})`;

const viewport = (): PageRect => ({ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight });

/** one box round several things */
const around = (els: Element[]): PageRect | null => {
  if (!els.length) return null;
  const boxes = els.map((el) => el.getBoundingClientRect());
  const x0 = Math.min(...boxes.map((b) => b.left));
  const y0 = Math.min(...boxes.map((b) => b.top));
  return { x: x0, y: y0, w: Math.max(...boxes.map((b) => b.right)) - x0, h: Math.max(...boxes.map((b) => b.bottom)) - y0 };
};

/** what a thing she points at belongs to: she keeps off all of it (the wordmark, the line, both buttons) */
const groupOf = (el: Element): PageRect => {
  const nav = el.closest('nav');
  return (nav ? around([...nav.children]) : null) ?? boxOf(el.closest('svg, p') ?? el);
};

/**
 * Somewhere to stand at the side of the page, clear of the title, the line under it and the
 * buttons down the middle (a narrow window has no sides: then the bottom corners).
 */
const sideSpot = (): { x: number; y: number } => {
  const area = viewport();
  const middle = around([...document.querySelectorAll('main h1, main p, main nav > *')]);
  const edge = 80;
  const left = (middle?.x ?? area.w * 0.3) - 110;
  const right = (middle ? middle.x + middle.w : area.w * 0.7) + 110;
  const bands: [number, number][] = [];
  if (left > edge) bands.push([edge, left]);
  if (right < area.w - edge) bands.push([right, area.w - edge]);
  if (!bands.length) return { x: Math.random() < 0.5 ? edge : area.w - edge, y: area.h * 0.94 };
  const [lo, hi] = pick(bands);
  return { x: rand(lo, hi), y: rand(area.h * 0.5, area.h * 0.95) };
};

function Mascot() {
  const melissa = useRef<MelissaHandle>(null);
  // she waits off the left edge of the page, then leaps in
  const [zone, setZone] = useState<PageRect | null>(null);

  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let alive = true;
    const wait = async (ms: number) => {
      await sleep(ms);
      if (!alive) throw new Error('left');
    };

    /** go and prod something on the page, and say a word about it now and then */
    const play = async (m: MelissaHandle, el: Element) => {
      const spot = { x: 0, y: 0 };
      m.pointAt(
        () => {
          const b = el.getBoundingClientRect();
          spot.x = b.left + b.width / 2;
          spot.y = b.top + b.height * 0.45;
          return spot;
        },
        // she keeps off the whole wordmark (or both buttons, or the line) and reaches in with her hand
        { avoid: () => groupOf(el) },
      );
      await wait(rand(2600, 3400));
      boop(el);
      const kind = (el as HTMLElement).dataset.say ?? (el as HTMLElement).dataset.boop ?? 'letter';
      if (Math.random() < 0.6) void m.speak(pick(LINES[kind as keyof typeof LINES] ?? LINES.letter));
      await wait(900);
      boop(el);
      await wait(rand(900, 1500));
      m.pointAt(null);
    };

    /** the lamp gag: she jumps on a letter, bounces it flatter three times, hops off, and it springs back */
    const squish = async (m: MelissaHandle, el: Element) => {
      const mine: Animation[] = [];
      await m.stomp(
        () => (alive ? boxOf(el) : null),
        (n) => {
          const from = SQUASH[Math.min(n - 1, 3)];
          const to = SQUASH[Math.min(n, 3)];
          // each landing drives it a little past where it settles
          const deep: [number, number] = [to[0] + 0.03, Math.max(0.06, to[1] - 0.08)];
          mine.push(el.animate([{ transform: scaled(from) }, { transform: scaled(deep), offset: 0.45 }, { transform: scaled(to) }], { duration: n >= 3 ? 160 : 240, easing: 'ease-out', fill: 'forwards' }));
        },
      );
      await sleep(220);
      for (const a of mine) a.cancel();
      if (mine.length) el.animate([{ transform: scaled(SQUASH[3]) }, { transform: 'scale(0.9, 1.3)', offset: 0.4 }, { transform: 'scale(1.06, 0.9)', offset: 0.65 }, { transform: 'scale(0.98, 1.05)', offset: 0.85 }, { transform: 'scale(1, 1)' }], { duration: 720, easing: 'ease-out' });
      if (!alive) throw new Error('left');
      if (Math.random() < 0.5) void m.speak(pick(LINES.squish));
      await wait(700);
      // and back out of the way
      const away = sideSpot();
      await m.goTo(away.x, away.y);
      if (!alive) throw new Error('left');
    };

    const show = async () => {
      await wait(2300);
      const full = viewport();
      setZone({ x: -420, y: 0, w: 400, h: full.h });
      await wait(120);
      const m = melissa.current;
      if (!m) return;
      m.setMuted(true);
      m.setIdle(false);
      // she lands in the open space under the buttons, says hello there, then has the whole page
      await m.setZone({ x: full.w / 2 - 230, y: Math.max(0, full.h - 500), w: 460, h: Math.min(full.h, 500) - 8 }, { hop: true });
      setZone(full);
      void m.perform('wave', 1500);
      await m.speak(pick(LINES.hello));
      await wait(400);
      // from here on she keeps to the sides, out of the way of the title and the buttons
      const first = sideSpot();
      await m.goTo(first.x, first.y);
      if (!alive) return;

      // a shuffled round of things to do, again and again, never the same twice running
      let last = '';
      for (;;) {
        const round = ['thing', 'move', 'squish', 'thing', 'say', 'move', 'thing', 'roam', 'move'].sort(() => Math.random() - 0.5);
        for (const what of round) {
          if (what === last && what !== 'thing') continue;
          last = what;
          const things = [...document.querySelectorAll('[data-boop]')];
          const spot = sideSpot();
          const letters = things.filter((t) => (t as HTMLElement).dataset.boop === 'letter');
          if (what === 'thing' && things.length) await play(m, pick(things));
          else if (what === 'squish' && letters.length) await squish(m, pick(letters));
          else if (what === 'move') {
            await m.goTo(spot.x, spot.y);
            if (!alive) return;
            await m.perform(pick(MOVES));
          } else if (what === 'roam') await m.goTo(spot.x, spot.y);
          else if (what === 'say') await m.speak(pick(LINES.idle));
          await wait(rand(350, 1100));
        }
      }
    };
    void show().catch(() => {});

    const onResize = () => setZone((z) => (z && z.x >= 0 ? viewport() : z));
    window.addEventListener('resize', onResize);
    return () => {
      alive = false;
      window.removeEventListener('resize', onResize);
    };
  }, []);

  return zone && <Melissa ref={melissa} zone={zone} />;
}
