import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { BackButton } from '@/components/BackButton';
import { Panel } from '@/components/Panel';
import type { ReplayFocus, ReplayView } from '@/components/LegReplay3D';
import { getDebrief, getSession } from '@/coach/client';
import type { Debrief, Dose, PlanChange } from '@/coach/debrief';
import type { Finding } from '@/coach/session';
import type { StoredSession } from '@/coach/store';
import type { MetricKey } from '@/coach/types';
import { createSpeaker, readingTime, silentSpeaker, type Speaker } from '@/coach/voice';

// three.js is heavy; load it with the page's data
const LegReplay3D = lazy(() => import('@/components/LegReplay3D'));

/** one thing the coach says, with what the replay shows meanwhile */
type Item = {
  key: string;
  kind: 'opening' | 'finding' | 'plan' | 'closing';
  text: string;
  finding?: Finding;
  change?: PlanChange;
};

// frontal-plane findings read best from the front, the rest from the side
const FRONT = new Set<MetricKey>(['hipHikeDeg', 'circumductionRatio', 'stepWidthRatio', 'trunkLeanLateralDeg', 'swayIndex']);
const viewFor = (m: MetricKey): ReplayView => (FRONT.has(m) ? 'front' : 'side');

function focusFor(item: Item | undefined, findings: Map<string, Finding>, duration: number): ReplayFocus {
  const f = item?.finding ?? (item?.change && findings.get(item.change.findingIds[0]));
  if (!f) return { t0: 0, t1: duration, speed: 1, side: null, view: 'angle' };
  return { t0: f.at.t0, t1: f.at.t1, speed: f.kind === 'event' ? 0.35 : 0.5, side: f.side, view: viewFor(f.metric) };
}

const BADGE: Record<Finding['kind'], { label: string; className: string }> = {
  strength: { label: 'Going well', className: 'bg-emerald-100 text-emerald-800' },
  concern: { label: 'Worth working on', className: 'bg-amber-100 text-amber-900' },
  event: { label: 'Safety moment', className: 'bg-rose-100 text-rose-800' },
};

function doseText(d: Dose) {
  const each = d.reps ? `${d.reps} reps` : d.holdSeconds ? `${d.holdSeconds} s hold` : d.minutes ? `${d.minutes} min` : '';
  return `${d.sets} × ${each}`;
}

function Change({ label, before, after }: { label?: string; before: string | null; after: string }) {
  return (
    <span className="block">
      {label && <span className="mr-1 text-ink-soft">{label}</span>}
      {before !== null && before !== after && <span className="mr-1 text-ink-soft line-through">{before}</span>}
      {before !== null && before !== after && <span className="mr-1 text-ink-soft">→</span>}
      <span className={before !== after ? 'font-medium' : ''}>{after}</span>
    </span>
  );
}

export default function DebriefPage() {
  const { sessionId = '' } = useParams();
  const [stored, setStored] = useState<StoredSession | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [debrief, setDebrief] = useState<Debrief | null>(null);
  const [debriefError, setDebriefError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [waited, setWaited] = useState(0);

  // the session first (replay and findings show right away), then the debrief (can take ~45 s)
  useEffect(() => {
    let live = true;
    getSession(sessionId)
      .then((s) => {
        if (!live) return;
        setStored(s);
        if (s.debrief) setDebrief(s.debrief);
      })
      .catch((e: Error) => live && setLoadError(e.message));
    return () => {
      live = false;
    };
  }, [sessionId]);

  const needsDebrief = !!stored && !debrief;
  useEffect(() => {
    if (!needsDebrief) return;
    let live = true;
    const started = Date.now();
    const tick = setInterval(() => setWaited(Math.round((Date.now() - started) / 1000)), 1000);
    getDebrief(sessionId)
      .then((d) => live && setDebrief(d))
      .catch((e: Error) => live && setDebriefError(e.message))
      .finally(() => clearInterval(tick));
    return () => {
      live = false;
      clearInterval(tick);
    };
  }, [needsDebrief, sessionId, attempt]);

  const findings = useMemo(() => new Map((stored?.session.findings ?? []).map((f) => [f.id, f])), [stored]);
  const items = useMemo<Item[]>(() => {
    if (!debrief) return [];
    return [
      { key: 'opening', kind: 'opening', text: debrief.opening },
      ...debrief.segments.map((s): Item => ({ key: `seg-${s.findingId}`, kind: 'finding', text: s.say, finding: findings.get(s.findingId) })),
      ...debrief.planChanges.map((c): Item => ({ key: `plan-${c.exerciseId}`, kind: 'plan', text: c.reason, change: c })),
      { key: 'closing', kind: 'closing', text: debrief.closing },
    ];
  }, [debrief, findings]);

  // ---- playback: speak each item while the replay shows its moment -----------------------
  const speaker = useRef<Speaker>(silentSpeaker());
  const [voice, setVoice] = useState<Speaker['engine'] | null>(null);
  const [muted, setMuted] = useState(false);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [started, setStarted] = useState(false);
  const finished = started && !playing && index >= items.length - 1;

  useEffect(() => {
    let live = true;
    createSpeaker().then((s) => {
      if (!live) return;
      speaker.current = s;
      setVoice(s.engine);
    });
    return () => {
      live = false;
      speaker.current.stop();
    };
  }, []);

  useEffect(() => {
    if (!playing || !items[index]) return;
    let live = true;
    const s = muted ? silentSpeaker() : speaker.current;
    if (items[index + 1]) speaker.current.prefetch(items[index + 1].text);
    const began = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    s.speak(items[index].text).then(() => {
      if (!live) return;
      // a voice that fails ends at once: keep each line up long enough to read anyway
      const rest = Math.max(700, readingTime(items[index].text) * 0.6 - (Date.now() - began));
      timer = setTimeout(() => {
        if (!live) return;
        if (index + 1 < items.length) setIndex(index + 1);
        else setPlaying(false);
      }, rest);
    });
    return () => {
      live = false;
      clearTimeout(timer);
      s.stop();
    };
  }, [playing, index, items, muted]);

  const start = () => {
    setStarted(true);
    setIndex(0);
    setPlaying(true);
  };
  const jump = (i: number) => {
    setStarted(true);
    setIndex(Math.max(0, Math.min(items.length - 1, i)));
    setPlaying(true);
  };

  const current = started ? items[index] : undefined;
  const focus = stored ? focusFor(current, findings, stored.recording.duration) : null;
  const reviewer = debrief?.reviewer;

  if (loadError)
    return (
      <Shell>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <p className="text-lg text-ink-soft">We couldn't find that walk ({loadError}).</p>
          <Link to="/live" className="rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink">
            Capture a new walk
          </Link>
        </div>
      </Shell>
    );

  return (
    <Shell
      right={
        <div className="flex items-center gap-3 text-sm text-ink-soft">
          {voice && <span>{voice === 'elevenlabs' ? 'Coach voice' : voice === 'browser' ? 'Browser voice' : 'Captions only'}</span>}
          <button
            onClick={() => setMuted((m) => !m)}
            className="rounded-full border-2 border-tide px-3 py-1 font-medium text-ink transition hover:bg-tide-soft"
            aria-pressed={muted}
          >
            {muted ? 'Unmute' : 'Mute'}
          </button>
        </div>
      }
    >
      <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 md:gap-6 md:p-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        {/* coach + transcript */}
        <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-4 md:gap-6">
          <Panel label="Coach" className="flex flex-col gap-4 p-5">
            <div className="flex items-center gap-3">
              <div className="grid h-11 w-11 place-items-center rounded-full bg-tide text-lg font-semibold text-white">M</div>
              <div>
                <p className="font-semibold">Melissa</p>
                <p className="text-sm text-ink-soft">Your walking coach</p>
              </div>
              {started && items.length > 0 && (
                <span className="ml-auto text-sm text-ink-soft">
                  {index + 1} / {items.length}
                </span>
              )}
            </div>

            {!stored ? (
              <p className="text-ink-soft">Loading your walk…</p>
            ) : !debrief ? (
              debriefError ? (
                <div className="flex flex-col items-start gap-3">
                  <p className="text-ink-soft">The coach couldn't finish reviewing this walk ({debriefError}).</p>
                  <button onClick={() => {
                      setDebriefError(null);
                      setAttempt((a) => a + 1);
                    }} className="rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white hover:bg-ink">
                    Try again
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <p className="text-lg">Reviewing your walk{waited > 3 ? ` · ${waited}s` : ''}…</p>
                  <p className="text-sm text-ink-soft">
                    {stored.session.steps} steps over {Math.round(stored.session.duration)} seconds. Here's what stood out so far:
                  </p>
                  <ul className="flex flex-wrap gap-2">
                    {stored.session.findings.map((f) => (
                      <li key={f.id} className={`rounded-full px-3 py-1 text-xs font-medium ${BADGE[f.kind].className}`}>
                        {f.title} · {f.at.label}
                      </li>
                    ))}
                  </ul>
                </div>
              )
            ) : !started ? (
              <div className="flex flex-col items-start gap-4">
                <p className="text-lg leading-relaxed">{debrief.opening}</p>
                <button
                  onClick={start}
                  className="rounded-full bg-tide px-6 py-2.5 text-base font-medium text-white transition hover:bg-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tide"
                >
                  Start debrief
                </button>
              </div>
            ) : (
              <CurrentItem item={current} referrals={debrief.referrals} />
            )}

            {started && (
              <div className="flex items-center gap-2">
                <button onClick={() => jump(index - 1)} disabled={index === 0} className="rounded-full border-2 border-tide px-3 py-1 text-sm font-medium transition hover:bg-tide-soft disabled:opacity-40">
                  Back
                </button>
                <button
                  onClick={() => (finished ? start() : setPlaying((p) => !p))}
                  className="rounded-full bg-tide px-4 py-1.5 text-sm font-medium text-white transition hover:bg-ink"
                >
                  {finished ? 'Play again' : playing ? 'Pause' : 'Resume'}
                </button>
                <button onClick={() => jump(index + 1)} disabled={index >= items.length - 1} className="rounded-full border-2 border-tide px-3 py-1 text-sm font-medium transition hover:bg-tide-soft disabled:opacity-40">
                  Next
                </button>
                {debrief?.source === 'fallback' && <span className="ml-auto text-xs text-ink-soft">Built from the measurements</span>}
              </div>
            )}
          </Panel>

          <Panel label="Transcript" className="flex min-h-[200px] flex-col overflow-hidden">
            <p className="px-5 pt-4 text-xs font-medium tracking-wider text-ink-soft uppercase">Transcript</p>
            <ol className="min-h-0 flex-1 space-y-1 overflow-y-auto p-3">
              {items.map((it, i) => (
                <li key={it.key}>
                  <button
                    onClick={() => jump(i)}
                    className={`w-full rounded-2xl px-3 py-2 text-left text-sm leading-relaxed transition ${
                      started && i === index ? 'bg-tide-soft text-ink' : 'text-ink-soft hover:bg-canvas'
                    }`}
                  >
                    {(it.finding || it.change) && (
                      <span className="mr-2 font-medium text-ink">
                        {it.finding ? `${it.finding.at.label} ${it.finding.title}` : `Plan: ${it.change!.name}`} ·
                      </span>
                    )}
                    {it.text}
                  </button>
                </li>
              ))}
              {!items.length && <li className="px-3 text-sm text-ink-soft">The transcript appears here once the coach is ready.</li>}
            </ol>
          </Panel>
        </div>

        {/* replay + plan */}
        <div className="flex min-h-0 flex-col gap-4 md:gap-6">
          <section aria-label="3D replay" className="rounded-3xl bg-[#0b0e14] p-3 text-white">
            {stored ? (
              <Suspense fallback={<div className="h-[380px] animate-pulse rounded-xl bg-white/5" />}>
                <LegReplay3D recording={stored.recording} focus={focus} compact heightClass="h-[380px]" />
              </Suspense>
            ) : (
              <div className="h-[380px] animate-pulse rounded-xl bg-white/5" />
            )}
          </section>

          {debrief && (debrief.planChanges.length > 0 || debrief.referrals.length > 0) && (
            <Panel label="Training plan" className="p-5">
              {debrief.planChanges.length > 0 && (
                <>
                  <div className="mb-3 flex flex-wrap items-baseline gap-x-3">
                    <h2 className="text-lg font-semibold">Suggested plan changes</h2>
                    {reviewer && <p className="text-sm text-ink-soft">for {reviewer} to review</p>}
                  </div>
                  <ul className="grid gap-3 md:grid-cols-2">
                    {debrief.planChanges.map((c) => (
                      <li
                        key={c.exerciseId}
                        className={`rounded-2xl border bg-canvas p-4 transition ${current?.change?.exerciseId === c.exerciseId ? 'border-tide ring-2 ring-tide/30' : 'border-panel-edge'}`}
                      >
                        <p className="font-medium">
                          {c.action === 'add' && <span className="mr-2 rounded-full bg-tide px-2 py-0.5 text-xs text-white">New</span>}
                          {c.name}
                        </p>
                        <p className="mt-1 text-sm">
                          <Change before={c.before && doseText(c.before.dose)} after={doseText(c.after.dose)} />
                          <Change
                            before={c.before && `${c.before.daysPerWeek} days a week`}
                            after={`${c.after.daysPerWeek} days a week`}
                          />
                        </p>
                        <p className="mt-2 text-sm text-ink-soft">{c.reason}</p>
                        <p className="mt-2 text-xs text-ink-soft">
                          Based on {c.findingIds.map((id) => findings.get(id)).filter(Boolean).map((f) => `${f!.title} (${f!.at.label})`).join(', ')}
                        </p>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {debrief.referrals.length > 0 && (
                <div className="mt-4">
                  <h3 className="text-sm font-semibold">Noted for your care team</h3>
                  <ul className="mt-1 space-y-1 text-sm text-ink-soft">
                    {debrief.referrals.map((r) => (
                      <li key={r.ts + r.reason}>
                        <span className="font-medium text-ink">{r.audience === 'pt' ? 'Physical therapist' : 'Prosthetist'}:</span> {r.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </Panel>
          )}
        </div>
      </main>
    </Shell>
  );
}

function Shell({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col">
      <header className="flex items-center gap-4 px-4 pt-4 md:px-6 md:pt-6">
        <BackButton to="/live" label="Capture" />
        <h1 className="text-xl font-semibold tracking-tight">Your walk, reviewed</h1>
        <div className="ml-auto">{right}</div>
      </header>
      {children}
    </div>
  );
}

/** the coach usually works the cue into what it says; don't repeat it underneath */
function alreadySaid(text: string, cue: string) {
  const words = (s: string) => s.toLowerCase().replace(/[^a-z\s]/g, '').split(/\s+/).filter(Boolean);
  const said = words(text).join(' ');
  return said.includes(words(cue).slice(-4).join(' '));
}

function CurrentItem({ item, referrals }: { item: Item | undefined; referrals: Debrief['referrals'] }) {
  if (!item) return null;
  const f = item.finding;
  const referred = f && referrals.filter((r) => r.findingId === f.id);
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      {f && (
        <div className="flex flex-wrap items-center gap-2">
          <span className={`rounded-full px-3 py-1 text-xs font-medium ${BADGE[f.kind].className}`}>{BADGE[f.kind].label}</span>
          <span className="font-semibold">{f.title}</span>
          <span className="text-sm text-ink-soft">at {f.at.label}</span>
        </div>
      )}
      {item.change && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-tide-soft px-3 py-1 text-xs font-medium text-ink">Plan suggestion</span>
          <span className="font-semibold">{item.change.name}</span>
        </div>
      )}
      <p className="text-lg leading-relaxed">{item.text}</p>
      {f?.cue && f.kind !== 'strength' && !alreadySaid(item.text, f.cue) && <p className="text-sm text-ink-soft">Try: {f.cue}</p>}
      {referred && referred.length > 0 && (
        <p className="text-sm text-ink-soft">Noted for your {referred.map((r) => (r.audience === 'pt' ? 'physical therapist' : 'prosthetist')).join(' and ')}.</p>
      )}
    </div>
  );
}
