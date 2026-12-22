import React, { useEffect, useMemo, useState } from 'react';
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import { BudgetDatabase, EntryType } from '../types/budget';
import {
  CategoryUsage,
  PROTECTED_CATEGORY,
  categoryKey,
  findCategory,
  getCategoryUsage,
} from '../utils/categories';

const MAX_NAME_LENGTH = 40;
const numberFormatter = new Intl.NumberFormat('de-DE');

interface CategoryManagerProps {
  db: BudgetDatabase;
  onAddCategory: (type: EntryType, name: string) => void;
  onRenameCategory: (type: EntryType, from: string, to: string) => void;
  onRemoveCategory: (type: EntryType, name: string, moveTo?: string) => void;
}

type PendingAction =
  | { kind: 'remove'; type: EntryType; row: CategoryUsage }
  | { kind: 'merge'; type: EntryType; row: CategoryUsage; target: string };

function isUsed(row: CategoryUsage): boolean {
  return row.transactions + row.recurringItems > 0;
}

function countBookings(n: number): string {
  return `${numberFormatter.format(n)} ${n === 1 ? 'Buchung' : 'Buchungen'}`;
}

function countRecurring(n: number): string {
  return `${numberFormatter.format(n)} Fixposten`;
}

/** „3 Buchungen und 1 Fixposten“ – nur, was tatsächlich vorkommt. */
function describeUsage(row: CategoryUsage): string {
  const parts: string[] = [];
  if (row.transactions > 0) parts.push(countBookings(row.transactions));
  if (row.recurringItems > 0) parts.push(countRecurring(row.recurringItems));
  return parts.join(' und ');
}

interface CategoryListProps {
  title: string;
  type: EntryType;
  rows: CategoryUsage[];
  onAdd: (name: string) => void;
  onRename: (row: CategoryUsage, nextName: string) => void;
  onRemove: (row: CategoryUsage) => void;
}

const CategoryList: React.FC<CategoryListProps> = ({
  title,
  type,
  rows,
  onAdd,
  onRename,
  onRemove,
}) => {
  const [newName, setNewName] = useState<string>('');
  const [addError, setAddError] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [draftName, setDraftName] = useState<string>('');

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    const existing = findCategory(
      rows.filter((r) => r.listed).map((r) => r.name),
      trimmed
    );
    if (existing !== undefined) {
      setAddError(`„${existing}“ gibt es bereits.`);
      return;
    }
    onAdd(trimmed);
    setNewName('');
    setAddError(null);
  };

  const stopEditing = () => {
    setEditingName(null);
    setDraftName('');
  };

  return (
    <section
      aria-label={title}
      className="bg-[#FCFBF8] border border-[#E5DFD3] rounded-2xl shadow-sm p-4 sm:p-6"
    >
      <h3 className="font-display text-base font-semibold text-[#3D322C]">
        {title}
      </h3>

      <form onSubmit={handleAdd} className="mt-4 flex gap-2">
        <input
          type="text"
          value={newName}
          onChange={(e) => {
            setNewName(e.target.value);
            setAddError(null);
          }}
          maxLength={MAX_NAME_LENGTH}
          placeholder="Neue Kategorie..."
          aria-label={`Neue Kategorie für ${
            type === 'expense' ? 'Ausgaben' : 'Einnahmen'
          }`}
          className="flex-1 min-w-0 px-3 py-2 text-base sm:text-sm bg-white border border-[#DFD7C8] rounded-xl text-[#3D322C] focus:outline-none focus:border-[#3D322C]"
        />
        <button
          type="submit"
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-[#FCFBF8] bg-[#3D322C] rounded-xl hover:bg-[#2E2520] transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          Hinzufügen
        </button>
      </form>
      {addError && (
        <p role="alert" className="mt-2 text-xs font-medium text-[#B43C2E]">
          {addError}
        </p>
      )}

      <ul className="mt-4 divide-y divide-[#F0ECE2] border border-[#E5DFD3] rounded-xl overflow-hidden bg-white">
        {rows.map((row) =>
          editingName === row.name ? (
            <li key={row.name} className="px-3 py-2">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = draftName.trim();
                  if (trimmed && trimmed !== row.name) onRename(row, trimmed);
                  stopEditing();
                }}
                className="flex items-center gap-1.5"
              >
                <input
                  type="text"
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') stopEditing();
                  }}
                  maxLength={MAX_NAME_LENGTH}
                  autoFocus
                  aria-label={`Neuer Name für ${row.name}`}
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-base sm:text-sm bg-[#FCFBF8] border border-[#3D322C] rounded-lg text-[#3D322C] focus:outline-none"
                />
                <button
                  type="submit"
                  className="p-2.5 bg-[#3D322C] text-[#FCFBF8] rounded-lg hover:bg-[#2E2520] shrink-0"
                  aria-label="Neuen Namen speichern"
                >
                  <Check className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={stopEditing}
                  className="p-2.5 text-[#6E6056] hover:text-[#3D322C] rounded-lg hover:bg-[#EFEAE0] shrink-0"
                  aria-label="Umbenennen abbrechen"
                >
                  <X className="w-4 h-4" />
                </button>
              </form>
            </li>
          ) : (
            <li
              key={row.name}
              className="flex items-center justify-between gap-2 pl-3 pr-1.5 py-1.5 min-h-13"
            >
              <div className="min-w-0">
                <div className="text-sm font-medium text-[#3D322C] break-words">
                  {row.name}
                </div>
                <div className="text-xs text-[#8C7D72] tabular-nums">
                  {countBookings(row.transactions)} ·{' '}
                  {countRecurring(row.recurringItems)}
                  {!row.listed && ' · nicht in der Auswahl'}
                </div>
              </div>
              {row.isProtected ? (
                <span className="pr-2 text-xs text-[#8C7D72] shrink-0">
                  Fest
                </span>
              ) : (
                <div className="flex items-center shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingName(row.name);
                      setDraftName(row.name);
                    }}
                    className="p-2.5 text-[#8C7D72] hover:text-[#3D322C] rounded-lg hover:bg-[#F5F2EB] transition-colors"
                    aria-label={`${row.name} umbenennen`}
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemove(row)}
                    className="p-2.5 text-[#8C7D72] hover:text-[#B43C2E] rounded-lg hover:bg-[#B43C2E]/10 transition-colors"
                    aria-label={`${row.name} entfernen`}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              )}
            </li>
          )
        )}
      </ul>
    </section>
  );
};

export const CategoryManager: React.FC<CategoryManagerProps> = ({
  db,
  onAddCategory,
  onRenameCategory,
  onRemoveCategory,
}) => {
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [moveTo, setMoveTo] = useState<string>(PROTECTED_CATEGORY);

  const rowsByType = useMemo<Record<EntryType, CategoryUsage[]>>(
    () => ({
      expense: getCategoryUsage(db, 'expense'),
      income: getCategoryUsage(db, 'income'),
    }),
    [db]
  );

  useEffect(() => {
    if (!pending) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPending(null);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [pending]);

  const handleRename = (
    type: EntryType,
    row: CategoryUsage,
    nextName: string
  ) => {
    const key = categoryKey(nextName);
    const target =
      key === categoryKey(row.name)
        ? undefined
        : rowsByType[type].find((r) => categoryKey(r.name) === key);
    if (target) {
      setPending({ kind: 'merge', type, row, target: target.name });
    } else {
      onRenameCategory(type, row.name, nextName);
    }
  };

  const handleConfirm = () => {
    if (!pending) return;
    if (pending.kind === 'merge') {
      onRenameCategory(pending.type, pending.row.name, pending.target);
    } else {
      onRemoveCategory(
        pending.type,
        pending.row.name,
        isUsed(pending.row) ? moveTo : undefined
      );
    }
    setPending(null);
  };

  const moveOptions = pending
    ? db.categories[pending.type].filter(
        (c) => categoryKey(c) !== categoryKey(pending.row.name)
      )
    : [];

  const renderList = (type: EntryType, title: string) => (
    <CategoryList
      title={title}
      type={type}
      rows={rowsByType[type]}
      onAdd={(name) => onAddCategory(type, name)}
      onRename={(row, nextName) => handleRename(type, row, nextName)}
      onRemove={(row) => {
        setMoveTo(PROTECTED_CATEGORY);
        setPending({ kind: 'remove', type, row });
      }}
    />
  );

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-base font-semibold text-[#3D322C]">
          Kategorien für alle Profile
        </h2>
        <p className="mt-1 text-sm text-[#6E6056] leading-relaxed max-w-2xl">
          Die Kategorien und die angezeigten Anzahlen gelten für alle Profile
          gemeinsam. Beim Umbenennen ändern sich vorhandene Buchungen und
          Fixposten mit. „{PROTECTED_CATEGORY}“ bleibt immer erhalten.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        {renderList('expense', 'Ausgaben-Kategorien')}
        {renderList('income', 'Einnahmen-Kategorien')}
      </div>

      {pending && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#2A221D]/45 backdrop-blur-[1px] p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="category-dialog-title"
        >
          <div className="w-full max-w-md bg-[#FCFBF8] border border-[#E5DFD3] rounded-2xl shadow-xl overflow-hidden">
            <div className="flex items-center justify-between gap-3 px-6 py-4 border-b border-[#EAE4D7]">
              <h2
                id="category-dialog-title"
                className="font-display text-base font-semibold text-[#3D322C] min-w-0 break-words"
              >
                {pending.kind === 'merge'
                  ? 'Kategorien zusammenführen'
                  : `„${pending.row.name}“ entfernen`}
              </h2>
              <button
                type="button"
                onClick={() => setPending(null)}
                className="p-1.5 rounded-lg text-[#8C7D72] hover:text-[#3D322C] hover:bg-[#EFEAE0] shrink-0"
                aria-label="Dialog schließen"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {pending.kind === 'merge' ? (
                <p className="text-sm text-[#6E6056] leading-relaxed">
                  „{pending.target}“ gibt es bereits. Soll „{pending.row.name}“
                  damit zusammengeführt werden?
                  {isUsed(pending.row) &&
                    ` ${describeUsage(pending.row)} werden nach „${pending.target}“ verschoben.`}{' '}
                  Das lässt sich nicht automatisch rückgängig machen.
                </p>
              ) : isUsed(pending.row) ? (
                <div>
                  <label
                    htmlFor="category-move-target"
                    className="block text-sm text-[#6E6056] leading-relaxed"
                  >
                    {describeUsage(pending.row)}{' '}
                    {pending.row.transactions + pending.row.recurringItems === 1
                      ? 'nutzt'
                      : 'nutzen'}{' '}
                    diese Kategorie. Wohin verschieben?
                  </label>
                  <select
                    id="category-move-target"
                    value={moveTo}
                    onChange={(e) => setMoveTo(e.target.value)}
                    className="mt-3 w-full px-3 py-2 text-base sm:text-sm bg-white border border-[#DFD7C8] rounded-xl text-[#3D322C] focus:outline-none focus:border-[#3D322C]"
                  >
                    {moveOptions.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <p className="text-sm text-[#6E6056]">
                  Die Kategorie wird nicht verwendet. Wirklich entfernen?
                </p>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPending(null)}
                  className="px-4 py-2 text-sm font-medium text-[#6E6056] hover:text-[#3D322C] rounded-xl hover:bg-[#EFEAE0] transition-colors"
                >
                  Abbrechen
                </button>
                <button
                  type="button"
                  onClick={handleConfirm}
                  className={`px-4 py-2 text-sm font-medium rounded-xl transition-colors ${
                    pending.kind === 'merge'
                      ? 'text-[#FCFBF8] bg-[#3D322C] hover:bg-[#2E2520]'
                      : 'text-white bg-[#B43C2E] hover:bg-[#993226]'
                  }`}
                >
                  {pending.kind === 'merge' ? 'Zusammenführen' : 'Entfernen'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
