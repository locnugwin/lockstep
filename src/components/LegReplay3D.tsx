import { useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Grid, OrbitControls } from '@react-three/drei'
import * as THREE from 'three'
import { LEG, LM, kneeFlexion, type Recording, type Side } from '@/pose/landmarks'
import { toSceneFrames, type SceneFrame } from '@/pose/sceneFrames'
import { gaitMetrics, type GaitResult } from '@/pose/gaitMetrics'
import { detectDeviations, type Deviation } from '@/pose/deviations'
import { correctedRecording, withFaults } from '@/pose/formCorrection'
import { BodyLabel, FormPanel, IssueMarkers } from './FormCheck'
import { CORRECTED_COLOR, ISSUE_COLOR, SIDE_BY_SIDE_M, issueKey, type FormView, type Practice } from './formCheckShared'
import { BodyRig, HIGHLIGHT, LASER, loadBodyMesh, type BodyMesh, type BodyStyle, type ProstheticLevel, type RigHandle } from './bodyRig'


// ---------------------------------------------------------------------------
// Playback clock shared between the 3D scene and the DOM controls (no re-renders).
// ---------------------------------------------------------------------------
class PlaybackClock {
  t = 0
  playing = true
  speed = 1
  /** the stretch that plays and loops (the walk itself, or the whole recording) */
  from = 0
  to = Infinity
  advance(dt: number, duration: number) {
    if (!this.playing || duration <= 0) return
    this.t += dt * this.speed
    if (this.t > Math.min(duration, this.to) || this.t < this.from) this.t = this.from // loop
  }
  seek(t: number) {
    this.t = t
    this.playing = false
  }
  toggle() {
    this.playing = !this.playing
  }
  setSpeed(v: number) {
    this.speed = v
  }
  setRange(from: number, to: number) {
    this.from = from
    this.to = to
    if (this.t < from || this.t > to) this.t = from
  }
  /** loop [t0, t1] at this speed (e.g. one moment of a debrief), or back to normal speed when null */
  focus(range: [number, number] | null, speed = 1) {
    this.speed = speed
    if (range) {
      this.setRange(range[0], range[1])
      this.t = range[0]
    }
    this.playing = true
  }
  /** play on from t */
  playFrom(t: number) {
    this.t = t
    this.playing = true
  }
  restart() {
    this.t = this.from
    this.playing = true
  }
}

type Prosthetic = 'none' | Side

/** Camera presets: side = from the focus leg's side, front = facing the walker */
export type ReplayView = 'angle' | 'side' | 'front'

/** Drive the replay from outside (e.g. the debrief): loop a moment, show a leg, frame it. */
export interface ReplayFocus {
  t0: number
  t1: number
  /** playback speed while looping (default 0.5: slow motion) */
  speed?: number
  /** leg to highlight */
  side?: Side | null
  view?: ReplayView
}

interface Props {
  recording: Recording
  focus?: ReplayFocus | null
  /** no tool options (prosthetic side, ghosts, ...): for embedding outside the lab */
  compact?: boolean
  /** height of the 3D view (Tailwind class) */
  heightClass?: string
}

export default function LegReplay3D({ recording, focus = null, compact = false, heightClass = 'h-[520px]' }: Props) {
  const [clock] = useState(() => new PlaybackClock())
  const [prosthetic, setProsthetic] = useState<Prosthetic>(recording.prostheticSide ?? 'none')
  const [prevRec, setPrevRec] = useState(recording)
  if (prevRec !== recording) {
    setPrevRec(recording)
    setProsthetic(recording.prostheticSide ?? 'none')
  }
  const [ghosts, setGhosts] = useState(false)
  const [trails, setTrails] = useState(true)
  const [travel, setTravel] = useState(false)
  const [walkOnly, setWalkOnly] = useState(true)
  const [raw, setRaw] = useState(false)
  const [formView, setFormView] = useState<FormView>('off')
  const [practice, setPractice] = useState<Practice>('none')
  const [picked, setPicked] = useState<Deviation | null>(null)
  const [style, setStyle] = useState<BodyStyle>('laser')
  const [mesh, setMesh] = useState<BodyMesh | null>(null)
  const [meshError, setMeshError] = useState<string | null>(null)
  useEffect(() => {
    loadBodyMesh().then(setMesh, (e: unknown) => setMeshError(String(e)))
  }, [])
  const side = prosthetic === 'none' ? null : prosthetic
  const gait = useMemo(() => gaitMetrics(recording, side), [recording, side])
  // the prosthesis drawn: above-knee when the recording says so for that side
  const level: ProstheticLevel = recording.limb?.side === side && recording.limb?.level === 'transfemoral' ? 'above-knee' : 'below-knee'

  // Form check: the walk (or, to show a mistake, the walk with one put in on every other
  // step), the buckles and swing-outs found in it, and the corrected walk
  const aboveKnee = level === 'above-knee' && !!side
  const practiceSide: Side = side ?? 'left'
  const walk = useMemo(
    () =>
      practice === 'none'
        ? recording
        : withFaults(recording, gait, {
            side: practiceSide,
            buckleDeg: practice === 'buckle' ? (aboveKnee ? 16 : 26) : 0,
            swingOut: practice === 'swing' ? 0.13 : 0,
            every: 2,
          }),
    [recording, gait, practice, practiceSide, aboveKnee],
  )
  const walkGait = useMemo(() => (walk === recording ? gait : gaitMetrics(walk, side)), [walk, recording, gait, side])
  const form = useMemo(() => detectDeviations(walk, walkGait, { prosthetic: side, aboveKnee }), [walk, walkGait, side, aboveKnee])

  // Convert MediaPipe world coords (y down, z away) to three.js (y up) and put feet on the floor.
  const showRaw = raw && !!recording.raw?.length
  const frames = useMemo(
    () =>
      showRaw
        ? toSceneFrames({ ...recording, frames: recording.raw! }, travel, { gait, raw: true })
        : toSceneFrames(walk, travel, { prosthetic: side, gait: walkGait }),
    [recording, walk, travel, side, gait, walkGait, showRaw],
  )
  const fixedFrames = useMemo(
    () =>
      formView === 'off' || showRaw || !form.items.length
        ? null
        : toSceneFrames(correctedRecording(walk, form.items, { aboveKnee: aboveKnee ? side : null }), travel, { prosthetic: side, gait: walkGait }),
    [formView, showRaw, form, walk, aboveKnee, side, travel, walkGait],
  )
  // side by side: the corrected body stands to the right of you on screen (the scene keeps
  // this vector up to date as the camera moves); overlaid: in the same place
  const [sideOffset] = useState(() => new THREE.Vector3())
  const compareOffset = formView === 'side' ? sideOffset : ZERO
  // clicking a finding loops it in slow motion, framed to show it (unless driven from outside)
  const pickFocus = useMemo<ReplayFocus | null>(
    () =>
      picked
        ? { t0: Math.max(0, picked.t0 - 0.5), t1: picked.t1 + 0.6, speed: 0.4, side: picked.side, view: picked.kind === 'kneeBuckle' ? 'side' : 'front' }
        : null,
    [picked],
  )
  const activeFocus = focus ?? pickFocus

  // loop the focused moment (or the walk when there is none)
  const f0 = activeFocus?.t0
  const f1 = activeFocus?.t1
  const fSpeed = activeFocus?.speed
  const focused = f0 !== undefined && f1 !== undefined
  useEffect(() => {
    if (f0 === undefined || f1 === undefined) clock.focus(null)
    else clock.focus([f0, Math.max(f1, f0 + 0.2)], fSpeed ?? 0.5)
  }, [clock, f0, f1, fSpeed])
  useEffect(() => {
    if (focused) return
    // play the walk itself (from the true start, through the last pass), not the setup
    if (walkOnly) clock.setRange(gait.start, Math.min(recording.duration, gait.end + 0.5))
    else clock.setRange(0, Infinity)
  }, [clock, walkOnly, gait, recording.duration, focused])
  useEffect(() => {
    if (!focused) clock.restart()
  }, [clock, recording, focused])
  const highlight = focus?.side ?? null
  const band = activeFocus && activeFocus.t1 - activeFocus.t0 < recording.duration * 0.9 ? { t0: activeFocus.t0, t1: activeFocus.t1 } : null

  return (
    <div className="flex flex-col gap-3">
      <div className={`relative ${heightClass} overflow-hidden rounded-xl border border-white/10 bg-[#030806]`}>
        <Canvas camera={{ position: [1.15, 0.85, 1.55], fov: 40 }} dpr={[1, 2]}>
          <color attach="background" args={['#030806']} />
          <fog attach="fog" args={['#030806', 4, 11]} />

          <ambientLight intensity={0.55} />
          <directionalLight position={[2, 4, 3]} intensity={1.8} />
          <directionalLight position={[-3, 2, -2]} intensity={0.6} color="#4ade80" />
          {mesh && (
            <Scene
              mesh={mesh}
              style={style}
              frames={frames}
              clock={clock}
              prosthetic={prosthetic}
              level={level}
              ghosts={ghosts}
              trails={trails}
              follow={travel}
              highlight={highlight}
              compare={fixedFrames ? { frames: fixedFrames, offset: compareOffset, overlay: formView === 'overlay' } : null}
              issues={showRaw ? [] : form.items}
            />
          )}
          {activeFocus?.view && <CameraPreset view={activeFocus.view} side={activeFocus.side ?? highlight ?? recording.prostheticSide ?? null} />}

          <Grid
            args={[10, 10]}
            cellSize={0.1}
            cellThickness={1}
            cellColor="#166534"
            sectionSize={0.5}
            sectionThickness={2}
            sectionColor="#4ade80"
            fadeDistance={10}
            infiniteGrid
          />
          <OrbitControls target={[0, 0.5, 0]} enableDamping makeDefault maxPolarAngle={Math.PI / 2 - 0.02} />
        </Canvas>
        <div className="pointer-events-none absolute left-3 top-3 rounded-md bg-black/60 px-2 py-1 text-xs text-white/70">
          Drag to orbit · scroll to zoom · right-drag to pan
        </div>
        <div className="absolute right-3 top-3 inline-flex overflow-hidden rounded-lg border border-white/15 bg-black/60 text-xs" role="group" aria-label="Look">
          {(
            [
              ['laser', 'Laser grid'],
              ['poly', 'Low poly'],
            ] as const
          ).map(([v, label], i) => (
            <button
              key={v}
              className={`px-2.5 py-1 ${i ? 'border-l border-white/15' : ''} ${style === v ? 'bg-cyan-500/20 text-cyan-300' : 'text-white/70 hover:bg-white/5'}`}
              aria-pressed={style === v}
              onClick={() => setStyle(v)}
            >
              {label}
            </button>
          ))}
        </div>
        {activeFocus && (
          <div className="pointer-events-none absolute right-3 top-11 rounded-md bg-black/60 px-2 py-1 text-xs text-white/80">
            {(activeFocus.speed ?? 0.5) < 1 ? `${activeFocus.speed ?? 0.5}× slow motion` : 'Replay'}
          </div>
        )}
        {fixedFrames && (
          <div className="pointer-events-none absolute bottom-3 left-3 flex gap-3 rounded-md bg-black/60 px-2 py-1 text-xs text-white/70">
            <span className="flex items-center gap-1">
              <span className="h-2 w-2 rounded-full" style={{ background: CORRECTED_COLOR }} /> Corrected
            </span>
            <span className="flex items-center gap-1">
              <span className="h-2 w-2 rounded-full" style={{ background: ISSUE_COLOR.kneeBuckle }} /> Knee buckle
            </span>
            <span className="flex items-center gap-1">
              <span className="h-2 w-2 rounded-full" style={{ background: ISSUE_COLOR.circumduction }} /> Swing out path
            </span>
          </div>
        )}
        {!mesh && !meshError && <div className="absolute inset-0 grid place-items-center text-xs text-white/40">Loading body model…</div>}
        {meshError && <div className="absolute bottom-3 left-3 text-xs text-red-400">Body model failed to load: {meshError}</div>}
      </div>

      {!compact && <Transport clock={clock} duration={recording.duration} />}

      {!compact && (
      <div className="flex flex-wrap items-center gap-4 text-sm text-white/70">
        <label className="flex items-center gap-2">
          Prosthetic side
          <select className="btn btn-ghost" value={prosthetic} onChange={(e) => setProsthetic(e.target.value as Prosthetic)}>
            <option value="none">None</option>
            <option value="left">Left</option>
            <option value="right">Right</option>
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={ghosts} onChange={(e) => setGhosts(e.target.checked)} /> Motion ghosts
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={trails} onChange={(e) => setTrails(e.target.checked)} /> Foot trails
        </label>
        <label className="flex items-center gap-2" title="Planted feet stay put and the body travels forward over them (camera follows)">
          <input type="checkbox" checked={travel} onChange={(e) => setTravel(e.target.checked)} /> Walk forward
        </label>
        <label
          className="flex items-center gap-2"
          title="Start where the walk really starts (after getting into position) and loop through the last pass"
        >
          <input
            type="checkbox"
            checked={walkOnly}
            onChange={(e) => setWalkOnly(e.target.checked)}
          />{' '}
          Skip setup
        </label>
        <label
          className="flex items-center gap-2"
          title="Play the tracked 3-D as it came out of the tracker: no smoothing, fixed bones, steadied pelvis, rebuilt feet or turn animation"
        >
          <input type="checkbox" checked={showRaw} disabled={!recording.raw?.length} onChange={(e) => setRaw(e.target.checked)} /> Raw tracking
        </label>
        <span className="ml-auto text-xs text-white/40">
          {recording.frames.length} frames · {recording.duration.toFixed(1)}s ·{' '}
          {(recording.frames.length / Math.max(recording.duration, 0.001)).toFixed(0)} Hz
        </span>
      </div>
      )}

      {!compact && (
        <FormPanel
          result={form}
          view={formView}
          setView={setFormView}
          practice={practice}
          setPractice={(p) => {
            setPractice(p)
            setPicked(null)
          }}
          practiceSide={practiceSide}
          activeKey={picked ? issueKey(picked) : null}
          onPick={(d) => {
            setPicked(d)
            if (formView === 'off') setFormView('overlay')
          }}
          onClear={() => setPicked(null)}
          disabled={showRaw ? 'Form check works on the cleaned tracking: turn off Raw tracking.' : undefined}
        />
      )}
      <KneeChart recording={walk} clock={clock} gait={walkGait} band={band} highlight={highlight} issues={showRaw ? [] : form.items} />
      {!compact && <GaitNumbers gait={gait} clock={clock} />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Gait numbers (what the coach agent gets), from clean walking stretches only
// ---------------------------------------------------------------------------
const GAIT_LABELS: [key: string, label: string, unit: string][] = [
  ['cadence', 'Cadence', 'steps/min'],
  ['walkingSpeed', 'Speed', 'm/s'],
  ['stepLengthSI', 'Step length difference', '%'],
  ['stanceTimeSI', 'Stance time difference', '%'],
  ['swingTimeSI', 'Swing time difference', '%'],
  ['prostheticStancePct', 'Time standing on prosthesis', '% of stride'],
  ['stepTimeCV', 'Step timing variability', '%'],
  ['trunkLeanForwardDeg', 'Forward trunk lean', '°'],
]

function GaitNumbers({ gait: g, clock }: { gait: GaitResult; clock: PlaybackClock }) {
  const rows = GAIT_LABELS.filter(([k]) => g.values[k as keyof typeof g.values])
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-xs">
      <div className="mb-2 flex items-center gap-3 text-white/50">
        <span className="uppercase tracking-wider">Gait numbers</span>
        <span>
          {g.steps} clean steps from {g.start.toFixed(1)} s (setup, turns and unreliable stretches left out)
        </span>
      </div>
      {g.passes.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-2">
          {g.passes.map((p, i) => (
            <button
              key={p.t0}
              className="rounded-md border border-white/10 px-2 py-1 text-left hover:bg-white/5"
              title="Play from the start of this pass"
              onClick={() => clock.playFrom(p.t0)}
            >
              <span className="text-white/80">Pass {i + 1}</span>{' '}
              <span className="text-white/40">
                {p.t0.toFixed(1)}–{p.t1.toFixed(1)} s · {p.strikes} steps{p.cadence ? ` · ${p.cadence}/min` : ''}
              </span>
            </button>
          ))}
        </div>
      )}
      {rows.length === 0 ? (
        <p className="text-white/40">Not enough clean walking to measure: walk a few steps straight across the side camera.</p>
      ) : (
        <div className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-4">
          {rows.map(([k, label, unit]) => {
            const v = g.values[k as keyof typeof g.values]!
            return (
              <div key={k} className="flex flex-col" title={`confidence ${Math.round(v.confidence * 100)}%`}>
                <span className="text-white/40">{label}</span>
                <span className={v.confidence < 0.5 ? 'text-white/50' : 'text-white'}>
                  {v.value.toFixed(k === 'walkingSpeed' ? 2 : 0)} <span className="text-white/40">{unit}</span>
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Data prep
// ---------------------------------------------------------------------------
/** Interpolated landmark positions at time t, written into `out`. */
function sample(frames: SceneFrame[], t: number, out: THREE.Vector3[]) {
  if (frames.length === 0) return out
  let lo = 0
  let hi = frames.length - 1
  if (t <= frames[0].t) lo = hi = 0
  else if (t >= frames[hi].t) lo = hi
  else {
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (frames[mid].t <= t) lo = mid
      else hi = mid
    }
  }
  const a = frames[lo]
  const b = frames[hi]
  const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0
  for (let i = 0; i < a.p.length; i++) {
    if (!out[i]) out[i] = new THREE.Vector3()
    out[i].lerpVectors(a.p[i], b.p[i], k)
  }
  return out
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------
const GHOST_COUNT = 7
const GHOST_SPACING = 0.07 // seconds between ghost poses
const TRAIL_SECONDS = 1.6
const TRAIL_SAMPLES = 80

function Scene({
  mesh,
  style,
  frames,
  clock,
  prosthetic,
  level,
  ghosts,
  trails,
  follow,
  highlight = null,
  compare = null,
  issues = [],
}: {
  mesh: BodyMesh
  style: BodyStyle
  frames: SceneFrame[]
  clock: PlaybackClock
  prosthetic: Prosthetic
  level: ProstheticLevel
  ghosts: boolean
  trails: boolean
  /** keep the camera on the walker as it travels */
  follow: boolean
  /** leg drawn in the highlight colour */
  highlight?: Side | null
  /** a second (corrected) body: overlaid, or standing `offset` away */
  compare?: { frames: SceneFrame[]; offset: THREE.Vector3; overlay: boolean } | null
  /** buckles / swing-outs to mark on the body while they play */
  issues?: Deviation[]
}) {
  const compareRig = useRef<RigHandle | null>(null)
  const compareScratch = useRef<THREE.Vector3[]>([])
  const duration = frames.length ? frames[frames.length - 1].t : 0
  const rigs = useRef<(RigHandle | null)[]>([])
  const trailRefs = useRef<(THREE.Line | null)[]>([])
  const scratch = useRef<THREE.Vector3[]>([])
  const camera = useThree((s) => s.camera)
  const controls = useThree((s) => s.controls) as unknown as { target: THREE.Vector3 } | null
  /** point the camera is currently following (null = not following) */
  const followed = useRef<THREE.Vector3 | null>(null)

  useFrame((_, dt) => {
    clock.advance(dt, duration)
    const c = clock

    // camera follow: shift camera + orbit target by the walker's movement, keeping the user's angle
    if (controls) {
      const goal = new THREE.Vector3(0, 0, 0)
      if (follow && frames.length) {
        const p = sample(frames, c.t, scratch.current)
        goal.set((p[LM.L_HIP].x + p[LM.R_HIP].x) / 2, 0, (p[LM.L_HIP].z + p[LM.R_HIP].z) / 2)
      }
      const from = followed.current ?? new THREE.Vector3(0, 0, 0)
      const delta = goal.clone().sub(from)
      if (delta.lengthSq() > 0) {
        camera.position.add(delta)
        controls.target.add(delta)
      }
      followed.current = follow ? goal : null
    }

    // main rig (index 0) + ghosts behind it in time
    for (let g = 0; g <= GHOST_COUNT; g++) {
      const rig = rigs.current[g]
      if (!rig) continue
      const t = c.t - g * GHOST_SPACING
      rig.setVisible(g === 0 || (ghosts && t >= 0))
      if (g > 0 && (!ghosts || t < 0)) continue
      rig.update(sample(frames, Math.max(0, t), scratch.current))
    }

    // the corrected body (side by side: to the right of you on screen)
    if (compare && !compare.overlay) {
      const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).setY(0)
      if (right.lengthSq() > 1e-6) compare.offset.copy(right.normalize().multiplyScalar(SIDE_BY_SIDE_M))
    }
    if (compareRig.current) {
      compareRig.current.setVisible(!!compare)
      if (compare) {
        const p = sample(compare.frames, c.t, compareScratch.current)
        for (const v of p) v.add(compare.offset)
        compareRig.current.update(p)
      }
    }

    // foot trails: ankle + toe for each side
    const trailIdx = [LEG.left.ankle, LEG.left.toe, LEG.right.ankle, LEG.right.toe]
    trailIdx.forEach((lmIdx, k) => {
      const line = trailRefs.current[k]
      if (!line) return
      line.visible = trails
      if (!trails) return
      const pos = line.geometry.getAttribute('position') as THREE.BufferAttribute
      for (let s = 0; s < TRAIL_SAMPLES; s++) {
        const t = Math.max(0, c.t - (s / (TRAIL_SAMPLES - 1)) * TRAIL_SECONDS)
        const v = sample(frames, t, scratch.current)[lmIdx]
        pos.setXYZ(s, v.x, v.y, v.z)
      }
      pos.needsUpdate = true
      line.geometry.computeBoundingSphere()
    })
  })

  return (
    <group>
      {Array.from({ length: GHOST_COUNT + 1 }, (_, g) => (
        <Rig
          key={g}
          mesh={mesh}
          style={style}
          ref={(r) => {
            rigs.current[g] = r
          }}
          ghost={g > 0}
          opacity={g === 0 ? 0.95 : 0.22 * (1 - g / (GHOST_COUNT + 1))}
          prosthetic={prosthetic}
          level={level}
          highlight={highlight}
        />
      ))}
      {compare && (
        <Rig
          mesh={mesh}
          style={style}
          ref={(r) => {
            compareRig.current = r
          }}
          ghost={false}
          opacity={compare.overlay ? 0.6 : 0.95}
          prosthetic={prosthetic}
          level={level}
          tint={CORRECTED_COLOR}
        />
      )}
      {compare && !compare.overlay && (
        <>
          <BodyLabel frames={frames} clock={clock} offset={ZERO} text="You" color="#4ade80" />
          <BodyLabel frames={compare.frames} clock={clock} offset={compare.offset} text="Corrected" color={CORRECTED_COLOR} />
        </>
      )}
      {issues.length > 0 && <IssueMarkers items={issues} frames={frames} fixed={compare?.frames ?? null} fixedOffset={compare?.offset ?? ZERO} clock={clock} />}
      {[LASER.left, LASER.left, LASER.right, LASER.right].map((color, k) => (
        <Trail
          key={k}
          color={color}
          faint={k % 2 === 0}
          ref={(l) => {
            trailRefs.current[k] = l
          }}
        />
      ))}
    </group>
  )
}

// A fading polyline with a fixed number of points; positions are written each frame.
function Trail({ color, faint, ref }: { color: string; faint: boolean; ref: (l: THREE.Line | null) => void }) {
  const line = useMemo(() => {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL_SAMPLES * 3), 3))
    const base = new THREE.Color(color)
    const colors = new Float32Array(TRAIL_SAMPLES * 3)
    for (let s = 0; s < TRAIL_SAMPLES; s++) {
      const fade = Math.pow(1 - s / TRAIL_SAMPLES, 1.6) * (faint ? 0.5 : 1)
      colors.set([base.r * fade, base.g * fade, base.b * fade], s * 3)
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending })
    return new THREE.Line(geo, mat)
  }, [color, faint])

  useEffect(() => () => {
    line.geometry.dispose()
    ;(line.material as THREE.Material).dispose()
  }, [line])

  return <primitive object={line} ref={ref} />
}

// ---------------------------------------------------------------------------
// Camera presets: glide to a framing when it changes, then leave the user in control
// ---------------------------------------------------------------------------
const PRESETS: Record<ReplayView, (side: Side | null) => [number, number, number]> = {
  angle: () => [1.15, 0.85, 1.55],
  // scene z is minus world z, and the left leg is at world +z: view the left leg from -z
  side: (side) => [0.2, 0.8, side === 'right' ? 3 : -3],
  front: () => [2.7, 0.8, 0.35],
}
const TARGET = new THREE.Vector3(0, 0.5, 0)
const ZERO = new THREE.Vector3()

function CameraPreset({ view, side }: { view: ReplayView; side: Side | null }) {
  const camera = useThree((s) => s.camera)
  const controls = useThree((s) => s.controls) as unknown as { target: THREE.Vector3; update?: () => void } | null
  const until = useRef(0)
  const goal = useMemo(() => new THREE.Vector3(...PRESETS[view](side)), [view, side])
  useEffect(() => {
    until.current = performance.now() + 1200
  }, [goal])
  useFrame(() => {
    if (performance.now() > until.current) return
    camera.position.lerp(goal, 0.08)
    controls?.target.lerp(TARGET, 0.08)
    controls?.update?.()
  })
  return null
}

/** colour of turnarounds on the knee chart */
const TURN_COLOR = '#ffb020'

function Rig({
  mesh,
  style,
  ghost,
  opacity,
  prosthetic,
  level,
  highlight = null,
  tint = null,
  ref,
}: {
  mesh: BodyMesh
  style: BodyStyle
  ghost: boolean
  opacity: number
  prosthetic: Prosthetic
  level: ProstheticLevel
  highlight?: Side | null
  tint?: string | null
  ref: (r: RigHandle | null) => void
}) {
  const rig = useMemo(
    () => new BodyRig(mesh, style, { ghost, opacity, prosthetic: prosthetic === 'none' ? null : prosthetic, level, highlight, tint }),
    [mesh, style, ghost, opacity, prosthetic, level, highlight, tint],
  )
  useEffect(() => () => rig.dispose(), [rig])
  useEffect(() => {
    ref(rig)
    return () => ref(null)
  }, [rig, ref])
  return <primitive object={rig.group} />
}

// ---------------------------------------------------------------------------
// Transport controls (play / pause / scrub / speed)
// ---------------------------------------------------------------------------
function Transport({ clock, duration }: { clock: PlaybackClock; duration: number }) {
  const [t, setT] = useState(0)
  const [playing, setPlaying] = useState(true)
  const [speed, setSpeed] = useState(1)

  useEffect(() => {
    let raf = 0
    const loop = () => {
      setT(clock.t)
      setPlaying(clock.playing)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [clock])

  return (
    <div className="flex items-center gap-3">
      <button
        className="btn btn-primary w-20"
        onClick={() => clock.toggle()}
      >
        {playing ? 'Pause' : 'Play'}
      </button>
      <input
        type="range"
        min={0}
        max={duration}
        step={0.001}
        value={t}
        className="flex-1 accent-cyan-400"
        onChange={(e) => clock.seek(Number(e.target.value))}
      />
      <span className="w-24 text-right font-mono text-sm tabular-nums text-white/60">
        {t.toFixed(2)} / {duration.toFixed(2)}s
      </span>
      <select
        className="btn btn-ghost"
        value={speed}
        onChange={(e) => {
          const v = Number(e.target.value)
          setSpeed(v)
          clock.setSpeed(v)
        }}
      >
        <option value={0.1}>0.1×</option>
        <option value={0.25}>0.25×</option>
        <option value={0.5}>0.5×</option>
        <option value={1}>1×</option>
        <option value={2}>2×</option>
      </select>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Knee flexion over time, with a live playhead
// ---------------------------------------------------------------------------
function KneeChart({
  recording,
  clock,
  gait,
  band = null,
  highlight = null,
  issues = [],
}: {
  recording: Recording
  clock: PlaybackClock
  gait: GaitResult
  /** buckles / swing-outs, marked on the time axis */
  issues?: Deviation[]
  /** shade this stretch (s) */
  band?: { t0: number; t1: number } | null
  highlight?: Side | null
}) {
  const W = 1000
  const H = 160
  const PAD = 28
  const { paths, maxY, unsure } = useMemo(() => {
    const series = (['left', 'right'] as const).map((side) =>
      recording.frames.map((f) => [f.t, kneeFlexion(f.world, side)] as const),
    )
    const maxY = Math.max(90, ...series.flat().map(([, v]) => (Number.isFinite(v) ? v : 0)))
    const x = (t: number) => PAD + (t / Math.max(recording.duration, 0.001)) * (W - PAD * 2)
    const y = (v: number) => H - PAD - (v / maxY) * (H - PAD * 2)
    const paths = series.map((s) =>
      s
        .filter(([, v]) => Number.isFinite(v))
        .map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`)
        .join(''),
    )
    // stretches where one camera saw the walker face-on: angles there are unreliable
    const unsure: [number, number][] = []
    recording.frames.forEach((f, i) => {
      if (!f.lowConfidence) return
      const last = unsure[unsure.length - 1]
      const prev = recording.frames[i - 1]
      if (last && prev?.lowConfidence) last[1] = x(f.t)
      else unsure.push([x(f.t), x(f.t)])
    })
    return { paths, maxY, unsure }
  }, [recording])

  const tx = (t: number) => PAD + (t / Math.max(recording.duration, 0.001)) * (W - PAD * 2)
  const head = useRef<SVGLineElement>(null)
  useEffect(() => {
    let raf = 0
    const loop = () => {
      const x = PAD + (clock.t / Math.max(recording.duration, 0.001)) * (W - PAD * 2)
      head.current?.setAttribute('x1', String(x))
      head.current?.setAttribute('x2', String(x))
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [clock, recording.duration])

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
      <div className="mb-1 flex items-center gap-4 text-xs text-white/50">
        <span className="uppercase tracking-wider">Knee flexion (°)</span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full" style={{ background: highlight === 'left' ? HIGHLIGHT : LASER.left }} /> Left
        </span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full" style={{ background: highlight === 'right' ? HIGHLIGHT : LASER.right }} /> Right
        </span>
        {unsure.length > 0 && (
          <span className="flex items-center gap-1" title="Your legs were partly out of frame, or one camera saw you face-on or turning: knee angles here can't be measured reliably">
            <span className="h-2 w-3 rounded-sm bg-white/15" /> Unreliable (turning, or legs cut off)
          </span>
        )}
        {gait.turns.length > 0 && (
          <span className="flex items-center gap-1" title="Turnarounds: animated in the 3D, left out of the gait numbers">
            <span className="h-2 w-3 rounded-sm" style={{ background: `${TURN_COLOR}55` }} /> Turn
          </span>
        )}
        {gait.start > 0.05 && (
          <span className="flex items-center gap-1" title="Before the walk really starts (camera set-up, getting into position)">
            <span className="h-2 w-3 rounded-sm border-l-2 border-dashed border-green-400 bg-black/60" /> Setup, before the start
          </span>
        )}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-40 w-full" preserveAspectRatio="none">
        {gait.start > 0.05 && <rect x={PAD} width={tx(gait.start) - PAD} y={PAD / 2} height={H - PAD} fill="rgba(0,0,0,0.45)" />}
        {unsure.map(([a, b]) => (
          <rect key={a} x={a} width={Math.max(2, b - a)} y={PAD / 2} height={H - PAD} fill="rgba(255,255,255,0.07)" />
        ))}
        {gait.turns.map((tr) => (
          <rect key={tr.t0} x={tx(tr.t0)} width={tx(tr.t1) - tx(tr.t0)} y={PAD / 2} height={H - PAD} fill={`${TURN_COLOR}22`} />
        ))}
        {gait.start > 0.05 && (
          <line x1={tx(gait.start)} x2={tx(gait.start)} y1={PAD / 2} y2={H - PAD / 2} stroke="#4ade80" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
        )}
        {[0, 0.5, 1].map((f) => {
          const y = H - PAD - f * (H - PAD * 2)
          return (
            <g key={f}>
              <line x1={PAD} x2={W - PAD} y1={y} y2={y} stroke="rgba(255,255,255,0.08)" />
              <text x={4} y={y + 4} fontSize={11} fill="rgba(255,255,255,0.4)">
                {Math.round(f * maxY)}
              </text>
            </g>
          )
        })}
        {band && (
          <rect
            x={tx(band.t0)}
            width={Math.max(2, tx(band.t1) - tx(band.t0))}
            y={PAD / 2}
            height={H - PAD}
            fill={HIGHLIGHT}
            fillOpacity={0.14}
          />
        )}
        {issues.map((d) => (
          <rect key={issueKey(d)} x={tx(d.t0)} width={Math.max(3, tx(d.t1) - tx(d.t0))} y={H - PAD / 2 - 6} height={6} fill={ISSUE_COLOR[d.kind]} />
        ))}
        <path d={paths[0]} fill="none" stroke={highlight === 'left' ? HIGHLIGHT : LASER.left} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <path d={paths[1]} fill="none" stroke={highlight === 'right' ? HIGHLIGHT : LASER.right} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <line ref={head} y1={PAD / 2} y2={H - PAD / 2} stroke="white" strokeOpacity={0.6} vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  )
}
