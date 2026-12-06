import { useEffect, useMemo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import { LEG, LM, type Side } from '@/pose/landmarks'
import type { SceneFrame } from '@/pose/sceneFrames'
import type { Deviation, DeviationResult } from '@/pose/deviations'
import { CORRECTED_COLOR, ISSUE_COLOR, ISSUE_NAME, issueKey, type FormView, type Practice } from './formCheckShared'

/**
 * "Form check" for the 3D replay: the knee buckles and swing-outs found in the walk, a
 * corrected body to compare against (overlaid, or side by side), and markers on the body
 * while each one plays: a ring round the buckling knee with its angle, and the swinging
 * foot's actual path next to the path it should take.
 */

/** interpolated scene points at t (written into out) */
function sampleInto(frames: SceneFrame[], t: number, out: THREE.Vector3[]) {
  if (!frames.length) return out
  let lo = 0
  let hi = frames.length - 1
  if (t <= frames[0].t) hi = 0
  else if (t >= frames[hi].t) lo = hi
  else
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1
      if (frames[m].t <= t) lo = m
      else hi = m
    }
  const a = frames[lo]
  const b = frames[hi]
  const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0
  for (let i = 0; i < a.p.length; i++) (out[i] ??= new THREE.Vector3()).lerpVectors(a.p[i], b.p[i], k)
  return out
}

// ---------------------------------------------------------------------------
// 3D markers
// ---------------------------------------------------------------------------
/** a text label drawn into the scene (a sprite with a canvas texture; redrawn only when the text changes) */
class TextSprite {
  readonly sprite: THREE.Sprite
  private readonly canvas = document.createElement('canvas')
  private readonly texture: THREE.CanvasTexture
  private text = ''
  private readonly color: string
  constructor(color: string, height = 0.055) {
    this.color = color
    this.canvas.width = 256
    this.canvas.height = 64
    this.texture = new THREE.CanvasTexture(this.canvas)
    this.texture.colorSpace = THREE.SRGBColorSpace
    this.sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.texture, transparent: true, depthTest: false }))
    this.sprite.scale.set(height * 4, height, 1)
    this.sprite.renderOrder = 10
  }
  set(text: string) {
    if (text === this.text) return
    this.text = text
    const g = this.canvas.getContext('2d')!
    g.clearRect(0, 0, 256, 64)
    g.font = '600 34px ui-sans-serif, system-ui, sans-serif'
    const w = Math.min(250, g.measureText(text).width + 24)
    g.fillStyle = 'rgba(0,0,0,0.65)'
    g.beginPath()
    g.roundRect((256 - w) / 2, 8, w, 48, 10)
    g.fill()
    g.fillStyle = this.color
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText(text, 128, 33)
    this.texture.needsUpdate = true
  }
  show(on: boolean) {
    this.sprite.visible = on
  }
  moveTo(p: THREE.Vector3) {
    this.sprite.position.copy(p)
  }
  dispose() {
    this.texture.dispose()
    this.sprite.material.dispose()
  }
}

function useTextSprite(color: string, text = '', height?: number) {
  const ts = useMemo(() => {
    const t = new TextSprite(color, height)
    t.set(text)
    return t
  }, [color, text, height])
  useEffect(() => () => ts.dispose(), [ts])
  return ts
}
interface ClockLike {
  t: number
}

/** a pulsing ring round the knee while it buckles, with the bend in degrees */
function BuckleRing({ item, frames, clock }: { item: Deviation; frames: SceneFrame[]; clock: ClockLike }) {
  const group = useRef<THREE.Group>(null)
  const label = useTextSprite(ISSUE_COLOR.kneeBuckle, '', 0.075)
  const scratch = useRef<THREE.Vector3[]>([])
  const l = LEG[item.side]
  useFrame(({ clock: c }) => {
    const g = group.current
    if (!g) return
    const on = clock.t >= item.t0 - 0.05 && clock.t <= item.t1 + 0.1
    g.visible = on
    label.show(on)
    if (!on) return
    const p = sampleInto(frames, clock.t, scratch.current)
    g.position.copy(p[l.knee])
    // face the ring along the leg
    const up = new THREE.Vector3().subVectors(p[l.hip], p[l.ankle]).normalize()
    g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), up)
    g.scale.setScalar(1 + 0.12 * Math.sin(c.elapsedTime * 8))
    const a = new THREE.Vector3().subVectors(p[l.hip], p[l.knee])
    const b = new THREE.Vector3().subVectors(p[l.ankle], p[l.knee])
    label.set(`knee ${Math.round(180 - THREE.MathUtils.radToDeg(a.angleTo(b)))}°`)
    label.moveTo(p[l.knee].clone().add(new THREE.Vector3(0, 0.02, 0)))
  })
  return (
    <>
      <group ref={group} visible={false}>
        <mesh rotation={[Math.PI / 2, 0, 0]}>
          <torusGeometry args={[0.075, 0.006, 8, 40]} />
          <meshBasicMaterial color={ISSUE_COLOR.kneeBuckle} transparent opacity={0.9} blending={THREE.AdditiveBlending} depthWrite={false} />
        </mesh>
      </group>
      {/* anchored at its left edge: drawn beside the knee */}
      <primitive object={label.sprite} center={[-0.15, 0.5]} />
    </>
  )
}

/** the swinging foot's actual path (issue colour) and the corrected one (cyan), shown around the swing */
function SwingPaths({
  item,
  frames,
  fixed,
  fixedOffset,
  clock,
}: {
  item: Deviation
  frames: SceneFrame[]
  fixed: SceneFrame[] | null
  fixedOffset: THREE.Vector3
  clock: ClockLike
}) {
  const group = useRef<THREE.Group>(null)
  const lines = useMemo(() => {
    const path = (fr: SceneFrame[], off: THREE.Vector3) => {
      const pts: THREE.Vector3[] = []
      const tmp: THREE.Vector3[] = []
      const n = 40
      for (let k = 0; k <= n; k++) {
        const t = item.t0 - 0.05 + ((item.t1 - item.t0 + 0.1) * k) / n
        pts.push(sampleInto(fr, t, tmp)[LEG[item.side].ankle].clone().add(off).setY(0.012))
      }
      return new THREE.BufferGeometry().setFromPoints(pts)
    }
    return { actual: path(frames, new THREE.Vector3()), fixed: fixed ? path(fixed, new THREE.Vector3()) : null }
  }, [item, frames, fixed])
  // the corrected path goes with the corrected body (which may stand beside you)
  const fixedGroup = useRef<THREE.Group>(null)
  const objects = useMemo(
    () => ({
      actual: new THREE.Line(lines.actual, new THREE.LineBasicMaterial({ color: ISSUE_COLOR.circumduction, transparent: true, opacity: 0.95 })),
      fixed: lines.fixed ? new THREE.Line(lines.fixed, new THREE.LineBasicMaterial({ color: CORRECTED_COLOR, transparent: true, opacity: 0.95 })) : null,
    }),
    [lines],
  )
  useEffect(
    () => () => {
      for (const o of [objects.actual, objects.fixed]) {
        o?.geometry.dispose()
        ;(o?.material as THREE.Material | undefined)?.dispose()
      }
    },
    [objects],
  )
  useFrame(() => {
    if (group.current) group.current.visible = clock.t >= item.t0 - 0.4 && clock.t <= item.t1 + 0.6
    fixedGroup.current?.position.copy(fixedOffset)
  })
  return (
    <group ref={group} visible={false}>
      <primitive object={objects.actual} />
      {objects.fixed && (
        <group ref={fixedGroup}>
          <primitive object={objects.fixed} />
        </group>
      )}
    </group>
  )
}

export function IssueMarkers({
  items,
  frames,
  fixed,
  fixedOffset,
  clock,
}: {
  items: Deviation[]
  frames: SceneFrame[]
  fixed: SceneFrame[] | null
  fixedOffset: THREE.Vector3
  clock: ClockLike
}) {
  return (
    <group>
      {items.map((it) =>
        it.kind === 'kneeBuckle' ? (
          <BuckleRing key={issueKey(it)} item={it} frames={frames} clock={clock} />
        ) : (
          <SwingPaths key={issueKey(it)} item={it} frames={frames} fixed={fixed} fixedOffset={fixedOffset} clock={clock} />
        ),
      )}
    </group>
  )
}

/** a name floating over a body (side-by-side view) */
export function BodyLabel({ frames, clock, offset, text, color }: { frames: SceneFrame[]; clock: ClockLike; offset: THREE.Vector3; text: string; color: string }) {
  const label = useTextSprite(color, text, 0.07)
  const scratch = useRef<THREE.Vector3[]>([])
  useFrame(() => {
    if (!frames.length) return
    const p = sampleInto(frames, clock.t, scratch.current)
    label.moveTo(
      new THREE.Vector3((p[LM.L_HIP].x + p[LM.R_HIP].x) / 2, Math.max(p[LM.L_HIP].y, p[LM.R_HIP].y) + 0.2, (p[LM.L_HIP].z + p[LM.R_HIP].z) / 2).add(offset),
    )
  })
  return <primitive object={label.sprite} />
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------
const fmtT = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`

export function FormPanel({
  result,
  view,
  setView,
  practice,
  setPractice,
  practiceSide,
  activeKey,
  onPick,
  onClear,
  disabled,
}: {
  result: DeviationResult
  view: FormView
  setView: (v: FormView) => void
  practice: Practice
  setPractice: (p: Practice) => void
  practiceSide: Side
  activeKey: string | null
  onPick: (d: Deviation) => void
  onClear: () => void
  /** e.g. while showing raw tracking */
  disabled?: string
}) {
  const summary = (['kneeBuckle', 'circumduction'] as const).map((kind) => {
    const parts = result.stats
      .filter((s) => s.kind === kind && s.checked > 0)
      .map((s) => `${s.side} ${s.flagged}/${s.checked}`)
    return { kind, text: parts.join(' · ') }
  })
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-xs">
      <div className="mb-2 flex flex-wrap items-center gap-3 text-white/50">
        <span className="uppercase tracking-wider">Form check</span>
        <span>knee buckling in stance and swinging the leg out, step by step</span>
        <div className="ml-auto flex items-center gap-2">
          <span>Corrected body</span>
          <div className="inline-flex overflow-hidden rounded-lg border border-white/15" role="group" aria-label="Corrected body">
            {(
              [
                ['off', 'Off'],
                ['overlay', 'Overlay'],
                ['side', 'Side by side'],
              ] as const
            ).map(([v, label], i) => (
              <button
                key={v}
                disabled={!!disabled}
                className={`px-2 py-0.5 ${i ? 'border-l border-white/15' : ''} ${view === v ? 'bg-cyan-500/20 text-cyan-300' : 'text-white/70 hover:bg-white/5'} disabled:opacity-40`}
                aria-pressed={view === v}
                onClick={() => setView(v)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-1" title={`Put the mistake into this walk on the ${practiceSide} leg (every other step) to see what it looks like and how it is caught`}>
            Show a mistake
            <select className="btn btn-ghost py-0.5 text-xs" disabled={!!disabled} value={practice} onChange={(e) => setPractice(e.target.value as Practice)}>
              <option value="none">None (your walk)</option>
              <option value="buckle">Knee buckle</option>
              <option value="swing">Swinging out</option>
            </select>
          </label>
        </div>
      </div>
      {disabled ? (
        <p className="text-white/40">{disabled}</p>
      ) : (
        <>
          <div className="mb-2 flex flex-wrap gap-4 text-white/50">
            {summary.map(({ kind, text }) => (
              <span key={kind} className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: ISSUE_COLOR[kind] }} />
                {ISSUE_NAME[kind]}: {text || 'no clean steps to check'}
              </span>
            ))}
            {activeKey && (
              <button className="ml-auto rounded border border-white/15 px-2 text-white/70 hover:bg-white/5" onClick={onClear}>
                Stop looping
              </button>
            )}
          </div>
          {result.items.length === 0 ? (
            <p className="text-white/40">No buckling or swinging out found in the clean steps.</p>
          ) : (
            <div className="flex flex-col gap-1">
              {result.items.map((d) => {
                const k = issueKey(d)
                return (
                  <button
                    key={k}
                    className={`flex items-start gap-2 rounded-md border px-2 py-1 text-left ${activeKey === k ? 'border-cyan-400/50 bg-cyan-500/10' : 'border-white/10 hover:bg-white/5'}`}
                    title={`${d.norm}. Click to loop it in slow motion with the corrected body.`}
                    onClick={() => onPick(d)}
                  >
                    <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: ISSUE_COLOR[d.kind] }} />
                    <span className="w-12 shrink-0 tabular-nums text-white/40">{fmtT(d.tPeak)}</span>
                    <span className="flex-1 text-white/80">
                      <span className="font-medium" style={{ color: ISSUE_COLOR[d.kind] }}>
                        {ISSUE_NAME[d.kind]}
                      </span>{' '}
                      · {d.summary}
                    </span>
                    <span className={`shrink-0 rounded px-1 ${d.severity === 'marked' ? 'bg-red-500/20 text-red-300' : 'bg-white/10 text-white/60'}`}>{d.severity}</span>
                  </button>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
