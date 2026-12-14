export { sha256Hex, computeRevision } from './hash.js';
export {
  PatchEngineError,
  parseTsx,
  scanSource,
  patchSource,
  patchSourceBatch,
  type MarkerAttrName,
  type RejectionReasonCode,
  type PatchErrorCode,
  type EditableNode,
  type RejectedNode,
  type ScanOptions,
  type ScanResult,
  type PatchInput,
  type PatchResult,
  type BatchEditItem,
  type BatchPatchInput,
  type BatchPatchResult,
} from './ast.js';
export { createUnifiedDiff, type DiffLine, type UnifiedDiff } from './diff.js';
export {
  buildManifest,
  type SourceFileInput,
  type ManifestEntry,
  type ManifestRejectedEntry,
  type ProjectManifest,
} from './manifest.js';
export {
  instrumentSource,
  type InstrumentOptions,
  type InstrumentResult,
} from './instrument.js';
export {
  createLedgerEntry,
  unlockLedgerEntry,
  checkLedger,
  type LedgerEntry,
  type LedgerIssueStatus,
  type LedgerCheckIssue,
  type LedgerCheckReport,
} from './ledger.js';
export {
  scanStructuredCopy,
  patchStructuredCopy,
  patchStructuredCopyBatch,
  type StructuredRejectionCode,
  type StructuredEditableNode,
  type StructuredRejectedNode,
  type StructuredScanOptions,
  type StructuredScanResult,
} from './structured.js';
export {
  scanWildSource,
  patchWildSourceBatch,
  WildPatchError,
  type WildSourceMode,
  type WildNodeKind,
  type SafeAttrName,
  type WildSkipReasonCode,
  type WildEditableNode,
  type WildSkippedNode,
  type WildScanResult,
  type WildBatchEdit,
  type WildBatchPatchResult,
} from './wild.js';
export {
  LICENSE_KEY_PREFIX,
  ATTRIBUTION_BADGE_TEXT,
  ATTRIBUTION_BADGE_HREF,
  DEFAULT_FIGURING_LICENSE_PUBLIC_KEY_SPKI,
  verifyLicenseKeyOffline,
  evaluateLicenseEntitlement,
  isElementPermittedByScopeLocks,
  type LicenseTier,
  type EntitlementTier,
  type LicensePayload,
  type FiguringBrandingConfig,
  type FiguringEditorConfig,
  type LicenseReasonCode,
  type LicenseVerificationResult,
  type LicenseEntitlement,
} from './license.js';
export {
  buildSiteManifest,
  checkSiteLedger,
  type SiteSourceKind,
  type FiguringSourceBinding,
  type FiguringSiteConfig,
  type SiteManifestEntry,
  type SiteManifest,
} from './site.js';
