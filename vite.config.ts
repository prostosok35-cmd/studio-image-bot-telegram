import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), cloudflare()],
  resolve: {
    // Pick ONNX Runtime Web's "extern wasm" build: the glue and the .wasm files
    // are fetched at runtime (from the pinned jsDelivr path) instead of being
    // inlined into the bundle, where a ~29 MB WebGPU binary cannot ship.
    conditions: ['onnxruntime-web-use-extern-wasm'],
  },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
})
