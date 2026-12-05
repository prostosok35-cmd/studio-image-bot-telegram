import type { WeightSpec } from './spec'

/**
 * Makes sure the weights a chosen tool needs are on the device: a file already
 * in Cache Storage is reused, a missing one is downloaded. Concurrent callers
 * share one download, so tapping the same tool twice never fetches twice.
 */
export type WeightStore = {
  findCached: (id: string) => Promise<unknown | null>
  download: (spec: WeightSpec, onProgress: (share: number) => void) => Promise<unknown>
}

export type WeightOutcome = 'cached' | 'downloaded'

export type WeightKeeper = {
  ensure: (spec: WeightSpec, onProgress?: (share: number) => void) => Promise<WeightOutcome>
  pending: (id: string) => boolean
}

export function createWeightKeeper(store: WeightStore): WeightKeeper {
  const inflight = new Map<string, Promise<WeightOutcome>>()

  return {
    pending: (id) => inflight.has(id),
    ensure(spec, onProgress) {
      const running = inflight.get(spec.id)
      if (running) return running

      const task = (async (): Promise<WeightOutcome> => {
        if (await store.findCached(spec.id)) return 'cached'
        await store.download(spec, (share) => onProgress?.(share))
        return 'downloaded'
      })()
        .finally(() => inflight.delete(spec.id))

      inflight.set(spec.id, task)
      return task
    },
  }
}
