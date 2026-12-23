import { describe, expect, test } from 'bun:test'
import {
  compressFormats,
  fitSize,
  fitTarget,
  getCompressName,
  savingShare,
  targetBytesFrom,
} from '../src/client/compress'

describe('compression math', () => {
  test('width limit keeps the aspect ratio and never enlarges', () => {
    expect(fitSize({ width: 4000, height: 3000 }, 2000)).toEqual({ width: 2000, height: 1500 })
    expect(fitSize({ width: 800, height: 600 }, 2000)).toEqual({ width: 800, height: 600 })
    expect(fitSize({ width: 1001, height: 500 }, 500)).toEqual({ width: 500, height: 250 })
    expect(fitSize({ width: 800, height: 600 }, 0)).toEqual({ width: 800, height: 600 })
  })

  test('output name gets a compressed suffix with the right extension', () => {
    expect(getCompressName('photo.final.png', 'image/jpeg')).toBe('photo.final-compressed.jpg')
    expect(getCompressName('art.webp', 'image/webp')).toBe('art-compressed.webp')
    expect(getCompressName('scan', 'image/png')).toBe('scan-compressed.png')
  })

  test('saving share is a clamped percent', () => {
    expect(savingShare(1000, 250)).toBe(75)
    expect(savingShare(1000, 1000)).toBe(0)
    expect(savingShare(1000, 1500)).toBe(0)
    expect(savingShare(0, 100)).toBe(0)
  })

  test('three formats are offered and target size converts from KB', () => {
    expect(compressFormats.map((format) => format.id)).toEqual([
      'image/jpeg',
      'image/webp',
      'image/png',
    ])
    expect(targetBytesFrom(100)).toBe(102_400)
  })
})

describe('target size fitting', () => {
  // Fake encoder: quality maps linearly to size, like a real codec roughly does.
  const encode = async (quality: number) => new Blob([new Uint8Array(Math.round(2_000_000 * quality))])

  test('picks the highest quality that fits the target', async () => {
    const result = await fitTarget({ targetBytes: 1_000_000, encode })
    expect(result.fitted).toBe(true)
    expect(result.blob.size).toBeLessThanOrEqual(1_000_000)
    expect(result.quality).toBeGreaterThan(0.45)
    expect(result.quality).toBeLessThanOrEqual(0.52)
  })

  test('a generous target keeps full quality', async () => {
    const result = await fitTarget({ targetBytes: 5_000_000, encode })
    expect(result.fitted).toBe(true)
    expect(result.quality).toBe(0.95)
  })

  test('an impossible target reports that quality alone is not enough', async () => {
    const result = await fitTarget({ targetBytes: 100_000, encode })
    expect(result.fitted).toBe(false)
    expect(result.quality).toBe(0.3)
  })
})
