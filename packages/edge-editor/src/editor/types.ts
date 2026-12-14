export interface FiguringOwner {
  ownerId: string;
  email: string;
}

export interface FiguringPublicBranding {
  studioName: string;
  attributionBadgeRequired: boolean;
  attributionBadgeText: string;
  attributionBadgeHref: string;
}

export interface FiguringEntitlement {
  licensed: boolean;
  tier: 'free' | 'site_pass' | 'studio_lifetime';
  reasonCode: string;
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

export interface FiguringAuthMeResponse {
  authenticated: boolean;
  owner?: FiguringOwner;
  sessionExpiresAt?: string;
  siteId?: string;
  siteName?: string;
  productionOrigin?: string;
  branch?: string;
  branding?: FiguringPublicBranding;
  entitlement?: FiguringEntitlement;
}

export interface FiguringManifestEntry {
  elementId: string;
  pagePath: string;
  locale: string | null;
  text: string;
  contentHash: string;
  editable: true;
  protected: boolean;
}

export interface FiguringManifestResponse {
  ok: true;
  siteId: string;
  siteName: string;
  branch: string;
  baseSha: string;
  productionOrigin: string;
  entitlement?: FiguringEntitlement;
  entries: Record<string, FiguringManifestEntry>;
}

export interface FiguringDraftEdit {
  elementId: string;
  pagePath?: string;
  locale?: string | null;
  oldValue: string;
  newValue: string;
}

export interface FiguringDraft {
  draftId: string;
  siteId: string;
  baseSha: string;
  edits: FiguringDraftEdit[];
  updatedAt: string;
}

export interface FiguringConflict {
  elementId: string;
  pagePath: string;
  locale: string | null;
  baseValue: string;
  localValue: string;
  remoteValue: string;
}

export interface FiguringPreviewChange {
  elementId: string;
  pagePath: string;
  locale: string | null;
  oldValue: string;
  newValue: string;
  changed: boolean;
}

export interface FiguringDiffFile {
  file: string;
  additions: number;
  deletions: number;
  unifiedText: string;
}

export interface FiguringPreviewResponse {
  ok: true;
  baseSha: string;
  remoteHeadSha: string;
  baseShaChanged: boolean;
  hasConflicts: boolean;
  conflicts: FiguringConflict[];
  changes: FiguringPreviewChange[];
  diffs: FiguringDiffFile[];
}

export type FiguringReleaseState =
  | 'Draft'
  | 'Validating'
  | 'Deploying'
  | 'Published'
  | 'Failed'
  | 'Conflict';

export interface FiguringVerificationCheck {
  name?: string;
  target?: string;
  elementId?: string;
  pagePath?: string;
  locale?: string | null;
  kind?: string;
  ok: boolean;
  detail?: string;
  expected?: string;
  actual?: string;
}

export interface FiguringVerificationResult {
  ok: boolean;
  verifiedAt?: string;
  buildSha?: string;
  checks?: FiguringVerificationCheck[];
  error?: string;
}

export interface FiguringRelease {
  releaseId: string;
  siteId: string;
  ownerId: string;
  state: FiguringReleaseState;
  summary: string;
  baseSha: string;
  commitSha: string | null;
  targetBranch: string;
  workflowRunId: number | null;
  workflowRunUrl: string | null;
  deploymentUrl: string | null;
  rollbackOfReleaseId: string | null;
  edits: FiguringDraftEdit[];
  diffs: FiguringDiffFile[];
  verification: FiguringVerificationResult | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FiguringLedgerEntry {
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


export type PreviewViewport = 'desktop' | 'mobile';
export type DraftSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export class FiguringApiError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    errorCode: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'FiguringApiError';
    this.status = status;
    this.errorCode = errorCode;
    this.details = details;
  }
}
