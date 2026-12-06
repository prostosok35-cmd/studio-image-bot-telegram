/**
 * ONNX Runtime Web, loaded lazily so the studio stays light until an AI model
 * is actually used. The JS glue is bundled; only the matching .wasm binary is
 * fetched at runtime, because the WebGPU build is ~29 MB and cannot ship as an
 * asset. Two hosts are tried in order so one unavailable CDN does not take the
 * only real tool of the studio down with it.
 */
export const ORT_VERSION = '1.31.1'

export const ORT_WASM_BASES = [
  `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`,
  `https://unpkg.com/onnxruntime-web@${ORT_VERSION}/dist/`,
]

/** The loader file that sits next to the .wasm binary in every build. */
const LOADER = 'ort-wasm-simd-threaded.jsep.mjs'

type OrtModule = typeof import('onnxruntime-web/webgpu')

let runtimePromise: Promise<OrtModule> | null = null

async function reachable(base: string): Promise<boolean> {
  try {
    const response = await fetch(base + LOADER, { cache: 'force-cache' })
    return response.ok
  } catch {
    return false
  }
}

async function pickBase(): Promise<string> {
  for (const base of ORT_WASM_BASES) if (await reachable(base)) return base
  throw new Error(
    'Не удалось загрузить ONNX Runtime: ни jsDelivr, ни запасной адрес не ответили.',
  )
}

export function loadOrt(): Promise<OrtModule> {
  runtimePromise ??= (async () => {
    const ort = await import('onnxruntime-web/webgpu')
    ort.env.wasm.wasmPaths = await pickBase()
    // Sites does not send COOP/COEP, so threaded WASM is unavailable. WebGPU is
    // the fast path; single-threaded WASM is the honest fallback.
    ort.env.wasm.numThreads = 1
    ort.env.logLevel = 'error'
    return ort
  })().catch((reason: unknown) => {
    // A failed attempt must not poison every later one: the retry button would
    // otherwise keep failing without touching the network again.
    runtimePromise = null
    throw reason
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
