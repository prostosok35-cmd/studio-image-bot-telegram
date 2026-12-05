import { describe, expect, test } from 'bun:test'
import {
  getExportName,
  getOutputSize,
  MAX_OUTPUT_PIXELS,
  planUpscale,
} from '../src/client/upscale'

describe('upscale math', () => {
  test('doubles and quadruples dimensions with a matching export name', () => {
    expect(getOutputSize({ width: 640, height: 480 }, 2)).toEqual({
      width: 1280,
      height: 960,
    })
    expect(getOutputSize({ width: 640, height: 480 }, 4)).toEqual({
      width: 2560,
      height: 1920,
    })
    expect(getExportName('photo.final.png', 2, 'image/png')).toBe(
      'photo.final-2x.png',
    )
    expect(getExportName('art.webp', 4, 'image/jpeg')).toBe('art-4x.jpg')
  })

  test('plans a normal phone photo within the limits', () => {
    const plan = planUpscale({ width: 1500, height: 1000 }, 4)
    expect(plan.allowed).toBe(true)
    expect(plan.size).toEqual({ width: 6000, height: 4000 })
    expect(plan.pixels).toBe(24_000_000)
    expect(plan.reason).toBeUndefined()
  })

  test('refuses a result above the pixel budget before allocating it', () => {
    const plan = planUpscale({ width: 4000, height: 3000 }, 4)
    expect(plan.allowed).toBe(false)
    expect(plan.pixels).toBe(192_000_000)
    expect(plan.pixels).toBeGreaterThan(MAX_OUTPUT_PIXELS)
    expect(plan.reason).toContain('превышает лимит')
  })

  test('refuses a missing source size with a readable reason', () => {
    const plan = planUpscale({ width: 0, height: 0 }, 2)
    expect(plan.allowed).toBe(false)
    expect(plan.reason).toContain('размер изображения')
  })
})
