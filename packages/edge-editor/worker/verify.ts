/**
 * Live deployment verifier with strict SSRF origin enforcement.
 * Never reports verified unless build metadata, copy snapshot entries, and rendered page meta tags
 * all match the exact released commit SHA and edited copy.
 */

export class VerificationSecurityError extends Error {
  readonly code = 'SSRF_BLOCKED';

  constructor(message: string) {
    super(message);
    this.name = 'VerificationSecurityError';
  }
}

export interface VerifiableEdit {
  elementId: string;
  pagePath: string;
  locale: string | null;
  newValue: string;
}

export interface LiveVerificationCheck {
  name: string;
  target: string;
  ok: boolean;
  detail: string;
}

export interface LiveVerificationResult {
  ok: boolean;
  verifiedAt: string;
  buildSha: string | null;
  expectedCommitSha: string;
  checks: LiveVerificationCheck[];
}

export interface LiveVerifier {
  verifyRelease(params: {
    productionOrigin: string;
    expectedCommitSha: string;
    edits: VerifiableEdit[];
  }): Promise<LiveVerificationResult>;
}

function isPrivateOrForbiddenHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  // IPv4 literals (private, link-local, metadata 169.254.169.254, loopback)
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return true; // Disallow raw IPv4 literals in production verification
  }
  // Any IPv6 literal
  if (host.includes(':')) {
    return true;
  }
  return false;
}

/**
 * Enforces SSRF guard: ONLY permits `https://` matching the configured `productionOrigin`
 * (or explicit local test mode `http://127.0.0.1` / `http://localhost` when `allowLocalhost: true`).
 */
export function assertAllowedVerificationOrigin(
  targetOrigin: string,
  allowedOrigin: string,
  options?: { allowLocalhost?: boolean },
): string {
  let targetUrl: URL;
  let allowedUrl: URL;
  try {
    targetUrl = new URL(targetOrigin);
    allowedUrl = new URL(allowedOrigin);
  } catch {
    throw new VerificationSecurityError(`Invalid verification origin URL "${targetOrigin}".`);
  }

  if (targetUrl.username || targetUrl.password || allowedUrl.username || allowedUrl.password) {
    throw new VerificationSecurityError('Userinfo is forbidden in verification origins.');
  }

  if (targetUrl.origin !== allowedUrl.origin) {
    throw new VerificationSecurityError(
      `Target origin "${targetUrl.origin}" does not match configured production origin "${allowedUrl.origin}".`,
    );
  }

  const host = targetUrl.hostname.toLowerCase();
  const isLocalHost = host === '127.0.0.1' || host === 'localhost';

  if (options?.allowLocalhost && isLocalHost) {
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      throw new VerificationSecurityError(`Disallowed protocol "${targetUrl.protocol}".`);
    }
    return targetUrl.origin;
  }

  if (targetUrl.protocol !== 'https:') {
    throw new VerificationSecurityError(
      `Production live verification requires https://, got "${targetUrl.protocol}".`,
    );
  }

  if (isPrivateOrForbiddenHost(host)) {
    throw new VerificationSecurityError(`Verification host "${host}" is blocked by SSRF guard.`);
  }

  return targetUrl.origin;
}

function isSafeRelativePagePath(pagePath: string): boolean {
  if (!pagePath.startsWith('/')) return false;
  if (pagePath.startsWith('//')) return false;
  if (pagePath.includes('..') || pagePath.includes('\\') || pagePath.includes('\0')) return false;
  return true;
}

function htmlContainsBuildShaMeta(html: string, expectedSha: string): boolean {
  // Match <meta ... name="figuring-build-sha" ... content="<sha>" ...> in either attribute order
  const metaTagRegex = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaTagRegex.exec(html)) !== null) {
    const tag = match[0];
    const hasName = /\bname\s*=\s*["']figuring-build-sha["']/i.test(tag);
    if (!hasName) continue;
    const contentMatch = /\bcontent\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (contentMatch && contentMatch[1] === expectedSha) {
      return true;
    }
  }
  return false;
}

export interface FetchLiveVerifierOptions {
  allowedOrigin: string;
  allowLocalhost?: boolean;
  fetchFn?: typeof fetch;
  clock?: () => Date;
}

export class FetchLiveVerifier implements LiveVerifier {
  private readonly allowedOrigin: string;
  private readonly allowLocalhost: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly clock: () => Date;

  constructor(options: FetchLiveVerifierOptions) {
    this.allowedOrigin = options.allowedOrigin;
    this.allowLocalhost = Boolean(options.allowLocalhost);
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.clock = options.clock ?? (() => new Date());
  }

  async verifyRelease(params: {
    productionOrigin: string;
    expectedCommitSha: string;
    edits: VerifiableEdit[];
  }): Promise<LiveVerificationResult> {
    const fetchFn = this.fetchFn;
    const now = this.clock();
    const verifiedAt = now.toISOString();
    const checks: LiveVerificationCheck[] = [];
    let observedBuildSha: string | null = null;

    const origin = assertAllowedVerificationOrigin(params.productionOrigin, this.allowedOrigin, {
      allowLocalhost: this.allowLocalhost,
    });
    const cacheBust = now.getTime();

    // 1. Check /figuring-build.json
    const buildUrl = `${origin}/figuring-build.json?t=${cacheBust}`;
    try {
      const res = await fetchFn(buildUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'Cache-Control': 'no-cache' },
      });
      if (res.status !== 200) {
        checks.push({
          name: 'build-manifest',
          target: '/figuring-build.json',
          ok: false,
          detail: `Expected HTTP 200, received ${res.status}.`,
        });
      } else {
        const json = (await res.json()) as { buildSha?: unknown };
        observedBuildSha = typeof json?.buildSha === 'string' ? json.buildSha : null;
        const ok = observedBuildSha === params.expectedCommitSha;
        checks.push({
          name: 'build-manifest',
          target: '/figuring-build.json',
          ok,
          detail: ok
            ? `buildSha matches ${params.expectedCommitSha.slice(0, 12)}`
            : `buildSha mismatch: expected ${params.expectedCommitSha.slice(0, 12)}, got ${observedBuildSha ?? 'null'}`,
        });
      }
    } catch (err) {
      checks.push({
        name: 'build-manifest',
        target: '/figuring-build.json',
        ok: false,
        detail: `Fetch failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // 2. Check /figuring-copy-snapshot.json
    const snapshotUrl = `${origin}/figuring-copy-snapshot.json?t=${cacheBust}`;
    try {
      const res = await fetchFn(snapshotUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'Cache-Control': 'no-cache' },
      });
      if (res.status !== 200) {
        checks.push({
          name: 'copy-snapshot',
          target: '/figuring-copy-snapshot.json',
          ok: false,
          detail: `Expected HTTP 200, received ${res.status}.`,
        });
      } else {
        const snapshot = (await res.json()) as {
          buildSha?: unknown;
          entries?: Record<string, { pagePath?: unknown; locale?: unknown; text?: unknown }>;
        };
        const snapSha = typeof snapshot?.buildSha === 'string' ? snapshot.buildSha : null;
        const shaMatches = snapSha === params.expectedCommitSha;
        checks.push({
          name: 'copy-snapshot-sha',
          target: '/figuring-copy-snapshot.json',
          ok: shaMatches,
          detail: shaMatches
            ? `snapshot buildSha matches ${params.expectedCommitSha.slice(0, 12)}`
            : `snapshot buildSha mismatch: expected ${params.expectedCommitSha.slice(0, 12)}, got ${snapSha ?? 'null'}`,
        });

        const entries = snapshot?.entries && typeof snapshot.entries === 'object' ? snapshot.entries : {};
        for (const edit of params.edits) {
          const entry = entries[edit.elementId];
          if (!entry) {
            checks.push({
              name: 'copy-entry',
              target: edit.elementId,
              ok: false,
              detail: `Element "${edit.elementId}" missing from live copy snapshot.`,
            });
            continue;
          }
          const entryLocale = typeof entry.locale === 'string' ? entry.locale : null;
          const expectedLocale = edit.locale ?? null;
          const textOk = entry.text === edit.newValue;
          const pageOk = entry.pagePath === edit.pagePath;
          const localeOk = entryLocale === expectedLocale;
          const ok = textOk && pageOk && localeOk;
          checks.push({
            name: 'copy-entry',
            target: edit.elementId,
            ok,
            detail: ok
              ? `Verified live text on ${edit.pagePath} (${expectedLocale ?? 'default'}).`
              : `Mismatch for "${edit.elementId}" (textOk=${textOk}, pageOk=${pageOk}, localeOk=${localeOk}).`,
          });
        }
      }
    } catch (err) {
      checks.push({
        name: 'copy-snapshot',
        target: '/figuring-copy-snapshot.json',
        ok: false,
        detail: `Fetch failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // 3. Check each unique edited page HTML for HTTP 200 and <meta name="figuring-build-sha">
    const uniquePages = Array.from(new Set(params.edits.map((e) => e.pagePath)));
    for (const pagePath of uniquePages) {
      if (!isSafeRelativePagePath(pagePath)) {
        checks.push({
          name: 'page-html',
          target: pagePath,
          ok: false,
          detail: `Unsafe pagePath "${pagePath}" blocked.`,
        });
        continue;
      }
      const sep = pagePath.includes('?') ? '&' : '?';
      const pageUrl = `${origin}${pagePath}${sep}t=${cacheBust}`;
      try {
        const res = await fetchFn(pageUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { Accept: 'text/html', 'Cache-Control': 'no-cache' },
        });
        if (res.status !== 200) {
          checks.push({
            name: 'page-html',
            target: pagePath,
            ok: false,
            detail: `Expected HTTP 200 on ${pagePath}, received ${res.status}.`,
          });
          continue;
        }
        const html = await res.text();
        const metaOk = htmlContainsBuildShaMeta(html, params.expectedCommitSha);
        checks.push({
          name: 'page-html',
          target: pagePath,
          ok: metaOk,
          detail: metaOk
            ? `HTML <meta name="figuring-build-sha"> matches ${params.expectedCommitSha.slice(0, 12)}`
            : `HTML on ${pagePath} does not contain <meta name="figuring-build-sha" content="${params.expectedCommitSha}">.`,
        });
      } catch (err) {
        checks.push({
          name: 'page-html',
          target: pagePath,
          ok: false,
          detail: `Fetch failed for ${pagePath}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const ok = checks.length > 0 && checks.every((c) => c.ok);
    return {
      ok,
      verifiedAt,
      buildSha: observedBuildSha,
      expectedCommitSha: params.expectedCommitSha,
      checks,
    };
  }
}
