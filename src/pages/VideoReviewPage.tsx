import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useLocation } from 'react-router';
import { BackButton } from '@/components/BackButton';
import { POSE_JOINTS, type Review, type VideoPoses } from '@/assess/assessVideo';
import { takeOver } from '@/assess/handoff';
import { WHAT_I_NEED, type Rejection } from '@/assess/walkCheck';
import type { BodyPart, DebriefSide, DebriefStep, PlanCard } from '@/coach/liveDebriefTypes';
import { Celebration } from '@/live/Celebration';
import { Melissa } from '@/live/Melissa';
import { PlanPanel } from '@/live/PlanPanel';
import SimStage, { type SimStageHandle } from '@/live/SimStage';
import type { MelissaHandle, PagePoint, PageRect } from '@/live/types';
import { LivePoseFeed } from '@/pose/liveLift';

/**
 * /assess/review: Melissa goes through an uploaded video the way she goes through a walk on
 * /live, with the video and the 3D replay of it side by side, in step:
 *   - the 3D replay keeps the time; the video follows it (same stretch, same slow motion,
 *     frozen on the same moment), so the two can be compared frame for frame
 *   - for each thing she noticed she points at the joint in the video, a ring marks the same
 *     joint in both views, a line joins the two, and the 3D body glows where it went wrong
 *   - a knee buckle or a swing-out is then shown done right: a second body beside the walker's
 *     own in the 3D view, while she says how to step instead
 *   - she drags this week's plan in from the right and acts out each exercise
 *
 * When the video is not a walk she can review, she says so, and why, and what she needs.
 */

export default function VideoReviewPage() {
  const location = useLocation();
  const done = takeOver((location.state as { id?: unknown } | null)?.id);

  if (!done) return <MissingRecording />;
  return done.result.kind === 'review' ? (
    <ReviewScreen videoUrl={done.videoUrl} fileName={done.fileName} review={done.result} />
  ) : (
    <RejectedScreen videoUrl={done.videoUrl} fileName={done.fileName} rejection={done.result} />
  );
}

// ---------------------------------------------------------------- layout helpers

/** 75 → "1:15" */
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
/** once she has finished a step, how long before it moves on by itself (as on /live) */
const AUTO_NEXT_MS = 3000;
/** room for the plan panel on the right of the 3D view (as on /live) */
const panelWidth = (sim: PageRect) => Math.round(Math.min(400, Math.max(280, sim.w * 0.42)));

/** an element's place on the page, kept up to date as the layout moves */
function useRect(ref: RefObject<HTMLElement | null>): PageRect {
  const [rect, setRect] = useState<PageRect>({ x: 0, y: 0, w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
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
  }, [ref]);
  return rect;
}

const rectOf = (el: HTMLElement | null): PageRect | null => {
  if (!el) return null;
  const b = el.getBoundingClientRect();
  return { x: b.left, y: b.top, w: b.width, h: b.height };
};

/** where the picture is inside a <video> drawn with object-contain (page coordinates) */
function pictureBox(video: HTMLVideoElement): PageRect | null {
  const b = video.getBoundingClientRect();
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || !b.width) return null;
  const s = Math.min(b.width / vw, b.height / vh);
  return { x: b.left + (b.width - vw * s) / 2, y: b.top + (b.height - vh * s) / 2, w: vw * s, h: vh * s };
}

/** all of a box she may stand in */
const fullZone = (box: PageRect): PageRect => ({ x: box.x + 12, y: box.y + 12, w: Math.max(140, box.w - 24), h: Math.max(140, box.h - 24) });

const PILL =
  'inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-medium text-ink shadow-[0_2px_10px_rgba(46,52,64,0.12)] transition hover:bg-tide-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide active:scale-95';

function TopBar({ muted, onMute }: { muted: boolean; onMute: () => void }) {
  return (
    <div className="absolute top-6 left-6 z-40 flex items-center gap-2.5 md:top-9 md:left-9">
      <Link to="/assess" aria-label="Back to video assessment" className={PILL}>
        <svg viewBox="0 0 20 20" className="size-4" fill="none" aria-hidden>
          <path d="M12.5 4.5 7 10l5.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        New video
      </Link>
      <button onClick={onMute} aria-pressed={muted} className={PILL}>
        <svg viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M3.5 8v4h3l4 3.5v-11L6.5 8z" fill="currentColor" />
          {muted ? <path d="m13.5 8 4 4m0-4-4 4" /> : <path d="M13.5 7.5a3.5 3.5 0 0 1 0 5M15.5 5.5a6.5 6.5 0 0 1 0 9" />}
        </svg>
        {muted ? 'Unmute' : 'Mute'}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- the walker in the video

const SOCKET_ALONG: Record<string, [number, number, number]> = {
  // [from joint, to joint, how far along] of hip, knee, ankle: where the socket sits on the prosthetic leg
  transfemoral: [0, 1, 0.55],
  transtibial: [1, 2, 0.3],
  rotationplasty: [1, 2, 0.3],
  unknown: [1, 2, 0.4],
};

/** the walker's joints in the video at time t (0-1 of the frame), from the nearest tracked frame */
function jointsAt(poses: VideoPoses, t: number): ((j: number) => PagePoint | null) | null {
  const n = poses.t.length;
  if (!n) return null;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (poses.t[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  const K = POSE_JOINTS.length;
  for (let d = 0; d <= 6; d++)
    for (const i of [lo - d, lo + d]) {
      if (i < 0 || i >= n || Math.abs(poses.t[i] - t) > 0.4) continue;
      const any = Array.from({ length: K }, (_, k) => poses.xy[(i * K + k) * 2]).some(Number.isFinite);
      if (!any) continue;
      return (j) => {
        const k = POSE_JOINTS.indexOf(j as (typeof POSE_JOINTS)[number]);
        const x = poses.xy[(i * K + k) * 2];
        const y = poses.xy[(i * K + k) * 2 + 1];
        return k >= 0 && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
      };
    }
  return null;
}

const LEG_IDX: Record<DebriefSide, [number, number, number, number, number]> = {
  // hip, knee, ankle, heel, toe
  left: [23, 25, 27, 29, 31],
  right: [24, 26, 28, 30, 32],
};
const mix = (a: PagePoint, b: PagePoint, f: number): PagePoint => ({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f });
const average = (ps: (PagePoint | null)[]): PagePoint | null => {
  const ok = ps.filter((p): p is PagePoint => !!p);
  return ok.length ? { x: ok.reduce((s, p) => s + p.x, 0) / ok.length, y: ok.reduce((s, p) => s + p.y, 0) / ok.length } : null;
};

/** a body part (0-1 of the frame) at time t */
function partAt(poses: VideoPoses, t: number, part: BodyPart, side: DebriefSide | null, level: string): PagePoint | null {
  const at = jointsAt(poses, t);
  if (!at) return null;
  const leg = (s: DebriefSide): PagePoint | null => {
    const [hip, knee, ankle, heel, toe] = LEG_IDX[s].map(at);
    switch (part) {
      case 'hip':
        return hip;
      case 'knee':
        return knee;
      case 'ankle':
        return ankle;
      case 'foot':
        return average([heel, toe]) ?? ankle;
      case 'socket': {
        const [a, b, f] = SOCKET_ALONG[level] ?? SOCKET_ALONG.unknown;
        const ends = [hip, knee, ankle];
        return ends[a] && ends[b] ? mix(ends[a]!, ends[b]!, f) : knee;
      }
      default:
        return null;
    }
  };
  if (part === 'trunk') {
    const shoulders = average([at(11), at(12)]);
    const hips = average([at(23), at(24)]);
    return shoulders && hips ? mix(shoulders, hips, 0.4) : (shoulders ?? hips);
  }
  return side ? leg(side) : average([leg('left'), leg('right')]);
}

/** the walker's box (0-1 of the frame) at time t */
function bodyAt(poses: VideoPoses, t: number): PageRect | null {
  const at = jointsAt(poses, t);
  if (!at) return null;
  const pts = POSE_JOINTS.map(at).filter((p): p is PagePoint => !!p);
  if (!pts.length) return null;
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  return { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
}

/** a ring that marks a joint; placed every frame by the page */
function Spot({ spotRef }: { spotRef: RefObject<HTMLDivElement | null> }) {
  return (
    <div ref={spotRef} aria-hidden className="pointer-events-none fixed top-0 left-0 z-20 opacity-0 transition-opacity duration-300">
      <span className="absolute -top-6 -left-6 size-12 animate-ping rounded-full border-4 [border-color:var(--spot)] opacity-60" />
      <span className="absolute -top-5 -left-5 size-10 rounded-full border-[3px] [border-color:var(--spot)] shadow-[0_0_18px_var(--spot)]" />
    </div>
  );
}

const placeSpot = (el: HTMLDivElement | null, p: PagePoint | null, color: string) => {
  if (!el) return;
  if (!p) {
    el.style.opacity = '0';
    return;
  }
  el.style.opacity = '1';
  el.style.transform = `translate(${p.x}px, ${p.y}px)`;
  el.style.setProperty('--spot', color);
};

// ---------------------------------------------------------------- the review

type Phase = 'playing' | 'done';

function ReviewScreen({ videoUrl, fileName, review }: { videoUrl: string; fileName: string; review: Review }) {
  const { steps, offset, poses, person, recording } = review;
  const level = person.limb?.level ?? 'unknown';
  const prosthetic = person.limb?.side ?? null;
  const bodyLevel = level === 'transfemoral' ? 'above-knee' : 'below-knee';
  const [feed] = useState(() => new LivePoseFeed());

  const stageRef = useRef<HTMLDivElement>(null);
  const simRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const videoSpot = useRef<HTMLDivElement>(null);
  const simSpot = useRef<HTMLDivElement>(null);
  const link = useRef<SVGLineElement>(null);
  const melissa = useRef<MelissaHandle>(null);
  const sim = useRef<SimStageHandle>(null);
  const stage = useRect(stageRef);
  const simRect = useRect(simRef);

  const [videoFailed, setVideoFailed] = useState(false);
  const [phase, setPhase] = useState<Phase>('playing');
  const [at, setAt] = useState(-1);
  const atRef = useRef(-1);
  const [shown, setShown] = useState<DebriefStep | null>(null);
  const [stepDone, setStepDone] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [plan, setPlan] = useState<{ title: string; exercises: PlanCard[] } | null>(null);
  const [panelIn, setPanelIn] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const [doneCards, setDoneCards] = useState<number[]>([]);
  const [party, setParty] = useState(false);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  const run = useRef(0);
  /** the joint being talked about, marked in both views */
  const spot = useRef<{ part: BodyPart; side: DebriefSide | null; color: string } | null>(null);
  /** the speed the 3D replay was last asked to play at (the video follows it) */
  const speed = useRef(1);

  /** the sound of the plan panel being dragged in */
  const scrapeSound = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const audio = new Audio('/sounds/concrete.mp3');
    audio.preload = 'auto';
    audio.volume = 0.8;
    scrapeSound.current = audio;
    return () => audio.pause();
  }, []);

  /** a body part in the video, on the page, now */
  const projectVideo = useCallback(
    (part: BodyPart, side: DebriefSide | null): PagePoint | null => {
      const v = videoRef.current;
      if (!v) return null;
      const box = pictureBox(v);
      const p = box && partAt(poses, v.currentTime, part, side, level);
      return box && p ? { x: box.x + p.x * box.w, y: box.y + p.y * box.h } : null;
    },
    [poses, level],
  );
  /** the walker in the video, on the page: she stands beside it rather than on it */
  const videoBody = useCallback((): PageRect | null => {
    const v = videoRef.current;
    if (!v) return null;
    const box = pictureBox(v);
    const b = box && bodyAt(poses, v.currentTime);
    return box && b ? { x: box.x + b.x * box.w - 16, y: box.y + b.y * box.h - 40, w: b.w * box.w + 32, h: b.h * box.h + 70 } : null;
  }, [poses]);

  // every frame: the video follows the 3D replay's clock, and the rings follow the joint in both
  useEffect(() => {
    let raf = requestAnimationFrame(function draw() {
      const v = videoRef.current;
      const s = sim.current;
      if (v && s && v.readyState >= 1) {
        const want = Math.min(Math.max(0, s.time() + offset), v.duration || Infinity);
        if (s.playing()) {
          if (v.playbackRate !== speed.current) v.playbackRate = speed.current;
          if (v.paused) void v.play().catch(() => {});
          // a loop of the replay starting over, or drift: catch up in one jump
          if (Math.abs(v.currentTime - want) > 0.2) v.currentTime = want;
        } else {
          if (!v.paused) v.pause();
          if (Math.abs(v.currentTime - want) > 0.02 && !v.seeking) v.currentTime = want;
        }
      }
      const at = spot.current;
      const pv = at ? projectVideo(at.part, at.side) : null;
      const ps3 = at && s ? s.project(at.part, at.side) : null;
      // (project() hands back a reused point: copy it before anything else asks)
      const p3 = ps3 ? { x: ps3.x, y: ps3.y } : null;
      placeSpot(videoSpot.current, pv, at?.color ?? '');
      placeSpot(simSpot.current, p3, at?.color ?? '');
      const line = link.current;
      if (line) {
        if (pv && p3 && at) {
          line.setAttribute('x1', String(pv.x));
          line.setAttribute('y1', String(pv.y));
          line.setAttribute('x2', String(p3.x));
          line.setAttribute('y2', String(p3.y));
          line.style.stroke = at.color;
          line.style.opacity = '0.85';
        } else line.style.opacity = '0';
      }
      raf = requestAnimationFrame(draw);
    });
    return () => cancelAnimationFrame(raf);
  }, [offset, projectVideo]);

  /** the plan panel in its place on the right, whatever it was doing */
  const dockPanel = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    panel.style.transition = '';
    panel.style.translate = '';
    setPanelIn(true);
  }, []);

  const playStep = useCallback(
    async (i: number) => {
      const step = steps[i];
      const m = melissa.current;
      const s = sim.current;
      if (!step || !m) return;
      const id = ++run.current;
      const live = () => run.current === id;
      const play = (range: [number, number] | null, rate: number) => {
        speed.current = rate;
        s?.play(range, rate);
      };
      m.stop();
      atRef.current = i;
      setAt(i);
      setShown(step);
      setStepDone(false);
      setPhase('playing');
      const next = steps[i + 1];
      if (next) m.prefetch(next.say);
      if (step.kind === 'point' && step.correction) m.prefetch(step.correction.say);
      m.setIdle(false);
      m.pointAt(null);
      spot.current = null;
      s?.setFlare(null);
      s?.setCompare(false);
      setComparing(false);
      setActive(null);
      // moving on mid-drag must not leave the plan half off the screen, or an exercise unticked
      if (step.kind !== 'plan') dockPanel();
      const before = steps[i - 1];
      if (before?.kind === 'exercise') setDoneCards((d) => (d.includes(before.index) ? d : [...d, before.index]));

      if (step.kind === 'intro') {
        s?.setView('angle');
        play(null, 1);
        void m.perform('wave', 1400);
        await m.speak(step.say);
      } else if (step.kind === 'point') {
        const f = step.focus;
        s?.setView(f.view, f.side);
        play([f.t0, f.t1], 0.5);
        // her hand on the joint in their video; the same joint ringed in both views
        m.pointAt(() => projectVideo(f.part, f.side), { avoid: videoBody });
        const spoken = m.speak(step.say);
        await sleep(650);
        if (!live()) return;
        spot.current = { part: f.part, side: f.side, color: step.tone === 'positive' ? '#a3be8c' : f.flare === 2 ? '#bf616a' : '#d08770' };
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
          spot.current = null;
          s?.setFlare(null);
          s?.setCompare(true);
          setComparing(true);
          play([f.t0, f.t1], 0.4);
          setShown({ ...step, title: step.correction.title, stat: null });
          await m.speak(step.correction.say);
        }
      } else if (step.kind === 'plan') {
        s?.setView('angle');
        play(null, 1);
        setDoneCards([]);
        setPanelIn(false);
        setPlan({ title: step.title, exercises: step.exercises });
        await frame();
        await frame();
        if (!live()) return;
        const box = rectOf(simRef.current);
        const panel = panelRef.current;
        if (box && panel) {
          const dock = box.x + box.w - 16 - panelWidth(box);
          // tow() is given where her HAND goes; she stands a little below and beside it
          const grip = box.y + box.h - 172;
          const spoken = m.speak(step.say);
          let dragging = false;
          await m.tow({ x: box.x + box.w - 30, y: grip }, { x: Math.max(box.x + 130, dock - 14), y: grip }, (hand) => {
            if (!live()) return;
            // the panel scrapes across the floor as she hauls it in
            if (!dragging && !mutedRef.current && scrapeSound.current) {
              dragging = true;
              scrapeSound.current.currentTime = 0;
              void scrapeSound.current.play().catch(() => {});
            }
            panel.style.transition = 'none';
            panel.style.translate = `${Math.max(0, hand.x + 10 - dock)}px 0`;
          });
          if (!live()) return;
          dockPanel();
          await spoken;
        } else {
          dockPanel();
          await m.speak(step.say);
        }
      } else if (step.kind === 'exercise') {
        setPanelIn(true);
        setActive(step.index);
        play(null, 1);
        const spoken = m.speak(step.say);
        await m.perform(step.demo, 5200);
        if (!live()) return;
        await spoken;
        if (live()) setDoneCards((d) => (d.includes(step.index) ? d : [...d, step.index]));
      } else {
        play(null, 1);
        setParty(true);
        void m.perform('cheer', 1600);
        await m.speak(step.say);
      }
      if (!live()) return;
      m.setIdle(true);
      setStepDone(true);
      if (i === steps.length - 1) setPhase('done');
    },
    [steps, projectVideo, videoBody, dockPanel],
  );

  const next = useCallback(() => {
    if (atRef.current >= steps.length - 1) return;
    void playStep(atRef.current + 1);
  }, [playStep, steps.length]);

  // a step that has been said moves on by itself after a moment (Next or Space is still quicker)
  useEffect(() => {
    if (phase !== 'playing' || !stepDone || at >= steps.length - 1) return;
    const id = setTimeout(next, AUTO_NEXT_MS);
    return () => clearTimeout(id);
  }, [phase, stepDone, at, steps.length, next]);

  // she starts on her own, once she has landed
  const zoneReady = stage.w > 0;
  useEffect(() => {
    if (!zoneReady) return;
    const t = setTimeout(() => {
      if (atRef.current < 0) void playStep(0);
    }, 1100);
    return () => clearTimeout(t);
  }, [zoneReady, playStep]);

  // leaving the page: stop talking
  useEffect(
    () => () => {
      run.current++;
      melissa.current?.stop();
    },
    [],
  );

  // Space: next step
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || (e.target as HTMLElement)?.closest('input, select, textarea, button, a')) return;
      if (atRef.current >= steps.length - 1) return;
      e.preventDefault();
      next();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, steps.length]);

  const again = useCallback(() => {
    setPlan(null);
    setPanelIn(false);
    setDoneCards([]);
    setParty(false);
    void playStep(0);
  }, [playStep]);

  const point = shown?.kind === 'point' ? shown : null;
  const correcting = !!point?.correction && point.title === point.correction.title;
  // she roams both views, clear of the plan panel once it is in
  const zone = useMemo(() => {
    const z = fullZone(stage);
    return panelIn ? { ...z, w: Math.max(140, simRect.x + simRect.w - panelWidth(simRect) - 28 - z.x) } : z;
  }, [stage, simRect, panelIn]);

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-[#f7f5f1] p-3 md:p-5">
      <div ref={stageRef} className="relative flex min-h-0 flex-1 flex-col gap-3 md:flex-row md:gap-4">
        {/* their video, following the replay's clock */}
        <div className="relative min-h-0 flex-1 overflow-hidden rounded-3xl bg-ink">
          {videoFailed ? (
            <div className="absolute inset-0 grid place-items-center px-6 text-center text-white/80">
              <p>This browser can’t play the video back, but the 3D replay is beside it.</p>
            </div>
          ) : (
            <video ref={videoRef} src={videoUrl} muted playsInline preload="auto" onError={() => setVideoFailed(true)} className="absolute inset-0 h-full w-full object-contain" />
          )}
          <PanelLabel>
            Your video{point ? <span className="ml-1.5 text-white/60 tabular-nums">{clock((point.focus.pauseAt ?? point.focus.t0) + offset)}</span> : null}
          </PanelLabel>
          <p className="pointer-events-none absolute top-6 right-4 max-w-[45%] truncate rounded-full bg-black/45 px-3 py-1 text-xs text-white/85 backdrop-blur md:top-9">{fileName}</p>
        </div>

        {/* the same walk in 3D: the clock both views keep */}
        <div ref={simRef} className="relative min-h-0 flex-[1.2] overflow-hidden rounded-3xl bg-ink">
          <SimStage ref={sim} mode="replay" feed={feed} recording={recording} prosthetic={prosthetic} level={bodyLevel} className="absolute inset-0" />
          <PanelLabel>{comparing ? 'Your step, and the same step done right' : '3D replay'}</PanelLabel>

          {point && (
            <div
              key={`${at}-${point.title}`}
              className="pointer-events-none absolute top-4 left-1/2 z-10 flex max-w-[calc(100%-2rem)] -translate-x-1/2 animate-rise-in items-center gap-3 overflow-hidden rounded-2xl bg-white/10 px-4 py-2.5 whitespace-nowrap text-white backdrop-blur-md [animation-duration:400ms]"
            >
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${point.tone === 'positive' ? 'bg-emerald-400' : point.focus.flare === 2 ? 'bg-red-500' : 'bg-orange-400'}`} />
              <span className="text-sm font-semibold">{point.title}</span>
              {correcting && (
                <span className="flex items-center gap-3 text-sm text-white/75">
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-[#a3be8c]" />
                    You
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-[#b48ead]" />
                    Done right
                  </span>
                </span>
              )}
              {point.stat && (
                <span className="truncate text-sm text-white/75">
                  {point.stat.label} <span className="font-semibold text-white">{point.stat.value}</span>
                  {point.stat.delta && <span className="ml-1.5 rounded-full bg-white/15 px-2 py-0.5 text-xs">{point.stat.delta}</span>}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* the steps, and what to do at the end */}
      <div className="flex shrink-0 items-center justify-center gap-4 pt-3 md:pt-4">
        <ol className="flex items-center gap-1.5" aria-label={at >= 0 ? `Step ${at + 1} of ${steps.length}` : `${steps.length} steps`}>
          {steps.map((_, i) => (
            <li key={i}>
              <button
                onClick={() => void playStep(i)}
                aria-label={`Step ${i + 1}`}
                className={`block h-1.5 rounded-full transition-all duration-300 ${i === at ? 'w-6 bg-ink' : i < at ? 'w-1.5 bg-ink/50 hover:bg-ink' : 'w-1.5 bg-ink/20 hover:bg-ink/40'}`}
              />
            </li>
          ))}
        </ol>
        {phase === 'done' ? (
          <button onClick={again} className={DARK_BUTTON}>
            Watch again
          </button>
        ) : (
          <button onClick={() => (at < 0 ? void playStep(0) : next())} className={DARK_BUTTON}>
            {at < 0 ? 'Start' : 'Next'} <span className="ml-1 text-xs font-normal text-white/60">Space</span>
          </button>
        )}
      </div>

      {/* this week's plan: she drags it in from the right edge of the 3D view */}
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

      {/* the same joint in both views, joined */}
      <svg aria-hidden className="pointer-events-none fixed inset-0 z-20 h-full w-full">
        <line ref={link} strokeWidth="2" strokeDasharray="6 7" strokeLinecap="round" style={{ opacity: 0, transition: 'opacity 300ms' }} />
      </svg>
      <Spot spotRef={videoSpot} />
      <Spot spotRef={simSpot} />

      {zoneReady && <Melissa ref={melissa} zone={zone} onTap={() => (atRef.current < 0 ? void playStep(0) : void melissa.current?.perform('wave', 1200))} />}

      <TopBar
        muted={muted}
        onMute={() => {
          melissa.current?.setMuted(!muted);
          mutedRef.current = !muted;
          if (!muted) scrapeSound.current?.pause();
          setMuted(!muted);
        }}
      />

      {party && <Celebration onDone={() => setParty(false)} />}
    </div>
  );
}

const DARK_BUTTON =
  'rounded-full bg-ink px-6 py-2.5 text-base font-semibold whitespace-nowrap text-white shadow-lg transition hover:bg-tide focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide active:scale-95';

function PanelLabel({ children }: { children: ReactNode }) {
  return <p className="pointer-events-none absolute bottom-4 left-4 z-10 rounded-full bg-black/45 px-3 py-1 text-xs font-medium text-white/90 backdrop-blur">{children}</p>;
}

const sectionHead = 'text-xs font-semibold tracking-wider text-ink-soft uppercase';

// ---------------------------------------------------------------- a video she can't review

function RejectedScreen({ videoUrl, fileName, rejection }: { videoUrl: string; fileName: string; rejection: Rejection }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const melissa = useRef<MelissaHandle>(null);
  const stage = useRect(stageRef);
  const [muted, setMuted] = useState(false);
  const [videoFailed, setVideoFailed] = useState(rejection.reason === 'unplayable');
  const zoneReady = stage.w > 0;
  const said = useRef(false);

  const explain = useCallback(async () => {
    const m = melissa.current;
    if (!m) return;
    m.stop();
    m.setIdle(false);
    void m.perform('think', 1400);
    for (const line of rejection.say) await m.speak(line);
    m.setIdle(true);
  }, [rejection.say]);

  useEffect(() => {
    if (!zoneReady || said.current) return;
    const t = setTimeout(() => {
      said.current = true;
      void explain();
    }, 800);
    return () => clearTimeout(t);
  }, [zoneReady, explain]);

  useEffect(() => () => melissa.current?.stop(), []);

  return (
    <div className="relative flex h-full flex-col gap-3 overflow-hidden bg-[#f7f5f1] p-3 md:flex-row md:gap-5 md:p-5">
      <div ref={stageRef} className="relative min-h-[50%] flex-1 overflow-hidden rounded-3xl bg-ink md:min-h-0">
        {!videoFailed && <video src={videoUrl} muted playsInline autoPlay loop onError={() => setVideoFailed(true)} className="absolute inset-0 h-full w-full object-contain opacity-45" />}
        <p className="pointer-events-none absolute top-6 right-4 max-w-[40%] truncate rounded-full bg-black/45 px-3 py-1 text-xs text-white/85 backdrop-blur md:top-9">{fileName}</p>
      </div>

      <aside aria-label="Why Melissa can't review this video" className="flex min-h-0 flex-col gap-5 overflow-y-auto rounded-3xl bg-white px-6 py-6 shadow-[0_2px_14px_rgba(46,52,64,0.08)] md:w-[min(440px,36%)]">
        <div role="alert" className="flex flex-col gap-2">
          <span className="self-start rounded-full bg-[#ebcb8b]/40 px-2.5 py-0.5 text-xs font-semibold">Can’t review this video</span>
          <h1 className="text-2xl font-semibold tracking-tight">{rejection.headline}</h1>
          <p className="text-ink-soft">{rejection.detail}</p>
        </div>
        <section className="flex flex-col gap-2.5">
          <h2 className={sectionHead}>What Melissa needs</h2>
          <ul className="flex flex-col gap-2">
            {WHAT_I_NEED.map((line) => (
              <li key={line} className="flex gap-3 rounded-2xl bg-canvas px-4 py-3 text-sm">
                <svg viewBox="0 0 12 12" className="mt-1 size-3 shrink-0 text-tide" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="m2.5 6.5 2.2 2.2 4.8-5" />
                </svg>
                {line}
              </li>
            ))}
          </ul>
        </section>
        <div className="mt-auto flex flex-wrap gap-3">
          <Link to="/assess" className="rounded-full bg-tide px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide">
            Upload another video
          </Link>
          <button onClick={() => void explain()} className="rounded-full px-4 py-2.5 text-sm font-medium text-tide transition hover:bg-tide-soft">
            Hear it again
          </button>
        </div>
      </aside>

      {zoneReady && <Melissa ref={melissa} zone={fullZone(stage)} onTap={() => void explain()} />}

      <TopBar
        muted={muted}
        onMute={() => {
          melissa.current?.setMuted(!muted);
          setMuted(!muted);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------- nothing to show

function MissingRecording() {
  return (
    <main className="relative flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
      <BackButton to="/assess" label="Assessment" className="absolute top-4 left-4 md:top-6 md:left-6" />
      <p className="text-lg text-ink-soft">Please upload a video to receive an assessment.</p>
      <Link
        to="/assess"
        className="rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
      >
        Upload video
      </Link>
    </main>
  );
}
