/**
 * Pure crop math for the "Кадр" video/photo studio. Ported from kadr-crop
 * (CropMath.java, MIT) so the interactive preview and the export share one
 * formula: zoom + normalized pan in, rectangle of the source out. The
 * rectangle never leaves the source, so exports never show black bars.
 */
export type Ratio = { label: string; value: number }

export const RATIOS: Ratio[] = [
  { label: '1:1', value: 1 },
  { label: '4:5', value: 4 / 5 },
  { label: '3:4', value: 3 / 4 },
  { label: '9:16', value: 9 / 16 },
  { label: '16:9', value: 16 / 9 },
  { label: '4:3', value: 4 / 3 },
  { label: '3:2', value: 3 / 2 },
]

export const MIN_SIDE = 144
export const MAX_SIDE = 3840
export const MIN_ZOOM = 1
export const MAX_ZOOM = 5
export const USE_FULL_DURATION = -1

export type Size = { width: number; height: number }
export type CropRect = { left: number; right: number; bottom: number; top: number }
export type PixelRect = { x: number; y: number; w: number; h: number }

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function ratioFor(label: string): Ratio {
  return RATIOS.find((ratio) => ratio.label === label) ?? RATIOS[0]
}

export function clampSide(side: number): number {
  return clamp(Math.round(side), MIN_SIDE, MAX_SIDE)
}

/** Output template in pixels; both sides are even, like the Android app. */
export function outputSizeExact(templateWidth: number, templateHeight: number): Size {
  let width = clampSide(templateWidth)
  let height = clampSide(templateHeight)
  width -= width % 2
  height -= height % 2
  return { width: Math.max(2, width), height: Math.max(2, height) }
}

/** Parses "480x480", "480×480" or "480 480"; null when the text is not a size. */
export function parseCustomSize(text: string): Size | null {
  if (!text) return null
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[×хh]/g, 'x')
  const parts = cleaned.split(/\s*x\s*|\s+/)
  if (parts.length !== 2) return null
  const width = Number(parts[0].trim())
  const height = Number(parts[1].trim())
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null
  if (width < MIN_SIDE || width > MAX_SIDE || height < MIN_SIDE || height > MAX_SIDE) return null
  return { width, height }
}

/** Parses "m:ss", "h:mm:ss" or plain seconds; -1 when the text is not a time. */
export function parseTimeMs(text: string): number {
  if (!text) return -1
  const value = text.trim()
  if (!value) return -1
  const colon = value.indexOf(':')
  if (colon < 0) {
    const seconds = Number(value)
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : -1
  }
  const secondColon = value.indexOf(':', colon + 1)
  if (secondColon >= 0) {
    const hours = Number(value.slice(0, colon).trim())
    const minutes = Number(value.slice(colon + 1, secondColon).trim())
    const seconds = Number(value.slice(secondColon + 1).trim())
    if (![hours, minutes, seconds].every(Number.isFinite)) return -1
    const total = Math.round((hours * 3600 + minutes * 60 + seconds) * 1000)
    return total >= 0 ? total : -1
  }
  const minutes = Number(value.slice(0, colon).trim())
  const seconds = Number(value.slice(colon + 1).trim())
  if (![minutes, seconds].every(Number.isFinite)) return -1
  const total = Math.round((minutes * 60 + seconds) * 1000)
  return total >= 0 ? total : -1
}

/** Human time: "0:07", "1:05", "1:02:03". */
export function formatTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}

/**
 * Effective trim window in milliseconds. `endMs <= 0` or an end past the video
 * means "to the end"; an end not after the start collapses to an empty window.
 */
export function trimWindow(startMs: number, endMs: number, durationMs: number): [number, number] {
  const duration = Math.max(0, durationMs)
  let start = Math.max(0, startMs)
  const end = endMs <= 0 || endMs > duration ? duration : endMs
  if (start >= duration) start = Math.max(0, duration - 1)
  if (endMs > 0 && endMs <= start) return [start, start]
  return [start, Math.max(end, Math.min(duration, start + 1))]
}

/** The rectangle of a source frame that the template keeps at this zoom and pan. */
export function cropRect(
  srcW: number,
  srcH: number,
  ratio: number,
  zoom: number,
  panX: number,
  panY: number,
): CropRect {
  const z = clamp(zoom, MIN_ZOOM, MAX_ZOOM)
  const px = clamp(panX, -1, 1)
  const py = clamp(panY, -1, 1)

  const baseWidth = Math.min(srcW, srcH * ratio)
  const baseHeight = baseWidth / ratio
  const cropWidth = baseWidth / z
  const cropHeight = baseHeight / z

  const centerX = srcW / 2 + (px * (srcW - cropWidth)) / 2
  const centerY = srcH / 2 + (py * (srcH - cropHeight)) / 2
  const x = centerX - cropWidth / 2
  const y = centerY - cropHeight / 2

  let left = clamp((2 * x) / srcW - 1, -1, 1)
  let right = clamp((2 * (x + cropWidth)) / srcW - 1, -1, 1)
  let bottom = clamp(1 - (2 * (y + cropHeight)) / srcH, -1, 1)
  let top = clamp(1 - (2 * y) / srcH, -1, 1)

  if (right - left < 1e-4) {
    right = Math.min(1, left + 1e-4)
    left = right - 1e-4
  }
  if (top - bottom < 1e-4) {
    top = Math.min(1, bottom + 1e-4)
    bottom = top - 1e-4
  }
  return { left, right, bottom, top }
}

/** Converts a normalized crop rectangle into source pixels. */
export function cropPixels(rect: CropRect, srcW: number, srcH: number): PixelRect {
  const x = ((rect.left + 1) / 2) * srcW
  const y = ((1 - rect.top) / 2) * srcH
  const w = ((rect.right - rect.left) / 2) * srcW
  const h = ((rect.top - rect.bottom) / 2) * srcH
  return { x, y, w: Math.max(1, w), h: Math.max(1, h) }
}

export type MarkRect = {
  left: number
  top: number
  right: number
  bottom: number
  enabled?: boolean
}

/** True when the normalized mark (0..1, top-left origin) lies outside the crop. */
export function excludesMark(rect: CropRect, mark: MarkRect, marginNdc = 0.01): boolean {
  const ml = mark.left * 2 - 1 - marginNdc
  const mr = mark.right * 2 - 1 + marginNdc
  const mt = 1 - 2 * mark.top + marginNdc
  const mb = 1 - 2 * mark.bottom - marginNdc
  return mr <= rect.left || ml >= rect.right || mt <= rect.bottom || mb >= rect.top
}

/**
 * Finds the smallest zoom and gentle pan that keeps every enabled mark outside
 * the crop frame. Returns null when the marks cannot be cropped away.
 */
export function findCropExcluding(
  srcW: number,
  srcH: number,
  ratio: number,
  marks: MarkRect[],
  marginNdc = 0.01,
): { zoom: number; panX: number; panY: number } | null {
  const active = marks.filter((mark) => mark.enabled !== false)
  if (!active.length) return null
  const zoomSteps = 40
  const panSteps = 20
  for (let zi = 0; zi <= zoomSteps; zi += 1) {
    const zoom = MIN_ZOOM + ((MAX_ZOOM - MIN_ZOOM) * zi) / zoomSteps
    let bestScore = Number.POSITIVE_INFINITY
    let best: { zoom: number; panX: number; panY: number } | null = null
    for (let xi = -panSteps; xi <= panSteps; xi += 1) {
      const panX = xi / panSteps
      for (let yi = -panSteps; yi <= panSteps; yi += 1) {
        const panY = yi / panSteps
        const rect = cropRect(srcW, srcH, ratio, zoom, panX, panY)
        if (!active.every((mark) => excludesMark(rect, mark, marginNdc))) continue
        const score = (Math.abs(panX) + Math.abs(panY)) * 0.001
        if (score < bestScore) {
          bestScore = score
          best = { zoom, panX, panY }
        }
      }
    }
    if (best) return best
  }
  return null
}

/** Where the crop frame sits inside a display box that shows the whole source. */
export function cropOnDisplay(rect: CropRect, displayW: number, displayH: number) {
  const x = ((rect.left + 1) / 2) * displayW
  const y = ((1 - rect.top) / 2) * displayH
  const w = ((rect.right - rect.left) / 2) * displayW
  const h = ((rect.top - rect.bottom) / 2) * displayH
  return { x, y, w, h }
}

/** Turns a drag of `dx` display pixels into a pan delta that keeps the frame under the finger. */
export function panDeltaFromDrag(
  dxPx: number,
  dyPx: number,
  displayW: number,
  displayH: number,
  srcW: number,
  srcH: number,
  cropWidthPx: number,
  cropHeightPx: number,
): { panX: number; panY: number } {
  const rangeX = srcW - cropWidthPx
  const rangeY = srcH - cropHeightPx
  const srcDx = (dxPx / displayW) * srcW
  const srcDy = (dyPx / displayH) * srcH
  return {
    panX: rangeX > 1 ? (2 * srcDx) / rangeX : 0,
    panY: rangeY > 1 ? (2 * srcDy) / rangeY : 0,
  }
}
