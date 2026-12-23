/**
 * Local photo compression: no server, no upload. The browser encodes the
 * picture, so the honest way to know the result size is to encode a trial and
 * measure it. Pure helpers live here so the tests cover the math without a DOM.
 */
export type CompressFormat = 'image/jpeg' | 'image/webp' | 'image/png'

export const compressFormats: { id: CompressFormat; label: string; note: string }[] = [
  {
    id: 'image/jpeg',
    label: 'JPG',
    note: 'Самый совместимый формат. Прозрачность станет белой.',
  },
  {
    id: 'image/webp',
    label: 'WebP',
    note: 'Обычно меньше JPG при том же качестве. Понимают все современные браузеры и Telegram.',
  },
  {
    id: 'image/png',
    label: 'PNG',
    note: 'Без потерь: качество не меняется, размер уменьшает только изменение ширины.',
  },
]

export type CompressMode = 'quality' | 'target'

export type Size = { width: number; height: number }

/** Scales down to `maxWidth` and keeps the aspect ratio; never enlarges. */
export function fitSize(size: Size, maxWidth: number): Size {
  if (!size.width || !size.height) return size
  if (!Number.isFinite(maxWidth) || maxWidth <= 0 || size.width <= maxWidth) return size
  const width = Math.max(1, Math.round(maxWidth))
  const height = Math.max(1, Math.round(size.height * (width / size.width)))
  return { width, height }
}

export function getCompressName(name: string, format: CompressFormat): string {
  const extension = format === 'image/jpeg' ? 'jpg' : format === 'image/webp' ? 'webp' : 'png'
  return `${name.replace(/\.[^.]+$/, '')}-compressed.${extension}`
}

/** Percent saved; negative results mean the file grew, so clamp at 0. */
export function savingShare(before: number, after: number): number {
  if (!Number.isFinite(before) || before <= 0 || !Number.isFinite(after)) return 0
  return Math.max(0, Math.round((1 - after / before) * 100))
}

export function targetBytesFrom(kb: number): number {
  return Math.round(kb * 1024)
}

export const TARGET_MIN_KB = 5
export const TARGET_MAX_KB = 50 * 1024

export type FitResult = { blob: Blob; quality: number; fitted: boolean }

/**
 * Finds the highest quality whose encoded size fits the target: binary search
 * between `minQuality` and `maxQuality` on the quality value. If even the
 * lowest quality is too big, returns it with `fitted: false` so the caller can
 * shrink the dimensions instead.
 */
export async function fitTarget(options: {
  targetBytes: number
  encode: (quality: number) => Promise<Blob>
  minQuality?: number
  maxQuality?: number
  steps?: number
}): Promise<FitResult> {
  const min = options.minQuality ?? 0.3
  const max = options.maxQuality ?? 0.95
  const steps = options.steps ?? 7

  const top = await options.encode(max)
  if (top.size <= options.targetBytes) return { blob: top, quality: max, fitted: true }

  let lo = min
  let hi = max
  let best: { blob: Blob; quality: number } | null = null
  for (let index = 0; index < steps; index += 1) {
    const mid = (lo + hi) / 2
    const blob = await options.encode(mid)
    if (blob.size <= options.targetBytes) {
      best = { blob, quality: mid }
      lo = mid
    } else {
      hi = mid
    }
  }
  if (best) return { blob: best.blob, quality: best.quality, fitted: true }

  const bottom = await options.encode(min)
  if (bottom.size <= options.targetBytes)
    return { blob: bottom, quality: min, fitted: true }
  return { blob: bottom, quality: min, fitted: false }
}

function encode(canvas: HTMLCanvasElement, format: CompressFormat, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Браузер не смог закодировать изображение'))),
      format,
      format === 'image/png' ? undefined : quality,
    ),
  )
}

/** Paints the source at the given size and encodes it in the chosen format. */
export async function encodeCompressed(
  source: CanvasImageSource,
  width: number,
  height: number,
  format: CompressFormat,
  quality: number,
): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Браузер не поддерживает локальную обработку')
  if (format === 'image/jpeg') {
    // JPG has no alpha channel: paint on white so transparent pixels stay clean.
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
  }
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, width, height)
  const blob = await encode(canvas, format, quality)
  canvas.width = 0
  canvas.height = 0
  return blob
}

/** Trial encode used for the estimated size shown before the user commits. */
export async function estimateCompressed(
  source: CanvasImageSource,
  width: number,
  height: number,
  format: CompressFormat,
  quality: number,
): Promise<number> {
  const blob = await encodeCompressed(source, width, height, format, quality)
  return blob.size
}

export type CompressResult = {
  blob: Blob
  width: number
  height: number
  quality: number
  /** False when even the smallest allowed scaled image is still over target. */
  fitted: boolean
}

export const MIN_TARGET_EDGE = 64

/** One pass at a fixed quality: optional width limit plus the quality slider. */
export async function compressByQuality(
  source: CanvasImageSource,
  size: Size,
  format: CompressFormat,
  quality: number,
  maxWidth: number,
): Promise<CompressResult> {
  const dims = fitSize(size, maxWidth)
  const blob = await encodeCompressed(source, dims.width, dims.height, format, quality)
  return { blob, width: dims.width, height: dims.height, quality, fitted: true }
}

/**
 * Hits a target file size with the best quality possible: first the encoder
 * quality is searched, and only if even the lowest quality is too big are the
 * dimensions reduced step by step (PNG has no quality knob, so it only shrinks
 * dimensions).
 */
export async function compressToTarget(
  source: CanvasImageSource,
  size: Size,
  format: CompressFormat,
  maxWidth: number,
  targetBytes: number,
): Promise<CompressResult> {
  let dims = fitSize(size, maxWidth)
  for (let attempt = 0; attempt < 14; attempt += 1) {
    const result = await fitTarget({
      targetBytes,
      encode: (quality) => encodeCompressed(source, dims.width, dims.height, format, quality),
    })
    if (result.fitted)
      return {
        blob: result.blob,
        width: dims.width,
        height: dims.height,
        quality: result.quality,
        fitted: true,
      }
    const nextWidth = Math.floor(dims.width * 0.85)
    if (nextWidth < MIN_TARGET_EDGE) break
    dims = {
      width: nextWidth,
      height: Math.max(1, Math.round(dims.height * (nextWidth / dims.width))),
    }
  }
  const blob = await encodeCompressed(source, dims.width, dims.height, format, 0.3)
  return { blob, width: dims.width, height: dims.height, quality: 0.3, fitted: blob.size <= targetBytes }
}
