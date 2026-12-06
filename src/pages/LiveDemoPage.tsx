import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useCharacter } from '@/avatar/characters';
import { BackButton } from '@/components/BackButton';
import { CoachAvatar, type CoachAvatarHandle } from '@/components/CoachAvatar';
import { DevSettings } from '@/components/DevSettings';
import { Panel } from '@/components/Panel';
import { WebcamFeed } from '@/components/Webcam';
import { createSession, getProfile } from '@/coach/client';
import {
  CAPTURE_SECONDS,
  COUNTDOWN_SECONDS,
  SafetyWatch,
  checkPosition,
  lines,
  type PositionCheck,
  type SafetyEvent,
} from '@/coach/liveCoach';
import { createSpeaker, silentSpeaker, type Speaker } from '@/coach/voice';
import type { RawFrame } from '@/pose/cleanup';
import type { Limb } from '@/pose/limb';
import { buildRecording } from '@/pose/recording';
import { useThumbsUp, type ThumbsUpStatus } from '@/pose/thumbsUp';
import type { LivePoseFrame } from '@/pose/useLivePose';

/**
 * /live: a 30-second guided walk.
 *   camera on → get in position → thumbs up (checked by Gemini) → 3-2-1 → walk for 30 s
 *   (the coach encourages, and reacts if a knee gives way or they stumble) → saved and
 *   analysed → the debrief page.
 */

type Stage =
  | { name: 'setup' }
  | { name: 'position' }
  | { name: 'countdown'; left: number }
  | { name: 'capture'; elapsed: number }
  | { name: 'safety'; event: SafetyEvent; elapsed: number }
  | { name: 'saving' }
  | { name: 'error'; message: string };

type Line = { text: string; tone?: 'worry' };

/** enough walking to be worth reviewing when a capture ends early */
const MIN_REVIEW_S = 10;

export default function LiveDemoPage() {
  const navigate = useNavigate();
  const [stage, setStage] = useState<Stage>({ name: 'setup' });
  const stageRef = useRef<Stage>(stage);
  const go = useCallback((s: Stage) => {
    stageRef.current = s;
    setStage(s);
  }, []);

  // who is walking (the analysis on the server uses the stored profile too)
  const [person, setPerson] = useState<{ name: string; limb?: Limb }>({ name: 'there' });
  useEffect(() => {
    getProfile()
      .then(({ profile }) => {
        if (profile) setPerson({ name: profile.firstName, limb: profile.prostheticSide ? { side: profile.prostheticSide, level: profile.amputationLevel } : undefined });
      })
      .catch(() => {});
  }, []);

  // ---------- the coach's voice ----------
  // The avatar (Melissa, unless another is picked in the developer settings) says each line
  // through ElevenLabs with its mouth moving to it; when that can't be done the speaker below
  // takes over (browser voice, else captions at reading pace).
  const character = useCharacter();
  const coach = useRef<CoachAvatarHandle>(null);
  const speaker = useRef<Speaker>(silentSpeaker());
  const [voice, setVoice] = useState<Speaker['engine']>('none');
  const hush = useCallback(() => {
    coach.current?.stop();
    speaker.current.stop();
  }, []);
  const fallbackSpeak = useCallback((text: string) => speaker.current.speak(text), []);
  useEffect(() => {
    let live = true;
    void createSpeaker().then((s) => {
      if (!live) return;
      speaker.current = s;
      setVoice(s.engine);
    });
    return () => {
      live = false;
      speaker.current.stop();
    };
  }, []);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  const [said, setSaid] = useState<Line[]>([]);
  const say = useCallback((text: string, tone?: 'worry'): Promise<void> => {
    setSaid((l) => [...l, { text, tone }]);
    hush();
    if (mutedRef.current) return Promise.resolve();
    return coach.current ? coach.current.speak(text) : speaker.current.speak(text);
  }, [hush]);

  // ---------- camera and pose ----------
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const poseRef = useRef<LivePoseFrame | null>(null);
  const modelRef = useRef('');
  const capture = useRef({ t0: 0, frames: [] as RawFrame[], watch: new SafetyWatch(), aspect: 16 / 9, said: new Set<number>() });

  const onPose = useCallback((frame: LivePoseFrame | null) => {
    poseRef.current = frame;
    if (stageRef.current.name !== 'capture') return;
    const c = capture.current;
    const t = (frame?.t ?? videoRef.current?.currentTime ?? 0) - c.t0;
    const f: RawFrame = { t, img: frame?.img ?? null, world: frame?.world ?? null };
    c.frames.push(f);
    c.watch.add(f);
  }, []);
  const onModel = useCallback((label: string) => {
    modelRef.current = label;
  }, []);
  const onLive = useCallback(
    (live: boolean) => {
      if (live) {
        go({ name: 'position' });
        return;
      }
      hush();
      if (stageRef.current.name !== 'saving') go({ name: 'setup' });
    },
    [go, hush],
  );

  // ---------- getting in position ----------
  const [position, setPosition] = useState<PositionCheck>(checkPosition(null));
  useEffect(() => {
    if (stage.name !== 'position') return;
    let readySaid = false;
    let lastAdvice: string | null = null;
    let adviceSince = 0;
    let lastSpoken = 0;
    const id = setInterval(() => {
      const p = checkPosition(poseRef.current?.img ?? null);
      setPosition(p);
      const now = performance.now();
      if (p.ok && !readySaid) {
        readySaid = true;
        lastSpoken = now;
        void say(lines.ready);
      }
      // say what to fix only once it has been the problem for a couple of seconds
      if (p.advice !== lastAdvice) {
        lastAdvice = p.advice;
        adviceSince = now;
      } else if (p.advice && now - adviceSince > 2500 && now - lastSpoken > 7000) {
        lastSpoken = now;
        readySaid = false;
        void say(p.advice);
      }
    }, 250);
    return () => clearInterval(id);
  }, [stage.name, say]);

  // ---------- thumbs up → countdown ----------
  const startCountdown = useCallback(() => {
    void say(lines.confirmed);
    go({ name: 'countdown', left: COUNTDOWN_SECONDS });
  }, [go, say]);
  const [confirmed, setConfirmed] = useState<ThumbsUpStatus | null>(null);
  const onThumbsUp = useCallback(
    (s: ThumbsUpStatus) => {
      setConfirmed(s);
      startCountdown();
    },
    [startCountdown],
  );
  const thumbs = useThumbsUp(videoRef, poseRef, { enabled: stage.name === 'position', onConfirmed: onThumbsUp });
  const notYetSaid = useRef(0);
  useEffect(() => {
    if (thumbs.phase !== 'not-yet' || performance.now() - notYetSaid.current < 8000) return;
    notYetSaid.current = performance.now();
    void say(lines.notThumbsUp);
  }, [thumbs.phase, say]);

  // ---------- countdown → capture ----------
  const [moments, setMoments] = useState<SafetyEvent[]>([]);
  useEffect(() => {
    if (stage.name !== 'countdown') return;
    const id = setTimeout(() => {
      if (stage.left > 1) {
        go({ name: 'countdown', left: stage.left - 1 });
        return;
      }
      const video = videoRef.current;
      capture.current = {
        t0: video?.currentTime ?? 0,
        frames: [],
        watch: new SafetyWatch(),
        aspect: video && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9,
        said: new Set(),
      };
      setMoments([]);
      go({ name: 'capture', elapsed: 0 });
      void say(lines.go);
    }, 1000);
    return () => clearTimeout(id);
  }, [stage, go, say]);

  // ---------- the 30 s capture ----------
  const finish = useCallback(async () => {
    const c = capture.current;
    go({ name: 'saving' });
    const spoken = say(lines.done(person.name));
    const { recording } = buildRecording(c.frames, { aspect: c.aspect, lifted: modelRef.current.startsWith('RTMPose'), limb: person.limb });
    if (!recording || recording.duration < 5) {
      go({ name: 'error', message: "I couldn't see your legs clearly enough to review that walk. Check that your feet stay in view and try again." });
      return;
    }
    try {
      const [{ sessionId }] = await Promise.all([createSession(recording), spoken]);
      navigate(`/live/debrief/${sessionId}`);
    } catch (e) {
      go({ name: 'error', message: `Your walk couldn't be saved (${e instanceof Error ? e.message : e}). Is the coach server running?` });
    }
  }, [go, say, navigate, person]);

  useEffect(() => {
    if (stage.name !== 'capture') return;
    let lastCheck = 0;
    const id = setInterval(() => {
      const c = capture.current;
      const video = videoRef.current;
      const elapsed = Math.max(0, (video?.currentTime ?? 0) - c.t0);
      if (elapsed >= CAPTURE_SECONDS) {
        clearInterval(id);
        void finish();
        return;
      }
      setStage((s) => (s.name === 'capture' ? { name: 'capture', elapsed } : s));
      stageRef.current = { name: 'capture', elapsed };

      // safety first: worried words interrupt encouragement
      if (elapsed - lastCheck >= 1) {
        lastCheck = elapsed;
        for (const e of c.watch.check(elapsed)) {
          if (e.kind === 'fall') {
            clearInterval(id);
            setMoments((m) => [...m, e]);
            go({ name: 'safety', event: e, elapsed });
            void say(lines.fall, 'worry');
            return;
          }
          if (e.kind === 'lost') void say(lines.lost, 'worry');
          else {
            setMoments((m) => [...m, e]);
            void say(e.kind === 'give-way' ? lines.giveWay : lines.stumble, 'worry');
          }
          // a worried word takes the place of the next bit of encouragement
          for (const d of lines.during) if (d.at > elapsed && d.at < elapsed + 5) c.said.add(d.at);
        }
      }
      for (const d of lines.during) {
        if (elapsed >= d.at && !c.said.has(d.at)) {
          c.said.add(d.at);
          void say(d.text);
        }
      }
    }, 200);
    return () => clearInterval(id);
  }, [stage.name, finish, go, say]);

  const stopCapture = () => {
    go({ name: 'position' });
    void say(lines.stopped);
  };

  // Space bar: start without a thumbs up (or stop a capture)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || (e.target as HTMLElement)?.closest('button, input, select, textarea')) return;
      if (stageRef.current.name === 'position') {
        e.preventDefault();
        startCountdown();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [startCountdown]);

  const current = [...said].reverse()[0];

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-4 px-4 pt-4 md:px-6 md:pt-6">
        <BackButton />
        <h1 className="text-xl font-semibold tracking-tight">30-second walk</h1>
        <div className="ml-auto flex items-center gap-3 text-sm text-ink-soft">
          <span>{voice === 'elevenlabs' ? 'Coach voice' : voice === 'browser' ? 'Browser voice' : 'Captions only'}</span>
          <button
            onClick={() => {
              mutedRef.current = !muted;
              setMuted(!muted);
              if (!muted) hush();
            }}
            className="rounded-full border-2 border-tide px-3 py-1 font-medium text-ink transition hover:bg-tide-soft"
          >
            {muted ? 'Unmute' : 'Mute'}
          </button>
        </div>
      </header>

      <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] md:gap-6 md:p-6">
        <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-4 md:gap-6">
          <Panel label="Coach" className="flex flex-col gap-4 p-5">
            <div className="relative h-56 shrink-0 overflow-hidden rounded-2xl">
              <CoachAvatar ref={coach} fallback={fallbackSpeak} />
            </div>
            <div className="flex items-center gap-3">
              <div>
                <p className="font-semibold">{character.name}</p>
                <p className="text-sm text-ink-soft">Your walking coach</p>
              </div>
              <StagePill stage={stage} />
            </div>

            <p className={`text-lg leading-relaxed ${current?.tone === 'worry' ? 'font-medium text-amber-700' : ''}`}>
              {stage.name === 'setup' ? lines.hello(person.name) : stage.name === 'error' ? stage.message : (current?.text ?? lines.ready)}
            </p>

            {stage.name === 'setup' && (
              <ol className="space-y-1.5 text-sm text-ink-soft">
                <li>1. Stand a few steps back so the camera sees you head to toe.</li>
                <li>2. Give a thumbs up when you're ready.</li>
                <li>3. Walk back and forth at your usual pace for {CAPTURE_SECONDS} seconds.</li>
              </ol>
            )}

            {stage.name === 'position' && (
              <>
                <ul className="flex flex-wrap gap-2">
                  {position.checks.map((c) => (
                    <li key={c.label} className={`rounded-full px-3 py-1 text-sm ${c.ok ? 'bg-tide-soft text-ink' : 'bg-amber-100 text-amber-900'}`}>
                      {c.ok ? '✓' : '·'} {c.label}
                    </li>
                  ))}
                </ul>
                <ThumbsUpCard status={thumbs} />
                <button onClick={startCountdown} className="self-start text-sm text-ink-soft underline underline-offset-4 hover:text-ink">
                  Start without a thumbs up (Space)
                </button>
              </>
            )}

            {stage.name === 'countdown' && confirmed && <ThumbsUpCard status={confirmed} />}

            {stage.name === 'capture' && (
              <div className="flex flex-col gap-3">
                <Progress elapsed={stage.elapsed} />
                <div className="flex items-center gap-3">
                  <button onClick={stopCapture} className="rounded-full border-2 border-tide px-4 py-1.5 text-sm font-medium transition hover:bg-tide-soft">
                    Stop
                  </button>
                  {moments.length > 0 && <Moments moments={moments} />}
                </div>
              </div>
            )}

            {stage.name === 'safety' && (
              <div className="flex flex-wrap gap-2">
                <button onClick={() => go({ name: 'position' })} className="rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink">
                  I'm okay, start over
                </button>
                {stage.elapsed >= MIN_REVIEW_S && (
                  <button onClick={() => void finish()} className="rounded-full border-2 border-tide px-4 py-1.5 text-sm font-medium transition hover:bg-tide-soft">
                    Review what I walked
                  </button>
                )}
              </div>
            )}

            {stage.name === 'saving' && <p className="text-sm text-ink-soft">Saving your walk and measuring your steps…</p>}

            {stage.name === 'error' && (
              <button onClick={() => go({ name: 'position' })} className="self-start rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink">
                Try again
              </button>
            )}
          </Panel>

          <Panel label="Transcript" className="flex min-h-[160px] flex-col overflow-hidden">
            <p className="px-5 pt-4 text-xs font-medium tracking-wider text-ink-soft uppercase">Transcript</p>
            <ol className="min-h-0 flex-1 space-y-1 overflow-y-auto p-3">
              {said.map((l, i) => (
                <li key={i} className={`rounded-xl px-3 py-1.5 text-sm ${i === said.length - 1 ? 'bg-tide-soft' : ''} ${l.tone === 'worry' ? 'text-amber-800' : ''}`}>
                  {l.text}
                </li>
              ))}
              {!said.length && <li className="px-3 text-sm text-ink-soft">What the coach says appears here.</li>}
            </ol>
          </Panel>
        </div>

        <Panel label="Live feed" className="relative min-h-[50vh] overflow-hidden md:min-h-0">
          <WebcamFeed onPose={onPose} onLive={onLive} onModel={onModel} videoRef={videoRef}>
            <FeedOverlay stage={stage} thumbs={thumbs} />
          </WebcamFeed>
        </Panel>
      </main>

      {/* avatar picker and voice tuning: press "s" */}
      <DevSettings onSpeak={(text) => void coach.current?.speak(text)} onMove={(move) => coach.current?.perform(move)} />
    </div>
  );
}

// ---------- pieces ----------

function StagePill({ stage }: { stage: Stage }) {
  const label: Record<Stage['name'], string> = {
    setup: 'Camera off',
    position: 'Getting ready',
    countdown: 'Starting',
    capture: 'Recording',
    safety: 'Paused',
    saving: 'Saving',
    error: 'Stopped',
  };
  const live = stage.name === 'capture';
  return (
    <span className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${live ? 'bg-red-100 text-red-800' : 'bg-panel-edge text-ink-soft'}`}>
      {live && <span className="h-2 w-2 animate-pulse rounded-full bg-red-600" />}
      {label[stage.name]}
    </span>
  );
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

const LOCAL_NAMES: Record<string, string> = {
  Thumb_Up: 'thumbs up',
  Thumb_Down: 'thumbs down',
  Open_Palm: 'open palm',
  Closed_Fist: 'closed fist',
  Pointing_Up: 'pointing up',
  Victory: 'peace sign',
  ILoveYou: 'rock on',
  None: 'no gesture',
};

/** what the thumbs-up check sees: the hand close-up, the on-device read and Gemini's answer */
function ThumbsUpCard({ status }: { status: ThumbsUpStatus }) {
  const { phase, crop, local, gemini, offline, confirmedBy } = status;
  const heading =
    phase === 'confirmed'
      ? 'Thumbs up confirmed'
      : phase === 'checking'
        ? 'Checking your hand…'
        : phase === 'hand-raised'
          ? 'Hand raised'
          : phase === 'not-yet'
            ? 'Not a thumbs up yet'
            : 'Waiting for a thumbs up';
  return (
    <div className={`flex items-center gap-4 rounded-2xl border p-3 ${phase === 'confirmed' ? 'border-tide bg-tide-soft' : 'border-panel-edge bg-canvas'}`}>
      <div className="grid h-20 w-20 shrink-0 place-items-center overflow-hidden rounded-xl bg-ink text-3xl">
        {crop ? <img src={crop} alt="Close-up of your raised hand" className="h-full w-full -scale-x-100 object-cover" /> : <span aria-hidden>👍</span>}
      </div>
      <div className="min-w-0 text-sm">
        <p className="font-semibold">{heading}</p>
        <p className="text-ink-soft">
          Gemini:{' '}
          {gemini
            ? `${gemini.thumbsUp ? 'thumbs up' : gemini.seen} · ${pct(gemini.confidence)} · ${(gemini.ms / 1000).toFixed(1)} s`
            : offline
              ? 'unreachable, deciding on this device'
              : phase === 'checking'
                ? 'looking…'
                : 'waiting for a raised hand'}
        </p>
        <p className="text-ink-soft">
          On device: {local ? `${LOCAL_NAMES[local.gesture] ?? local.gesture.toLowerCase()}${local.score ? ` · ${pct(local.score)}` : ''}` : '—'}
        </p>
        {confirmedBy && <p className="text-xs text-ink-soft">Confirmed by {confirmedBy === 'gemini' ? 'Gemini' : 'the on-device recognizer'}</p>}
      </div>
    </div>
  );
}

function Progress({ elapsed }: { elapsed: number }) {
  const left = Math.max(0, Math.ceil(CAPTURE_SECONDS - elapsed));
  return (
    <div>
      <div className="mb-1 flex justify-between text-sm text-ink-soft">
        <span>Walking</span>
        <span className="font-mono">{left} s left</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-panel-edge">
        <div className="h-full rounded-full bg-tide transition-[width] duration-200" style={{ width: `${(elapsed / CAPTURE_SECONDS) * 100}%` }} />
      </div>
    </div>
  );
}

const clock = (t: number) => `0:${String(Math.floor(t)).padStart(2, '0')}`;

function Moments({ moments }: { moments: SafetyEvent[] }) {
  return (
    <ul className="flex flex-wrap gap-2">
      {moments.map((m, i) => (
        <li key={i} className="rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-900">
          {m.kind === 'give-way' ? 'Knee gave way' : m.kind === 'stumble' ? 'Stumble' : 'Possible fall'} · {clock(m.t)}
        </li>
      ))}
    </ul>
  );
}

function FeedOverlay({ stage, thumbs }: { stage: Stage; thumbs: ThumbsUpStatus }) {
  let center: ReactNode = null;
  if (stage.name === 'countdown') center = <span className="text-[9rem] leading-none font-bold text-white drop-shadow-lg">{stage.left}</span>;
  if (stage.name === 'safety') center = <span className="rounded-2xl bg-amber-500/95 px-6 py-4 text-2xl font-semibold text-black">Are you okay?</span>;
  if (stage.name === 'saving') center = <span className="rounded-2xl bg-black/60 px-6 py-4 text-xl text-white">Saving your walk…</span>;
  return (
    <div className="pointer-events-none absolute inset-0">
      {center && <div className="absolute inset-0 grid place-items-center">{center}</div>}
      {stage.name === 'capture' && (
        <>
          <div className="absolute top-4 right-4 flex items-center gap-2 rounded-full bg-black/60 px-3 py-1.5 font-mono text-sm text-white">
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" />
            {clock(stage.elapsed)} / {clock(CAPTURE_SECONDS)}
          </div>
          <div className="absolute inset-x-0 bottom-0 h-1.5 bg-white/20">
            <div className="h-full bg-red-500 transition-[width] duration-200" style={{ width: `${(stage.elapsed / CAPTURE_SECONDS) * 100}%` }} />
          </div>
        </>
      )}
      {stage.name === 'position' && (
        <div className="absolute right-4 bottom-16 rounded-full bg-black/60 px-4 py-2 text-sm text-white">
          {thumbs.phase === 'checking' ? 'Checking your thumbs up…' : thumbs.phase === 'not-yet' ? 'Make it a thumbs up 👍' : 'Thumbs up to start 👍'}
        </div>
      )}
    </div>
  );
}
