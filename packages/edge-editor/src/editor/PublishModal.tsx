import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFiguringEditor } from './EditorContext';
import {
  FiguringApiError,
  type FiguringConflict,
  type FiguringDraftEdit,
  type FiguringPreviewResponse,
  type FiguringRelease,
} from './types';

interface PublishModalProps {
  onClose: () => void;
}

type ConflictChoice =
  | { mode: 'keep-mine' }
  | { mode: 'accept-remote' }
  | { mode: 'manual'; value: string };

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `pub-${crypto.randomUUID()}`;
  }
  return `pub-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function PublishModal({ onClose }: PublishModalProps) {
  const {
    api,
    branch,
    liveRelease,
    flushDraftSave,
    buildDraftPayload,
    applyExternalOverrides,
    reloadManifestAndDraft,
    trackRelease,
    applyPublishedRelease,
  } = useFiguringEditor();

  const [loadingPreview, setLoadingPreview] = useState<boolean>(true);
  const [preview, setPreview] = useState<FiguringPreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState<boolean>(true);
  const [summary, setSummary] = useState<string>('');

  const [conflicts, setConflicts] = useState<FiguringConflict[]>([]);
  const [conflictBaseSha, setConflictBaseSha] = useState<string | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, ConflictChoice>>({});

  const [publishing, setPublishing] = useState<boolean>(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [activeRelease, setActiveRelease] = useState<FiguringRelease | null>(liveRelease);

  const idempotencyKeyRef = useRef<string>(generateIdempotencyKey());

  // Sync liveRelease updates from background polling into the modal view
  useEffect(() => {
    if (liveRelease && (!activeRelease || activeRelease.releaseId === liveRelease.releaseId)) {
      setActiveRelease(liveRelease);
    }
  }, [liveRelease, activeRelease]);

  const loadPreview = useCallback(async () => {
    setLoadingPreview(true);
    setPreviewError(null);
    setPublishError(null);
    try {
      await flushDraftSave();
      const payload = buildDraftPayload();
      if (payload.edits.length === 0) {
        setPreview(null);
        setLoadingPreview(false);
        return;
      }
      const res = await api.previewRelease(payload.baseSha, payload.edits);
      setPreview(res);
      if (res.hasConflicts && res.conflicts.length > 0) {
        setConflicts(res.conflicts);
        setConflictBaseSha(res.remoteHeadSha);
        setResolutions({});
      } else {
        setConflicts([]);
        setConflictBaseSha(null);
      }
      const ids = payload.edits.map((e) => e.elementId);
      setSummary(
        ids.length === 1
          ? `Refine ${ids[0]}`
          : `Refine ${ids.length} copy elements across ${new Set(payload.edits.map((e) => e.pagePath)).size} route(s)`,
      );
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Failed to generate publish preview.');
    } finally {
      setLoadingPreview(false);
    }
  }, [api, buildDraftPayload, flushDraftSave]);

  useEffect(() => {
    // If we already have an in-flight or just-finished release to inspect and no pending edits, display it directly
    const payload = buildDraftPayload();
    if (liveRelease && payload.edits.length === 0) {
      setActiveRelease(liveRelease);
      setLoadingPreview(false);
      return;
    }
    setActiveRelease(null);
    void loadPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const allConflictsResolved = useMemo(() => {
    if (conflicts.length === 0) return true;
    return conflicts.every((c) => Boolean(resolutions[c.elementId]));
  }, [conflicts, resolutions]);

  async function handleConfirmPublish() {
    if (!preview || publishing) return;
    setPublishing(true);
    setPublishError(null);

    try {
      const payload = buildDraftPayload();
      let finalEdits: FiguringDraftEdit[] = [...payload.edits];
      let resolutionMode: 'strict' | 'keep-mine' = 'strict';
      let baseShaToSend = payload.baseSha;

      if (conflicts.length > 0) {
        const conflictMap = new Map(conflicts.map((c) => [c.elementId, c]));
        const nextDraftOverrides: Record<string, string | null> = {};
        const resolvedEdits: FiguringDraftEdit[] = [];

        for (const edit of finalEdits) {
          const conflict = conflictMap.get(edit.elementId);
          if (!conflict) {
            resolvedEdits.push(edit);
            continue;
          }
          const choice = resolutions[edit.elementId];
          if (!choice) {
            setPublishError(`Please resolve conflict for ${edit.elementId} before publishing.`);
            setPublishing(false);
            return;
          }
          if (choice.mode === 'accept-remote') {
            nextDraftOverrides[edit.elementId] = null;
          } else if (choice.mode === 'keep-mine') {
            resolvedEdits.push({ ...edit, oldValue: conflict.remoteValue });
          } else if (choice.mode === 'manual') {
            nextDraftOverrides[edit.elementId] = choice.value;
            if (choice.value !== conflict.remoteValue) {
              resolvedEdits.push({
                ...edit,
                oldValue: conflict.remoteValue,
                newValue: choice.value,
              });
            }
          }
        }

        if (Object.keys(nextDraftOverrides).length > 0) {
          applyExternalOverrides(nextDraftOverrides);
        }

        if (resolvedEdits.length === 0) {
          await reloadManifestAndDraft();
          setPublishing(false);
          onClose();
          return;
        }

        finalEdits = resolvedEdits;
        resolutionMode = 'keep-mine';
        if (conflictBaseSha) {
          baseShaToSend = conflictBaseSha;
        }
        idempotencyKeyRef.current = generateIdempotencyKey();
      }

      const result = await api.publishRelease({
        baseSha: baseShaToSend,
        edits: finalEdits,
        idempotencyKey: idempotencyKeyRef.current,
        summary: summary.trim() || undefined,
        resolution: resolutionMode,
      });

      setActiveRelease(result.release);
      trackRelease(result.release);

      if (result.release.state === 'Published') {
        applyPublishedRelease(result.release);
      } else if (result.release.state === 'Deploying') {
        // Trigger an immediate follow-up poll so fast test/edge verifiers transition promptly
        try {
          const polled = await api.getRelease(result.release.releaseId);
          setActiveRelease(polled);
          trackRelease(polled);
          if (polled.state === 'Published') {
            applyPublishedRelease(polled);
          }
        } catch {
          // Background poller in EditorContext will continue polling
        }
      }
    } catch (err) {
      if (err instanceof FiguringApiError && err.status === 409) {
        const remoteConflicts = Array.isArray(err.details.conflicts)
          ? (err.details.conflicts as FiguringConflict[])
          : [];
        if (remoteConflicts.length > 0) {
          setConflicts(remoteConflicts);
          if (typeof err.details.remoteHeadSha === 'string') {
            setConflictBaseSha(err.details.remoteHeadSha);
          }
          setResolutions({});
          setPublishError(
            'Remote copy changed before publish. Review each conflict below—your draft has been preserved.',
          );
          setPublishing(false);
          return;
        }
      }
      setPublishError(err instanceof Error ? err.message : 'Publish failed.');
    } finally {
      setPublishing(false);
    }
  }

  const releaseStateIndex = (() => {
    if (!activeRelease) return -1;
    if (activeRelease.state === 'Validating') return 0;
    if (activeRelease.state === 'Deploying') return 1;
    if (activeRelease.state === 'Published') return 2;
    return 1;
  })();

  return (
    <div className="fg-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="fg-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fg-publish-title"
        data-testid="figuring-publish-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="fg-modal__header">
          <div>
            <p className="fg-modal__kicker">FIRST LIGHT RELEASE · BRANCH {branch.toUpperCase()}</p>
            <h2 id="fg-publish-title" className="fg-modal__title">
              {activeRelease ? 'Deployment & Live Verification' : 'Review Changes Before Publishing'}
            </h2>
          </div>
          <button type="button" className="fg-modal__close" onClick={onClose} aria-label="Close publish dialog">
            ✕
          </button>
        </div>

        <div className="fg-modal__body">
          {activeRelease ? (
            <div className="fg-release-tracker" data-testid="figuring-release-tracker">
              <div className="fg-stepper">
                {['Validating', 'Deploying', 'Published'].map((step, idx) => {
                  const isCurrent = activeRelease.state === step;
                  const isComplete = releaseStateIndex > idx || activeRelease.state === 'Published';
                  const isError =
                    (activeRelease.state === 'Failed' || activeRelease.state === 'Conflict') && idx === 1;
                  return (
                    <div
                      key={step}
                      className={`fg-stepper__item ${isComplete ? 'fg-stepper__item--done' : ''} ${
                        isCurrent ? 'fg-stepper__item--active' : ''
                      } ${isError ? 'fg-stepper__item--error' : ''}`}
                    >
                      <span className="fg-stepper__dot">{isComplete ? '✓' : idx + 1}</span>
                      <span>{step}</span>
                    </div>
                  );
                })}
              </div>

              <div className="fg-release-meta">
                <div className="fg-release-meta__row">
                  <span>State</span>
                  <strong
                    className={`fg-state-pill fg-state-pill--${activeRelease.state.toLowerCase()}`}
                    data-testid="figuring-release-state"
                  >
                    {activeRelease.state}
                  </strong>
                </div>
                <div className="fg-release-meta__row">
                  <span>Release ID</span>
                  <code>{activeRelease.releaseId}</code>
                </div>
                {activeRelease.commitSha && (
                  <div className="fg-release-meta__row">
                    <span>Git Commit</span>
                    <code data-testid="figuring-release-commit">{activeRelease.commitSha}</code>
                  </div>
                )}
                {activeRelease.workflowRunUrl && (
                  <div className="fg-release-meta__row">
                    <span>Workflow</span>
                    <a
                      href={activeRelease.workflowRunUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="fg-inline-link"
                    >
                      View GitHub Actions run ↗
                    </a>
                  </div>
                )}
                {activeRelease.deploymentUrl && (
                  <div className="fg-release-meta__row">
                    <span>Live Origin</span>
                    <a
                      href={activeRelease.deploymentUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="fg-inline-link"
                    >
                      {activeRelease.deploymentUrl} ↗
                    </a>
                  </div>
                )}
              </div>

              {activeRelease.errorMessage && (
                <div className="fg-alert fg-alert--error" role="alert">
                  <strong>{activeRelease.errorCode ?? 'ERROR'}:</strong> {activeRelease.errorMessage}
                </div>
              )}

              {activeRelease.verification && (
                <div className="fg-verify-box" data-testid="figuring-verification-panel">
                  <div className="fg-verify-box__header">
                    <span>Null Test · Live Deployment Verification</span>
                    <span className={activeRelease.verification.ok ? 'fg-verify-ok' : 'fg-verify-fail'}>
                      {activeRelease.verification.ok
                        ? window.location.pathname.startsWith('/zh')
                          ? '初光已成，线上校验通过。'
                          : 'First Light achieved.'
                        : 'Verification pending / failed'}
                    </span>
                  </div>
                  {Array.isArray(activeRelease.verification.checks) &&
                    activeRelease.verification.checks.length > 0 && (
                      <ul className="fg-verify-list">
                        {activeRelease.verification.checks.map((chk, idx) => (
                          <li key={`${chk.target ?? chk.elementId ?? chk.name ?? idx}-${idx}`} className="fg-verify-item">
                            <span className={chk.ok ? 'fg-verify-ok' : 'fg-verify-fail'}>
                              {chk.ok ? '✓' : '✕'}
                            </span>
                            <code>{chk.target ?? chk.elementId ?? chk.pagePath ?? chk.name ?? 'check'}</code>
                            <span className="fg-verify-item__detail">
                              {chk.detail ?? (chk.pagePath ? `${chk.pagePath} verified` : 'Verified')}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                </div>
              )}
            </div>
          ) : loadingPreview ? (
            <div className="fg-modal-empty" aria-busy="true">
              {window.location.pathname.startsWith('/zh')
                ? '正在执行零位检验 · 计算 AST 源码差异…'
                : 'Running Null Test · Computing deterministic AST diff…'}
            </div>
          ) : previewError ? (
            <div className="fg-alert fg-alert--error" role="alert">
              {previewError}
            </div>
          ) : !preview || preview.changes.filter((c) => c.changed).length === 0 ? (
            <div className="fg-modal-empty">
              {window.location.pathname.startsWith('/zh')
                ? '镜面归零，暂无未发布修改。'
                : 'Glass is true. No aberrations found.'}
            </div>
          ) : (
            <>
              {conflicts.length > 0 && (
                <div className="fg-conflicts" data-testid="figuring-conflict-resolver">
                  <div className="fg-alert fg-alert--warn" role="alert">
                    <strong>Concurrent edits detected ({conflicts.length}).</strong> Your draft is preserved side by
                    side with the latest remote copy. Choose how to resolve each element—Figuring will never silently
                    overwrite remote edits.
                  </div>

                  {conflicts.map((conflict) => {
                    const choice = resolutions[conflict.elementId];
                    return (
                      <div key={conflict.elementId} className="fg-conflict-card">
                        <div className="fg-conflict-card__head">
                          <code>{conflict.elementId}</code>
                          <span className="fg-pill">{conflict.pagePath}</span>
                        </div>
                        <div className="fg-conflict-cols">
                          <div className="fg-conflict-col">
                            <span className="fg-conflict-col__label">Your Draft</span>
                            <p className="fg-conflict-col__text">{conflict.localValue}</p>
                          </div>
                          <div className="fg-conflict-col">
                            <span className="fg-conflict-col__label">Latest Remote</span>
                            <p className="fg-conflict-col__text">{conflict.remoteValue}</p>
                          </div>
                        </div>
                        <div className="fg-conflict-actions">
                          <button
                            type="button"
                            className={`fg-dock-chip ${choice?.mode === 'keep-mine' ? 'fg-dock-chip--active' : ''}`}
                            data-testid={`conflict-keep-${conflict.elementId}`}
                            onClick={() =>
                              setResolutions((prev) => ({
                                ...prev,
                                [conflict.elementId]: { mode: 'keep-mine' },
                              }))
                            }
                          >
                            Keep mine
                          </button>
                          <button
                            type="button"
                            className={`fg-dock-chip ${choice?.mode === 'accept-remote' ? 'fg-dock-chip--active' : ''}`}
                            data-testid={`conflict-remote-${conflict.elementId}`}
                            onClick={() =>
                              setResolutions((prev) => ({
                                ...prev,
                                [conflict.elementId]: { mode: 'accept-remote' },
                              }))
                            }
                          >
                            Accept remote
                          </button>
                          <button
                            type="button"
                            className={`fg-dock-chip ${choice?.mode === 'manual' ? 'fg-dock-chip--active' : ''}`}
                            data-testid={`conflict-manual-${conflict.elementId}`}
                            onClick={() =>
                              setResolutions((prev) => ({
                                ...prev,
                                [conflict.elementId]: {
                                  mode: 'manual',
                                  value: choice?.mode === 'manual' ? choice.value : conflict.localValue,
                                },
                              }))
                            }
                          >
                            Edit manually
                          </button>
                        </div>
                        {choice?.mode === 'manual' && (
                          <textarea
                            className="fg-conflict-textarea"
                            rows={2}
                            value={choice.value}
                            onChange={(e) =>
                              setResolutions((prev) => ({
                                ...prev,
                                [conflict.elementId]: { mode: 'manual', value: e.target.value },
                              }))
                            }
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="fg-changes-list" data-testid="figuring-preview-changes">
                <p className="fg-section-label">
                  Changed elements ({preview.changes.filter((c) => c.changed).length})
                </p>
                {preview.changes
                  .filter((c) => c.changed)
                  .map((change) => (
                    <div key={change.elementId} className="fg-change-card">
                      <div className="fg-change-card__meta">
                        <code>{change.elementId}</code>
                        <div className="fg-change-card__tags">
                          <span className="fg-pill">{change.pagePath}</span>
                          {change.locale && <span className="fg-pill">{change.locale.toUpperCase()}</span>}
                        </div>
                      </div>
                      <div className="fg-change-card__diff">
                        <div className="fg-change-old">
                          <span className="fg-change-sign">−</span>
                          <span>{change.oldValue}</span>
                        </div>
                        <div className="fg-change-new">
                          <span className="fg-change-sign">+</span>
                          <span>{change.newValue}</span>
                        </div>
                      </div>
                    </div>
                  ))}
              </div>

              <div className="fg-summary-field">
                <label htmlFor="fg-release-summary" className="fg-section-label">
                  Commit summary
                </label>
                <input
                  id="fg-release-summary"
                  type="text"
                  className="fg-input"
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  maxLength={140}
                />
              </div>

              {preview.diffs.length > 0 && (
                <div className="fg-diff-section">
                  <button
                    type="button"
                    className="fg-diff-toggle"
                    onClick={() => setShowDiff((v) => !v)}
                    aria-expanded={showDiff}
                  >
                    <span>{showDiff ? '▾' : '▸'} Unified AST Diff</span>
                    <span className="fg-pill">
                      +{preview.diffs.reduce((acc, d) => acc + d.additions, 0)} / −
                      {preview.diffs.reduce((acc, d) => acc + d.deletions, 0)}
                    </span>
                  </button>
                  {showDiff && (
                    <div className="fg-diff-pre-wrap" data-testid="figuring-publish-diff">
                      {preview.diffs.map((fileDiff) => (
                        <div key={fileDiff.file} className="fg-diff-block">
                          <div className="fg-diff-block__file">{fileDiff.file}</div>
                          <pre className="fg-diff-pre">{fileDiff.unifiedText}</pre>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {publishError && (
                <div className="fg-alert fg-alert--error" role="alert">
                  {publishError}
                </div>
              )}
            </>
          )}
        </div>

        <div className="fg-modal__footer">
          {activeRelease ? (
            <>
              {activeRelease.state === 'Published' && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => window.location.reload()}
                >
                  Reload live page
                </button>
              )}
              <button
                type="button"
                className="btn btn--primary btn--sm"
                data-testid="figuring-publish-done"
                onClick={() => {
                  if (activeRelease.state === 'Published' || activeRelease.state === 'Failed') {
                    trackRelease(null);
                  }
                  onClose();
                }}
              >
                {activeRelease.state === 'Deploying' ? 'Track in background' : 'Done'}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--ghost btn--sm" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--rouge btn--sm"
                data-testid="figuring-confirm-publish"
                disabled={loadingPreview || publishing || !preview || !allConflictsResolved}
                onClick={() => void handleConfirmPublish()}
              >
                {publishing
                  ? window.location.pathname.startsWith('/zh')
                    ? '正在蘸粉修形 · 写入 AST 补丁…'
                    : 'Applying rouge · Patching AST...'
                  : window.location.pathname.startsWith('/zh')
                    ? '确认并发布初光'
                    : 'Confirm & Publish · First Light'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
