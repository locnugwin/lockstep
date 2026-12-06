/**
 * The 3D replay's body: a realistic lower body (MakeHuman's CC0 base mesh, cut off a little
 * above the hips; see tools/body-mesh) skinned to the tracked skeleton. Pelvis, thighs,
 * shins and feet are bones driven by the landmarks every frame, so the torso, legs and feet
 * stay one connected surface while the joints bend, and the mesh is stretched to the
 * walker's own bone lengths.
 *
 * Two looks: "laser" draws the mesh's quad grid as glowing lines, "poly" draws a low/mid-poly
 * faceted surface. A prosthetic leg replaces the flesh below the socket with rigid parts.
 */
import * as THREE from 'three'
import type { BodyPart } from '@/coach/liveDebriefTypes'
import { LEG, LM, type Side } from '@/pose/landmarks'

export type BodyStyle = 'laser' | 'poly'
/** which prosthesis is drawn on the prosthetic side */
export type ProstheticLevel = 'above-knee' | 'below-knee'

export interface RigHandle {
  update: (p: THREE.Vector3[]) => void
  setVisible: (v: boolean) => void
}

/** the mesh file (public/body/lowerbody.json), metres, y up, +x = the body's left, +z forward */
export interface BodyMesh {
  mid: { p: number[]; t: number[]; q: number[] }
  low: { p: number[]; t: number[] }
  joints: Record<'hipL' | 'hipR' | 'kneeL' | 'kneeR' | 'ankleL' | 'ankleR' | 'heelL' | 'heelR' | 'toeL' | 'toeR' | 'shoulderMid', number[]>
}

let meshPromise: Promise<BodyMesh> | null = null
export function loadBodyMesh(): Promise<BodyMesh> {
  meshPromise ??= fetch('/body/lowerbody.json').then((r) => {
    if (!r.ok) throw new Error(`body mesh: HTTP ${r.status}`)
    return r.json().then((m: BodyMesh) => {
      if (!m?.mid?.p || !m?.low?.p || !m?.joints) throw new Error('body mesh: unexpected file')
      return m
    })
  })
  // a failed load can be retried (e.g. after the file is rebuilt)
  meshPromise.catch(() => (meshPromise = null))
  return meshPromise
}

/** Laser colours (two greens so left/right stay distinguishable) and the torso's. */
export const LASER = { left: '#1fff66', right: '#a6ff1f' } as const
/** a leg being talked about (e.g. in the debrief) */
export const HIGHLIGHT = '#ff7a2e'
/** a sore spot (setFlare): level 1 orange, level 2 red */
export const FLARE = { 1: '#ff6a0d', 2: '#ff1f2b' } as const
/** seconds a flare takes to come up or die down */
const FLARE_FADE_S = 0.3
/** the flare breathes at this rate (Hz) */
const FLARE_HZ = 1.2
/** colour of the prosthesis' rigid parts */
const HARDWARE_COLOR = '#d4fff0'

/** the body's colours; anything left out keeps the laser greens (so the lab's views never change) */
export interface BodyPalette {
  left: string
  right: string
  torso: string
  /** the prosthesis' rigid parts */
  hardware: string
  /** how strongly the lines and the faint surface glow (1 = as in the lab): a lighter stage wants more */
  strength: number
}
const TORSO_COLOR = '#3dd68c'
const SIDES = ['left', 'right'] as const

// ---------------------------------------------------------------------------
// Skeleton → bone frames
// ---------------------------------------------------------------------------
/** bone order: pelvis, then thigh, shin, foot for the left leg, then the right */
const N_BONES = 7
const boneOf = (side: Side, part: 0 | 1 | 2) => 1 + (side === 'left' ? 0 : 3) + part

interface Joints {
  hip: Record<Side, THREE.Vector3>
  knee: Record<Side, THREE.Vector3>
  ankle: Record<Side, THREE.Vector3>
  heel: Record<Side, THREE.Vector3>
  toe: Record<Side, THREE.Vector3>
  shoulderMid: THREE.Vector3
}

const v3 = (a: number[]) => new THREE.Vector3(a[0], a[1], a[2])
function restJoints(m: BodyMesh): Joints {
  const j = m.joints
  return {
    hip: { left: v3(j.hipL), right: v3(j.hipR) },
    knee: { left: v3(j.kneeL), right: v3(j.kneeR) },
    ankle: { left: v3(j.ankleL), right: v3(j.ankleR) },
    heel: { left: v3(j.heelL), right: v3(j.heelR) },
    toe: { left: v3(j.toeL), right: v3(j.toeR) },
    shoulderMid: v3(j.shoulderMid),
  }
}

const bx = new THREE.Vector3()
const by = new THREE.Vector3()
const bz = new THREE.Vector3()
const lat = new THREE.Vector3()
const tmp = new THREE.Vector3()
const hipMid = new THREE.Vector3()
const hint = new THREE.Vector3()

/** orthonormal frame at `origin`: y along `y`, x as close to `xHint` as allows */
function frameY(out: THREE.Matrix4, origin: THREE.Vector3, y: THREE.Vector3, xHint: THREE.Vector3) {
  by.copy(y).normalize()
  bx.copy(xHint).addScaledVector(by, -xHint.dot(by))
  if (bx.lengthSq() < 1e-8) bx.set(1, 0, 0).addScaledVector(by, -by.x)
  bx.normalize()
  bz.crossVectors(bx, by)
  return out.makeBasis(bx, by, bz).setPosition(origin)
}

/** orthonormal frame at `origin`: x along `x`, y as close to `yHint` as allows */
function frameX(out: THREE.Matrix4, origin: THREE.Vector3, x: THREE.Vector3, yHint: THREE.Vector3) {
  bx.copy(x).normalize()
  by.copy(yHint).addScaledVector(bx, -yHint.dot(bx))
  if (by.lengthSq() < 1e-8) by.set(0, 1, 0)
  by.normalize()
  bz.crossVectors(bx, by)
  return out.makeBasis(bx, by, bz).setPosition(origin)
}

/** orthonormal frame at `origin`: z along `z`, y as close to `yHint` as allows */
function frameZ(out: THREE.Matrix4, origin: THREE.Vector3, z: THREE.Vector3, yHint: THREE.Vector3) {
  bz.copy(z).normalize()
  by.copy(yHint).addScaledVector(bz, -yHint.dot(bz))
  if (by.lengthSq() < 1e-8) by.set(0, 1, 0)
  by.normalize()
  bx.crossVectors(by, bz)
  return out.makeBasis(bx, by, bz).setPosition(origin)
}

const UP = new THREE.Vector3(0, 1, 0)
/** how much of the trunk's lean the pelvis follows */
const PELVIS_TILT = 0.3

/** each bone's frame (no scaling), from a skeleton */
function boneFrames(j: Joints, out: THREE.Matrix4[]) {
  lat.subVectors(j.hip.right, j.hip.left)
  hipMid.addVectors(j.hip.left, j.hip.right).multiplyScalar(0.5)
  // a pelvis barely leans forward or back: mostly upright, following a little of the trunk's
  // lean; sideways it follows the hip line, so one hip dropping (a buckle) drops that side
  tmp.subVectors(j.shoulderMid, hipMid).normalize().multiplyScalar(PELVIS_TILT).add(UP)
  frameX(out[0], hipMid, lat, tmp)
  for (const s of SIDES) {
    frameY(out[boneOf(s, 0)], j.hip[s], tmp.subVectors(j.hip[s], j.knee[s]), lat)
    frameY(out[boneOf(s, 1)], j.knee[s], tmp.subVectors(j.knee[s], j.ankle[s]), lat)
    frameZ(out[boneOf(s, 2)], j.ankle[s], tmp.subVectors(j.toe[s], j.heel[s]), hint.subVectors(j.ankle[s], j.heel[s]))
  }
}

interface BoneSizes {
  hipWidth: number
  thigh: Record<Side, number>
  shin: Record<Side, number>
  foot: Record<Side, number>
  leg: number
}
const newSizes = (): BoneSizes => ({ hipWidth: 0, thigh: { left: 0, right: 0 }, shin: { left: 0, right: 0 }, foot: { left: 0, right: 0 }, leg: 0 })

/** bone sizes, for stretching the mesh to the walker (written into `out`: runs every frame) */
function boneSizes(j: Joints, out: BoneSizes = newSizes()) {
  out.hipWidth = j.hip.left.distanceTo(j.hip.right)
  for (const s of SIDES) {
    out.thigh[s] = j.hip[s].distanceTo(j.knee[s])
    out.shin[s] = j.knee[s].distanceTo(j.ankle[s])
    out.foot[s] = j.heel[s].distanceTo(j.toe[s])
  }
  out.leg = (out.thigh.left + out.thigh.right) / 2 + (out.shin.left + out.shin.right) / 2
  return out
}

// ---------------------------------------------------------------------------
// Skin weights
// ---------------------------------------------------------------------------
const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

interface Skin {
  /** 4 bones per vertex: pelvis, thigh, shin, foot of the vertex's side */
  bones: Uint8Array
  weights: Float32Array
  side: Side[]
  /** vertex is part of the leg's lower part that a prosthesis replaces (per level) */
  replaced: Record<ProstheticLevel, Uint8Array>
}

/**
 * Weights by region, blended smoothly across each joint: pelvis → thigh around the hip
 * (the crotch stays with the pelvis), thigh → shin across the knee, shin → foot below the
 * ankle (and the instep in front of it).
 */
function skinWeights(p: Float32Array, J: Joints): Skin {
  const n = p.length / 3
  const bones = new Uint8Array(n * 4)
  const weights = new Float32Array(n * 4)
  const side: Side[] = []
  const replaced = { 'above-knee': new Uint8Array(n), 'below-knee': new Uint8Array(n) }
  const v = new THREE.Vector3()
  const d = new THREE.Vector3()
  for (let i = 0; i < n; i++) {
    v.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2])
    const s: Side = v.x >= 0 ? 'left' : 'right'
    side.push(s)
    const thighLen = J.hip[s].distanceTo(J.knee[s])
    const thighDir = d.subVectors(J.knee[s], J.hip[s]).normalize()
    const t1 = tmp.subVectors(v, J.hip[s]).dot(thighDir) / thighLen
    const legDir = d.subVectors(J.ankle[s], J.hip[s]).normalize()
    const belowKnee = tmp.subVectors(v, J.knee[s]).dot(legDir)
    const belowAnkle = J.ankle[s].y - v.y
    const a = smoothstep(-0.12, 0.3, t1) * smoothstep(0.01, 0.07, Math.abs(v.x))
    const b = smoothstep(-0.05, 0.05, belowKnee)
    const instep = smoothstep(0.03, 0.07, v.z - J.ankle[s].z) * (belowAnkle > -0.05 ? 1 : 0)
    const c = Math.max(smoothstep(-0.015, 0.025, belowAnkle), instep)
    const w = [1 - a, a * (1 - b), a * b * (1 - c), a * b * c]
    for (let k = 0; k < 4; k++) {
      bones[i * 4 + k] = k === 0 ? 0 : boneOf(s, (k - 1) as 0 | 1 | 2)
      weights[i * 4 + k] = w[k]
    }
    // a below-knee socket holds the top of the shin; an above-knee one ends mid-thigh
    replaced['below-knee'][i] = c < 0.5 && b > 0.5 && belowKnee > 0.1 ? 1 : 0
    replaced['above-knee'][i] = c < 0.5 && (b > 0.5 || t1 > 0.55) ? 1 : 0
  }
  return { bones, weights, side, replaced }
}

// ---------------------------------------------------------------------------
// Rigid prosthetic parts: tubes built in the rest pose, moved by one bone like the mesh
// ---------------------------------------------------------------------------
/** one ring of a tube: `d` metres along the bone from its joint, centred at `c`, radius `r` */
interface Ring {
  d: number
  c: THREE.Vector3
  r: number
}

/**
 * The stump's own cross-sections along a bone (rest pose): for each distance down the bone,
 * the centre and outer radius of the visible vertices around it. The socket is shaped from
 * these, so it wraps the stump instead of cutting through it.
 */
function stumpSections(rest: Float32Array, keep: (i: number) => boolean, origin: THREE.Vector3, axis: THREE.Vector3, ds: number[], band = 0.012) {
  const v = new THREE.Vector3()
  return ds.map((d) => {
    const pts: THREE.Vector3[] = []
    for (let i = 0; i < rest.length / 3; i++) {
      if (!keep(i)) continue
      v.set(rest[i * 3], rest[i * 3 + 1], rest[i * 3 + 2]).sub(origin)
      if (Math.abs(v.dot(axis) - d) <= band) pts.push(v.clone().addScaledVector(axis, -v.dot(axis)))
    }
    if (pts.length < 6) return null
    const c = pts.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / pts.length)
    const rs = pts.map((p) => p.distanceTo(c)).sort((a, b) => a - b)
    return { c: c.add(origin).addScaledVector(axis, d), r: rs[Math.floor(0.95 * (rs.length - 1))] }
  })
}

class RigidPart {
  readonly object: THREE.Object3D
  readonly bone: number
  readonly rest: Float32Array
  readonly pos: THREE.BufferAttribute
  /** line colours (the hardware's own, tinted by a flare) and the lines themselves */
  readonly color: THREE.BufferAttribute
  readonly lines: number[]

  /** rings in rest space (along `axis`, `side` giving the seam direction), moved by `bone` */
  constructor(rings: Ring[], axis: THREE.Vector3, bone: number, style: BodyStyle, material: THREE.Material, color: string) {
    this.bone = bone
    const N = style === 'laser' ? 14 : 8
    const R = rings.length
    const u = new THREE.Vector3(1, 0, 0).addScaledVector(axis, -axis.x).normalize()
    const w = new THREE.Vector3().crossVectors(axis, u)
    this.rest = new Float32Array(R * N * 3)
    rings.forEach((ring, i) => {
      for (let j = 0; j < N; j++) {
        const th = (j / N) * Math.PI * 2
        const o = (i * N + j) * 3
        for (let k = 0; k < 3; k++)
          this.rest[o + k] = ring.c.getComponent(k) + (u.getComponent(k) * Math.cos(th) + w.getComponent(k) * Math.sin(th)) * ring.r
      }
    })
    this.pos = new THREE.BufferAttribute(new Float32Array(this.rest), 3)
    this.pos.setUsage(THREE.DynamicDrawUsage)
    const lines: number[] = []
    for (let i = 0; i < R; i++)
      for (let j = 0; j < N; j++) {
        const a = i * N + j
        const b = i * N + ((j + 1) % N)
        if (i < R - 1) lines.push(a, a + N)
        if (style === 'poly' || i % 2 === 0 || i === R - 1) lines.push(a, b)
        if (style === 'poly' && i < R - 1) lines.push(b, a + N)
      }
    this.lines = lines
    const base = new THREE.Color(color)
    const colors = new Float32Array(R * N * 3)
    for (let i = 0; i < R * N; i++) colors.set([base.r, base.g, base.b], i * 3)
    this.color = new THREE.BufferAttribute(colors, 3)
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', this.pos)
    g.setAttribute('color', this.color)
    g.setIndex(lines)
    const obj = new THREE.LineSegments(g, material)
    obj.frustumCulled = false
    this.object = obj
  }

  /** move rigidly with the bone (the same matrix that skins the mesh around it) */
  update(m: THREE.Matrix4) {
    const e = m.elements
    const src = this.rest
    const dst = this.pos.array as Float32Array
    for (let i = 0; i < src.length; i += 3) {
      const x = src[i]
      const y = src[i + 1]
      const z = src[i + 2]
      dst[i] = e[0] * x + e[4] * y + e[8] * z + e[12]
      dst[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]
      dst[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14]
    }
    this.pos.needsUpdate = true
  }

  dispose() {
    ;(this.object as THREE.LineSegments).geometry.dispose()
  }
}

/** the socket hugs the stump this much (scale, then m) */
const SOCKET_EASE = 1.06
const SOCKET_GAP = 0.004
const PYLON_R = 0.013
const ANKLE_R = 0.028
const KNEE_UNIT_R = 0.042

/**
 * The prosthesis as tubes in rest space: a socket shaped round the stump, then the pylon
 * (and, above the knee, a knee unit) down the bone's own axis to the ankle.
 */
function prostheticParts(rest: Float32Array, skin: Skin, J: Joints, side: Side, level: ProstheticLevel) {
  const shown = (i: number) => skin.side[i] === side && skin.replaced[level][i] === 0
  const along = (o: THREE.Vector3, a: THREE.Vector3, d: number) => o.clone().addScaledVector(a, d)
  const socket = (origin: THREE.Vector3, axis: THREE.Vector3, from: number, maxTo: number, boneW: number) => {
    // the stump ends where its visible skin (held mostly by this bone) does
    const v = new THREE.Vector3()
    let cut = from
    for (let i = 0; i < rest.length / 3; i++) {
      if (!shown(i) || skin.weights[i * 4 + boneW] < 0.5) continue
      v.set(rest[i * 3], rest[i * 3 + 1], rest[i * 3 + 2]).sub(origin)
      const d = v.dot(axis)
      if (d > cut && d < maxTo && v.addScaledVector(axis, -d).length() < 0.12) cut = d
    }
    const ds = Array.from({ length: 7 }, (_, k) => from + ((cut - from) * k) / 6)
    const secs = stumpSections(rest, shown, origin, axis, ds)
    const rings: Ring[] = []
    secs.forEach((s, k) => {
      if (s) rings.push({ d: ds[k], c: s.c, r: s.r * SOCKET_EASE + SOCKET_GAP })
    })
    return { rings, cut }
  }

  const parts: { rings: Ring[]; axis: THREE.Vector3; bone: number }[] = []
  /** the socket's centre line (rest space): what a flare on the socket lights up */
  const socketLine = { a: new THREE.Vector3(), b: new THREE.Vector3() }
  const shinAxis = J.ankle[side].clone().sub(J.knee[side]).normalize()
  const shinLen = J.ankle[side].distanceTo(J.knee[side])
  if (level === 'below-knee') {
    // the socket over the shin's top (shin weight = slot 2), cupped below the stump's end
    const { rings, cut } = socket(J.knee[side], shinAxis, 0.035, 0.5 * shinLen, 2)
    socketLine.a.copy(along(J.knee[side], shinAxis, 0.035))
    socketLine.b.copy(along(J.knee[side], shinAxis, cut + 0.04))
    const last = rings[rings.length - 1]
    if (last) {
      const axisC = along(J.knee[side], shinAxis, cut + 0.05)
      rings.push({ d: cut + 0.025, c: last.c.clone().lerp(axisC, 0.5), r: last.r * 0.8 })
      rings.push({ d: cut + 0.05, c: axisC, r: 0.03 })
    }
    rings.push({ d: cut + 0.07, c: along(J.knee[side], shinAxis, cut + 0.07), r: PYLON_R })
    rings.push({ d: shinLen - 0.05, c: along(J.knee[side], shinAxis, shinLen - 0.05), r: PYLON_R })
    rings.push({ d: shinLen, c: along(J.knee[side], shinAxis, shinLen), r: ANKLE_R })
    parts.push({ rings, axis: shinAxis, bone: boneOf(side, 1) })
  } else {
    // the socket round the thigh (thigh weight = slot 1), closing onto the knee unit
    const thighAxis = J.knee[side].clone().sub(J.hip[side]).normalize()
    const thighLen = J.knee[side].distanceTo(J.hip[side])
    const { rings, cut } = socket(J.hip[side], thighAxis, 0.3 * thighLen, thighLen - 0.02, 1)
    socketLine.a.copy(along(J.hip[side], thighAxis, 0.3 * thighLen))
    socketLine.b.copy(along(J.hip[side], thighAxis, cut))
    const last = rings[rings.length - 1]
    const kneeTop = thighLen - 0.03
    if (last) {
      const mid = Math.min(kneeTop - 0.01, cut + 0.04)
      rings.push({ d: mid, c: last.c.clone().sub(along(J.hip[side], thighAxis, cut)).multiplyScalar(0.4).add(along(J.hip[side], thighAxis, mid)), r: (last.r + KNEE_UNIT_R) / 2 })
    }
    rings.push({ d: kneeTop, c: along(J.hip[side], thighAxis, kneeTop), r: KNEE_UNIT_R })
    rings.push({ d: thighLen, c: along(J.hip[side], thighAxis, thighLen), r: KNEE_UNIT_R })
    parts.push({ rings, axis: thighAxis, bone: boneOf(side, 0) })
    // the knee unit's lower half, the pylon, the foot adapter
    const s = (d: number, r: number): Ring => ({ d, c: along(J.knee[side], shinAxis, d), r })
    parts.push({
      rings: [s(0, KNEE_UNIT_R), s(0.05, KNEE_UNIT_R), s(0.08, PYLON_R * 1.4), s(0.11, PYLON_R), s(shinLen - 0.05, PYLON_R), s(shinLen, ANKLE_R)],
      axis: shinAxis,
      bone: boneOf(side, 1),
    })
  }
  return { parts, socketLine }
}

// ---------------------------------------------------------------------------
// The rig
// ---------------------------------------------------------------------------
/**
 * Unique edges of polygons given as a flat index list with `k` corners each, leaving out
 * ones shorter than `minLen` (m, in the rest pose: the toes' dense grid would glare).
 */
function edges(index: number[], k: number, p?: Float32Array, minLen = 0): number[] {
  const seen = new Set<number>()
  const out: number[] = []
  for (let f = 0; f < index.length; f += k)
    for (let e = 0; e < k; e++) {
      const a = index[f + e]
      const b = index[f + ((e + 1) % k)]
      const key = a < b ? a * 65536 + b : b * 65536 + a
      if (seen.has(key)) continue
      seen.add(key)
      if (p && Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]) < minLen) continue
      out.push(a, b)
    }
  return out
}

/** keep only the polygons none of whose corners are hidden */
function visible(index: number[], k: number, hidden: (i: number) => boolean): number[] {
  const out: number[] = []
  for (let f = 0; f < index.length; f += k) {
    let ok = true
    for (let e = 0; e < k && ok; e++) if (hidden(index[f + e])) ok = false
    if (ok) for (let e = 0; e < k; e++) out.push(index[f + e])
  }
  return out
}

const newJoints = (): Joints => ({
  hip: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  knee: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  ankle: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  heel: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  toe: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  shoulderMid: new THREE.Vector3(),
})
const scaleM = new THREE.Matrix4()
const clampS = (x: number) => Math.min(1.6, Math.max(0.6, x))
const finite = (v: THREE.Vector3) => Number.isFinite(v.x + v.y + v.z)

// ---------------------------------------------------------------------------
// Flare: a sore spot lit up on the body (BodyRig.setFlare)
// ---------------------------------------------------------------------------
const FLARE_LINE_VERT = /* glsl */ `
attribute float flare;
uniform vec2 uShift;
varying float vFlare;
void main() {
  vFlare = flare;
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  p.xy += uShift * p.w;
  gl_Position = p;
}`
const FLARE_LINE_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uGain;
varying float vFlare;
void main() {
  gl_FragColor = vec4(uColor, vFlare * uGain);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`
/** a camera-facing quad, `uSize` metres across, at the object's position */
const GLOW_VERT = /* glsl */ `
uniform float uSize;
varying vec2 vUv;
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  mv.xy += position.xy * uSize;
  gl_Position = projectionMatrix * mv;
}`
/** a soft breathing blob with a ring radiating out of it */
const GLOW_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
uniform float uPulse;
uniform float uRing;
varying vec2 vUv;
void main() {
  float r = length(vUv - 0.5) * 2.0;
  float core = exp(-r * r * 11.0) * (0.42 + 0.3 * uPulse);
  float halo = exp(-r * r * 3.0) * (0.12 + 0.16 * uPulse);
  float ringR = 0.14 + 0.8 * uRing;
  float ring = smoothstep(0.06, 0.0, abs(r - ringR)) * (1.0 - uRing) * (1.0 - uRing) * 0.5 * step(0.0001, uRing);
  float a = (core + halo + ring) * uAlpha * smoothstep(1.0, 0.8, r);
  gl_FragColor = vec4(uColor, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`
/** glow size (m across) per body part */
const GLOW_SIZE: Record<BodyPart, number> = { hip: 0.62, knee: 0.56, ankle: 0.44, foot: 0.5, socket: 0.6, trunk: 0.8 }
const bufSize = new THREE.Vector2()

/**
 * The lines near a flare, drawn again one pixel aside in its colour: locally brighter and
 * thicker than the 1 px lines WebGL gives. Shares the body's vertex positions.
 */
class FlareLines {
  readonly objects: THREE.LineSegments[] = []
  /** how much of the flare each vertex takes (0..1) */
  readonly weight: Float32Array
  private readonly weightAttr: THREE.BufferAttribute
  private readonly index: THREE.BufferAttribute
  private readonly geometry = new THREE.BufferGeometry()
  private readonly lines: number[]

  constructor(position: THREE.BufferAttribute, lines: number[], materials: THREE.ShaderMaterial[]) {
    this.lines = lines
    this.weight = new Float32Array(position.count)
    this.weightAttr = new THREE.BufferAttribute(this.weight, 1)
    this.index = new THREE.BufferAttribute(position.count > 65535 ? new Uint32Array(lines.length) : new Uint16Array(lines.length), 1)
    this.geometry.setAttribute('position', position)
    this.geometry.setAttribute('flare', this.weightAttr)
    this.geometry.setIndex(this.index)
    this.geometry.setDrawRange(0, 0)
    for (const m of materials) {
      const o = new THREE.LineSegments(this.geometry, m)
      o.frustumCulled = false
      o.visible = false
      // the shift is one pixel of whatever is being drawn into
      const px = m.userData.px as THREE.Vector2
      o.onBeforeRender = (renderer) => {
        renderer.getDrawingBufferSize(bufSize)
        ;(m.uniforms.uShift.value as THREE.Vector2).set((2 * px.x) / bufSize.x, (2 * px.y) / bufSize.y)
        m.uniformsNeedUpdate = true
      }
      this.objects.push(o)
    }
  }

  /** after the weights changed: keep only the lines the flare touches */
  refresh() {
    const w = this.weight
    const idx = this.index.array
    let k = 0
    for (let i = 0; i < this.lines.length; i += 2) {
      const a = this.lines[i]
      const b = this.lines[i + 1]
      if (w[a] > 0.01 || w[b] > 0.01) {
        idx[k++] = a
        idx[k++] = b
      }
    }
    this.geometry.setDrawRange(0, k)
    this.index.needsUpdate = true
    this.weightAttr.needsUpdate = true
  }

  setVisible(v: boolean) {
    for (let i = 0; i < this.objects.length; i++) this.objects[i].visible = v
  }

  dispose() {
    this.geometry.dispose()
  }
}

/** a drawn set of lines a flare can recolour: the skin, or one rigid part of the prosthesis */
interface FlareTarget {
  /** rest positions, for measuring how far each vertex is from the sore spot */
  rest: Float32Array
  color: THREE.BufferAttribute
  /** the colours without any flare, to blend from and to put back exactly */
  base: Float32Array
  /** the body side of vertex i */
  side: (i: number) => Side
  overlay: FlareLines
}

const segA = new THREE.Vector3()
const segB = new THREE.Vector3()
/** distance from (x, y, z) to the segment a-b */
function distToSegment(x: number, y: number, z: number, a: THREE.Vector3, b: THREE.Vector3) {
  segA.set(x, y, z).sub(a)
  segB.subVectors(b, a)
  const t = Math.min(1, Math.max(0, segA.dot(segB) / Math.max(1e-9, segB.lengthSq())))
  return segA.addScaledVector(segB, -t).length()
}

export class BodyRig implements RigHandle {
  readonly group = new THREE.Group()
  /** no breathing or radiating ring on a flare (prefers-reduced-motion): it just glows */
  reducedMotion = false
  private readonly rest: Float32Array
  private readonly out: THREE.BufferAttribute
  private readonly skin: Skin
  private readonly restSizes: ReturnType<typeof boneSizes>
  private readonly sizes = newSizes()
  /** inverse rest frame of each bone */
  private readonly restInv: THREE.Matrix4[]
  private readonly live = Array.from({ length: N_BONES }, () => new THREE.Matrix4())
  private readonly skinM = Array.from({ length: N_BONES }, () => new THREE.Matrix4())
  private readonly parts: RigidPart[] = []
  private readonly disposables: { dispose: () => void }[] = []
  /** the skeleton in the rest pose, and as last drawn */
  private readonly J: Joints
  private readonly pose = newJoints()
  private posed = false
  private readonly prosthetic: Side | null
  private readonly level: ProstheticLevel
  private readonly colorAttr: THREE.BufferAttribute
  private readonly lineIndex: number[]
  private socketLine: { a: THREE.Vector3; b: THREE.Vector3 } | null = null
  /** built the first time a flare is asked for (ghost rigs never pay for it) */
  private flareKit: {
    targets: FlareTarget[]
    materials: THREE.ShaderMaterial[]
    glows: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>[]
  } | null = null
  private readonly flare = {
    part: null as BodyPart | null,
    side: null as Side | null,
    /** how lit it is (0..1) and where that is heading */
    k: 0,
    target: 0,
    /** the spot to light once the current one has died down */
    next: null as { part: BodyPart; side: Side | null; level: 1 | 2 } | null,
    color: new THREE.Color(),
    colorGoal: new THREE.Color(),
    phase: 0,
  }

  constructor(
    mesh: BodyMesh,
    style: BodyStyle,
    opts: {
      ghost: boolean
      opacity: number
      prosthetic: Side | null
      level: ProstheticLevel
      highlight?: Side | null
      palette?: Partial<BodyPalette>
      /** draw the whole body in this one colour (e.g. a corrected "how it should look" body) */
      tint?: string | null
    },
  ) {
    const { ghost, prosthetic, level, highlight = null, tint = null } = opts
    const palette: BodyPalette = {
      left: LASER.left,
      right: LASER.right,
      torso: TORSO_COLOR,
      hardware: HARDWARE_COLOR,
      strength: 1,
      ...opts.palette,
      ...(tint ? { left: tint, right: tint, torso: tint, hardware: tint } : {}),
    }
    const opacity = opts.opacity * palette.strength
    this.prosthetic = prosthetic
    this.level = level
    const src = style === 'laser' ? mesh.mid : mesh.low
    this.rest = new Float32Array(src.p)
    const J = restJoints(mesh)
    this.J = J
    this.skin = skinWeights(this.rest, J)
    this.restSizes = boneSizes(J)
    const restFrames = Array.from({ length: N_BONES }, () => new THREE.Matrix4())
    boneFrames(J, restFrames)
    this.restInv = restFrames.map((m) => m.clone().invert())

    this.out = new THREE.BufferAttribute(new Float32Array(this.rest), 3)
    this.out.setUsage(THREE.DynamicDrawUsage)

    // colours: each leg its own green, blending into the torso's
    const n = this.rest.length / 3
    const colors = new Float32Array(n * 3)
    const torso = new THREE.Color(palette.torso)
    const legC = {
      left: new THREE.Color(!tint && highlight === 'left' ? HIGHLIGHT : palette.left),
      right: new THREE.Color(!tint && highlight === 'right' ? HIGHLIGHT : palette.right),
    }
    const c = new THREE.Color()
    for (let i = 0; i < n; i++) {
      c.copy(torso).lerp(legC[this.skin.side[i]], 1 - this.skin.weights[i * 4])
      colors.set([c.r, c.g, c.b], i * 3)
    }
    const colorAttr = new THREE.BufferAttribute(colors, 3)
    this.colorAttr = colorAttr

    const hidden = (i: number) => prosthetic !== null && this.skin.side[i] === prosthetic && this.skin.replaced[level][i] === 1
    const geo = (index: number[]) => {
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', this.out)
      g.setAttribute('color', colorAttr)
      g.setIndex(index)
      this.disposables.push(g)
      return g
    }
    const own = <M extends THREE.Material>(m: M) => {
      this.disposables.push(m)
      return m
    }
    const materials = {
      line: own(
        new THREE.LineBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: opacity * 0.42,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      ),
      // fewer, longer lines in the low-poly mesh: drawn brighter
      lineBright: own(
        new THREE.LineBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: Math.min(1, opacity * 0.75),
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      ),
      fill: own(
        new THREE.MeshBasicMaterial({
          vertexColors: true,
          transparent: true,
          opacity: ghost ? 0 : 0.045 * palette.strength,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      ),
    }

    const add = (o: THREE.Object3D) => {
      o.frustumCulled = false
      this.group.add(o)
    }
    if (style === 'laser') {
      const m = mesh.mid
      const quads = visible(m.q, 4, hidden)
      this.lineIndex = edges(quads, 4, this.rest, 0.009)
      add(new THREE.LineSegments(geo(this.lineIndex), materials.line))
      if (!ghost) add(new THREE.Mesh(geo(visible(m.t, 3, hidden)), materials.fill))
    } else {
      // the same glowing lines along the low-poly mesh's triangle edges
      const tris = visible(mesh.low.t, 3, hidden)
      this.lineIndex = edges(tris, 3)
      add(new THREE.LineSegments(geo(this.lineIndex), materials.lineBright))
      if (!ghost) add(new THREE.Mesh(geo(tris), materials.fill))
    }

    // the prosthesis' rigid parts, in pale laser lines (their colour is per vertex, so a
    // flare can tint the socket, knee unit or pylon on its own)
    if (prosthetic) {
      const partMaterials = {
        line: own(
          new THREE.LineBasicMaterial({
            vertexColors: true,
            transparent: true,
            opacity: opacity * 0.6,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        ),
      }
      const { parts, socketLine } = prostheticParts(this.rest, this.skin, J, prosthetic, level)
      this.socketLine = socketLine
      for (const pp of parts) {
        const p = new RigidPart(pp.rings, pp.axis, pp.bone, style, partMaterials.line, palette.hardware)
        this.parts.push(p)
        this.disposables.push(p)
        add(p.object)
      }
    }
  }

  setVisible(v: boolean) {
    this.group.visible = v
  }

  /** the body is on screen (it has been posed and is not hidden) */
  get drawn() {
    return this.posed && this.group.visible
  }

  update(p: THREE.Vector3[]) {
    const skel = this.pose
    for (const s of SIDES) {
      const l = LEG[s]
      skel.hip[s].copy(p[l.hip])
      skel.knee[s].copy(p[l.knee])
      skel.ankle[s].copy(p[l.ankle])
      skel.heel[s].copy(p[l.heel])
      skel.toe[s].copy(p[l.toe])
    }
    skel.shoulderMid.addVectors(p[LM.L_SHOULDER], p[LM.R_SHOULDER]).multiplyScalar(0.5)
    let ok = finite(skel.shoulderMid)
    for (const s of SIDES) ok &&= finite(skel.hip[s]) && finite(skel.knee[s]) && finite(skel.ankle[s]) && finite(skel.heel[s]) && finite(skel.toe[s])
    if (!ok) {
      this.posed = false
      this.group.visible = false
      return
    }
    this.posed = true
    boneFrames(skel, this.live)

    // stretch to the walker: bone lengths along each bone, overall build across it
    const now = boneSizes(skel, this.sizes)
    const R = this.restSizes
    const build = Math.min(1.2, Math.max(0.85, now.leg / R.leg))
    for (let b = 0; b < N_BONES; b++) {
      if (b === 0) scaleM.makeScale(clampS(now.hipWidth / R.hipWidth), build, build)
      else {
        const s: Side = b <= 3 ? 'left' : 'right'
        const part = (b - 1) % 3
        if (part === 0) scaleM.makeScale(build, clampS(now.thigh[s] / R.thigh[s]), build)
        else if (part === 1) scaleM.makeScale(build, clampS(now.shin[s] / R.shin[s]), build)
        else scaleM.makeScale(build, build, clampS(now.foot[s] / R.foot[s]))
      }
      this.skinM[b].multiplyMatrices(this.live[b], scaleM).multiply(this.restInv[b])
    }

    // linear blend skinning
    const src = this.rest
    const dst = this.out.array as Float32Array
    const { bones, weights } = this.skin
    const n = src.length / 3
    for (let i = 0; i < n; i++) {
      const x = src[i * 3]
      const y = src[i * 3 + 1]
      const z = src[i * 3 + 2]
      let ox = 0
      let oy = 0
      let oz = 0
      for (let k = 0; k < 4; k++) {
        const w = weights[i * 4 + k]
        if (w < 1e-4) continue
        const e = this.skinM[bones[i * 4 + k]].elements
        ox += w * (e[0] * x + e[4] * y + e[8] * z + e[12])
        oy += w * (e[1] * x + e[5] * y + e[9] * z + e[13])
        oz += w * (e[2] * x + e[6] * y + e[10] * z + e[14])
      }
      dst[i * 3] = ox
      dst[i * 3 + 1] = oy
      dst[i * 3 + 2] = oz
    }
    this.out.needsUpdate = true

    for (let i = 0; i < this.parts.length; i++) this.parts[i].update(this.skinM[this.parts[i].bone])
    this.group.visible = true
  }

  // -------------------------------------------------------------------------
  // Where a body part is, and lighting it up
  // -------------------------------------------------------------------------
  /**
   * Where a body part was last drawn (the rig's own space: world, unless the group is moved),
   * written into `out`; false before the first pose. `foot` is the middle of the sole, `socket`
   * the bottom of an above-knee socket / the top of a below-knee one (mid-thigh on a leg
   * without a prosthesis), `trunk` the waist. With no side: the prosthetic leg when there is
   * one, else the midline.
   */
  jointWorld(part: BodyPart, side: Side | null, out: THREE.Vector3): boolean {
    if (!this.posed) return false
    const j = this.pose
    if (part === 'trunk') {
      out.addVectors(j.hip.left, j.hip.right).multiplyScalar(0.5).lerp(j.shoulderMid, 0.3)
      return true
    }
    const s = side ?? this.prosthetic
    if (!s) {
      // between the legs (x, y, z summed by hand: this runs every frame, no temporaries)
      this.jointWorld(part, 'left', out)
      const { x, y, z } = out
      this.jointWorld(part, 'right', out)
      out.set((out.x + x) / 2, (out.y + y) / 2, (out.z + z) / 2)
      return true
    }
    if (part === 'hip') out.copy(j.hip[s])
    else if (part === 'knee') out.copy(j.knee[s])
    else if (part === 'ankle') out.copy(j.ankle[s])
    else if (part === 'foot') out.addVectors(j.heel[s], j.toe[s]).multiplyScalar(0.5)
    else if (s !== this.prosthetic) out.lerpVectors(j.hip[s], j.knee[s], 0.5)
    else if (this.level === 'above-knee') out.lerpVectors(j.hip[s], j.knee[s], 0.78)
    else out.lerpVectors(j.knee[s], j.ankle[s], 0.16)
    return true
  }

  /**
   * Light a body part up like an inflammation (level 1 orange, 2 red), or put it out
   * (part null or level 0). The lines near the joint take the colour, are drawn brighter and
   * thicker there, and a soft glow breathes on the joint; on a prosthesis the hardware near it
   * is tinted. Nothing is rebuilt: it fades in and out over ~0.3 s as `tick` is called.
   */
  setFlare(part: BodyPart | null, side: Side | null = null, level: 0 | 1 | 2 = 1) {
    const f = this.flare
    if (!part || level === 0) {
      f.next = null
      f.target = 0
      return
    }
    const lit = f.k > 0 || f.target > 0
    if (lit && f.part === part && f.side === side) {
      // the same spot: only its colour changes
      f.next = null
      f.target = 1
      f.colorGoal.set(FLARE[level])
    } else if (f.k > 0) {
      // another spot is lit: let it die down first
      f.next = { part, side, level }
      f.target = 0
    } else this.lightUp(part, side, level)
  }

  /** true while a flare is lit, coming up or dying down */
  get flaring() {
    const f = this.flare
    return f.k > 0 || f.target > 0 || f.next !== null
  }

  /**
   * Advance the flare (fade, breathing, glow position). Call once a frame after `update`;
   * returns true while it needs another frame drawn.
   */
  tick(dt: number): boolean {
    const f = this.flare
    if (f.k === 0 && f.target === 0) {
      if (!f.next) return false
      this.lightUp(f.next.part, f.next.side, f.next.level)
    }
    const kit = this.flareKit
    if (!kit || !f.part) return false
    const step = dt / (f.next ? FLARE_FADE_S / 2 : FLARE_FADE_S)
    const k0 = f.k
    f.k = f.target > f.k ? Math.min(f.target, f.k + step) : Math.max(f.target, f.k - step)
    let recolour = f.k !== k0
    if (!f.color.equals(f.colorGoal)) {
      f.color.lerp(f.colorGoal, Math.min(1, (3 * dt) / FLARE_FADE_S))
      if (Math.abs(f.color.r - f.colorGoal.r) + Math.abs(f.color.g - f.colorGoal.g) + Math.abs(f.color.b - f.colorGoal.b) < 0.01) f.color.copy(f.colorGoal)
      recolour = true
    }
    if (recolour) this.paintFlare()
    const on = f.k > 0
    for (let i = 0; i < kit.targets.length; i++) kit.targets[i].overlay.setVisible(on)
    if (!on) {
      for (let i = 0; i < kit.glows.length; i++) kit.glows[i].visible = false
      return f.next !== null
    }

    f.phase += dt * FLARE_HZ
    const still = this.reducedMotion
    const pulse = still ? 0.6 : 0.5 - 0.5 * Math.cos(2 * Math.PI * f.phase)
    const k = f.k * f.k * (3 - 2 * f.k)
    for (let i = 0; i < kit.materials.length; i++) {
      const u = kit.materials[i].uniforms
      ;(u.uColor.value as THREE.Color).copy(f.color)
      u.uGain.value = k * (0.3 + 0.3 * pulse)
    }
    // the glow sits on the joint: one, or one per leg when no side was named
    const both = f.part !== 'trunk' && !f.side && !this.prosthetic
    for (let g = 0; g < kit.glows.length; g++) {
      const glow = kit.glows[g]
      glow.visible = (g === 0 || both) && this.jointWorld(f.part, both ? SIDES[g] : f.side, glow.position)
      const u = glow.material.uniforms
      ;(u.uColor.value as THREE.Color).copy(f.color)
      u.uAlpha.value = k
      u.uPulse.value = pulse
      u.uRing.value = still ? 0 : f.phase % 1
      u.uSize.value = GLOW_SIZE[f.part]
    }
    return still ? recolour || f.k !== f.target : true
  }

  private lightUp(part: BodyPart, side: Side | null, level: 1 | 2) {
    const f = this.flare
    f.part = part
    f.side = side
    f.next = null
    f.k = 0
    f.target = 1
    f.phase = 0
    f.color.set(FLARE[level])
    f.colorGoal.copy(f.color)
    const kit = (this.flareKit ??= this.buildFlareKit())

    // how much of the flare each vertex takes: by its distance from the spot in the rest pose
    const J = this.J
    const only: Side | null = side ?? this.prosthetic // null: both legs
    const point = new THREE.Vector3()
    const smooth = (near: number, far: number, d: number) => 1 - smoothstep(near, far, d)
    const weigh = (x: number, y: number, z: number, s: Side): number => {
      if (part === 'trunk') return smoothstep(-0.07, 0.05, y)
      if (only && s !== only) return 0
      const from = (c: THREE.Vector3) => Math.hypot(x - c.x, y - c.y, z - c.z)
      if (part === 'hip') return smooth(0.09, 0.21, from(J.hip[s]))
      if (part === 'knee') return smooth(0.07, 0.17, from(J.knee[s]))
      if (part === 'ankle') return smooth(0.05, 0.13, from(J.ankle[s]))
      if (part === 'foot') return smooth(0.05, 0.12, distToSegment(x, y, z, J.heel[s], J.toe[s]))
      if (s === this.prosthetic && this.socketLine) return smooth(0.07, 0.15, distToSegment(x, y, z, this.socketLine.a, this.socketLine.b))
      return smooth(0.09, 0.2, from(point.lerpVectors(J.hip[s], J.knee[s], 0.5)))
    }
    for (const t of kit.targets) {
      const w = t.overlay.weight
      for (let i = 0; i < w.length; i++) w[i] = weigh(t.rest[i * 3], t.rest[i * 3 + 1], t.rest[i * 3 + 2], t.side(i))
      t.overlay.refresh()
    }
  }

  /** blend every line's colour between its own and the flare's, by weight and how lit it is */
  private paintFlare() {
    const kit = this.flareKit
    if (!kit) return
    const f = this.flare
    const k = f.k * f.k * (3 - 2 * f.k)
    for (const t of kit.targets) {
      const c = t.color.array as Float32Array
      if (f.k === 0) c.set(t.base) // put out: exactly as it was
      else {
        const w = t.overlay.weight
        for (let i = 0; i < w.length; i++) {
          const a = w[i] * k
          const o = i * 3
          c[o] = t.base[o] + (f.color.r - t.base[o]) * a
          c[o + 1] = t.base[o + 1] + (f.color.g - t.base[o + 1]) * a
          c[o + 2] = t.base[o + 2] + (f.color.b - t.base[o + 2]) * a
        }
      }
      t.color.needsUpdate = true
    }
  }

  private buildFlareKit() {
    const own = <T extends { dispose: () => void }>(d: T) => {
      this.disposables.push(d)
      return d
    }
    // two copies of the lit lines: one pixel right, one pixel up
    const materials = [new THREE.Vector2(1, 0), new THREE.Vector2(0, 1)].map((px) => {
      const m = own(
        new THREE.ShaderMaterial({
          vertexShader: FLARE_LINE_VERT,
          fragmentShader: FLARE_LINE_FRAG,
          uniforms: { uColor: { value: new THREE.Color() }, uGain: { value: 0 }, uShift: { value: new THREE.Vector2() } },
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          depthTest: false,
        }),
      )
      m.userData.px = px
      return m
    })
    const target = (rest: Float32Array, position: THREE.BufferAttribute, color: THREE.BufferAttribute, lines: number[], side: (i: number) => Side): FlareTarget => {
      const overlay = own(new FlareLines(position, lines, materials))
      for (const o of overlay.objects) this.group.add(o)
      return { rest, color, base: new Float32Array(color.array), side, overlay }
    }
    const targets = [target(this.rest, this.out, this.colorAttr, this.lineIndex, (i) => this.skin.side[i])]
    const hardwareSide = () => this.prosthetic ?? 'left'
    for (const p of this.parts) targets.push(target(p.rest, p.pos, p.color, p.lines, hardwareSide))

    const quad = own(new THREE.PlaneGeometry(1, 1))
    const glows = SIDES.map(() => {
      const m = own(
        new THREE.ShaderMaterial({
          vertexShader: GLOW_VERT,
          fragmentShader: GLOW_FRAG,
          uniforms: { uColor: { value: new THREE.Color() }, uAlpha: { value: 0 }, uPulse: { value: 0 }, uRing: { value: 0 }, uSize: { value: 0.5 } },
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          depthTest: false,
        }),
      )
      const glow = new THREE.Mesh(quad, m)
      glow.frustumCulled = false
      glow.visible = false
      glow.renderOrder = 2
      this.group.add(glow)
      return glow
    })
    return { targets, materials, glows }
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose())
  }
}
