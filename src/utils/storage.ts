import {
  BudgetDatabase,
  RecurringItem,
  Transaction,
  UserProfile,
} from '../types/budget';
import { computeAnnualOverview, computeMonthlySummary } from './calculations';
import {
  CURRENT_CATEGORY_SEED,
  PROTECTED_CATEGORY,
  SEED_1_EXPENSE_CATEGORIES,
  appendCategories,
  normalizeCategoryList,
  readCategorySeed,
} from './categories';
import { createId, getCurrentYearMonth, toYearMonth } from './format';
import {
  IDB_KEY_AVATARS,
  IDB_KEY_BUDGET,
  idbGet,
  idbRemove,
  idbSelfTest,
  idbSet,
} from './idbStorage';

export const STORAGE_KEY = 'vto_budget_v1';
export const AVATARS_STORAGE_KEY = 'vto_profile_avatars_v1';

export const DEFAULT_PROFILES: ReadonlyArray<UserProfile> = [
  { id: 'profil_1', name: 'Profil 1' },
  { id: 'profil_2', name: 'Profil 2' },
];

export const DEFAULT_CATEGORIES = {
  expense: [
    'Essen/Trinken',
    'Urlaub',
    'Freizeit',
    'Lebensmittel',
    'Wohnen & Miete',
    'Strom & Internet',
    'Mobilität',
    'Versicherungen',
    'Abonnements',
    'Gesundheit',
    'Kleidung',
    'Geschenke',
    'Arbeit',
    'Drogerie',
    'Friseur',
    'Katze',
    'Garten',
    PROTECTED_CATEGORY,
  ],
  income: [
    'Einnahmen',
    'Erstattungen',
    'Dividenden',
    'Aktiengewinne',
    PROTECTED_CATEGORY,
  ],
};

/**
 * Umbenennung aus einer frühen App-Version. Gilt nur für Bestände ohne
 * categorySeed; danach ist „Restaurant“ eine Kategorie wie jede andere.
 */
const LEGACY_RENAMED_CATEGORY = { from: 'Restaurant', to: 'Essen/Trinken' };

function normalizeEntryCategory(name: string, isLegacy: boolean): string {
  const trimmed = name.trim();
  if (isLegacy && trimmed === LEGACY_RENAMED_CATEGORY.from) {
    return LEGACY_RENAMED_CATEGORY.to;
  }
  return trimmed || PROTECTED_CATEGORY;
}

function readCategoryList(
  raw: unknown,
  defaults: readonly string[],
  isLegacy: boolean
): string[] {
  if (!Array.isArray(raw) || (isLegacy && raw.length === 0)) {
    return [...defaults];
  }
  return normalizeCategoryList(
    raw.map((c: unknown) =>
      typeof c === 'string' && c.trim() ? normalizeEntryCategory(c, isLegacy) : c
    )
  );
}

/** Income categories offered in forms. */
export function getIncomeCategories(categories: {
  income?: readonly string[];
}): string[] {
  return categories.income && categories.income.length > 0
    ? [...categories.income]
    : [PROTECTED_CATEGORY];
}

export function createInitialDatabase(): BudgetDatabase {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    profiles: DEFAULT_PROFILES.map((p) => ({ ...p })),
    categories: {
      expense: [...DEFAULT_CATEGORIES.expense],
      income: [...DEFAULT_CATEGORIES.income],
    },
    transactions: [],
    recurringItems: [],
    categorySeed: CURRENT_CATEGORY_SEED,
  };
}

function migrateLegacyProfileId(id: string): string {
  if (id === 'gregor') return 'profil_1';
  if (id === 'partnerin') return 'profil_2';
  return id;
}

function isValidAvatarDataUrl(val: unknown): val is string {
  return (
    typeof val === 'string' &&
    val.startsWith('data:image/') &&
    val.length < 250_000
  );
}

function normalizeAvatarMap(parsed: unknown): Record<string, string> {
  if (!parsed || typeof parsed !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const mappedId = migrateLegacyProfileId(key);
    if (mappedId && isValidAvatarDataUrl(value)) {
      out[mappedId] = value;
    }
  }
  return out;
}

function hasLocalStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage !== null;
  } catch {
    return false;
  }
}

function readLocalStorage(key: string): string | null {
  try {
    return hasLocalStorage() ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

export function loadLocalAvatars(): Record<string, string> {
  try {
    const raw = readLocalStorage(AVATARS_STORAGE_KEY);
    if (!raw) return {};
    return normalizeAvatarMap(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
}

function buildAvatarMap(profiles: UserProfile[]): Record<string, string> {
  const next: Record<string, string> = {};
  for (const p of profiles) {
    if (p.id.trim() && isValidAvatarDataUrl(p.avatarUrl)) {
      next[p.id] = p.avatarUrl;
    }
  }
  return next;
}

export function mergeLocalAvatars(
  profiles: UserProfile[],
  avatars: Record<string, string> = loadLocalAvatars()
): UserProfile[] {
  return profiles.map((p) => {
    const resolvedAvatar = isValidAvatarDataUrl(p.avatarUrl)
      ? p.avatarUrl
      : avatars[p.id];
    return {
      id: p.id,
      name: p.name,
      ...(resolvedAvatar ? { avatarUrl: resolvedAvatar } : {}),
    };
  });
}

function normalizeProfilesForPersistence(profiles: UserProfile[]): UserProfile[] {
  return profiles.map((p) => ({
    id: p.id,
    name: p.name,
    ...(isValidAvatarDataUrl(p.avatarUrl) ? { avatarUrl: p.avatarUrl } : {}),
  }));
}

/**
 * Setzt den Zeitstempel und normalisiert die Profile, so wie es früher
 * beim Speichern passierte – ohne selbst etwas zu schreiben.
 */
export function prepareDatabaseForSave(db: BudgetDatabase): BudgetDatabase {
  return {
    ...db,
    profiles: normalizeProfilesForPersistence(db.profiles),
    updatedAt: new Date().toISOString(),
  };
}

function withAvatars(
  base: BudgetDatabase,
  avatars: Record<string, string>
): BudgetDatabase {
  return { ...base, profiles: mergeLocalAvatars(base.profiles, avatars) };
}

/** Lädt den Bestand synchron aus localStorage (Fallback-Backend). */
export function loadDatabase(): BudgetDatabase {
  const localAvatars = loadLocalAvatars();
  try {
    const raw = readLocalStorage(STORAGE_KEY);
    if (!raw) return withAvatars(createInitialDatabase(), localAvatars);
    const validated = validateAndNormalizeDatabase(JSON.parse(raw) as unknown);
    return withAvatars(validated ?? createInitialDatabase(), localAvatars);
  } catch {
    return withAvatars(createInitialDatabase(), localAvatars);
  }
}

// ---------------------------------------------------------------------------
// Persistenz-Backend (IndexedDB bevorzugt, localStorage als Fallback)
// ---------------------------------------------------------------------------

export type StorageBackend = 'indexeddb' | 'localstorage';

let activeBackend: StorageBackend = 'localstorage';

export function getActiveStorageBackend(): StorageBackend {
  return activeBackend;
}

export interface StorageInitResult {
  db: BudgetDatabase;
  backend: StorageBackend;
  /** true, wenn alte localStorage-Daten in diesem Start nach IndexedDB übernommen wurden. */
  migrated: boolean;
  /**
   * true, wenn beim Laden einmalig Standard-Kategorien ergänzt wurden und der
   * Bestand deshalb zurückgeschrieben werden muss.
   */
  needsSave: boolean;
}

function needsCategorySeed(raw: unknown): boolean {
  return (
    readCategorySeed(raw) < CURRENT_CATEGORY_SEED &&
    validateAndNormalizeDatabase(raw) !== null
  );
}

function sameStoredValue(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function sameCounts(a: BudgetDatabase | null, b: BudgetDatabase | null): boolean {
  return (
    !!a &&
    !!b &&
    a.profiles.length === b.profiles.length &&
    a.transactions.length === b.transactions.length &&
    a.recurringItems.length === b.recurringItems.length
  );
}

/**
 * Lädt aus IndexedDB und übernimmt bei Bedarf alte localStorage-Daten.
 * Wirft, wenn IndexedDB nicht zuverlässig nutzbar ist bzw. die Migration
 * nicht verifiziert werden konnte – dann bleibt localStorage unangetastet.
 */
async function loadFromIndexedDb(): Promise<StorageInitResult> {
  let storedBudget = await idbGet<unknown>(IDB_KEY_BUDGET);
  let storedAvatars = await idbGet<unknown>(IDB_KEY_AVATARS);
  const lsBudgetRaw = readLocalStorage(STORAGE_KEY);
  const lsAvatarsRaw = readLocalStorage(AVATARS_STORAGE_KEY);

  const writtenKeys: string[] = [];
  const lsKeysToRemove: string[] = [];

  try {
    if (storedBudget === undefined && lsBudgetRaw) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(lsBudgetRaw) as unknown;
      } catch {
        parsed = null; // unlesbar: nicht migrieren, nichts löschen
      }
      const source = validateAndNormalizeDatabase(parsed);
      if (source) {
        await idbSet(IDB_KEY_BUDGET, parsed);
        writtenKeys.push(IDB_KEY_BUDGET);
        const back = await idbGet<unknown>(IDB_KEY_BUDGET);
        if (
          !sameStoredValue(parsed, back) ||
          !sameCounts(source, validateAndNormalizeDatabase(back))
        ) {
          throw new Error('Migration: Rücklesen der Buchungen stimmt nicht überein.');
        }
        storedBudget = back;
        lsKeysToRemove.push(STORAGE_KEY);
      }
    }

    if (storedAvatars === undefined && lsAvatarsRaw) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(lsAvatarsRaw) as unknown;
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object') {
        await idbSet(IDB_KEY_AVATARS, parsed);
        writtenKeys.push(IDB_KEY_AVATARS);
        const back = await idbGet<unknown>(IDB_KEY_AVATARS);
        if (!sameStoredValue(parsed, back)) {
          throw new Error('Migration: Rücklesen der Profilbilder stimmt nicht überein.');
        }
        storedAvatars = back;
        lsKeysToRemove.push(AVATARS_STORAGE_KEY);
      }
    }
  } catch (err) {
    // Halb migrierte Einträge zurücknehmen, damit beim nächsten Start
    // wieder localStorage maßgeblich ist.
    for (const key of writtenKeys) {
      await idbRemove(key).catch(() => undefined);
    }
    throw err;
  }

  // Erst nach erfolgreicher Verifikation die alten Einträge entfernen.
  for (const key of lsKeysToRemove) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Bleibt liegen; IndexedDB ist trotzdem maßgeblich.
    }
  }

  const base =
    storedBudget === undefined
      ? createInitialDatabase()
      : validateAndNormalizeDatabase(storedBudget) ?? createInitialDatabase();
  return {
    db: withAvatars(base, normalizeAvatarMap(storedAvatars)),
    backend: 'indexeddb',
    migrated: lsKeysToRemove.length > 0,
    needsSave: needsCategorySeed(storedBudget),
  };
}

/**
 * Wählt beim Start das Backend und lädt den Bestand. Wirft nie: im
 * Zweifel wird wie bisher localStorage verwendet.
 */
export async function initStorage(): Promise<StorageInitResult> {
  try {
    if (await idbSelfTest()) {
      const result = await loadFromIndexedDb();
      activeBackend = 'indexeddb';
      return result;
    }
  } catch {
    // IndexedDB unbrauchbar oder Migration nicht verifiziert → Fallback
  }
  activeBackend = 'localstorage';
  let needsSave = false;
  try {
    needsSave = needsCategorySeed(
      JSON.parse(readLocalStorage(STORAGE_KEY) ?? 'null') as unknown
    );
  } catch {
    // unlesbar: nichts überschreiben
  }
  return {
    db: loadDatabase(),
    backend: 'localstorage',
    migrated: false,
    needsSave,
  };
}

async function writeToActiveBackend(payload: BudgetDatabase): Promise<void> {
  const avatars = buildAvatarMap(payload.profiles);
  if (activeBackend === 'indexeddb') {
    await idbSet(IDB_KEY_BUDGET, payload);
    await idbSet(IDB_KEY_AVATARS, avatars);
    return;
  }
  // Wirft bei vollem Speicher/privatem Modus; alter Stand bleibt dann erhalten.
  localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  localStorage.setItem(AVATARS_STORAGE_KEY, JSON.stringify(avatars));
}

async function readBudgetFromActiveBackend(): Promise<unknown> {
  if (activeBackend === 'indexeddb') {
    return await idbGet<unknown>(IDB_KEY_BUDGET);
  }
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw ? (JSON.parse(raw) as unknown) : undefined;
}

/** Zeitstempel des aktuell gespeicherten Bestands; undefined, wenn keiner vorliegt. */
export async function readStoredUpdatedAt(): Promise<string | undefined> {
  const raw = await readBudgetFromActiveBackend();
  const updatedAt = (raw as { updatedAt?: unknown } | null | undefined)?.updatedAt;
  return typeof updatedAt === 'string' ? updatedAt : undefined;
}

/**
 * Schreibt den Stand ins aktive Backend (ohne neuen Zeitstempel).
 * Wirft bei Fehlschlag.
 */
export async function persistDatabase(db: BudgetDatabase): Promise<BudgetDatabase> {
  const payload: BudgetDatabase = {
    ...db,
    profiles: normalizeProfilesForPersistence(db.profiles),
  };
  await writeToActiveBackend(payload);
  return payload;
}

/**
 * Schreibt einen neuen Gesamtbestand (z. B. Import) ins aktive Backend und
 * prüft per Rücklesen, dass er vollständig angekommen ist. Bei
 * persisted=false soll der App-State NICHT ersetzt werden.
 */
export async function saveDatabaseVerified(db: BudgetDatabase): Promise<{
  db: BudgetDatabase;
  persisted: boolean;
}> {
  const payload = prepareDatabaseForSave(db);
  try {
    await writeToActiveBackend(payload);
    const back = validateAndNormalizeDatabase(await readBudgetFromActiveBackend());
    const persisted =
      sameCounts(payload, back) && back?.updatedAt === payload.updatedAt;
    return { db: payload, persisted };
  } catch {
    return { db: payload, persisted: false };
  }
}

let persistRequested = false;

/** Bittet den Browser einmalig, den Speicher nicht automatisch zu räumen. */
export function requestPersistentStorage(): void {
  if (persistRequested) return;
  persistRequested = true;
  try {
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const result = nav?.storage?.persist?.();
    if (result && typeof result.catch === 'function') {
      result.catch(() => undefined);
    }
  } catch {
    // ignorieren
  }
}

export interface PersistScheduler {
  /** Autosave erst nach abgeschlossenem Laden freigeben. */
  enable(): void;
  isEnabled(): boolean;
  /** Entprellt speichern (letzter Stand gewinnt). */
  schedule(db: BudgetDatabase): void;
  /** Ausstehenden Stand sofort speichern; wartet auf alle laufenden Writes. */
  flush(): Promise<void>;
  /** Ausstehenden (noch nicht begonnenen) Stand verwerfen. */
  discardPending(): void;
  /** Exklusive Aktion in der Schreib-Warteschlange (nach ausstehenden Writes). */
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export function createPersistScheduler(options: {
  delayMs?: number;
  write?: (db: BudgetDatabase) => Promise<unknown>;
  onSuccess?: () => void;
  onError?: (err: unknown) => void;
} = {}): PersistScheduler {
  const delayMs = options.delayMs ?? 400;
  const write = options.write ?? persistDatabase;
  let enabled = false;
  let pending: BudgetDatabase | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = (): Promise<void> => {
    clearTimer();
    if (!enabled || !pending) return chain;
    const snapshot = pending;
    pending = null;
    chain = chain
      .then(() => write(snapshot))
      .then(
        () => options.onSuccess?.(),
        (err: unknown) => options.onError?.(err)
      );
    return chain;
  };

  return {
    enable() {
      enabled = true;
    },
    isEnabled() {
      return enabled;
    },
    schedule(db) {
      if (!enabled) return;
      pending = db;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, delayMs);
    },
    flush,
    discardPending() {
      clearTimer();
      pending = null;
    },
    runExclusive<T>(fn: () => Promise<T>): Promise<T> {
      void flush();
      const result = chain.then(fn);
      chain = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
  };
}

export function validateAndNormalizeDatabase(
  input: unknown
): BudgetDatabase | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;

  if (!Array.isArray(obj.profiles) || obj.profiles.length < 1) return null;
  if (!Array.isArray(obj.transactions) || !Array.isArray(obj.recurringItems)) {
    return null;
  }

  const categorySeed = readCategorySeed(obj);
  const isLegacy = categorySeed < 1;

  // Parse custom profile IDs, names, and avatar images dynamically
  const profiles: UserProfile[] = [];
  const seenProfileIds = new Set<string>();
  for (const rawProf of obj.profiles) {
    if (!rawProf || typeof rawProf !== 'object') continue;
    const p = rawProf as Record<string, unknown>;
    if (typeof p.id !== 'string' || !p.id.trim()) continue;
    const mappedId = migrateLegacyProfileId(p.id.trim());
    if (seenProfileIds.has(mappedId)) continue;
    seenProfileIds.add(mappedId);
    const fallbackName = `Profil ${profiles.length + 1}`;
    const rawName = typeof p.name === 'string' ? p.name.trim() : '';
    profiles.push({
      id: mappedId,
      name: rawName || fallbackName,
      ...(isValidAvatarDataUrl(p.avatarUrl) ? { avatarUrl: p.avatarUrl } : {}),
    });
  }
  for (const def of DEFAULT_PROFILES) {
    if (profiles.length >= 2) break;
    if (!seenProfileIds.has(def.id)) {
      seenProfileIds.add(def.id);
      profiles.push({ ...def });
    }
  }
  if (profiles.length === 0) return null;
  const validProfileIds = new Set(profiles.map((p) => p.id));

  const transactions: Transaction[] = [];
  for (const item of obj.transactions) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const mappedProfileId =
      typeof t.profileId === 'string'
        ? migrateLegacyProfileId(t.profileId)
        : '';
    if (
      typeof t.id !== 'string' ||
      !validProfileIds.has(mappedProfileId) ||
      (t.type !== 'expense' && t.type !== 'income') ||
      typeof t.amount !== 'number' ||
      !Number.isFinite(t.amount) ||
      t.amount < 0 ||
      typeof t.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(t.date) ||
      typeof t.category !== 'string'
    ) {
      continue;
    }
    transactions.push({
      id: t.id,
      profileId: mappedProfileId,
      type: t.type,
      amount: Math.round(t.amount * 100) / 100,
      date: t.date,
      category: normalizeEntryCategory(t.category, isLegacy),
      note: typeof t.note === 'string' ? t.note : '',
      createdAt:
        typeof t.createdAt === 'string' ? t.createdAt : new Date().toISOString(),
    });
  }

  const recurringItems: RecurringItem[] = [];
  for (const item of obj.recurringItems) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const mappedProfileId =
      typeof r.profileId === 'string'
        ? migrateLegacyProfileId(r.profileId)
        : '';
    if (
      typeof r.id !== 'string' ||
      !validProfileIds.has(mappedProfileId) ||
      (r.type !== 'expense' && r.type !== 'income') ||
      typeof r.title !== 'string' ||
      typeof r.amount !== 'number' ||
      !Number.isFinite(r.amount) ||
      r.amount < 0 ||
      typeof r.category !== 'string' ||
      typeof r.dayOfMonth !== 'number' ||
      typeof r.startMonth !== 'string' ||
      !/^\d{4}-\d{2}$/.test(r.startMonth)
    ) {
      continue;
    }
    recurringItems.push({
      id: r.id,
      profileId: mappedProfileId,
      type: r.type,
      title: r.title,
      amount: Math.round(r.amount * 100) / 100,
      category: normalizeEntryCategory(r.category, isLegacy),
      dayOfMonth: Math.max(1, Math.min(31, Math.round(r.dayOfMonth))),
      startMonth: r.startMonth,
      endMonth:
        typeof r.endMonth === 'string' && /^\d{4}-\d{2}$/.test(r.endMonth)
          ? r.endMonth
          : undefined,
      active: typeof r.active === 'boolean' ? r.active : true,
      note: typeof r.note === 'string' ? r.note : '',
      createdAt:
        typeof r.createdAt === 'string' ? r.createdAt : new Date().toISOString(),
    });
  }

  const rawCats = obj.categories as Record<string, unknown> | undefined;
  let expenseCats = readCategoryList(
    rawCats?.expense,
    DEFAULT_CATEGORIES.expense,
    isLegacy
  );
  const incomeCats = readCategoryList(
    rawCats?.income,
    DEFAULT_CATEGORIES.income,
    isLegacy
  );
  if (isLegacy) {
    // Einmalig: neue Standard-Kategorien ergänzen
    expenseCats = appendCategories(expenseCats, SEED_1_EXPENSE_CATEGORIES);
  }

  return {
    version: 1,
    updatedAt:
      typeof obj.updatedAt === 'string'
        ? obj.updatedAt
        : new Date().toISOString(),
    profiles,
    categories: {
      expense: expenseCats,
      income: incomeCats,
    },
    transactions,
    recurringItems,
    categorySeed: Math.max(categorySeed, CURRENT_CATEGORY_SEED),
  };
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function exportDatabaseToJson(db: BudgetDatabase): string {
  const exportDb: BudgetDatabase = {
    ...db,
    profiles: normalizeProfilesForPersistence(db.profiles),
  };
  const currentYm = getCurrentYearMonth();
  const currentYear = Number(currentYm.slice(0, 4));

  const buildScopeBalance = (scope: string) => {
    const m = computeMonthlySummary(exportDb, scope, currentYm);
    const y = computeAnnualOverview(exportDb, scope, currentYear);
    return {
      aktuellerMonat: {
        monat: currentYm,
        einnahmen: roundMoney(m.incomeTotal),
        ausgaben: roundMoney(m.expenseTotal),
        nettoSaldo: roundMoney(m.balance),
      },
      aktuellesJahr: {
        jahr: currentYear,
        einnahmen: roundMoney(y.totalIncome),
        ausgaben: roundMoney(y.totalExpense),
        nettoSaldo: roundMoney(y.totalBalance),
      },
    };
  };

  const profileSalden: Record<string, unknown> = {};
  for (const p of exportDb.profiles) {
    profileSalden[p.id] = {
      name: p.name,
      ...buildScopeBalance(p.id),
    };
  }

  const exportPayload = {
    version: exportDb.version,
    updatedAt: exportDb.updatedAt,
    profiles: exportDb.profiles,
    categories: exportDb.categories,
    transactions: exportDb.transactions,
    recurringItems: exportDb.recurringItems,
    categorySeed: exportDb.categorySeed,
    salden: {
      profile: profileSalden,
      gemeinsam: buildScopeBalance('joint'),
    },
  };

  return JSON.stringify(exportPayload, null, 2);
}

export function buildSampleDatabase(existingProfiles?: UserProfile[]): BudgetDatabase {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonthIdx = now.getMonth();
  const startMonth = `${currentYear}-01`;
  const profiles =
    existingProfiles && existingProfiles.length >= 2
      ? normalizeProfilesForPersistence(existingProfiles)
      : DEFAULT_PROFILES.map((p) => ({ ...p }));

  const p1 = profiles[0].id;
  const p2 = profiles[1].id;
  const created = now.toISOString();

  const recurringItems: RecurringItem[] = [
    {
      id: createId('rec'),
      profileId: p1,
      type: 'income',
      title: 'Nettogehalt',
      amount: 3450,
      category: 'Einnahmen',
      dayOfMonth: 1,
      startMonth,
      active: true,
      note: 'Monatlicher Gehaltseingang',
      createdAt: created,
    },
    {
      id: createId('rec'),
      profileId: p1,
      type: 'expense',
      title: 'Miete (Anteil)',
      amount: 780,
      category: 'Wohnen & Miete',
      dayOfMonth: 1,
      startMonth,
      active: true,
      note: 'Warmmiete hälftig',
      createdAt: created,
    },
    {
      id: createId('rec'),
      profileId: p1,
      type: 'expense',
      title: 'Strom & Glasfaser',
      amount: 118.5,
      category: 'Strom & Internet',
      dayOfMonth: 5,
      startMonth,
      active: true,
      note: 'Ökostrom & 250 Mbit',
      createdAt: created,
    },
    {
      id: createId('rec'),
      profileId: p1,
      type: 'expense',
      title: 'Deutschlandticket',
      amount: 58,
      category: 'Mobilität',
      dayOfMonth: 3,
      startMonth,
      active: true,
      note: 'ÖPNV-Abo',
      createdAt: created,
    },
    {
      id: createId('rec'),
      profileId: p2,
      type: 'income',
      title: 'Nettogehalt',
      amount: 3120,
      category: 'Einnahmen',
      dayOfMonth: 1,
      startMonth,
      active: true,
      note: 'Monatlicher Gehaltseingang',
      createdAt: created,
    },
    {
      id: createId('rec'),
      profileId: p2,
      type: 'expense',
      title: 'Miete (Anteil)',
      amount: 780,
      category: 'Wohnen & Miete',
      dayOfMonth: 1,
      startMonth,
      active: true,
      note: 'Warmmiete hälftig',
      createdAt: created,
    },
    {
      id: createId('rec'),
      profileId: p2,
      type: 'expense',
      title: 'Haftpflicht & Hausrat',
      amount: 42.9,
      category: 'Versicherungen',
      dayOfMonth: 10,
      startMonth,
      active: true,
      note: 'Gemeinsame Police',
      createdAt: created,
    },
    {
      id: createId('rec'),
      profileId: p2,
      type: 'expense',
      title: 'Streaming & Cloud',
      amount: 24.99,
      category: 'Abonnements',
      dayOfMonth: 15,
      startMonth,
      active: true,
      note: 'Cloud-Speicher & Musik',
      createdAt: created,
    },
  ];

  const transactions: Transaction[] = [];
  const sampleExpensesP1 = [
    { day: 4, amount: 84.3, category: 'Lebensmittel', note: 'Wocheneinkauf Biomarkt' },
    { day: 9, amount: 46.8, category: 'Freizeit', note: 'Kino & Abendessen' },
    { day: 14, amount: 62.15, category: 'Lebensmittel', note: 'Supermarkt & Bäcker' },
    { day: 19, amount: 39.9, category: 'Mobilität', note: 'Fahrrad-Inspektion' },
    { day: 24, amount: 91.4, category: 'Lebensmittel', note: 'Vorratseinkauf' },
  ];
  const sampleExpensesP2 = [
    { day: 3, amount: 72.5, category: 'Lebensmittel', note: 'Wochenmarkt' },
    { day: 8, amount: 54.0, category: 'Gesundheit', note: 'Apotheke' },
    { day: 13, amount: 112.0, category: 'Kleidung', note: 'Winterjacke' },
    { day: 18, amount: 68.4, category: 'Lebensmittel', note: 'Einkauf Drogerie & Food' },
    { day: 23, amount: 48.2, category: 'Freizeit', note: 'Buchhandlung & Kaffee' },
  ];

  for (let m = 0; m <= currentMonthIdx; m++) {
    const ym = toYearMonth(currentYear, m);
    const variance = ((m % 3) - 1) * 11.5;

    sampleExpensesP1.forEach((item, idx) => {
      transactions.push({
        id: createId('tx'),
        profileId: p1,
        type: 'expense',
        amount: Math.max(12, Math.round((item.amount + (idx % 2 === 0 ? variance : -variance * 0.5)) * 100) / 100),
        date: `${ym}-${String(item.day).padStart(2, '0')}`,
        category: item.category,
        note: item.note,
        createdAt: created,
      });
    });

    sampleExpensesP2.forEach((item, idx) => {
      if (item.category === 'Kleidung' && m % 2 === 1) return;
      transactions.push({
        id: createId('tx'),
        profileId: p2,
        type: 'expense',
        amount: Math.max(15, Math.round((item.amount + (idx % 2 === 1 ? variance : 0)) * 100) / 100),
        date: `${ym}-${String(item.day).padStart(2, '0')}`,
        category: item.category,
        note: item.note,
        createdAt: created,
      });
    });

    if (m === 4) {
      transactions.push({
        id: createId('tx'),
        profileId: p1,
        type: 'income',
        amount: 640,
        date: `${ym}-16`,
        category: 'Erstattungen',
        note: 'Steuererstattung',
        createdAt: created,
      });
    }
    if (m === 7) {
      transactions.push({
        id: createId('tx'),
        profileId: p2,
        type: 'income',
        amount: 450,
        date: `${ym}-20`,
        category: 'Dividenden',
        note: 'ETF-Ausschüttung',
        createdAt: created,
      });
    }
  }

  // Ensure current month has an entry close to today if currentMonthIdx >= 0
  const currentYm = getCurrentYearMonth();
  if (!transactions.some((t) => t.date.startsWith(currentYm))) {
    transactions.push({
      id: createId('tx'),
      profileId: p1,
      type: 'expense',
      amount: 42.6,
      date: `${currentYm}-05`,
      category: 'Lebensmittel',
      note: 'Einkauf',
      createdAt: created,
    });
  }

  return {
    version: 1,
    updatedAt: created,
    profiles,
    categories: {
      expense: [...DEFAULT_CATEGORIES.expense],
      income: [...DEFAULT_CATEGORIES.income],
    },
    transactions,
    recurringItems,
    categorySeed: CURRENT_CATEGORY_SEED,
  };
}
