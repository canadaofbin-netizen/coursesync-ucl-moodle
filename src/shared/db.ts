import type {
  CandidateCopyRecord,
  IndexHashRecord,
  SyncJournalEntry,
  SyncLogEntry,
} from './types';

const DB_NAME = 'coursesync_ucl_db';
const DB_VERSION = 1;
const MAX_LOG_ENTRIES = 500;

export const STORES = {
  SYNC_JOURNAL: 'syncJournal',
  CANDIDATE_COPIES: 'createdCandidateCopies',
  FS_HANDLES: 'fsHandles',
  DRIVE_CACHE: 'driveCache',
  INDEX_HASHES: 'indexHashes',
  SYNC_LOGS: 'syncLogs',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;

      if (!db.objectStoreNames.contains(STORES.SYNC_JOURNAL)) {
        const journal = db.createObjectStore(STORES.SYNC_JOURNAL, { keyPath: 'resourceKey' });
        journal.createIndex('by_courseId', 'courseId', { unique: false });
        journal.createIndex('by_rid', 'rid', { unique: false });
        journal.createIndex('by_allyStatus', 'allyPdfStatus', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.CANDIDATE_COPIES)) {
        db.createObjectStore(STORES.CANDIDATE_COPIES, { keyPath: 'relativePath' });
      }
      if (!db.objectStoreNames.contains(STORES.FS_HANDLES)) {
        db.createObjectStore(STORES.FS_HANDLES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.DRIVE_CACHE)) {
        db.createObjectStore(STORES.DRIVE_CACHE, { keyPath: 'path' });
      }
      if (!db.objectStoreNames.contains(STORES.INDEX_HASHES)) {
        db.createObjectStore(STORES.INDEX_HASHES, { keyPath: 'path' });
      }
      if (!db.objectStoreNames.contains(STORES.SYNC_LOGS)) {
        db.createObjectStore(STORES.SYNC_LOGS, { keyPath: 'id', autoIncrement: true });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      // Prevent multi-context upgrade deadlocks across Popup, Options, and Offscreen
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('Failed to open IndexedDB'));
    };

    req.onblocked = () => {
      // Other context did not close cleanly yet
    };
  });

  return dbPromise;
}

export async function closeDb(): Promise<void> {
  if (!dbPromise) return;
  const db = await dbPromise.catch(() => null);
  db?.close();
  dbPromise = null;
}

function txRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txComplete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

// --- Sync Journal ---

export async function getJournalEntry(resourceKey: string): Promise<SyncJournalEntry | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
  return txRequest(tx.objectStore(STORES.SYNC_JOURNAL).get(resourceKey));
}

export async function putJournalEntry(entry: SyncJournalEntry): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  tx.objectStore(STORES.SYNC_JOURNAL).put(entry);
  await txComplete(tx);
}

export async function deleteJournalEntry(resourceKey: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  tx.objectStore(STORES.SYNC_JOURNAL).delete(resourceKey);
  await txComplete(tx);
}

/**
 * Atomically migrates a legacy journal key (e.g. `.../content/5/...`) to its canonical normalized
 * key (`.../content/0/...`) inside a single readwrite transaction so no duplicate entry remains.
 */
export async function migrateJournalKey(oldKey: string, nextEntry: SyncJournalEntry): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  const store = tx.objectStore(STORES.SYNC_JOURNAL);
  if (oldKey !== nextEntry.resourceKey) {
    store.delete(oldKey);
  }
  store.put(nextEntry);
  await txComplete(tx);
}

export async function getAllJournalEntries(): Promise<SyncJournalEntry[]> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
  return txRequest(tx.objectStore(STORES.SYNC_JOURNAL).getAll());
}

export async function getJournalByCourse(courseId: number): Promise<SyncJournalEntry[]> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
  return txRequest(tx.objectStore(STORES.SYNC_JOURNAL).index('by_courseId').getAll(courseId));
}

export async function importLegacyRidCache(
  ridMap: Record<string, string>
): Promise<{ imported: number; skippedExisting: number }> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  const store = tx.objectStore(STORES.SYNC_JOURNAL);
  let imported = 0;
  let skippedExisting = 0;
  const now = Date.now();

  for (const [rid, filename] of Object.entries(ridMap)) {
    if (!/^\d+$/.test(rid) || typeof filename !== 'string' || !filename.trim()) continue;
    const key = `rid:${rid}`;
    const existing = await txRequest<SyncJournalEntry | undefined>(store.get(key));
    if (existing) {
      skippedExisting++;
      continue;
    }
    const entry: SyncJournalEntry = {
      resourceKey: key,
      rid,
      courseId: 0,
      s3ObjectKey: null,
      etag: null,
      lastModified: null,
      httpContentLength: null,
      finalFilename: filename.trim(),
      relativePath: '',
      sha256: null,
      bytesWritten: 0,
      originalSynced: true,
      allyPdfStatus: 'not_applicable',
      allyRetryCount: 0,
      allyRelativePath: null,
      allySha256: null,
      syncedAt: now,
      lastCheckedAt: 0,
      source: 'legacy_import',
    };
    store.put(entry);
    imported++;
  }

  await txComplete(tx);
  return { imported, skippedExisting };
}

// --- Candidate Copy Create-Once Registry ---

export async function hasCandidateCopy(relativePath: string): Promise<boolean> {
  const db = await openDb();
  const tx = db.transaction(STORES.CANDIDATE_COPIES, 'readonly');
  const found = await txRequest<CandidateCopyRecord | undefined>(
    tx.objectStore(STORES.CANDIDATE_COPIES).get(relativePath)
  );
  return Boolean(found);
}

export async function recordCandidateCopy(record: CandidateCopyRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.CANDIDATE_COPIES, 'readwrite');
  tx.objectStore(STORES.CANDIDATE_COPIES).put(record);
  await txComplete(tx);
}

// --- File System Access API Handle ---

export async function saveFsaaRootHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.FS_HANDLES, 'readwrite');
  tx.objectStore(STORES.FS_HANDLES).put({ id: 'root', handle, savedAt: Date.now() });
  await txComplete(tx);
}

export async function getFsaaRootHandle(): Promise<FileSystemDirectoryHandle | null> {
  const db = await openDb();
  const tx = db.transaction(STORES.FS_HANDLES, 'readonly');
  const rec = await txRequest<{ id: string; handle: FileSystemDirectoryHandle } | undefined>(
    tx.objectStore(STORES.FS_HANDLES).get('root')
  );
  return rec?.handle ?? null;
}

export async function clearFsaaRootHandle(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.FS_HANDLES, 'readwrite');
  tx.objectStore(STORES.FS_HANDLES).delete('root');
  await txComplete(tx);
}

// --- Google Drive Folder/File ID Cache ---

export interface DriveCacheRecord {
  path: string;
  driveId: string;
  mimeType: string;
  updatedAt: number;
}

export async function getDriveCacheEntry(path: string): Promise<DriveCacheRecord | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORES.DRIVE_CACHE, 'readonly');
  return txRequest(tx.objectStore(STORES.DRIVE_CACHE).get(path));
}

export async function putDriveCacheEntry(record: DriveCacheRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.DRIVE_CACHE, 'readwrite');
  tx.objectStore(STORES.DRIVE_CACHE).put(record);
  await txComplete(tx);
}

export async function deleteDriveCacheEntry(path: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.DRIVE_CACHE, 'readwrite');
  tx.objectStore(STORES.DRIVE_CACHE).delete(path);
  await txComplete(tx);
}

export async function clearDriveCacheStore(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.DRIVE_CACHE, 'readwrite');
  tx.objectStore(STORES.DRIVE_CACHE).clear();
  await txComplete(tx);
}

// --- Index Hash Dirty-Gating ---

export async function getIndexHash(path: string): Promise<IndexHashRecord | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORES.INDEX_HASHES, 'readonly');
  return txRequest(tx.objectStore(STORES.INDEX_HASHES).get(path));
}

export async function putIndexHash(record: IndexHashRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.INDEX_HASHES, 'readwrite');
  tx.objectStore(STORES.INDEX_HASHES).put(record);
  await txComplete(tx);
}

// --- Activity Logs (capped at MAX_LOG_ENTRIES) ---

export async function appendSyncLog(entry: Omit<SyncLogEntry, 'id'>): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_LOGS, 'readwrite');
  const store = tx.objectStore(STORES.SYNC_LOGS);
  store.add(entry);

  const count = await txRequest<number>(store.count());
  if (count > MAX_LOG_ENTRIES) {
    const excess = count - MAX_LOG_ENTRIES;
    const keys = await txRequest<IDBValidKey[]>(store.getAllKeys(undefined, excess));
    for (const key of keys) {
      store.delete(key);
    }
  }
  await txComplete(tx);
}

export async function getSyncLogs(limit = 200): Promise<SyncLogEntry[]> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_LOGS, 'readonly');
  const all = await txRequest<SyncLogEntry[]>(tx.objectStore(STORES.SYNC_LOGS).getAll());
  return all.slice(-limit).reverse();
}

export async function clearSyncCachesOnly(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(
    [STORES.SYNC_JOURNAL, STORES.INDEX_HASHES, STORES.DRIVE_CACHE],
    'readwrite'
  );
  tx.objectStore(STORES.SYNC_JOURNAL).clear();
  tx.objectStore(STORES.INDEX_HASHES).clear();
  tx.objectStore(STORES.DRIVE_CACHE).clear();
  await txComplete(tx);
}

export async function countJournalEntries(): Promise<number> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
  return txRequest<number>(tx.objectStore(STORES.SYNC_JOURNAL).count());
}

export async function clearAllDbStores(): Promise<void> {
  const db = await openDb();
  const storeNames = Object.values(STORES);
  const tx = db.transaction(storeNames, 'readwrite');
  for (const name of storeNames) {
    tx.objectStore(name).clear();
  }
  await txComplete(tx);
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    // Opportunistic only
  }
  return false;
}
