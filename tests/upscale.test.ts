import { expect, test } from 'bun:test'
import { getOutputSize, getExportName } from '../src/client/upscale'

test('calculates output dimensions from the selected scale', () => {
  expect(getOutputSize({ width: 320, height: 180 }, 4)).toEqual({ width: 1280, height: 720 })
})

test('creates an export name with the selected scale and format extension', () => {
  expect(getExportName('portrait.photo.png', 2, 'image/jpeg')).toBe('portrait.photo-2x.jpg')
})
