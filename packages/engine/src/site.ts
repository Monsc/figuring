import { buildManifest, type SourceFileInput } from './manifest.js';
import { scanStructuredCopy } from './structured.js';
import { scanWildSource } from './wild.js';
import type { FiguringBrandingConfig, FiguringEditorConfig } from './license.js';
import type { LedgerCheckIssue, LedgerCheckReport, LedgerEntry } from './ledger.js';

export type SiteSourceKind = 'jsx-tsx' | 'ts-object-copy' | 'wild-tsx' | 'wild-astro';

export interface FiguringSourceBinding {
  kind: SiteSourceKind;
  filePath: string;
  /** For `ts-object-copy`: exported const names to scan (e.g. ['SITE_COPY']). */
  exportNames?: string[];
  stripExportName?: boolean;
  idPrefix?: string;
  /** Optional page route mapping by top-level key or prefix (e.g. { "en.home": "/", "zh.home": "/zh" }). */
  routeMap?: Record<string, string>;
  defaultRoute?: string;
}

export interface FiguringSiteConfig {
  version: 1;
  siteId: string;
  siteName: string;
  productionOrigin: string;
  defaultBranch: string;
  ledgerPath: string;
  branding?: FiguringBrandingConfig;
  editor?: FiguringEditorConfig;
  sources: FiguringSourceBinding[];
}

export interface SiteManifestEntry {
  elementId: string;
  sourceKind: SiteSourceKind;
  filePath: string;
  exportName?: string;
  path?: string[];
  locale: string | null;
  pagePath: string;
  text: string;
  contentHash: string;
  fileRevision: string;
  line: number;
  column: number;
  start: number;
  end: number;
  editable: true;
}

export interface SiteManifest {
  version: 1;
  siteId: string;
  buildId: string;
  sourceRevision: string;
  generatedAt: string;
  entries: Record<string, SiteManifestEntry>;
}

function resolveRoute(elementId: string, binding: FiguringSourceBinding): string {
  if (binding.routeMap) {
    // Longest matching prefix wins
    let bestPrefix = '';
    let bestRoute: string | null = null;
    for (const [prefix, route] of Object.entries(binding.routeMap)) {
      if (elementId.startsWith(prefix) && prefix.length > bestPrefix.length) {
        bestPrefix = prefix;
        bestRoute = route;
      }
    }
    if (bestRoute) return bestRoute;
  }
  return binding.defaultRoute ?? '/';
}

/**
 * Reusable site manifest builder supporting:
 * - `ts-object-copy` (structured TypeScript copy modules)
 * - `jsx-tsx` (explicitly marked `data-figuring-id` / `data-hc-id` TSX)
 * - `wild-tsx` (zero-refactor raw Next.js / React `.tsx` / `.jsx`)
 * - `wild-astro` (zero-refactor raw `.astro` pages & components)
 */
export function buildSiteManifest(
  config: FiguringSiteConfig,
  filesByPath: ReadonlyMap<string, string>,
  meta: { buildId: string; sourceRevision: string; generatedAt?: string },
): SiteManifest {
  const entries: Record<string, SiteManifestEntry> = {};
  const jsxInputs: Array<{ input: SourceFileInput; binding: FiguringSourceBinding }> = [];

  for (const binding of config.sources) {
    const source = filesByPath.get(binding.filePath);
    if (source === undefined) continue;

    if (binding.kind === 'ts-object-copy') {
      const scanned = scanStructuredCopy(source, {
        fileName: binding.filePath,
        exportNames: binding.exportNames,
        stripExportName: binding.stripExportName,
        idPrefix: binding.idPrefix,
      });

      for (const [id, node] of scanned.editable.entries()) {
        entries[id] = {
          elementId: id,
          sourceKind: 'ts-object-copy',
          filePath: binding.filePath,
          exportName: node.exportName,
          path: node.path,
          locale: node.locale,
          pagePath: resolveRoute(id, binding),
          text: node.text,
          contentHash: node.contentHash,
          fileRevision: scanned.revision,
          line: node.line,
          column: node.column,
          start: node.start,
          end: node.end,
          editable: true,
        };
      }
    } else if (binding.kind === 'wild-tsx' || binding.kind === 'wild-astro') {
      const scanned = scanWildSource(source, {
        filePath: binding.filePath,
        mode: binding.kind,
      });
      for (const [id, node] of scanned.editable.entries()) {
        entries[id] = {
          elementId: id,
          sourceKind: binding.kind,
          filePath: binding.filePath,
          locale: node.locale,
          pagePath: resolveRoute(id, binding),
          text: node.text,
          contentHash: node.contentHash,
          fileRevision: scanned.revision,
          line: node.line,
          column: node.column,
          start: node.start,
          end: node.end,
          editable: true,
        };
      }
    } else {
      jsxInputs.push({ input: { filePath: binding.filePath, source }, binding });
    }
  }

  if (jsxInputs.length > 0) {
    const jsxManifest = buildManifest(
      jsxInputs.map((x) => x.input),
      {
        projectId: config.siteId,
        buildId: meta.buildId,
        sourceRevision: meta.sourceRevision,
        generatedAt: meta.generatedAt,
      },
    );
    const bindingByPath = new Map(jsxInputs.map((x) => [x.input.filePath, x.binding]));
    for (const [id, item] of Object.entries(jsxManifest.entries)) {
      const binding = bindingByPath.get(item.filePath)!;
      const rawSlice = (filesByPath.get(item.filePath) ?? '').slice(item.locator.start, item.locator.end);
      entries[id] = {
        elementId: id,
        sourceKind: 'jsx-tsx',
        filePath: item.filePath,
        locale: null,
        pagePath: resolveRoute(id, binding),
        text: rawSlice.trim(),
        contentHash: item.contentHash,
        fileRevision: item.fileRevision,
        line: item.locator.line,
        column: item.locator.column,
        start: item.locator.start,
        end: item.locator.end,
        editable: true,
      };
    }
  }

  return {
    version: 1,
    siteId: config.siteId,
    buildId: meta.buildId,
    sourceRevision: meta.sourceRevision,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    entries,
  };
}

/**
 * Verifies a manual-edit protection ledger against a unified FiguringSiteConfig
 * (structured TS copy, marked TSX, wild Next.js TSX/JSX, and wild Astro).
 */
export function checkSiteLedger(
  ledger: LedgerEntry[],
  config: FiguringSiteConfig,
  filesByPath: ReadonlyMap<string, string>,
): LedgerCheckReport {
  const manifest = buildSiteManifest(config, filesByPath, {
    buildId: 'ledger-check',
    sourceRevision: 'working-tree',
  });

  const issues: LedgerCheckIssue[] = [];
  let protectedCount = 0;
  let unlockedCount = 0;

  for (const entry of ledger) {
    if (entry.status === 'unlocked') {
      unlockedCount++;
      continue;
    }
    protectedCount++;

    const found = manifest.entries[entry.elementId];
    if (!found) {
      issues.push({
        elementId: entry.elementId,
        filePath: entry.filePath,
        status: 'deleted',
        expectedHash: entry.currentHash,
        actualHash: null,
        actualFilePath: null,
        line: null,
        expectedPreview: entry.currentTextPreview,
        actualPreview: null,
        message: `Protected element "${entry.elementId}" was removed or became non-editable in "${entry.filePath}".`,
      });
      continue;
    }

    if (found.filePath !== entry.filePath) {
      issues.push({
        elementId: entry.elementId,
        filePath: entry.filePath,
        status: 'moved',
        expectedHash: entry.currentHash,
        actualHash: found.contentHash,
        actualFilePath: found.filePath,
        line: found.line,
        expectedPreview: entry.currentTextPreview,
        actualPreview: found.text.slice(0, 120),
        message: `Protected element "${entry.elementId}" moved from "${entry.filePath}" to "${found.filePath}".`,
      });
      continue;
    }

    if (found.contentHash !== entry.currentHash) {
      issues.push({
        elementId: entry.elementId,
        filePath: entry.filePath,
        status: 'modified',
        expectedHash: entry.currentHash,
        actualHash: found.contentHash,
        actualFilePath: found.filePath,
        line: found.line,
        expectedPreview: entry.currentTextPreview,
        actualPreview: found.text.slice(0, 120),
        message: `Protected human-refined copy for "${entry.elementId}" at ${found.filePath}:${found.line} was modified outside Figuring. Approve or unlock explicitly to proceed.`,
      });
    }
  }

  return {
    ok: issues.length === 0,
    checked: ledger.length,
    protectedCount,
    unlockedCount,
    issues,
  };
}
