import { BudgetDatabase } from '../types/budget';
import { getTodayISO } from './format';
import {
  FolderRecordStore,
  FolderSyncState,
  PCLOUD_FILENAME,
  PCLOUD_PREVIOUS_FILENAME,
  folderRecordStore,
  hasDirectoryPermission,
  hashBytes,
  isFileSystemAccessSupported,
  withFolderLock,
} from './pcloudSync';
import {
  buildSampleDatabase,
  exportDatabaseToJson,
  persistDatabase,
  readStoredUpdatedAt,
  validateAndNormalizeDatabase,
} from './storage';

// ---------------------------------------------------------------------------
// Einstellung und Trennungs-Merker (localStorage, gilt für alle Tabs)
// ---------------------------------------------------------------------------

const ENABLED_KEY = 'vto_auto_backup_enabled';
const DETACHED_KEY = 'vto_backup_detached';

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // ignorieren
  }
}

export function isAutoBackupEnabled(): boolean {
  return readLocal(ENABLED_KEY) !== '0';
}

export function setAutoBackupEnabled(enabled: boolean): void {
  writeLocal(ENABLED_KEY, enabled ? '1' : '0');
}

/**
 * Hält fest, dass der lokale Bestand nicht mehr aus dem gesicherten Stand
 * hervorgeht (z. B. alter Tab, Zurücksetzen, Beispieldaten). Ab dann gilt die
 * Marke nicht mehr, bis der Nutzer entscheidet. Bewusst synchron, damit der
 * Merker vor dem lokalen Speichern feststeht.
 */
export function markLocalDataDetached(): void {
  if (!isFileSystemAccessSupported()) return;
  writeLocal(DETACHED_KEY, `${Date.now()}_${Math.random()}`);
}

/** Nimmt den Merker zurück, sofern er sich seit `token` nicht erneuert hat. */
function clearDetached(token: string | null): void {
  if (token !== null && readLocal(DETACHED_KEY) === token) {
    writeLocal(DETACHED_KEY, null);
  }
}

const LOCAL_STORE_LOCK = 'vto-local-store';

/**
 * Merkt sich, welchen gespeicherten Bestand dieser Tab kennt, und erkennt so,
 * wenn ein anderer Tab dazwischen gespeichert hat.
 */
export function createTabGuard() {
  let ownUpdatedAt: string | null = null;

  const isOtherTabNewer = async (): Promise<boolean> => {
    const stored = await readStoredUpdatedAt();
    return (
      stored !== undefined && ownUpdatedAt !== null && stored !== ownUpdatedAt
    );
  };

  const persist = async (db: BudgetDatabase): Promise<void> => {
    if (!isFileSystemAccessSupported()) {
      await persistDatabase(db);
      return;
    }
    const run = async () => {
      if (await isOtherTabNewer().catch(() => false)) markLocalDataDetached();
      const saved = await persistDatabase(db);
      ownUpdatedAt = saved.updatedAt;
    };
    if (navigator.locks) await navigator.locks.request(LOCAL_STORE_LOCK, run);
    else await run();
  };

  return {
    /** Bestand wurde geladen bzw. vollständig ersetzt. */
    adopt(updatedAt: string) {
      ownUpdatedAt = updatedAt;
    },
    isOtherTabNewer,
    persist,
    /** Ein noch nie gespeicherter Anfangsbestand wird einmalig abgelegt. */
    async persistIfMissing(db: BudgetDatabase): Promise<void> {
      if ((await readStoredUpdatedAt()) === undefined) await persist(db);
    },
  };
}

// ---------------------------------------------------------------------------
// Entscheidungslogik (rein, ohne Seiteneffekte)
// ---------------------------------------------------------------------------

export type ConflictReason =
  /** Datei stammt nicht (mehr) von diesem Browser. */
  | 'foreign'
  /** Datei ist unlesbar oder kein gültiges Backup. */
  | 'invalid'
  /** Leerer Bestand würde Buchungen ersetzen. */
  | 'empty'
  /** Ein anderer Tab hat inzwischen neuere Daten gespeichert. */
  | 'other-tab';

export type BackupFileFacts =
  | { kind: 'missing' }
  | { kind: 'invalid'; hash: string }
  | {
      kind: 'valid';
      hash: string;
      hasEntries: boolean;
      sameContent: boolean;
    };

export type BackupDecision =
  | { action: 'write' }
  /** Datei enthält bereits genau diesen Stand. */
  | { action: 'in-sync' }
  | { action: 'skip-sample' }
  | { action: 'ask'; reason: ConflictReason };

export function decideBackup(input: {
  automatic: boolean;
  file: BackupFileFacts;
  knownHashes: readonly string[];
  localHasEntries: boolean;
  localHasSampleData: boolean;
  otherTabIsNewer: boolean;
}): BackupDecision {
  const { file } = input;
  if (input.automatic && input.localHasSampleData) {
    return { action: 'skip-sample' };
  }
  if (input.otherTabIsNewer) return { action: 'ask', reason: 'other-tab' };
  if (file.kind === 'missing') return { action: 'write' };
  if (file.kind === 'invalid') return { action: 'ask', reason: 'invalid' };
  if (file.sameContent) return { action: 'in-sync' };
  if (!input.localHasEntries && file.hasEntries) {
    return { action: 'ask', reason: 'empty' };
  }
  if (!input.knownHashes.includes(file.hash)) {
    return { action: 'ask', reason: 'foreign' };
  }
  return { action: 'write' };
}

export function hasEntries(db: BudgetDatabase): boolean {
  return db.transactions.length > 0 || db.recurringItems.length > 0;
}

const SAMPLE_MIN_MATCHES = 3;

/**
 * Erkennt mitgelieferte Beispieldaten am Inhalt: mehrere Einträge, die den
 * Vorlagen entsprechen und im selben Augenblick angelegt wurden.
 */
export function containsSampleData(db: BudgetDatabase): boolean {
  const txKey = (t: BudgetDatabase['transactions'][number]) =>
    `t|${t.type}|${t.category}|${t.note}|${t.date.slice(8)}`;
  const recKey = (r: BudgetDatabase['recurringItems'][number]) =>
    `r|${r.type}|${r.title}|${r.note}|${r.amount}`;
  const sample = buildSampleDatabase();
  const templates = new Set([
    ...sample.transactions.map(txKey),
    ...sample.recurringItems.map(recKey),
  ]);
  const matches = new Map<string, number>();
  const check = (key: string, createdAt: string): boolean => {
    if (!templates.has(key)) return false;
    const count = (matches.get(createdAt) ?? 0) + 1;
    matches.set(createdAt, count);
    return count >= SAMPLE_MIN_MATCHES;
  };
  return (
    db.recurringItems.some((r) => check(recKey(r), r.createdAt)) ||
    db.transactions.some((t) => check(txKey(t), t.createdAt))
  );
}

function sameBudgetContent(a: BudgetDatabase, b: BudgetDatabase): boolean {
  const pick = (db: BudgetDatabase) => {
    const n = validateAndNormalizeDatabase(db);
    return (
      n &&
      JSON.stringify([
        n.profiles,
        n.categories,
        n.transactions,
        n.recurringItems,
      ])
    );
  };
  const left = pick(a);
  return left !== null && left === pick(b);
}

// ---------------------------------------------------------------------------
// Sicherung in den verknüpften Ordner
// ---------------------------------------------------------------------------

export interface FileSummary {
  updatedAt: string;
  transactions: number;
  recurringItems: number;
}

export interface BackupConflict {
  reason: ConflictReason;
  folderName: string;
  /** Fingerabdruck der vorgefundenen Datei; null = keine Datei vorhanden. */
  fileHash: string | null;
  /** null, wenn die Datei fehlt oder nicht lesbar ist. */
  file: FileSummary | null;
}

export type BackupResult =
  | {
      status: 'saved';
      folderName: string;
      fileName: string;
      at: string;
      automatic: boolean;
    }
  | { status: 'conflict'; conflict: BackupConflict }
  | { status: 'sample-data' }
  | { status: 'permission-denied' }
  | { status: 'no-folder' }
  | { status: 'error'; message: string };

export type AutoBackupStatus =
  /** Kein Ordner verknüpft oder ausgeschaltet. */
  | { kind: 'off' }
  | { kind: 'pending' }
  | { kind: 'saved'; at: string; automatic: boolean }
  | { kind: 'permission' }
  | { kind: 'sample-data' }
  | { kind: 'conflict'; conflict: BackupConflict }
  | { kind: 'error'; message: string };

export function statusFromResult(result: BackupResult): AutoBackupStatus {
  switch (result.status) {
    case 'saved':
      return { kind: 'saved', at: result.at, automatic: result.automatic };
    case 'conflict':
      return { kind: 'conflict', conflict: result.conflict };
    case 'sample-data':
      return { kind: 'sample-data' };
    case 'permission-denied':
      return { kind: 'permission' };
    case 'no-folder':
      return { kind: 'off' };
    case 'error':
      return { kind: 'error', message: result.message };
  }
}

interface FileSnapshot {
  facts: BackupFileFacts;
  bytes: ArrayBuffer | null;
  summary: FileSummary | null;
}

function isNotFound(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError';
}

async function readBytes(
  dir: FileSystemDirectoryHandle,
  name: string
): Promise<ArrayBuffer | null> {
  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await dir.getFileHandle(name, { create: false });
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  return await (await fileHandle.getFile()).arrayBuffer();
}

async function readSnapshot(
  dir: FileSystemDirectoryHandle,
  db: BudgetDatabase
): Promise<FileSnapshot> {
  const bytes = await readBytes(dir, PCLOUD_FILENAME);
  if (!bytes) {
    return { facts: { kind: 'missing' }, bytes: null, summary: null };
  }
  const hash = await hashBytes(bytes);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    // unlesbar → ungültig
  }
  const fileDb = validateAndNormalizeDatabase(parsed);
  if (!fileDb) {
    return { facts: { kind: 'invalid', hash }, bytes, summary: null };
  }
  // Rohe Anzahl: auch Einträge zählen, die diese App-Version nicht versteht
  const raw = parsed as { transactions: unknown[]; recurringItems: unknown[] };
  const complete =
    raw.transactions.length === fileDb.transactions.length &&
    raw.recurringItems.length === fileDb.recurringItems.length;
  return {
    facts: {
      kind: 'valid',
      hash,
      hasEntries: raw.transactions.length + raw.recurringItems.length > 0,
      sameContent: complete && sameBudgetContent(fileDb, db),
    },
    bytes,
    summary: {
      updatedAt: fileDb.updatedAt,
      transactions: raw.transactions.length,
      recurringItems: raw.recurringItems.length,
    },
  };
}

function snapshotHash(snapshot: FileSnapshot): string | null {
  return snapshot.facts.kind === 'missing' ? null : snapshot.facts.hash;
}

async function writeBytes(
  dir: FileSystemDirectoryHandle,
  name: string,
  data: BufferSource
): Promise<void> {
  const fileHandle = await dir.getFileHandle(name, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(data as FileSystemWriteChunkType);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => undefined);
    throw err;
  }
}

/** Entfernt eine soeben selbst angelegte, leer gebliebene Datei wieder. */
async function removeIfEmpty(dir: FileSystemDirectoryHandle): Promise<void> {
  try {
    const bytes = await readBytes(dir, PCLOUD_FILENAME);
    if (bytes?.byteLength === 0) await dir.removeEntry(PCLOUD_FILENAME);
  } catch {
    // bleibt liegen und wird als „nicht lesbar“ gemeldet
  }
}

const DOM_ERROR_MESSAGES: Record<string, string> = {
  NotFoundError: 'Der verknüpfte Ordner ist gerade nicht erreichbar.',
  NotAllowedError: 'Der Zugriff auf den verknüpften Ordner ist nicht erlaubt.',
  NoModificationAllowedError: 'Die Datei ist gerade gesperrt.',
  NotReadableError: 'Die Datei ist gerade nicht lesbar.',
  QuotaExceededError: 'Es ist nicht genug Speicherplatz frei.',
};

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof DOMException && DOM_ERROR_MESSAGES[err.name]) {
    return DOM_ERROR_MESSAGES[err.name];
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

export interface BackupRequest {
  /** Ordner, mit dem dieser Tab arbeitet. */
  handle: FileSystemDirectoryHandle;
  db: BudgetDatabase;
  automatic: boolean;
  /**
   * Bewusstes Überschreiben: Fingerabdruck der Datei, die der Nutzer in der
   * Rückfrage gesehen hat (null = es gab keine Datei).
   */
  overwrite?: { fileHash: string | null };
  /** true, wenn ein anderer Tab inzwischen Daten gespeichert hat. */
  isOtherTabNewer: () => Promise<boolean>;
  store?: FolderRecordStore;
  today?: () => string;
}

/**
 * Sichert den Stand in den verknüpften Ordner. Fragt selbst nie nach einer
 * Berechtigung und überschreibt nur, was decideBackup erlaubt oder der Nutzer
 * bestätigt hat.
 */
export function backupToFolder(request: BackupRequest): Promise<BackupResult> {
  return withFolderLock(() => runBackup(request)).catch(
    (err: unknown): BackupResult => ({
      status: 'error',
      message: errorMessage(
        err,
        'Die Datei konnte im verknüpften Ordner nicht geschrieben werden.'
      ),
    })
  );
}

async function runBackup(request: BackupRequest): Promise<BackupResult> {
  const { handle, db, automatic, overwrite } = request;
  const store = request.store ?? folderRecordStore;
  const today = (request.today ?? getTodayISO)();

  // Marke und Ordner immer frisch lesen: andere Tabs können sie geändert haben
  const detachedToken = readLocal(DETACHED_KEY);
  const record = await store.load();
  if (!record) return { status: 'no-folder' };
  const { state } = record;
  const sameFolder = await record.handle.isSameEntry(handle);

  if (!(await hasDirectoryPermission(handle, 'readwrite'))) {
    return { status: 'permission-denied' };
  }
  if (!sameFolder) {
    return {
      status: 'error',
      message:
        'In einem anderen Tab wurde ein anderer Ordner verknüpft. Bitte die Seite neu laden.',
    };
  }

  const askUser = (
    reason: ConflictReason,
    snapshot: FileSnapshot
  ): BackupResult => ({
    status: 'conflict',
    conflict: {
      reason,
      folderName: handle.name,
      fileHash: snapshotHash(snapshot),
      file: snapshot.summary,
    },
  });
  const finish = async (hash: string, previousDay: string | null) => {
    const at = new Date().toISOString();
    const next: FolderSyncState = {
      known: [hash],
      previousDay,
      lastSavedAt: at,
      lastSavedAutomatically: automatic,
    };
    await store.saveState(next);
    clearDetached(detachedToken);
    return {
      status: 'saved',
      folderName: handle.name,
      fileName: PCLOUD_FILENAME,
      at,
      automatic,
    } satisfies BackupResult;
  };

  const snapshot = await readSnapshot(handle, db);
  const fileHash = snapshotHash(snapshot);

  if (overwrite) {
    // Bestätigt wurde genau die angezeigte Datei, keine inzwischen neuere
    if (overwrite.fileHash !== fileHash) return askUser('foreign', snapshot);
  } else {
    const decision = decideBackup({
      automatic,
      file: snapshot.facts,
      knownHashes: detachedToken === null ? state.known : [],
      localHasEntries: hasEntries(db),
      localHasSampleData: containsSampleData(db),
      otherTabIsNewer: await request.isOtherTabNewer(),
    });
    if (decision.action === 'skip-sample') return { status: 'sample-data' };
    if (decision.action === 'ask') return askUser(decision.reason, snapshot);
    if (decision.action === 'in-sync' && fileHash) {
      const alreadyNoted =
        detachedToken === null &&
        state.known.includes(fileHash) &&
        state.lastSavedAt !== null;
      if (automatic && alreadyNoted) {
        return {
          status: 'saved',
          folderName: handle.name,
          fileName: PCLOUD_FILENAME,
          at: state.lastSavedAt as string,
          automatic: state.lastSavedAutomatically,
        };
      }
      return await finish(fileHash, state.previousDay);
    }
  }

  // Vorversion: einmal pro Tag und vor jedem bewussten Überschreiben
  let previousDay = state.previousDay;
  if (snapshot.bytes && (overwrite || previousDay !== today)) {
    try {
      await writeBytes(handle, PCLOUD_PREVIOUS_FILENAME, snapshot.bytes);
      const copy = await readBytes(handle, PCLOUD_PREVIOUS_FILENAME);
      if (!copy || (await hashBytes(copy)) !== fileHash) {
        throw new Error('Kopie stimmt nicht überein.');
      }
    } catch (err) {
      return {
        status: 'error',
        message: `Die Vorversion konnte nicht angelegt werden, deshalb wurde nichts überschrieben. ${errorMessage(err, '')}`.trim(),
      };
    }
    previousDay = today;
  }

  // Den neuen Fingerabdruck vorab merken: endet der Tab mitten im Vorgang,
  // wird die eigene Datei trotzdem wiedererkannt.
  const data = new TextEncoder().encode(exportDatabaseToJson(db));
  const nextHash = await hashBytes(data);
  await store.saveState({
    ...state,
    known: [...state.known.filter((h) => h === fileHash), nextHash],
    previousDay,
  });

  // Unmittelbar vor dem Schreiben: hat ein Sync-Dienst die Datei ersetzt?
  const latest = await readSnapshot(handle, db);
  if (snapshotHash(latest) !== fileHash) return askUser('foreign', latest);

  try {
    await writeBytes(handle, PCLOUD_FILENAME, data);
  } catch (err) {
    if (fileHash === null) await removeIfEmpty(handle);
    throw err;
  }
  return await finish(nextHash, previousDay);
}

const MAX_KNOWN_HASHES = 5;

/**
 * Nach dem Laden einer Datei: Ihr Inhalt gilt ab jetzt als bekannt, der lokale
 * Bestand geht aus ihr hervor.
 */
export async function noteLoadedFile(
  fileHash: string,
  store: FolderRecordStore = folderRecordStore
): Promise<void> {
  await withFolderLock(async () => {
    const token = readLocal(DETACHED_KEY);
    const record = await store.load();
    if (!record) return;
    const earlier = token === null ? record.state.known : [];
    await store.saveState({
      ...record.state,
      known: [fileHash, ...earlier.filter((h) => h !== fileHash)].slice(
        0,
        MAX_KNOWN_HASHES
      ),
    });
    clearDetached(token);
  });
}
