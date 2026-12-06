/**
 * Load-time rewrite of RTMPose's SimCC head for onnxruntime-web's WebGPU backend.
 *
 * The head's last conv (768 -> 26 channels, 7x7 kernel, on the 8x6 feature map) is tiny in
 * FLOPs, but WebGPU's Conv2DMatMul kernel parallelises it over only 26x48 outputs and loops
 * serially over K = 768*49: it took 10.4 of the model's 15.7 ms GPU time (M4 Pro, Chrome).
 * Rewritten as a 1x1 conv to 26*49 maps (on the zero-padded 14x12 grid), a Gather of the 49
 * shifted 8x6 windows and a sum over them, it is the same arithmetic (outputs match to 1e-6)
 * and the whole model runs in ~7 ms instead of ~17.
 *
 * The ONNX file is edited at the protobuf level (no dependency): only the graph's node and
 * initializer lists change, everything else is copied through byte for byte.
 */

// protobuf wire types
const VARINT = 0
const I64 = 1
const LEN = 2
const I32 = 5

interface Field {
  no: number
  wt: number
  /** whole field, tag included */
  start: number
  end: number
  /** payload of a LEN field */
  data: number
}

function varint(b: Uint8Array, p: number): [number, number] {
  let v = 0
  let mul = 1
  for (;;) {
    const x = b[p++]
    v += (x & 0x7f) * mul
    if (x < 0x80) return [v, p]
    mul *= 128
  }
}

function fields(b: Uint8Array, start: number, end: number): Field[] {
  const out: Field[] = []
  let p = start
  while (p < end) {
    const s = p
    let tag: number
    ;[tag, p] = varint(b, p)
    const wt = tag & 7
    let data = p
    if (wt === VARINT) p = varint(b, p)[1]
    else if (wt === I64) p += 8
    else if (wt === I32) p += 4
    else if (wt === LEN) {
      let len: number
      ;[len, data] = varint(b, p)
      p = data + len
    } else throw new Error(`unsupported protobuf wire type ${wt}`)
    out.push({ no: Math.floor(tag / 8), wt, start: s, end: p, data })
  }
  return out
}

const utf8 = new TextDecoder()
const enc = new TextEncoder()
const str = (b: Uint8Array, f: Field) => utf8.decode(b.subarray(f.data, f.end))

// ---------- encoding ----------
function encVarint(v: number): number[] {
  const out: number[] = []
  while (v >= 0x80) {
    out.push((v % 128) | 0x80)
    v = Math.floor(v / 128)
  }
  out.push(v)
  return out
}
const tagged = (no: number, wt: number) => encVarint(no * 8 + wt)
function lenField(no: number, payload: Uint8Array | number[]): Uint8Array {
  const head = [...tagged(no, LEN), ...encVarint(payload.length)]
  const out = new Uint8Array(head.length + payload.length)
  out.set(head)
  out.set(payload, head.length)
  return out
}
const intField = (no: number, v: number) => new Uint8Array([...tagged(no, VARINT), ...encVarint(v)])
const strField = (no: number, s: string) => lenField(no, enc.encode(s))
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

// ONNX field numbers (onnx.proto)
const ATTR_INT = 2
const ATTR_INTS = 7
const FLOAT = 1
const INT64 = 7

function attr(name: string, v: number | number[]): Uint8Array {
  const parts = [strField(1, name)]
  if (Array.isArray(v)) {
    for (const x of v) parts.push(intField(8, x))
    parts.push(intField(20, ATTR_INTS))
  } else parts.push(intField(3, v), intField(20, ATTR_INT))
  return concat(parts)
}

function node(op: string, name: string, inputs: string[], outputs: string[], attrs: Uint8Array[] = []): Uint8Array {
  return lenField(
    1,
    concat([
      ...inputs.map((s) => strField(1, s)),
      ...outputs.map((s) => strField(2, s)),
      strField(3, name),
      strField(4, op),
      ...attrs.map((a) => lenField(5, a)),
    ]),
  )
}

function tensor(name: string, dims: number[], data: Float32Array | BigInt64Array): Uint8Array {
  return lenField(
    5,
    concat([
      ...dims.map((d) => intField(1, d)),
      intField(2, data instanceof Float32Array ? FLOAT : INT64),
      strField(8, name),
      lenField(9, new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
    ]),
  )
}

interface NodeInfo {
  field: Field
  op: string
  name: string
  inputs: string[]
  outputs: string[]
  ints: Map<string, number[]>
}

function parseNode(b: Uint8Array, f: Field): NodeInfo {
  const n: NodeInfo = { field: f, op: '', name: '', inputs: [], outputs: [], ints: new Map() }
  for (const g of fields(b, f.data, f.end)) {
    if (g.no === 1) n.inputs.push(str(b, g))
    else if (g.no === 2) n.outputs.push(str(b, g))
    else if (g.no === 3) n.name = str(b, g)
    else if (g.no === 4) n.op = str(b, g)
    else if (g.no === 5) {
      let an = ''
      const vals: number[] = []
      for (const a of fields(b, g.data, g.end)) {
        if (a.no === 1) an = str(b, a)
        else if (a.no === 3) vals.push(varint(b, a.data)[0])
        else if (a.no === 8 && a.wt === VARINT) vals.push(varint(b, a.data)[0])
        else if (a.no === 8 && a.wt === LEN)
          for (let p = a.data; p < a.end; ) {
            const [v, q] = varint(b, p)
            vals.push(v)
            p = q
          }
      }
      n.ints.set(an, vals)
    }
  }
  return n
}

/** float32 initializer stored as raw_data, or null */
function parseFloatTensor(b: Uint8Array, f: Field): { name: string; dims: number[]; data: Float32Array } | null {
  let name = ''
  const dims: number[] = []
  let type = 0
  let raw: Field | null = null
  for (const g of fields(b, f.data, f.end)) {
    if (g.no === 1 && g.wt === VARINT) dims.push(varint(b, g.data)[0])
    else if (g.no === 1 && g.wt === LEN)
      for (let p = g.data; p < g.end; ) {
        const [v, q] = varint(b, p)
        dims.push(v)
        p = q
      }
    else if (g.no === 2) type = varint(b, g.data)[0]
    else if (g.no === 8) name = str(b, g)
    else if (g.no === 9) raw = g
  }
  if (type !== FLOAT || !raw) return null
  // copy: raw_data is not 4-byte aligned inside the file
  const data = new Float32Array(b.slice(raw.data, raw.end).buffer)
  return { name, dims, data }
}

/**
 * @param featH/featW the head's feature-map size (input size / 32)
 * @returns the rewritten model, or null if this isn't the expected RTMPose head (use as is)
 */
export function fastSimccHead(model: Uint8Array, featH: number, featW: number): Uint8Array | null {
  const top = fields(model, 0, model.length)
  const graph = top.find((f) => f.no === 7 && f.wt === LEN)
  if (!graph) return null
  const gf = fields(model, graph.data, graph.end)
  const inits = new Map<string, Field>()
  for (const f of gf)
    if (f.no === 5) {
      const nameField = fields(model, f.data, f.end).find((g) => g.no === 8)
      if (nameField) inits.set(str(model, nameField), f)
    }
  const conv = gf
    .filter((f) => f.no === 1)
    .map((f) => parseNode(model, f))
    .find((n) => n.op === 'Conv' && n.inputs[1]?.endsWith('final_layer.weight') && n.inputs.length === 3)
  if (!conv) return null
  const wf = inits.get(conv.inputs[1])
  const bf = inits.get(conv.inputs[2])
  const w = wf && parseFloatTensor(model, wf)
  const bias = bf && parseFloatTensor(model, bf)
  if (!w || !bias || w.dims.length !== 4) return null
  const [O, C, KH, KW] = w.dims
  const P = (KH - 1) / 2
  const same = (k: string, v: number) => (conv.ints.get(k) ?? [v]).every((x) => x === v)
  // only the plain "same"-padded square conv of the RTMCC head
  if (KH !== KW || KH % 2 !== 1 || !same('pads', P) || !same('strides', 1) || !same('dilations', 1) || !same('group', 1))
    return null

  const HP = featH + 2 * P
  const WP = featW + 2 * P
  const K = KH * KW
  // 1x1 conv weights: output channel o*K + k (k = dy*KW + dx) holds W[o, :, dy, dx]
  const w1 = new Float32Array(O * K * C)
  for (let o = 0; o < O; o++)
    for (let c = 0; c < C; c++)
      for (let k = 0; k < K; k++) w1[(o * K + k) * C + c] = w.data[(o * C + c) * K + k]
  // for each kernel offset k and output pixel: where it reads in map k of the padded grid
  const idx = new BigInt64Array(K * featH * featW)
  for (let dy = 0; dy < KH; dy++)
    for (let dx = 0; dx < KW; dx++)
      for (let y = 0; y < featH; y++)
        for (let x = 0; x < featW; x++) {
          const k = dy * KW + dx
          idx[k * featH * featW + y * featW + x] = BigInt(k * HP * WP + (y + dy) * WP + (x + dx))
        }
  const i64 = (...v: number[]) => BigInt64Array.from(v.map(BigInt))
  const pre = 'fast_head_'
  const newInits = [
    tensor(pre + 'w', [O * K, C, 1, 1], w1),
    tensor(pre + 'idx', [idx.length], idx),
    tensor(pre + 'shape1', [3], i64(0, O, K * HP * WP)),
    tensor(pre + 'shape2', [4], i64(0, O, K, featH * featW)),
    tensor(pre + 'shape3', [4], i64(0, O, featH, featW)),
    tensor(pre + 'b', [O, 1, 1], bias.data),
  ]
  const newNodes = [
    node('Conv', pre + 'conv', [conv.inputs[0], pre + 'w'], [pre + 'z'], [attr('kernel_shape', [1, 1]), attr('pads', [P, P, P, P]), attr('strides', [1, 1])]),
    node('Reshape', pre + 'r1', [pre + 'z', pre + 'shape1'], [pre + 'z1']),
    node('Gather', pre + 'gather', [pre + 'z1', pre + 'idx'], [pre + 'g'], [attr('axis', 2)]),
    node('Reshape', pre + 'r2', [pre + 'g', pre + 'shape2'], [pre + 'g2']),
    // opset < 13: axes is an attribute
    node('ReduceSum', pre + 'sum', [pre + 'g2'], [pre + 's'], [attr('axes', [2]), attr('keepdims', 0)]),
    node('Reshape', pre + 'r3', [pre + 's', pre + 'shape3'], [pre + 's3']),
    node('Add', pre + 'bias', [pre + 's3', pre + 'b'], [conv.outputs[0]]),
  ]

  // graph: same fields in the same order, the conv swapped for the new nodes (keeps the node
  // list topologically sorted), the old weights dropped, the new ones appended
  const parts: Uint8Array[] = []
  for (const f of gf) {
    if (f === conv.field) parts.push(...newNodes)
    else if (f !== wf && f !== bf) parts.push(model.subarray(f.start, f.end))
  }
  parts.push(...newInits)
  const newGraph = lenField(7, concat(parts))
  return concat(top.map((f) => (f === graph ? newGraph : model.subarray(f.start, f.end))))
}
