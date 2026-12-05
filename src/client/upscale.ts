export type OutputFormat = 'image/png' | 'image/jpeg' | 'image/webp'

export type Size = { width: number; height: number }

/**
 * Canvas has to hold the decoded source and a full RGBA output buffer, so a
 * 4x pass on a large photo can exhaust a phone's memory before it starts.
 * The limits are deliberately conservative and checked before any allocation.
 */
export const MAX_OUTPUT_PIXELS = 40_000_000
export const MAX_OUTPUT_BYTES = 384 * 1024 * 1024
const BYTES_PER_PIXEL = 4
/** Decoded source + output + a scaling buffer while painting. */
const BUFFER_COPIES = 3

export type UpscalePlan = {
  size: Size
  pixels: number
  bytes: number
  allowed: boolean
  reason?: string
}

export function getOutputSize(size: Size, scale: 2 | 4): Size {
  return { width: size.width * scale, height: size.height * scale }
}

export function getExportName(name: string, scale: 2 | 4, format: OutputFormat) {
  const extension =
    format === 'image/jpeg' ? 'jpg' : format === 'image/webp' ? 'webp' : 'png'
  return `${name.replace(/\.[^.]+$/, '')}-${scale}x.${extension}`
}

function megabytes(bytes: number) {
  return Math.round(bytes / 1024 / 1024)
}

export function planUpscale(size: Size, scale: 2 | 4): UpscalePlan {
  const output = getOutputSize(size, scale)
  const pixels = output.width * output.height
  const bytes = pixels * BYTES_PER_PIXEL * BUFFER_COPIES
  if (!size.width || !size.height)
    return {
      size: output,
      pixels: 0,
      bytes: 0,
      allowed: false,
      reason: 'Не удалось определить размер изображения.',
    }
  if (pixels > MAX_OUTPUT_PIXELS)
    return {
      size: output,
      pixels,
      bytes,
      allowed: false,
      reason: `Результат ${output.width} × ${output.height} px превышает лимит ${MAX_OUTPUT_PIXELS / 1_000_000} Мп. Уменьшите масштаб.`,
    }
  if (bytes > MAX_OUTPUT_BYTES)
    return {
      size: output,
      pixels,
      bytes,
      allowed: false,
      reason: `Для обработки нужно около ${megabytes(bytes)} МБ памяти, это больше безопасного лимита ${megabytes(MAX_OUTPUT_BYTES)} МБ.`,
    }
  return { size: output, pixels, bytes, allowed: true }
}
