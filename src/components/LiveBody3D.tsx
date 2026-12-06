import { useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Grid, OrbitControls } from '@react-three/drei'
import * as THREE from 'three'
import { LEG, type Side } from '@/pose/landmarks'
import { LiveLift, type LivePoseFeed } from '@/pose/liveLift'
import { BodyRig, loadBodyMesh, type BodyMesh } from './bodyRig'

interface Props {
  feed: LivePoseFeed
  /** leg with an above-knee prosthesis, drawn as one */
  prosthetic?: Side | null
}

/**
 * The walker in 3-D while the camera(s) run. Renders on demand: a frame is drawn only when the
 * tracker pushes a new pose (or the view is orbited), so it costs nothing between poses and
 * never more than one render per tracked frame.
 */
export default function LiveBody3D({ feed, prosthetic = null }: Props) {
  const [mesh, setMesh] = useState<BodyMesh | null>(null)
  const [meshError, setMeshError] = useState<string | null>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    loadBodyMesh().then(setMesh, (e: unknown) => setMeshError(String(e)))
  }, [])

  return (
    <div className="relative h-[340px] overflow-hidden rounded-xl border border-white/10 bg-[#030806]">
      <Canvas frameloop="demand" camera={{ position: [1.4, 0.9, 1.85], fov: 40 }} dpr={[1, 1.5]}>
        <color attach="background" args={['#030806']} />
        <fog attach="fog" args={['#030806', 4, 11]} />
        <ambientLight intensity={0.55} />
        <directionalLight position={[2, 4, 3]} intensity={1.8} />
        <directionalLight position={[-3, 2, -2]} intensity={0.6} color="#4ade80" />
        {mesh && <LiveRig mesh={mesh} feed={feed} prosthetic={prosthetic} onSeen={setSeen} />}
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
        <OrbitControls target={[0, 0.5, 0]} makeDefault maxPolarAngle={Math.PI / 2 - 0.02} />
      </Canvas>
      <div className="pointer-events-none absolute left-3 top-3 rounded-md bg-black/60 px-2 py-1 text-xs text-white/70">
        Live 3D · drag to orbit
      </div>
      {mesh && !seen && <div className="pointer-events-none absolute inset-0 grid place-items-center text-xs text-white/40">Waiting for your whole torso in view…</div>}
      {!mesh && !meshError && <div className="absolute inset-0 grid place-items-center text-xs text-white/40">Loading body model…</div>}
      {meshError && <div className="absolute bottom-3 left-3 text-xs text-red-400">Body model failed to load: {meshError}</div>}
    </div>
  )
}

const FOOT_IDS = [LEG.left.heel, LEG.left.toe, LEG.right.heel, LEG.right.toe]

function LiveRig({
  mesh,
  feed,
  prosthetic,
  onSeen,
}: {
  mesh: BodyMesh
  feed: LivePoseFeed
  prosthetic: Side | null
  onSeen: (v: boolean) => void
}) {
  const rig = useMemo(
    () => new BodyRig(mesh, 'laser', { ghost: false, opacity: 0.95, prosthetic, level: 'above-knee' }),
    [mesh, prosthetic],
  )
  useEffect(() => () => rig.dispose(), [rig])
  const [lift] = useState(() => new LiveLift())
  const pts = useRef(Array.from({ length: 33 }, () => new THREE.Vector3()))
  const state = useRef({ version: -1, seen: false })
  const invalidate = useThree((s) => s.invalidate)

  // the tracker asks for a render whenever it has a new pose
  useEffect(() => {
    lift.reset()
    invalidate()
    return feed.listen(() => invalidate())
  }, [feed, lift, invalidate])

  useFrame(() => {
    const S = state.current
    if (S.version === feed.version) return // an orbit-only redraw
    S.version = feed.version
    const w = lift.update(feed)
    const seen = !!w
    if (seen !== S.seen) {
      S.seen = seen
      onSeen(seen)
    }
    rig.setVisible(seen)
    if (!w) return
    // MediaPipe world (y down, left +z) → three.js (y up), then feet on the floor
    const p = pts.current
    for (let i = 0; i < w.length; i++) p[i].set(w[i].x, -w[i].y, -w[i].z)
    const floor = Math.min(...FOOT_IDS.map((i) => p[i].y))
    for (const v of p) v.y -= floor
    rig.update(p)
  })

  return <primitive object={rig.group} />
}
