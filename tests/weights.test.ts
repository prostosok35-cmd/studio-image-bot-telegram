import { describe, expect, test } from 'bun:test'
import { createWeightKeeper } from '../src/client/ai/ensure'
import { weightFor } from '../src/client/ai/spec'

type StoreOptions = { cached?: boolean; fail?: boolean; delay?: number }

function fakeStore(options: StoreOptions = {}) {
  const state = { fail: Boolean(options.fail) }
  const events = { checks: 0, downloads: 0, progress: [] as number[] }
  const keeper = createWeightKeeper({
    findCached: async () => {
      events.checks += 1
      return options.cached ? { bytes: 1 } : null
    },
    download: async (spec, onProgress) => {
      events.downloads += 1
      if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay))
      if (state.fail) throw new Error('HTTP 500')
      onProgress(0.5)
      onProgress(1)
      return spec
    },
  })
  return { keeper, events, state }
}

const twoX = weightFor(2)!

describe('weight keeper', () => {
  test('a model already on the device is used without a download', async () => {
    const { keeper, events } = fakeStore({ cached: true })
    expect(await keeper.ensure(twoX)).toBe('cached')
    expect(events.checks).toBe(1)
    expect(events.downloads).toBe(0)
  })

  test('a missing model is downloaded once and reports progress', async () => {
    const { keeper, events } = fakeStore()
    const shares: number[] = []
    expect(await keeper.ensure(twoX, (share) => shares.push(share))).toBe('downloaded')
    expect(events.downloads).toBe(1)
    expect(shares).toEqual([0.5, 1])
  })

  test('two callers asking at the same time share one download', async () => {
    const { keeper, events } = fakeStore({ delay: 10 })
    const outcomes = await Promise.all([
      keeper.ensure(twoX),
      keeper.ensure(twoX),
    ])
    expect(outcomes).toEqual(['downloaded', 'downloaded'])
    expect(events.downloads).toBe(1)
  })

  test('a failed download is reported and can be retried', async () => {
    const { keeper, events, state } = fakeStore()
    state.fail = true
    await expect(keeper.ensure(twoX)).rejects.toThrow('HTTP 500')
    expect(keeper.pending(twoX.id)).toBe(false)
    state.fail = false
    expect(await keeper.ensure(twoX)).toBe('downloaded')
    expect(events.downloads).toBe(2)
  })

  test('different models download independently', async () => {
    const { keeper, events } = fakeStore()
    await keeper.ensure(twoX)
    await keeper.ensure(weightFor(4)!)
    expect(events.downloads).toBe(2)
  })
})
