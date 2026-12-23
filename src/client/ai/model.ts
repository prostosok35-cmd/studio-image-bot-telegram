import { openCugan, upscaleWithCugan, type CuganModel } from './cugan'
import { openEsrgan, upscaleWithEsrgan, type EsrganModel } from './esrgan'
import type { WeightSpec } from './spec'

type Ort = typeof import('onnxruntime-web/webgpu')

export type OpenOptions = { useWebGPU: boolean }

export type AnyModel = {
  backend: 'webgpu' | 'wasm'
  scale: 2 | 4
  id: string
  run: (
    source: CanvasImageSource,
    width: number,
    height: number,
    options: {
      tile?: number
      overlap?: number
      alpha?: number
      onProgress?: (done: number, total: number) => void
    },
  ) => Promise<ImageData>
}

/**
 * Picks the right runner for a weight: Real-CUGAN (anime, with an alpha input)
 * or Real-ESRGAN (photos, without one). The rest of the app never cares which.
 */
export async function openModel(
  ort: Ort,
  weights: ArrayBuffer,
  spec: WeightSpec,
  options: OpenOptions,
): Promise<AnyModel> {
  if (spec.kind === 'photo') {
    const model: EsrganModel = await openEsrgan(ort, weights, spec, options)
    return {
      id: spec.id,
      backend: model.backend,
      scale: model.scale,
      run: (source, width, height, runOptions) =>
        upscaleWithEsrgan(source, width, height, model, {
          ...runOptions,
          postDownscale: spec.postDownscale,
        }),
    }
  }
  const model: CuganModel = await openCugan(ort, weights, spec, options)
  return {
    id: spec.id,
    backend: model.backend,
    scale: model.scale,
    run: (source, width, height, runOptions) =>
      upscaleWithCugan(source, width, height, model, runOptions),
  }
}
