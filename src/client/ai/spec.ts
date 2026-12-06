/**
 * Description of a downloadable weight file and the tiling math used to run it.
 *
 * Everything here is pure so the browser bundle and the tests share one source
 * of truth: the app may only download a file whose size and SHA-256 are pinned
 * below, and it refuses anything it could not verify.
 */
export type ModelScale = 2 | 4

/** Real-CUGAN ships one file per denoise strength; v1 pins the two ends. */
export type PresetId = 'clean' | 'denoise'

export type Preset = {
  id: PresetId
  label: string
  note: string
}

export const presets: Preset[] = [
  {
    id: 'clean',
    label: 'Без шумоподавления',
    note: 'Чистые иллюстрации и сканы: модель не трогает зерно и текстуру.',
  },
  {
    id: 'denoise',
    label: 'Сильное шумоподавление',
    note: 'Сжатые кадры, JPEG-артефакты, шум: детали становятся мягче.',
  },
]

export function presetLabel(id: PresetId): string {
  return presets.find((preset) => preset.id === id)?.label ?? id
}

export type WeightSpec = {
  id: string
  name: string
  scale: ModelScale
  preset: PresetId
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

const LICENSE = 'Real-CUGAN — MIT (bilibili/ailab); ONNX-конвертация сообщества'

/**
 * Real-CUGAN v3 exported to ONNX by the community: inputs `image` (float32
 * NCHW, dynamic size) and scalar `alpha`, output `output` (uint8 NCHW, scale ×
 * input size). Sizes and digests are pinned from the published files.
 */
export const realCuganWeights: WeightSpec[] = [
  {
    id: 'realcugan-2x-clean',
    name: 'Real-CUGAN 2× · без шумоподавления',
    scale: 2,
    preset: 'clean',
    alpha: 1,
    bytes: 5_167_293,
    sha256: 'c107edbafdeb493c39cfb3f0091822cba61476eb6cffdaa76c8d4caefec00279',
    url: `${HUGGING_FACE}/up2x-latest-no-denoise.onnx`,
    license: LICENSE,
    note: 'Бережное усиление: сохраняет зерно и фактуру исходника.',
  },
  {
    id: 'realcugan-2x-denoise',
    name: 'Real-CUGAN 2× · сильное шумоподавление',
    scale: 2,
    preset: 'denoise',
    alpha: 1,
    bytes: 5_167_292,
    sha256: 'f21b389477dc0b5d6a65aa8870f32c73482b2d655d7d46675260c49a505bcb5c',
    url: `${HUGGING_FACE}/up2x-latest-denoise3x.onnx`,
    license: LICENSE,
    note: 'Гасит шум и артефакты сжатия сильнее всего.',
  },
  {
    id: 'realcugan-4x-clean',
    name: 'Real-CUGAN 4× · без шумоподавления',
    scale: 4,
    preset: 'clean',
    alpha: 1,
    bytes: 5_657_844,
    sha256: '81fc75880ffe82e8cc5aacefa422dc4d61272dd854c0bbcde73eb3c9eb8f35e9',
    url: `${HUGGING_FACE}/up4x-latest-no-denoise.onnx`,
    license: LICENSE,
    note: 'Тот же движок с родным 4× выходом — крупнее и медленнее.',
  },
  {
    id: 'realcugan-4x-denoise',
    name: 'Real-CUGAN 4× · сильное шумоподавление',
    scale: 4,
    preset: 'denoise',
    alpha: 1,
    bytes: 5_657_843,
    sha256: '2a0d4d6908eb7593a83bb5c21000805dc11b39869068a194da1d30210df301cd',
    url: `${HUGGING_FACE}/up4x-latest-denoise3x.onnx`,
    license: LICENSE,
    note: '4× по шумному кадру: максимум разрешения при сильной чистке.',
  },
]

export function weightFor(
  scale: ModelScale,
  preset: PresetId = 'clean',
): WeightSpec | undefined {
  return realCuganWeights.find(
    (weight) => weight.scale === scale && weight.preset === preset,
  )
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
