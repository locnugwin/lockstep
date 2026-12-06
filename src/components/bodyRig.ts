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
    frameZ(out[boneOf(s, 2)], j.ankle[s], tmp.subVectors(j.toe[s], j.heel[s]), bx.subVectors(j.ankle[s], j.heel[s]).clone())
  }
}

/** bone sizes, for stretching the mesh to the walker */
function boneSizes(j: Joints) {
  const len = (a: Record<Side, THREE.Vector3>, b: Record<Side, THREE.Vector3>) =>
    (a.left.distanceTo(b.left) + a.right.distanceTo(b.right)) / 2
  return {
    hipWidth: j.hip.left.distanceTo(j.hip.right),
    thigh: { left: j.hip.left.distanceTo(j.knee.left), right: j.hip.right.distanceTo(j.knee.right) },
    shin: { left: j.knee.left.distanceTo(j.ankle.left), right: j.knee.right.distanceTo(j.ankle.right) },
    foot: { left: j.heel.left.distanceTo(j.toe.left), right: j.heel.right.distanceTo(j.toe.right) },
    leg: len(j.hip, j.knee) + len(j.knee, j.ankle),
  }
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
  private readonly rest: Float32Array
  private readonly pos: THREE.BufferAttribute

  /** rings in rest space (along `axis`, `side` giving the seam direction), moved by `bone` */
  constructor(rings: Ring[], axis: THREE.Vector3, bone: number, style: BodyStyle, material: THREE.Material) {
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
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', this.pos)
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
  const shinAxis = J.ankle[side].clone().sub(J.knee[side]).normalize()
  const shinLen = J.ankle[side].distanceTo(J.knee[side])
  if (level === 'below-knee') {
    // the socket over the shin's top (shin weight = slot 2), cupped below the stump's end
    const { rings, cut } = socket(J.knee[side], shinAxis, 0.035, 0.5 * shinLen, 2)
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
  return parts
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

const skel: Joints = {
  hip: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  knee: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  ankle: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  heel: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  toe: { left: new THREE.Vector3(), right: new THREE.Vector3() },
  shoulderMid: new THREE.Vector3(),
}
const scaleM = new THREE.Matrix4()

export class BodyRig implements RigHandle {
  readonly group = new THREE.Group()
  private readonly rest: Float32Array
  private readonly out: THREE.BufferAttribute
  private readonly skin: Skin
  private readonly restSizes: ReturnType<typeof boneSizes>
  /** inverse rest frame of each bone */
  private readonly restInv: THREE.Matrix4[]
  private readonly live = Array.from({ length: N_BONES }, () => new THREE.Matrix4())
  private readonly skinM = Array.from({ length: N_BONES }, () => new THREE.Matrix4())
  private readonly parts: RigidPart[] = []
  private readonly disposables: { dispose: () => void }[] = []

  constructor(
    mesh: BodyMesh,
    style: BodyStyle,
    opts: {
      ghost: boolean
      opacity: number
      prosthetic: Side | null
      level: ProstheticLevel
      highlight?: Side | null
      /** draw the whole body in this one colour (e.g. a corrected "how it should look" body) */
      tint?: string | null
    },
  ) {
    const { ghost, opacity, prosthetic, level, highlight = null, tint = null } = opts
    const src = style === 'laser' ? mesh.mid : mesh.low
    this.rest = new Float32Array(src.p)
    const J = restJoints(mesh)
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
    const torso = new THREE.Color(tint ?? TORSO_COLOR)
    const legC = {
      left: new THREE.Color(tint ?? (highlight === 'left' ? HIGHLIGHT : LASER.left)),
      right: new THREE.Color(tint ?? (highlight === 'right' ? HIGHLIGHT : LASER.right)),
    }
    const c = new THREE.Color()
    for (let i = 0; i < n; i++) {
      c.copy(torso).lerp(legC[this.skin.side[i]], 1 - this.skin.weights[i * 4])
      colors.set([c.r, c.g, c.b], i * 3)
    }
    const colorAttr = new THREE.BufferAttribute(colors, 3)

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
          opacity: ghost ? 0 : 0.045,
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
      add(new THREE.LineSegments(geo(edges(quads, 4, this.rest, 0.009)), materials.line))
      if (!ghost) add(new THREE.Mesh(geo(visible(m.t, 3, hidden)), materials.fill))
    } else {
      // the same glowing lines along the low-poly mesh's triangle edges
      const tris = visible(mesh.low.t, 3, hidden)
      add(new THREE.LineSegments(geo(edges(tris, 3)), materials.lineBright))
      if (!ghost) add(new THREE.Mesh(geo(tris), materials.fill))
    }

    // the prosthesis' rigid parts, in pale laser lines
    if (prosthetic) {
      const partMaterials = {
        line: own(
          new THREE.LineBasicMaterial({
            color: tint ?? '#d4fff0',
            transparent: true,
            opacity: opacity * 0.6,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        ),
      }
      for (const pp of prostheticParts(this.rest, this.skin, J, prosthetic, level)) {
        const p = new RigidPart(pp.rings, pp.axis, pp.bone, style, partMaterials.line)
        this.parts.push(p)
        this.disposables.push(p)
        add(p.object)
      }
    }
  }

  setVisible(v: boolean) {
    this.group.visible = v
  }

  update(p: THREE.Vector3[]) {
    for (const s of SIDES) {
      const l = LEG[s]
      skel.hip[s].copy(p[l.hip])
      skel.knee[s].copy(p[l.knee])
      skel.ankle[s].copy(p[l.ankle])
      skel.heel[s].copy(p[l.heel])
      skel.toe[s].copy(p[l.toe])
    }
    skel.shoulderMid.addVectors(p[LM.L_SHOULDER], p[LM.R_SHOULDER]).multiplyScalar(0.5)
    for (const v of [skel.shoulderMid, ...SIDES.flatMap((s) => [skel.hip[s], skel.knee[s], skel.ankle[s], skel.heel[s], skel.toe[s]])])
      if (!Number.isFinite(v.x + v.y + v.z)) {
        this.group.visible = false
        return
      }
    boneFrames(skel, this.live)

    // stretch to the walker: bone lengths along each bone, overall build across it
    const now = boneSizes(skel)
    const R = this.restSizes
    const build = Math.min(1.2, Math.max(0.85, now.leg / R.leg))
    const clampS = (x: number) => Math.min(1.6, Math.max(0.6, x))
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

    for (const p of this.parts) p.update(this.skinM[p.bone])
    this.group.visible = true
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose())
  }
}
