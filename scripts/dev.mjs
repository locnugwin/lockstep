// Runs the web app (Vite) and the coach server (Mastra) together; Ctrl-C stops both.
import { spawn } from 'node:child_process'

const procs = ['dev:mastra', 'dev:web'].map((script) =>
  spawn('npm', ['run', '--silent', script], { stdio: 'inherit', shell: process.platform === 'win32' }),
)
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
