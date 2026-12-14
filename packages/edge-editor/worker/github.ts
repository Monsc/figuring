/**
 * Native-fetch GitHub REST API client for Cloudflare Workers.
 * Uses UTF-8 safe base64 encoding/decoding and strictly non-force CAS ref updates (`force: false`).
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Encodes an arbitrary UTF-8 string (including Chinese, CJK punctuation, emoji, large files)
 * to Base64 without `btoa` Latin1 corruption or call-stack overflow.
 */
export function utf8ToBase64(text: string): string {
  const bytes = textEncoder.encode(text);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let part = '';
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]);
    }
    binary += part;
  }
  return btoa(binary);
}

/**
 * Decodes a Base64 string (including GitHub's 60-char line-wrapped base64 payloads)
 * strictly as UTF-8 bytes using `TextDecoder` (never the `atob` Latin1 bug).
 */
export function base64ToUtf8(base64Input: string): string {
  const cleaned = base64Input.replace(/\s+/g, '');
  if (cleaned.length === 0) return '';
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return textDecoder.decode(bytes);
}

export class GitHubConflictError extends Error {
  readonly status: number;

  constructor(message: string, status = 422) {
    super(message);
    this.name = 'GitHubConflictError';
    this.status = status;
  }
}

export class GitHubApiError extends Error {
  readonly status: number;
  readonly endpoint: string;

  constructor(message: string, status: number, endpoint: string) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.endpoint = endpoint;
  }
}

export interface GitHubFileCommit {
  path: string;
  content: string;
}

export interface GitHubWorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
}

export interface GitHubClient {
  getBranchHeadSha(branch: string): Promise<string>;
  getFileContent(filePath: string, ref: string): Promise<string | null>;
  commitFilesCas(params: {
    branch: string;
    expectedHeadSha: string;
    message: string;
    files: GitHubFileCommit[];
  }): Promise<{ commitSha: string }>;
  getWorkflowRunForSha(workflowFile: string, commitSha: string): Promise<GitHubWorkflowRun | null>;
}

function encodePathSegments(pathValue: string): string {
  return pathValue
    .split('/')
    .filter((s) => s.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export interface GitHubRestClientOptions {
  repo: string; // e.g. 'owner/repo'
  token: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export class GitHubRestClient implements GitHubClient {
  private readonly owner: string;
  private readonly repoName: string;
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: GitHubRestClientOptions) {
    const parts = options.repo.trim().split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`Invalid GitHub repository "${options.repo}". Expected "owner/repo".`);
    }
    if (!options.token || !options.token.trim()) {
      throw new Error('GitHub token is required.');
    }
    this.owner = parts[0];
    this.repoName = parts[1];
    this.token = options.token.trim();
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const url = `${this.apiBaseUrl}${endpointPath}`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'figuring-control-plane/0.1',
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(body);
    }

    const fetchFn = this.fetchFn;
    const res = await fetchFn(url, init);
    const rawText = await res.text();
    let parsed: unknown = null;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { message: rawText.slice(0, 300) };
      }
    }

    if (!res.ok) {
      const errMessage =
        typeof parsed === 'object' &&
        parsed !== null &&
        'message' in parsed &&
        typeof (parsed as { message?: unknown }).message === 'string'
          ? (parsed as { message: string }).message
          : `GitHub API error (${res.status})`;
      throw new GitHubApiError(errMessage, res.status, endpointPath);
    }

    return { status: res.status, data: parsed as T };
  }

  async getBranchHeadSha(branch: string): Promise<string> {
    const endpoint = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repoName)}/git/ref/heads/${encodePathSegments(branch)}`;
    const { data } = await this.requestJson<{ object?: { sha?: string } }>('GET', endpoint);
    const sha = data?.object?.sha;
    if (typeof sha !== 'string' || sha.length < 7) {
      throw new GitHubApiError('GitHub ref response missing commit SHA.', 502, endpoint);
    }
    return sha;
  }

  async getFileContent(filePath: string, ref: string): Promise<string | null> {
    const endpoint = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repoName)}/contents/${encodePathSegments(filePath)}?ref=${encodeURIComponent(ref)}`;
    try {
      const { data } = await this.requestJson<{ encoding?: string; content?: string; type?: string }>(
        'GET',
        endpoint,
      );
      if (data.type && data.type !== 'file') {
        throw new GitHubApiError(`Expected file at "${filePath}", got "${data.type}".`, 422, endpoint);
      }
      if (data.encoding === 'base64' && typeof data.content === 'string') {
        return base64ToUtf8(data.content);
      }
      if (typeof data.content === 'string') {
        return data.content;
      }
      throw new GitHubApiError(`Unexpected GitHub contents payload for "${filePath}".`, 502, endpoint);
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async commitFilesCas(params: {
    branch: string;
    expectedHeadSha: string;
    message: string;
    files: GitHubFileCommit[];
  }): Promise<{ commitSha: string }> {
    const repoBase = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repoName)}`;

    // 1. Resolve base tree SHA from expectedHeadSha
    const { data: baseCommit } = await this.requestJson<{ tree?: { sha?: string } }>(
      'GET',
      `${repoBase}/git/commits/${encodeURIComponent(params.expectedHeadSha)}`,
    );
    const baseTreeSha = baseCommit?.tree?.sha;
    if (typeof baseTreeSha !== 'string' || baseTreeSha.length < 7) {
      throw new GitHubApiError('Failed to resolve base tree SHA.', 502, `${repoBase}/git/commits`);
    }

    // 2. Create blobs using UTF-8 base64 so Unicode & exact bytes are preserved
    const treeEntries: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string }> = [];
    for (const file of params.files) {
      const { data: blob } = await this.requestJson<{ sha?: string }>(
        'POST',
        `${repoBase}/git/blobs`,
        {
          content: utf8ToBase64(file.content),
          encoding: 'base64',
        },
      );
      if (typeof blob?.sha !== 'string') {
        throw new GitHubApiError(`Failed to create blob for "${file.path}".`, 502, `${repoBase}/git/blobs`);
      }
      treeEntries.push({
        path: file.path,
        mode: '100644',
        type: 'blob',
        sha: blob.sha,
      });
    }

    // 3. Create new tree rooted on base_tree
    const { data: newTree } = await this.requestJson<{ sha?: string }>(
      'POST',
      `${repoBase}/git/trees`,
      {
        base_tree: baseTreeSha,
        tree: treeEntries,
      },
    );
    if (typeof newTree?.sha !== 'string') {
      throw new GitHubApiError('Failed to create Git tree.', 502, `${repoBase}/git/trees`);
    }

    // 4. Create new commit with parent = expectedHeadSha
    const { data: newCommit } = await this.requestJson<{ sha?: string }>(
      'POST',
      `${repoBase}/git/commits`,
      {
        message: params.message,
        tree: newTree.sha,
        parents: [params.expectedHeadSha],
      },
    );
    const newCommitSha = newCommit?.sha;
    if (typeof newCommitSha !== 'string') {
      throw new GitHubApiError('Failed to create Git commit.', 502, `${repoBase}/git/commits`);
    }

    // 5. Strictly non-force CAS ref update (NEVER passes force: true)
    try {
      await this.requestJson(
        'PATCH',
        `${repoBase}/git/refs/heads/${encodePathSegments(params.branch)}`,
        {
          sha: newCommitSha,
          force: false,
        },
      );
    } catch (err) {
      if (err instanceof GitHubApiError && (err.status === 422 || err.status === 409)) {
        throw new GitHubConflictError(
          `Branch "${params.branch}" moved concurrently during CAS ref update (HTTP ${err.status}).`,
          err.status,
        );
      }
      throw err;
    }

    return { commitSha: newCommitSha };
  }

  async getWorkflowRunForSha(
    workflowFile: string,
    commitSha: string,
  ): Promise<GitHubWorkflowRun | null> {
    const endpoint = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repoName)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${encodeURIComponent(commitSha)}&per_page=5`;
    try {
      const { data } = await this.requestJson<{
        workflow_runs?: Array<{
          id: number;
          head_sha: string;
          status: string;
          conclusion: string | null;
          html_url: string;
        }>;
      }>('GET', endpoint);

      const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      const matching = runs.find((r) => r.head_sha === commitSha);
      if (!matching) {
        return null;
      }
      return {
        id: matching.id,
        status: matching.status,
        conclusion: matching.conclusion ?? null,
        htmlUrl: matching.html_url,
      };
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }
}
