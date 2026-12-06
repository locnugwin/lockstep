import { useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Grid, OrbitControls } from '@react-three/drei'
import * as THREE from 'three'
import { LEG, LM, kneeFlexion, type Recording, type Side } from '@/pose/landmarks'
import { toSceneFrames, type SceneFrame } from '@/pose/sceneFrames'
import { gaitMetrics } from '@/pose/gaitMetrics'


// ---------------------------------------------------------------------------
// Playback clock shared between the 3D scene and the DOM controls (no re-renders).
// ---------------------------------------------------------------------------
class PlaybackClock {
  t = 0
  playing = true
  speed = 1
  /** loop only this stretch (s), e.g. one moment of a debrief */
  range: [number, number] | null = null
  advance(dt: number, duration: number) {
    if (!this.playing || duration <= 0) return
    this.t += dt * this.speed
    if (this.range) {
      if (this.t > this.range[1] || this.t < this.range[0]) this.t = this.range[0]
    } else if (this.t > duration) this.t = 0 // loop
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
  /** loop [t0, t1] at this speed, or the whole recording at normal speed when null */
  focus(range: [number, number] | null, speed = 1) {
    this.range = range
    this.speed = speed
    if (range) this.t = range[0]
    this.playing = true
  }
  restart() {
    this.t = 0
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
  const [ghosts, setGhosts] = useState(true)
  const [trails, setTrails] = useState(true)
  const [travel, setTravel] = useState(false)

  // Convert MediaPipe world coords (y down, z away) to three.js (y up) and put feet on the floor.
  const frames = useMemo(() => toSceneFrames(recording, travel), [recording, travel])

  useEffect(() => clock.restart(), [clock, recording])

  // loop the focused moment (or the whole walk when there is none)
  const f0 = focus?.t0
  const f1 = focus?.t1
  const fSpeed = focus?.speed
  useEffect(() => {
    if (f0 === undefined || f1 === undefined) clock.focus(null)
    else clock.focus([f0, Math.max(f1, f0 + 0.2)], fSpeed ?? 0.5)
  }, [clock, f0, f1, fSpeed])
  const highlight = focus?.side ?? null
  const band = focus && focus.t1 - focus.t0 < recording.duration * 0.9 ? { t0: focus.t0, t1: focus.t1 } : null

  return (
    <div className="flex flex-col gap-3">
      <div className={`relative ${heightClass} overflow-hidden rounded-xl border border-white/10 bg-[#030806]`}>
        <Canvas camera={{ position: [1.15, 0.85, 1.55], fov: 40 }} dpr={[1, 2]}>
          <color attach="background" args={['#030806']} />
          <fog attach="fog" args={['#030806', 4, 11]} />

          <Scene
            frames={frames}
            clock={clock}
            prosthetic={prosthetic}
            ghosts={ghosts}
            trails={trails}
            follow={travel}
            highlight={highlight}
          />
          {focus?.view && <CameraPreset view={focus.view} side={highlight ?? recording.prostheticSide ?? null} />}

          <Grid
            args={[10, 10]}
            cellSize={0.1}
            cellThickness={0.5}
            cellColor="#0c2016"
            sectionSize={0.5}
            sectionThickness={1}
            sectionColor="#14532d"
            fadeDistance={8}
            infiniteGrid
          />
          <OrbitControls target={[0, 0.5, 0]} enableDamping makeDefault maxPolarAngle={Math.PI / 2 - 0.02} />
        </Canvas>
        <div className="pointer-events-none absolute left-3 top-3 rounded-md bg-black/60 px-2 py-1 text-xs text-white/70">
          Drag to orbit · scroll to zoom · right-drag to pan
        </div>
        {focus && (
          <div className="pointer-events-none absolute right-3 top-3 rounded-md bg-black/60 px-2 py-1 text-xs text-white/80">
            {(focus.speed ?? 0.5) < 1 ? `${focus.speed ?? 0.5}× slow motion` : 'Replay'}
          </div>
        )}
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
        <span className="ml-auto text-xs text-white/40">
          {recording.frames.length} frames · {recording.duration.toFixed(1)}s ·{' '}
          {(recording.frames.length / Math.max(recording.duration, 0.001)).toFixed(0)} Hz
        </span>
      </div>
      )}

<<<<<<< HEAD
      <KneeChart recording={recording} clock={clock} band={band} highlight={highlight} />
=======
      <KneeChart recording={recording} clock={clock} />
      <GaitNumbers recording={recording} prosthetic={prosthetic === 'none' ? null : prosthetic} />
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

function GaitNumbers({ recording, prosthetic }: { recording: Recording; prosthetic: Side | null }) {
  const g = useMemo(() => gaitMetrics(recording, prosthetic), [recording, prosthetic])
  const rows = GAIT_LABELS.filter(([k]) => g.values[k as keyof typeof g.values])
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-xs">
      <div className="mb-2 flex items-center gap-3 text-white/50">
        <span className="uppercase tracking-wider">Gait numbers</span>
        <span>{g.steps} clean steps (turns and unreliable stretches left out)</span>
      </div>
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
>>>>>>> 9716f13c439a202a4fa3539b9a900055bd85cdaa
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
  frames,
  clock,
  prosthetic,
  ghosts,
  trails,
  follow,
  highlight = null,
}: {
  frames: SceneFrame[]
  clock: PlaybackClock
  prosthetic: Prosthetic
  ghosts: boolean
  trails: boolean
  /** keep the camera on the walker as it travels */
  follow: boolean
  /** leg drawn in the highlight colour */
  highlight?: Side | null
}) {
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
          ref={(r) => {
            rigs.current[g] = r
          }}
          ghost={g > 0}
          opacity={g === 0 ? 0.95 : 0.22 * (1 - g / (GHOST_COUNT + 1))}
          prosthetic={prosthetic}
          highlight={highlight}
        />
      ))}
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
// Laser leg rig: each leg is one smooth tube (Catmull-Rom spline through hip, knee, ankle,
// mid-foot and toe) traced in glowing green lines, regenerated every frame so it bends and
// stretches with the joints.
// ---------------------------------------------------------------------------
interface RigHandle {
  update: (p: THREE.Vector3[]) => void
  setVisible: (v: boolean) => void
}

/** Laser colours for the replay (two greens so left/right stay distinguishable). */
const LASER = { left: '#1fff66', right: '#a6ff1f' } as const
/** a leg being talked about */
const HIGHLIGHT = '#ff7a2e'
const RADIAL = 10 // lines around each tube

const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
/** rounded closed tip at f = 1 */
const cap = (f: number) => Math.sqrt(Math.max(0, 1 - f ** 6))

/** cross-section radii [along the reference axis, across it] at position f (0..1) along a segment */
type Profile = (f: number) => [number, number]

const THIGH: Profile = (f) => {
  const r = lerp(0.074, 0.05, f) + 0.012 * Math.sin(Math.PI * f) * (1 - f)
  return [r, r * 1.1]
}
const SHIN: Profile = (f) => {
  const r = lerp(0.05, 0.031, f) + 0.012 * Math.sin(Math.PI * Math.min(1, f / 0.65))
  return [r, r * 1.08]
}
/** prosthetic shank: socket under the knee, thin pylon, widening into the foot */
const PYLON: Profile = (f) => {
  let r = lerp(0.058, 0.048, Math.min(1, f / 0.3))
  r = lerp(r, 0.013, smooth(0.28, 0.42, f))
  r = lerp(r, 0.031, smooth(0.86, 1, f))
  return [r, r]
}
/** the leg's last bit, ankle down into the top of the foot, closing inside it */
const ANKLE_END: Profile = (f) => {
  const r = lerp(0.032, 0.026, f) * cap(f)
  return [r, r]
}
/** foot, heel to ball: rounded heel, widening toward the ball of the foot [width, height] */
const REARFOOT: Profile = (f) => {
  const c = Math.sqrt(Math.sin((Math.PI / 2) * Math.min(1, f / 0.3)))
  return [lerp(0.03, 0.046, f) * c, lerp(0.04, 0.032, f) * c]
}
/** foot, ball to toe tip: flatter and narrowing to a rounded toe */
const FOREFOOT: Profile = (f) => {
  const c = cap(f)
  return [lerp(0.046, 0.032, f) * c, lerp(0.032, 0.015, f) * c]
}
const PELVIS: Profile = (f) => {
  const c = Math.sqrt(Math.max(0, 1 - (2 * f - 1) ** 6))
  const r = (0.045 + 0.012 * Math.sin(Math.PI * f)) * c
  return [r * 1.1, r * 0.75]
}
const SPINE: Profile = (f) => {
  const r = lerp(0.032, 0.024, f) * cap(f)
  return [r, r * 0.8]
}

const C = new THREE.Vector3()
const T = new THREE.Vector3()
const A = new THREE.Vector3()
const B = new THREE.Vector3()

/** A tube along a spline, drawn as lines (strands + rings) with a faint additive fill. */
class LaserTube {
  readonly group = new THREE.Group()
  private readonly pos: THREE.BufferAttribute
  private readonly rings: { seg: number; f: number }[] = []
  private readonly curve = new THREE.CatmullRomCurve3([], false, 'centripetal')
  private readonly lastA = new THREE.Vector3(1, 0, 0)
  private readonly geos: THREE.BufferGeometry[] = []
  private readonly mats: THREE.Material[] = []

  private readonly profiles: Profile[]

  constructor(samples: number[], profiles: Profile[], color: string, opacity: number, ghost: boolean) {
    this.profiles = profiles
    samples.forEach((n, seg) => {
      for (let s = 0; s < n; s++) this.rings.push({ seg, f: s / n })
    })
    this.rings.push({ seg: samples.length - 1, f: 1 })
    const R = this.rings.length
    this.pos = new THREE.BufferAttribute(new Float32Array(R * RADIAL * 3), 3)
    this.pos.setUsage(THREE.DynamicDrawUsage)

    // strands along the tube, plus a ring every other cross-section
    const li: number[] = []
    for (let i = 0; i < R; i++)
      for (let j = 0; j < RADIAL; j++) {
        const v = i * RADIAL + j
        if (i < R - 1) li.push(v, v + RADIAL)
        if (i % 3 === 0 || i === R - 1) li.push(v, i * RADIAL + ((j + 1) % RADIAL))
      }
    const lineGeo = new THREE.BufferGeometry()
    lineGeo.setAttribute('position', this.pos)
    lineGeo.setIndex(li)
    const lineMat = new THREE.LineBasicMaterial({
      color,
      transparent: true,
      opacity: opacity * 0.6,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })
    const lines = new THREE.LineSegments(lineGeo, lineMat)
    lines.frustumCulled = false
    this.group.add(lines)
    this.geos.push(lineGeo)
    this.mats.push(lineMat)

    if (!ghost) {
      const tri: number[] = []
      for (let i = 0; i < R - 1; i++)
        for (let j = 0; j < RADIAL; j++) {
          const a = i * RADIAL + j
          const b = i * RADIAL + ((j + 1) % RADIAL)
          tri.push(a, a + RADIAL, b, b, a + RADIAL, b + RADIAL)
        }
      const skinGeo = new THREE.BufferGeometry()
      skinGeo.setAttribute('position', this.pos)
      skinGeo.setIndex(tri)
      const skinMat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.045,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      })
      const skin = new THREE.Mesh(skinGeo, skinMat)
      skin.frustumCulled = false
      this.group.add(skin)
      this.geos.push(skinGeo)
      this.mats.push(skinMat)
    }
  }

  /**
   * @param ctrl spline control points (profiles.length + 1 of them)
   * @param ref  direction the first cross-section radius follows (keeps strands from twisting)
   */
  update(ctrl: THREE.Vector3[], ref: THREE.Vector3) {
    const pts = this.curve.points
    while (pts.length < ctrl.length) pts.push(new THREE.Vector3())
    for (let i = 0; i < ctrl.length; i++) {
      if (!Number.isFinite(ctrl[i].x + ctrl[i].y + ctrl[i].z)) {
        this.group.visible = false
        return
      }
      pts[i].copy(ctrl[i])
      // coincident points break the centripetal parameterisation
      if (i > 0 && pts[i].distanceToSquared(pts[i - 1]) < 1e-8) pts[i].y -= 1e-3
    }
    this.group.visible = true
    const nSeg = ctrl.length - 1
    const arr = this.pos.array as Float32Array
    this.rings.forEach(({ seg, f }, i) => {
      const t = Math.min(1, (seg + f) / nSeg)
      this.curve.getPoint(t, C)
      this.curve.getTangent(t, T)
      A.copy(ref).addScaledVector(T, -ref.dot(T))
      if (A.lengthSq() < 1e-6) A.copy(this.lastA)
      A.normalize()
      this.lastA.copy(A)
      B.crossVectors(T, A).normalize()
      const [ra, rb] = this.profiles[seg](f)
      for (let j = 0; j < RADIAL; j++) {
        const th = (j / RADIAL) * Math.PI * 2
        const ca = Math.cos(th) * ra
        const sb = Math.sin(th) * rb
        const o = (i * RADIAL + j) * 3
        arr[o] = C.x + A.x * ca + B.x * sb
        arr[o + 1] = C.y + A.y * ca + B.y * sb
        arr[o + 2] = C.z + A.z * ca + B.z * sb
      }
    })
    this.pos.needsUpdate = true
  }

  dispose() {
    this.geos.forEach((g) => g.dispose())
    this.mats.forEach((m) => m.dispose())
  }
}

let glowTexture: THREE.Texture | null = null
/** soft round sprite for the joint nodes */
function glow() {
  if (glowTexture) return glowTexture
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')!
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32)
  grad.addColorStop(0, 'rgba(255,255,255,1)')
  grad.addColorStop(0.25, 'rgba(255,255,255,0.8)')
  grad.addColorStop(1, 'rgba(255,255,255,0)')
  g.fillStyle = grad
  g.fillRect(0, 0, 64, 64)
  glowTexture = new THREE.CanvasTexture(c)
  return glowTexture
}

const JOINTS = ['hip', 'knee', 'ankle'] as const
const X_AXIS = new THREE.Vector3(1, 0, 0)
const Y_AXIS = new THREE.Vector3(0, 1, 0)
const lat = new THREE.Vector3()
const fwd = new THREE.Vector3()
const hipMid = new THREE.Vector3()
const shMid = new THREE.Vector3()
const footAxis = new THREE.Vector3()
const footUp = new THREE.Vector3()
const heelPt = new THREE.Vector3()
const ballPt = new THREE.Vector3()
const toePt = new THREE.Vector3()
const ankleEnd = new THREE.Vector3()
const pelvisA = new THREE.Vector3()
const pelvisB = new THREE.Vector3()
const spineTop = new THREE.Vector3()

class LaserRig implements RigHandle {
  readonly group = new THREE.Group()
  private readonly legs: Record<Side, { main: LaserTube; foot: LaserTube }>
  private readonly pelvis: LaserTube
  private readonly spine: LaserTube
  private readonly joints: THREE.Points | null = null
  private readonly jointPos: THREE.BufferAttribute | null = null

  constructor(ghost: boolean, opacity: number, prosthetic: Prosthetic, highlight: Side | null = null) {
    const tube = (samples: number[], profiles: Profile[], color: string) => {
      const t = new LaserTube(samples, profiles, color, opacity, ghost)
      this.group.add(t.group)
      return t
    }
    const leg = (side: Side) => ({
<<<<<<< HEAD
      main: tube([14, 14, 5, 6], [THIGH, prosthetic === side ? PYLON : SHIN, MIDFOOT, FOREFOOT], highlight === side ? HIGHLIGHT : LASER[side]),
      heel: tube([5], [HEEL], highlight === side ? HIGHLIGHT : LASER[side]),
=======
      main: tube([14, 14, 4], [THIGH, prosthetic === side ? PYLON : SHIN, ANKLE_END], LASER[side]),
      foot: tube([8, 7], [REARFOOT, FOREFOOT], LASER[side]),
>>>>>>> 9716f13c439a202a4fa3539b9a900055bd85cdaa
    })
    this.legs = { left: leg('left'), right: leg('right') }
    this.pelvis = tube([12], [PELVIS], '#3dd68c')
    this.spine = tube([8], [SPINE], '#3dd68c')

    if (!ghost) {
      this.jointPos = new THREE.BufferAttribute(new Float32Array(6 * 3), 3)
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', this.jointPos)
      this.joints = new THREE.Points(
        g,
        new THREE.PointsMaterial({
          color: '#eafff2',
          size: 0.05,
          map: glow(),
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      )
      this.joints.frustumCulled = false
      this.group.add(this.joints)
    }
  }

  setVisible(v: boolean) {
    this.group.visible = v
  }

  update(p: THREE.Vector3[]) {
    // body axes: lateral (left hip -> right hip) and forward
    lat.subVectors(p[LM.R_HIP], p[LM.L_HIP])
    if (lat.lengthSq() < 1e-8) lat.copy(X_AXIS)
    lat.normalize()
    fwd.crossVectors(lat, Y_AXIS)
    if (fwd.lengthSq() < 1e-6) fwd.copy(X_AXIS)
    fwd.normalize()
    hipMid.addVectors(p[LM.L_HIP], p[LM.R_HIP]).multiplyScalar(0.5)
    shMid.addVectors(p[LM.L_SHOULDER], p[LM.R_SHOULDER]).multiplyScalar(0.5)

    // pelvis: hip to hip, a little wider so the hip joints sit inside it
    pelvisA.lerpVectors(p[LM.L_HIP], p[LM.R_HIP], -0.1)
    pelvisB.lerpVectors(p[LM.L_HIP], p[LM.R_HIP], 1.1)
    this.pelvis.update([pelvisA, pelvisB], Y_AXIS)
    // short spine stub, 35% of the way to the shoulders, for context
    spineTop.lerpVectors(hipMid, shMid, 0.35)
    this.spine.update([hipMid, spineTop], lat)

    let k = 0
    for (const side of ['left', 'right'] as const) {
      const l = LEG[side]
      // foot: along the sole from heel to toe, lifted by its own thickness; "up" is the
      // foot's own (toward the ankle), so it tilts with the foot at heel strike / push-off
      footAxis.subVectors(p[l.toe], p[l.heel])
      const footLen = footAxis.length()
      footAxis.normalize()
      footUp.subVectors(p[l.ankle], p[l.heel])
      footUp.addScaledVector(footAxis, -footUp.dot(footAxis))
      if (footUp.lengthSq() < 1e-8) footUp.copy(Y_AXIS)
      footUp.normalize()
      heelPt.copy(p[l.heel]).addScaledVector(footUp, 0.038).addScaledVector(footAxis, -0.01)
      ballPt.lerpVectors(p[l.heel], p[l.toe], 0.62).addScaledVector(footUp, 0.03)
      toePt.copy(p[l.toe]).addScaledVector(footUp, 0.016).addScaledVector(footAxis, Math.min(0.02, footLen * 0.08))
      this.legs[side].foot.update([heelPt, ballPt, toePt], lat)
      // the leg ends at the ankle and blends down into the top of the foot
      ankleEnd.lerpVectors(heelPt, ballPt, 0.35).lerp(p[l.ankle], 0.45)
      this.legs[side].main.update([p[l.hip], p[l.knee], p[l.ankle], ankleEnd], lat)
      if (this.jointPos) for (const j of JOINTS) this.jointPos.setXYZ(k++, p[l[j]].x, p[l[j]].y, p[l[j]].z)
    }
    if (this.jointPos) this.jointPos.needsUpdate = true
  }

  dispose() {
    this.pelvis.dispose()
    this.spine.dispose()
    for (const s of ['left', 'right'] as const) {
      this.legs[s].main.dispose()
      this.legs[s].foot.dispose()
    }
    if (this.joints) {
      this.joints.geometry.dispose()
      ;(this.joints.material as THREE.Material).dispose()
    }
  }
}

function Rig({
  ghost,
  opacity,
  prosthetic,
  highlight = null,
  ref,
}: {
  ghost: boolean
  opacity: number
  prosthetic: Prosthetic
  highlight?: Side | null
  ref: (r: RigHandle | null) => void
}) {
  const rig = useMemo(() => new LaserRig(ghost, opacity, prosthetic, highlight), [ghost, opacity, prosthetic, highlight])
  useEffect(() => () => rig.dispose(), [rig])
  useEffect(() => {
    ref(rig)
    return () => ref(null)
  }, [rig, ref])
  return <primitive object={rig.group} />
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
const TARGET = new THREE.Vector3(0, 0.5, 0)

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
  band = null,
  highlight = null,
}: {
  recording: Recording
  clock: PlaybackClock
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
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-40 w-full" preserveAspectRatio="none">
        {unsure.map(([a, b]) => (
          <rect key={a} x={a} width={Math.max(2, b - a)} y={PAD / 2} height={H - PAD} fill="rgba(255,255,255,0.07)" />
        ))}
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
            x={PAD + (band.t0 / Math.max(recording.duration, 0.001)) * (W - PAD * 2)}
            width={Math.max(2, ((band.t1 - band.t0) / Math.max(recording.duration, 0.001)) * (W - PAD * 2))}
            y={PAD / 2}
            height={H - PAD}
            fill={HIGHLIGHT}
            fillOpacity={0.14}
          />
        )}
        <path d={paths[0]} fill="none" stroke={highlight === 'left' ? HIGHLIGHT : LASER.left} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <path d={paths[1]} fill="none" stroke={highlight === 'right' ? HIGHLIGHT : LASER.right} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <line ref={head} y1={PAD / 2} y2={H - PAD / 2} stroke="white" strokeOpacity={0.6} vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  )
}
