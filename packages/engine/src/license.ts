/**
 * Offline Ed25519 License Engine & Commercial Entitlement Evaluator.
 * Zero Node-only dependencies — runs identically on Cloudflare Workers, Node.js 20+, and browsers.
 *
 * Key format:
 *   FIG-1.<base64url(JSON payload)>.<base64url(Ed25519 signature over "FIG-1." + payloadB64)>
 *
 * Zero Lock-in Guarantee:
 *   License verification is 100% offline cryptographic verification against an embedded
 *   Ed25519 public key. Zero phone-home network calls, zero remote kill switches.
 */

export type LicenseTier = 'site_pass' | 'studio_lifetime';
export type EntitlementTier = 'free' | LicenseTier;

export interface LicensePayload {
  licId: string;
  tier: LicenseTier;
  email: string;
  maxSites: number;
  whiteLabel: boolean;
  issuedAt: string;
  expiresAt?: string | null;
}

export interface FiguringBrandingConfig {
  studioName?: string;
  hideFiguringBadge?: boolean;
}

export interface FiguringEditorConfig {
  routePath?: string;
  allowedIds?: string[];
  lockedPaths?: string[];
}

export type LicenseReasonCode =
  | 'VALID'
  | 'MISSING'
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_PAYLOAD'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED'
  | 'INVALID_PUBLIC_KEY';

export interface LicenseVerificationResult {
  valid: boolean;
  reasonCode: LicenseReasonCode;
  message: string;
  payload: LicensePayload | null;
}

export interface LicenseEntitlement {
  licensed: boolean;
  tier: EntitlementTier;
  reasonCode: LicenseReasonCode;
  licId: string | null;
  email: string | null;
  maxSites: number;
  whiteLabel: boolean;
  hideFiguringBadge: boolean;
  attributionBadgeRequired: boolean;
  attributionBadgeText: string;
  attributionBadgeHref: string;
  studioName: string;
  routePath: string;
  wildRepoUnlocked: boolean;
  scopeLocksUnlocked: boolean;
  allowedIds: string[] | null;
  lockedPaths: string[];
  issuedAt: string | null;
  expiresAt: string | null;
}

export const LICENSE_KEY_PREFIX = 'FIG-1';
export const ATTRIBUTION_BADGE_TEXT = 'Figured with Figuring';
export const ATTRIBUTION_BADGE_HREF = 'https://figuring.dev/?ref=badge';

/**
 * Production embedded Ed25519 SPKI public key (base64url, 44 bytes).
 * Matches the official Figuring Ed25519 issuer keypair stored strictly outside Git.
 * Can still be overridden explicitly via `FIGURING_LICENSE_PUBLIC_KEY` in tests or custom builds.
 */
export const DEFAULT_FIGURING_LICENSE_PUBLIC_KEY_SPKI =
  'MCowBQYDK2VwAyEAz3uwoMEc3oEj3LEoIUo33lQVu4dCbhNSrQRCe4vgfMo';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });


function base64UrlToBytes(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function normalizePemOrBase64Key(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('-----BEGIN')) {
    const body = trimmed
      .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
      .replace(/-----END [A-Z0-9 ]+-----/g, '')
      .replace(/\s+/g, '');
    const b64u = body.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return base64UrlToBytes(b64u);
  }
  return base64UrlToBytes(trimmed.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function isValidPayload(raw: unknown): raw is LicensePayload {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.licId !== 'string' || obj.licId.trim().length < 4) return false;
  if (obj.tier !== 'site_pass' && obj.tier !== 'studio_lifetime') return false;
  if (typeof obj.email !== 'string' || !obj.email.includes('@')) return false;
  if (typeof obj.maxSites !== 'number' || !Number.isInteger(obj.maxSites) || obj.maxSites < 1 || obj.maxSites > 1000) {
    return false;
  }
  if (typeof obj.whiteLabel !== 'boolean') return false;
  if (typeof obj.issuedAt !== 'string' || Number.isNaN(Date.parse(obj.issuedAt))) return false;
  if (
    obj.expiresAt !== undefined &&
    obj.expiresAt !== null &&
    (typeof obj.expiresAt !== 'string' || Number.isNaN(Date.parse(obj.expiresAt)))
  ) {
    return false;
  }
  return true;
}

function sanitizeRoutePath(routePath?: string): string {
  if (!routePath || typeof routePath !== 'string') return '/owner';
  const trimmed = routePath.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('..') || trimmed.includes(' ') || trimmed.startsWith('/api/')) {
    return '/owner';
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : '/owner';
}


/**
 * Verifies a Figuring license key completely offline using Web Crypto Ed25519.
 */
export async function verifyLicenseKeyOffline(
  licenseKey: string | null | undefined,
  options: { publicKeySpki?: string; now?: Date } = {},
): Promise<LicenseVerificationResult> {
  const trimmed = typeof licenseKey === 'string' ? licenseKey.trim() : '';
  if (!trimmed) {
    return {
      valid: false,
      reasonCode: 'MISSING',
      message: 'No FIGURING_LICENSE_KEY provided (running on Free Tier).',
      payload: null,
    };
  }

  const parts = trimmed.split('.');
  if (parts.length !== 3) {
    return {
      valid: false,
      reasonCode: 'MALFORMED',
      message: 'Malformed license key format (expected FIG-1.<payload>.<signature>).',
      payload: null,
    };
  }

  const [prefix, payloadB64, sigB64] = parts;
  if (prefix !== LICENSE_KEY_PREFIX) {
    return {
      valid: false,
      reasonCode: 'UNSUPPORTED_VERSION',
      message: `Unsupported license prefix "${prefix}".`,
      payload: null,
    };
  }

  const payloadBytes = base64UrlToBytes(payloadB64);
  const sigBytes = base64UrlToBytes(sigB64);
  if (!payloadBytes || !sigBytes || sigBytes.length !== 64) {
    return {
      valid: false,
      reasonCode: 'MALFORMED',
      message: 'License key encoding is corrupted.',
      payload: null,
    };
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return {
      valid: false,
      reasonCode: 'INVALID_PAYLOAD',
      message: 'License payload is not valid UTF-8 JSON.',
      payload: null,
    };
  }

  if (!isValidPayload(parsedPayload)) {
    return {
      valid: false,
      reasonCode: 'INVALID_PAYLOAD',
      message: 'License payload is missing required fields.',
      payload: null,
    };
  }

  const pubKeyStr = options.publicKeySpki?.trim() || DEFAULT_FIGURING_LICENSE_PUBLIC_KEY_SPKI;
  const pubKeyBytes = normalizePemOrBase64Key(pubKeyStr);
  if (!pubKeyBytes) {
    return {
      valid: false,
      reasonCode: 'INVALID_PUBLIC_KEY',
      message: 'Configured Ed25519 verification public key is invalid.',
      payload: null,
    };
  }

  let publicKey: CryptoKey;
  try {
    publicKey = await crypto.subtle.importKey(
      'spki',
      toArrayBuffer(pubKeyBytes),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
  } catch {
    return {
      valid: false,
      reasonCode: 'INVALID_PUBLIC_KEY',
      message: 'Failed to import Ed25519 verification public key.',
      payload: null,
    };
  }

  const signingInput = `${prefix}.${payloadB64}`;
  const sigValid = await crypto.subtle.verify(
    { name: 'Ed25519' },
    publicKey,
    toArrayBuffer(sigBytes),
    toArrayBuffer(textEncoder.encode(signingInput)),
  );

  if (!sigValid) {
    return {
      valid: false,
      reasonCode: 'INVALID_SIGNATURE',
      message: 'Ed25519 signature verification failed (key tampered or wrong issuer).',
      payload: null,
    };
  }

  if (parsedPayload.expiresAt) {
    const now = options.now ?? new Date();
    if (Date.parse(parsedPayload.expiresAt) <= now.getTime()) {
      return {
        valid: false,
        reasonCode: 'EXPIRED',
        message: `License "${parsedPayload.licId}" expired at ${parsedPayload.expiresAt}.`,
        payload: parsedPayload,
      };
    }
  }

  return {
    valid: true,
    reasonCode: 'VALID',
    message: `Valid ${parsedPayload.tier} license (${parsedPayload.licId}) verified offline.`,
    payload: parsedPayload,
  };
}


/**
 * Evaluates commercial entitlements offline from FIGURING_LICENSE_KEY + site config.
 * Enforces the Free Tier viral attribution badge & locks white-label / scope locks / wild-repo handoff
 * behind a cryptographically valid paid license key.
 */
export async function evaluateLicenseEntitlement(
  licenseKey: string | null | undefined,
  config?: {
    branding?: FiguringBrandingConfig;
    editor?: FiguringEditorConfig;
  },
  options: { publicKeySpki?: string; now?: Date } = {},
): Promise<LicenseEntitlement> {
  const verified = await verifyLicenseKeyOffline(licenseKey, options);

  if (!verified.valid || !verified.payload) {
    return {
      licensed: false,
      tier: 'free',
      reasonCode: verified.reasonCode,
      licId: null,
      email: null,
      maxSites: 1,
      whiteLabel: false,
      hideFiguringBadge: false,
      attributionBadgeRequired: true,
      attributionBadgeText: ATTRIBUTION_BADGE_TEXT,
      attributionBadgeHref: ATTRIBUTION_BADGE_HREF,
      studioName: 'Figuring',
      routePath: '/owner',
      wildRepoUnlocked: false,
      scopeLocksUnlocked: false,
      allowedIds: null,
      lockedPaths: [],
      issuedAt: null,
      expiresAt: null,
    };
  }

  const p = verified.payload;
  const hideBadge = p.whiteLabel && Boolean(config?.branding?.hideFiguringBadge);
  const studioName =
    p.whiteLabel && config?.branding?.studioName && config.branding.studioName.trim().length > 0
      ? config.branding.studioName.trim()
      : 'Figuring';
  const routePath = p.whiteLabel ? sanitizeRoutePath(config?.editor?.routePath) : '/owner';
  const allowedIds =
    Array.isArray(config?.editor?.allowedIds) && config.editor.allowedIds.length > 0
      ? config.editor.allowedIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : null;
  const lockedPaths = Array.isArray(config?.editor?.lockedPaths)
    ? config.editor.lockedPaths.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];

  return {
    licensed: true,
    tier: p.tier,
    reasonCode: 'VALID',
    licId: p.licId,
    email: p.email,
    maxSites: p.maxSites,
    whiteLabel: p.whiteLabel,
    hideFiguringBadge: hideBadge,
    attributionBadgeRequired: !hideBadge,
    attributionBadgeText: ATTRIBUTION_BADGE_TEXT,
    attributionBadgeHref: ATTRIBUTION_BADGE_HREF,
    studioName,
    routePath,
    wildRepoUnlocked: true,
    scopeLocksUnlocked: true,
    allowedIds,
    lockedPaths,
    issuedAt: p.issuedAt,
    expiresAt: p.expiresAt ?? null,
  };
}

/**
 * Checks whether an elementId on pagePath is permitted for editing under active client scope locks.
 * Supports exact IDs and trailing `*` prefix wildcards in `allowedIds`, plus exact or prefix matches in `lockedPaths`.
 */
export function isElementPermittedByScopeLocks(
  elementId: string,
  pagePath: string,
  entitlement: Pick<LicenseEntitlement, 'scopeLocksUnlocked' | 'allowedIds' | 'lockedPaths'>,
): boolean {
  if (!entitlement.scopeLocksUnlocked) {
    return true;
  }

  for (const locked of entitlement.lockedPaths) {
    const normalizedLocked = locked.trim();
    if (!normalizedLocked) continue;
    if (normalizedLocked.endsWith('*')) {
      const prefix = normalizedLocked.slice(0, -1);
      if (pagePath.startsWith(prefix)) return false;
    } else if (pagePath === normalizedLocked) {
      return false;
    }
  }

  if (entitlement.allowedIds && entitlement.allowedIds.length > 0) {
    return entitlement.allowedIds.some((pattern) => {
      const p = pattern.trim();
      if (p.endsWith('*')) {
        return elementId.startsWith(p.slice(0, -1));
      }
      return elementId === p;
    });
  }

  return true;
}
