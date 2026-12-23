import type { OutputFormat } from './upscale'

/**
 * The AI layer is isolated behind this module: an engine receives a decoded
 * source and returns pixels. Canvas (browser resampling), Real-CUGAN (anime)
 * and Real-ESRGAN (photos) through ONNX Runtime Web — and every result names
 * the one that actually produced it.
 */
export type EngineId = 'canvas' | 'onnx-webgpu' | 'onnx-wasm'

export const engineLabels: Record<EngineId, string> = {
  canvas: 'Canvas (интерполяция браузера)',
  'onnx-webgpu': 'Нейросеть · WebGPU',
  'onnx-wasm': 'Нейросеть · WASM',
}

export type RenderRequest = {
  source: CanvasImageSource
  width: number
  height: number
  format: OutputFormat
  quality: number
}

export type RenderResult = {
  blob: Blob
  width: number
  height: number
  engine: EngineId
}

function encode(
  canvas: HTMLCanvasElement,
  format: OutputFormat,
  quality: number,
): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Не удалось создать результат'))),
      format,
      quality,
    ),
  )
}

export async function renderCanvas({
  source,
  width,
  height,
  format,
  quality,
}: RenderRequest): Promise<RenderResult> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Браузер не поддерживает локальную обработку')
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, width, height)
  const blob = await encode(canvas, format, quality)
  // Release the bitmap-sized buffers as soon as the pixels are encoded.
  canvas.width = 0
  canvas.height = 0
  return { blob, width, height, engine: 'canvas' }
}

/**
 * Encodes neural output (an RGBA buffer) with the chosen format and quality.
 * The caller names the engine that produced the pixels, so history never
 * records a neural result as a plain canvas resize.
 */
export async function renderPixels(
  pixels: ImageData,
  format: OutputFormat,
  quality: number,
  engine: EngineId,
): Promise<RenderResult> {
  const canvas = document.createElement('canvas')
  canvas.width = pixels.width
  canvas.height = pixels.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Браузер не поддерживает локальную обработку')
  context.putImageData(pixels, 0, 0)
  const blob = await encode(canvas, format, quality)
  canvas.width = 0
  canvas.height = 0
  return { blob, width: pixels.width, height: pixels.height, engine }
}
