import type { SyncJournalEntry, SyncLogEntry } from './types';

const DB_NAME = 'coursesync_ucl_db';
const DB_VERSION = 1;
const MAX_LOG_ENTRIES = 500;
const DEST_KEY_PREFIX = 'dest::';

type StoredJournalEntry = Omit<SyncJournalEntry, 'source'> & {
  source?: string;
  _rawResourceKey?: string;
};

export function encodeScopedKey(destinationKey: string, rawKey: string): string {
  return `${DEST_KEY_PREFIX}${encodeURIComponent(destinationKey)}::${rawKey}`;
}

export function decodeScopedKey(storedKey: string): { destinationKey: string; rawKey: string } | null {
  if (!storedKey.startsWith(DEST_KEY_PREFIX)) return null;
  const sep = storedKey.indexOf('::', DEST_KEY_PREFIX.length);
  if (sep === -1) return null;
  try {
    const destinationKey = decodeURIComponent(storedKey.slice(DEST_KEY_PREFIX.length, sep));
    const rawKey = storedKey.slice(sep + 2);
    return { destinationKey, rawKey };
  } catch {
    return null;
  }
}

function unwrapJournalEntry(raw: StoredJournalEntry): SyncJournalEntry {
  const parsed = typeof raw.resourceKey === 'string' ? decodeScopedKey(raw.resourceKey) : null;
  const { _rawResourceKey, source: _rawSource, ...rest } = raw;
  if (parsed) {
    return {
      ...rest,
      source: 'live',
      resourceKey: _rawResourceKey ?? parsed.rawKey,
      destinationKey: raw.destinationKey ?? parsed.destinationKey,
    };
  }
  return {
    ...rest,
    source: 'live',
  };
}

function wrapJournalEntry(entry: SyncJournalEntry, destinationKey?: string): StoredJournalEntry {
  const dk = destinationKey ?? entry.destinationKey;
  const rawKey = decodeScopedKey(entry.resourceKey)?.rawKey ?? entry.resourceKey;
  if (!dk) {
    const { destinationKey: _dropDk, ...rest } = entry;
    return { ...rest, source: 'live', resourceKey: rawKey };
  }
  return {
    ...entry,
    source: 'live',
    destinationKey: dk,
    _rawResourceKey: rawKey,
    resourceKey: encodeScopedKey(dk, rawKey),
  };
}

function shouldPreferLegacyOverScoped(
  scoped: StoredJournalEntry | SyncJournalEntry,
  legacy: StoredJournalEntry | SyncJournalEntry
): boolean {
  if (legacy.source === 'legacy_import' && scoped.source !== 'legacy_import') return false;
  const scopedTs = Math.max(scoped.lastCheckedAt || 0, scoped.syncedAt || 0);
  const legacyTs = Math.max(legacy.lastCheckedAt || 0, legacy.syncedAt || 0);
  return legacyTs >= scopedTs;
}

function filterJournalForDestination(
  rawEntries: StoredJournalEntry[],
  destinationKey?: string,
  opts?: { includeLegacy?: boolean }
): SyncJournalEntry[] {
  const unwrapped = rawEntries.map(unwrapJournalEntry);
  if (!destinationKey) return unwrapped;
  const includeLegacy = Boolean(opts?.includeLegacy);
  if (!includeLegacy) {
    return unwrapped.filter((e) => e.destinationKey === destinationKey);
  }
  const byKey = new Map<string, { entry: SyncJournalEntry; raw: StoredJournalEntry }>();
  for (let i = 0; i < unwrapped.length; i++) {
    const e = unwrapped[i];
    if (e.destinationKey === destinationKey) {
      byKey.set(e.resourceKey, { entry: e, raw: rawEntries[i] });
    }
  }
  for (let i = 0; i < unwrapped.length; i++) {
    const e = unwrapped[i];
    if (!e.destinationKey) {
      const existingScoped = byKey.get(e.resourceKey);
      if (!existingScoped || shouldPreferLegacyOverScoped(existingScoped.raw, rawEntries[i])) {
        byKey.set(e.resourceKey, { entry: e, raw: rawEntries[i] });
      }
    }
  }
  return Array.from(byKey.values(), (v) => v.entry);
}

/**
 * Keep DB_VERSION = 1 store definitions intact so existing browser profiles open without VersionError.
 */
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

export async function getJournalEntry(
  resourceKey: string,
  destinationKey?: string,
  opts?: { includeLegacy?: boolean }
): Promise<SyncJournalEntry | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
  const store = tx.objectStore(STORES.SYNC_JOURNAL);
  if (destinationKey) {
    const scopedRaw = await txRequest<StoredJournalEntry | undefined>(
      store.get(encodeScopedKey(destinationKey, resourceKey))
    );
    const scoped = scopedRaw ? unwrapJournalEntry(scopedRaw) : undefined;
    if (opts?.includeLegacy) {
      const legacyRaw = await txRequest<StoredJournalEntry | undefined>(store.get(resourceKey));
      if (legacyRaw) {
        if (!scopedRaw || shouldPreferLegacyOverScoped(scopedRaw, legacyRaw)) {
          return unwrapJournalEntry(legacyRaw);
        }
      }
    }
    return scoped;
  }
  const direct = await txRequest<StoredJournalEntry | undefined>(store.get(resourceKey));
  if (direct) return unwrapJournalEntry(direct);
  const all = await txRequest<StoredJournalEntry[]>(store.getAll());
  let best: SyncJournalEntry | undefined;
  for (const raw of all) {
    const entry = unwrapJournalEntry(raw);
    if (entry.resourceKey !== resourceKey) continue;
    if (
      !best ||
      (entry.lastCheckedAt || entry.syncedAt) >= (best.lastCheckedAt || best.syncedAt)
    ) {
      best = entry;
    }
  }
  return best;
}

export async function putJournalEntry(
  entry: SyncJournalEntry,
  destinationKey?: string
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  tx.objectStore(STORES.SYNC_JOURNAL).put(wrapJournalEntry(entry, destinationKey));
  await txComplete(tx);
}

export async function deleteJournalEntry(
  resourceKey: string,
  destinationKey?: string
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  const store = tx.objectStore(STORES.SYNC_JOURNAL);
  if (destinationKey) {
    store.delete(encodeScopedKey(destinationKey, resourceKey));
  } else {
    store.delete(resourceKey);
  }
  await txComplete(tx);
}

/**
 * Atomically migrates a legacy journal key (e.g. `.../content/5/...`) to its canonical normalized
 * key (`.../content/0/...`) inside a single readwrite transaction so no duplicate entry remains.
 */
export async function migrateJournalKey(
  oldKey: string,
  nextEntry: SyncJournalEntry,
  destinationKey?: string
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  const store = tx.objectStore(STORES.SYNC_JOURNAL);
  const dk = destinationKey ?? nextEntry.destinationKey;
  const wrappedNext = wrapJournalEntry(nextEntry, dk);
  const rawOld = decodeScopedKey(oldKey)?.rawKey ?? oldKey;
  if (dk) {
    const scopedOld = encodeScopedKey(dk, rawOld);
    if (scopedOld !== wrappedNext.resourceKey) store.delete(scopedOld);
    if (rawOld !== wrappedNext.resourceKey) store.delete(rawOld);
  } else if (oldKey !== wrappedNext.resourceKey) {
    store.delete(oldKey);
  }
  store.put(wrappedNext);
  await txComplete(tx);
}

/**
 * Atomically namespaces all pre-v0.2.5 unscoped journal entries under `destinationKey` so upgrading
 * users experience zero re-downloads AND switching destinations later never leaks or wipes history.
 */
export async function migrateLegacyJournalToDestination(destinationKey: string): Promise<number> {
  if (!destinationKey) return 0;
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readwrite');
  const journalStore = tx.objectStore(STORES.SYNC_JOURNAL);
  let migrated = 0;

  const allJournal = await txRequest<StoredJournalEntry[]>(journalStore.getAll());
  for (const raw of allJournal) {
    if (typeof raw.resourceKey !== 'string' || raw.resourceKey.startsWith(DEST_KEY_PREFIX)) {
      continue;
    }
    const scopedKey = encodeScopedKey(destinationKey, raw.resourceKey);
    const existing = await txRequest<StoredJournalEntry | undefined>(journalStore.get(scopedKey));
    const rawTs = raw.lastCheckedAt || raw.syncedAt || 0;
    const existingTs = existing ? existing.lastCheckedAt || existing.syncedAt || 0 : -1;
    if (!existing || rawTs > existingTs) {
      journalStore.put(wrapJournalEntry(unwrapJournalEntry(raw), destinationKey));
    }
    journalStore.delete(raw.resourceKey);
    migrated++;
  }

  await txComplete(tx);
  return migrated;
}

export async function getAllJournalEntries(
  destinationKey?: string,
  opts?: { includeLegacy?: boolean }
): Promise<SyncJournalEntry[]> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
  const all = await txRequest<StoredJournalEntry[]>(tx.objectStore(STORES.SYNC_JOURNAL).getAll());
  return filterJournalForDestination(all, destinationKey, opts);
}

export async function getJournalByCourse(
  courseId: number,
  destinationKey?: string,
  opts?: { includeLegacy?: boolean }
): Promise<SyncJournalEntry[]> {
  const db = await openDb();
  const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
  const rows = await txRequest<StoredJournalEntry[]>(
    tx.objectStore(STORES.SYNC_JOURNAL).index('by_courseId').getAll(courseId)
  );
  return filterJournalForDestination(rows, destinationKey, opts);
}

export async function findJournalEntryByPath(
  relativePath: string,
  destinationKey?: string
): Promise<{ entry: SyncJournalEntry; isAllyPath: boolean; isPrimaryPath: boolean } | null> {
  const target = relativePath.toLowerCase();
  const entries = await getAllJournalEntries(destinationKey, { includeLegacy: true });
  for (const entry of entries) {
    if (entry.relativePath && entry.relativePath.toLowerCase() === target) {
      return {
        entry,
        isPrimaryPath: true,
        isAllyPath: entry.allyRelativePath?.toLowerCase() === target,
      };
    }
    if (entry.allyRelativePath && entry.allyRelativePath.toLowerCase() === target) {
      return { entry, isPrimaryPath: false, isAllyPath: true };
    }
  }
  return null;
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

/**
 * Clears ONLY the specified destination's journal entries (plus unmigrated unscoped legacy entries),
 * preserving all other destinations' isolated sync journals intact.
 */
export async function clearDestinationSyncCache(
  destinationKey: string,
  options?: { clearDriveCache?: boolean }
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORES.SYNC_JOURNAL, STORES.DRIVE_CACHE], 'readwrite');
  const journalStore = tx.objectStore(STORES.SYNC_JOURNAL);
  const allKeys = await txRequest<IDBValidKey[]>(journalStore.getAllKeys());
  for (const key of allKeys) {
    if (typeof key !== 'string') continue;
    const parsed = decodeScopedKey(key);
    if (!parsed || parsed.destinationKey === destinationKey) {
      journalStore.delete(key);
    }
  }
  if (options?.clearDriveCache) {
    tx.objectStore(STORES.DRIVE_CACHE).clear();
  }
  await txComplete(tx);
}

export async function clearSyncCachesOnly(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORES.SYNC_JOURNAL, STORES.DRIVE_CACHE], 'readwrite');
  tx.objectStore(STORES.SYNC_JOURNAL).clear();
  tx.objectStore(STORES.DRIVE_CACHE).clear();
  await txComplete(tx);
}

export async function countJournalEntries(destinationKey?: string): Promise<number> {
  if (!destinationKey) {
    const db = await openDb();
    const tx = db.transaction(STORES.SYNC_JOURNAL, 'readonly');
    return txRequest<number>(tx.objectStore(STORES.SYNC_JOURNAL).count());
  }
  const entries = await getAllJournalEntries(destinationKey, { includeLegacy: true });
  return entries.length;
}

export async function clearAllDbStores(): Promise<void> {
  const db = await openDb();
  const storeNames = Object.values(STORES).filter((name) => db.objectStoreNames.contains(name));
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
