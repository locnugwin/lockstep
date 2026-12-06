import type { Recording } from '../pose/landmarks';
import type { Debrief } from './debrief';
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
