import type { VideoCheck } from '../mastra/agents/video-check-agent';
import type { Recording } from '../pose/landmarks';
import type { Debrief } from './debrief';
import type { SafetyEvent } from './liveCoach';
import type { DebriefStreamLine } from './liveDebriefTypes';
import type { TrainingPlan } from './plan';
import type { SessionAnalysis } from './session';
import type { StoredSession } from './store';
import type { Profile } from './types';

// Browser side of the coach API (src/mastra/routes.ts), via Vite's /coach proxy.

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  return body as T;
}

export const getProfile = () => call<{ profile: Profile | null; plan: TrainingPlan | null }>('/coach/profile');

export const createSession = (recording: Recording) =>
  call<{ sessionId: string; session: SessionAnalysis }>('/coach/sessions', {
    method: 'POST',
    body: JSON.stringify({ recording: { frames: recording.frames, duration: recording.duration, createdAt: recording.createdAt } }),
  });

export const getSession = (id: string) => call<StoredSession>(`/coach/sessions/${encodeURIComponent(id)}`);

export const getDebrief = (id: string, fresh = false) =>
  call<Debrief>(`/coach/sessions/${encodeURIComponent(id)}/debrief${fresh ? '?fresh=1' : ''}`, { method: 'POST' });

/** Does an uploaded video show someone walking? A few of its frames (JPEG data URLs, in order) go to Gemini. */
export const checkVideo = (images: string[], duration: number, signal?: AbortSignal) =>
  call<VideoCheck & { ms: number }>('/coach/video-check', { method: 'POST', body: JSON.stringify({ images, duration }), signal });

/**
 * The spoken debrief for /live: posts the walk once and calls `onLine` for every line of the
 * stream as it arrives (the session id, then one step at a time, then `done`), so the coach
 * can start talking while the rest is still being written. Resolves when the stream ends;
 * rejects when the request fails, the connection drops, or `signal` aborts it.
 */
export async function streamLiveDebrief(
  recording: Recording,
  opts: {
    events?: SafetyEvent[];
    focus?: 'all' | 'swing-outs';
    signal?: AbortSignal;
    onLine: (line: DebriefStreamLine) => void;
    /** 'upload': a video from /assess, whose own clock runs `timeOffset` s ahead of the recording's */
    source?: 'live' | 'upload';
    timeOffset?: number;
  },
): Promise<void> {
  const res = await fetch('/coach/live-debrief', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify({
      recording: { frames: recording.frames, duration: recording.duration, createdAt: recording.createdAt },
      events: opts.events ?? [],
      focus: opts.focus ?? 'all',
      ...(opts.source ? { source: opts.source } : {}),
      ...(opts.timeOffset ? { timeOffset: opts.timeOffset } : {}),
    }),
    signal: opts.signal,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  }
  const take = (text: string) => {
    const line = text.trim();
    if (!line) return;
    let parsed: DebriefStreamLine;
    try {
      parsed = JSON.parse(line) as DebriefStreamLine;
    } catch {
      return; // half a line from a broken connection: the read below reports it
    }
    opts.onLine(parsed);
  };
  if (!res.body) {
    // no streaming here: everything at once
    (await res.text()).split('\n').forEach(take);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    lines.forEach(take);
  }
  take(buffer + decoder.decode());
}
