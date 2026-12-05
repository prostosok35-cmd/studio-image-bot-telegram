/**
 * Description of a downloadable weight file and the tiling math used to run it.
 *
 * Everything here is pure so the browser bundle and the tests share one source
 * of truth: the app may only download a file whose size and SHA-256 are pinned
 * below, and it refuses anything it could not verify.
 */
export type ModelScale = 2 | 4

export type WeightSpec = {
  id: string
  name: string
  scale: ModelScale
  /** Value for the model's scalar `alpha` input (Real-CUGAN enhancement strength). */
  alpha: number
  bytes: number
  sha256: string
  url: string
  license: string
  note: string
}

const HUGGING_FACE =
  'https://huggingface.co/Hoshino-Yumetsuki/Real-CUGAN-ONNX/resolve/main/weights_v3'

/**
 * Real-CUGAN v3, conservative weights, exported to ONNX by the community.
 * Both files were probed with ONNX Runtime: inputs `image` (float32 NCHW,
 * dynamic size) and scalar `alpha`, output `output` (uint8 NCHW, scale ×
 * input size).
 */
export const realCuganWeights: WeightSpec[] = [
  {
    id: 'realcugan-2x-conservative',
    name: 'Real-CUGAN 2× Conservative',
    scale: 2,
    alpha: 1,
    bytes: 5_167_295,
    sha256: '9b8a3f012147419f5fc85171d9576529d22cd16481ac7c10543976e0490767fc',
    url: `${HUGGING_FACE}/up2x-latest-conservative.onnx`,
    license: 'Real-CUGAN — MIT (bilibili/ailab); ONNX-конвертация сообщества',
    note: 'Аниме и иллюстрации, бережное усиление без сильного шумоподавления.',
  },
  {
    id: 'realcugan-4x-conservative',
    name: 'Real-CUGAN 4× Conservative',
    scale: 4,
    alpha: 1,
    bytes: 5_657_846,
    sha256: '0a475c58fe7107c792f51a4ccf7c4a9a662bd7854dbba493d8f8220d7df3b5d7',
    url: `${HUGGING_FACE}/up4x-latest-conservative.onnx`,
    license: 'Real-CUGAN — MIT (bilibili/ailab); ONNX-конвертация сообщества',
    note: 'Тот же движок с родным 4× выходом — крупнее и медленнее.',
  },
]

export function weightFor(scale: ModelScale): WeightSpec | undefined {
  return realCuganWeights.find((weight) => weight.scale === scale)
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`
}

const SHA256 = /^[0-9a-f]{64}$/

/**
 * A weight file is only fetched when it is pinned to a size and a digest over
 * https: an unverifiable download would be cached and then executed as a model.
 */
export function isTrustedWeight(spec: WeightSpec): boolean {
  return (
    spec.url.startsWith('https://') &&
    SHA256.test(spec.sha256) &&
    Number.isInteger(spec.bytes) &&
    spec.bytes > 0
  )
}

export type Rect = { x: number; y: number; w: number; h: number }

export type Tile = {
  /** Region cut from the source, enlarged by the overlap on interior edges. */
  source: Rect
  /** Region of the source this tile is responsible for. */
  core: Rect
  /** Where the core lands in the upscaled image. */
  dest: Rect
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

/**
 * Splits an image into tiles with a margin of context on every side. The model
 * sees the margin (so seams stay invisible) but only the core is written back.
 */
export function planTiles(
  width: number,
  height: number,
  scale: ModelScale,
  tile = 192,
  overlap = 12,
): Tile[] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1)
    return []
  const size = Math.max(16, Math.floor(tile))
  const margin = Math.max(0, Math.floor(overlap))
  const tiles: Tile[] = []
  for (let y = 0; y < height; y += size) {
    const coreH = Math.min(size, height - y)
    for (let x = 0; x < width; x += size) {
      const coreW = Math.min(size, width - x)
      const sourceX = clamp(x - margin, 0, width)
      const sourceY = clamp(y - margin, 0, height)
      const sourceRight = clamp(x + coreW + margin, 0, width)
      const sourceBottom = clamp(y + coreH + margin, 0, height)
      tiles.push({
        source: { x: sourceX, y: sourceY, w: sourceRight - sourceX, h: sourceBottom - sourceY },
        core: { x, y, w: coreW, h: coreH },
        dest: { x: x * scale, y: y * scale, w: coreW * scale, h: coreH * scale },
      })
    }
  }
  return tiles
}

/** Share of the model file downloaded, clamped to 0…1 for the progress bar. */
export function progressShare(loaded: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  return clamp(loaded / total, 0, 1)
}
