import rawSiteConfig from '../figuring.config.json' with { type: 'json' };
import type { FiguringBrandingConfig, FiguringEditorConfig } from '@figuring/engine/edge';

export type SiteSourceKind = 'jsx-tsx' | 'ts-object-copy' | 'wild-tsx' | 'wild-astro';

export interface FiguringSourceBinding {
  kind: SiteSourceKind;
  filePath: string;
  exportNames?: string[];
  stripExportName?: boolean;
  idPrefix?: string;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates any declarative FiguringSiteConfig so the Worker control plane
 * stays strictly config-driven and reusable across sites without hardcoded copy keys.
 */
export function parseSiteConfig(raw: unknown): FiguringSiteConfig {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid figuring.config.json: expected JSON object.');
  }
  if (raw.version !== 1) {
    throw new Error(`Unsupported figuring.config.json version: ${String(raw.version)}`);
  }
  const siteId = typeof raw.siteId === 'string' && raw.siteId.trim() ? raw.siteId.trim() : '';
  const siteName = typeof raw.siteName === 'string' && raw.siteName.trim() ? raw.siteName.trim() : siteId;
  const productionOrigin =
    typeof raw.productionOrigin === 'string' && raw.productionOrigin.trim()
      ? raw.productionOrigin.trim().replace(/\/+$/, '')
      : '';
  const defaultBranch =
    typeof raw.defaultBranch === 'string' && raw.defaultBranch.trim() ? raw.defaultBranch.trim() : 'main';
  const ledgerPath =
    typeof raw.ledgerPath === 'string' && raw.ledgerPath.trim() ? raw.ledgerPath.trim() : '.figuring/ledger.json';

  if (!siteId || !productionOrigin || !Array.isArray(raw.sources) || raw.sources.length === 0) {
    throw new Error('Invalid figuring.config.json: siteId, productionOrigin, and non-empty sources are required.');
  }

  let branding: FiguringBrandingConfig | undefined;
  if (isPlainRecord(raw.branding)) {
    branding = {
      studioName: typeof raw.branding.studioName === 'string' ? raw.branding.studioName.trim() : undefined,
      hideFiguringBadge:
        typeof raw.branding.hideFiguringBadge === 'boolean' ? raw.branding.hideFiguringBadge : undefined,
    };
  }

  let editor: FiguringEditorConfig | undefined;
  if (isPlainRecord(raw.editor)) {
    editor = {
      routePath: typeof raw.editor.routePath === 'string' ? raw.editor.routePath.trim() : undefined,
      allowedIds: Array.isArray(raw.editor.allowedIds)
        ? raw.editor.allowedIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined,
      lockedPaths: Array.isArray(raw.editor.lockedPaths)
        ? raw.editor.lockedPaths.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined,
    };
  }

  const sources: FiguringSourceBinding[] = raw.sources.map((item, idx) => {
    if (!isPlainRecord(item)) {
      throw new Error(`Invalid figuring.config.json source[${idx}].`);
    }
    const kind = item.kind;
    if (
      kind !== 'ts-object-copy' &&
      kind !== 'jsx-tsx' &&
      kind !== 'wild-tsx' &&
      kind !== 'wild-astro'
    ) {
      throw new Error(`Unsupported source kind at source[${idx}]: ${String(kind)}`);
    }
    const filePath = typeof item.filePath === 'string' ? item.filePath.trim() : '';
    if (!filePath || filePath.startsWith('/') || filePath.includes('..')) {
      throw new Error(`Invalid relative filePath at source[${idx}]: "${filePath}"`);
    }
    const exportNames = Array.isArray(item.exportNames)
      ? item.exportNames.filter((n): n is string => typeof n === 'string' && n.length > 0)
      : undefined;
    const routeMap = isPlainRecord(item.routeMap)
      ? Object.fromEntries(
          Object.entries(item.routeMap).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].startsWith('/'),
          ),
        )
      : undefined;
    return {
      kind,
      filePath,
      exportNames,
      stripExportName: typeof item.stripExportName === 'boolean' ? item.stripExportName : undefined,
      idPrefix: typeof item.idPrefix === 'string' ? item.idPrefix : undefined,
      routeMap,
      defaultRoute:
        typeof item.defaultRoute === 'string' && item.defaultRoute.startsWith('/') ? item.defaultRoute : '/',
    };
  });

  return {
    version: 1,
    siteId,
    siteName,
    productionOrigin,
    defaultBranch,
    ledgerPath,
    branding,
    editor,
    sources,
  };
}

export const DEFAULT_SITE_CONFIG: FiguringSiteConfig = parseSiteConfig(rawSiteConfig);

/**
 * Resolves the canonical page route for an element ID using longest-prefix matching
 * against the source binding's declarative routeMap.
 */
export function resolveElementRoute(elementId: string, binding: FiguringSourceBinding): string {
  if (binding.routeMap) {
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
