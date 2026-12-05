import type { CameraStatus, ClinicianReferral, MetricSnapshot, PatientReport, Profile, SafetyDecision } from './types';

export interface CoachStore {
  // profile
  getProfile(userId: string): Promise<Profile | null>;
  updateProfile(userId: string, patch: Partial<Profile>): Promise<Profile>;

  // snapshots
  pushSnapshot(sessionId: string, snapshot: MetricSnapshot): Promise<void>;
  snapshotRange(sessionId: string, view?: MetricSnapshot['view']): Promise<{ first?: MetricSnapshot; latest?: MetricSnapshot; count: number }>;

  // camera status
  setCameraStatus(sessionId: string, status: CameraStatus): Promise<void>;
  getCameraStatus(sessionId: string): Promise<CameraStatus | undefined>;

  // safety event
  setSafetyEvent(sessionId: string, event: (SafetyDecision & { ts: string }) | null): Promise<void>;
  getSafetyEvent(sessionId: string): Promise<(SafetyDecision & { ts: string }) | null>;

  // reports
  addReport(userId: string, report: PatientReport): Promise<void>;
  reports(userId: string, sessionId?: string): Promise<PatientReport[]>;
  addReferral(userId: string, referral: ClinicianReferral): Promise<void>;
  referrals(userId: string, sessionId?: string): Promise<ClinicianReferral[]>;
}

export const DEMO_USER_ID = 'demo-user';

const DEMO_PROFILE: Profile = {
  userId: DEMO_USER_ID,
  firstName: 'Bob',
  amputationLevel: 'transfemoral',
  prostheticSide: null,
  prosthesis: 'Microprocessor knee with a dynamic-response foot',
  assistiveDevice: 'none',
  therapist: 'Jane Doe, PT',
  prosthetist: 'John Smith, CPO',
};

class InMemoryCoachStore implements CoachStore {
  private profiles = new Map<string, Profile>([[DEMO_USER_ID, structuredClone(DEMO_PROFILE)]]);
  private snapshots = new Map<string, MetricSnapshot[]>();
  // first snapshot per session and view
  private firsts = new Map<string, MetricSnapshot>();
  private cameras = new Map<string, CameraStatus>();
  private safety = new Map<string, SafetyDecision & { ts: string }>();
  private reportList = new Map<string, PatientReport[]>();
  private referralList = new Map<string, ClinicianReferral[]>();

  async getProfile(userId: string) {
    return this.profiles.get(userId) ?? null;
  }
  async updateProfile(userId: string, patch: Partial<Profile>) {
    const next = { ...(this.profiles.get(userId) ?? { ...DEMO_PROFILE, userId }), ...patch, userId };
    this.profiles.set(userId, next);
    return next;
  }
  async pushSnapshot(sessionId: string, snapshot: MetricSnapshot) {
    const key = `${sessionId}:${snapshot.view}`;
    if (!this.firsts.has(key)) this.firsts.set(key, snapshot);
    const list = this.snapshots.get(sessionId) ?? [];
    list.push(snapshot);
    this.snapshots.set(sessionId, list.slice(-300));
  }
  async snapshotRange(sessionId: string, view?: MetricSnapshot['view']) {
    const list = (this.snapshots.get(sessionId) ?? []).filter((s) => !view || s.view === view);
    const latest = list.at(-1);
    const first = view ? this.firsts.get(`${sessionId}:${view}`) : latest && this.firsts.get(`${sessionId}:${latest.view}`);
    return { first, latest, count: list.length };
  }
  async setCameraStatus(sessionId: string, status: CameraStatus) {
    this.cameras.set(sessionId, status);
  }
  async getCameraStatus(sessionId: string) {
    return this.cameras.get(sessionId);
  }
  async setSafetyEvent(sessionId: string, event: (SafetyDecision & { ts: string }) | null) {
    if (event) this.safety.set(sessionId, event);
    else this.safety.delete(sessionId);
  }
  async getSafetyEvent(sessionId: string) {
    return this.safety.get(sessionId) ?? null;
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

export const coachStore: CoachStore = new InMemoryCoachStore();
