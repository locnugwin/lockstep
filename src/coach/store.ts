// Server only (uses the file system): never import this from browser code.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Recording } from '../pose/landmarks';
import type { Debrief } from './debrief';
import type { Step } from './gait';
import { DEMO_HISTORY, type PastSession } from './history';
import { DEMO_PLAN, type TrainingPlan } from './plan';
import type { SessionAnalysis } from './session';
import type { ClinicianReferral, MetricKey, PatientReport, Profile } from './types';

/** One capture: the recording (for the 3D replay), its analysis, and the debrief once made. */
export type StoredSession = {
  id: string;
  userId: string;
  recording: Recording;
  session: SessionAnalysis;
  /** per-step numbers, for drilling into a finding */
  steps: Step[];
  debrief: Debrief | null;
};

export interface CoachStore {
  getProfile(userId: string): Promise<Profile | null>;
  updateProfile(userId: string, patch: Partial<Profile>): Promise<Profile>;
  getTrainingPlan(userId: string): Promise<TrainingPlan | null>;

  saveSession(s: StoredSession): Promise<void>;
  getSession(id: string): Promise<StoredSession | null>;
  /** earlier sessions, newest first: mock history plus real captures */
  history(userId: string, exceptId?: string): Promise<PastSession[]>;

  addReport(userId: string, report: PatientReport): Promise<void>;
  reports(userId: string, sessionId?: string): Promise<PatientReport[]>;
  addReferral(userId: string, referral: ClinicianReferral): Promise<void>;
  referrals(userId: string, sessionId?: string): Promise<ClinicianReferral[]>;
}

export const DEMO_USER_ID = 'demo-user';

// the person demoing; care team names are placeholders
const DEMO_PROFILE: Profile = {
  userId: DEMO_USER_ID,
  firstName: 'Loc',
  saidAs: 'Lock',
  amputationLevel: 'rotationplasty',
  prostheticSide: 'left',
  prosthesis: 'Rotationplasty prosthesis with a foot shell and thigh cuff',
  assistiveDevice: 'none',
  therapist: 'Thomas Waller, PT',
  prosthetist: 'Anton Angeletti, CPO',
};

export const newSessionId = () => `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * Profiles and referrals live in memory; sessions are also written as JSON files so they
 * survive the dev server restarting on every code change. COACH_DATA_DIR overrides where.
 */
class LocalCoachStore implements CoachStore {
  private dir = process.env.COACH_DATA_DIR ?? join(tmpdir(), 'lockstep-sessions');
  private profiles = new Map<string, Profile>([[DEMO_USER_ID, structuredClone(DEMO_PROFILE)]]);
  private sessions = new Map<string, StoredSession>();
  private reportList = new Map<string, PatientReport[]>();
  private referralList = new Map<string, ClinicianReferral[]>();

  private file(id: string) {
    if (!/^[\w-]+$/.test(id)) throw new Error('Bad session id');
    return join(this.dir, `${id}.json`);
  }

  async getProfile(userId: string) {
    return this.profiles.get(userId) ?? null;
  }
  async updateProfile(userId: string, patch: Partial<Profile>) {
    const next = { ...(this.profiles.get(userId) ?? { ...DEMO_PROFILE, userId }), ...patch, userId };
    this.profiles.set(userId, next);
    return next;
  }
  async getTrainingPlan(userId: string) {
    return userId === DEMO_USER_ID ? structuredClone(DEMO_PLAN) : null;
  }

  async saveSession(s: StoredSession) {
    this.sessions.set(s.id, s);
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(s.id), JSON.stringify(s));
  }
  async getSession(id: string) {
    const cached = this.sessions.get(id);
    if (cached) return cached;
    try {
      const s = JSON.parse(await readFile(this.file(id), 'utf8')) as StoredSession;
      this.sessions.set(id, s);
      return s;
    } catch {
      return null;
    }
  }
  async history(userId: string, exceptId?: string) {
    const real: PastSession[] = [];
    try {
      for (const name of await readdir(this.dir)) {
        const id = name.replace(/\.json$/, '');
        if (id === exceptId || !name.endsWith('.json')) continue;
        const s = await this.getSession(id);
        if (!s || s.userId !== userId) continue;
        const values = Object.fromEntries(Object.entries(s.session.values).map(([k, v]) => [k, v!.value])) as Partial<Record<MetricKey, number>>;
        real.push({ id, date: s.session.createdAt.slice(0, 10), steps: s.session.steps, values, note: 'Captured in the app.' });
      }
    } catch {
      // no sessions saved yet
    }
    const mock = userId === DEMO_USER_ID ? DEMO_HISTORY : [];
    return [...real, ...mock].sort((a, b) => b.date.localeCompare(a.date));
  }

  async addReport(userId: string, r: PatientReport) {
    this.reportList.set(userId, [...(this.reportList.get(userId) ?? []), r]);
  }
  async reports(userId: string, sessionId?: string) {
    return (this.reportList.get(userId) ?? []).filter((r) => !sessionId || r.sessionId === sessionId);
  }
  async addReferral(userId: string, r: ClinicianReferral) {
    this.referralList.set(userId, [...(this.referralList.get(userId) ?? []), r]);
  }
  async referrals(userId: string, sessionId?: string) {
    return (this.referralList.get(userId) ?? []).filter((r) => !sessionId || r.sessionId === sessionId);
  }
}

export const coachStore: CoachStore = new LocalCoachStore();
