/**
 * Client for the optional native pose server (scripts/pose-server.py, `npm run pose`).
 *
 * Browsers without WebGPU run the pose models on WebAssembly, which is several times slower
 * than the same CPU manages natively. When the server is running on this machine, RtmPose
 * sends it the model inputs over a local WebSocket and gets the outputs back; everything
 * else (cropping, tracking, decoding) stays in the browser, so results are the same.
 *
 * The wire format is described at the top of scripts/pose-server.py.
 */

const SERVER = (import.meta.env.VITE_POSE_SERVER as string | undefined) ?? 'ws://127.0.0.1:8765'

/** the part of an onnxruntime session RtmPose uses, so local and remote models are interchangeable */
export interface PoseSession {
  readonly inputNames: readonly string[]
  readonly outputNames: readonly string[]
  run(feeds: Record<string, { data: unknown; dims: readonly number[] }>): Promise<Record<string, { data: Float32Array; dims: readonly number[] }>>
  release(): Promise<void>
}

type Reply = { header: Record<string, unknown>; floats: ArrayBuffer; offset: number }

export class NativePose {
  /** what the server is running on, e.g. "CPU ×4" or "GPU" */
  readonly device: string
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>()
  /** one reusable outgoing message per size (see call) */
  private scratch = new Map<number, Uint8Array<ArrayBuffer>>()
  private encoder = new TextEncoder()

  private constructor(ws: WebSocket, device: string) {
    this.ws = ws
    this.device = device
    ws.onmessage = (e) => this.receive(e.data)
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error('The native pose server went away. Reload to continue in the browser.'))
      this.pending.clear()
    }
  }

  /** Resolves null (quickly) when no server is running on this machine. */
  static connect(timeoutMs = 800): Promise<NativePose | null> {
    return new Promise((resolve) => {
      let ws: WebSocket
      try {
        ws = new WebSocket(SERVER)
      } catch {
        resolve(null)
        return
      }
      ws.binaryType = 'arraybuffer'
      const giveUp = () => {
        clearTimeout(timer)
        ws.onmessage = ws.onerror = ws.onclose = null
        ws.close()
        resolve(null)
      }
      const timer = setTimeout(giveUp, timeoutMs)
      ws.onerror = ws.onclose = giveUp
      // the server introduces itself first, so some other program on this port is not mistaken for it
      ws.onmessage = (e) => {
        try {
          const hello = JSON.parse(e.data as string)
          if (hello.server !== 'lockstep-pose') throw new Error('not the pose server')
          clearTimeout(timer)
          ws.onerror = null
          resolve(new NativePose(ws, String(hello.device)))
        } catch {
          giveUp()
        }
      }
    })
  }

  /** A model on the server (by its file name in public/models), fixed to one input shape. */
  async open(model: string, dims: number[]): Promise<PoseSession> {
    const { header } = await this.call({ op: 'open', model, dims })
    const inputNames = header.inputs as string[]
    const outputNames = header.outputs as string[]
    return {
      inputNames,
      outputNames,
      run: async (feeds) => {
        const input = feeds[inputNames[0]]
        const reply = await this.call({ op: 'run', model, dims: [...input.dims] }, input.data as Float32Array)
        const out: Record<string, { data: Float32Array; dims: readonly number[] }> = {}
        let offset = reply.offset
        for (const o of reply.header.outputs as { name: string; dims: number[] }[]) {
          const n = o.dims.reduce((a, b) => a * b, 1)
          out[o.name] = { data: new Float32Array(reply.floats, offset, n), dims: o.dims }
          offset += n * 4
        }
        return out
      },
      release: async () => {},
    }
  }

  close() {
    this.ws.close()
  }

  private call(header: Record<string, unknown>, data?: Float32Array): Promise<Reply> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('The native pose server is not connected'))
    const id = this.nextId++
    let text = JSON.stringify({ id, ...header })
    // Padded to 32 bytes: keeps the float data 4-byte aligned (the header is ASCII), and gives
    // every call of one kind the same size, so its message buffer is reused. A live camera
    // sends ~0.6 MB per pose, 30 times a second; a fresh buffer each time kept the garbage
    // collector busy. send() copies the bytes before it returns, so reuse is safe.
    text += ' '.repeat((32 - ((4 + text.length) % 32)) % 32)
    const size = 4 + text.length + (data?.byteLength ?? 0)
    let message = this.scratch.get(size)
    if (!message) this.scratch.set(size, (message = new Uint8Array(size)))
    new DataView(message.buffer).setUint32(0, text.length, true)
    this.encoder.encodeInto(text, message.subarray(4))
    if (data) message.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), 4 + text.length)
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(message)
    })
  }

  private receive(data: unknown) {
    if (!(data instanceof ArrayBuffer)) return
    const length = new DataView(data).getUint32(0, true)
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, length))) as Record<string, unknown>
    const waiting = this.pending.get(header.id as number)
    if (!waiting) return
    this.pending.delete(header.id as number)
    if (typeof header.error === 'string') waiting.reject(new Error(`Native pose server: ${header.error}`))
    else waiting.resolve({ header, floats: data, offset: 4 + length })
  }
}
