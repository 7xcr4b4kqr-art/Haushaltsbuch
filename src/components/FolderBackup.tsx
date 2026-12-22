import React from 'react';
import { AlertTriangle, Check, Clock, FolderOpen, X } from 'lucide-react';
import { BudgetDatabase } from '../types/budget';
import {
  AutoBackupStatus,
  BackupConflict,
  ConflictReason,
} from '../utils/autoBackup';
import { formatDateTimeDE } from '../utils/format';
import {
  PCLOUD_FILENAME,
  PCLOUD_PREVIOUS_FILENAME,
} from '../utils/pcloudSync';

const CONFLICT_HINTS: Record<ConflictReason, string> = {
  foreign:
    'Im Ordner liegt ein anderer Stand, z. B. von einem anderen Gerät. Es wurde nichts überschrieben.',
  invalid:
    'Die Datei im Ordner ist nicht lesbar. Es wurde nichts überschrieben.',
  empty:
    'Hier sind keine Buchungen vorhanden, in der Datei im Ordner schon. Es wurde nichts überschrieben.',
  'other-tab':
    'In einem anderen Tab wurden neuere Daten gespeichert. Bitte laden Sie diese Seite neu.',
};

function formatSavedAt(iso: string): string {
  const date = new Date(iso);
  if (date.toDateString() !== new Date().toDateString()) {
    return `am ${formatDateTimeDE(iso)}`;
  }
  return `um ${new Intl.DateTimeFormat('de-DE', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)}`;
}

const primaryButton =
  'inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#FCFBF8] bg-[#3D322C] rounded-lg hover:bg-[#2E2520] transition-colors';
const secondaryButton =
  'inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#3D322C] bg-white border border-[#D4CCB9] rounded-lg hover:border-[#3D322C] transition-colors';

interface FolderBackupPanelProps {
  status: AutoBackupStatus;
  enabled: boolean;
  error: string | null;
  onToggle: (enabled: boolean) => void;
  onGrantAccess: () => void;
  onLoadFile: () => void;
  onOverwrite: (conflict: BackupConflict) => void;
}

/** Schalter und Status der automatischen Sicherung. */
export const FolderBackupPanel: React.FC<FolderBackupPanelProps> = ({
  status,
  enabled,
  error,
  onToggle,
  onGrantAccess,
  onLoadFile,
  onOverwrite,
}) => {
  const warning = (text: string) => (
    <p className="flex items-start gap-1.5 font-medium text-[#B43C2E]">
      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
      <span>{text}</span>
    </p>
  );

  return (
    <div className="space-y-2 text-xs text-[#6E6056] tabular-nums">
      <label className="flex items-center justify-between gap-3 cursor-pointer font-medium text-[#4A3B32]">
        <span>Automatisch sichern</span>
        <input
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={(e) => onToggle(e.target.checked)}
          className="w-4 h-4 accent-[#3D322C]"
        />
      </label>

      <div role="status" aria-live="polite" className="space-y-2">
        {!enabled && <p>Ausgeschaltet</p>}

        {status.kind === 'saved' && (
          <p className="flex items-center gap-1.5 text-[#2A6F4E]">
            <Check className="w-3.5 h-3.5 shrink-0" />
            <span>
              {status.automatic ? 'Automatisch gesichert' : 'Gesichert'}{' '}
              {formatSavedAt(status.at)}
            </span>
          </p>
        )}

        {status.kind === 'pending' && (
          <p className="flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 shrink-0" />
            <span>Sicherung ausstehend</span>
          </p>
        )}

        {status.kind === 'sample-data' && (
          <p>Pausiert: Beispieldaten werden nicht automatisch gesichert.</p>
        )}

        {status.kind === 'permission' && (
          <>
            {warning('Pausiert: Der Browser braucht Ihre Erlaubnis.')}
            <button
              type="button"
              onClick={onGrantAccess}
              className={`${primaryButton} w-full`}
            >
              <FolderOpen className="w-3.5 h-3.5" />
              Ordnerzugriff erlauben
            </button>
          </>
        )}

        {status.kind === 'error' &&
          warning(`Sicherung fehlgeschlagen: ${status.message}`)}

        {status.kind === 'conflict' && (
          <>
            {warning(`Pausiert: ${CONFLICT_HINTS[status.conflict.reason]}`)}
            <div className="flex flex-wrap gap-2">
              {status.conflict.reason === 'other-tab' && (
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className={primaryButton}
                >
                  Seite neu laden
                </button>
              )}
              {status.conflict.file && (
                <button
                  type="button"
                  onClick={onLoadFile}
                  className={secondaryButton}
                >
                  Datei laden
                </button>
              )}
              <button
                type="button"
                onClick={() => onOverwrite(status.conflict)}
                className={secondaryButton}
              >
                Datei überschreiben
              </button>
            </div>
          </>
        )}

        {error && <p className="font-medium text-[#B43C2E]">{error}</p>}
      </div>
    </div>
  );
};

interface OverwriteBackupDialogProps {
  conflict: BackupConflict;
  notice: string | null;
  db: BudgetDatabase;
  busy: boolean;
  onCancel: () => void;
  onLoadFile: () => void;
  onOverwrite: () => void;
}

/** Rückfrage vor dem Überschreiben mit Stand und Umfang beider Seiten. */
export const OverwriteBackupDialog: React.FC<OverwriteBackupDialogProps> = ({
  conflict,
  notice,
  db,
  busy,
  onCancel,
  onLoadFile,
  onOverwrite,
}) => {
  const side = (
    title: string,
    data: { updatedAt: string; transactions: number; recurringItems: number }
  ) => (
    <div className="p-4 bg-[#F5F2EB] border border-[#E5DFD3] rounded-xl space-y-1">
      <div className="font-semibold text-[#3D322C]">{title}</div>
      <div>Stand: {formatDateTimeDE(data.updatedAt)}</div>
      <div>
        Umfang: {data.transactions} Buchungen · {data.recurringItems} Fixposten
      </div>
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#2A221D]/45 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="overwrite-confirm-title"
    >
      <div className="w-full max-w-md bg-[#FCFBF8] border border-[#E5DFD3] rounded-2xl shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#EAE4D7]">
          <h2
            id="overwrite-confirm-title"
            className="font-display text-base font-semibold text-[#3D322C]"
          >
            Datei im Ordner überschreiben?
          </h2>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="p-1.5 rounded-lg text-[#8C7D72] hover:text-[#3D322C] hover:bg-[#EFEAE0]"
            aria-label="Dialog schließen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-6 space-y-4">
          <p className="text-sm text-[#6E6056]">
            {CONFLICT_HINTS[conflict.reason]}
          </p>
          <div className="space-y-2 text-xs text-[#4A3B32] tabular-nums">
            {side('Dieser Browser', {
              updatedAt: db.updatedAt,
              transactions: db.transactions.length,
              recurringItems: db.recurringItems.length,
            })}
            {conflict.file ? (
              side(`${conflict.folderName}/${PCLOUD_FILENAME}`, conflict.file)
            ) : (
              <div className="p-4 bg-[#F5F2EB] border border-[#E5DFD3] rounded-xl">
                {conflict.fileHash
                  ? `${conflict.folderName}/${PCLOUD_FILENAME}: Stand und Umfang nicht lesbar`
                  : `In „${conflict.folderName}“ liegt noch keine Datei.`}
              </div>
            )}
          </div>
          {conflict.fileHash && (
            <p className="text-xs text-[#6E6056]">
              Der bisherige Inhalt bleibt im selben Ordner als{' '}
              <span className="font-mono">{PCLOUD_PREVIOUS_FILENAME}</span>{' '}
              erhalten.
            </p>
          )}
          {notice && (
            <p role="alert" className="text-xs font-medium text-[#B43C2E]">
              {notice}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              className="px-4 py-2 text-sm font-medium text-[#6E6056] hover:text-[#3D322C] rounded-xl hover:bg-[#EFEAE0] transition-colors"
            >
              Abbrechen
            </button>
            {conflict.file && (
              <button
                type="button"
                onClick={onLoadFile}
                disabled={busy}
                className="px-4 py-2 text-sm font-medium text-[#3D322C] bg-white border border-[#D4CCB9] rounded-xl hover:border-[#3D322C] transition-colors"
              >
                Datei laden
              </button>
            )}
            <button
              type="button"
              onClick={onOverwrite}
              disabled={busy}
              className="px-4 py-2 text-sm font-medium text-[#FCFBF8] bg-[#B43C2E] rounded-xl hover:bg-[#96301F] disabled:opacity-60 transition-colors"
            >
              Datei überschreiben
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
