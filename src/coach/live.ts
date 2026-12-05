import { screenSnapshot } from './safety';
import { coachStore } from './store';
import type { MetricSnapshot, SafetyDecision } from './types';

const RANK = { continue: 0, pause: 1, stop: 2 } as const;

// called for every snapshot the browser sends
export async function ingestSnapshot(sessionId: string, snapshot: MetricSnapshot) {
  await coachStore.pushSnapshot(sessionId, snapshot);
  const decision = screenSnapshot(snapshot);
  const current = await coachStore.getSafetyEvent(sessionId);
  // stop stays until patient confirms they want to continue
  if (decision.action !== 'continue' && (!current || RANK[decision.action] > RANK[current.action])) {
    await coachStore.setSafetyEvent(sessionId, { ...decision, ts: snapshot.ts });
  }
  return { safety: (await coachStore.getSafetyEvent(sessionId)) as (SafetyDecision & { ts: string }) | null };
}

// patient confirms they want to continue
export async function clearSafety(sessionId: string) {
  await coachStore.setSafetyEvent(sessionId, null);
}
