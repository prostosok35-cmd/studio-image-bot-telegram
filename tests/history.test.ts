/// <reference lib="dom" />
// The history layer runs in the browser and needs IndexedDB and Blob types.
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  addHistory,
  clearHistory,
  HISTORY_LIMIT,
  loadHistory,
  readHistoryFile,
  type HistoryItem,
} from '../src/client/history'

// Older builds kept a JSON list in localStorage; the module still checks it.
const store = new Map<string, string>()
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
})

function item(id: string, date = new Date().toISOString()): HistoryItem {
  return {
    id,
    name: `${id}.png`,
    date,
    sourceWidth: 96,
    sourceHeight: 96,
    resultWidth: 192,
    resultHeight: 192,
    scale: 2,
    format: 'PNG',
    engine: 'onnx-wasm',
  }
}

const file = () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })

beforeEach(async () => {
  await clearHistory()
})

describe('history files', () => {
  test('keeps the result image next to its metadata', async () => {
    await addHistory(item('keep'), file())
    const items = await loadHistory()
    expect(items.map((entry) => entry.id)).toEqual(['keep'])
    expect(items[0].hasFile).toBe(true)
    const blob = await readHistoryFile('keep')
    expect(blob?.type).toBe('image/png')
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  test('stores metadata only when the image is missing', async () => {
    await addHistory(item('meta-only'))
    expect((await loadHistory())[0].hasFile).toBe(false)
    expect(await readHistoryFile('meta-only')).toBeNull()
  })

  test('drops the image of a record pushed out by the limit', async () => {
    for (let index = 0; index < HISTORY_LIMIT; index += 1)
      await addHistory(item(`old-${index}`, new Date(2026, 0, index + 1).toISOString()), file())
    await addHistory(item('newest', new Date(2027, 0, 1).toISOString()), file())
    const items = await loadHistory()
    expect(items).toHaveLength(HISTORY_LIMIT)
    expect(items[0].id).toBe('newest')
    expect(items.some((entry) => entry.id === 'old-0')).toBe(false)
    expect(await readHistoryFile('old-0')).toBeNull()
    expect(await readHistoryFile('newest')).not.toBeNull()
  })

  test('clearHistory removes images as well', async () => {
    await addHistory(item('gone'), file())
    await clearHistory()
    expect(await loadHistory()).toHaveLength(0)
    expect(await readHistoryFile('gone')).toBeNull()
  })
})
