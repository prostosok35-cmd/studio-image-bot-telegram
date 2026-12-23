import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { sha256Hex } from '../src/client/ai/cache'
import {
  formatBytes,
  isTrustedWeight,
  planTiles,
  progressShare,
  realCuganWeights,
  realEsrganWeights,
  allWeights,
  weightFor,
} from '../src/client/ai/spec'
import { ORT_VERSION } from '../src/client/ai/runtime'

describe('weight manifest', () => {
  test('every shipped weight is pinned to a size and a digest', () => {
    for (const weight of allWeights) {
      expect(isTrustedWeight(weight)).toBe(true)
      expect(weight.url.startsWith('https://')).toBe(true)
      expect(weight.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(weight.bytes).toBeGreaterThan(1_000_000)
    }
  })

  test('every scale has one model per preset, and they are different files', () => {
    for (const scale of [2, 4] as const) {
      const clean = weightFor(scale, 'clean')
      const denoise = weightFor(scale, 'denoise')
      expect(clean?.scale).toBe(scale)
      expect(denoise?.scale).toBe(scale)
      expect(clean?.url).not.toBe(denoise?.url)
      expect(clean?.sha256).not.toBe(denoise?.sha256)
    }
    expect(realCuganWeights).toHaveLength(4)
    expect(realEsrganWeights).toHaveLength(4)
  })

  test('photo presets resolve to Real-ESRGAN files, anime to Real-CUGAN', () => {
    expect(weightFor(2, 'clean', 'photo')?.id).toBe('realesrgan-2x-general')
    expect(weightFor(2, 'denoise', 'photo')?.id).toBe('realesrgan-2x-plus')
    expect(weightFor(2, 'clean', 'photo')?.postDownscale).toBe(2)
    expect(weightFor(4, 'clean', 'photo')?.url).toContain('realesr-general-x4v3')
    expect(weightFor(4, 'denoise', 'photo')?.url).toContain('x4plus')
    expect(weightFor(4, 'clean', 'anime')?.url).toContain('Real-CUGAN-ONNX')
    expect(allWeights.every((weight) => weight.kind === 'anime' || weight.kind === 'photo')).toBe(
      true,
    )
  })

  test('the chosen preset, not the label, decides the file', () => {
    expect(weightFor(2, 'denoise')?.url).toContain('denoise3x')
    expect(weightFor(4, 'clean')?.url).toContain('no-denoise')
  })

  test('unverifiable weights are refused before any download', () => {
    const good = realCuganWeights[0]!
    expect(isTrustedWeight({ ...good, url: 'http://example.com/model.onnx' })).toBe(false)
    expect(isTrustedWeight({ ...good, sha256: 'abc' })).toBe(false)
    expect(isTrustedWeight({ ...good, bytes: 0 })).toBe(false)
  })

  test('sizes are shown in readable units', () => {
    expect(formatBytes(5_167_295)).toBe('4.9 МБ')
    expect(formatBytes(2048)).toBe('2 КБ')
    expect(formatBytes(0)).toBe('—')
  })

  test('download progress never leaves 0…1', () => {
    expect(progressShare(50, 100)).toBe(0.5)
    expect(progressShare(200, 100)).toBe(1)
    expect(progressShare(10, 0)).toBe(0)
  })
})

describe('ONNX Runtime pin', () => {
  test('the wasm CDN version matches the installed package', () => {
    const pkg = JSON.parse(
      readFileSync('node_modules/onnxruntime-web/package.json', 'utf8'),
    ) as { version: string }
    expect(ORT_VERSION).toBe(pkg.version)
  })
})

describe('tile planning', () => {
  test('tiles cover every pixel exactly once', () => {
    const width = 500
    const height = 377
    const tiles = planTiles(width, height, 2)
    const seen = new Uint8Array(width * height)
    for (const tile of tiles)
      for (let y = tile.core.y; y < tile.core.y + tile.core.h; y += 1)
        for (let x = tile.core.x; x < tile.core.x + tile.core.w; x += 1)
          seen[y * width + x] += 1
    expect(seen.every((count) => count === 1)).toBe(true)
  })

  test('the source cut stays inside the image and adds overlap inside it', () => {
    const width = 400
    const height = 300
    const tiles = planTiles(width, height, 4, 128, 10)
    for (const tile of tiles) {
      const { source, core } = tile
      expect(source.x).toBeGreaterThanOrEqual(0)
      expect(source.y).toBeGreaterThanOrEqual(0)
      expect(source.x + source.w).toBeLessThanOrEqual(width)
      expect(source.y + source.h).toBeLessThanOrEqual(height)
      expect(source.x).toBeLessThanOrEqual(core.x)
      expect(source.y).toBeLessThanOrEqual(core.y)
      expect(source.x + source.w).toBeGreaterThanOrEqual(core.x + core.w)
      expect(source.y + source.h).toBeGreaterThanOrEqual(core.y + core.h)
    }
    // An interior tile must see context on all four sides.
    const middle = tiles.find(
      (tile) => tile.core.x > 0 && tile.core.y > 0 && tile.core.x + tile.core.w < width && tile.core.y + tile.core.h < height,
    )
    expect(middle).toBeDefined()
    expect(middle!.source.x).toBe(middle!.core.x - 10)
    expect(middle!.source.w).toBe(middle!.core.w + 20)
  })

  test('output rectangles are the core scaled by the model factor', () => {
    for (const tile of planTiles(300, 200, 4, 128)) {
      expect(tile.dest).toEqual({
        x: tile.core.x * 4,
        y: tile.core.y * 4,
        w: tile.core.w * 4,
        h: tile.core.h * 4,
      })
    }
  })

  test('small and broken inputs stay safe', () => {
    expect(planTiles(9, 7, 2)).toHaveLength(1)
    expect(planTiles(0, 100, 2)).toHaveLength(0)
    expect(planTiles(Number.NaN, 10, 2)).toHaveLength(0)
  })
})

describe('digest helper', () => {
  test('hashes bytes the way the manifest records them', async () => {
    const digest = await sha256Hex(new TextEncoder().encode('abc').buffer as ArrayBuffer)
    expect(digest).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})
