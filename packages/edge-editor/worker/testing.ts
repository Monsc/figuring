/**
 * Faithful zero-dependency in-memory test doubles for unit tests and local Playwright E2E.
 * NOT imported by `worker/index.ts` (never bundled into the production Cloudflare Worker).
 */

import { scanStructuredCopyEdge, sha256Hex } from '@figuring/engine/edge';
import type { D1Database, D1PreparedStatement, D1Result } from './env.ts';
import {
  GitHubConflictError,
  type GitHubClient,
  type GitHubFileCommit,
  type GitHubWorkflowRun,
} from './github.ts';
import {
  DEFAULT_SITE_CONFIG,
  resolveElementRoute,
  type FiguringSiteConfig,
} from './siteConfig.ts';
import type {
  LiveVerificationCheck,
  LiveVerificationResult,
  LiveVerifier,
  VerifiableEdit,
} from './verify.ts';

type Row = Record<string, unknown>;

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

/**
 * In-memory SQLite-faithful D1Database covering all 7 tables and queries used by the Figuring Worker.
 */
export class MemoryD1Database implements D1Database {
  readonly sessions = new Map<string, Row>();
  readonly drafts = new Map<string, Row>(); // key: `${site_id}::${owner_id}`
  readonly releases = new Map<string, Row>(); // key: release_id
  readonly manualLedger = new Map<string, Row>(); // key: `${site_id}::${element_id}`
  readonly idempotencyKeys = new Map<string, Row>(); // key: `${scope}::${idem_key}`
  readonly auditLogs: Row[] = [];
  readonly rateLimits = new Map<string, Row>(); // key: bucket_key

  prepare(query: string): D1PreparedStatement {
    const sql = normalizeSql(query);
    let params: unknown[] = [];

    const execute = async <T = Row>(): Promise<D1Result<T>> => {
      return this.runQuery<T>(sql, params);
    };

    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        params = values;
        return stmt;
      },
      async first<T = Row>(colName?: string): Promise<T | null> {
        const res = await execute<Row>();
        const row = res.results[0];
        if (!row) return null;
        if (colName !== undefined) {
          return (row[colName] as T) ?? null;
        }
        return row as T;
      },
      async all<T = Row>(): Promise<D1Result<T>> {
        return execute<T>();
      },
      async run<T = Row>(): Promise<D1Result<T>> {
        return execute<T>();
      },
    };

    return stmt;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const out: D1Result<T>[] = [];
    for (const s of statements) {
      out.push(await s.all<T>());
    }
    return out;
  }

  private runQuery<T>(sql: string, params: unknown[]): D1Result<T> {
    // --- rate_limits ---
    if (sql.startsWith('SELECT window_start, count FROM rate_limits WHERE bucket_key = ?')) {
      const row = this.rateLimits.get(String(params[0]));
      return { success: true, results: row ? ([{ ...row }] as T[]) : [] };
    }
    if (sql.startsWith('INSERT INTO rate_limits')) {
      const key = String(params[0]);
      const windowStart = Number(params[1]);
      this.rateLimits.set(key, { bucket_key: key, window_start: windowStart, count: 1 });
      return { success: true, results: [], meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?')) {
      const key = String(params[0]);
      const row = this.rateLimits.get(key);
      if (row) {
        row.count = Number(row.count) + 1;
        return { success: true, results: [], meta: { changes: 1 } };
      }
      return { success: true, results: [], meta: { changes: 0 } };
    }
    if (sql.startsWith('UPDATE rate_limits SET count = ? WHERE bucket_key = ?')) {
      const count = Number(params[0]);
      const key = String(params[1]);
      const row = this.rateLimits.get(key);
      if (row) {
        row.count = count;
        return { success: true, results: [], meta: { changes: 1 } };
      }
      return { success: true, results: [], meta: { changes: 0 } };
    }
    if (sql.startsWith('DELETE FROM rate_limits WHERE bucket_key = ?')) {
      const existed = this.rateLimits.delete(String(params[0]));
      return { success: true, results: [], meta: { changes: existed ? 1 : 0 } };
    }

    // --- sessions ---
    if (sql.startsWith('INSERT INTO sessions')) {
      const row: Row = {
        session_id: params[0],
        owner_id: params[1],
        owner_email: params[2],
        expires_at: params[3],
        created_at: params[4],
      };
      this.sessions.set(String(params[0]), row);
      return { success: true, results: [], meta: { changes: 1 } };
    }
    if (sql.startsWith('SELECT session_id, owner_id, owner_email, expires_at FROM sessions WHERE session_id = ?')) {
      const row = this.sessions.get(String(params[0]));
      return { success: true, results: row ? ([{ ...row }] as T[]) : [] };
    }
    if (sql.startsWith('DELETE FROM sessions WHERE session_id = ?')) {
      const existed = this.sessions.delete(String(params[0]));
      return { success: true, results: [], meta: { changes: existed ? 1 : 0 } };
    }

    // --- drafts ---
    if (sql.startsWith('SELECT draft_id, site_id, owner_id, base_sha, edits_json, updated_at FROM drafts WHERE site_id = ? AND owner_id = ?')) {
      const row = this.drafts.get(`${String(params[0])}::${String(params[1])}`);
      return { success: true, results: row ? ([{ ...row }] as T[]) : [] };
    }
    if (sql.startsWith('SELECT draft_id FROM drafts WHERE site_id = ? AND owner_id = ?')) {
      const row = this.drafts.get(`${String(params[0])}::${String(params[1])}`);
      return { success: true, results: row ? ([{ draft_id: row.draft_id }] as T[]) : [] };
    }
    if (sql.startsWith('SELECT base_sha, edits_json FROM drafts WHERE site_id = ? AND owner_id = ?')) {
      const row = this.drafts.get(`${String(params[0])}::${String(params[1])}`);
      return {
        success: true,
        results: row ? ([{ base_sha: row.base_sha, edits_json: row.edits_json }] as T[]) : [],
      };
    }
    if (sql.startsWith('INSERT INTO drafts')) {
      const key = `${String(params[1])}::${String(params[2])}`;
      const existing = this.drafts.get(key);
      this.drafts.set(key, {
        draft_id: existing ? existing.draft_id : params[0],
        site_id: params[1],
        owner_id: params[2],
        base_sha: params[3],
        edits_json: params[4],
        updated_at: params[5],
      });
      return { success: true, results: [], meta: { changes: 1 } };
    }
    if (sql.startsWith('DELETE FROM drafts WHERE site_id = ? AND owner_id = ?')) {
      const existed = this.drafts.delete(`${String(params[0])}::${String(params[1])}`);
      return { success: true, results: [], meta: { changes: existed ? 1 : 0 } };
    }

    // --- releases ---
    if (sql.startsWith('INSERT INTO releases')) {
      const row: Row = {
        release_id: params[0],
        site_id: params[1],
        owner_id: params[2],
        state: params[3],
        summary: params[4],
        base_sha: params[5],
        commit_sha: params[6],
        target_branch: params[7],
        workflow_run_id: params[8],
        workflow_run_url: params[9],
        deployment_url: params[10],
        rollback_of_release_id: params[11],
        edits_json: params[12],
        diffs_json: params[13],
        verification_json: params[14],
        error_code: params[15],
        error_message: params[16],
        created_at: params[17],
        updated_at: params[18],
      };
      this.releases.set(String(params[0]), row);
      return { success: true, results: [], meta: { changes: 1 } };
    }
    if (sql.includes('FROM releases WHERE site_id = ? ORDER BY created_at DESC LIMIT 50')) {
      const siteId = String(params[0]);
      const rows = Array.from(this.releases.values())
        .filter((r) => r.site_id === siteId)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, 50)
        .map((r) => ({ ...r }));
      return { success: true, results: rows as T[] };
    }
    if (sql.includes('FROM releases WHERE site_id = ? AND release_id = ?')) {
      const siteId = String(params[0]);
      const releaseId = String(params[1]);
      const row = this.releases.get(releaseId);
      if (row && row.site_id === siteId) {
        return { success: true, results: [{ ...row }] as T[] };
      }
      return { success: true, results: [] };
    }
    if (sql.startsWith('UPDATE releases SET state = ?')) {
      const siteId = String(params[8]);
      const releaseId = String(params[9]);
      const row = this.releases.get(releaseId);
      if (row && row.site_id === siteId) {
        row.state = params[0];
        row.workflow_run_id = params[1];
        row.workflow_run_url = params[2];
        row.deployment_url = params[3];
        row.verification_json = params[4];
        row.error_code = params[5];
        row.error_message = params[6];
        row.updated_at = params[7];
        return { success: true, results: [], meta: { changes: 1 } };
      }
      return { success: true, results: [], meta: { changes: 0 } };
    }

    // --- manual_ledger ---
    if (sql.startsWith('SELECT element_id, status FROM manual_ledger WHERE site_id = ?')) {
      const siteId = String(params[0]);
      const rows = Array.from(this.manualLedger.values())
        .filter((r) => r.site_id === siteId)
        .map((r) => ({ element_id: r.element_id, status: r.status }));
      return { success: true, results: rows as T[] };
    }
    if (sql.includes('FROM manual_ledger WHERE site_id = ? ORDER BY updated_at DESC')) {
      const siteId = String(params[0]);
      const rows = Array.from(this.manualLedger.values())
        .filter((r) => r.site_id === siteId)
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
        .map((r) => ({ ...r }));
      return { success: true, results: rows as T[] };
    }
    if (sql.includes('FROM manual_ledger WHERE site_id = ? AND element_id = ?')) {
      const row = this.manualLedger.get(`${String(params[0])}::${String(params[1])}`);
      return { success: true, results: row ? ([{ ...row }] as T[]) : [] };
    }
    if (sql.startsWith('INSERT INTO manual_ledger')) {
      const key = `${String(params[1])}::${String(params[0])}`;
      this.manualLedger.set(key, {
        element_id: params[0],
        site_id: params[1],
        file_path: params[2],
        page_path: params[3],
        locale: params[4],
        author: params[5],
        previous_hash: params[6],
        current_hash: params[7],
        current_text_preview: params[8],
        source_sha: params[9],
        published_sha: params[10],
        status: params[11],
        updated_at: params[12],
      });
      return { success: true, results: [], meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE manual_ledger SET status = 'unlocked'")) {
      const key = `${String(params[1])}::${String(params[2])}`;
      const row = this.manualLedger.get(key);
      if (row) {
        row.status = 'unlocked';
        row.updated_at = params[0];
        return { success: true, results: [], meta: { changes: 1 } };
      }
      return { success: true, results: [], meta: { changes: 0 } };
    }

    // --- idempotency_keys ---
    if (sql.startsWith('SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE scope = ? AND idem_key = ?')) {
      const row = this.idempotencyKeys.get(`${String(params[0])}::${String(params[1])}`);
      return { success: true, results: row ? ([{ ...row }] as T[]) : [] };
    }
    if (sql.startsWith('INSERT INTO idempotency_keys')) {
      const key = `${String(params[1])}::${String(params[0])}`;
      this.idempotencyKeys.set(key, {
        idem_key: params[0],
        scope: params[1],
        request_hash: params[2],
        status_code: params[3],
        response_json: params[4],
        created_at: params[5],
      });
      return { success: true, results: [], meta: { changes: 1 } };
    }

    // --- audit_logs ---
    if (sql.startsWith('INSERT INTO audit_logs')) {
      this.auditLogs.push({
        audit_id: params[0],
        site_id: params[1],
        actor: params[2],
        action: params[3],
        outcome: params[4],
        release_id: params[5],
        error_code: params[6],
        metadata_json: params[7],
        created_at: params[8],
      });
      return { success: true, results: [], meta: { changes: 1 } };
    }


    throw new Error(`MemoryD1Database: unsupported SQL query: ${sql}`);
  }
}

export interface MemoryGitCommit {
  sha: string;
  parentSha: string | null;
  message: string;
  files: Map<string, string>;
}

/**
 * Faithful in-memory GitHub repository double supporting commit history, non-force CAS commits,
 * and workflow run states for deterministic unit & E2E testing.
 */
export class MemoryGitHubClient implements GitHubClient {
  private readonly commits = new Map<string, MemoryGitCommit>();
  private readonly branches = new Map<string, string>();
  readonly history: MemoryGitCommit[] = [];
  readonly workflowRuns = new Map<string, GitHubWorkflowRun>();
  private seq = 0;

  /** Optional hook to simulate a concurrent third-party commit right before CAS ref update. */
  beforeCasCommit?: () => void;

  /** When true, automatically registers a completed 'success' workflow run for every new commit. */
  autoCompleteWorkflows = false;

  constructor(initialFiles: Record<string, string>, defaultBranch = 'main') {
    const fileMap = new Map<string, string>(Object.entries(initialFiles));
    const initialSha = sha256Hex(`initial:${JSON.stringify(initialFiles)}`);
    const rootCommit: MemoryGitCommit = {
      sha: initialSha,
      parentSha: null,
      message: 'initial commit',
      files: fileMap,
    };
    this.commits.set(initialSha, rootCommit);
    this.branches.set(defaultBranch, initialSha);
    this.history.push(rootCommit);
  }

  getHeadCommit(branch = 'main'): MemoryGitCommit {
    const sha = this.branches.get(branch);
    if (!sha) throw new Error(`Branch "${branch}" not found.`);
    return this.commits.get(sha)!;
  }

  setWorkflowRun(commitSha: string, run: GitHubWorkflowRun): void {
    this.workflowRuns.set(commitSha, run);
  }

  /** Simulates an external third-party commit directly on the branch (e.g., AI PR merge). */
  externalCommit(branch: string, message: string, fileUpdates: Record<string, string>): string {
    const headSha = this.branches.get(branch);
    if (!headSha) throw new Error(`Branch "${branch}" not found.`);
    const parent = this.commits.get(headSha)!;
    const nextFiles = new Map(parent.files);
    for (const [k, v] of Object.entries(fileUpdates)) {
      nextFiles.set(k, v);
    }
    this.seq++;
    const nextSha = sha256Hex(`ext:${this.seq}:${headSha}:${message}:${JSON.stringify(fileUpdates)}`);
    const commit: MemoryGitCommit = {
      sha: nextSha,
      parentSha: headSha,
      message,
      files: nextFiles,
    };
    this.commits.set(nextSha, commit);
    this.branches.set(branch, nextSha);
    this.history.push(commit);
    return nextSha;
  }

  async getBranchHeadSha(branch: string): Promise<string> {
    const sha = this.branches.get(branch);
    if (!sha) throw new Error(`Branch "${branch}" not found.`);
    return sha;
  }

  async getFileContent(filePath: string, ref: string): Promise<string | null> {
    const sha = this.commits.has(ref) ? ref : this.branches.get(ref);
    if (!sha) return null;
    const commit = this.commits.get(sha);
    if (!commit) return null;
    return commit.files.get(filePath) ?? null;
  }

  async commitFilesCas(params: {
    branch: string;
    expectedHeadSha: string;
    message: string;
    files: GitHubFileCommit[];
  }): Promise<{ commitSha: string }> {
    if (this.beforeCasCommit) {
      const hook = this.beforeCasCommit;
      this.beforeCasCommit = undefined;
      hook();
    }

    const currentHead = this.branches.get(params.branch);
    if (!currentHead || currentHead !== params.expectedHeadSha) {
      throw new GitHubConflictError(
        `Non-force CAS update rejected: expected ${params.expectedHeadSha}, current HEAD is ${currentHead ?? 'missing'}.`,
        422,
      );
    }

    const parent = this.commits.get(currentHead)!;
    const nextFiles = new Map(parent.files);
    for (const file of params.files) {
      nextFiles.set(file.path, file.content);
    }

    this.seq++;
    const nextSha = sha256Hex(
      `cas:${this.seq}:${currentHead}:${params.message}:${JSON.stringify(params.files)}`,
    );
    const commit: MemoryGitCommit = {
      sha: nextSha,
      parentSha: currentHead,
      message: params.message,
      files: nextFiles,
    };
    this.commits.set(nextSha, commit);
    this.branches.set(params.branch, nextSha);
    this.history.push(commit);

    if (this.autoCompleteWorkflows) {
      this.workflowRuns.set(nextSha, {
        id: 1000 + this.seq,
        status: 'completed',
        conclusion: 'success',
        htmlUrl: `https://github.com/example/site/actions/runs/${1000 + this.seq}`,
      });
    }

    return { commitSha: nextSha };
  }

  async getWorkflowRunForSha(
    _workflowFile: string,
    commitSha: string,
  ): Promise<GitHubWorkflowRun | null> {
    return this.workflowRuns.get(commitSha) ?? null;
  }
}

/**
 * In-memory LiveVerifier double that checks actual committed copy inside `MemoryGitHubClient`
 * (or simulates mismatch/stale edge when configured).
 */
export class MemoryLiveVerifier implements LiveVerifier {
  private readonly github: MemoryGitHubClient;
  private readonly siteConfig: FiguringSiteConfig;

  /** Override live served SHA (null = follow current branch HEAD). */
  liveServedShaOverride: string | null = null;

  /** Optional text override per elementId to simulate stale/corrupted live HTML. */
  corruptElementText = new Map<string, string>();

  constructor(github: MemoryGitHubClient, siteConfig: FiguringSiteConfig = DEFAULT_SITE_CONFIG) {
    this.github = github;
    this.siteConfig = siteConfig;
  }

  async verifyRelease(params: {
    productionOrigin: string;
    expectedCommitSha: string;
    edits: VerifiableEdit[];
  }): Promise<LiveVerificationResult> {
    const liveSha = this.liveServedShaOverride ?? (await this.github.getBranchHeadSha(this.siteConfig.defaultBranch));
    const checks: LiveVerificationCheck[] = [];

    const shaOk = liveSha === params.expectedCommitSha;
    checks.push({
      name: 'build-manifest',
      target: '/figuring-build.json',
      ok: shaOk,
      detail: shaOk
        ? `buildSha matches ${params.expectedCommitSha.slice(0, 12)}`
        : `buildSha mismatch: expected ${params.expectedCommitSha.slice(0, 12)}, got ${liveSha.slice(0, 12)}`,
    });

    // Scan live commit's configured sources to verify actual served copy
    const liveNodes = new Map<string, { text: string; pagePath: string; locale: string | null }>();
    for (const binding of this.siteConfig.sources) {
      if (binding.kind !== 'ts-object-copy') continue;
      const content = await this.github.getFileContent(binding.filePath, liveSha);
      if (!content) continue;
      const scanned = scanStructuredCopyEdge(content, {
        exportNames: binding.exportNames,
        stripExportName: binding.stripExportName,
        idPrefix: binding.idPrefix,
      });
      for (const [id, node] of scanned.editable.entries()) {
        liveNodes.set(id, {
          text: this.corruptElementText.has(id) ? this.corruptElementText.get(id)! : node.text,
          pagePath: resolveElementRoute(id, binding),
          locale: node.locale,
        });
      }
    }

    for (const edit of params.edits) {
      const live = liveNodes.get(edit.elementId);
      const ok =
        Boolean(live) &&
        live!.text === edit.newValue &&
        live!.pagePath === edit.pagePath &&
        (live!.locale ?? null) === (edit.locale ?? null);
      checks.push({
        name: 'copy-entry',
        target: edit.elementId,
        ok,
        detail: ok
          ? `Verified live text on ${edit.pagePath} (${edit.locale ?? 'default'})`
          : `Live copy mismatch for "${edit.elementId}"`,
      });
    }

    const pages = Array.from(new Set(params.edits.map((e) => e.pagePath)));
    for (const pagePath of pages) {
      checks.push({
        name: 'page-html',
        target: pagePath,
        ok: shaOk,
        detail: shaOk
          ? `HTML <meta name="figuring-build-sha"> matches ${params.expectedCommitSha.slice(0, 12)}`
          : `HTML meta tag mismatch on ${pagePath}`,
      });
    }

    return {
      ok: checks.length > 0 && checks.every((c) => c.ok),
      verifiedAt: new Date().toISOString(),
      buildSha: liveSha,
      expectedCommitSha: params.expectedCommitSha,
      checks,
    };
  }
}
