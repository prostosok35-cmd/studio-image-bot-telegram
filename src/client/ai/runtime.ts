/**
 * ONNX Runtime Web, loaded lazily so the studio stays light until an AI model
 * is actually used. The runtime's WASM binaries are fetched from jsDelivr at the
 * exact pinned version: the WebGPU build is ~29 MB, far too large to ship as a
 * site asset, and the JS glue must match the WASM build byte for byte.
 */
export const ORT_VERSION = '1.31.1'
export const ORT_WASM_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`

type OrtModule = typeof import('onnxruntime-web/webgpu')

let runtimePromise: Promise<OrtModule> | null = null

export function loadOrt(): Promise<OrtModule> {
  runtimePromise ??= import('onnxruntime-web/webgpu').then((ort) => {
    ort.env.wasm.wasmPaths = ORT_WASM_BASE
    // Sites does not send COOP/COEP, so threaded WASM is unavailable. WebGPU is
    // the fast path; single-threaded WASM is the honest fallback.
    ort.env.wasm.numThreads = 1
    ort.env.logLevel = 'error'
    return ort
  })
  return runtimePromise
}

export type GpuInfo = {
  webgpu: boolean
  /** Human-readable reason, shown in the model library. */
  message: string
}

type GpuLike = {
  requestAdapter: (options?: { powerPreference?: string }) => Promise<unknown | null>
}

let gpuPromise: Promise<GpuInfo> | null = null

async function probe(): Promise<GpuInfo> {
  const gpu = (navigator as unknown as { gpu?: GpuLike }).gpu
  if (!gpu)
    return {
      webgpu: false,
      message: 'WebGPU нет — считаем на WASM на этом устройстве.',
    }
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter)
      return { webgpu: false, message: 'WebGPU нет: браузер не выдал адаптер GPU.' }
    return {
      webgpu: true,
      message: 'WebGPU доступен, но для Real-CUGAN он экспериментальный: по умолчанию считаем на WASM.',
    }
  } catch {
    return { webgpu: false, message: 'WebGPU заблокирован браузером: остаётся WASM.' }
  }
}

/** Cached probe: adapter creation is async and should happen once per launch. */
export function detectGpu(): Promise<GpuInfo> {
  gpuPromise ??= probe()
  return gpuPromise
}
