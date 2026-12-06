import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Link } from 'react-router';
import { DevSettings } from '@/components/DevSettings';
import { getProfile, streamLiveDebrief } from '@/coach/client';
import { COUNTDOWN_SECONDS, SafetyWatch, checkPosition, getWalkSeconds, lines, onWalkSeconds, type SafetyEvent } from '@/coach/liveCoach';
import type { DebriefStep, DebriefStreamLine, PlanCard } from '@/coach/liveDebriefTypes';
import { CameraTile } from '@/live/CameraTile';
import { Celebration } from '@/live/Celebration';
import { Melissa } from '@/live/Melissa';
import { PlanPanel } from '@/live/PlanPanel';
import SimStage from '@/live/SimStage';
import type { MelissaHandle, MelissaMove, PageRect, SimHandle } from '@/live/types';
import { useLiveCams } from '@/live/useLiveCams';
import type { Recording } from '@/pose/landmarks';
import type { Limb } from '@/pose/limb';
import { useThumbsUp } from '@/pose/thumbsUp';

/**
 * /live: a guided walk (30 seconds unless the developer settings say otherwise), start to finish on one screen.
 *
 *   Melissa roams the left third; on the right, the two cameras over the live 3D body.
 *   Tap her → she introduces herself → step into frame → thumbs up (checked by Gemini) →
 *   3-2-1 → walk → the cameras fold away, the 3D replay takes the whole right side,
 *   she hops into it and talks through what she saw, one step per Next (or Space): pointing
 *   at the leg, flaring up sore spots, then pulling in this week's plan and acting it out.
 *
 * Nothing she says is written out anywhere except the running caption above her head.
 */

type Stage =
  | 'idle' // cameras and 3D running, waiting for a tap
  | 'intro' // she is introducing herself
  | 'ready' // waiting for the thumbs up
  | 'demo' // thumbs up seen: she walks the parallel bars to show the walk
  | 'countdown'
  | 'walk'
  | 'safety' // a possible fall stopped the walk
  | 'wrap' // walk over: building the recording, the replay comes up
  | 'debrief'
  | 'done';

/** enough walking to be worth reviewing when a capture ends early */
const MIN_REVIEW_S = 10;
/**
 * How often (s) the walk so far is checked for knee buckles mid-walk. A check builds the walk
 * off the page (~0.3-0.8 s) and only one runs at a time, so this is in effect back to back:
 * each step is judged within about a second of the foot leaving the floor.
 */
const BUCKLE_CHECK_S = 0.5;
/** a second buckle this soon (s) after the last buckle line doesn't cut that line off */
const BUCKLE_REPEAT_S = 3;
/**
 * Swing-outs are coaching, not a scare: called out at most this many times a walk, this far
 * apart (s), and never over a worried line. Every one is still kept for the review.
 */
const SWING_OUT_CALLS = 3;
const SWING_OUT_GAP_S = 6;
/** once she has finished a step of the debrief, how long before it moves on by itself */
const AUTO_NEXT_MS = 3000;
/**
 * Mode 2: the review goes over swing-outs only, no knee buckle (the live callouts are
 * unchanged). A hidden switch: the backtick key (`) flips it, and it is kept across reloads.
 */
const FOCUS_KEY = 'locstep.reviewFocus';
const reviewFocus = (): 'all' | 'swing-outs' => {
  try {
    return localStorage.getItem(FOCUS_KEY) === 'swing-outs' ? 'swing-outs' : 'all';
  } catch {
    return 'all';
  }
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const pick = <T,>(list: T[], n: number) => list[n % list.length];

/** an element's place on the page, kept up to date as the layout moves */
function useRect(ref: RefObject<HTMLElement | null>, hold = false): PageRect {
  const [rect, setRect] = useState<PageRect>({ x: 0, y: 0, w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    // held: keep the last place it was seen in (e.g. while it is folded away)
    if (!el || hold) return;
    const read = () => {
      const b = el.getBoundingClientRect();
      setRect((r) => (r.x === b.left && r.y === b.top && r.w === b.width && r.h === b.height ? r : { x: b.left, y: b.top, w: b.width, h: b.height }));
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    window.addEventListener('resize', read);
    return () => {
      watch.disconnect();
      window.removeEventListener('resize', read);
    };
  }, [ref, hold]);
  return rect;
}

const rectOf = (el: HTMLElement | null): PageRect | null => {
  if (!el) return null;
  const b = el.getBoundingClientRect();
  return { x: b.left, y: b.top, w: b.width, h: b.height };
};

/** her side of the page: she stands a little way up it rather than on its bottom edge */
const homeZone = (home: PageRect): PageRect => ({ ...home, h: home.h * (home.h > home.w * 1.5 ? 0.9 : 1) });
/** height kept free at the bottom of the 3D view for the step dots and Next */
const NEXT_BAR = 72;
/** room for the plan panel on the right of the 3D view */
const panelWidth = (sim: PageRect) => Math.round(Math.min(400, Math.max(280, sim.w * 0.4)));
/** where Melissa may stand inside the 3D view (clear of the Next bar, and of the plan panel when it is in) */
const simZone = (sim: PageRect, withPanel: boolean): PageRect => {
  const right = withPanel ? panelWidth(sim) + 28 : 12;
  return { x: sim.x + 12, y: sim.y + 12, w: Math.max(120, sim.w - 12 - right), h: Math.max(120, sim.h - 12 - NEXT_BAR) };
};
/** where she lands when she hops in: to one side, so the replay is not behind her */
const landing = (sim: PageRect): PageRect => ({ ...simZone(sim, false), w: Math.min(sim.w - 24, Math.max(370, sim.w * 0.3)) });

export default function LiveDemoPage() {
  const [stage, setStage] = useState<Stage>('idle');
  const stageRef = useRef<Stage>('idle');
  const go = useCallback((s: Stage) => {
    stageRef.current = s;
    setStage(s);
  }, []);
  /** bumped whenever the flow moves on, so a sequence that was waiting knows to give up */
  const run = useRef(0);

  // who is walking (the analysis on the server uses the stored profile too)
  const [person, setPerson] = useState<{ name: string; limb?: Limb }>({ name: 'there' });
  useEffect(() => {
    getProfile()
      .then(({ profile }) => {
        if (profile) setPerson({ name: profile.firstName, limb: profile.prostheticSide ? { side: profile.prostheticSide, level: profile.amputationLevel } : undefined });
      })
      .catch(() => {});
  }, []);

  const cams = useLiveCams({ limb: person.limb });
  const melissa = useRef<MelissaHandle>(null);
  const sim = useRef<SimHandle>(null);

  // ---------- layout ----------
  const homeRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const simRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const column = useRect(columnRef);
  const simRect = useRect(simRef);


  const [recording, setRecording] = useState<Recording | null>(null);
  // The cameras fold away once the walk is over and its recording is in: setting up the replay
  // takes a moment of the page's attention, and the fold should not stutter through it.
  const review = (stage === 'wrap' && recording !== null) || stage === 'debrief' || stage === 'done';
  // Her panel folds away with the cameras; until she has hopped out of it she stays where it was.
  const home = useRect(homeRef, review);
  // the cameras take a little more than half the height, the 3D view the rest
  const camRow = Math.max(0, column.h * 0.55);
  const [where, setWhere] = useState<'home' | 'sim'>('home');
  const [plan, setPlan] = useState<{ title: string; exercises: PlanCard[] } | null>(null);
  const [panelIn, setPanelIn] = useState(false);
  const zone = where === 'home' ? homeZone(home) : simZone(simRect, panelIn);

  // ---------- her voice ----------
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  const talking = useRef(0);
  /** her worried line being said ("Whoa, careful!"), until it has been */
  const worry = useRef<Promise<unknown> | null>(null);
  const say = useCallback(async (text: string, tone?: 'worry') => {
    // she never cuts off her own worried line: anything else waits until it has been said
    // (at most a few seconds, in case the voice hangs)
    if (tone !== 'worry' && worry.current) await Promise.race([worry.current, sleep(9000)]);
    talking.current++;
    const said = melissa.current?.speak(text, tone ? { tone } : undefined) ?? Promise.resolve();
    if (tone === 'worry') {
      const mine = said.catch(() => {});
      worry.current = mine;
      void mine.then(() => {
        if (worry.current === mine) worry.current = null;
      });
    }
    try {
      await said;
    } finally {
      talking.current--;
    }
  }, []);

  // ---------- tap → introduction ----------
  const startIntro = useCallback(async () => {
    if (stageRef.current !== 'idle') return;
    const id = ++run.current;
    go('intro');
    void melissa.current?.perform('wave', 1400);
    for (const line of lines.intro(person.name, getWalkSeconds())) {
      await say(line);
      if (run.current !== id) return;
    }
    go('ready');
  }, [go, say, person.name]);

  // ---------- waiting for the thumbs up: a nudge now and then ----------
  useEffect(() => {
    if (stage !== 'ready') return;
    let n = 0;
    let wasOk = checkPosition(cams.primaryPoseRef.current?.img ?? null).ok;
    let nextAt = performance.now() + 9000 + Math.random() * 4000;
    const id = setInterval(() => {
      const pose = cams.primaryPoseRef.current;
      const p = checkPosition(pose?.img ?? null);
      const now = performance.now();
      if (talking.current > 0) {
        nextAt = Math.max(nextAt, now + 6000);
        wasOk = p.ok;
        return;
      }
      let line: string | null = null;
      if (p.ok && !wasOk) line = lines.ready;
      else if (now >= nextAt) line = !pose ? pick(lines.comeIn, n) : p.advice ? `${p.advice} Then give me a thumbs up.` : pick(lines.reminders, n);
      wasOk = p.ok;
      if (!line) return;
      n++;
      nextAt = now + 10000 + Math.random() * 7000;
      void say(line);
    }, 500);
    return () => clearInterval(id);
  }, [stage, say, cams.primaryPoseRef]);

  // ---------- thumbs up → 3-2-1 → walk ----------
  const [count, setCount] = useState(COUNTDOWN_SECONDS);
  const [elapsed, setElapsed] = useState(0);
  const watch = useRef(new SafetyWatch());
  const moments = useRef<SafetyEvent[]>([]);
  const saidDuring = useRef(new Set<number>());
  /** "Your turn!", then three, two, one said in time with the numbers, then the walk */
  const countIn = useCallback(async () => {
    const id = ++run.current;
    setCount(0);
    go('countdown');
    void melissa.current?.perform('cheer', 1200);
    await say(lines.yourTurn);
    if (run.current !== id) return;
    for (let i = 0; i < COUNTDOWN_SECONDS; i++) {
      setCount(COUNTDOWN_SECONDS - i);
      const beat = sleep(1000);
      void say(lines.count[i] ?? String(COUNTDOWN_SECONDS - i));
      await beat;
      if (run.current !== id) return;
    }
    watch.current = new SafetyWatch();
    moments.current = [];
    saidDuring.current = new Set();
    cams.startCapture();
    setElapsed(0);
    go('walk');
    void say(lines.off);
  }, [go, say, cams]);

  /** the thumbs up (or Space): she shows the walk on the parallel bars, then counts the person in */
  const startCountdown = useCallback(async () => {
    const s = stageRef.current;
    // Space again during her demonstration skips the rest of it
    if (s === 'demo') return void countIn();
    if (s !== 'intro' && s !== 'ready') return;
    const id = ++run.current;
    go('demo');
    // have the countdown's words ready so each lands on its number
    for (const line of [lines.yourTurn, ...lines.count, lines.off]) melissa.current?.prefetch(line);
    const spoken = say(lines.demo);
    await melissa.current?.walkBars();
    if (run.current !== id) return;
    await spoken;
    if (run.current !== id) return;
    void countIn();
  }, [go, say, countIn]);

  const thumbs = useThumbsUp(cams.primaryVideoRef, cams.primaryPoseRef as Parameters<typeof useThumbsUp>[1], {
    enabled: stage === 'ready' || stage === 'intro',
    onConfirmed: () => void startCountdown(),
  });
  const notYetSaid = useRef(0);
  useEffect(() => {
    if (thumbs.phase !== 'not-yet' || stageRef.current !== 'ready' || performance.now() - notYetSaid.current < 10000) return;
    notYetSaid.current = performance.now();
    void say(lines.notThumbsUp);
  }, [thumbs.phase, say]);

  // ---------- the debrief: steps arrive one at a time, she plays each on Next ----------
  const steps = useRef<DebriefStep[]>([]);
  const streamOver = useRef(false);
  const stream = useRef<AbortController | null>(null);
  /** the step she is on (-1 before the first), and one she is waiting for the server to send */
  const [at, setAt] = useState(-1);
  const atRef = useRef(-1);
  const awaited = useRef<number | null>(null);
  const [stepCount, setStepCount] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const [doneCards, setDoneCards] = useState<number[]>([]);
  const [shown, setShown] = useState<DebriefStep | null>(null);
  /** she has finished the step she is on: Next appears, and the debrief moves on by itself soon after */
  const [stepDone, setStepDone] = useState(false);
  /** the furthest step of the debrief shown so far: one gone back to doesn't move on by itself */
  const [furthest, setFurthest] = useState(-1);
  /** where each set of live lines is up to: the next one said is a different one, walk after walk */
  const lineTurn = useRef({ swing: 0, buckle: 0, stumble: 0 });
  const [party, setParty] = useState(false);

  /** the sound of the plan panel being dragged in */
  const scrapeSound = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const audio = new Audio('/sounds/concrete.mp3');
    audio.preload = 'auto';
    audio.volume = 0.8;
    scrapeSound.current = audio;
    return () => audio.pause();
  }, []);
  const scrape = useCallback(() => {
    const audio = scrapeSound.current;
    if (!audio || mutedRef.current) return;
    audio.currentTime = 0;
    void audio.play().catch(() => {});
  }, []);

  /** the plan panel in its place on the right, whatever it was doing */
  const dockPanel = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    panel.style.transition = '';
    panel.style.translate = '';
    setPanelIn(true);
  }, []);

  /** the replayed body's box on the page, so she can stand beside it instead of on it */
  const bodyBox = useCallback((): PageRect | null => {
    const s = sim.current;
    if (!s) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const part of ['trunk', 'hip', 'knee', 'foot'] as const)
      for (const side of ['left', 'right'] as const) {
        const p = s.project(part, side);
        if (!p) continue;
        x0 = Math.min(x0, p.x);
        y0 = Math.min(y0, p.y);
        x1 = Math.max(x1, p.x);
        y1 = Math.max(y1, p.y);
      }
    // (a slim margin: she keeps her own distance, and a fat box leaves her no room on either side)
    return x0 === Infinity ? null : { x: x0 - 16, y: y0 - 40, w: x1 - x0 + 32, h: y1 - y0 + 70 };
  }, []);

  const playStep = useCallback(
    async (i: number) => {
      const step = steps.current[i];
      const m = melissa.current;
      const s = sim.current;
      if (!step || !m) return;
      const id = ++run.current;
      const live = () => run.current === id;
      atRef.current = i;
      setAt(i);
      setShown(step);
      setStepDone(false);
      // read the next line ahead so there is no gap after Next
      const next = steps.current[i + 1];
      if (next) m.prefetch(next.say);
      if (step.kind === 'point' && step.correction) m.prefetch(step.correction.say);
      m.setIdle(false);
      m.pointAt(null);
      s?.setFlare(null);
      s?.setCompare(false);
      setActive(null);
      setParty(false);
      setFurthest((f) => Math.max(f, i));
      // moving on mid-drag must not leave the plan half off the screen, or an exercise unticked
      if (step.kind !== 'plan') dockPanel();
      // back before the plan (Back): it goes away again, and comes back in with its step
      const planAt = steps.current.findIndex((x) => x.kind === 'plan');
      if (planAt < 0 || i < planAt) {
        setPlan(null);
        setPanelIn(false);
      }
      // the exercises ticked off are the ones shown before this step (forward or back)
      else if (i > planAt) setDoneCards(steps.current.slice(planAt + 1, i).flatMap((x) => (x.kind === 'exercise' ? [x.index] : [])));

      if (step.kind === 'intro') {
        s?.setView('angle');
        s?.play(null, 1);
        await say(step.say);
      } else if (step.kind === 'point') {
        const f = step.focus;
        s?.setView(f.view, f.side);
        s?.play([f.t0, f.t1], 0.5);
        // project() hands back one of a few reused points, and bodyBox() uses them all up: keep our own copy
        const spot = { x: 0, y: 0 };
        m.pointAt(
          () => {
            const at = sim.current?.project(f.part, f.side);
            if (!at) return null;
            spot.x = at.x;
            spot.y = at.y;
            return spot;
          },
          { avoid: bodyBox },
        );
        const spoken = say(step.say);
        // the sore spot lights up once her hand is on it; a moment worth freezing is frozen after one slow pass
        await sleep(650);
        if (!live()) return;
        if (f.flare) s?.setFlare({ part: f.part, side: f.side, level: f.flare });
        if (f.pauseAt !== null) {
          await sleep(Math.min(3500, ((f.t1 - f.t0) / 0.5) * 1000));
          if (!live()) return;
          s?.pause(f.pauseAt);
        }
        await spoken;
        // a buckle or a swing-out: the same step done right beside theirs, and how to step instead
        if (step.correction && live()) {
          m.pointAt(null);
          s?.setFlare(null);
          s?.setCompare(true, step.correction.moment);
          s?.play([f.t0, f.t1], 0.4);
          setShown({ ...step, title: step.correction.title, stat: null });
          await say(step.correction.say);
        }
      } else if (step.kind === 'plan') {
        s?.setView('angle');
        s?.play(null, 1);
        setDoneCards([]);
        setPlan({ title: step.title, exercises: step.exercises });
        await frame();
        await frame();
        if (!live()) return;
        const box = rectOf(simRef.current);
        const panel = panelRef.current;
        if (box && panel) {
          const dock = box.x + box.w - 16 - panelWidth(box);
          // tow() is given where her HAND goes; she stands a little below and beside it
          const grip = box.y + box.h - 12 - NEXT_BAR - 160;
          const spoken = say(step.say);
          let dragging = false;
          await m.tow({ x: box.x + box.w - 30, y: grip }, { x: Math.max(box.x + 130, dock - 14), y: grip }, (hand) => {
            if (!live()) return;
            // the panel scrapes across the floor as she hauls it in
            if (!dragging) {
              dragging = true;
              scrape();
            }
            // (Tailwind's translate-x-* sets the `translate` property, so follow her hand with the same one)
            panel.style.transition = 'none';
            panel.style.translate = `${Math.max(0, hand.x + 10 - dock)}px 0`;
          });
          if (!live()) return;
          dockPanel();
          await spoken;
        } else await say(step.say);
      } else if (step.kind === 'exercise') {
        setPanelIn(true);
        setActive(step.index);
        const spoken = say(step.say);
        await m.perform(step.demo, 5200);
        if (!live()) return;
        await spoken;
        if (live()) setDoneCards((d) => (d.includes(step.index) ? d : [...d, step.index]));
      } else {
        setParty(true);
        void m.perform('cheer', 1600);
        await say(step.say);
        if (live()) go('done');
      }
      if (live()) {
        m.setIdle(true);
        setStepDone(true);
      }
    },
    [say, go, dockPanel, bodyBox, scrape],
  );

  /** play step i, or wait for it (she thinks) when the server has not sent it yet */
  const showStep = useCallback(
    (i: number) => {
      if (steps.current[i]) {
        awaited.current = null;
        void playStep(i);
      } else if (streamOver.current) {
        go('done');
      } else {
        awaited.current = i;
        void melissa.current?.perform('think', 2500);
      }
    },
    [playStep, go],
  );

  const onLine = useCallback(
    (line: DebriefStreamLine) => {
      if (line.type === 'step') {
        steps.current.push(line.step);
        setStepCount(steps.current.length);
        const i = steps.current.length - 1;
        // the first lines are fetched ahead; later ones as she gets near them
        if (i <= 1 || i === atRef.current + 1) melissa.current?.prefetch(line.step.say);
        if (awaited.current === i) showStep(i);
      } else if (line.type === 'done' || line.type === 'error') {
        streamOver.current = true;
        if (awaited.current !== null && !steps.current[awaited.current]) {
          awaited.current = null;
          go('done');
        }
      }
    },
    [showStep, go],
  );

  const next = useCallback(() => {
    if (stageRef.current !== 'debrief') return;
    melissa.current?.stop();
    showStep(atRef.current + 1);
  }, [showStep]);
  /** the step before, said and shown again (from the end too) */
  const back = useCallback(() => {
    const s = stageRef.current;
    if ((s !== 'debrief' && s !== 'done') || atRef.current <= 0) return;
    melissa.current?.stop();
    if (s === 'done') go('debrief');
    showStep(atRef.current - 1);
  }, [showStep, go]);
  // a step that has been said moves on by itself after a moment (Next or Space is still quicker),
  // unless it was gone back to: then it waits for Next
  useEffect(() => {
    if (stage !== 'debrief' || !stepDone || at < furthest) return;
    const id = setTimeout(next, AUTO_NEXT_MS);
    return () => clearTimeout(id);
  }, [stage, stepDone, at, furthest, next]);

  // ---------- the end of the walk ----------
  const finish = useCallback(async () => {
    const id = ++run.current;
    go('wrap');
    const spoken = say(lines.wrap(person.name));
    const result = await cams.finishCapture();
    if (run.current !== id) return;
    if (!result.recording) {
      await spoken;
      if (run.current !== id) return;
      go('ready');
      void say(result.problem ?? "I couldn't see your legs clearly enough to review that walk. Let's try once more.", 'worry');
      return;
    }
    steps.current = [];
    streamOver.current = false;
    awaited.current = null;
    atRef.current = -1;
    setFurthest(-1);
    setAt(-1);
    setStepCount(0);
    setShown(null);
    setRecording(result.recording);
    stream.current?.abort();
    const abort = new AbortController();
    stream.current = abort;
    streamLiveDebrief(result.recording, { events: moments.current, focus: reviewFocus(), signal: abort.signal, onLine }).catch((e: unknown) => {
      if (!abort.signal.aborted) onLine({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    });
    // while she says "let's look at it together" the cameras fold away and the replay grows
    await Promise.all([spoken, sleep(900)]);
    if (run.current !== id) return;
    const box = rectOf(simRef.current);
    if (box) await melissa.current?.setZone(landing(box), { hop: true });
    if (run.current !== id) return;
    setWhere('sim');
    go('debrief');
    if (streamOver.current && !steps.current.length) {
      void say("I couldn't get my notes together just now. Let's walk again in a moment.", 'worry');
      go('done');
      return;
    }
    showStep(0);
  }, [go, say, cams, person.name, onLine, showStep]);

  // ---------- the walk ----------
  useEffect(() => {
    if (stage !== 'walk') return;
    // the length set when the walk starts; changing the setting mid-walk waits for the next one
    const total = getWalkSeconds();
    const during = lines.during(total);
    const stopFrames = cams.onCaptureFrame((f) => watch.current.add(f));
    let lastCheck = 0;
    let lastBuckleCheck = 0;
    let lastWorry = -99;
    let lastBuckleLine = -99;
    let swingCalls = 0; // this walk's swing-out callouts (the lines themselves rotate across walks)
    let lastSwingLine = -99;
    let over = false;
    // the buckle and swing-out lines are said the moment they're needed: have the voice ready
    const turn = lineTurn.current;
    for (let k = 0; k < 2; k++) {
      melissa.current?.prefetch(pick(lines.giveWay, turn.buckle + k));
      melissa.current?.prefetch(pick(lines.stumble, turn.stumble + k));
    }
    for (let k = 0; k < SWING_OUT_CALLS; k++) melissa.current?.prefetch(pick(lines.swingOut, turn.swing + k));
    /** react to one safety event; false when the walk is over (a fall) */
    const react = (e: SafetyEvent, t: number) => {
      if (e.kind === 'fall') {
        over = true;
        clearInterval(id);
        moments.current.push(e);
        run.current++;
        go('safety');
        void say(lines.fall, 'worry');
        return false;
      }
      if (e.kind !== 'lost') moments.current.push(e);
      if (e.kind === 'swing-out') {
        // a word of coaching: not over a worried line, and only now and then
        if (worry.current || swingCalls >= SWING_OUT_CALLS || t - lastSwingLine < SWING_OUT_GAP_S || t - lastWorry < 4 || t - lastBuckleLine < BUCKLE_REPEAT_S) return true;
        lastSwingLine = t;
        swingCalls++;
        void say(pick(lines.swingOut, lineTurn.current.swing++));
        for (const d of during) if (d.at > t && d.at < t + 4) saidDuring.current.add(d.at);
        return true;
      }
      // already saying "careful!": that line is finished, not started over
      if (worry.current) return true;
      if (e.kind === 'give-way') {
        // a buckle cuts in over anything she's saying (speak() hushes the current line), but
        // not over her own buckle line a moment ago
        if (t - lastBuckleLine < BUCKLE_REPEAT_S) return true;
        lastBuckleLine = t;
      } else if (t - lastWorry < 7) {
        // one worried line at a time: a stumble and a buckle a second apart are the same scare
        return true;
      }
      lastWorry = t;
      // a different line each time (buckles and stumbles each in turn)
      void say(e.kind === 'lost' ? lines.lost : e.kind === 'give-way' ? pick(lines.giveWay, lineTurn.current.buckle++) : pick(lines.stumble, lineTurn.current.stumble++), 'worry');
      // a worried word takes the place of the next bit of encouragement
      for (const d of during) if (d.at > t && d.at < t + 5) saidDuring.current.add(d.at);
      return true;
    };
    const id = setInterval(() => {
      if (over) return;
      const t = cams.captureElapsed();
      if (t >= total) {
        over = true;
        clearInterval(id);
        void finish();
        return;
      }
      setElapsed(t);
      // safety first: worried words interrupt encouragement
      if (t - lastCheck >= 1) {
        lastCheck = t;
        for (const e of watch.current.check(t)) if (!react(e, t)) return;
      }
      // knee buckles and swing-outs: the walk so far is built and checked off the page (the recording worker)
      if (t - lastBuckleCheck >= BUCKLE_CHECK_S) {
        lastBuckleCheck = t;
        void cams.checkForm().then((form) => {
          if (over || !form) return;
          const now = cams.captureElapsed();
          for (const e of watch.current.buckleEvents(form.buckles)) if (!react(e, now)) return;
          for (const e of watch.current.swingOutEvents(form.swingOuts)) if (!react(e, now)) return;
        });
      }
      for (const d of during) {
        if (t >= d.at && !saidDuring.current.has(d.at)) {
          saidDuring.current.add(d.at);
          // (skipped rather than said late when she is busy being worried)
          if (!worry.current) void say(d.text);
        }
      }
    }, 200);
    return () => {
      over = true;
      clearInterval(id);
      stopFrames();
    };
  }, [stage, cams, finish, go, say]);

  const stopWalk = () => {
    run.current++;
    cams.cancelCapture();
    go('ready');
    void say(lines.stopped);
  };

  /** back to the cameras for another walk */
  const again = useCallback(async () => {
    run.current++;
    stream.current?.abort();
    melissa.current?.stop();
    melissa.current?.pointAt(null);
    melissa.current?.setIdle(true);
    sim.current?.setFlare(null);
    cams.cancelCapture();
    setPlan(null);
    setPanelIn(false);
    setActive(null);
    setShown(null);
    setStepDone(false);
    setParty(false);
    scrapeSound.current?.pause();
    setRecording(null);
    const id = run.current;
    go('ready');
    // her panel and the cameras unfold first, so she has somewhere to land
    await sleep(780);
    if (run.current !== id) return;
    const box = rectOf(homeRef.current);
    if (box) await melissa.current?.setZone(homeZone(box), { hop: true });
    setWhere('home');
    void say(lines.again);
  }, [go, say, cams]);

  // leaving the page: stop the stream and her voice
  useEffect(
    () => () => {
      run.current++;
      stream.current?.abort();
    },
    [],
  );

  // ` (backtick): mode 2, the swing-out-only review, on or off (nothing on screen; the console says which)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '`' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement)?.closest('input, select, textarea')) return;
      const next = reviewFocus() === 'swing-outs' ? 'all' : 'swing-outs';
      try {
        localStorage.setItem(FOCUS_KEY, next);
      } catch {
        /* private mode: stays as it was */
      }
      console.info(`Mode 2 (swing-out-only review): ${next === 'swing-outs' ? 'on' : 'off'}`);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Space or Enter: hello, start without a thumbs up, next step
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Enter does what Space does (skips the thumbs up), except on a button, where it clicks it
      const enter = e.key === 'Enter' && !(e.target as HTMLElement)?.closest('button');
      if ((e.code !== 'Space' && !enter) || e.repeat || (e.target as HTMLElement)?.closest('input, select, textarea')) return;
      const s = stageRef.current;
      if (s === 'idle') void startIntro();
      else if (s === 'intro' || s === 'ready' || s === 'demo') void startCountdown();
      else if (s === 'debrief') next();
      else return;
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur?.();
    };
    // ← / →: back and on through the debrief
    const onArrow = (e: KeyboardEvent) => {
      if (e.repeat || (e.target as HTMLElement)?.closest('input, select, textarea')) return;
      if (e.key === 'ArrowLeft') back();
      else if (e.key === 'ArrowRight' && stageRef.current === 'debrief') next();
      else return;
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur?.();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keydown', onArrow);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keydown', onArrow);
    };
  }, [startIntro, startCountdown, next, back]);

  const onTap = () => {
    const s = stageRef.current;
    if (s === 'idle') void startIntro();
    else if (s === 'ready' && talking.current === 0) void say(pick(lines.reminders, Math.floor(Math.random() * 4)));
    else if (talking.current === 0) void melissa.current?.perform('wave', 1200);
  };

  const prosthetic = person.limb?.side ?? null;
  // P swaps the leg drawn in the 3D view between a prosthesis and a natural leg, at any time.
  // It only changes the picture (undefined = draw what the profile says).
  const [look, setLook] = useState<'left' | 'right' | null | undefined>(undefined);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'p' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || (e.target instanceof Element && e.target.closest('input, select, textarea'))) return;
      setLook((now) => ((now === undefined ? prosthetic : now) ? null : (prosthetic ?? 'left')));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [prosthetic]);
  const level = person.limb?.level === 'transfemoral' ? 'above-knee' : 'below-knee';
  const point = shown?.kind === 'point' ? shown : null;

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-[#f7f5f1] p-3 md:flex-row md:p-5">
      {/* Melissa's panel. She is drawn on a layer above the page and roams this space; the panel
          folds away when the replay takes over the whole screen. */}
      <div
        ref={homeRef}
        aria-hidden
        className={`shrink-0 overflow-hidden rounded-3xl transition-[width,height,margin,opacity] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
          review ? 'h-0 opacity-0 md:h-full md:w-0' : 'mb-3 h-[32%] opacity-100 md:mr-5 md:mb-0 md:h-full md:w-[32%]'
        }`}
        style={{
          background:
            'radial-gradient(circle at 50% 54%, rgba(255,255,255,0.6) 0, rgba(255,255,255,0) 58%), repeating-radial-gradient(circle at 50% 54%, rgba(94,129,172,0.07) 0 1.5px, transparent 1.5px 96px), linear-gradient(180deg, #dce9f9, #d2e2f6)',
        }}
      />

      <div className="flex min-h-0 min-w-0 flex-1">
       <div ref={columnRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* the two cameras: fold away when the walk is over */}
        <div
          className={`relative flex shrink-0 gap-3 transition-[height,opacity,margin] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none md:gap-5 ${review ? 'pointer-events-none opacity-0' : 'mb-3 opacity-100 md:mb-5'}`}
          style={{ height: review ? 0 : camRow }}
          aria-hidden={review}
        >
          <CameraTile index={0} cam={cams.cams[0]} videoRef={cams.videoRefs[0]} overlayRef={cams.overlayRefs[0]} className="h-full min-w-0 flex-1" />
          <CameraTile index={1} cam={cams.cams[1]} videoRef={cams.videoRefs[1]} overlayRef={cams.overlayRefs[1]} className="h-full min-w-0 flex-1" />
          <CameraOverlay stage={stage} count={count} elapsed={elapsed} checking={thumbs.phase === 'checking'} onStop={stopWalk} />
        </div>

        {/* the 3D body: live under the cameras, then the replay she talks over */}
        <div ref={simRef} className="relative min-h-0 flex-1 overflow-hidden rounded-3xl bg-ink">
          <SimStage ref={sim} mode={review && recording ? 'replay' : 'live'} feed={cams.feed} recording={recording} prosthetic={prosthetic} look={look} level={level} className="absolute inset-0" />

          {point && stage === 'debrief' && (
            <div key={at} className="pointer-events-none absolute top-4 left-1/2 flex max-w-[calc(100%-22rem)] -translate-x-1/2 animate-rise-in items-center gap-3 overflow-hidden rounded-2xl whitespace-nowrap bg-white/10 px-4 py-2.5 text-white backdrop-blur-md [animation-duration:400ms]">
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${point.tone === 'positive' ? 'bg-emerald-400' : point.focus.flare === 2 ? 'bg-red-500' : 'bg-orange-400'}`} />
              <span className="text-sm font-semibold">{point.title}</span>
              {point.correction && point.title === point.correction.title && (
                // the two bodies on the stage: theirs, and the same step done right beside it
                <span className="flex items-center gap-3 text-sm text-white/75">
                  <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-[#a3be8c]" />You</span>
                  <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-[#b48ead]" />Done right</span>
                </span>
              )}
              {point.stat && (
                <span className="text-sm text-white/75">
                  {point.stat.label} <span className="font-semibold text-white">{point.stat.value}</span>
                  {point.stat.delta && <span className="ml-1.5 rounded-full bg-white/15 px-2 py-0.5 text-xs">{point.stat.delta}</span>}
                </span>
              )}
            </div>
          )}

          {(stage === 'debrief' || stage === 'done') && (
            <div className="absolute bottom-4 left-0 flex animate-fade-in items-center justify-center gap-4 transition-[right] duration-300" style={{ right: panelIn ? panelWidth(simRect) + 16 : 0 }}>
              <ol className="flex items-center gap-1.5" aria-label={`Step ${at + 1} of ${stepCount}`}>
                {Array.from({ length: Math.max(stepCount, at + 1) }, (_, i) => (
                  <li key={i} className={`h-1.5 rounded-full transition-all duration-300 ${i === at ? 'w-6 bg-white' : i < at ? 'w-1.5 bg-white/60' : 'w-1.5 bg-white/25'}`} />
                ))}
              </ol>
              {at > 0 && (
                <button onClick={back} aria-label="Back" className="rounded-full bg-white/15 px-4 py-2.5 text-base font-semibold whitespace-nowrap text-white backdrop-blur-md transition hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white active:scale-95">
                  Back <span className="ml-1 text-xs font-normal text-white/60">←</span>
                </button>
              )}
              {stage === 'debrief' ? (
                stepDone && (
                  <button key={at} onClick={next} className="relative animate-fade-in overflow-hidden rounded-full bg-white px-6 py-2.5 text-base font-semibold whitespace-nowrap text-ink shadow-lg transition [animation-duration:250ms] hover:bg-frost focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white active:scale-95">
                    {/* fills up over the three seconds before it moves on by itself */}
                    {at >= furthest && <span aria-hidden className="absolute inset-0 origin-left animate-fill bg-frost/60 motion-reduce:hidden" />}
                    <span className="relative">
                      Next <span className="ml-1 text-xs font-normal text-ink-soft">Space</span>
                    </span>
                  </button>
                )
              ) : (
                <button onClick={() => void again()} className="rounded-full bg-white px-6 py-2.5 text-base font-semibold whitespace-nowrap text-ink shadow-lg transition hover:bg-frost focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white active:scale-95">
                  Walk again
                </button>
              )}
            </div>
          )}

          {stage === 'safety' && (
            <div className="absolute inset-x-0 bottom-4 flex flex-wrap justify-center gap-3">
              <button onClick={() => void again()} className="rounded-full bg-white px-5 py-2 text-sm font-semibold text-ink shadow-lg">
                I'm okay, start over
              </button>
              {elapsed >= MIN_REVIEW_S && (
                <button onClick={() => void finish()} className="rounded-full border-2 border-white/70 px-5 py-2 text-sm font-semibold text-white">
                  Review what I walked
                </button>
              )}
            </div>
          )}
        </div>
       </div>
      </div>

      {/* this week's plan: she drags it in from the right edge */}
      {plan && (
        <div
          ref={panelRef}
          className="fixed z-30 translate-x-[120vw] transition-transform duration-300 ease-out data-[in=true]:translate-x-0"
          data-in={panelIn}
          style={{ left: simRect.x + simRect.w - 16 - panelWidth(simRect), top: simRect.y + 16, width: panelWidth(simRect), height: Math.max(200, simRect.h - 32) }}
        >
          <PlanPanel title={plan.title} exercises={plan.exercises} active={active} done={doneCards} className="h-full w-full" />
        </div>
      )}

      {(home.w > 0 || review) && <Melissa ref={melissa} zone={zone} onTap={onTap} hint={stage === 'idle' ? 'Tap Melissa to say hello' : null} />}

      <div className="absolute top-6 left-6 z-40 flex items-center gap-2.5 md:top-9 md:left-9">
        <Link to="/" aria-label="Back to home" className={PILL}>
          <svg viewBox="0 0 20 20" className="size-4" fill="none" aria-hidden>
            <path d="M12.5 4.5 7 10l5.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Home
        </Link>
        <button
          onClick={() => {
            melissa.current?.setMuted(!muted);
            mutedRef.current = !muted;
            if (!muted) scrapeSound.current?.pause();
            setMuted(!muted);
          }}
          aria-pressed={muted}
          className={PILL}
        >
          <svg viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M3.5 8v4h3l4 3.5v-11L6.5 8z" fill="currentColor" />
            {muted ? <path d="m13.5 8 4 4m0-4-4 4" /> : <path d="M13.5 7.5a3.5 3.5 0 0 1 0 5M15.5 5.5a6.5 6.5 0 0 1 0 9" />}
          </svg>
          {muted ? 'Unmute' : 'Mute'}
        </button>
      </div>

      {party && <Celebration onDone={() => setParty(false)} />}

      {/* avatar picker and voice tuning: press "s". (The moves it lists are the boxed avatars'; Melissa
          here acts out the ones she knows.) */}
      <DevSettings onSpeak={(text) => void melissa.current?.speak(text)} onMove={(move) => MOVES.has(move) && void melissa.current?.perform(move as MelissaMove)} />
    </div>
  );
}

// ---------- pieces ----------

/** the moves Melissa can act out when asked from the developer settings */
const MOVES = new Set<string>(['squat', 'balance', 'heel-raise', 'side-step', 'march', 'weight-shift', 'stretch', 'step-up', 'cheer', 'wave', 'nod', 'think', 'peek']);

const PILL =
  'inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-medium text-ink shadow-[0_2px_10px_rgba(46,52,64,0.12)] transition hover:bg-tide-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide active:scale-95';

const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/** what sits over the camera row: the 3-2-1, the recording timer, the thumbs-up check */
function CameraOverlay({ stage, count, elapsed, checking, onStop }: { stage: Stage; count: number; elapsed: number; checking: boolean; onStop: () => void }) {
  const total = useSyncExternalStore(onWalkSeconds, getWalkSeconds);
  return (
    <div className="pointer-events-none absolute inset-0">
      {stage === 'countdown' && count > 0 && (
        <div className="absolute inset-0 grid place-items-center">
          <span key={count} className="grid size-52 animate-rise-in place-items-center rounded-full bg-black/55 text-[8.5rem] leading-none font-bold text-white backdrop-blur-sm [animation-duration:300ms]">
            {count}
          </span>
        </div>
      )}
      {stage === 'walk' && (
        <>
          <div className="absolute top-3 right-20 flex items-center gap-2 rounded-full bg-black/65 px-3.5 py-1.5 font-mono text-sm text-white backdrop-blur">
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" />
            {clock(elapsed)} / {clock(total)}
          </div>
          <div className="absolute inset-x-6 bottom-3 h-1.5 overflow-hidden rounded-full bg-white/25">
            <div className="h-full rounded-full bg-red-500 transition-[width] duration-200 ease-linear" style={{ width: `${Math.min(100, (elapsed / total) * 100)}%` }} />
          </div>
          <button onClick={onStop} className="pointer-events-auto absolute top-3 right-3 rounded-full bg-black/65 px-3.5 py-1.5 text-sm font-medium text-white backdrop-blur transition hover:bg-black/80">
            Stop
          </button>
        </>
      )}
      {(stage === 'ready' || stage === 'intro') && checking && (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 animate-fade-in rounded-full bg-black/65 px-4 py-1.5 text-sm text-white backdrop-blur [animation-duration:200ms]">Checking your thumbs up…</div>
      )}
    </div>
  );
}
