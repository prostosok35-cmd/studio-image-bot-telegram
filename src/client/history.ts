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
}

export const HISTORY_LIMIT = 20

const DB_NAME = 'noyume-upscale'
const STORE = 'history'
const LEGACY_KEY = 'noyume-local-history'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE))
        db.createObjectStore(STORE, { keyPath: 'id' }).createIndex(
          'date',
          'date',
        )
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T> | null,
): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode)
        const request = action(transaction.objectStore(STORE))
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
    const items = (await run<HistoryItem[]>('readonly', (store) =>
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

export async function addHistory(item: HistoryItem): Promise<void> {
  await run('readwrite', (store) => store.put(item))
  // Keep the store bounded without needing a background cleanup task.
  const items = (await run<HistoryItem[]>('readonly', (store) =>
    store.getAll(),
  )) as HistoryItem[] | undefined
  for (const stale of sortNewest(items ?? []).slice(HISTORY_LIMIT))
    await run('readwrite', (store) => store.delete(stale.id))
}

export async function clearHistory(): Promise<void> {
  await run('readwrite', (store) => store.clear())
}
