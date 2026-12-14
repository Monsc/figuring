import {
  createUnifiedDiff,
  EdgePatchError,
  evaluateLicenseEntitlement,
  isElementPermittedByScopeLocks,
  patchStructuredCopyBatchEdge,
  patchWildSourceBatch,
  scanStructuredCopyEdge,
  scanWildSource,
  sha256Hex,
  WildPatchError,
  type LicenseEntitlement,
} from '@figuring/engine/edge';
import {
  assertCsrfSafe,
  authenticateRequest,
  buildClearSessionCookie,
  buildSessionCookie,
  checkLoginRateLimit,
  clearLoginFailures,
  constantTimeEqualText,
  createSessionToken,
  deriveOwnerId,
  generateRandomHex,
  getClientIp,
  recordLoginFailure,
  SESSION_TTL_SECONDS,
  verifyPassphraseHash,
  type AuthenticatedOwner,
} from './auth.ts';
import type { D1Database, Env, ExecutionContext } from './env.ts';
import {
  GitHubApiError,
  GitHubConflictError,
  GitHubRestClient,
  type GitHubClient,
  type GitHubFileCommit,
} from './github.ts';
import {
  DEFAULT_SITE_CONFIG,
  resolveElementRoute,
  type FiguringSiteConfig,
  type FiguringSourceBinding,
} from './siteConfig.ts';
import {
  FetchLiveVerifier,
  VerificationSecurityError,
  type LiveVerificationResult,
  type LiveVerifier,
} from './verify.ts';

const API_PREFIX = '/api/figuring';
const MAX_JSON_BODY_BYTES = 262_144; // 256 KiB
const MAX_EDITS_PER_BATCH = 200;
const MAX_TEXT_LENGTH = 8_000;

const FORBIDDEN_PATH_KEYS = new Set([
  'filepath',
  'file_path',
  'sourcepath',
  'source_path',
  'repopath',
  'repo_path',
]);

export type ReleaseState =
  | 'Draft'
  | 'Validating'
  | 'Deploying'
  | 'Published'
  | 'Failed'
  | 'Conflict';

export interface DraftEdit {
  elementId: string;
  pagePath: string;
  locale: string | null;
  oldValue: string;
  newValue: string;
}

export interface DraftRecord {
  draftId: string;
  siteId: string;
  baseSha: string;
  edits: DraftEdit[];
  updatedAt: string;
}

export interface ConflictItem {
  elementId: string;
  pagePath: string;
  locale: string | null;
  baseValue: string;
  localValue: string;
  remoteValue: string;
}

export interface FileDiffSummary {
  file: string;
  additions: number;
  deletions: number;
  unifiedText: string;
}

export interface ReleaseRecord {
  releaseId: string;
  siteId: string;
  ownerId: string;
  state: ReleaseState;
  summary: string;
  baseSha: string;
  commitSha: string | null;
  targetBranch: string;
  workflowRunId: number | null;
  workflowRunUrl: string | null;
  deploymentUrl: string | null;
  rollbackOfReleaseId: string | null;
  edits: DraftEdit[];
  diffs: FileDiffSummary[];
  verification: LiveVerificationResult | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClientManifestEntry {
  elementId: string;
  pagePath: string;
  locale: string | null;
  text: string;
  contentHash: string;
  editable: true;
  protected: boolean;
}

export interface ClientLedgerEntry {
  elementId: string;
  siteId: string;
  pagePath: string;
  locale: string | null;
  author: string;
  previousHash: string;
  currentHash: string;
  currentTextPreview: string;
  sourceSha: string;
  publishedSha: string | null;
  status: 'protected' | 'unlocked';
  updatedAt: string;
}

interface RepoLedgerEntry {
  elementId: string;
  filePath: string;
  author: string;
  previousHash: string;
  currentHash: string;
  currentTextPreview: string;
  sourceSha: string;
  publishedSha: string | null;
  timestamp: string;
  status: 'protected' | 'unlocked';
}

interface DraftRow {
  draft_id: string;
  site_id: string;
  owner_id: string;
  base_sha: string;
  edits_json: string;
  updated_at: string;
}

interface ReleaseRow {
  release_id: string;
  site_id: string;
  owner_id: string;
  state: string;
  summary: string;
  base_sha: string;
  commit_sha: string | null;
  target_branch: string;
  workflow_run_id: number | null;
  workflow_run_url: string | null;
  deployment_url: string | null;
  rollback_of_release_id: string | null;
  edits_json: string;
  diffs_json: string;
  verification_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

interface LedgerRow {
  element_id: string;
  site_id: string;
  file_path: string;
  page_path: string;
  locale: string | null;
  author: string;
  previous_hash: string;
  current_hash: string;
  current_text_preview: string;
  source_sha: string;
  published_sha: string | null;
  status: string;
  updated_at: string;
}

interface IdempotencyRow {
  idem_key: string;
  scope: string;
  request_hash: string;
  status_code: number;
  response_json: string;
  created_at: string;
}

interface ScannedNode {
  id: string;
  text: string;
  contentHash: string;
  locale: string | null;
}

interface ScannedBinding {
  binding: FiguringSourceBinding;
  source: string;
  revision: string;
  nodes: Map<string, ScannedNode>;
}

interface ResolvedNodeRef {
  binding: FiguringSourceBinding;
  scanned: ScannedBinding;
  node: ScannedNode;
  pagePath: string;
}

export interface FiguringWorkerOverrides {
  db?: D1Database;
  github?: GitHubClient;
  verifier?: LiveVerifier;
  siteConfig?: FiguringSiteConfig;
  clock?: () => Date;
  allowLocalhostVerification?: boolean;
}

function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function errorResponse(
  status: number,
  errorCode: string,
  message: string,
  extra?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    {
      ok: false,
      code: errorCode,
      errorCode,
      error: message,
      message,
      ...(extra ?? {}),
    },
    status,
    extraHeaders,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function containsForbiddenPathKey(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsForbiddenPathKey(item, depth + 1)) return true;
    }
    return false;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PATH_KEYS.has(key.toLowerCase())) {
      return true;
    }
    if (containsForbiddenPathKey(nested, depth + 1)) {
      return true;
    }
  }
  return false;
}

async function readJsonBody(
  request: Request,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  const contentLength = request.headers.get('Content-Length');
  if (contentLength && Number(contentLength) > MAX_JSON_BODY_BYTES) {
    return {
      ok: false,
      response: errorResponse(413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds 256 KiB limit.'),
    };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_JSON_BODY_BYTES) {
    return {
      ok: false,
      response: errorResponse(413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds 256 KiB limit.'),
    };
  }
  if (text.trim().length === 0) {
    return { ok: true, data: {} };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        response: errorResponse(400, 'INVALID_INPUT', 'Expected JSON object body.'),
      };
    }
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, 'INVALID_JSON', 'Malformed JSON request body.'),
    };
  }
}

function resolveRouteFromSiteConfig(siteConfig: FiguringSiteConfig, elementId: string): string {
  for (const binding of siteConfig.sources) {
    if (binding.routeMap) {
      for (const prefix of Object.keys(binding.routeMap)) {
        if (elementId.startsWith(prefix)) {
          return resolveElementRoute(elementId, binding);
        }
      }
    }
  }
  return siteConfig.sources[0]?.defaultRoute ?? '/';
}

function inferLocaleFromId(elementId: string): string | null {
  const firstSegment = elementId.split('.')[0];
  if (
    firstSegment === 'en' ||
    firstSegment === 'zh' ||
    firstSegment === 'zh-CN' ||
    firstSegment === 'zh-TW' ||
    firstSegment === 'ja' ||
    firstSegment === 'ko' ||
    firstSegment === 'fr' ||
    firstSegment === 'de' ||
    firstSegment === 'es'
  ) {
    return firstSegment;
  }
  return null;
}

function validateAndNormalizeEdits(
  rawEdits: unknown,
  siteConfig: FiguringSiteConfig,
  allowEmpty: boolean,
): { ok: true; edits: DraftEdit[] } | { ok: false; errorCode: string; message: string } {
  if (!Array.isArray(rawEdits)) {
    return { ok: false, errorCode: 'INVALID_INPUT', message: 'Field "edits" must be an array.' };
  }
  if (!allowEmpty && rawEdits.length === 0) {
    return { ok: false, errorCode: 'INVALID_INPUT', message: 'At least one edit is required.' };
  }
  if (rawEdits.length > MAX_EDITS_PER_BATCH) {
    return {
      ok: false,
      errorCode: 'INVALID_INPUT',
      message: `Too many edits in one request (max ${MAX_EDITS_PER_BATCH}).`,
    };
  }

  const seen = new Set<string>();
  const edits: DraftEdit[] = [];

  for (let i = 0; i < rawEdits.length; i++) {
    const item = rawEdits[i];
    if (!isPlainObject(item)) {
      return { ok: false, errorCode: 'INVALID_INPUT', message: `edits[${i}] must be an object.` };
    }
    if (containsForbiddenPathKey(item)) {
      return {
        ok: false,
        errorCode: 'PATH_FORBIDDEN',
        message: 'Client-supplied file paths are forbidden.',
      };
    }
    const elementId = typeof item.elementId === 'string' ? item.elementId.trim() : '';
    if (!elementId || elementId.length > 200 || /[\s\0]/.test(elementId)) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message: `edits[${i}].elementId is invalid.`,
      };
    }
    if (seen.has(elementId)) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message: `Duplicate elementId "${elementId}" in edits.`,
      };
    }
    seen.add(elementId);

    if (typeof item.oldValue !== 'string' || typeof item.newValue !== 'string') {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message: `edits[${i}] requires string oldValue and newValue.`,
      };
    }
    if (
      item.oldValue.length > MAX_TEXT_LENGTH ||
      item.newValue.length > MAX_TEXT_LENGTH ||
      item.newValue.includes('\u0000')
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        message: `edits[${i}] text failed length or null-byte safety check.`,
      };
    }

    const pagePath =
      typeof item.pagePath === 'string' && item.pagePath.startsWith('/') && !item.pagePath.includes('..')
        ? item.pagePath
        : resolveRouteFromSiteConfig(siteConfig, elementId);
    const locale =
      typeof item.locale === 'string' && item.locale.trim().length > 0
        ? item.locale.trim()
        : item.locale === null
          ? null
          : inferLocaleFromId(elementId);

    edits.push({
      elementId,
      pagePath,
      locale,
      oldValue: item.oldValue,
      newValue: item.newValue,
    });
  }

  return { ok: true, edits };
}

function mapReleaseRow(row: ReleaseRow): ReleaseRecord {
  return {
    releaseId: row.release_id,
    siteId: row.site_id,
    ownerId: row.owner_id,
    state: row.state as ReleaseState,
    summary: row.summary,
    baseSha: row.base_sha,
    commitSha: row.commit_sha ?? null,
    targetBranch: row.target_branch,
    workflowRunId: row.workflow_run_id ?? null,
    workflowRunUrl: row.workflow_run_url ?? null,
    deploymentUrl: row.deployment_url ?? null,
    rollbackOfReleaseId: row.rollback_of_release_id ?? null,
    edits: safeJsonParse<DraftEdit[]>(row.edits_json, []),
    diffs: safeJsonParse<FileDiffSummary[]>(row.diffs_json, []),
    verification: row.verification_json
      ? safeJsonParse<LiveVerificationResult | null>(row.verification_json, null)
      : null,
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapLedgerRowToClient(row: LedgerRow): ClientLedgerEntry {
  return {
    elementId: row.element_id,
    siteId: row.site_id,
    pagePath: row.page_path,
    locale: row.locale ?? null,
    author: row.author,
    previousHash: row.previous_hash,
    currentHash: row.current_hash,
    currentTextPreview: row.current_text_preview,
    sourceSha: row.source_sha,
    publishedSha: row.published_sha ?? null,
    status: row.status === 'unlocked' ? 'unlocked' : 'protected',
    updatedAt: row.updated_at,
  };
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeAuditLog(
  db: D1Database,
  params: {
    siteId: string;
    actor: string;
    action: string;
    outcome: string;
    releaseId?: string | null;
    errorCode?: string | null;
    metadata?: Record<string, unknown>;
    createdAt: string;
  },
): Promise<void> {
  const auditId = `aud_${generateRandomHex(12)}`;
  await db
    .prepare(
      `INSERT INTO audit_logs
         (audit_id, site_id, actor, action, outcome, release_id, error_code, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      auditId,
      params.siteId,
      params.actor,
      params.action,
      params.outcome,
      params.releaseId ?? null,
      params.errorCode ?? null,
      JSON.stringify(params.metadata ?? {}),
      params.createdAt,
    )
    .run();
}

async function scanConfiguredSourcesAtRef(
  github: GitHubClient,
  siteConfig: FiguringSiteConfig,
  ref: string,
  entitlement?: LicenseEntitlement,
): Promise<{
  bindingsByPath: Map<string, ScannedBinding>;
  nodesById: Map<string, ResolvedNodeRef>;
}> {
  const bindingsByPath = new Map<string, ScannedBinding>();
  const nodesById = new Map<string, ResolvedNodeRef>();

  for (const binding of siteConfig.sources) {
    if (binding.kind === 'ts-object-copy') {
      const source = await github.getFileContent(binding.filePath, ref);
      if (source === null) {
        throw new Error(`Configured source file "${binding.filePath}" not found at ref "${ref}".`);
      }
      const scanned = scanStructuredCopyEdge(source, {
        exportNames: binding.exportNames,
        stripExportName: binding.stripExportName,
        idPrefix: binding.idPrefix,
      });
      const nodes = new Map<string, ScannedNode>();
      for (const [id, node] of scanned.editable.entries()) {
        nodes.set(id, {
          id,
          text: node.text,
          contentHash: node.contentHash,
          locale: node.locale,
        });
      }
      const record: ScannedBinding = {
        binding,
        source,
        revision: scanned.revision,
        nodes,
      };
      bindingsByPath.set(binding.filePath, record);

      for (const [id, node] of nodes.entries()) {
        const pagePath = resolveElementRoute(id, binding);
        if (entitlement && !isElementPermittedByScopeLocks(id, pagePath, entitlement)) {
          continue;
        }
        nodesById.set(id, {
          binding,
          scanned: record,
          node,
          pagePath,
        });
      }
    } else if (binding.kind === 'wild-tsx' || binding.kind === 'wild-astro') {
      // Zero-refactor wild repo mode is gated by a valid offline Ed25519 paid license
      if (!entitlement?.wildRepoUnlocked) {
        continue;
      }
      const source = await github.getFileContent(binding.filePath, ref);
      if (source === null) {
        throw new Error(`Configured wild source file "${binding.filePath}" not found at ref "${ref}".`);
      }
      const scanned = scanWildSource(source, {
        filePath: binding.filePath,
        mode: binding.kind,
      });
      const nodes = new Map<string, ScannedNode>();
      for (const [id, node] of scanned.editable.entries()) {
        nodes.set(id, {
          id,
          text: node.text,
          contentHash: node.contentHash,
          locale: node.locale,
        });
      }
      const record: ScannedBinding = {
        binding,
        source,
        revision: scanned.revision,
        nodes,
      };
      bindingsByPath.set(binding.filePath, record);

      for (const [id, node] of nodes.entries()) {
        const pagePath = resolveElementRoute(id, binding);
        if (!isElementPermittedByScopeLocks(id, pagePath, entitlement)) {
          continue;
        }
        nodesById.set(id, {
          binding,
          scanned: record,
          node,
          pagePath,
        });
      }
    }
  }

  return { bindingsByPath, nodesById };
}

function patchBindingSourceBatch(
  binding: FiguringSourceBinding,
  scanned: ScannedBinding,
  edits: Array<{ id: string; text: string; expectedOldText?: string }>,
  expectedRevision?: string,
) {
  if (binding.kind === 'wild-tsx' || binding.kind === 'wild-astro') {
    return patchWildSourceBatch(
      scanned.source,
      { expectedRevision, edits },
      { filePath: binding.filePath, mode: binding.kind },
    );
  }
  return patchStructuredCopyBatchEdge(
    scanned.source,
    { expectedRevision, edits },
    {
      exportNames: binding.exportNames,
      stripExportName: binding.stripExportName,
      idPrefix: binding.idPrefix,
    },
  );
}

function parseRepoLedger(raw: string | null): RepoLedgerEntry[] {
  if (!raw || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is RepoLedgerEntry => {
      return (
        isPlainObject(item) &&
        typeof item.elementId === 'string' &&
        typeof item.filePath === 'string' &&
        typeof item.currentHash === 'string'
      );
    });
  } catch {
    return [];
  }
}

function mergeRepoLedgerEntries(
  existing: RepoLedgerEntry[],
  updates: RepoLedgerEntry[],
): RepoLedgerEntry[] {
  const byId = new Map<string, RepoLedgerEntry>();
  for (const entry of existing) {
    byId.set(entry.elementId, entry);
  }
  for (const entry of updates) {
    byId.set(entry.elementId, entry);
  }
  return Array.from(byId.values()).sort((a, b) => a.elementId.localeCompare(b.elementId));
}

function buildDefaultSummary(edits: DraftEdit[], prefix = 'Update'): string {
  if (edits.length === 1) {
    return `${prefix} ${edits[0].elementId}`;
  }
  const locales = Array.from(new Set(edits.map((e) => e.locale).filter((l): l is string => Boolean(l))));
  const localeLabel = locales.length > 0 ? ` (${locales.join(', ')})` : '';
  return `${prefix} ${edits.length} copy entries${localeLabel}`;
}

async function applyPatchedCommitAndRecordRelease(params: {
  db: D1Database;
  github: GitHubClient;
  siteConfig: FiguringSiteConfig;
  siteId: string;
  branch: string;
  productionOrigin: string;
  owner: AuthenticatedOwner;
  nowIso: string;
  remoteHeadSha: string;
  edits: DraftEdit[];
  nodesById: Map<string, ResolvedNodeRef>;
  strictOldTextMatch: boolean;
  summary: string;
  commitMessage: string;
  rollbackOfReleaseId: string | null;
}): Promise<
  | { ok: true; release: ReleaseRecord }
  | { ok: false; status: number; errorCode: string; message: string; extra?: Record<string, unknown> }
> {
  // Group edits by source filePath
  const byFile = new Map<
    string,
    {
      binding: FiguringSourceBinding;
      scanned: ScannedBinding;
      items: Array<{ edit: DraftEdit; ref: ResolvedNodeRef }>;
    }
  >();

  for (const edit of params.edits) {
    const ref = params.nodesById.get(edit.elementId);
    if (!ref) {
      return {
        ok: false,
        status: 422,
        errorCode: 'UNEDITABLE_ELEMENT',
        message: `Element "${edit.elementId}" is not found or not statically editable.`,
      };
    }
    let group = byFile.get(ref.binding.filePath);
    if (!group) {
      group = { binding: ref.binding, scanned: ref.scanned, items: [] };
      byFile.set(ref.binding.filePath, group);
    }
    group.items.push({ edit, ref });
  }

  const filesToCommit: GitHubFileCommit[] = [];
  const diffs: FileDiffSummary[] = [];
  const appliedEdits: DraftEdit[] = [];
  const ledgerUpdates: Array<{ repo: RepoLedgerEntry; pagePath: string; locale: string | null }> = [];

  for (const [filePath, group] of byFile.entries()) {
    try {
      const patchResult = patchBindingSourceBatch(
        group.binding,
        group.scanned,
        group.items.map(({ edit, ref }) => ({
          id: edit.elementId,
          text: edit.newValue,
          expectedOldText: params.strictOldTextMatch ? edit.oldValue : ref.node.text,
        })),
        group.scanned.revision,
      );

      if (patchResult.changed) {
        filesToCommit.push({ path: filePath, content: patchResult.source });
        const diff = createUnifiedDiff(group.scanned.source, patchResult.source, filePath);
        diffs.push({
          file: filePath,
          additions: diff.additions,
          deletions: diff.deletions,
          unifiedText: diff.unifiedText,
        });
      }

      const refById = new Map(group.items.map((x) => [x.edit.elementId, x.ref]));
      for (const applied of patchResult.applied) {
        if (!applied.changed) continue;
        const ref = refById.get(applied.id)!;
        appliedEdits.push({
          elementId: applied.id,
          pagePath: ref.pagePath,
          locale: ref.node.locale,
          oldValue: applied.oldText,
          newValue: applied.newText,
        });
        ledgerUpdates.push({
          pagePath: ref.pagePath,
          locale: ref.node.locale,
          repo: {
            elementId: applied.id,
            filePath,
            author: params.owner.ownerEmail,
            previousHash: sha256Hex(applied.oldText),
            currentHash: sha256Hex(applied.newText),
            currentTextPreview: applied.newText.slice(0, 80),
            sourceSha: params.remoteHeadSha,
            publishedSha: null,
            timestamp: params.nowIso,
            status: 'protected',
          },
        });
      }
    } catch (err) {
      if (err instanceof EdgePatchError || err instanceof WildPatchError) {
        if (err.code === 'CONTENT_CONFLICT' || err.code === 'REVISION_CONFLICT') {
          return {
            ok: false,
            status: 409,
            errorCode: 'CONFLICT_CONTENT_MISMATCH',
            message: err.message,
          };
        }
        if (err.code === 'ELEMENT_NOT_FOUND') {
          return { ok: false, status: 422, errorCode: 'UNEDITABLE_ELEMENT', message: err.message };
        }
        return { ok: false, status: 400, errorCode: 'VALIDATION_FAILED', message: err.message };
      }
      throw err;
    }
  }

  if (filesToCommit.length === 0 || appliedEdits.length === 0) {
    return {
      ok: false,
      status: 400,
      errorCode: 'NO_CHANGES',
      message: 'All submitted edits match the current remote copy; nothing to commit.',
    };
  }

  // Atomically update `.figuring/ledger.json` in the exact same commit
  const existingLedgerRaw = await params.github.getFileContent(
    params.siteConfig.ledgerPath,
    params.remoteHeadSha,
  );
  const existingLedger = parseRepoLedger(existingLedgerRaw);
  const mergedLedger = mergeRepoLedgerEntries(
    existingLedger,
    ledgerUpdates.map((u) => u.repo),
  );
  filesToCommit.push({
    path: params.siteConfig.ledgerPath,
    content: `${JSON.stringify(mergedLedger, null, 2)}\n`,
  });

  // Strictly non-force CAS commit (`force: false`)
  let commitSha: string;
  try {
    const committed = await params.github.commitFilesCas({
      branch: params.branch,
      expectedHeadSha: params.remoteHeadSha,
      message: params.commitMessage,
      files: filesToCommit,
    });
    commitSha = committed.commitSha;
  } catch (err) {
    if (err instanceof GitHubConflictError) {
      await writeAuditLog(params.db, {
        siteId: params.siteId,
        actor: params.owner.ownerEmail,
        action: params.rollbackOfReleaseId ? 'release.rollback' : 'release.publish',
        outcome: 'conflict',
        errorCode: 'CONFLICT_CONCURRENT_WRITE',
        metadata: { remoteHeadSha: params.remoteHeadSha, reason: err.message },
        createdAt: params.nowIso,
      });
      return {
        ok: false,
        status: 409,
        errorCode: 'CONFLICT_CONCURRENT_WRITE',
        message: err.message,
        extra: { headSha: params.remoteHeadSha, remoteHeadSha: params.remoteHeadSha, conflicts: [] },
      };
    }
    throw err;
  }

  const releaseId = `rel_${generateRandomHex(10)}`;
  const release: ReleaseRecord = {
    releaseId,
    siteId: params.siteId,
    ownerId: params.owner.ownerId,
    state: 'Deploying',
    summary: params.summary,
    baseSha: params.remoteHeadSha,
    commitSha,
    targetBranch: params.branch,
    workflowRunId: null,
    workflowRunUrl: null,
    deploymentUrl: params.productionOrigin,
    rollbackOfReleaseId: params.rollbackOfReleaseId,
    edits: appliedEdits,
    diffs,
    verification: null,
    errorCode: null,
    errorMessage: null,
    createdAt: params.nowIso,
    updatedAt: params.nowIso,
  };

  await params.db
    .prepare(
      `INSERT INTO releases (
         release_id, site_id, owner_id, state, summary, base_sha, commit_sha, target_branch,
         workflow_run_id, workflow_run_url, deployment_url, rollback_of_release_id,
         edits_json, diffs_json, verification_json, error_code, error_message, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      release.releaseId,
      release.siteId,
      release.ownerId,
      release.state,
      release.summary,
      release.baseSha,
      release.commitSha,
      release.targetBranch,
      release.workflowRunId,
      release.workflowRunUrl,
      release.deploymentUrl,
      release.rollbackOfReleaseId,
      JSON.stringify(release.edits),
      JSON.stringify(release.diffs),
      null,
      null,
      null,
      release.createdAt,
      release.updatedAt,
    )
    .run();

  // Upsert D1 `manual_ledger` rows
  for (const item of ledgerUpdates) {
    await params.db
      .prepare(
        `INSERT INTO manual_ledger (
           element_id, site_id, file_path, page_path, locale, author,
           previous_hash, current_hash, current_text_preview, source_sha, published_sha, status, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(site_id, element_id) DO UPDATE SET
           file_path = excluded.file_path,
           page_path = excluded.page_path,
           locale = excluded.locale,
           author = excluded.author,
           previous_hash = excluded.previous_hash,
           current_hash = excluded.current_hash,
           current_text_preview = excluded.current_text_preview,
           source_sha = excluded.source_sha,
           published_sha = excluded.published_sha,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .bind(
        item.repo.elementId,
        params.siteId,
        item.repo.filePath,
        item.pagePath,
        item.locale,
        item.repo.author,
        item.repo.previousHash,
        item.repo.currentHash,
        item.repo.currentTextPreview,
        item.repo.sourceSha,
        commitSha,
        'protected',
        params.nowIso,
      )
      .run();
  }

  return { ok: true, release };
}

/**
 * Creates the production Figuring Cloudflare Worker fetch handler.
 * Accepts optional dependency overrides so Node tests & Playwright E2E can mount
 * the exact real Worker control plane without mocking HTTP routing.
 */
export function createFiguringWorkerHandler(overrides: FiguringWorkerOverrides = {}): {
  fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response>;
} {
  const siteConfig = overrides.siteConfig ?? DEFAULT_SITE_CONFIG;
  const clock = overrides.clock ?? (() => new Date());

  return {
    async fetch(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const pathname = url.pathname;

      // Static routes bypass the control plane cleanly
      if (pathname !== API_PREFIX && !pathname.startsWith(`${API_PREFIX}/`)) {
        if (env.ASSETS) {
          return env.ASSETS.fetch(request);
        }
        return errorResponse(404, 'ASSETS_UNAVAILABLE', 'Static assets binding is not available.');
      }

      const method = request.method.toUpperCase();
      const db = overrides.db ?? env.DB;
      const siteId = env.FIGURING_SITE_ID?.trim() || siteConfig.siteId;
      const productionOrigin = (
        env.FIGURING_PRODUCTION_ORIGIN?.trim() || siteConfig.productionOrigin
      ).replace(/\/+$/, '');
      const branch = env.FIGURING_GITHUB_BRANCH?.trim() || siteConfig.defaultBranch;
      const deployWorkflow = env.FIGURING_DEPLOY_WORKFLOW?.trim() || 'deploy-figuring.yml';
      const githubRepo = env.FIGURING_GITHUB_REPO?.trim() || 'YOUR_GITHUB_USER/YOUR_REPO';
      const now = clock();
      const nowIso = now.toISOString();

      const getGitHubClient = (): GitHubClient | null => {
        if (overrides.github) return overrides.github;
        if (!env.FIGURING_GITHUB_TOKEN || !env.FIGURING_GITHUB_TOKEN.trim()) {
          return null;
        }
        return new GitHubRestClient({
          repo: githubRepo,
          token: env.FIGURING_GITHUB_TOKEN,
        });
      };

      const getLiveVerifier = (): LiveVerifier => {
        if (overrides.verifier) return overrides.verifier;
        return new FetchLiveVerifier({
          allowedOrigin: productionOrigin,
          allowLocalhost: overrides.allowLocalhostVerification,
          clock,
        });
      };

      const subPath = pathname.slice(API_PREFIX.length);

      try {

        // Enforce CSRF guard on every browser-facing mutating `/api/figuring/*` request
        const csrf = assertCsrfSafe(request);
        if (!csrf.ok) {
          return errorResponse(403, 'CSRF_FORBIDDEN', csrf.message);
        }

        // Offline Ed25519 license & entitlement evaluation (0 network calls, zero phone-home)
        const entitlement = await evaluateLicenseEntitlement(
          env.FIGURING_LICENSE_KEY,
          { branding: siteConfig.branding, editor: siteConfig.editor },
          { publicKeySpki: env.FIGURING_LICENSE_PUBLIC_KEY, now },
        );


        // 1. GET /api/figuring/auth/me (public — never leaks owner info to visitors)
        if (subPath === '/auth/me' && method === 'GET') {
          const auth = await authenticateRequest(request, db, env.FIGURING_SESSION_SECRET, now);
          if (!auth) {
            return jsonResponse({
              authenticated: false,
              siteId,
              siteName: siteConfig.siteName,
              branding: {
                studioName: entitlement.studioName,
                attributionBadgeRequired: entitlement.attributionBadgeRequired,
                attributionBadgeText: entitlement.attributionBadgeText,
                attributionBadgeHref: entitlement.attributionBadgeHref,
              },
            });
          }
          return jsonResponse({
            authenticated: true,
            owner: {
              ownerId: auth.ownerId,
              email: auth.ownerEmail,
            },
            sessionExpiresAt: auth.expiresAt,
            siteId,
            siteName: siteConfig.siteName,
            productionOrigin,
            branch,
            entitlement,
          });
        }

        // 2. POST /api/figuring/auth/login
        if (subPath === '/auth/login' && method === 'POST') {
          const clientIp = getClientIp(request);
          const rateCheck = await checkLoginRateLimit(db, clientIp, now.getTime());
          if (!rateCheck.allowed) {
            return errorResponse(
              429,
              'RATE_LIMITED',
              'Too many failed sign-in attempts. Please try again later.',
              { retryAfterSeconds: rateCheck.retryAfterSeconds },
              { 'Retry-After': String(rateCheck.retryAfterSeconds) },
            );
          }

          if (
            !env.FIGURING_OWNER_EMAIL ||
            !env.FIGURING_OWNER_PASSWORD_HASH ||
            !env.FIGURING_SESSION_SECRET
          ) {
            return errorResponse(
              503,
              'CONFIG_INCOMPLETE',
              'Owner authentication secrets are not configured on this deployment.',
            );
          }

          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;

          const emailRaw = typeof bodyRes.data.email === 'string' ? bodyRes.data.email.trim() : '';
          const passphraseRaw =
            typeof bodyRes.data.passphrase === 'string'
              ? bodyRes.data.passphrase
              : typeof bodyRes.data.password === 'string'
                ? bodyRes.data.password
                : '';

          const expectedEmail = env.FIGURING_OWNER_EMAIL.trim();
          const emailMatch =
            emailRaw.length > 0 &&
            constantTimeEqualText(emailRaw.toLowerCase(), expectedEmail.toLowerCase());
          // Always execute PBKDF2 verification to prevent email-existence timing leaks
          const passMatch = await verifyPassphraseHash(
            passphraseRaw || 'invalid-empty-passphrase-sentinel',
            env.FIGURING_OWNER_PASSWORD_HASH,
          );

          if (!emailMatch || !passMatch || passphraseRaw.length === 0) {
            await recordLoginFailure(db, clientIp, now.getTime());
            await writeAuditLog(db, {
              siteId,
              actor: emailRaw.toLowerCase() || 'anonymous',
              action: 'auth.login',
              outcome: 'failed',
              errorCode: 'INVALID_CREDENTIALS',
              metadata: { clientIp },
              createdAt: nowIso,
            });
            return errorResponse(401, 'INVALID_CREDENTIALS', 'Invalid email or passphrase.');
          }

          await clearLoginFailures(db, clientIp);
          const sessionId = generateRandomHex(24);
          const ownerId = deriveOwnerId(expectedEmail);
          const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();

          await db
            .prepare(
              `INSERT INTO sessions (session_id, owner_id, owner_email, expires_at, created_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .bind(sessionId, ownerId, expectedEmail, expiresAt, nowIso)
            .run();

          const token = await createSessionToken(sessionId, env.FIGURING_SESSION_SECRET);
          const setCookie = buildSessionCookie(token, url, SESSION_TTL_SECONDS);

          await writeAuditLog(db, {
            siteId,
            actor: expectedEmail,
            action: 'auth.login',
            outcome: 'ok',
            metadata: { sessionId },
            createdAt: nowIso,
          });

          return jsonResponse(
            {
              ok: true,
              authenticated: true,
              owner: { ownerId, email: expectedEmail },
              sessionExpiresAt: expiresAt,
            },
            200,
            { 'Set-Cookie': setCookie },
          );
        }

        // 3. POST /api/figuring/auth/logout
        if (subPath === '/auth/logout' && method === 'POST') {
          const auth = await authenticateRequest(request, db, env.FIGURING_SESSION_SECRET, now);
          if (auth) {
            await db.prepare('DELETE FROM sessions WHERE session_id = ?').bind(auth.sessionId).run();
            await writeAuditLog(db, {
              siteId,
              actor: auth.ownerEmail,
              action: 'auth.logout',
              outcome: 'ok',
              metadata: { sessionId: auth.sessionId },
              createdAt: nowIso,
            });
          }
          return jsonResponse(
            { ok: true, authenticated: false },
            200,
            { 'Set-Cookie': buildClearSessionCookie(url) },
          );
        }

        // --- All endpoints below require an authenticated owner session ---
        const auth = await authenticateRequest(request, db, env.FIGURING_SESSION_SECRET, now);
        if (!auth) {
          return errorResponse(401, 'UNAUTHORIZED', 'Owner authentication required.');
        }

        // 4. GET /api/figuring/manifest (sanitized — NEVER leaks filePath)
        if (subPath === '/manifest' && method === 'GET') {
          const github = getGitHubClient();
          if (!github) {
            return errorResponse(503, 'GITHUB_NOT_CONFIGURED', 'GitHub credentials are not configured.');
          }
          const baseSha = await github.getBranchHeadSha(branch);
          const { nodesById } = await scanConfiguredSourcesAtRef(github, siteConfig, baseSha, entitlement);

          const ledgerRes = await db
            .prepare(`SELECT element_id, status FROM manual_ledger WHERE site_id = ?`)
            .bind(siteId)
            .all<{ element_id: string; status: string }>();
          const protectedIds = new Set(
            ledgerRes.results.filter((r) => r.status === 'protected').map((r) => r.element_id),
          );

          const entries: Record<string, ClientManifestEntry> = {};
          for (const [id, ref] of nodesById.entries()) {
            entries[id] = {
              elementId: id,
              pagePath: ref.pagePath,
              locale: ref.node.locale,
              text: ref.node.text,
              contentHash: ref.node.contentHash,
              editable: true,
              protected: protectedIds.has(id),
            };
          }

          return jsonResponse({
            ok: true,
            siteId,
            siteName: siteConfig.siteName,
            branch,
            baseSha,
            productionOrigin,
            entitlement,
            entries,
          });
        }

        // 5. GET /api/figuring/draft
        if (subPath === '/draft' && method === 'GET') {
          const row = await db
            .prepare(
              `SELECT draft_id, site_id, owner_id, base_sha, edits_json, updated_at
               FROM drafts WHERE site_id = ? AND owner_id = ?`,
            )
            .bind(siteId, auth.ownerId)
            .first<DraftRow>();

          if (!row) {
            return jsonResponse({ ok: true, draft: null });
          }

          const draft: DraftRecord = {
            draftId: row.draft_id,
            siteId: row.site_id,
            baseSha: row.base_sha,
            edits: safeJsonParse<DraftEdit[]>(row.edits_json, []),
            updatedAt: row.updated_at,
          };
          return jsonResponse({ ok: true, draft });
        }

        // 6. PUT /api/figuring/draft
        if (subPath === '/draft' && method === 'PUT') {
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;

          if (containsForbiddenPathKey(bodyRes.data)) {
            return errorResponse(
              400,
              'PATH_FORBIDDEN',
              'Client-supplied file paths are forbidden.',
            );
          }

          const baseSha = typeof bodyRes.data.baseSha === 'string' ? bodyRes.data.baseSha.trim() : '';
          if (!baseSha || baseSha.length > 128) {
            return errorResponse(400, 'INVALID_INPUT', 'Field "baseSha" must be a non-empty string.');
          }

          const validated = validateAndNormalizeEdits(bodyRes.data.edits, siteConfig, true);
          if (!validated.ok) {
            return errorResponse(400, validated.errorCode, validated.message);
          }

          const existing = await db
            .prepare('SELECT draft_id FROM drafts WHERE site_id = ? AND owner_id = ?')
            .bind(siteId, auth.ownerId)
            .first<{ draft_id: string }>();

          const draftId = existing?.draft_id ?? `draft_${generateRandomHex(10)}`;
          await db
            .prepare(
              `INSERT INTO drafts (draft_id, site_id, owner_id, base_sha, edits_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(site_id, owner_id) DO UPDATE SET
                 base_sha = excluded.base_sha,
                 edits_json = excluded.edits_json,
                 updated_at = excluded.updated_at`,
            )
            .bind(draftId, siteId, auth.ownerId, baseSha, JSON.stringify(validated.edits), nowIso)
            .run();

          const draft: DraftRecord = {
            draftId,
            siteId,
            baseSha,
            edits: validated.edits,
            updatedAt: nowIso,
          };
          return jsonResponse({ ok: true, draft });
        }

        // 7. DELETE /api/figuring/draft
        if (subPath === '/draft' && method === 'DELETE') {
          await db
            .prepare('DELETE FROM drafts WHERE site_id = ? AND owner_id = ?')
            .bind(siteId, auth.ownerId)
            .run();
          return jsonResponse({ ok: true, deleted: true });
        }

        // 8. POST /api/figuring/releases/preview
        if (subPath === '/releases/preview' && method === 'POST') {
          const github = getGitHubClient();
          if (!github) {
            return errorResponse(503, 'GITHUB_NOT_CONFIGURED', 'GitHub credentials are not configured.');
          }

          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;

          if (containsForbiddenPathKey(bodyRes.data)) {
            return errorResponse(400, 'PATH_FORBIDDEN', 'Client-supplied file paths are forbidden.');
          }

          let baseSha = typeof bodyRes.data.baseSha === 'string' ? bodyRes.data.baseSha.trim() : '';
          let rawEdits: unknown = bodyRes.data.edits;

          if (rawEdits === undefined) {
            const saved = await db
              .prepare(
                'SELECT base_sha, edits_json FROM drafts WHERE site_id = ? AND owner_id = ?',
              )
              .bind(siteId, auth.ownerId)
              .first<{ base_sha: string; edits_json: string }>();
            if (saved) {
              if (!baseSha) baseSha = saved.base_sha;
              rawEdits = safeJsonParse<unknown[]>(saved.edits_json, []);
            }
          }

          const validated = validateAndNormalizeEdits(rawEdits, siteConfig, false);
          if (!validated.ok) {
            return errorResponse(400, validated.errorCode, validated.message);
          }

          const remoteHeadSha = await github.getBranchHeadSha(branch);
          if (!baseSha) baseSha = remoteHeadSha;

          const { nodesById } = await scanConfiguredSourcesAtRef(github, siteConfig, remoteHeadSha, entitlement);

          const conflicts: ConflictItem[] = [];
          const byFile = new Map<
            string,
            {
              binding: FiguringSourceBinding;
              scanned: ScannedBinding;
              items: Array<{ edit: DraftEdit; ref: ResolvedNodeRef }>;
            }
          >();

          for (const edit of validated.edits) {
            const ref = nodesById.get(edit.elementId);
            if (!ref) {
              return errorResponse(
                422,
                'UNEDITABLE_ELEMENT',
                `Element "${edit.elementId}" is not found or not statically editable.`,
              );
            }
            if (ref.node.text !== edit.oldValue) {
              conflicts.push({
                elementId: edit.elementId,
                pagePath: ref.pagePath,
                locale: ref.node.locale,
                baseValue: edit.oldValue,
                localValue: edit.newValue,
                remoteValue: ref.node.text,
              });
            }
            let group = byFile.get(ref.binding.filePath);
            if (!group) {
              group = { binding: ref.binding, scanned: ref.scanned, items: [] };
              byFile.set(ref.binding.filePath, group);
            }
            group.items.push({ edit, ref });
          }

          const diffs: FileDiffSummary[] = [];
          const changes: Array<DraftEdit & { changed: boolean }> = [];

          for (const [filePath, group] of byFile.entries()) {
            const patchRes = patchBindingSourceBatch(
              group.binding,
              group.scanned,
              group.items.map(({ edit }) => ({
                id: edit.elementId,
                text: edit.newValue,
              })),
            );

            if (patchRes.changed) {
              const diff = createUnifiedDiff(group.scanned.source, patchRes.source, filePath);
              diffs.push({
                file: filePath,
                additions: diff.additions,
                deletions: diff.deletions,
                unifiedText: diff.unifiedText,
              });
            }

            const refById = new Map(group.items.map((x) => [x.edit.elementId, x.ref]));
            for (const applied of patchRes.applied) {
              const ref = refById.get(applied.id)!;
              changes.push({
                elementId: applied.id,
                pagePath: ref.pagePath,
                locale: ref.node.locale,
                oldValue: applied.oldText,
                newValue: applied.newText,
                changed: applied.changed,
              });
            }
          }

          return jsonResponse({
            ok: true,
            baseSha,
            headSha: remoteHeadSha,
            remoteHeadSha,
            baseShaChanged: baseSha !== remoteHeadSha,
            hasConflicts: conflicts.length > 0,
            conflicts,
            changes,
            diffs,
          });
        }

        // 9. POST /api/figuring/releases/publish
        if (subPath === '/releases/publish' && method === 'POST') {
          const github = getGitHubClient();
          if (!github) {
            return errorResponse(503, 'GITHUB_NOT_CONFIGURED', 'GitHub credentials are not configured.');
          }

          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;

          if (containsForbiddenPathKey(bodyRes.data)) {
            return errorResponse(400, 'PATH_FORBIDDEN', 'Client-supplied file paths are forbidden.');
          }

          const baseSha = typeof bodyRes.data.baseSha === 'string' ? bodyRes.data.baseSha.trim() : '';
          if (!baseSha || baseSha.length > 128) {
            return errorResponse(400, 'INVALID_INPUT', 'Field "baseSha" is required.');
          }

          const idempotencyKey =
            typeof bodyRes.data.idempotencyKey === 'string'
              ? bodyRes.data.idempotencyKey.trim()
              : request.headers.get('Idempotency-Key')?.trim() ?? '';
          if (!idempotencyKey || idempotencyKey.length > 128) {
            return errorResponse(400, 'INVALID_INPUT', 'Field "idempotencyKey" is required.');
          }

          const resolutionRaw = bodyRes.data.resolution;
          const resolution: 'strict' | 'keep-mine' =
            resolutionRaw === 'keep-mine' ? 'keep-mine' : 'strict';
          if (
            resolutionRaw !== undefined &&
            resolutionRaw !== 'strict' &&
            resolutionRaw !== 'keep-mine'
          ) {
            return errorResponse(
              400,
              'INVALID_INPUT',
              'Field "resolution" must be "strict" or "keep-mine".',
            );
          }

          const validated = validateAndNormalizeEdits(bodyRes.data.edits, siteConfig, false);
          if (!validated.ok) {
            return errorResponse(400, validated.errorCode, validated.message);
          }

          const summaryInput =
            typeof bodyRes.data.summary === 'string' && bodyRes.data.summary.trim().length > 0
              ? bodyRes.data.summary.trim().slice(0, 200)
              : buildDefaultSummary(validated.edits, 'Refine');

          // Idempotency replay check
          const idemScope = `publish:${siteId}:${auth.ownerId}`;
          const requestHash = sha256Hex(
            JSON.stringify({
              baseSha,
              resolution,
              summary: summaryInput,
              edits: validated.edits.map((e) => ({
                elementId: e.elementId,
                oldValue: e.oldValue,
                newValue: e.newValue,
              })),
            }),
          );

          const existingIdem = await db
            .prepare(
              'SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE scope = ? AND idem_key = ?',
            )
            .bind(idemScope, idempotencyKey)
            .first<IdempotencyRow>();

          if (existingIdem) {
            if (existingIdem.request_hash !== requestHash) {
              return errorResponse(
                409,
                'IDEMPOTENCY_MISMATCH',
                'This idempotencyKey was already used with a different publish payload.',
              );
            }
            const cachedPayload = safeJsonParse<Record<string, unknown>>(existingIdem.response_json, {});
            return jsonResponse({ ...cachedPayload, replayed: true }, existingIdem.status_code);
          }

          // Fetch live GitHub branch HEAD and scan configured sources
          const remoteHeadSha = await github.getBranchHeadSha(branch);
          const { nodesById } = await scanConfiguredSourcesAtRef(github, siteConfig, remoteHeadSha, entitlement);

          const conflicts: ConflictItem[] = [];
          for (const edit of validated.edits) {
            const ref = nodesById.get(edit.elementId);
            if (!ref) {
              return errorResponse(
                422,
                'UNEDITABLE_ELEMENT',
                `Element "${edit.elementId}" is not found or not statically editable.`,
              );
            }
            if (ref.node.text !== edit.oldValue) {
              conflicts.push({
                elementId: edit.elementId,
                pagePath: ref.pagePath,
                locale: ref.node.locale,
                baseValue: edit.oldValue,
                localValue: edit.newValue,
                remoteValue: ref.node.text,
              });
            }
          }

          if (resolution !== 'keep-mine') {
            if (conflicts.length > 0) {
              await writeAuditLog(db, {
                siteId,
                actor: auth.ownerEmail,
                action: 'release.publish',
                outcome: 'conflict',
                errorCode: 'CONFLICT_CONTENT_MISMATCH',
                metadata: {
                  baseSha,
                  remoteHeadSha,
                  conflictElementIds: conflicts.map((c) => c.elementId),
                },
                createdAt: nowIso,
              });
              return errorResponse(
                409,
                'CONFLICT_CONTENT_MISMATCH',
                'Remote copy changed concurrently on main. Review both versions before choosing resolution.',
                {
                  baseSha,
                  headSha: remoteHeadSha,
                  remoteHeadSha,
                  conflicts,
                },
              );
            }

            if (baseSha !== remoteHeadSha) {
              await writeAuditLog(db, {
                siteId,
                actor: auth.ownerEmail,
                action: 'release.publish',
                outcome: 'conflict',
                errorCode: 'CONFLICT_BASE_SHA',
                metadata: { baseSha, remoteHeadSha },
                createdAt: nowIso,
              });
              return errorResponse(
                409,
                'CONFLICT_BASE_SHA',
                'Branch HEAD moved since this draft was loaded. Refresh or confirm with resolution: "keep-mine".',
                {
                  baseSha,
                  headSha: remoteHeadSha,
                  remoteHeadSha,
                  conflicts: [],
                },
              );
            }
          }

          const applied = await applyPatchedCommitAndRecordRelease({
            db,
            github,
            siteConfig,
            siteId,
            branch,
            productionOrigin,
            owner: auth,
            nowIso,
            remoteHeadSha,
            edits: validated.edits,
            nodesById,
            strictOldTextMatch: resolution !== 'keep-mine',
            summary: summaryInput,
            commitMessage: `figuring: ${summaryInput}`,
            rollbackOfReleaseId: null,
          });

          if (!applied.ok) {
            return errorResponse(applied.status, applied.errorCode, applied.message, applied.extra);
          }

          // Clear owner's draft after successful commit
          await db
            .prepare('DELETE FROM drafts WHERE site_id = ? AND owner_id = ?')
            .bind(siteId, auth.ownerId)
            .run();

          await writeAuditLog(db, {
            siteId,
            actor: auth.ownerEmail,
            action: 'release.publish',
            outcome: 'ok',
            releaseId: applied.release.releaseId,
            metadata: {
              commitSha: applied.release.commitSha,
              baseSha: applied.release.baseSha,
              resolution,
              editedCount: applied.release.edits.length,
            },
            createdAt: nowIso,
          });

          const responsePayload = {
            ok: true,
            replayed: false,
            release: applied.release,
          };

          await db
            .prepare(
              `INSERT INTO idempotency_keys (idem_key, scope, request_hash, status_code, response_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              idempotencyKey,
              idemScope,
              requestHash,
              201,
              JSON.stringify(responsePayload),
              nowIso,
            )
            .run();

          return jsonResponse(responsePayload, 201);
        }

        // 10. GET /api/figuring/releases
        if (subPath === '/releases' && method === 'GET') {
          const rows = await db
            .prepare(
              `SELECT release_id, site_id, owner_id, state, summary, base_sha, commit_sha, target_branch,
                      workflow_run_id, workflow_run_url, deployment_url, rollback_of_release_id,
                      edits_json, diffs_json, verification_json, error_code, error_message, created_at, updated_at
               FROM releases WHERE site_id = ? ORDER BY created_at DESC LIMIT 50`,
            )
            .bind(siteId)
            .all<ReleaseRow>();

          return jsonResponse({
            ok: true,
            releases: rows.results.map(mapReleaseRow),
          });
        }

        // 11. GET /api/figuring/releases/:releaseId
        const releaseDetailMatch = /^\/releases\/([^/]+)$/.exec(subPath);
        if (releaseDetailMatch && method === 'GET') {
          const releaseId = decodeURIComponent(releaseDetailMatch[1]);
          const row = await db
            .prepare(
              `SELECT release_id, site_id, owner_id, state, summary, base_sha, commit_sha, target_branch,
                      workflow_run_id, workflow_run_url, deployment_url, rollback_of_release_id,
                      edits_json, diffs_json, verification_json, error_code, error_message, created_at, updated_at
               FROM releases WHERE site_id = ? AND release_id = ?`,
            )
            .bind(siteId, releaseId)
            .first<ReleaseRow>();

          if (!row) {
            return errorResponse(404, 'NOT_FOUND', `Release "${releaseId}" not found.`);
          }

          let release = mapReleaseRow(row);
          const github = getGitHubClient();

          if (release.state === 'Deploying' && release.commitSha && github) {
            const releaseCommitSha = release.commitSha;
            const run = await github.getWorkflowRunForSha(deployWorkflow, releaseCommitSha);
            let dirty = false;

            if (run) {
              if (release.workflowRunId !== run.id || release.workflowRunUrl !== run.htmlUrl) {
                release = {
                  ...release,
                  workflowRunId: run.id,
                  workflowRunUrl: run.htmlUrl,
                  updatedAt: nowIso,
                };
                dirty = true;
              }

              if (run.status === 'completed') {
                if (run.conclusion !== 'success') {
                  release = {
                    ...release,
                    state: 'Failed',
                    errorCode: 'BUILD_FAILED',
                    errorMessage: `Deploy workflow completed with conclusion "${run.conclusion ?? 'unknown'}".`,
                    updatedAt: nowIso,
                  };
                  dirty = true;
                  await writeAuditLog(db, {
                    siteId,
                    actor: auth.ownerEmail,
                    action: 'release.failed',
                    outcome: 'failed',
                    releaseId: release.releaseId,
                    errorCode: 'BUILD_FAILED',
                    metadata: { workflowRunId: run.id, conclusion: run.conclusion },
                    createdAt: nowIso,
                  });
                } else {
                  const verifier = getLiveVerifier();
                  const verification = await verifier.verifyRelease({
                    productionOrigin,
                    expectedCommitSha: releaseCommitSha,
                    edits: release.edits.map((e) => ({
                      elementId: e.elementId,
                      pagePath: e.pagePath,
                      locale: e.locale,
                      newValue: e.newValue,
                    })),
                  });

                  if (verification.ok) {
                    release = {
                      ...release,
                      state: 'Published',
                      deploymentUrl: productionOrigin,
                      verification,
                      errorCode: null,
                      errorMessage: null,
                      updatedAt: nowIso,
                    };
                    dirty = true;
                    await writeAuditLog(db, {
                      siteId,
                      actor: auth.ownerEmail,
                      action: 'release.published',
                      outcome: 'ok',
                      releaseId: release.releaseId,
                      metadata: {
                        commitSha: release.commitSha,
                        verifiedChecks: verification.checks.length,
                      },
                      createdAt: nowIso,
                    });
                  } else {
                    const failedCheck = verification.checks.find((c) => !c.ok);
                    release = {
                      ...release,
                      state: 'Failed',
                      verification,
                      errorCode: 'LIVE_VERIFY_FAILED',
                      errorMessage:
                        failedCheck?.detail ??
                        'Live site verification failed to confirm released commit SHA and copy.',
                      updatedAt: nowIso,
                    };
                    dirty = true;
                    await writeAuditLog(db, {
                      siteId,
                      actor: auth.ownerEmail,
                      action: 'release.failed',
                      outcome: 'failed',
                      releaseId: release.releaseId,
                      errorCode: 'LIVE_VERIFY_FAILED',
                      metadata: {
                        commitSha: release.commitSha,
                        failedCheck: failedCheck ?? null,
                      },
                      createdAt: nowIso,
                    });
                  }
                }
              }
            }

            if (dirty) {
              await db
                .prepare(
                  `UPDATE releases
                   SET state = ?, workflow_run_id = ?, workflow_run_url = ?, deployment_url = ?,
                       verification_json = ?, error_code = ?, error_message = ?, updated_at = ?
                   WHERE site_id = ? AND release_id = ?`,
                )
                .bind(
                  release.state,
                  release.workflowRunId,
                  release.workflowRunUrl,
                  release.deploymentUrl,
                  release.verification ? JSON.stringify(release.verification) : null,
                  release.errorCode,
                  release.errorMessage,
                  release.updatedAt,
                  siteId,
                  release.releaseId,
                )
                .run();
            }
          }

          return jsonResponse({ ok: true, release });
        }

        // 12. POST /api/figuring/releases/:releaseId/rollback
        const rollbackMatch = /^\/releases\/([^/]+)\/rollback$/.exec(subPath);
        if (rollbackMatch && method === 'POST') {
          const github = getGitHubClient();
          if (!github) {
            return errorResponse(503, 'GITHUB_NOT_CONFIGURED', 'GitHub credentials are not configured.');
          }

          const targetReleaseId = decodeURIComponent(rollbackMatch[1]);
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;

          if (containsForbiddenPathKey(bodyRes.data)) {
            return errorResponse(400, 'PATH_FORBIDDEN', 'Client-supplied file paths are forbidden.');
          }

          const forceOverwriteConflicts = bodyRes.data.forceOverwriteConflicts === true;
          const idempotencyKey =
            typeof bodyRes.data.idempotencyKey === 'string' && bodyRes.data.idempotencyKey.trim()
              ? bodyRes.data.idempotencyKey.trim()
              : request.headers.get('Idempotency-Key')?.trim() ?? '';

          const targetRow = await db
            .prepare(
              `SELECT release_id, site_id, owner_id, state, summary, base_sha, commit_sha, target_branch,
                      workflow_run_id, workflow_run_url, deployment_url, rollback_of_release_id,
                      edits_json, diffs_json, verification_json, error_code, error_message, created_at, updated_at
               FROM releases WHERE site_id = ? AND release_id = ?`,
            )
            .bind(siteId, targetReleaseId)
            .first<ReleaseRow>();

          if (!targetRow) {
            return errorResponse(404, 'NOT_FOUND', `Release "${targetReleaseId}" not found.`);
          }

          const targetRelease = mapReleaseRow(targetRow);
          if (!targetRelease.commitSha || targetRelease.edits.length === 0) {
            return errorResponse(
              400,
              'INVALID_STATE',
              'Target release has no committed edits to roll back.',
            );
          }

          const idemScope = `rollback:${siteId}:${auth.ownerId}:${targetReleaseId}`;
          const requestHash = sha256Hex(
            JSON.stringify({ targetReleaseId, forceOverwriteConflicts }),
          );

          if (idempotencyKey) {
            const existingIdem = await db
              .prepare(
                'SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE scope = ? AND idem_key = ?',
              )
              .bind(idemScope, idempotencyKey)
              .first<IdempotencyRow>();
            if (existingIdem) {
              if (existingIdem.request_hash !== requestHash) {
                return errorResponse(
                  409,
                  'IDEMPOTENCY_MISMATCH',
                  'This idempotencyKey was already used with different rollback parameters.',
                );
              }
              const cachedPayload = safeJsonParse<Record<string, unknown>>(
                existingIdem.response_json,
                {},
              );
              return jsonResponse({ ...cachedPayload, replayed: true }, existingIdem.status_code);
            }
          }

          // Reverse edits: restore oldValue from newValue on current HEAD
          const reverseEdits: DraftEdit[] = targetRelease.edits.map((e) => ({
            elementId: e.elementId,
            pagePath: e.pagePath,
            locale: e.locale,
            oldValue: e.newValue,
            newValue: e.oldValue,
          }));

          const remoteHeadSha = await github.getBranchHeadSha(branch);
          const { nodesById } = await scanConfiguredSourcesAtRef(github, siteConfig, remoteHeadSha, entitlement);

          const conflicts: ConflictItem[] = [];
          for (const rev of reverseEdits) {
            const ref = nodesById.get(rev.elementId);
            if (!ref) {
              return errorResponse(
                422,
                'UNEDITABLE_ELEMENT',
                `Element "${rev.elementId}" is no longer statically editable on "${branch}".`,
              );
            }
            if (ref.node.text !== rev.oldValue) {
              conflicts.push({
                elementId: rev.elementId,
                pagePath: ref.pagePath,
                locale: ref.node.locale,
                baseValue: rev.oldValue,
                localValue: rev.newValue,
                remoteValue: ref.node.text,
              });
            }
          }

          if (conflicts.length > 0 && !forceOverwriteConflicts) {
            await writeAuditLog(db, {
              siteId,
              actor: auth.ownerEmail,
              action: 'release.rollback',
              outcome: 'conflict',
              releaseId: targetReleaseId,
              errorCode: 'CONFLICT_CONTENT_MISMATCH',
              metadata: { remoteHeadSha, conflicts: conflicts.map((c) => c.elementId) },
              createdAt: nowIso,
            });
            return errorResponse(
              409,
              'CONFLICT_CONTENT_MISMATCH',
              'Target elements changed after this release. Confirm with forceOverwriteConflicts: true to restore.',
              {
                headSha: remoteHeadSha,
                remoteHeadSha,
                conflicts,
              },
            );
          }

          const rollbackSummary = `Rollback ${targetRelease.releaseId}: ${targetRelease.summary}`;
          const applied = await applyPatchedCommitAndRecordRelease({
            db,
            github,
            siteConfig,
            siteId,
            branch,
            productionOrigin,
            owner: auth,
            nowIso,
            remoteHeadSha,
            edits: reverseEdits,
            nodesById,
            strictOldTextMatch: !forceOverwriteConflicts,
            summary: rollbackSummary.slice(0, 200),
            commitMessage: `figuring: rollback ${targetRelease.releaseId} (${targetRelease.commitSha.slice(0, 10)})`,
            rollbackOfReleaseId: targetRelease.releaseId,
          });

          if (!applied.ok) {
            return errorResponse(applied.status, applied.errorCode, applied.message, applied.extra);
          }

          await writeAuditLog(db, {
            siteId,
            actor: auth.ownerEmail,
            action: 'release.rollback',
            outcome: 'ok',
            releaseId: applied.release.releaseId,
            metadata: {
              rollbackOfReleaseId: targetRelease.releaseId,
              commitSha: applied.release.commitSha,
              forceOverwriteConflicts,
            },
            createdAt: nowIso,
          });

          const responsePayload = {
            ok: true,
            replayed: false,
            release: applied.release,
          };

          if (idempotencyKey) {
            await db
              .prepare(
                `INSERT INTO idempotency_keys (idem_key, scope, request_hash, status_code, response_json, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
              )
              .bind(
                idempotencyKey,
                idemScope,
                requestHash,
                201,
                JSON.stringify(responsePayload),
                nowIso,
              )
              .run();
          }

          return jsonResponse(responsePayload, 201);
        }

        // 13. GET /api/figuring/ledger
        if (subPath === '/ledger' && method === 'GET') {
          const rows = await db
            .prepare(
              `SELECT element_id, site_id, file_path, page_path, locale, author,
                      previous_hash, current_hash, current_text_preview, source_sha, published_sha, status, updated_at
               FROM manual_ledger WHERE site_id = ? ORDER BY updated_at DESC`,
            )
            .bind(siteId)
            .all<LedgerRow>();

          return jsonResponse({
            ok: true,
            entries: rows.results.map(mapLedgerRowToClient),
          });
        }

        // 14. POST /api/figuring/ledger/:elementId/unlock
        const unlockMatch = /^\/ledger\/(.+)\/unlock$/.exec(subPath);
        if (unlockMatch && method === 'POST') {
          const elementId = decodeURIComponent(unlockMatch[1]);
          const row = await db
            .prepare(
              `SELECT element_id, site_id, file_path, page_path, locale, author,
                      previous_hash, current_hash, current_text_preview, source_sha, published_sha, status, updated_at
               FROM manual_ledger WHERE site_id = ? AND element_id = ?`,
            )
            .bind(siteId, elementId)
            .first<LedgerRow>();

          if (!row) {
            return errorResponse(
              404,
              'NOT_FOUND',
              `Ledger entry for "${elementId}" not found.`,
            );
          }

          let commitSha: string | null = null;
          const github = getGitHubClient();

          // Sync `.figuring/ledger.json` in Git so CI `figuring check` honors the unlock
          if (github && row.status === 'protected') {
            const remoteHeadSha = await github.getBranchHeadSha(branch);
            const rawLedger = await github.getFileContent(siteConfig.ledgerPath, remoteHeadSha);
            const repoLedger = parseRepoLedger(rawLedger);
            const matchIdx = repoLedger.findIndex(
              (entry) => entry.elementId === elementId && entry.status === 'protected',
            );
            if (matchIdx !== -1) {
              const updatedRepoLedger = repoLedger.map((entry, idx) =>
                idx === matchIdx
                  ? { ...entry, status: 'unlocked' as const, timestamp: nowIso }
                  : entry,
              );
              try {
                const committed = await github.commitFilesCas({
                  branch,
                  expectedHeadSha: remoteHeadSha,
                  message: `figuring: unlock protected copy ${elementId}`,
                  files: [
                    {
                      path: siteConfig.ledgerPath,
                      content: `${JSON.stringify(updatedRepoLedger, null, 2)}\n`,
                    },
                  ],
                });
                commitSha = committed.commitSha;
              } catch (err) {
                if (err instanceof GitHubConflictError) {
                  return errorResponse(
                    409,
                    'CONFLICT_CONCURRENT_WRITE',
                    err.message,
                    { headSha: remoteHeadSha, remoteHeadSha },
                  );
                }
                throw err;
              }
            }
          }

          await db
            .prepare(
              `UPDATE manual_ledger SET status = 'unlocked', updated_at = ? WHERE site_id = ? AND element_id = ?`,
            )
            .bind(nowIso, siteId, elementId)
            .run();

          const updatedEntry: ClientLedgerEntry = {
            ...mapLedgerRowToClient(row),
            status: 'unlocked',
            updatedAt: nowIso,
          };

          await writeAuditLog(db, {
            siteId,
            actor: auth.ownerEmail,
            action: 'ledger.unlock',
            outcome: 'ok',
            metadata: { elementId, commitSha },
            createdAt: nowIso,
          });

          return jsonResponse({
            ok: true,
            entry: updatedEntry,
            commitSha,
          });
        }


        return errorResponse(404, 'NOT_FOUND', `Unknown API route "${method} ${pathname}".`);
      } catch (err) {
        if (err instanceof VerificationSecurityError) {
          return errorResponse(400, err.code, err.message);
        }
        if (err instanceof GitHubConflictError) {
          return errorResponse(409, 'CONFLICT_CONCURRENT_WRITE', err.message);
        }
        if (err instanceof GitHubApiError) {
          return errorResponse(
            502,
            'GITHUB_API_ERROR',
            `GitHub API request failed (HTTP ${err.status}): ${err.message}`,
          );
        }
        return errorResponse(
          500,
          'INTERNAL_ERROR',
          err instanceof Error ? err.message : 'Unexpected server error.',
        );
      }
    },
  };
}
