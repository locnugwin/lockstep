import { defineConfig, type Plugin } from 'vite'
import fs from 'fs'
import react from '@vitejs/plugin-react'
import path from 'path'
import tailwindcss from '@tailwindcss/vite'

// Cross-origin isolation unlocks SharedArrayBuffer, which onnxruntime-web needs to run its
// WASM backend multi-threaded. Without it, browsers with no WebGPU (e.g. Firefox on Linux)
// run the pose models on a single thread. `credentialless` still allows the CDN/model fetches.
const crossOriginIsolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
}

/**
 * Dev only: the tracking lab POSTs recorded sessions (camera videos + tracking data) to
 * /__debug/save, written to debug-sessions/<session>/<file> (git-ignored) so they can be
 * inspected and replayed offline.
 */
function debugSessions(): Plugin {
  return {
    name: 'locstep-debug-sessions',
    apply: 'serve',
    configureServer(server) {
      const root = path.resolve(__dirname, 'debug-sessions')
      // list saved sessions, newest first
      server.middlewares.use('/__debug/list', (_req, res) => {
        const names = fs.existsSync(root)
          ? fs.readdirSync(root).filter((n) => fs.existsSync(path.join(root, n, 'session.json')))
          : []
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(names.sort().reverse()))
      })
      // read one file of a session
      server.middlewares.use('/__debug/file', (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost')
        const session = (url.searchParams.get('session') ?? '').replace(/[^\w-]/g, '')
        const file = (url.searchParams.get('file') ?? '').replace(/[^\w.-]/g, '')
        const p = path.join(root, session, file)
        if (!session || !file || !fs.existsSync(p)) {
          res.statusCode = 404
          res.end()
          return
        }
        if (file.endsWith('.json')) res.setHeader('Content-Type', 'application/json')
        fs.createReadStream(p).pipe(res)
      })
      server.middlewares.use('/__debug/save', (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost')
        const session = (url.searchParams.get('session') ?? '').replace(/[^\w-]/g, '')
        const file = (url.searchParams.get('file') ?? '').replace(/[^\w.-]/g, '')
        if (req.method !== 'POST' || !session || !file) {
          res.statusCode = 400
          res.end()
          return
        }
        const dir = path.resolve(__dirname, 'debug-sessions', session)
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(path.join(dir, file), Buffer.concat(chunks))
          res.end('ok')
        })
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), debugSessions()],
  server: {
    headers: crossOriginIsolation,
    // the coach API runs in the Mastra dev server (npm run dev starts both)
    proxy: { '/coach': process.env.MASTRA_URL ?? 'http://localhost:4111' },
  },
  preview: { headers: crossOriginIsolation },
  // the recording of a /live capture is built in a module worker (src/live/captureWorker.ts)
  worker: { format: 'es' },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
