import { useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame } from '@react-three/fiber'
import { Grid, OrbitControls } from '@react-three/drei'
import * as THREE from 'three'
import { LEG, LM, SIDE_COLORS, kneeFlexion, type Point, type Recording, type Side } from '@/pose/landmarks'


// ---------------------------------------------------------------------------
// Playback clock shared between the 3D scene and the DOM controls (no re-renders).
// ---------------------------------------------------------------------------
class PlaybackClock {
  t = 0
  playing = true
  speed = 1
  advance(dt: number, duration: number) {
    if (!this.playing || duration <= 0) return
    this.t += dt * this.speed
    if (this.t > duration) this.t = 0 // loop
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
  restart() {
    this.t = 0
    this.playing = true
  }
}

type Prosthetic = 'none' | Side

interface Props {
  recording: Recording
}

export default function LegReplay3D({ recording }: Props) {
  const [clock] = useState(() => new PlaybackClock())
  const [prosthetic, setProsthetic] = useState<Prosthetic>(recording.prostheticSide ?? 'none')
  const [prevRec, setPrevRec] = useState(recording)
  if (prevRec !== recording) {
    setPrevRec(recording)
    setProsthetic(recording.prostheticSide ?? 'none')
  }
  const [ghosts, setGhosts] = useState(true)
  const [trails, setTrails] = useState(true)

  // Convert MediaPipe world coords (y down, z away) to three.js (y up) and put feet on the floor.
  const frames = useMemo(() => toSceneFrames(recording), [recording])

  useEffect(() => clock.restart(), [clock, recording])

  return (
    <div className="flex flex-col gap-3">
      <div className="relative h-[520px] overflow-hidden rounded-xl border border-white/10 bg-[#07090d]">
        <Canvas camera={{ position: [1.15, 0.85, 1.55], fov: 40 }} dpr={[1, 2]} shadows>
          <color attach="background" args={['#07090d']} />
          <fog attach="fog" args={['#07090d', 4, 11]} />
          <hemisphereLight args={['#bcd7ff', '#1a1a22', 0.7]} />
          <directionalLight position={[3, 5, 2]} intensity={1.6} castShadow shadow-mapSize={[1024, 1024]} />
          <directionalLight position={[-3, 2, -2]} intensity={0.4} color="#88aaff" />

          <Scene frames={frames} clock={clock} prosthetic={prosthetic} ghosts={ghosts} trails={trails} />

          <Grid
            args={[10, 10]}
            cellSize={0.1}
            cellThickness={0.5}
            cellColor="#1f2937"
            sectionSize={0.5}
            sectionThickness={1}
            sectionColor="#334155"
            fadeDistance={8}
            infiniteGrid
          />
          <mesh rotation-x={-Math.PI / 2} position-y={-0.001} receiveShadow>
            <planeGeometry args={[20, 20]} />
            <shadowMaterial opacity={0.35} />
          </mesh>
          <OrbitControls target={[0, 0.5, 0]} enableDamping makeDefault maxPolarAngle={Math.PI / 2 - 0.02} />
        </Canvas>
        <div className="pointer-events-none absolute left-3 top-3 rounded-md bg-black/60 px-2 py-1 text-xs text-white/70">
          Drag to orbit · scroll to zoom · right-drag to pan
        </div>
      </div>

      <Transport clock={clock} duration={recording.duration} />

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
        <span className="ml-auto text-xs text-white/40">
          {recording.frames.length} frames · {recording.duration.toFixed(1)}s ·{' '}
          {(recording.frames.length / Math.max(recording.duration, 0.001)).toFixed(0)} Hz
        </span>
      </div>

      <KneeChart recording={recording} clock={clock} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Data prep
// ---------------------------------------------------------------------------
interface SceneFrame {
  t: number
  p: THREE.Vector3[]
}

function toSceneFrames(rec: Recording): SceneFrame[] {
  const conv = (pt: Point) => new THREE.Vector3(pt[0], -pt[1], -pt[2])
  const frames = rec.frames.map((f) => ({ t: f.t, p: f.world.map(conv) }))
  // Floor = lowest heel/toe point over the whole clip (robust-ish: 2nd percentile).
  const footYs = frames
    .flatMap((f) => [LM.L_HEEL, LM.R_HEEL, LM.L_TOE, LM.R_TOE].map((i) => f.p[i].y))
    .sort((a, b) => a - b)
  const floor = footYs[Math.floor(footYs.length * 0.02)] ?? 0
  for (const f of frames) for (const v of f.p) v.y -= floor
  return frames
}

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
}: {
  frames: SceneFrame[]
  clock: PlaybackClock
  prosthetic: Prosthetic
  ghosts: boolean
  trails: boolean
}) {
  const duration = frames.length ? frames[frames.length - 1].t : 0
  const rigs = useRef<(RigHandle | null)[]>([])
  const trailRefs = useRef<(THREE.Line | null)[]>([])
  const scratch = useRef<THREE.Vector3[]>([])

  useFrame((_, dt) => {
    clock.advance(dt, duration)
    const c = clock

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
          opacity={g === 0 ? 1 : 0.32 * (1 - g / (GHOST_COUNT + 1))}
          prosthetic={prosthetic}
        />
      ))}
      {[SIDE_COLORS.left, SIDE_COLORS.left, SIDE_COLORS.right, SIDE_COLORS.right].map((color, k) => (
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
// Low-poly leg rig
// ---------------------------------------------------------------------------
interface RigHandle {
  update: (p: THREE.Vector3[]) => void
  setVisible: (v: boolean) => void
}

const UP = new THREE.Vector3(0, 1, 0)
const tmpDir = new THREE.Vector3()

/** Unit-height tapered prism with its base at the origin, pointing +Y. */
function segmentGeometry(rBase: number, rTip: number, sides = 6) {
  const g = new THREE.CylinderGeometry(rTip, rBase, 1, sides, 1)
  g.translate(0, 0.5, 0)
  return g
}

const GEO = {
  thigh: segmentGeometry(0.075, 0.05),
  shin: segmentGeometry(0.052, 0.034),
  foot: segmentGeometry(0.038, 0.022, 5),
  pylon: segmentGeometry(0.014, 0.014, 8),
  socket: segmentGeometry(0.058, 0.04, 8),
  pelvis: segmentGeometry(0.05, 0.05, 6),
  torso: segmentGeometry(0.03, 0.03, 6),
  joint: new THREE.IcosahedronGeometry(1, 0),
}

function place(mesh: THREE.Object3D, a: THREE.Vector3, b: THREE.Vector3, lengthScale = 1) {
  tmpDir.subVectors(b, a)
  const len = tmpDir.length() * lengthScale
  if (len < 1e-5) return
  mesh.position.copy(a)
  mesh.quaternion.setFromUnitVectors(UP, tmpDir.normalize())
  mesh.scale.set(1, len, 1)
}

function Rig({
  ghost,
  opacity,
  prosthetic,
  ref,
}: {
  ghost: boolean
  opacity: number
  prosthetic: Prosthetic
  ref: (r: RigHandle | null) => void
}) {
  const group = useRef<THREE.Group>(null)

  const materials = useMemo(() => {
    const mk = (color: string, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
      new THREE.MeshStandardMaterial({
        color,
        flatShading: true,
        roughness: 0.55,
        metalness: 0.05,
        transparent: ghost,
        opacity,
        wireframe: ghost,
        depthWrite: !ghost,
        ...extra,
      })
    return {
      left: mk(SIDE_COLORS.left),
      right: mk(SIDE_COLORS.right),
      body: mk('#94a3b8'),
      joint: mk('#f8fafc', { roughness: 0.3, emissive: '#ffffff', emissiveIntensity: ghost ? 0 : 0.15 }),
      metal: mk('#cbd5e1', { metalness: 0.9, roughness: 0.25 }),
      socket: mk('#334155', { roughness: 0.4 }),
    }
  }, [ghost, opacity])

  useEffect(() => () => Object.values(materials).forEach((m) => m.dispose()), [materials])

  useEffect(() => {
    // Index the rig's named meshes once.
    const P: Record<string, THREE.Object3D | undefined> = {}
    group.current?.traverse((o) => {
      if (o.name) P[o.name] = o
    })
    ref({
      setVisible: (v) => {
        if (group.current) group.current.visible = v
      },
      update: (p) => {
        const hipMid = tmpA.addVectors(p[LM.L_HIP], p[LM.R_HIP]).multiplyScalar(0.5)
        const shMid = tmpB.addVectors(p[LM.L_SHOULDER], p[LM.R_SHOULDER]).multiplyScalar(0.5)
        if (P.pelvis) place(P.pelvis, p[LM.L_HIP], p[LM.R_HIP])
        // short torso stub (35% of the way to the shoulders) just for context
        if (P.torso) place(P.torso, hipMid, shMid, 0.35)

        for (const side of ['left', 'right'] as const) {
          const l = LEG[side]
          const isPro = prosthetic === side
          const thigh = P[`${side}-thigh`]
          const shin = P[`${side}-shin`]
          const pylon = P[`${side}-pylon`]
          const socket = P[`${side}-socket`]
          const foot = P[`${side}-foot`]
          if (thigh) place(thigh, p[l.hip], p[l.knee])
          if (shin) {
            shin.visible = !isPro
            place(shin, p[l.knee], p[l.ankle])
          }
          if (pylon) {
            pylon.visible = isPro
            place(pylon, p[l.knee], p[l.ankle])
          }
          if (socket) {
            socket.visible = isPro
            place(socket, p[l.knee], p[l.ankle], 0.32)
          }
          if (foot) place(foot, p[l.heel], p[l.toe])
          for (const j of ['hip', 'knee', 'ankle'] as const) {
            const m = P[`${side}-j-${j}`]
            if (m) m.position.copy(p[l[j]])
          }
        }
      },
    })
    return () => ref(null)
  }, [ref, prosthetic])

  const jointSize = ghost ? 0.022 : 0.032

  return (
    <group ref={group}>
      <mesh name={'pelvis'} geometry={GEO.pelvis} material={materials.body} castShadow={!ghost} />
      <mesh name={'torso'} geometry={GEO.torso} material={materials.body} castShadow={!ghost} />
      {(['left', 'right'] as const).map((side) => (
        <group key={side}>
          <mesh name={`${side}-thigh`} geometry={GEO.thigh} material={materials[side]} castShadow={!ghost} />
          <mesh name={`${side}-shin`} geometry={GEO.shin} material={materials[side]} castShadow={!ghost} />
          <mesh name={`${side}-pylon`} geometry={GEO.pylon} material={materials.metal} castShadow={!ghost} />
          <mesh name={`${side}-socket`} geometry={GEO.socket} material={materials.socket} castShadow={!ghost} />
          <mesh name={`${side}-foot`} geometry={GEO.foot} material={materials[side]} castShadow={!ghost} />
          {(['hip', 'knee', 'ankle'] as const).map((j) => (
            <mesh
              key={j}
              name={`${side}-j-${j}`}
              geometry={GEO.joint}
              material={materials.joint}
              scale={jointSize}
              castShadow={!ghost}
            />
          ))}
        </group>
      ))}
    </group>
  )
}

const tmpA = new THREE.Vector3()
const tmpB = new THREE.Vector3()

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
function KneeChart({ recording, clock }: { recording: Recording; clock: PlaybackClock }) {
  const W = 1000
  const H = 160
  const PAD = 28
  const { paths, maxY } = useMemo(() => {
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
    return { paths, maxY }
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
          <span className="h-2 w-2 rounded-full" style={{ background: SIDE_COLORS.left }} /> Left
        </span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full" style={{ background: SIDE_COLORS.right }} /> Right
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-40 w-full" preserveAspectRatio="none">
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
        <path d={paths[0]} fill="none" stroke={SIDE_COLORS.left} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <path d={paths[1]} fill="none" stroke={SIDE_COLORS.right} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <line ref={head} y1={PAD / 2} y2={H - PAD / 2} stroke="white" strokeOpacity={0.6} vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  )
}
