import React, {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createFiguringApiClient, type FiguringApiClient } from './api';
import { getCopyValueById, inferLocaleFromId, inferPagePathFromId } from './copyTree';
import type {
  DraftSaveStatus,
  FiguringDraftEdit,
  FiguringEntitlement,
  FiguringManifestResponse,
  FiguringOwner,
  FiguringPublicBranding,
  FiguringRelease,
  PreviewViewport,
} from './types';

// Lazy-loaded strictly for authenticated site owners; never downloaded by public visitors.
const OwnerWorkbench = lazy(() => import('./OwnerWorkbench'));

const MAX_UNDO_STEPS = 80;
const DRAFT_AUTOSAVE_DEBOUNCE_MS = 550;

const DEFAULT_PUBLIC_BRANDING: FiguringPublicBranding = {
  studioName: 'Figuring',
  attributionBadgeRequired: true,
  attributionBadgeText: 'Figured with Figuring',
  attributionBadgeHref: 'https://figuring.dev/?ref=badge',
};

export type AuthState = 'checking' | 'visitor' | 'owner';
export type ActiveModal = 'none' | 'publish' | 'history';

export interface FiguringEditorContextValue {
  api: FiguringApiClient;
  authState: AuthState;
  owner: FiguringOwner | null;
  entitlement: FiguringEntitlement | null;
  branding: FiguringPublicBranding;
  siteId: string;
  siteName: string;
  branch: string;
  editMode: boolean;
  viewport: PreviewViewport;
  manifest: FiguringManifestResponse | null;
  manifestLoading: boolean;
  manifestError: string | null;
  edits: Record<string, string>;
  editCount: number;
  activeElementId: string | null;
  saveStatus: DraftSaveStatus;
  saveError: string | null;
  canUndo: boolean;
  canRedo: boolean;
  syncNonce: number;
  activeModal: ActiveModal;
  liveRelease: FiguringRelease | null;

  refreshAuth: (options?: { autoEnterEditMode?: boolean }) => Promise<boolean>;
  signOut: () => Promise<void>;
  setEditMode: (next: boolean) => void;
  toggleEditMode: () => void;
  setViewport: (next: PreviewViewport) => void;
  setActiveModal: (next: ActiveModal) => void;
  setActiveElementId: (id: string | null) => void;

  getBaseText: (id: string) => string;
  getDisplayText: (id: string) => string;
  isModified: (id: string) => boolean;
  isProtected: (id: string) => boolean;

  beginElementSession: (id: string) => void;
  updateElementText: (id: string, nextText: string) => void;
  endElementSession: (id: string) => void;
  revertElement: (id: string) => void;
  applyExternalOverrides: (updates: Record<string, string | null>) => void;
  undo: () => void;
  redo: () => void;
  discardDraft: () => Promise<void>;
  flushDraftSave: () => Promise<void>;
  buildDraftPayload: () => { baseSha: string; edits: FiguringDraftEdit[] };
  reloadManifestAndDraft: (options?: { preserveLocalEdits?: boolean }) => Promise<void>;
  trackRelease: (release: FiguringRelease | null) => void;
  applyPublishedRelease: (release: FiguringRelease) => void;
}

const FiguringEditorContext = createContext<FiguringEditorContextValue | null>(null);

export interface FiguringEditorProviderProps {
  apiBase?: string;
  copyTree: Record<string, unknown>;
  children: React.ReactNode;
}

function shallowEqualRecord(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export function FiguringEditorProvider({
  apiBase = '/api/figuring',
  copyTree,
  children,
}: FiguringEditorProviderProps) {
  const api = useMemo(() => createFiguringApiClient(apiBase), [apiBase]);

  const [authState, setAuthState] = useState<AuthState>('checking');
  const [owner, setOwner] = useState<FiguringOwner | null>(null);
  const [entitlement, setEntitlement] = useState<FiguringEntitlement | null>(null);
  const [branding, setBranding] = useState<FiguringPublicBranding>(DEFAULT_PUBLIC_BRANDING);
  const [siteId, setSiteId] = useState<string>('figuring-web');
  const [siteName, setSiteName] = useState<string>('Figuring');
  const [branch, setBranch] = useState<string>('main');

  const [editMode, setEditModeState] = useState<boolean>(false);
  const [viewport, setViewport] = useState<PreviewViewport>('desktop');
  const [activeModal, setActiveModal] = useState<ActiveModal>('none');
  const [activeElementId, setActiveElementId] = useState<string | null>(null);

  const [manifest, setManifest] = useState<FiguringManifestResponse | null>(null);
  const [manifestLoading, setManifestLoading] = useState<boolean>(false);
  const [manifestError, setManifestError] = useState<string | null>(null);

  // Published copy overrides applied during the current tab session after Publish/Rollback
  const [publishedOverrides, setPublishedOverrides] = useState<Record<string, string>>({});

  // Pending draft edits (elementId -> newText)
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [undoStack, setUndoStack] = useState<Array<Record<string, string>>>([]);
  const [redoStack, setRedoStack] = useState<Array<Record<string, string>>>([]);
  const [syncNonce, setSyncNonce] = useState<number>(0);

  const [saveStatus, setSaveStatus] = useState<DraftSaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [liveRelease, setLiveRelease] = useState<FiguringRelease | null>(null);

  const editsRef = useRef<Record<string, string>>(edits);
  editsRef.current = edits;
  const manifestRef = useRef<FiguringManifestResponse | null>(manifest);
  manifestRef.current = manifest;

  // Tracks per-focus typing session so consecutive keystrokes coalesce into one undo step
  const sessionSnapshotRef = useRef<{ elementId: string; snapshot: Record<string, string>; pushed: boolean } | null>(
    null,
  );
  const saveTimerRef = useRef<number | null>(null);
  const dirtySinceLastSaveRef = useRef<boolean>(false);

  const getBaseText = useCallback(
    (id: string): string => {
      if (Object.prototype.hasOwnProperty.call(publishedOverrides, id)) {
        return publishedOverrides[id];
      }
      const manifestEntry = manifest?.entries[id];
      if (manifestEntry) {
        return manifestEntry.text;
      }
      return getCopyValueById(copyTree, id);
    },
    [copyTree, manifest, publishedOverrides],
  );

  const getDisplayText = useCallback(
    (id: string): string => {
      if (authState === 'owner' && Object.prototype.hasOwnProperty.call(edits, id)) {
        return edits[id];
      }
      return getBaseText(id);
    },
    [authState, edits, getBaseText],
  );

  const isModified = useCallback(
    (id: string): boolean => {
      return Object.prototype.hasOwnProperty.call(edits, id) && edits[id] !== getBaseText(id);
    },
    [edits, getBaseText],
  );

  const isProtected = useCallback(
    (id: string): boolean => {
      return Boolean(manifest?.entries[id]?.protected);
    },
    [manifest],
  );

  const buildDraftPayloadFrom = useCallback(
    (currentEdits: Record<string, string>, currentManifest: FiguringManifestResponse | null) => {
      const baseSha = currentManifest?.baseSha ?? 'local-base';
      const list: FiguringDraftEdit[] = [];
      for (const [elementId, newValue] of Object.entries(currentEdits)) {
        const entry = currentManifest?.entries[elementId];
        const oldValue =
          Object.prototype.hasOwnProperty.call(publishedOverrides, elementId)
            ? publishedOverrides[elementId]
            : entry
              ? entry.text
              : getCopyValueById(copyTree, elementId);
        if (newValue === oldValue) continue;
        list.push({
          elementId,
          pagePath: entry?.pagePath ?? inferPagePathFromId(elementId),
          locale: entry?.locale ?? inferLocaleFromId(elementId),
          oldValue,
          newValue,
        });
      }
      return { baseSha, edits: list };
    },
    [copyTree, publishedOverrides],
  );

  const buildDraftPayload = useCallback(() => {
    return buildDraftPayloadFrom(editsRef.current, manifestRef.current);
  }, [buildDraftPayloadFrom]);

  const persistDraftNow = useCallback(
    async (snapshotEdits: Record<string, string>) => {
      if (authState !== 'owner') return;
      const currentManifest = manifestRef.current;
      if (!currentManifest) return;

      const payload = buildDraftPayloadFrom(snapshotEdits, currentManifest);
      setSaveStatus('saving');
      setSaveError(null);
      try {
        if (payload.edits.length === 0) {
          await api.deleteDraft();
        } else {
          await api.saveDraft(payload.baseSha, payload.edits);
        }
        dirtySinceLastSaveRef.current = false;
        setSaveStatus('saved');
      } catch (err) {
        setSaveStatus('error');
        setSaveError(err instanceof Error ? err.message : 'Failed to save draft.');
      }
    },
    [api, authState, buildDraftPayloadFrom],
  );

  const scheduleDraftSave = useCallback(() => {
    dirtySinceLastSaveRef.current = true;
    setSaveStatus('saving');
    setSaveError(null);
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void persistDraftNow(editsRef.current);
    }, DRAFT_AUTOSAVE_DEBOUNCE_MS);
  }, [persistDraftNow]);

  const flushDraftSave = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (dirtySinceLastSaveRef.current) {
      await persistDraftNow(editsRef.current);
    }
  }, [persistDraftNow]);

  const reloadManifestAndDraft = useCallback(
    async (options?: { preserveLocalEdits?: boolean }) => {
      setManifestLoading(true);
      setManifestError(null);
      try {
        const [manifestRes, draftRes] = await Promise.all([api.getManifest(), api.getDraft()]);
        setManifest(manifestRes);
        manifestRef.current = manifestRes;
        setSiteId(manifestRes.siteId);
        setSiteName(manifestRes.siteName);
        setBranch(manifestRes.branch);
        if (manifestRes.entitlement) {
          setEntitlement(manifestRes.entitlement);
          setBranding({
            studioName: manifestRes.entitlement.studioName,
            attributionBadgeRequired: manifestRes.entitlement.attributionBadgeRequired,
            attributionBadgeText: manifestRes.entitlement.attributionBadgeText,
            attributionBadgeHref: manifestRes.entitlement.attributionBadgeHref,
          });
        }

        if (!options?.preserveLocalEdits) {
          const restored: Record<string, string> = {};
          if (draftRes && Array.isArray(draftRes.edits)) {
            for (const item of draftRes.edits) {
              const entry = manifestRes.entries[item.elementId];
              const baseVal = entry ? entry.text : getCopyValueById(copyTree, item.elementId);
              if (typeof item.newValue === 'string' && item.newValue !== baseVal) {
                restored[item.elementId] = item.newValue;
              }
            }
          }
          setEdits(restored);
          editsRef.current = restored;
          setUndoStack([]);
          setRedoStack([]);
          setSyncNonce((n) => n + 1);
          dirtySinceLastSaveRef.current = false;
          setSaveStatus(Object.keys(restored).length > 0 ? 'saved' : 'idle');
        }
      } catch (err) {
        setManifestError(err instanceof Error ? err.message : 'Failed to load site manifest.');
      } finally {
        setManifestLoading(false);
      }
    },
    [api, copyTree],
  );

  const refreshAuth = useCallback(
    async (options?: { autoEnterEditMode?: boolean }): Promise<boolean> => {
      const me = await api.getMe();
      if (me.branding) {
        setBranding(me.branding);
      }
      if (me.authenticated && me.owner) {
        setAuthState('owner');
        setOwner(me.owner);
        if (me.entitlement) {
          setEntitlement(me.entitlement);
          setBranding({
            studioName: me.entitlement.studioName,
            attributionBadgeRequired: me.entitlement.attributionBadgeRequired,
            attributionBadgeText: me.entitlement.attributionBadgeText,
            attributionBadgeHref: me.entitlement.attributionBadgeHref,
          });
        }
        if (me.siteId) setSiteId(me.siteId);
        if (me.siteName) setSiteName(me.siteName);
        if (me.branch) setBranch(me.branch);
        if (options?.autoEnterEditMode) {
          setEditModeState(true);
        }
        return true;
      }
      setAuthState('visitor');
      setOwner(null);
      setEntitlement(null);
      setEditModeState(false);
      setViewport('desktop');
      setActiveModal('none');
      return false;
    },
    [api],
  );

  useEffect(() => {
    void refreshAuth().then((isOwner) => {
      if (isOwner) {
        // Quietly load manifest & any saved server draft so the dock counter reflects pending edits immediately
        void reloadManifestAndDraft();
        const params = new URLSearchParams(window.location.search);
        if (params.get('edit') === '1') {
          setEditModeState(true);
        }
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, []);

  const setEditMode = useCallback(
    (next: boolean) => {
      if (authState !== 'owner') return;
      setEditModeState(next);
      if (next) {
        if (!manifestRef.current) {
          void reloadManifestAndDraft();
        }
      } else {
        setActiveElementId(null);
        setViewport('desktop');
      }
    },
    [authState, reloadManifestAndDraft],
  );

  const toggleEditMode = useCallback(() => {
    setEditMode(!editMode);
  }, [editMode, setEditMode]);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Clear local session state even if network hiccups
    }
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setAuthState('visitor');
    setOwner(null);
    setEditModeState(false);
    setViewport('desktop');
    setActiveModal('none');
    setActiveElementId(null);
    setManifest(null);
    manifestRef.current = null;
    setEdits({});
    editsRef.current = {};
    setUndoStack([]);
    setRedoStack([]);
    setLiveRelease(null);
    setSaveStatus('idle');
    setSyncNonce((n) => n + 1);
  }, [api]);

  const beginElementSession = useCallback((id: string) => {
    setActiveElementId(id);
    if (sessionSnapshotRef.current?.elementId !== id) {
      sessionSnapshotRef.current = {
        elementId: id,
        snapshot: { ...editsRef.current },
        pushed: false,
      };
    }
  }, []);

  const updateElementText = useCallback(
    (id: string, nextText: string) => {
      const baseText = getBaseText(id);
      const current = editsRef.current;
      const next: Record<string, string> = { ...current };
      if (nextText === baseText) {
        delete next[id];
      } else {
        next[id] = nextText;
      }

      if (shallowEqualRecord(current, next)) {
        return;
      }

      // Push pre-session snapshot once per focused element edit turn
      const session = sessionSnapshotRef.current;
      if (session && session.elementId === id) {
        if (!session.pushed) {
          session.pushed = true;
          const prevSnap = session.snapshot;
          setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), prevSnap]);
          setRedoStack([]);
        }
      } else {
        const prevSnap = { ...current };
        setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), prevSnap]);
        setRedoStack([]);
      }

      setEdits(next);
      editsRef.current = next;
      scheduleDraftSave();
    },
    [getBaseText, scheduleDraftSave],
  );

  const endElementSession = useCallback((id: string) => {
    if (sessionSnapshotRef.current?.elementId === id) {
      sessionSnapshotRef.current = null;
    }
    setActiveElementId((cur) => (cur === id ? null : cur));
  }, []);

  const revertElement = useCallback(
    (id: string) => {
      const current = editsRef.current;
      if (!Object.prototype.hasOwnProperty.call(current, id)) return;
      const prevSnap = { ...current };
      const next = { ...current };
      delete next[id];
      sessionSnapshotRef.current = null;
      setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), prevSnap]);
      setRedoStack([]);
      setEdits(next);
      editsRef.current = next;
      setSyncNonce((n) => n + 1);
      scheduleDraftSave();
    },
    [scheduleDraftSave],
  );

  const applyExternalOverrides = useCallback(
    (updates: Record<string, string | null>) => {
      const current = editsRef.current;
      const next = { ...current };
      for (const [id, val] of Object.entries(updates)) {
        const baseText = getBaseText(id);
        if (val === null || val === baseText) {
          delete next[id];
        } else {
          next[id] = val;
        }
      }
      if (shallowEqualRecord(current, next)) return;
      sessionSnapshotRef.current = null;
      setUndoStack((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), { ...current }]);
      setRedoStack([]);
      setEdits(next);
      editsRef.current = next;
      setSyncNonce((n) => n + 1);
      scheduleDraftSave();
    },
    [getBaseText, scheduleDraftSave],
  );

  const undo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1];
      const current = { ...editsRef.current };
      sessionSnapshotRef.current = null;
      setRedoStack((r) => [...r.slice(-(MAX_UNDO_STEPS - 1)), current]);
      setEdits(previous);
      editsRef.current = previous;
      setSyncNonce((n) => n + 1);
      scheduleDraftSave();
      return stack.slice(0, -1);
    });
  }, [scheduleDraftSave]);

  const redo = useCallback(() => {
    setRedoStack((stack) => {
      if (stack.length === 0) return stack;
      const restored = stack[stack.length - 1];
      const current = { ...editsRef.current };
      sessionSnapshotRef.current = null;
      setUndoStack((u) => [...u.slice(-(MAX_UNDO_STEPS - 1)), current]);
      setEdits(restored);
      editsRef.current = restored;
      setSyncNonce((n) => n + 1);
      scheduleDraftSave();
      return stack.slice(0, -1);
    });
  }, [scheduleDraftSave]);

  const discardDraft = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    sessionSnapshotRef.current = null;
    setEdits({});
    editsRef.current = {};
    setUndoStack([]);
    setRedoStack([]);
    setActiveElementId(null);
    setSyncNonce((n) => n + 1);
    dirtySinceLastSaveRef.current = false;
    setSaveStatus('saving');
    try {
      await api.deleteDraft();
      setSaveStatus('idle');
    } catch (err) {
      setSaveStatus('error');
      setSaveError(err instanceof Error ? err.message : 'Failed to discard draft.');
    }
  }, [api]);

  const applyPublishedRelease = useCallback((release: FiguringRelease) => {
    const nextOverrides: Record<string, string> = {};
    for (const edit of release.edits) {
      nextOverrides[edit.elementId] = edit.newValue;
    }
    setPublishedOverrides((prev) => ({ ...prev, ...nextOverrides }));
    setEdits((prev) => {
      const next = { ...prev };
      for (const edit of release.edits) {
        if (next[edit.elementId] === edit.newValue) {
          delete next[edit.elementId];
        }
      }
      editsRef.current = next;
      return next;
    });
    if (release.commitSha && manifestRef.current) {
      const updatedEntries = { ...manifestRef.current.entries };
      for (const edit of release.edits) {
        const existing = updatedEntries[edit.elementId];
        if (existing) {
          updatedEntries[edit.elementId] = {
            ...existing,
            text: edit.newValue,
            protected: true,
          };
        }
      }
      const nextManifest: FiguringManifestResponse = {
        ...manifestRef.current,
        baseSha: release.commitSha,
        entries: updatedEntries,
      };
      manifestRef.current = nextManifest;
      setManifest(nextManifest);
    }
    setUndoStack([]);
    setRedoStack([]);
    dirtySinceLastSaveRef.current = false;
    setSaveStatus('idle');
    setSyncNonce((n) => n + 1);
  }, []);

  // Poll any active Deploying release so status updates live in the dock & modal
  useEffect(() => {
    if (authState !== 'owner' || !liveRelease || liveRelease.state !== 'Deploying') {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const latest = await api.getRelease(liveRelease.releaseId);
        if (cancelled) return;
        setLiveRelease(latest);
        if (latest.state === 'Published') {
          applyPublishedRelease(latest);
          void reloadManifestAndDraft({ preserveLocalEdits: true });
        }
      } catch {
        // Retry on next poll tick
      }
    }, 1000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api, authState, liveRelease, applyPublishedRelease, reloadManifestAndDraft]);

  const editCount = useMemo(() => Object.keys(edits).length, [edits]);

  const value = useMemo<FiguringEditorContextValue>(
    () => ({
      api,
      authState,
      owner,
      entitlement,
      branding,
      siteId,
      siteName,
      branch,
      editMode,
      viewport,
      manifest,
      manifestLoading,
      manifestError,
      edits,
      editCount,
      activeElementId,
      saveStatus,
      saveError,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      syncNonce,
      activeModal,
      liveRelease,
      refreshAuth,
      signOut,
      setEditMode,
      toggleEditMode,
      setViewport,
      setActiveModal,
      setActiveElementId,
      getBaseText,
      getDisplayText,
      isModified,
      isProtected,
      beginElementSession,
      updateElementText,
      endElementSession,
      revertElement,
      applyExternalOverrides,
      undo,
      redo,
      discardDraft,
      flushDraftSave,
      buildDraftPayload,
      reloadManifestAndDraft,
      trackRelease: setLiveRelease,
      applyPublishedRelease,
    }),
    [
      api,
      authState,
      owner,
      entitlement,
      branding,
      siteId,
      siteName,
      branch,
      editMode,
      viewport,
      manifest,
      manifestLoading,
      manifestError,
      edits,
      editCount,
      activeElementId,
      saveStatus,
      saveError,
      undoStack.length,
      redoStack.length,
      syncNonce,
      activeModal,
      liveRelease,
      refreshAuth,
      signOut,
      setEditMode,
      toggleEditMode,
      getBaseText,
      getDisplayText,
      isModified,
      isProtected,
      beginElementSession,
      updateElementText,
      endElementSession,
      revertElement,
      applyExternalOverrides,
      undo,
      redo,
      discardDraft,
      flushDraftSave,
      buildDraftPayload,
      reloadManifestAndDraft,
      applyPublishedRelease,
    ],
  );

  return (
    <FiguringEditorContext.Provider value={value}>
      <div
        className={`figuring-stage ${editMode ? 'figuring-stage--editing' : ''} ${
          editMode && viewport === 'mobile' ? 'figuring-stage--mobile' : ''
        }`}
        data-figuring-viewport={editMode ? viewport : 'desktop'}
      >
        {editMode && viewport === 'mobile' && (
          <div className="figuring-mobile-bezel-bar" data-testid="figuring-mobile-frame-bar">
            <span>Mobile Preview · 390 × 844</span>
            <button
              type="button"
              className="figuring-bezel-return"
              onClick={() => setViewport('desktop')}
            >
              Return to Desktop
            </button>
          </div>
        )}
        <div className="figuring-stage__viewport">{children}</div>
      </div>

      {authState === 'owner' && (
        <Suspense fallback={null}>
          <OwnerWorkbench />
        </Suspense>
      )}
    </FiguringEditorContext.Provider>
  );
}

export function useFiguringEditor(): FiguringEditorContextValue {
  const ctx = useContext(FiguringEditorContext);
  if (!ctx) {
    throw new Error('useFiguringEditor must be used inside <FiguringEditorProvider>.');
  }
  return ctx;
}
