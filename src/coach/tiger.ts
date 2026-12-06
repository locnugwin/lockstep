// Server only (opens a database connection): never import this from browser code.
import pg from 'pg';
import type { SafetyEvent } from './liveCoach';
import type { StoredSession } from './store';

/**
 * A copy of every walk in Tiger Data (Timescale's Postgres), kept for later analysis. Nothing
 * in the app reads it back and nothing waits for it: `archiveSession` returns at once, and a
 * database that is slow, down or not set up only ever costs a log line.
 * Off unless TIGER_DATABASE_URL is set (the service's connection string).
 *
 *   walk_sessions   one row per walk: who, when, where it came from, its analysis, steps and safety events
 *   pose_frames     one row per frame (a hypertable on `time`): the 33 world landmarks, flattened
 *                   to 132 numbers as [x, y, z, visibility] each (metres, origin at hip centre, y down)
 */

export type ArchiveExtras = {
  /** 'live' (/live), 'upload' (a video from /assess) or 'capture' (the older capture page) */
  source: 'live' | 'upload' | 'capture';
  events?: SafetyEvent[];
};

type Log = { info(msg: string): void; warn(msg: string): void };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS walk_sessions (
  id          text PRIMARY KEY,
  user_id     text NOT NULL,
  started_at  timestamptz NOT NULL,
  source      text NOT NULL,
  duration_s  double precision NOT NULL,
  frame_count integer NOT NULL,
  limb        jsonb,
  analysis    jsonb NOT NULL,
  steps       jsonb NOT NULL,
  events      jsonb,
  stored_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS walk_sessions_user_time ON walk_sessions (user_id, started_at DESC);
CREATE TABLE IF NOT EXISTS pose_frames (
  time           timestamptz NOT NULL,
  session_id     text NOT NULL,
  user_id        text NOT NULL,
  frame          integer NOT NULL,
  t              double precision NOT NULL,
  low_confidence boolean NOT NULL DEFAULT false,
  landmarks      real[] NOT NULL
);
`;
// after the hypertable exists: a unique index on one has to include its time column
const FRAME_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS pose_frames_session_frame ON pose_frames (session_id, frame, time)`;

const FRAMES_PER_INSERT = 2000;

let pool: pg.Pool | null = null;
let ready: Promise<void> | null = null;

function getPool(url: string) {
  if (!pool) {
    pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 8000, idleTimeoutMillis: 30_000 });
    pool.on('error', () => {}); // an idle connection dropping is not the app's problem
  }
  return pool;
}

/** Tables made once per process; a failure is forgotten so the next walk tries again. */
function ensureSchema(db: pg.Pool, log: Log) {
  ready ??= (async () => {
    await db.query(SCHEMA);
    try {
      // Tiger has the extension already; on a plain Postgres the table just stays a table
      await db.query(`CREATE EXTENSION IF NOT EXISTS timescaledb`);
      await db.query(`SELECT create_hypertable('pose_frames', 'time', if_not_exists => TRUE)`);
    } catch (e) {
      log.warn(`Tiger: pose_frames is a plain table, not a hypertable (${e instanceof Error ? e.message : e})`);
    }
    await db.query(FRAME_INDEX);
  })().catch((e) => {
    ready = null;
    throw e;
  });
  return ready;
}

async function write(db: pg.Pool, s: StoredSession, extras: ArchiveExtras) {
  const { recording } = s;
  // the client's clock; a recording without one (createdAt 0) is stamped now
  const startedMs = recording.createdAt > 1e12 ? recording.createdAt : Date.now() - recording.duration * 1000;
  await db.query(
    `INSERT INTO walk_sessions (id, user_id, started_at, source, duration_s, frame_count, limb, analysis, steps, events)
     VALUES ($1, $2, to_timestamp($3::double precision / 1000), $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (id) DO NOTHING`,
    [
      s.id,
      s.userId,
      startedMs,
      extras.source,
      recording.duration,
      recording.frames.length,
      JSON.stringify(recording.limb ?? null),
      JSON.stringify(s.session),
      JSON.stringify(s.steps),
      JSON.stringify(extras.events ?? null),
    ],
  );
  for (let from = 0; from < recording.frames.length; from += FRAMES_PER_INSERT) {
    const rows = recording.frames.slice(from, from + FRAMES_PER_INSERT).map((f, i) => ({
      frame: from + i,
      t: f.t,
      low: !!f.lowConfidence,
      landmarks: f.world.flat(),
    }));
    await db.query(
      `INSERT INTO pose_frames (time, session_id, user_id, frame, t, low_confidence, landmarks)
       SELECT to_timestamp(($3::double precision + r.t * 1000) / 1000), $1, $2, r.frame, r.t, r.low, r.landmarks
       FROM json_to_recordset($4::json) AS r(frame integer, t double precision, low boolean, landmarks real[])
       ON CONFLICT DO NOTHING`,
      [s.id, s.userId, startedMs, JSON.stringify(rows)],
    );
  }
}

/** Copies a saved walk to Tiger in the background. Never throws and never blocks the caller. */
export function archiveSession(s: StoredSession, extras: ArchiveExtras, log: Log): void {
  const url = process.env.TIGER_DATABASE_URL?.trim();
  if (!url) return;
  const started = Date.now();
  void (async () => {
    try {
      const db = getPool(url);
      await ensureSchema(db, log);
      await write(db, s, extras);
      log.info(`Tiger: stored ${s.id} (${s.recording.frames.length} frames, ${Date.now() - started} ms)`);
    } catch (e) {
      log.warn(`Tiger: could not store ${s.id}: ${e instanceof Error ? e.message : e}`);
    }
  })();
}
