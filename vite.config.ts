import { defineConfig } from 'vite'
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

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    headers: crossOriginIsolation,
    // the coach API runs in the Mastra dev server (npm run dev starts both)
    proxy: { '/coach': process.env.MASTRA_URL ?? 'http://localhost:4111' },
  },
  preview: { headers: crossOriginIsolation },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
