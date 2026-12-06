// Runs the web app (Vite), the coach server (Mastra) and, when it can, the native pose server
// together; Ctrl-C stops them all.
import { spawn, spawnSync } from 'node:child_process'
import net from 'node:net'

const POSE_PORT = 8765
const win = process.platform === 'win32'
const run = (script) => spawn('npm', ['run', '--silent', script], { stdio: 'inherit', shell: win })

/** is something already listening on this local port? */
const listening = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const done = (yes) => {
      socket.destroy()
      resolve(yes)
    }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })

const procs = ['dev:mastra', 'dev:web'].map(run)
let stopping = false
const stop = (code = 0) => {
  if (stopping) return
  stopping = true
  for (const p of procs) p.kill('SIGTERM')
  process.exitCode = code
}
for (const p of procs) p.on('exit', (code) => stop(code ?? 0))
process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))

// The pose server makes live tracking several times faster, but the app works without it (it
// then tracks in the browser), so it is started on the side: if it can't start, or stops, the
// other two carry on.
if (await listening(POSE_PORT)) {
  console.log(`[dev] pose server: already running on 127.0.0.1:${POSE_PORT}, using that one`)
} else if (process.platform === 'darwin' && !process.env.LOCKSTEP_POSE_SERVER) {
  // Apple Silicon tracks faster in the browser (WebGPU) than OpenVINO does on its CPU
  console.log('[dev] pose server: not started on macOS (the browser\'s WebGPU is faster there); "npm run pose" or LOCKSTEP_POSE_SERVER=1 starts it')
} else if (spawnSync('uv', ['--version'], { stdio: 'ignore', shell: win }).status !== 0) {
  console.log('[dev] pose server: not started (uv is not installed: https://docs.astral.sh/uv/), tracking will run in the browser')
} else if (!stopping) {
  console.log(`[dev] pose server: starting on 127.0.0.1:${POSE_PORT} (npm run pose)`)
  const pose = run('pose')
  procs.push(pose)
  pose.on('error', (e) => console.log(`[dev] pose server: could not start (${e.message}), tracking will run in the browser`))
  pose.on('exit', (code) => {
    procs.splice(procs.indexOf(pose), 1)
    if (!stopping) console.log(`[dev] pose server: stopped (exit ${code ?? 'by signal'}), tracking will run in the browser; "npm run pose" starts it again`)
  })
}
