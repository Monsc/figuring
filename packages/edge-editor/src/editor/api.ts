import {
  FiguringApiError,
  type FiguringAuthMeResponse,
  type FiguringConflict,
  type FiguringDraft,
  type FiguringDraftEdit,
  type FiguringLedgerEntry,
  type FiguringManifestResponse,
  type FiguringPreviewResponse,
  type FiguringRelease,
} from './types';

async function parseJsonSafe(res: Response): Promise<Record<string, unknown> | null> {
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.toLowerCase().includes('application/json')) {
    return null;
  }
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface PublishConflictErrorDetails {
  baseSha?: string;
  remoteHeadSha?: string;
  conflicts: FiguringConflict[];
}

export interface FiguringApiClient {
  getMe(): Promise<FiguringAuthMeResponse>;
  login(email: string, passphrase: string): Promise<{ ok: true; owner: { ownerId: string; email: string } }>;
  logout(): Promise<void>;
  getManifest(): Promise<FiguringManifestResponse>;
  getDraft(): Promise<FiguringDraft | null>;
  saveDraft(baseSha: string, edits: FiguringDraftEdit[]): Promise<FiguringDraft>;
  deleteDraft(): Promise<void>;
  previewRelease(baseSha: string, edits: FiguringDraftEdit[]): Promise<FiguringPreviewResponse>;
  publishRelease(params: {
    baseSha: string;
    edits: FiguringDraftEdit[];
    idempotencyKey: string;
    summary?: string;
    resolution?: 'strict' | 'keep-mine';
  }): Promise<{ ok: true; replayed: boolean; release: FiguringRelease }>;
  listReleases(): Promise<FiguringRelease[]>;
  getRelease(releaseId: string): Promise<FiguringRelease>;
  rollbackRelease(
    releaseId: string,
    params?: { idempotencyKey?: string; forceOverwriteConflicts?: boolean },
  ): Promise<{ ok: true; replayed: boolean; release: FiguringRelease }>;
  getLedger(): Promise<FiguringLedgerEntry[]>;
  unlockLedgerEntry(elementId: string): Promise<{ ok: true; entry: FiguringLedgerEntry; commitSha?: string }>;
}

export function createFiguringApiClient(apiBase = '/api/figuring'): FiguringApiClient {
  const base = apiBase.replace(/\/+$/, '');

  async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      credentials: 'same-origin',
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });

    const data = await parseJsonSafe(res);
    if (!res.ok) {
      const errorCode =
        (typeof data?.errorCode === 'string' && data.errorCode) ||
        (typeof data?.code === 'string' && data.code) ||
        `HTTP_${res.status}`;
      const message =
        (typeof data?.message === 'string' && data.message) ||
        (typeof data?.error === 'string' && data.error) ||
        `Request failed (${res.status})`;
      throw new FiguringApiError(res.status, errorCode, message, data ?? {});
    }

    if (!data) {
      throw new FiguringApiError(
        res.status,
        'NON_JSON_RESPONSE',
        'Control plane API is not mounted on this host.',
      );
    }

    return data as T;
  }

  return {
    async getMe(): Promise<FiguringAuthMeResponse> {
      try {
        const res = await fetch(`${base}/auth/me`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) {
          return { authenticated: false };
        }
        const data = await parseJsonSafe(res);
        if (!data) {
          return { authenticated: false };
        }
        if (data.authenticated !== true) {
          return {
            authenticated: false,
            siteId: typeof data.siteId === 'string' ? data.siteId : undefined,
            siteName: typeof data.siteName === 'string' ? data.siteName : undefined,
            branding: data.branding as FiguringAuthMeResponse['branding'],
          };
        }
        return data as unknown as FiguringAuthMeResponse;
      } catch {
        return { authenticated: false };
      }
    },

    async login(email: string, passphrase: string) {
      return requestJson<{ ok: true; owner: { ownerId: string; email: string } }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, passphrase }),
      });
    },

    async logout(): Promise<void> {
      await requestJson('/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    },

    async getManifest(): Promise<FiguringManifestResponse> {
      return requestJson<FiguringManifestResponse>('/manifest', { method: 'GET' });
    },

    async getDraft(): Promise<FiguringDraft | null> {
      const res = await requestJson<{ ok: true; draft: FiguringDraft | null }>('/draft', { method: 'GET' });
      return res.draft ?? null;
    },

    async saveDraft(baseSha: string, edits: FiguringDraftEdit[]): Promise<FiguringDraft> {
      const res = await requestJson<{ ok: true; draft: FiguringDraft }>('/draft', {
        method: 'PUT',
        body: JSON.stringify({ baseSha, edits }),
      });
      return res.draft;
    },

    async deleteDraft(): Promise<void> {
      await requestJson('/draft', { method: 'DELETE' });
    },

    async previewRelease(baseSha: string, edits: FiguringDraftEdit[]): Promise<FiguringPreviewResponse> {
      return requestJson<FiguringPreviewResponse>('/releases/preview', {
        method: 'POST',
        body: JSON.stringify({ baseSha, edits }),
      });
    },

    async publishRelease(params) {
      return requestJson<{ ok: true; replayed: boolean; release: FiguringRelease }>('/releases/publish', {
        method: 'POST',
        body: JSON.stringify(params),
      });
    },

    async listReleases(): Promise<FiguringRelease[]> {
      const res = await requestJson<{ ok: true; releases: FiguringRelease[] }>('/releases', {
        method: 'GET',
      });
      return Array.isArray(res.releases) ? res.releases : [];
    },

    async getRelease(releaseId: string): Promise<FiguringRelease> {
      const res = await requestJson<{ ok: true; release: FiguringRelease }>(
        `/releases/${encodeURIComponent(releaseId)}`,
        { method: 'GET' },
      );
      return res.release;
    },

    async rollbackRelease(releaseId: string, params = {}) {
      return requestJson<{ ok: true; replayed: boolean; release: FiguringRelease }>(
        `/releases/${encodeURIComponent(releaseId)}/rollback`,
        {
          method: 'POST',
          body: JSON.stringify(params),
        },
      );
    },

    async getLedger(): Promise<FiguringLedgerEntry[]> {
      const res = await requestJson<{ ok: true; entries: FiguringLedgerEntry[] }>('/ledger', {
        method: 'GET',
      });
      return Array.isArray(res.entries) ? res.entries : [];
    },

    async unlockLedgerEntry(elementId: string) {
      return requestJson<{ ok: true; entry: FiguringLedgerEntry; commitSha?: string }>(
        `/ledger/${encodeURIComponent(elementId)}/unlock`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      );
    },

  };
}
