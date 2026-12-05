import type { OutputFormat } from './upscale'

/**
 * The AI layer is deliberately isolated behind this module: an engine receives
 * a decoded source and returns the upscaled pixels. Today only the Canvas
 * engine exists, and it says so — no upscale result claims to be neural.
 */
export type EngineId = 'canvas' | 'onnx-webgpu' | 'onnx-wasm'

export type ImageKind = 'Anime' | 'AI Art' | 'Photo' | 'General'

export const imageKinds: ImageKind[] = ['Anime', 'AI Art', 'Photo', 'General']

export type ModelInfo = {
  id: string
  name: string
  description: string
  kinds: ImageKind[]
  engine: EngineId
  status: 'ready' | 'planned'
  /** Expected weight file size, shown in the model library before download. */
  sizeLabel: string
}

export const models: ModelInfo[] = [
  {
    id: 'canvas-bicubic',
    name: 'Canvas (интерполяция браузера)',
    description: 'Без модели: быстрое масштабирование встроенным алгоритмом.',
    kinds: ['Anime', 'AI Art', 'Photo', 'General'],
    engine: 'canvas',
    status: 'ready',
    sizeLabel: '0 МБ',
  },
  {
    id: 'real-cugan',
    name: 'Real-CUGAN',
    description: 'Аниме и иллюстрации. Требует веса ONNX и WebGPU/WASM.',
    kinds: ['Anime', 'AI Art'],
    engine: 'onnx-webgpu',
    status: 'planned',
    sizeLabel: '~30 МБ',
  },
  {
    id: 'real-esrgan',
    name: 'Real-ESRGAN',
    description: 'Фотографии и общий апскейл. Требует веса ONNX и WebGPU.',
    kinds: ['Photo', 'General'],
    engine: 'onnx-webgpu',
    status: 'planned',
    sizeLabel: '~65 МБ',
  },
]

export function modelFor(kind: ImageKind): ModelInfo {
  return (
    models.find(
      (model) => model.status === 'ready' && model.engine === 'canvas',
    ) ?? models[0]!
  )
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
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, format, quality),
  )
  // Release the bitmap-sized buffers as soon as the pixels are encoded.
  canvas.width = 0
  canvas.height = 0
  if (!blob) throw new Error('Не удалось создать результат')
  return { blob, width, height, engine: 'canvas' }
}
