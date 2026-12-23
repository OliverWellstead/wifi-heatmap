import type { MeasurementKind } from './types';

/**
 * Offline queue for the road trip.
 * Results and Wi-Fi spots are stored on the device (IndexedDB, with a
 * localStorage fallback) and uploaded when the connection comes back.
 */

export type QueuedResult = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  lat: number | null;
  lng: number | null;
  radiusKm: number | null;
  connection: string | null;
  kind: MeasurementKind;
  note?: string | null;
  /** Time the check ran on the device (ms). */
  at: number;
};

export type QueuedSpot = {
  name: string;
  password: string | null;
  place: string | null;
  note: string | null;
  lat: number;
  lng: number;
  /** Time the spot was logged on the device (ms). */
  at: number;
};

export type QueueItem =
  | { id: number; type: 'result'; payload: QueuedResult }
  | { id: number; type: 'spot'; payload: QueuedSpot };

const DB_NAME = 'signal-offline';
const STORE = 'queue';
const LS_KEY = 'signal.queue.v1';

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE)) {
            db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

function lsRead(): QueueItem[] {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as QueueItem[]) : [];
  } catch {
    return [];
  }
}

function lsWrite(items: QueueItem[]): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(items));
  } catch {
    /* quota or private mode: nothing else to do */
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export async function addQueueItem(
  type: 'result',
  payload: QueuedResult,
): Promise<QueueItem>;
export async function addQueueItem(type: 'spot', payload: QueuedSpot): Promise<QueueItem>;
export async function addQueueItem(
  type: 'result' | 'spot',
  payload: QueuedResult | QueuedSpot,
): Promise<QueueItem> {
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      const request = tx.objectStore(STORE).add({ type, payload });
      const key = await requestToPromise(request);
      await txDone(tx);
      return { id: Number(key), type, payload } as QueueItem;
    } catch {
      /* fall through to localStorage */
    }
  }
  const items = lsRead();
  const id = items.reduce((max, item) => Math.max(max, item.id), 0) + 1;
  const item = { id, type, payload } as QueueItem;
  items.push(item);
  lsWrite(items);
  return item;
}

export async function listQueue(): Promise<QueueItem[]> {
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const items = await requestToPromise(tx.objectStore(STORE).getAll());
      await txDone(tx);
      return (items as QueueItem[]).sort((a, b) => a.id - b.id);
    } catch {
      /* fall through to localStorage */
    }
  }
  return lsRead().sort((a, b) => a.id - b.id);
}

export async function deleteQueueItems(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  const wanted = new Set(ids);
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      for (const id of ids) store.delete(id);
      await txDone(tx);
      // Keep the fallback copy in step if both somehow exist.
      return;
    } catch {
      /* fall through to localStorage */
    }
  }
  lsWrite(lsRead().filter((item) => !wanted.has(item.id)));
}
