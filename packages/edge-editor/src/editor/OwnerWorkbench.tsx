import { useEffect, useState } from 'react';
import { navigateTo } from '../router';
import { useFiguringEditor } from './EditorContext';
import { PublishModal } from './PublishModal';
import { HistoryDrawer } from './HistoryDrawer';

export default function OwnerWorkbench() {
  const {
    owner,
    entitlement,
    branding,
    editMode,
    viewport,
    editCount,
    activeElementId,
    saveStatus,
    saveError,
    canUndo,
    canRedo,
    activeModal,
    liveRelease,
    manifestLoading,
    manifestError,
    toggleEditMode,
    setViewport,
    setActiveModal,
    isModified,
    revertElement,
    undo,
    redo,
    discardDraft,
    signOut,
  } = useFiguringEditor();

  const [currentPath, setCurrentPath] = useState<string>(() => window.location.pathname || '/');

  useEffect(() => {
    const onPop = () => setCurrentPath(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Global Cmd/Ctrl+Z and Cmd/Ctrl+Shift+Z shortcuts when not actively inside an editable field
  useEffect(() => {
    if (!editMode || activeModal !== 'none') return;
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          redo();
        } else {
          undo();
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editMode, activeModal, undo, redo]);

  const isZh = currentPath.startsWith('/zh');

  const draftStatusText = (() => {
    if (manifestLoading) return isZh ? '正在读取清单…' : 'Loading manifest…';
    if (manifestError) return isZh ? '清单加载失败' : 'Manifest error';
    if (saveStatus === 'saving') return isZh ? '正在蘸粉修形 · 写入 AST 补丁…' : 'Applying rouge · Patching AST...';
    if (saveStatus === 'error') return saveError ? `Draft error: ${saveError}` : 'Draft save failed';
    if (saveStatus === 'saved' && editCount > 0) return isZh ? '草稿已保存 (Draft saved)' : 'Draft saved';
    if (editCount > 0) return isZh ? `${editCount} 处待发布` : `${editCount} unsaved`;
    return isZh ? '镜面归零，暂无未发布修改。' : 'Glass is true. No aberrations found.';
  })();

  const activeIsModified = activeElementId ? isModified(activeElementId) : false;

  return (
    <>
      <div className="fg-dock-wrap" data-testid="figuring-owner-dock" role="region" aria-label="Figuring Owner Workbench">
        {editMode && activeElementId && (
          <div className="fg-active-pill" data-testid="figuring-active-pill">
            <span className="fg-active-pill__dot" aria-hidden="true" />
            <code className="fg-active-pill__id">{activeElementId}</code>
            {activeIsModified && (
              <button
                type="button"
                className="fg-active-pill__btn"
                data-testid="figuring-revert-element"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => revertElement(activeElementId)}
              >
                {isZh ? '还原该处' : 'Revert element'}
              </button>
            )}
            <span className="fg-active-pill__hint">Esc cancels · Enter finishes</span>
          </div>
        )}

        {liveRelease && activeModal === 'none' && (
          <div
            className={`fg-release-banner fg-release-banner--${liveRelease.state.toLowerCase()}`}
            data-testid="figuring-live-release-banner"
          >
            <span className="fg-release-banner__state">{liveRelease.state}</span>
            <span className="fg-release-banner__text">
              {liveRelease.state === 'Published'
                ? isZh
                  ? '初光已成，线上校验通过。'
                  : 'First Light achieved.'
                : `${liveRelease.commitSha ? `${liveRelease.commitSha.slice(0, 8)} · ` : ''}${liveRelease.summary}`}
            </span>
            <button
              type="button"
              className="fg-dock-btn fg-dock-btn--xs"
              onClick={() => setActiveModal('publish')}
            >
              Inspect
            </button>
          </div>
        )}

        <div className="fg-dock">
          <div className="fg-dock__group">
            <span className="fg-dock__owner" title={owner?.email ?? 'Owner'}>
              <span className="fg-dock__star" aria-hidden="true">✦</span>
              <span className="fg-dock__owner-label" data-testid="figuring-studio-label">
                {entitlement?.licensed && entitlement.studioName !== 'Figuring'
                  ? entitlement.studioName
                  : 'Owner'}
              </span>
            </span>

            <button
              type="button"
              className={`fg-dock-toggle ${editMode ? 'fg-dock-toggle--on' : ''}`}
              data-testid="figuring-edit-toggle"
              aria-pressed={editMode}
              onClick={toggleEditMode}
            >
              <span className="fg-dock-toggle__knob" aria-hidden="true" />
              <span>{editMode ? 'Editing' : 'Edit Mode'}</span>
            </button>
          </div>

          {editMode && (
            <>
              <span className="fg-dock__sep" aria-hidden="true" />

              <div className="fg-dock__group fg-dock__pages" role="group" aria-label="Switch editable page">
                {[
                  { path: '/', label: 'EN', id: 'en' },
                  { path: '/zh', label: '中文', id: 'zh' },
                  { path: isZh ? '/zh/manifesto' : '/manifesto', label: isZh ? '宣言' : 'Manifesto', id: 'manifesto' },
                  { path: isZh ? '/zh/privacy' : '/privacy', label: 'Privacy', id: 'privacy' },
                  { path: isZh ? '/zh/terms' : '/terms', label: 'Terms', id: 'terms' },
                ].map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`fg-dock-chip ${currentPath === item.path ? 'fg-dock-chip--active' : ''}`}
                    data-testid={`figuring-nav-${item.id}`}
                    onClick={() => {
                      navigateTo(item.path);
                      setCurrentPath(item.path);
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <span className="fg-dock__sep" aria-hidden="true" />

              <div className="fg-dock__group" role="group" aria-label="Viewport preview">
                <button
                  type="button"
                  className={`fg-dock-chip ${viewport === 'desktop' ? 'fg-dock-chip--active' : ''}`}
                  data-testid="figuring-viewport-desktop"
                  aria-pressed={viewport === 'desktop'}
                  onClick={() => setViewport('desktop')}
                >
                  Desktop
                </button>
                <button
                  type="button"
                  className={`fg-dock-chip ${viewport === 'mobile' ? 'fg-dock-chip--active' : ''}`}
                  data-testid="figuring-viewport-mobile"
                  aria-pressed={viewport === 'mobile'}
                  onClick={() => setViewport('mobile')}
                >
                  Mobile
                </button>
              </div>

              <span className="fg-dock__sep" aria-hidden="true" />

              <div className="fg-dock__group">
                <button
                  type="button"
                  className="fg-dock-btn"
                  data-testid="figuring-undo"
                  disabled={!canUndo}
                  onClick={undo}
                  title="Undo"
                >
                  Undo
                </button>
                <button
                  type="button"
                  className="fg-dock-btn"
                  data-testid="figuring-redo"
                  disabled={!canRedo}
                  onClick={redo}
                  title="Redo"
                >
                  Redo
                </button>
                <button
                  type="button"
                  className="fg-dock-btn"
                  data-testid="figuring-discard"
                  disabled={editCount === 0}
                  onClick={() => void discardDraft()}
                >
                  Discard
                </button>
              </div>
            </>
          )}

          <span className="fg-dock__sep" aria-hidden="true" />

          <div className="fg-dock__group">
            <span
              className={`fg-dock__status fg-dock__status--${saveStatus}`}
              data-testid="figuring-draft-status"
              role="status"
            >
              {editCount > 0 && (
                <span className="fg-dock__badge" data-testid="figuring-edit-count">
                  {editCount}
                </span>
              )}
              <span>{draftStatusText}</span>
            </span>

            {editMode && (
              <button
                type="button"
                className="fg-dock-btn fg-dock-btn--publish"
                data-testid="figuring-open-publish"
                disabled={editCount === 0}
                onClick={() => setActiveModal('publish')}
              >
                Publish
              </button>
            )}

            <button
              type="button"
              className="fg-dock-btn"
              data-testid="figuring-open-history"
              onClick={() => setActiveModal('history')}
            >
              History
            </button>


            <button
              type="button"
              className="fg-dock-btn fg-dock-btn--quiet"
              data-testid="figuring-sign-out"
              onClick={() => void signOut()}
            >
              Sign out
            </button>
          </div>

          {(entitlement ? entitlement.attributionBadgeRequired : branding.attributionBadgeRequired) && (
            <a
              href={entitlement?.attributionBadgeHref ?? branding.attributionBadgeHref}
              target="_blank"
              rel="noreferrer"
              className="fg-attribution-badge"
              data-testid="figuring-attribution-badge"
            >
              {entitlement?.attributionBadgeText ?? branding.attributionBadgeText}
            </a>
          )}
        </div>
      </div>

      {activeModal === 'publish' && <PublishModal onClose={() => setActiveModal('none')} />}
      {activeModal === 'history' && <HistoryDrawer onClose={() => setActiveModal('none')} />}
    </>
  );
}
