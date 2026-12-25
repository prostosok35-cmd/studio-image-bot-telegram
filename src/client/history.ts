export type HistoryItem = {
  id: string
  name: string
  date: string
  sourceWidth: number
  sourceHeight: number
  resultWidth: number
  resultHeight: number
  scale: number
  format: string
  engine: string
  modelKind?: string
  /** Content kind the user picked: anime (Real-CUGAN) or photo (Real-ESRGAN). */
  kind?: 'anime' | 'photo'
  /** False for records saved before result images were kept on the device. */
  hasFile?: boolean
  /** Which tool made the file; older records are upscale results. */
  tool?: 'upscale' | 'compress' | 'kadr'
  /** Kadr can save videos as well as photos. */
  mediaKind?: 'photo' | 'video'
  /** Length of a saved video clip after trimming, in ms. */
  durationMs?: number
}

export const HISTORY_LIMIT = 20

const DB_NAME = 'noyume-upscale'
const STORE = 'history'
/** Result images live apart from metadata so listing stays cheap. */
const FILES = 'files'
const LEGACY_KEY = 'noyume-local-history'

type StoreName = typeof STORE | typeof FILES

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE))
        db.createObjectStore(STORE, { keyPath: 'id' }).createIndex(
          'date',
          'date',
        )
      if (!db.objectStoreNames.contains(FILES))
        db.createObjectStore(FILES, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function run<T>(
  name: StoreName,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T> | null,
): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const transaction = db.transaction(name, mode)
        const request = action(transaction.objectStore(name))
        transaction.oncomplete = () => {
          db.close()
          resolve(request?.result)
        }
        transaction.onerror = () => {
          db.close()
          reject(transaction.error)
        }
        transaction.onabort = () => {
          db.close()
          reject(transaction.error)
        }
      }),
  )
}

function sortNewest(items: HistoryItem[]) {
  return items.sort((left, right) => right.date.localeCompare(left.date))
}

/** IndexedDB holds the history now; older builds used localStorage. */
export async function loadHistory(): Promise<HistoryItem[]> {
  try {
    const items = (await run<HistoryItem[]>(STORE, 'readonly', (store) =>
      store.getAll(),
    )) as HistoryItem[] | undefined
    if (items?.length) return sortNewest(items).slice(0, HISTORY_LIMIT)
  } catch {
    return readLegacy()
  }
  const legacy = readLegacy()
  if (legacy.length) {
    for (const item of legacy) await addHistory(item).catch(() => undefined)
    localStorage.removeItem(LEGACY_KEY)
  }
  return legacy
}

function readLegacy(): HistoryItem[] {
  try {
    const value = JSON.parse(localStorage.getItem(LEGACY_KEY) || '[]') as unknown
    return Array.isArray(value)
      ? sortNewest(value.slice(0, HISTORY_LIMIT) as HistoryItem[])
      : []
  } catch {
    return []
  }
}

/**
 * Adds a record and, when given, the result image. A device that refuses the
 * image (storage full) still keeps the record, so nothing silently disappears.
 */
export async function addHistory(item: HistoryItem, file?: Blob): Promise<void> {
  const record: HistoryItem = { ...item, hasFile: Boolean(file) }
  await run(STORE, 'readwrite', (store) => store.put(record))
  if (file) {
    try {
      await run(FILES, 'readwrite', (store) =>
        store.put({ id: record.id, blob: file }),
      )
    } catch {
      record.hasFile = false
      await run(STORE, 'readwrite', (store) => store.put(record))
    }
  }
  // Keep the store bounded without needing a background cleanup task.
  const items = (await run<HistoryItem[]>(STORE, 'readonly', (store) =>
    store.getAll(),
  )) as HistoryItem[] | undefined
  for (const stale of sortNewest(items ?? []).slice(HISTORY_LIMIT)) {
    await run(STORE, 'readwrite', (store) => store.delete(stale.id))
    await run(FILES, 'readwrite', (store) => store.delete(stale.id))
  }
}

/** The stored result image, or null for a record saved without one. */
export async function readHistoryFile(id: string): Promise<Blob | null> {
  try {
    const hit = (await run<{ id: string; blob: Blob }>(
      FILES,
      'readonly',
      (store) => store.get(id),
    )) as { id: string; blob: Blob } | undefined
    return hit?.blob ?? null
  } catch {
    return null
  }
}

export async function clearHistory(): Promise<void> {
  await run(STORE, 'readwrite', (store) => store.clear())
  await run(FILES, 'readwrite', (store) => store.clear())
}
