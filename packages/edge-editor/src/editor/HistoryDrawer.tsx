import { useCallback, useEffect, useState } from 'react';
import { useFiguringEditor } from './EditorContext';
import {
  FiguringApiError,
  type FiguringConflict,
  type FiguringLedgerEntry,
  type FiguringRelease,
} from './types';

interface HistoryDrawerProps {
  onClose: () => void;
}

export function HistoryDrawer({ onClose }: HistoryDrawerProps) {
  const { api, trackRelease, applyPublishedRelease, reloadManifestAndDraft, setActiveModal } =
    useFiguringEditor();

  const [tab, setTab] = useState<'releases' | 'ledger'>('releases');
  const [releases, setReleases] = useState<FiguringRelease[]>([]);
  const [ledger, setLedger] = useState<FiguringLedgerEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);
  const [rollbackBusyId, setRollbackBusyId] = useState<string | null>(null);
  const [rollbackConflicts, setRollbackConflicts] = useState<{
    releaseId: string;
    conflicts: FiguringConflict[];
  } | null>(null);

  const [unlockingId, setUnlockingId] = useState<string | null>(null);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [relList, ledList] = await Promise.all([api.listReleases(), api.getLedger()]);
      setReleases(relList);
      setLedger(ledList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load history and ledger.');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  async function handleRollback(releaseId: string, forceOverwriteConflicts = false) {
    setRollbackBusyId(releaseId);
    setError(null);
    setRollbackConflicts(null);
    try {
      const idempotencyKey = `rb-${releaseId}-${Date.now()}`;
      const res = await api.rollbackRelease(releaseId, {
        idempotencyKey,
        forceOverwriteConflicts,
      });
      setConfirmRollbackId(null);
      let latest = res.release;
      trackRelease(latest);
      if (latest.state === 'Deploying') {
        try {
          latest = await api.getRelease(latest.releaseId);
          trackRelease(latest);
        } catch {
          // Background poller will finish tracking
        }
      }
      if (latest.state === 'Published') {
        applyPublishedRelease(latest);
        void reloadManifestAndDraft({ preserveLocalEdits: true });
      }
      setActiveModal('publish');
    } catch (err) {
      if (err instanceof FiguringApiError && err.status === 409) {
        const conflicts = Array.isArray(err.details.conflicts)
          ? (err.details.conflicts as FiguringConflict[])
          : [];
        if (conflicts.length > 0) {
          setRollbackConflicts({ releaseId, conflicts });
          setRollbackBusyId(null);
          return;
        }
      }
      setError(err instanceof Error ? err.message : 'Rollback request failed.');
    } finally {
      setRollbackBusyId(null);
    }
  }

  async function handleUnlock(elementId: string) {
    setUnlockingId(elementId);
    setError(null);
    try {
      const res = await api.unlockLedgerEntry(elementId);
      setLedger((prev) => prev.map((item) => (item.elementId === elementId ? res.entry : item)));
      void reloadManifestAndDraft({ preserveLocalEdits: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlock ledger entry.');
    } finally {
      setUnlockingId(null);
    }
  }

  return (
    <div className="fg-modal-backdrop fg-modal-backdrop--drawer" role="presentation" onClick={onClose}>
      <aside
        className="fg-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fg-history-title"
        data-testid="figuring-history-drawer"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="fg-drawer__header">
          <div>
            <p className="fg-modal__kicker">OBSERVATORY LOG · AUDITABLE GIT HISTORY</p>
            <h2 id="fg-history-title" className="fg-modal__title">
              Releases &amp; Protected Ledger
            </h2>
          </div>
          <button type="button" className="fg-modal__close" onClick={onClose} aria-label="Close history drawer">
            ✕
          </button>
        </div>

        <div className="fg-drawer__tabs">
          <button
            type="button"
            className={`fg-drawer-tab ${tab === 'releases' ? 'fg-drawer-tab--active' : ''}`}
            data-testid="figuring-tab-releases"
            onClick={() => setTab('releases')}
          >
            Release History ({releases.length})
          </button>
          <button
            type="button"
            className={`fg-drawer-tab ${tab === 'ledger' ? 'fg-drawer-tab--active' : ''}`}
            data-testid="figuring-tab-ledger"
            onClick={() => setTab('ledger')}
          >
            Protected Copy Ledger ({ledger.length})
          </button>
        </div>

        <div className="fg-drawer__body">
          {error && (
            <div className="fg-alert fg-alert--error" role="alert">
              {error}
            </div>
          )}

          {rollbackConflicts && (
            <div className="fg-alert fg-alert--warn" role="alert">
              <strong>Newer changes detected on {rollbackConflicts.conflicts.length} element(s).</strong> You can
              confirm a forward rollback that overrides those newer values, or inspect the latest copy first.
              <div className="fg-conflict-actions" style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="btn btn--primary btn--xs"
                  onClick={() => void handleRollback(rollbackConflicts.releaseId, true)}
                >
                  Force forward rollback
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--xs"
                  onClick={() => setRollbackConflicts(null)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="fg-modal-empty" aria-busy="true">
              Loading observatory records…
            </div>
          ) : tab === 'releases' ? (
            releases.length === 0 ? (
              <div className="fg-modal-empty">
                No releases published yet. Enter Edit Mode, refine copy in place, and click Publish to record First
                Light.
              </div>
            ) : (
              <div className="fg-timeline" data-testid="figuring-release-list">
                {releases.map((rel) => {
                  const canRollback = rel.state === 'Published' && rel.edits.length > 0;
                  const isConfirming = confirmRollbackId === rel.releaseId;
                  return (
                    <article key={rel.releaseId} className="fg-release-card" data-release-id={rel.releaseId}>
                      <div className="fg-release-card__top">
                        <span className={`fg-state-pill fg-state-pill--${rel.state.toLowerCase()}`}>
                          {rel.state}
                        </span>
                        <span className="fg-release-card__time">
                          {new Date(rel.createdAt).toLocaleString()}
                        </span>
                      </div>

                      <h3 className="fg-release-card__summary">{rel.summary}</h3>

                      <div className="fg-release-card__meta">
                        {rel.commitSha && <code>{rel.commitSha.slice(0, 10)}</code>}
                        <span>{rel.edits.length} element(s)</span>
                        {rel.rollbackOfReleaseId && (
                          <span className="fg-pill">Rollback of {rel.rollbackOfReleaseId.slice(0, 8)}</span>
                        )}
                        {rel.verification?.ok && <span className="fg-verify-ok">✓ Live verified</span>}
                      </div>

                      <ul className="fg-release-edits">
                        {rel.edits.map((edit) => (
                          <li key={edit.elementId}>
                            <code>{edit.elementId}</code>: &ldquo;{edit.oldValue.slice(0, 42)}&rdquo; → &ldquo;
                            {edit.newValue.slice(0, 42)}&rdquo;
                          </li>
                        ))}
                      </ul>

                      {canRollback && (
                        <div className="fg-release-card__actions">
                          {isConfirming ? (
                            <>
                              <button
                                type="button"
                                className="btn btn--primary btn--xs"
                                data-testid={`figuring-confirm-rollback-${rel.releaseId}`}
                                disabled={rollbackBusyId === rel.releaseId}
                                onClick={() => void handleRollback(rel.releaseId, false)}
                              >
                                {rollbackBusyId === rel.releaseId ? 'Rolling back…' : 'Confirm forward rollback'}
                              </button>
                              <button
                                type="button"
                                className="btn btn--ghost btn--xs"
                                onClick={() => setConfirmRollbackId(null)}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn--secondary btn--xs"
                              data-testid="figuring-rollback-btn"
                              onClick={() => setConfirmRollbackId(rel.releaseId)}
                            >
                              Rollback this release
                            </button>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )
          ) : ledger.length === 0 ? (
            <div className="fg-modal-empty">
              No protected human-refined copy entries yet. Every published refinement is automatically recorded in{' '}
              <code>.figuring/ledger.json</code> to prevent accidental AI overwrites.
            </div>
          ) : (
            <div className="fg-timeline" data-testid="figuring-ledger-list">
              {ledger.map((entry) => (
                <article key={entry.elementId} className="fg-release-card">
                  <div className="fg-release-card__top">
                    <code>{entry.elementId}</code>
                    <span
                      className={`fg-state-pill ${
                        entry.status === 'protected'
                          ? 'fg-state-pill--published'
                          : 'fg-state-pill--draft'
                      }`}
                    >
                      {entry.status}
                    </span>
                  </div>
                  <p className="fg-ledger-preview">&ldquo;{entry.currentTextPreview}&rdquo;</p>
                  <div className="fg-release-card__meta">
                    <span className="fg-pill">{entry.pagePath}</span>
                    {entry.locale && <span className="fg-pill">{entry.locale.toUpperCase()}</span>}
                    <span>{entry.author}</span>
                    {entry.publishedSha && <code>{entry.publishedSha.slice(0, 8)}</code>}
                  </div>
                  {entry.status === 'protected' && (
                    <div className="fg-release-card__actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--xs"
                        data-testid={`figuring-unlock-${entry.elementId}`}
                        disabled={unlockingId === entry.elementId}
                        onClick={() => void handleUnlock(entry.elementId)}
                      >
                        {unlockingId === entry.elementId ? 'Unlocking…' : 'Unlock for AI edits'}
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
