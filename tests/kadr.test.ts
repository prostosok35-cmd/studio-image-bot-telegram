import { describe, expect, test } from 'bun:test'
import {
  cropPixels,
  cropRect,
  excludesMark,
  findCropExcluding,
  formatTime,
  outputSizeExact,
  panDeltaFromDrag,
  parseCustomSize,
  parseTimeMs,
  ratioFor,
  trimWindow,
} from '../src/client/kadr/math'
import { detectPhotoMarks } from '../src/client/kadr/watermark'

describe('kadr crop math', () => {
  test('parses sizes and rejects out-of-range text', () => {
    expect(parseCustomSize('480x480')).toEqual({ width: 480, height: 480 })
    expect(parseCustomSize('1080×1350')).toEqual({ width: 1080, height: 1350 })
    expect(parseCustomSize('1920 1080')).toEqual({ width: 1920, height: 1080 })
    expect(parseCustomSize('100x100')).toBeNull()
    expect(parseCustomSize('5000x500')).toBeNull()
    expect(parseCustomSize('abc')).toBeNull()
    expect(outputSizeExact(481, 479)).toEqual({ width: 480, height: 478 })
    expect(outputSizeExact(10, 9000)).toEqual({ width: 144, height: 3840 })
  })

  test('parses and formats time', () => {
    expect(parseTimeMs('1:30')).toBe(90_000)
    expect(parseTimeMs('1:02:03')).toBe(3_723_000)
    expect(parseTimeMs('12.5')).toBe(12_500)
    expect(parseTimeMs('nope')).toBe(-1)
    expect(formatTime(0)).toBe('0:00')
    expect(formatTime(65_000)).toBe('1:05')
    expect(formatTime(3_723_000)).toBe('1:02:03')
  })

  test('trim window clamps to the clip and keeps an empty window empty', () => {
    expect(trimWindow(0, -1, 10_000)).toEqual([0, 10_000])
    expect(trimWindow(2_000, 5_000, 10_000)).toEqual([2_000, 5_000])
    expect(trimWindow(2_000, 20_000, 10_000)).toEqual([2_000, 10_000])
    expect(trimWindow(5_000, 5_000, 10_000)).toEqual([5_000, 5_000])
  })

  test('crop stays inside the source and matches the ratio', () => {
    for (const ratio of [1, 9 / 16, 16 / 9]) {
      for (const zoom of [1, 2.5, 5]) {
        for (const panX of [-1, 0, 0.7]) {
          const rect = cropRect(1920, 1080, ratio, zoom, panX, 0.3)
          const px = cropPixels(rect, 1920, 1080)
          expect(px.x).toBeGreaterThanOrEqual(-0.01)
          expect(px.y).toBeGreaterThanOrEqual(-0.01)
          expect(px.x + px.w).toBeLessThanOrEqual(1920.01)
          expect(px.y + px.h).toBeLessThanOrEqual(1080.01)
          expect(px.w / px.h).toBeCloseTo(ratio, 2)
        }
      }
    }
    expect(ratioFor('9:16').value).toBeCloseTo(9 / 16)
  })

  test('pan delta moves the frame with the finger and clamps at the edges', () => {
    const rect = cropRect(1000, 1000, 1, 2, 0, 0)
    const px = cropPixels(rect, 1000, 1000)
    const delta = panDeltaFromDrag(50, 0, 500, 500, 1000, 1000, px.w, px.h)
    expect(delta.panX).toBeGreaterThan(0)
    expect(delta.panY).toBe(0)
    // At zoom 1 there is no room to pan.
    expect(panDeltaFromDrag(50, 50, 500, 500, 1000, 1000, 1000, 1000)).toEqual({ panX: 0, panY: 0 })
  })

  test('crop avoiding marks finds a clean frame or reports impossible', () => {
    const corner = { left: 0.78, top: 0.02, right: 0.98, bottom: 0.14 }
    const result = findCropExcluding(1920, 1080, 1, [corner])
    expect(result).not.toBeNull()
    const rect = cropRect(1920, 1080, 1, result!.zoom, result!.panX, result!.panY)
    expect(excludesMark(rect, corner)).toBe(true)

    // A mark that spans the whole frame cannot be cropped away at any zoom.
    const whole = { left: 0, top: 0, right: 1, bottom: 1 }
    expect(findCropExcluding(1920, 1080, 1, [whole])).toBeNull()
    expect(findCropExcluding(1920, 1080, 1, [{ ...corner, enabled: false }])).toBeNull()
  })

  test('photo scanner finds an isolated bright logo in a quiet corner', () => {
    const w = 200
    const h = 150
    const luma = new Uint8Array(w * h)
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) luma[y * w + x] = 60 + Math.floor((x * 30) / w)
    // Draw a small bright glyph in the top-right corner.
    for (let y = 10; y < 30; y += 1) {
      for (let x = 160; x < 192; x += 1) {
        const glyph = x < 164 || (y > 17 && y < 22) || Math.abs(x - 168 - (y - 10) * 2) < 2
        if (glyph) luma[y * w + x] = 245
      }
    }
    const marks = detectPhotoMarks(luma, w, h)
    expect(marks.length).toBeGreaterThan(0)
    expect(marks[0].left).toBeGreaterThan(0.6)
    expect(marks[0].top).toBeLessThan(0.35)
  })
})
