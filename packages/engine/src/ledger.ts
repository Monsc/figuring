import { sha256Hex } from './hash.js';
import { buildManifest, type SourceFileInput } from './manifest.js';

export interface LedgerEntry {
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

export type LedgerIssueStatus = 'modified' | 'deleted' | 'moved' | 'unresolved';

export interface LedgerCheckIssue {
  elementId: string;
  filePath: string;
  status: LedgerIssueStatus;
  expectedHash: string;
  actualHash: string | null;
  actualFilePath: string | null;
  line?: number | null;
  expectedPreview?: string;
  actualPreview?: string | null;
  message: string;
}

export interface LedgerCheckReport {
  ok: boolean;
  checked: number;
  protectedCount: number;
  unlockedCount: number;
  issues: LedgerCheckIssue[];
}

export function createLedgerEntry(params: {
  elementId: string;
  filePath: string;
  author: string;
  previousText: string;
  currentText: string;
  sourceSha: string;
  publishedSha?: string | null;
  timestamp?: string;
}): LedgerEntry {
  return {
    elementId: params.elementId,
    filePath: params.filePath,
    author: params.author,
    previousHash: sha256Hex(params.previousText),
    currentHash: sha256Hex(params.currentText),
    currentTextPreview: params.currentText.slice(0, 80),
    sourceSha: params.sourceSha,
    publishedSha: params.publishedSha ?? null,
    timestamp: params.timestamp ?? new Date().toISOString(),
    status: 'protected',
  };
}

export function unlockLedgerEntry(ledger: LedgerEntry[], elementId: string): LedgerEntry[] {
  return ledger.map((entry) =>
    entry.elementId === elementId ? { ...entry, status: 'unlocked' } : entry,
  );
}

/**
 * Verifies human-refined copy recorded in the manual-edit ledger against current repository source.
 * Reports modified copy, deleted IDs, moved IDs (across files), and unresolved/rejected nodes.
 * Unlocked entries are explicitly skipped.
 */
export function checkLedger(
  ledger: LedgerEntry[],
  files: SourceFileInput[],
): LedgerCheckReport {
  const manifest = buildManifest(files, {
    projectId: 'ledger-check',
    buildId: 'ci-check',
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

    const rejected = manifest.rejected[entry.elementId];
    if (rejected) {
      issues.push({
        elementId: entry.elementId,
        filePath: entry.filePath,
        status: 'unresolved',
        expectedHash: entry.currentHash,
        actualHash: null,
        actualFilePath: rejected.filePath,
        message: `Protected element "${entry.elementId}" is no longer statically resolvable (${rejected.reasonCode}): ${rejected.reason}`,
      });
      continue;
    }

    const found = manifest.entries[entry.elementId];
    if (!found) {
      issues.push({
        elementId: entry.elementId,
        filePath: entry.filePath,
        status: 'deleted',
        expectedHash: entry.currentHash,
        actualHash: null,
        actualFilePath: null,
        message: `Protected element "${entry.elementId}" was removed from "${entry.filePath}".`,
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
        message: `Protected element "${entry.elementId}" moved from "${entry.filePath}" to "${found.filePath}"${
          found.contentHash !== entry.currentHash ? ' and its text was also modified' : ''
        }.`,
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
        message: `Protected human-refined copy for "${entry.elementId}" in "${entry.filePath}" was overwritten. Approve or unlock explicitly to proceed.`,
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
