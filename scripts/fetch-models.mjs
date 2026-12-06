#!/usr/bin/env node
// Downloads the RTMPose + YOLOX ONNX models (OpenMMLab, Apache-2.0) into public/models/.
// They're too big for git (see .gitignore). Runs automatically after `npm install`;
// run by hand with `npm run models`. Cross-platform (no bash/curl/unzip needed).
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models')
const BASE = 'https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk'
const MODELS = [
  ['rtmpose-m_simcc-body7_pt-body7-halpe26_700e-256x192-4d3e73dd_20230605.zip', 'rtmpose-m_halpe26.onnx'],
  ['yolox_tiny_8xb8-300e_humanart-6f3252f9.zip', 'yolox_tiny_humanart.onnx'],
  ['yolox_m_8xb8-300e_humanart-c2c7a14a.zip', 'yolox_m_humanart.onnx'],
]

/** Extract the first *.onnx entry of a zip (stored or deflated), via the central directory. */
function onnxFromZip(buf) {
  let eocd = buf.length - 22
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--
  if (eocd < 0) throw new Error('not a zip file')
  let p = buf.readUInt32LE(eocd + 16)
  const n = buf.readUInt16LE(eocd + 10)
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10)
    const size = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    if (name.endsWith('.onnx')) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
      const data = buf.subarray(start, start + size)
      if (method === 0) return data
      if (method === 8) return inflateRawSync(data)
      throw new Error(`unsupported zip compression ${method}`)
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  throw new Error('no .onnx file in zip')
}

mkdirSync(DIR, { recursive: true })
let failed = 0
for (const [zip, out] of MODELS) {
  const dest = join(DIR, out)
  if (existsSync(dest)) {
    console.log(`✓ ${out}`)
    continue
  }
  try {
    console.log(`↓ ${out}`)
    const res = await fetch(`${BASE}/${zip}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const onnx = onnxFromZip(Buffer.from(await res.arrayBuffer()))
    writeFileSync(`${dest}.part`, onnx)
    renameSync(`${dest}.part`, dest)
  } catch (e) {
    failed++
    console.warn(`✗ ${out}: ${e.message}`)
  }
}
if (failed) {
  console.warn(`\n${failed} model(s) missing. The app falls back to MediaPipe until you run: npm run models`)
}
// never fail `npm install` because of a download problem
process.exit(0)
