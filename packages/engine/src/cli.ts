#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSiteManifest,
  checkLedger,
  checkSiteLedger,
  createLedgerEntry,
  createUnifiedDiff,
  evaluateLicenseEntitlement,
  instrumentSource,
  patchSource,
  patchStructuredCopy,
  patchWildSourceBatch,
  scanWildSource,
  sha256Hex,
  verifyLicenseKeyOffline,
  type FiguringSiteConfig,
  type FiguringSourceBinding,
  type LedgerEntry,
  type WildSkippedNode,
} from './index.js';
import { atomicWriteFile, collectTsxFiles } from './node.js';

const GUARD_START = '<!-- FIGURING:GUARD:START -->';
const GUARD_END = '<!-- FIGURING:GUARD:END -->';

const GUARDRAIL_BLOCK = `${GUARD_START}
## Figuring AI Anti-Overwrite Protocol (\`.figuring/ledger.json\`)

This repository protects human-refined website copy with **Figuring** (\`https://figuring.dev\`).

1. **Before editing copy or refactoring pages**, inspect \`.figuring/ledger.json\`.
2. Any entry with \`"status": "protected"\` is **human-approved production copy**.
   - You MAY freely refactor layout, Tailwind classes, CSS, components, and TypeScript logic around protected nodes.
   - You MUST NOT rewrite, paraphrase, delete, or replace protected text or protected link attributes unless the human owner explicitly asks you to edit that specific string and unlocks it first (\`npx figuring unlock <elementId>\`).
3. Before finishing any UI or copy change, run \`npx figuring check\` and verify zero aberrations.
${GUARD_END}`;

const WORKFLOW_TEMPLATE = `name: Figuring AI-Overwrite Guard

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  figuring-check:
    name: Verify Human-Refined Copy Ledger
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Run Figuring Null Test (AI-Overwrite Firewall)
        run: npx figuring check --config figuring.config.json --root .
`;

function printUsage(): void {
  console.log(`Figuring — Optical Copy Refinement & AI Anti-Overwrite Firewall (https://figuring.dev)

Usage:
  figuring init [--root <dir>] [--no-guard] [--with-workflow] [--force]
  figuring selfhost [--root <dir>] [--domain <example.com>] [--repo <owner/repo>] [--branch <main>] [--route </owner>] [--studio <name>] [--license <key>] [--dry-run] [--force] [--json]
  figuring scan [--config <figuring.config.json>] [--root <dir>] [--json]
  figuring lock <elementId|filePath|--all> [--config <figuring.config.json>] [--root <dir>] [--author <name>]
  figuring unlock <elementId|filePath|--all> [--config <figuring.config.json>] [--root <dir>]
  figuring patch <elementId> --text <newText> [--config <figuring.config.json>] [--root <dir>] [--lock]
  figuring check [--config <figuring.config.json>] [--root <dir>] [--ledger <ledger.json>] [--json]
  figuring guard [--root <dir>] [--with-workflow]
  figuring license verify [licenseKey] [--public-key <spki>]
  figuring instrument --file <path/to/file.tsx> [--write] [--prefix <prefix>]`);
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function normalizeRel(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.astro',
  'dist',
  'build',
  'out',
  '.wrangler',
  'coverage',
  '.figuring',
]);

function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (exts.has(ext)) {
        out.push(full);
      }
    }
  }
  return out;
}

function inferRouteFromPath(relPath: string, framework: 'next' | 'astro' | 'structured-ts'): string {
  const norm = normalizeRel(relPath);
  if (framework === 'astro') {
    const m = norm.match(/^src\/pages\/(.+)\.astro$/);
    if (!m) return '/';
    const slug = m[1].replace(/\/index$/, '').replace(/^index$/, '');
    return slug ? `/${slug}` : '/';
  }
  if (framework === 'next') {
    const m = norm.match(/^(?:src\/)?app\/(?:(.*)\/)?page\.(?:tsx|jsx)$/);
    if (!m) return '/';
    const segment = (m[1] ?? '')
      .split('/')
      .filter((s) => s && !s.startsWith('('))
      .join('/');
    return segment ? `/${segment}` : '/';
  }
  return '/';
}

function detectFrameworkAndSources(rootDir: string): {
  framework: 'next' | 'astro' | 'structured-ts';
  sources: FiguringSourceBinding[];
} {
  let pkgDeps: Record<string, string> = {};
  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      pkgDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    } catch {
      // Ignore malformed package.json
    }
  }

  const astroFiles = walkFiles(path.join(rootDir, 'src'), new Set(['.astro'])).map((f) =>
    normalizeRel(path.relative(rootDir, f)),
  );
  if ('astro' in pkgDeps || astroFiles.length > 0) {
    return {
      framework: 'astro',
      sources: astroFiles.map((filePath) => ({
        kind: 'wild-astro',
        filePath,
        defaultRoute: inferRouteFromPath(filePath, 'astro'),
      })),
    };
  }

  const nextAppDir = fs.existsSync(path.join(rootDir, 'src', 'app'))
    ? path.join(rootDir, 'src', 'app')
    : fs.existsSync(path.join(rootDir, 'app'))
      ? path.join(rootDir, 'app')
      : null;

  if ('next' in pkgDeps || nextAppDir) {
    const searchBase = nextAppDir ?? path.join(rootDir, 'src');
    const tsxFiles = walkFiles(searchBase, new Set(['.tsx', '.jsx']))
      .map((f) => normalizeRel(path.relative(rootDir, f)))
      .filter((f) => !f.endsWith('.test.tsx') && !f.endsWith('.spec.tsx'));
    return {
      framework: 'next',
      sources: tsxFiles.map((filePath) => ({
        kind: 'wild-tsx',
        filePath,
        defaultRoute: inferRouteFromPath(filePath, 'next'),
      })),
    };
  }

  // Fallback: scan src/ .tsx/.jsx wild files
  const fallbackFiles = walkFiles(path.join(rootDir, 'src'), new Set(['.tsx', '.jsx'])).map((f) =>
    normalizeRel(path.relative(rootDir, f)),
  );
  return {
    framework: 'structured-ts',
    sources: fallbackFiles.map((filePath) => ({
      kind: 'wild-tsx',
      filePath,
      defaultRoute: '/',
    })),
  };
}

function upsertGuardrailFile(filePath: string): 'created' | 'updated' | 'unchanged' {
  if (!fs.existsSync(filePath)) {
    atomicWriteFile(filePath, `${GUARDRAIL_BLOCK}\n`);
    return 'created';
  }
  const existing = fs.readFileSync(filePath, 'utf8');
  const startIdx = existing.indexOf(GUARD_START);
  const endIdx = existing.indexOf(GUARD_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const updated =
      existing.slice(0, startIdx) + GUARDRAIL_BLOCK + existing.slice(endIdx + GUARD_END.length);
    if (updated === existing) return 'unchanged';
    atomicWriteFile(filePath, updated);
    return 'updated';
  }
  const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  atomicWriteFile(filePath, `${existing}${sep}${GUARDRAIL_BLOCK}\n`);
  return 'updated';
}

function applyGuardrails(rootDir: string, withWorkflow: boolean): string[] {
  const actions: string[] = [];
  for (const name of ['CLAUDE.md', '.cursorrules']) {
    const target = path.join(rootDir, name);
    const status = upsertGuardrailFile(target);
    actions.push(`${name}: ${status}`);
  }
  if (withWorkflow) {
    const wfPath = path.join(rootDir, '.github', 'workflows', 'figuring-guard.yml');
    if (!fs.existsSync(wfPath)) {
      atomicWriteFile(wfPath, WORKFLOW_TEMPLATE);
      actions.push('.github/workflows/figuring-guard.yml: created');
    } else {
      actions.push('.github/workflows/figuring-guard.yml: unchanged');
    }
  }
  return actions;
}

function loadConfigIfPresent(rootDir: string, explicitConfig?: string): FiguringSiteConfig | null {
  const candidate = explicitConfig
    ? path.resolve(rootDir, explicitConfig)
    : path.join(rootDir, 'figuring.config.json');
  if (!fs.existsSync(candidate)) {
    if (explicitConfig) {
      throw new Error(`Config file not found: ${candidate}`);
    }
    return null;
  }
  return JSON.parse(fs.readFileSync(candidate, 'utf8')) as FiguringSiteConfig;
}

function loadSourceFilesMap(rootDir: string, config: FiguringSiteConfig): Map<string, string> {
  const map = new Map<string, string>();
  for (const src of config.sources) {
    const full = path.resolve(rootDir, src.filePath);
    if (fs.existsSync(full)) {
      map.set(src.filePath, fs.readFileSync(full, 'utf8'));
    }
  }
  return map;
}

function readLedgerFile(ledgerPath: string): LedgerEntry[] {
  if (!fs.existsSync(ledgerPath)) return [];
  const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as unknown;
  return Array.isArray(parsed) ? (parsed as LedgerEntry[]) : [];
}

function writeLedgerFile(ledgerPath: string, entries: LedgerEntry[]): void {
  const sorted = [...entries].sort((a, b) => a.elementId.localeCompare(b.elementId));
  atomicWriteFile(ledgerPath, `${JSON.stringify(sorted, null, 2)}\n`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage();
    process.exit(0);
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log('figuring 0.1.0');
    process.exit(0);
  }

  if (cmd === 'init') {
    const rootDir = path.resolve(getArg(args, '--root') ?? process.cwd());
    const force = args.includes('--force');
    const noGuard = args.includes('--no-guard');
    const withWorkflow = args.includes('--with-workflow');

    const detected = detectFrameworkAndSources(rootDir);
    const dirSlug = path.basename(rootDir).toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'figuring-site';
    const configPath = path.join(rootDir, 'figuring.config.json');
    const ledgerPath = path.join(rootDir, '.figuring', 'ledger.json');

    let configStatus = 'unchanged';
    if (!fs.existsSync(configPath) || force) {
      const config: FiguringSiteConfig = {
        version: 1,
        siteId: dirSlug,
        siteName: path.basename(rootDir) || 'Figuring Site',
        productionOrigin: 'https://example.com',
        defaultBranch: 'main',
        ledgerPath: '.figuring/ledger.json',
        sources: detected.sources,
      };
      atomicWriteFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
      configStatus = 'created';
    }

    let ledgerStatus = 'unchanged';
    if (!fs.existsSync(ledgerPath)) {
      atomicWriteFile(ledgerPath, '[]\n');
      ledgerStatus = 'created';
    }

    const guardActions = noGuard ? [] : applyGuardrails(rootDir, withWorkflow);

    console.log(`Figuring initialized (${detected.framework})`);
    console.log(`  figuring.config.json : ${configStatus} (${detected.sources.length} source file(s))`);
    console.log(`  .figuring/ledger.json: ${ledgerStatus}`);
    for (const act of guardActions) {
      console.log(`  ${act}`);
    }
    process.exit(0);
  }

  if (cmd === 'selfhost') {
    const rootDir = path.resolve(getArg(args, '--root') ?? process.cwd());
    const force = args.includes('--force');
    const dryRun = args.includes('--dry-run');
    const asJson = args.includes('--json');

    const detected = detectFrameworkAndSources(rootDir);
    const dirSlug =
      path
        .basename(rootDir)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'figuring-site';

    const rawDomain = (getArg(args, '--domain') ?? 'example.com')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .toLowerCase();
    const domain = rawDomain || 'example.com';
    const productionOrigin = `https://${domain}`;
    const branch = (getArg(args, '--branch') ?? 'main').trim() || 'main';

    let detectedRepo = 'YOUR_GITHUB_USER/YOUR_REPO';
    const gitConfigPath = path.join(rootDir, '.git', 'config');
    if (fs.existsSync(gitConfigPath)) {
      try {
        const gitCfg = fs.readFileSync(gitConfigPath, 'utf8');
        const m = gitCfg.match(/url\s*=\s*(?:https:\/\/github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\s*$/m);
        if (m?.[1]) {
          detectedRepo = m[1].trim();
        }
      } catch {
        // Ignore unreadable .git/config
      }
    }
    const repo = (getArg(args, '--repo') ?? detectedRepo).trim() || 'YOUR_GITHUB_USER/YOUR_REPO';

    const requestedRouteRaw = (getArg(args, '--route') ?? '/owner').trim();
    const requestedRoute = requestedRouteRaw.startsWith('/') ? requestedRouteRaw : `/${requestedRouteRaw}`;
    const requestedStudio = getArg(args, '--studio')?.trim();

    const candidateKey = getArg(args, '--license') ?? process.env.FIGURING_LICENSE_KEY;
    const publicKeySpki = getArg(args, '--public-key') ?? process.env.FIGURING_LICENSE_PUBLIC_KEY;

    const entitlement = await evaluateLicenseEntitlement(
      candidateKey,
      {
        branding: {
          studioName: requestedStudio,
          hideFiguringBadge: true,
        },
        editor: {
          routePath: requestedRoute,
        },
      },
      { publicKeySpki },
    );

    const effectiveRoute = entitlement.routePath;
    const workerName = `${dirSlug}-figuring`.slice(0, 60);
    const assetsDir = detected.framework === 'next' ? './out' : './dist';
    const buildCmd = detected.framework === 'next' ? 'npm run build' : 'npm run build';

    const existingConfig = loadConfigIfPresent(rootDir);
    const nextConfig: FiguringSiteConfig = {
      version: 1,
      siteId: existingConfig?.siteId ?? dirSlug,
      siteName: existingConfig?.siteName ?? (requestedStudio || path.basename(rootDir) || 'Figuring Site'),
      productionOrigin,
      defaultBranch: branch,
      ledgerPath: existingConfig?.ledgerPath ?? '.figuring/ledger.json',
      branding: {
        studioName: entitlement.licensed && requestedStudio ? requestedStudio : entitlement.studioName,
        hideFiguringBadge: entitlement.hideFiguringBadge,
      },
      editor: {
        routePath: effectiveRoute,
        ...(existingConfig?.editor?.allowedIds ? { allowedIds: existingConfig.editor.allowedIds } : {}),
        ...(existingConfig?.editor?.lockedPaths ? { lockedPaths: existingConfig.editor.lockedPaths } : {}),
      },
      sources: existingConfig?.sources?.length ? existingConfig.sources : detected.sources,
    };

    const wranglerJsonc = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "${workerName}",
  "main": "./node_modules/@figuring/edge-editor/worker/index.ts",
  "minify": true,
  "compatibility_date": "2026-12-01",
  "assets": {
    "directory": "${assetsDir}",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/figuring/*"]
  },
  "vars": {
    "FIGURING_SITE_ID": "${nextConfig.siteId}",
    "FIGURING_PRODUCTION_ORIGIN": "${productionOrigin}",
    "FIGURING_GITHUB_REPO": "${repo}",
    "FIGURING_GITHUB_BRANCH": "${branch}",
    "FIGURING_DEPLOY_WORKFLOW": "deploy-figuring.yml"
  },
  "workers_dev": false,
  "routes": [
    {
      "pattern": "${domain}",
      "custom_domain": true
    }
  ],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "figuring-state",
      "database_id": "REPLACE_WITH_YOUR_D1_DATABASE_ID",
      "migrations_dir": "./migrations"
    }
  ]
}
`;

    const d1MigrationSql = `-- Figuring Self-Hosted Control Plane — Cloudflare D1 Schema (0001)
-- Apply via: npx wrangler d1 migrations apply figuring-state --remote

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS drafts (
  draft_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  edits_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(site_id, owner_id)
);

CREATE TABLE IF NOT EXISTS releases (
  release_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  commit_sha TEXT,
  target_branch TEXT NOT NULL,
  workflow_run_id INTEGER,
  workflow_run_url TEXT,
  deployment_url TEXT,
  rollback_of_release_id TEXT,
  edits_json TEXT NOT NULL,
  diffs_json TEXT NOT NULL,
  verification_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_releases_site_created ON releases (site_id, created_at DESC);

CREATE TABLE IF NOT EXISTS manual_ledger (
  element_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  page_path TEXT NOT NULL,
  locale TEXT,
  author TEXT NOT NULL,
  previous_hash TEXT NOT NULL,
  current_hash TEXT NOT NULL,
  current_text_preview TEXT NOT NULL,
  source_sha TEXT NOT NULL,
  published_sha TEXT,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(site_id, element_id)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idem_key TEXT NOT NULL,
  scope TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(scope, idem_key)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  release_id TEXT,
  error_code TEXT,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_site_created ON audit_logs (site_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
`;

    const deployWorkflow = `name: Deploy Figuring

on:
  push:
    branches: [${branch}]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: deploy-figuring-prod
  cancel-in-progress: false

jobs:
  deploy:
    name: Build, Check Ledger, and Deploy to Cloudflare
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js 22
        uses: actions/setup-node@v4
        with:
          node-version: '22'
          cache: 'npm'

      - name: Install dependencies
        run: npm ci --no-audit --no-fund

      - name: Verify human-refined copy ledger
        run: npx figuring check --config figuring.config.json --root .

      - name: Build static site
        env:
          FIGURING_BUILD_SHA: \${{ github.sha }}
        run: ${buildCmd}

      - name: Apply D1 migrations and deploy Worker
        env:
          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
        run: |
          npx wrangler d1 migrations apply figuring-state --remote
          npx wrangler deploy --var "FIGURING_BUILD_SHA:\${GITHUB_SHA}"

      - name: Verify live buildSha on ${productionOrigin}
        env:
          EXPECTED_SHA: \${{ github.sha }}
        run: |
          set -euo pipefail
          for attempt in $(seq 1 12); do
            TS="$(date +%s)"
            BODY="$(curl -fsSL "${productionOrigin}/figuring-build.json?t=\${TS}" || true)"
            if printf '%s' "$BODY" | grep -q "\${EXPECTED_SHA}"; then
              echo "First Light achieved: ${productionOrigin} serves buildSha=\${EXPECTED_SHA}"
              exit 0
            fi
            sleep 5
          done
          echo "::warning::Timed out waiting for figuring-build.json; confirm your build emits figuring-build.json."
`;

    const targets: Array<{ rel: string; content: string }> = [
      { rel: 'figuring.config.json', content: `${JSON.stringify(nextConfig, null, 2)}\n` },
      { rel: 'wrangler.jsonc', content: wranglerJsonc },
      { rel: 'migrations/0001_figuring_state.sql', content: d1MigrationSql },
      { rel: '.github/workflows/deploy-figuring.yml', content: deployWorkflow },
    ];

    const fileResults: Array<{ path: string; status: 'created' | 'overwritten' | 'skipped' | 'would_create' | 'would_skip' }> = [];
    for (const target of targets) {
      const fullPath = path.join(rootDir, target.rel);
      const exists = fs.existsSync(fullPath);
      if (dryRun) {
        fileResults.push({ path: target.rel, status: !exists || force ? 'would_create' : 'would_skip' });
      } else if (!exists || force) {
        atomicWriteFile(fullPath, target.content);
        fileResults.push({ path: target.rel, status: exists ? 'overwritten' : 'created' });
      } else {
        fileResults.push({ path: target.rel, status: 'skipped' });
      }
    }

    const ledgerPath = path.join(rootDir, '.figuring', 'ledger.json');
    if (!fs.existsSync(ledgerPath)) {
      if (dryRun) {
        fileResults.push({ path: '.figuring/ledger.json', status: 'would_create' });
      } else {
        atomicWriteFile(ledgerPath, '[]\n');
        fileResults.push({ path: '.figuring/ledger.json', status: 'created' });
      }
    }

    const deploySteps = [
      'npx wrangler d1 create figuring-state  # paste database_id into wrangler.jsonc\nnpx wrangler d1 migrations apply figuring-state --remote',
      `printf '%s' 'owner@${domain}' | npx wrangler secret put FIGURING_OWNER_EMAIL\nnode -e "const c=require('crypto'),s=c.randomBytes(16).toString('base64url'),h=c.pbkdf2Sync(process.argv[1],s,100000,32,'sha256').toString('base64url');process.stdout.write('pbkdf2_sha256$100000$'+s+'$'+h)" 'YOUR_STRONG_PASSPHRASE' | npx wrangler secret put FIGURING_OWNER_PASSWORD_HASH\nopenssl rand -hex 32 | tr -d '\\n' | npx wrangler secret put FIGURING_SESSION_SECRET\nprintf '%s' 'YOUR_FINE_GRAINED_GITHUB_PAT' | npx wrangler secret put FIGURING_GITHUB_TOKEN${
        entitlement.licensed
          ? `\nprintf '%s' "$FIGURING_LICENSE_KEY" | npx wrangler secret put FIGURING_LICENSE_KEY`
          : `\n# Optional commercial white-label key: printf '%s' 'FIG-1....' | npx wrangler secret put FIGURING_LICENSE_KEY`
      }`,
      `npx wrangler deploy  # then open ${productionOrigin}${effectiveRoute}`,
    ];

    const summaryPayload = {
      ok: true,
      dryRun,
      framework: detected.framework,
      domain,
      productionOrigin,
      repo,
      branch,
      licenseMode: entitlement.licensed ? 'commercial_white_label' : 'open_source_agpl',
      entitlement: {
        licensed: entitlement.licensed,
        tier: entitlement.tier,
        reasonCode: entitlement.reasonCode,
        studioName: entitlement.studioName,
        routePath: entitlement.routePath,
        attributionBadgeRequired: entitlement.attributionBadgeRequired,
        maxSites: entitlement.maxSites,
      },
      files: fileResults,
      deploySteps,
    };

    if (asJson) {
      console.log(JSON.stringify(summaryPayload, null, 2));
      process.exit(0);
    }

    console.log(`Figuring Self-Host Scaffold${dryRun ? ' (dry-run)' : ''} — ${detected.framework}`);
    if (entitlement.licensed) {
      console.log(
        `  License : Commercial White-Label VERIFIED offline (${entitlement.tier}, up to ${entitlement.maxSites} site(s), AGPL-3.0 exemption active)`,
      );
      console.log(`  Branding: studio="${entitlement.studioName}", route="${effectiveRoute}", badge=hidden`);
    } else {
      console.log(
        `  License : Open Source (AGPL-3.0) — Free self-host at /owner with "Figured with Figuring" attribution badge`,
      );
      if (requestedRoute !== '/owner' || requestedStudio) {
        console.log(
          `  Notice  : Custom route ("${requestedRoute}") / white-label unlocks automatically with FIGURING_LICENSE_KEY (https://figuring.dev/pricing).`,
        );
      }
    }
    console.log(`  Domain  : ${productionOrigin} (repo: ${repo} @ ${branch})`);
    console.log('\nScaffold files:');
    for (const f of fileResults) {
      console.log(`  [${f.status}] ${f.path}`);
    }
    console.log('\n3-Step Cloudflare Free Tier Deployment:');
    console.log('\n  Step 1 — Provision D1 database & apply schema:');
    for (const line of deploySteps[0].split('\n')) {
      console.log(`    ${line}`);
    }
    console.log('\n  Step 2 — Set Worker secrets (GitHub PAT needs ONLY Contents R/W + Actions Read-only):');
    for (const line of deploySteps[1].split('\n')) {
      console.log(`    ${line}`);
    }
    console.log('\n  Step 3 — Deploy Worker + Static Assets:');
    for (const line of deploySteps[2].split('\n')) {
      console.log(`    ${line}`);
    }
    process.exit(0);
  }

  if (cmd === 'guard') {
    const rootDir = path.resolve(getArg(args, '--root') ?? process.cwd());
    const withWorkflow = args.includes('--with-workflow');
    const actions = applyGuardrails(rootDir, withWorkflow);
    console.log('Figuring AI Agent Guardrails updated:');
    for (const act of actions) {
      console.log(`  ${act}`);
    }
    process.exit(0);
  }

  if (cmd === 'scan') {
    const rootDir = path.resolve(getArg(args, '--root') ?? process.cwd());
    const config = loadConfigIfPresent(rootDir, getArg(args, '--config'));
    if (!config) {
      console.error('figuring.config.json not found. Run `figuring init` first.');
      process.exit(2);
    }
    const filesByPath = loadSourceFilesMap(rootDir, config);
    const manifest = buildSiteManifest(config, filesByPath, {
      buildId: 'scan',
      sourceRevision: 'working-tree',
    });

    const skippedAll: WildSkippedNode[] = [];
    for (const src of config.sources) {
      if (src.kind === 'wild-tsx' || src.kind === 'wild-astro') {
        const content = filesByPath.get(src.filePath);
        if (content !== undefined) {
          const wild = scanWildSource(content, { filePath: src.filePath, mode: src.kind });
          skippedAll.push(...wild.skipped);
        }
      }
    }

    if (args.includes('--json')) {
      console.log(
        JSON.stringify(
          {
            siteId: config.siteId,
            editableCount: Object.keys(manifest.entries).length,
            skippedCount: skippedAll.length,
            editable: Object.values(manifest.entries),
            skipped: skippedAll,
          },
          null,
          2,
        ),
      );
      process.exit(0);
    }

    const editableList = Object.values(manifest.entries);
    console.log(
      `Figuring scan (${config.siteId}): ${editableList.length} editable static node(s), ${skippedAll.length} locked/skipped dynamic node(s)\n`,
    );
    for (const entry of editableList) {
      const preview = entry.text.replace(/\s+/g, ' ').slice(0, 64);
      console.log(`  [EDITABLE] ${entry.elementId}  (${entry.filePath}:${entry.line})  "${preview}"`);
    }
    if (skippedAll.length > 0) {
      console.log('');
      for (const s of skippedAll) {
        console.log(`  [SKIPPED:${s.reasonCode}] ${s.id}  (${s.filePath}:${s.line})  ${s.reason}`);
      }
    }
    process.exit(0);
  }

  if (cmd === 'lock' || cmd === 'unlock') {
    const rootDir = path.resolve(getArg(args, '--root') ?? process.cwd());
    const config = loadConfigIfPresent(rootDir, getArg(args, '--config'));
    if (!config) {
      console.error('figuring.config.json not found. Run `figuring init` first.');
      process.exit(2);
    }
    const targetAll = args.includes('--all');
    const targetArg = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
    if (!targetAll && !targetArg) {
      console.error(`Usage: figuring ${cmd} <elementId|filePath|--all> [--config figuring.config.json]`);
      process.exit(2);
    }

    const ledgerPath = path.resolve(rootDir, getArg(args, '--ledger') ?? config.ledgerPath);
    const ledger = readLedgerFile(ledgerPath);
    const byId = new Map(ledger.map((e) => [e.elementId, e]));

    if (cmd === 'lock') {
      const author = getArg(args, '--author') ?? 'owner';
      const filesByPath = loadSourceFilesMap(rootDir, config);
      const manifest = buildSiteManifest(config, filesByPath, {
        buildId: 'lock',
        sourceRevision: 'working-tree',
      });
      const normTarget = targetArg ? normalizeRel(targetArg) : null;
      const matching = Object.values(manifest.entries).filter((entry) => {
        if (targetAll) return true;
        return entry.elementId === targetArg || normalizeRel(entry.filePath) === normTarget;
      });
      if (matching.length === 0) {
        console.error(`No editable node or file matched "${targetArg}". Run \`figuring scan\` to list IDs.`);
        process.exit(1);
      }

      const nowIso = new Date().toISOString();
      for (const item of matching) {
        const prev = byId.get(item.elementId);
        byId.set(item.elementId, {
          elementId: item.elementId,
          filePath: item.filePath,
          author,
          previousHash: prev ? prev.currentHash : item.contentHash,
          currentHash: item.contentHash,
          currentTextPreview: item.text.slice(0, 80),
          sourceSha: item.fileRevision,
          publishedSha: null,
          timestamp: nowIso,
          status: 'protected',
        });
      }
      writeLedgerFile(ledgerPath, Array.from(byId.values()));
      console.log(`Locked ${matching.length} node(s) in ${normalizeRel(path.relative(rootDir, ledgerPath))}.`);
      process.exit(0);
    } else {
      const normTarget = targetArg ? normalizeRel(targetArg) : null;
      let count = 0;
      for (const [id, entry] of byId.entries()) {
        if (
          targetAll ||
          id === targetArg ||
          normalizeRel(entry.filePath) === normTarget
        ) {
          if (entry.status !== 'unlocked') {
            byId.set(id, { ...entry, status: 'unlocked' });
            count++;
          }
        }
      }
      if (count === 0) {
        console.error(`No protected ledger entry matched "${targetArg ?? '--all'}".`);
        process.exit(1);
      }
      writeLedgerFile(ledgerPath, Array.from(byId.values()));
      console.log(`Unlocked ${count} ledger entry(ies) in ${normalizeRel(path.relative(rootDir, ledgerPath))}.`);
      process.exit(0);
    }
  }

  if (cmd === 'patch') {
    const rootDir = path.resolve(getArg(args, '--root') ?? process.cwd());
    const config = loadConfigIfPresent(rootDir, getArg(args, '--config'));
    if (!config) {
      console.error('figuring.config.json not found. Run `figuring init` first.');
      process.exit(2);
    }
    const elementId = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
    const newText = getArg(args, '--text');
    if (!elementId || newText === undefined) {
      console.error('Usage: figuring patch <elementId> --text "<new text>" [--lock]');
      process.exit(2);
    }

    const filesByPath = loadSourceFilesMap(rootDir, config);
    const manifest = buildSiteManifest(config, filesByPath, {
      buildId: 'patch',
      sourceRevision: 'working-tree',
    });
    const target = manifest.entries[elementId];
    if (!target) {
      console.error(`Element "${elementId}" not found or is not statically editable.`);
      process.exit(1);
    }

    const binding = config.sources.find((s) => s.filePath === target.filePath)!;
    const fullFilePath = path.resolve(rootDir, target.filePath);
    const originalSource = filesByPath.get(target.filePath)!;
    let updatedSource = originalSource;
    let oldText = target.text;

    if (binding.kind === 'wild-tsx' || binding.kind === 'wild-astro') {
      const res = patchWildSourceBatch(
        originalSource,
        { edits: [{ id: elementId, text: newText, expectedOldText: target.text }] },
        { filePath: target.filePath, mode: binding.kind },
      );
      updatedSource = res.source;
      oldText = res.applied[0]?.oldText ?? target.text;
    } else if (binding.kind === 'ts-object-copy') {
      const res = patchStructuredCopy(
        originalSource,
        { id: elementId, text: newText, expectedRevision: target.fileRevision, expectedOldText: target.text },
        {
          fileName: target.filePath,
          exportNames: binding.exportNames,
          stripExportName: binding.stripExportName,
          idPrefix: binding.idPrefix,
        },
      );
      updatedSource = res.source;
      oldText = res.oldText;
    } else {
      const res = patchSource(
        originalSource,
        { id: elementId, text: newText, expectedRevision: target.fileRevision, expectedOldText: target.text },
        { fileName: target.filePath },
      );
      updatedSource = res.source;
      oldText = res.oldText;
    }

    if (updatedSource === originalSource) {
      console.log(`No change for "${elementId}".`);
      process.exit(0);
    }

    atomicWriteFile(fullFilePath, updatedSource);
    const diff = createUnifiedDiff(originalSource, updatedSource, target.filePath);
    console.log(diff.unifiedText);

    if (args.includes('--lock')) {
      const ledgerPath = path.resolve(rootDir, getArg(args, '--ledger') ?? config.ledgerPath);
      const ledger = readLedgerFile(ledgerPath);
      const byId = new Map(ledger.map((e) => [e.elementId, e]));
      byId.set(
        elementId,
        createLedgerEntry({
          elementId,
          filePath: target.filePath,
          author: getArg(args, '--author') ?? 'owner',
          previousText: oldText,
          currentText: newText,
          sourceSha: sha256Hex(updatedSource),
        }),
      );
      writeLedgerFile(ledgerPath, Array.from(byId.values()));
      console.log(`Locked "${elementId}" into ${config.ledgerPath}.`);
    }
    process.exit(0);
  }

  if (cmd === 'check') {
    const rootDir = path.resolve(getArg(args, '--root') ?? process.cwd());
    const configArg = getArg(args, '--config');
    const config = loadConfigIfPresent(rootDir, configArg);
    const asJson = args.includes('--json');

    if (config) {
      const ledgerPath = path.resolve(rootDir, getArg(args, '--ledger') ?? config.ledgerPath);
      if (!fs.existsSync(ledgerPath)) {
        if (asJson) {
          console.log(JSON.stringify({ ok: true, checked: 0, protectedCount: 0, unlockedCount: 0, issues: [] }));
        } else {
          console.log(`figuring check: no ledger file at ${ledgerPath} (0 protected entries).`);
        }
        process.exit(0);
      }
      const ledger = readLedgerFile(ledgerPath);
      const filesByPath = loadSourceFilesMap(rootDir, config);
      const report = checkSiteLedger(ledger, config, filesByPath);

      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
        process.exit(report.ok ? 0 : 1);
      }

      if (report.ok) {
        console.log(
          `figuring check passed: ${report.protectedCount} protected, ${report.unlockedCount} unlocked, 0 issues.`,
        );
        process.exit(0);
      } else {
        console.error(`figuring check failed with ${report.issues.length} aberration(s):`);
        for (const issue of report.issues) {
          const loc = issue.line ? `${issue.filePath}:${issue.line}` : issue.filePath;
          console.error(`  [${issue.status.toUpperCase()}] ${issue.elementId} (${loc})`);
          console.error(`    ${issue.message}`);
          if (issue.expectedPreview !== undefined) {
            console.error(`    - expected (locked): ${JSON.stringify(issue.expectedPreview)}`);
          }
          if (issue.actualPreview !== undefined && issue.actualPreview !== null) {
            console.error(`    + actual (working) : ${JSON.stringify(issue.actualPreview)}`);
          }
        }
        process.exit(1);
      }
    } else {
      const ledgerPath = path.resolve(
        getArg(args, '--ledger') ?? path.join(rootDir, '.figuring', 'ledger.json'),
      );
      if (!fs.existsSync(ledgerPath)) {
        console.error(`Ledger file not found: ${ledgerPath}`);
        process.exit(2);
      }
      const ledger = readLedgerFile(ledgerPath);
      const files = collectTsxFiles(rootDir);
      const report = checkLedger(ledger, files);

      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
        process.exit(report.ok ? 0 : 1);
      }

      if (report.ok) {
        console.log(
          `figuring check passed: ${report.protectedCount} protected, ${report.unlockedCount} unlocked, 0 issues.`,
        );
        process.exit(0);
      } else {
        console.error(`figuring check failed with ${report.issues.length} aberration(s):`);
        for (const issue of report.issues) {
          console.error(`  [${issue.status.toUpperCase()}] ${issue.elementId}: ${issue.message}`);
        }
        process.exit(1);
      }
    }
  }

  if (cmd === 'license' && args[1] === 'verify') {
    const candidateKey =
      (args[2] && !args[2].startsWith('--') ? args[2] : undefined) ?? process.env.FIGURING_LICENSE_KEY;
    const publicKeySpki = getArg(args, '--public-key') ?? process.env.FIGURING_LICENSE_PUBLIC_KEY;
    const result = await verifyLicenseKeyOffline(candidateKey, { publicKeySpki });
    if (args.includes('--json')) {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.valid ? 0 : 1);
    }
    if (result.valid && result.payload) {
      console.log(`Figuring License VERIFIED offline (Ed25519)`);
      console.log(`  License ID : ${result.payload.licId}`);
      console.log(`  Tier       : ${result.payload.tier}`);
      console.log(`  Holder     : ${result.payload.email}`);
      console.log(`  Max Sites  : ${result.payload.maxSites}`);
      console.log(`  White-Label: ${result.payload.whiteLabel ? 'enabled' : 'disabled'}`);
      process.exit(0);
    } else {
      console.error(`Figuring License verification failed [${result.reasonCode}]: ${result.message}`);
      process.exit(1);
    }
  }

  if (cmd === 'instrument') {
    const fileArg = getArg(args, '--file');
    if (!fileArg) {
      printUsage();
      process.exit(2);
    }
    const fullPath = path.resolve(fileArg);
    const source = fs.readFileSync(fullPath, 'utf8');
    const prefix = getArg(args, '--prefix');
    const result = instrumentSource(source, { filePath: fileArg, prefix });
    const write = args.includes('--write');

    if (write && result.addedIds.length > 0) {
      atomicWriteFile(fullPath, result.source);
      console.log(`Instrumented ${fileArg}: added ${result.addedIds.length} data-hc-id attribute(s).`);
    } else {
      console.log(
        JSON.stringify(
          {
            file: fileArg,
            addedIds: result.addedIds,
            skippedCount: result.skippedCount,
            dryRun: !write,
          },
          null,
          2,
        ),
      );
    }
    process.exit(0);
  }

  printUsage();
  process.exit(cmd ? 2 : 0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
