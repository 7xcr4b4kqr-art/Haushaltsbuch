import { BudgetDatabase } from '../types/budget';
import { getTodayISO } from './format';
import {
  exportDatabaseToJson,
  validateAndNormalizeDatabase,
} from './storage';

export const PCLOUD_FILENAME = 'vto-haushaltsuebersicht.json';
/** Vorversion der Sicherungsdatei (einmal pro Tag und vor bewusstem Überschreiben). */
export const PCLOUD_PREVIOUS_FILENAME = 'vto-haushaltsuebersicht-vorher.json';

const IDB_NAME = 'vto_pcloud_fs_db';
const IDB_STORE = 'handles';
const IDB_KEY = 'pcloud_directory';
const IDB_KEY_SYNC = 'pcloud_sync_state';

/** Alles, was die Datei oder die Marke verändert, läuft tabübergreifend nacheinander. */
const FOLDER_LOCK = 'vto-folder-backup';

type PermissionStateValue = 'granted' | 'denied' | 'prompt';

interface DirectoryHandleWithPermission extends FileSystemDirectoryHandle {
  queryPermission?: (descriptor: {
    mode: 'read' | 'readwrite';
  }) => Promise<PermissionStateValue>;
  requestPermission?: (descriptor: {
    mode: 'read' | 'readwrite';
  }) => Promise<PermissionStateValue>;
}

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
    startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
  }) => Promise<FileSystemDirectoryHandle>;
}

export function isFileSystemAccessSupported(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as DirectoryPickerWindow;
  return typeof win.showDirectoryPicker === 'function';
}

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB nicht verfügbar.'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB-Fehler.'));
  });
}

/** Führt fn exklusiv über alle offenen Tabs hinweg aus (Web Locks). */
export async function withFolderLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return (await navigator.locks.request(FOLDER_LOCK, fn)) as T;
  }
  return await fn();
}

/** Lokaler Merkzettel zum verknüpften Ordner (nicht Teil der Sicherungsdatei). */
export interface FolderSyncState {
  /**
   * Marke: Fingerabdrücke der Dateiinhalte, die dieser Browser zuletzt selbst
   * geschrieben oder geladen hat. Nur eine solche Datei darf ersetzt werden.
   */
  known: string[];
  /** Tag (YYYY-MM-DD), an dem zuletzt eine Vorversion angelegt wurde. */
  previousDay: string | null;
  lastSavedAt: string | null;
  lastSavedAutomatically: boolean;
}

export const EMPTY_SYNC_STATE: FolderSyncState = {
  known: [],
  previousDay: null,
  lastSavedAt: null,
  lastSavedAutomatically: false,
};

export interface FolderRecord {
  handle: FileSystemDirectoryHandle;
  state: FolderSyncState;
}

export interface FolderRecordStore {
  load(): Promise<FolderRecord | null>;
  saveState(state: FolderSyncState): Promise<void>;
}

async function readFolderRecord(): Promise<FolderRecord | null> {
  const db = await openHandleDb();
  try {
    return await new Promise<FolderRecord | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const handleReq = store.get(IDB_KEY);
      const stateReq = store.get(IDB_KEY_SYNC);
      tx.oncomplete = () => {
        const handle = handleReq.result as FileSystemDirectoryHandle | undefined;
        const state = stateReq.result as Partial<FolderSyncState> | undefined;
        resolve(
          handle ? { handle, state: { ...EMPTY_SYNC_STATE, ...state } } : null
        );
      };
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB-Fehler.'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB-Fehler.'));
    });
  } finally {
    db.close();
  }
}

async function updateHandleStore(
  change: (store: IDBObjectStore) => void
): Promise<void> {
  const db = await openHandleDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Speicherfehler.'));
      tx.onabort = () => reject(tx.error ?? new Error('Speicherfehler.'));
      change(tx.objectStore(IDB_STORE));
    });
  } finally {
    db.close();
  }
}

export const folderRecordStore: FolderRecordStore = {
  load: readFolderRecord,
  saveState: (state) =>
    updateHandleStore((store) => {
      store.put(state, IDB_KEY_SYNC);
    }),
};

export async function getStoredDirectoryHandle(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return (await readFolderRecord())?.handle ?? null;
  } catch {
    return null;
  }
}

/** Merkt sich den Ordner; bei einem anderen Ordner verfällt die bisherige Marke. */
async function storeDirectoryHandle(
  handle: FileSystemDirectoryHandle
): Promise<void> {
  await withFolderLock(async () => {
    const previous = await readFolderRecord().catch(() => null);
    const sameFolder = previous
      ? await previous.handle.isSameEntry(handle).catch(() => false)
      : false;
    await updateHandleStore((store) => {
      store.put(handle, IDB_KEY);
      if (!sameFolder) store.delete(IDB_KEY_SYNC);
    });
  });
}

export async function clearStoredDirectoryHandle(): Promise<void> {
  try {
    await withFolderLock(() =>
      updateHandleStore((store) => {
        store.delete(IDB_KEY);
        store.delete(IDB_KEY_SYNC);
      })
    );
  } catch {
    // Ignore cleanup errors
  }
}

/** Fingerabdruck (SHA-256) eines Dateiinhalts. */
export async function hashBytes(bytes: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

/**
 * Fingerabdruck einer manuell gewählten Datei – nur dort, wo es verknüpfte
 * Ordner gibt; sonst undefined.
 */
export async function fingerprintFile(file: Blob): Promise<string | undefined> {
  if (!isFileSystemAccessSupported()) return undefined;
  try {
    return await hashBytes(await file.arrayBuffer());
  } catch {
    return undefined;
  }
}

/** Prüft die Berechtigung, ohne je nachzufragen (für automatische Abläufe). */
export async function hasDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  mode: 'read' | 'readwrite'
): Promise<boolean> {
  const ext = handle as DirectoryHandleWithPermission;
  if (typeof ext.queryPermission !== 'function') return true;
  return (await ext.queryPermission({ mode })) === 'granted';
}

/** Darf nur nach einem Klick aufgerufen werden: fragt bei Bedarf nach. */
export async function verifyDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  mode: 'read' | 'readwrite'
): Promise<boolean> {
  const ext = handle as DirectoryHandleWithPermission;
  if (typeof ext.queryPermission === 'function') {
    const current = await ext.queryPermission({ mode });
    if (current === 'granted') return true;
  }
  if (typeof ext.requestPermission === 'function') {
    const requested = await ext.requestPermission({ mode });
    return requested === 'granted';
  }
  return true;
}

export type ConnectFolderResult =
  | { status: 'connected'; handle: FileSystemDirectoryHandle }
  | { status: 'cancelled' }
  | { status: 'unsupported'; reason: string };

export async function connectPcloudDirectory(): Promise<ConnectFolderResult> {
  const win = window as DirectoryPickerWindow;
  if (typeof win.showDirectoryPicker !== 'function') {
    return {
      status: 'unsupported',
      reason:
        'Dieser Browser unterstützt die direkte Ordner-Verknüpfung nicht (z. B. Safari/iPad). Nutzen Sie stattdessen den klassischen Datei-Export/Import.',
    };
  }

  try {
    const handle = await win.showDirectoryPicker({
      id: 'vto_pcloud_dir',
      mode: 'readwrite',
      startIn: 'documents',
    });
    await storeDirectoryHandle(handle);
    return { status: 'connected', handle };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { status: 'cancelled' };
    }
    if (err instanceof DOMException && err.name === 'SecurityError') {
      return {
        status: 'unsupported',
        reason:
          'Die direkte Ordner-Auswahl ist in dieser eingebetteten Ansicht blockiert. Öffnen Sie die App in einem eigenen Browser-Tab oder nutzen Sie den klassischen JSON-Download.',
      };
    }
    return {
      status: 'unsupported',
      reason:
        'Der Ordner konnte nicht direkt verknüpft werden. Nutzen Sie alternativ den JSON-Download.',
    };
  }
}

export type DirectSaveResult =
  | { status: 'saved'; folderName: string; fileName: string }
  | { status: 'no-folder' }
  | { status: 'permission-denied' }
  /** Schutzregel greift: die App zeigt eine Rückfrage. */
  | { status: 'conflict' }
  | { status: 'error'; message: string };

export type DirectLoadResult =
  | {
      status: 'loaded';
      db: BudgetDatabase;
      folderName: string;
      fileName: string;
      /** Fingerabdruck des gelesenen Dateiinhalts. */
      fileHash: string;
    }
  | { status: 'not-found'; folderName: string }
  | { status: 'permission-denied' }
  | { status: 'invalid' }
  | { status: 'error'; message: string };

export async function loadDatabaseFromDirectory(
  handle: FileSystemDirectoryHandle
): Promise<DirectLoadResult> {
  try {
    const granted = await verifyDirectoryPermission(handle, 'read');
    if (!granted) {
      return { status: 'permission-denied' };
    }

    let fileHandle: FileSystemFileHandle;
    try {
      fileHandle = await handle.getFileHandle(PCLOUD_FILENAME, { create: false });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotFoundError') {
        return { status: 'not-found', folderName: handle.name };
      }
      throw err;
    }

    const file = await fileHandle.getFile();
    const bytes = await file.arrayBuffer();
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text) as unknown;
    const validated = validateAndNormalizeDatabase(parsed);
    if (!validated) {
      return { status: 'invalid' };
    }

    return {
      status: 'loaded',
      db: validated,
      folderName: handle.name,
      fileName: PCLOUD_FILENAME,
      fileHash: await hashBytes(bytes),
    };
  } catch (err) {
    return {
      status: 'error',
      message:
        err instanceof Error
          ? err.message
          : 'Die Datei konnte aus dem verknüpften Ordner nicht gelesen werden.',
    };
  }
}

export function triggerClassicJsonDownload(db: BudgetDatabase): void {
  const json = exportDatabaseToJson(db);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `vto-haushaltsuebersicht-${getTodayISO()}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
