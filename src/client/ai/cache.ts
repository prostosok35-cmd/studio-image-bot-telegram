import { isTrustedWeight, progressShare, type WeightSpec } from './spec'

/**
 * Weights live in the browser's Cache Storage: one download per device, reused
 * across launches, and removable from the model library. Nothing is uploaded.
 */
const CACHE_NAME = 'noyume-weights-v1'
const KEY_BASE = 'https://noyume.local/weights/'

export type CachedWeight = { bytes: number; checkedAt: number }

export type DownloadHooks = {
  onProgress?: (share: number, loaded: number, total: number) => void
  signal?: AbortSignal
}

function key(id: string) {
  return KEY_BASE + id
}

async function openCache(): Promise<Cache | null> {
  try {
    if (typeof caches === 'undefined') return null
    return await caches.open(CACHE_NAME)
  } catch {
    // Private mode or a host that blocks storage: the app still runs, just
    // without a persistent cache.
    return null
  }
}

export async function findCached(id: string): Promise<CachedWeight | null> {
  const cache = await openCache()
  if (!cache) return null
  const hit = await cache.match(key(id))
  if (!hit) return null
  return {
    bytes: Number(hit.headers.get('content-length') || 0),
    checkedAt: Number(hit.headers.get('x-checked-at') || 0),
  }
}

export async function readCached(id: string): Promise<ArrayBuffer | null> {
  const cache = await openCache()
  if (!cache) return null
  const hit = await cache.match(key(id))
  return hit ? hit.arrayBuffer() : null
}

export async function storeCached(spec: WeightSpec, buffer: ArrayBuffer): Promise<void> {
  const cache = await openCache()
  if (!cache) return
  await cache.put(
    key(spec.id),
    new Response(buffer, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(buffer.byteLength),
        'x-checked-at': String(Date.now()),
        'x-sha256': spec.sha256,
      },
    }),
  )
}

export async function removeCached(id: string): Promise<void> {
  const cache = await openCache()
  await cache?.delete(key(id))
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Downloads a pinned weight file, checks its size and SHA-256, and only then
 * stores it. A mismatch throws and leaves the cache untouched.
 */
export async function downloadWeight(
  spec: WeightSpec,
  hooks: DownloadHooks = {},
): Promise<ArrayBuffer> {
  if (!isTrustedWeight(spec))
    throw new Error('У этой модели нет проверяемого адреса и контрольной суммы — скачивание запрещено.')

  const response = await fetch(spec.url, { signal: hooks.signal, mode: 'cors' })
  if (!response.ok) throw new Error(`Не удалось скачать модель: HTTP ${response.status}`)

  const total = Number(response.headers.get('content-length')) || spec.bytes
  const chunks: Uint8Array[] = []
  let loaded = 0

  if (response.body) {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      chunks.push(value)
      loaded += value.byteLength
      hooks.onProgress?.(progressShare(loaded, total), loaded, total)
    }
  } else {
    const whole = new Uint8Array(await response.arrayBuffer())
    chunks.push(whole)
    loaded = whole.byteLength
    hooks.onProgress?.(1, loaded, total)
  }

  const data = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  const buffer = data.buffer

  if (buffer.byteLength !== spec.bytes)
    throw new Error(
      `Размер файла ${buffer.byteLength} байт не совпал с ожидаемым ${spec.bytes}: файл скачан не полностью.`,
    )

  const digest = await sha256Hex(buffer)
  if (digest !== spec.sha256)
    throw new Error(
      `Контрольная сумма не совпала (${digest.slice(0, 12)}…): файл повреждён или подменён. Модель не сохранена.`,
    )

  await storeCached(spec, buffer)
  return buffer
}
