/**
 * Kategorienverwaltung als reine Funktionen (ohne React, ohne Speicherzugriff).
 *
 * Namen werden getrimmt und ohne Beachtung der Groß-/Kleinschreibung
 * verglichen. Jede Änderung wirkt nur innerhalb der angegebenen Art
 * (Ausgabe/Einnahme) und über alle Profile hinweg.
 */
import { BudgetDatabase, EntryType } from '../types/budget';

/** Auffang-Kategorie: in beiden Listen immer vorhanden und nicht änderbar. */
export const PROTECTED_CATEGORY = 'Sonstiges';

/** Aktueller Stand der einmaligen Ergänzungen (BudgetDatabase.categorySeed). */
export const CURRENT_CATEGORY_SEED = 1;

/** Ausgaben-Kategorien, die bestehende Daten mit Seed 1 einmalig erhalten. */
export const SEED_1_EXPENSE_CATEGORIES = [
  'Geschenke',
  'Arbeit',
  'Drogerie',
  'Friseur',
  'Katze',
  'Garten',
] as const;

export interface CategoryUsage {
  name: string;
  /** false: kommt nur noch in Buchungen/Fixposten vor, nicht in der Auswahlliste. */
  listed: boolean;
  isProtected: boolean;
  transactions: number;
  recurringItems: number;
}

export function categoryKey(name: string): string {
  return name.trim().toLowerCase();
}

export function isProtectedCategory(name: string): boolean {
  return categoryKey(name) === categoryKey(PROTECTED_CATEGORY);
}

/** Schreibweise aus der Liste oder undefined, wenn nicht vorhanden. */
export function findCategory(
  list: readonly string[],
  name: string
): string | undefined {
  const key = categoryKey(name);
  return list.find((c) => categoryKey(c) === key);
}

/** Trimmt, entfernt Leeres und Duplikate und stellt „Sonstiges“ sicher. */
export function normalizeCategoryList(list: readonly unknown[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const key = categoryKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(isProtectedCategory(item) ? PROTECTED_CATEGORY : item.trim());
  }
  if (!seen.has(categoryKey(PROTECTED_CATEGORY))) {
    result.push(PROTECTED_CATEGORY);
  }
  return result;
}

/** Fügt fehlende Namen an; ein abschließendes „Sonstiges“ bleibt am Ende. */
export function appendCategories(
  list: readonly string[],
  names: readonly string[]
): string[] {
  const result = [...list];
  for (const raw of names) {
    const name = raw.trim();
    if (!name || findCategory(result, name) !== undefined) continue;
    const last = result[result.length - 1];
    if (last !== undefined && isProtectedCategory(last)) {
      result.splice(result.length - 1, 0, name);
    } else {
      result.push(name);
    }
  }
  return result;
}

/** Seed-Stand eines (ungeprüften) Datenbestands; 0 = noch nie ergänzt. */
export function readCategorySeed(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0;
  const value = (raw as Record<string, unknown>).categorySeed;
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

/** Listeneinträge (in Listenreihenfolge), danach nur noch benutzte Namen. */
export function getCategoryUsage(
  db: BudgetDatabase,
  type: EntryType
): CategoryUsage[] {
  const rows = new Map<string, CategoryUsage>();
  const createRow = (name: string, listed: boolean): CategoryUsage => ({
    name,
    listed,
    isProtected: isProtectedCategory(name),
    transactions: 0,
    recurringItems: 0,
  });
  for (const name of db.categories[type]) {
    rows.set(categoryKey(name), createRow(name, true));
  }
  const count = (name: string, field: 'transactions' | 'recurringItems') => {
    const key = categoryKey(name);
    let row = rows.get(key);
    if (!row) {
      row = createRow(name, false);
      rows.set(key, row);
    }
    row[field] += 1;
  };
  for (const t of db.transactions) {
    if (t.type === type) count(t.category, 'transactions');
  }
  for (const r of db.recurringItems) {
    if (r.type === type) count(r.category, 'recurringItems');
  }
  const all = [...rows.values()];
  return [
    ...all.filter((r) => r.listed),
    ...all
      .filter((r) => !r.listed)
      .sort((a, b) => a.name.localeCompare(b.name, 'de')),
  ];
}

function withCategoryList(
  db: BudgetDatabase,
  type: EntryType,
  list: string[]
): BudgetDatabase {
  return { ...db, categories: { ...db.categories, [type]: list } };
}

function moveEntries(
  db: BudgetDatabase,
  type: EntryType,
  from: string,
  to: string
): BudgetDatabase {
  const key = categoryKey(from);
  const move = <T extends { type: EntryType; category: string }>(entry: T): T =>
    entry.type === type && categoryKey(entry.category) === key
      ? { ...entry, category: to }
      : entry;
  return {
    ...db,
    transactions: db.transactions.map(move),
    recurringItems: db.recurringItems.map(move),
  };
}

/** Unveränderter Bestand (gleiche Referenz), wenn leer oder schon vorhanden. */
export function addCategory(
  db: BudgetDatabase,
  type: EntryType,
  name: string
): BudgetDatabase {
  const list = db.categories[type];
  if (!name.trim() || findCategory(list, name) !== undefined) return db;
  return withCategoryList(db, type, appendCategories(list, [name]));
}

/**
 * Benennt um und zieht alle Buchungen und Fixposten dieser Art mit.
 * Existiert der neue Name bereits, werden beide Kategorien zusammengeführt.
 */
export function renameCategory(
  db: BudgetDatabase,
  type: EntryType,
  from: string,
  to: string
): BudgetDatabase {
  const nextName = to.trim();
  if (!nextName || nextName === from || isProtectedCategory(from)) return db;
  const list = db.categories[type];
  const fromKey = categoryKey(from);
  const existing =
    categoryKey(nextName) === fromKey ? undefined : findCategory(list, nextName);

  let nextList: string[];
  if (existing !== undefined) {
    nextList = list.filter((c) => categoryKey(c) !== fromKey);
  } else if (findCategory(list, from) !== undefined) {
    nextList = list.map((c) => (categoryKey(c) === fromKey ? nextName : c));
  } else {
    nextList = appendCategories(list, [nextName]);
  }
  return withCategoryList(
    moveEntries(db, type, from, existing ?? nextName),
    type,
    nextList
  );
}

/**
 * Entfernt eine Kategorie und verschiebt ihre Einträge nach moveTo. Ist die
 * Kategorie in Benutzung und das Ziel ungültig, bleibt alles unverändert.
 */
export function removeCategory(
  db: BudgetDatabase,
  type: EntryType,
  name: string,
  moveTo: string = PROTECTED_CATEGORY
): BudgetDatabase {
  if (isProtectedCategory(name)) return db;
  const key = categoryKey(name);
  const row = getCategoryUsage(db, type).find((r) => categoryKey(r.name) === key);
  if (!row) return db;

  const nextList = db.categories[type].filter((c) => categoryKey(c) !== key);
  if (row.transactions + row.recurringItems === 0) {
    return withCategoryList(db, type, nextList);
  }
  const target = findCategory(nextList, moveTo);
  if (target === undefined) return db;
  return withCategoryList(moveEntries(db, type, name, target), type, nextList);
}

/**
 * Auswahl für Formulare. Eine Kategorie, die nicht (mehr) in der Liste steht,
 * wird zusätzlich angeboten, damit das Bearbeiten sie nicht still ändert.
 */
export function getCategoryOptions(
  list: readonly string[],
  current?: string
): string[] {
  return current && !list.includes(current) ? [current, ...list] : [...list];
}
