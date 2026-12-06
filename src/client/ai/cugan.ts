import { planTiles, type WeightSpec } from './spec'

type Ort = typeof import('onnxruntime-web/webgpu')
type Session = Awaited<ReturnType<Ort['InferenceSession']['create']>>
type Tensor = InstanceType<Ort['Tensor']>

/**
 * Real-CUGAN as exported to ONNX: `image` is float32 NCHW in 0…1 with a
 * dynamic size, `alpha` is a scalar enhancement strength, and `output` comes
 * back as uint8 NCHW already scaled. Both the 2× and 4× files follow it.
 */
export type CuganModel = {
  ort: Ort
  session: Session
  input: string
  alpha: string
  output: string
  alphaValue: number
  scale: 2 | 4
  backend: 'webgpu' | 'wasm'
}

export type OpenOptions = { useWebGPU: boolean }

export async function openCugan(
  ort: Ort,
  weights: ArrayBuffer,
  spec: WeightSpec,
  options: OpenOptions,
): Promise<CuganModel> {
  const executionProviders: ('webgpu' | 'wasm')[] = options.useWebGPU
    ? ['webgpu', 'wasm']
    : ['wasm']
  const session = await ort.InferenceSession.create(weights, {
    executionProviders,
    graphOptimizationLevel: 'all',
  })

  const inputs = session.inputNames
  const input = inputs.find((name) => name === 'image') ?? inputs[0]
  if (!input)
    throw new Error('В файле модели нет входного тензора — это не ONNX-модель Real-CUGAN.')
  const output = session.outputNames[0]
  if (!output) throw new Error('В файле модели нет выходного тензора.')

  return {
    ort,
    session,
    input,
    alpha: inputs.find((name) => name !== input) ?? '',
    output,
    alphaValue: spec.alpha,
    scale: spec.scale,
    backend: options.useWebGPU ? 'webgpu' : 'wasm',
  }
}

export type UpscaleOptions = {
  tile?: number
  overlap?: number
  /** Real-CUGAN enhancement strength; falls back to the manifest value. */
  alpha?: number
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
 * Runs the model tile by tile. The output canvas starts as a plain resample so
 * the alpha channel survives (Real-CUGAN only restores colour), then each tile
 * overwrites its own core.
 */
export async function upscaleWithCugan(
  source: CanvasImageSource,
  width: number,
  height: number,
  model: CuganModel,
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
  const alphaValue = Math.min(Math.max(options.alpha ?? model.alphaValue, 0), 1)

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
    if (model.alpha)
      feeds[model.alpha] = new model.ort.Tensor(
        'float32',
        new Float32Array([alphaValue]),
        [],
      )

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

  return result
}
