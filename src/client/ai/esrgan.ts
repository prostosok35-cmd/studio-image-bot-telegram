import { planTiles, type WeightSpec } from './spec'

type Ort = typeof import('onnxruntime-web/webgpu')
type Session = Awaited<ReturnType<Ort['InferenceSession']['create']>>
type Tensor = InstanceType<Ort['Tensor']>

/**
 * Real-ESRGAN as exported to ONNX: `input` is float32 NCHW in 0…1 with a
 * dynamic size, and `output` comes back as float32 NCHW in 0…1, already
 * scaled. Unlike Real-CUGAN there is no `alpha` input.
 */
export type EsrganModel = {
  ort: Ort
  session: Session
  input: string
  output: string
  scale: 2 | 4
  backend: 'webgpu' | 'wasm'
}

export type OpenOptions = { useWebGPU: boolean }

export async function openEsrgan(
  ort: Ort,
  weights: ArrayBuffer,
  spec: WeightSpec,
  options: OpenOptions,
): Promise<EsrganModel> {
  const executionProviders: ('webgpu' | 'wasm')[] = options.useWebGPU
    ? ['webgpu', 'wasm']
    : ['wasm']
  const session = await ort.InferenceSession.create(weights, {
    executionProviders,
    graphOptimizationLevel: 'all',
  })

  const input = session.inputNames[0]
  if (!input)
    throw new Error('В файле модели нет входного тензора — это не ONNX-модель Real-ESRGAN.')
  const output = session.outputNames[0]
  if (!output) throw new Error('В файле модели нет выходного тензора.')

  return {
    ort,
    session,
    input,
    output,
    // The runner must know the file's native output factor: a 2× tool backed
    // by a 4× file still runs the graph at 4× and halves afterwards.
    scale: (spec.scale * (spec.postDownscale ?? 1)) as 2 | 4,
    backend: options.useWebGPU ? 'webgpu' : 'wasm',
  }
}

export type UpscaleOptions = {
  tile?: number
  overlap?: number
  /** Set to 2 when a 4× file ships as a 2× tool: halve after the pass. */
  postDownscale?: 2
  onProgress?: (done: number, total: number) => void
  signal?: AbortSignal
}

function readPixels(source: CanvasImageSource, width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Браузер не поддерживает локальную обработку')
  context.drawImage(source, 0, 0, width, height)
  const data = context.getImageData(0, 0, width, height).data
  canvas.width = 0
  canvas.height = 0
  return data
}

/**
 * High-quality area average: a 4× result is halved with a 2×2 box filter, so
 * each output pixel is the mean of four computed ones. Canvas `drawImage`
 * does this in one call and keeps every channel including alpha.
 */
function halve(pixels: ImageData): ImageData {
  const half = document.createElement('canvas')
  half.width = Math.max(1, Math.round(pixels.width / 2))
  half.height = Math.max(1, Math.round(pixels.height / 2))
  const context = half.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Браузер не поддерживает локальную обработку')
  const full = document.createElement('canvas')
  full.width = pixels.width
  full.height = pixels.height
  full.getContext('2d')?.putImageData(pixels, 0, 0)
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(full, 0, 0, half.width, half.height)
  const result = context.getImageData(0, 0, half.width, half.height)
  full.width = 0
  full.height = 0
  half.width = 0
  half.height = 0
  return result
}

/** Runs the model tile by tile; only colour channels are restored, alpha stays. */
export async function upscaleWithEsrgan(
  source: CanvasImageSource,
  width: number,
  height: number,
  model: EsrganModel,
  options: UpscaleOptions = {},
): Promise<ImageData> {
  if (!width || !height) throw new Error('Не удалось определить размер изображения.')
  const scale = model.scale
  const outWidth = width * scale
  const outHeight = height * scale

  const sourcePixels = readPixels(source, width, height)

  const outCanvas = document.createElement('canvas')
  outCanvas.width = outWidth
  outCanvas.height = outHeight
  const outContext = outCanvas.getContext('2d', { willReadFrequently: true })
  if (!outContext) throw new Error('Браузер не поддерживает локальную обработку')
  outContext.imageSmoothingEnabled = true
  outContext.imageSmoothingQuality = 'high'
  outContext.drawImage(source, 0, 0, outWidth, outHeight)
  const result = outContext.getImageData(0, 0, outWidth, outHeight)
  outCanvas.width = 0
  outCanvas.height = 0

  const tiles = planTiles(width, height, scale, options.tile, options.overlap)
  const plane = outWidth * outHeight

  for (const [index, tile] of tiles.entries()) {
    if (options.signal?.aborted) throw new Error('Обработка отменена')

    const { source: cut, core, dest } = tile
    const tilePixels = cut.w * cut.h
    const input = new Float32Array(3 * tilePixels)
    for (let y = 0; y < cut.h; y += 1) {
      for (let x = 0; x < cut.w; x += 1) {
        const from = ((cut.y + y) * width + (cut.x + x)) * 4
        const to = y * cut.w + x
        input[to] = sourcePixels[from] / 255
        input[tilePixels + to] = sourcePixels[from + 1] / 255
        input[2 * tilePixels + to] = sourcePixels[from + 2] / 255
      }
    }

    const feeds: Record<string, Tensor> = {
      [model.input]: new model.ort.Tensor('float32', input, [1, 3, cut.h, cut.w]),
    }

    const outputs = await model.session.run(feeds)
    const tensor = outputs[model.output]
    if (!tensor) throw new Error('Модель не вернула результат.')
    const data = tensor.data as Uint8Array | Float32Array
    const asByte = data instanceof Uint8Array
    const tileWidth = cut.w * scale

    for (let channel = 0; channel < 3; channel += 1) {
      const channelOffset = channel * plane
      for (let y = 0; y < core.h * scale; y += 1) {
        const fromRow = (y + (core.y - cut.y) * scale) * tileWidth + (core.x - cut.x) * scale
        const toRow = channelOffset + (dest.y + y) * outWidth + dest.x
        for (let x = 0; x < core.w * scale; x += 1) {
          const value = data[fromRow + x] ?? 0
          result.data[(toRow + x) * 4 + channel] = asByte
            ? value
            : Math.round(Math.min(Math.max(value, 0), 1) * 255)
        }
      }
    }

    options.onProgress?.(index + 1, tiles.length)
    // Let the browser paint the progress before the next tile blocks the thread.
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  return options.postDownscale === 2 ? halve(result) : result
}
