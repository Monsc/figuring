export interface DiffLine {
  type: 'context' | 'add' | 'remove';
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
}

export interface UnifiedDiff {
  changed: boolean;
  additions: number;
  deletions: number;
  lines: DiffLine[];
  unifiedText: string;
}

/**
 * Deterministic line-level LCS diff suitable for TSX source inspection.
 */
export function createUnifiedDiff(before: string, after: string, filePath = 'page.tsx'): UnifiedDiff {
  if (before === after) {
    return {
      changed: false,
      additions: 0,
      deletions: 0,
      lines: [],
      unifiedText: `--- a/${filePath}\n+++ b/${filePath}\n(no changes)`,
    };
  }

  const a = before.split('\n');
  const b = after.split('\n');
  const m = a.length;
  const n = b.length;

  // Build LCS table
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const allLines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let additions = 0;
  let deletions = 0;

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      allLines.push({
        type: 'context',
        oldLineNumber: i + 1,
        newLineNumber: j + 1,
        content: a[i],
      });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      allLines.push({
        type: 'remove',
        oldLineNumber: i + 1,
        newLineNumber: null,
        content: a[i],
      });
      deletions++;
      i++;
    } else {
      allLines.push({
        type: 'add',
        oldLineNumber: null,
        newLineNumber: j + 1,
        content: b[j],
      });
      additions++;
      j++;
    }
  }

  while (i < m) {
    allLines.push({
      type: 'remove',
      oldLineNumber: i + 1,
      newLineNumber: null,
      content: a[i],
    });
    deletions++;
    i++;
  }

  while (j < n) {
    allLines.push({
      type: 'add',
      oldLineNumber: null,
      newLineNumber: j + 1,
      content: b[j],
    });
    additions++;
    j++;
  }

  // Filter to changed lines with +/- 2 lines of context
  const CONTEXT = 2;
  const keep = new Array<boolean>(allLines.length).fill(false);
  for (let idx = 0; idx < allLines.length; idx++) {
    if (allLines[idx].type !== 'context') {
      for (let c = Math.max(0, idx - CONTEXT); c <= Math.min(allLines.length - 1, idx + CONTEXT); c++) {
        keep[c] = true;
      }
    }
  }

  const compactLines: DiffLine[] = [];
  const textLines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  let inHunk = false;

  for (let idx = 0; idx < allLines.length; idx++) {
    if (!keep[idx]) {
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      const startOld = allLines[idx].oldLineNumber ?? 1;
      const startNew = allLines[idx].newLineNumber ?? 1;
      textLines.push(`@@ -${startOld} +${startNew} @@`);
      inHunk = true;
    }
    const line = allLines[idx];
    compactLines.push(line);
    const prefix = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
    textLines.push(`${prefix}${line.content}`);
  }

  return {
    changed: true,
    additions,
    deletions,
    lines: compactLines,
    unifiedText: textLines.join('\n'),
  };
}
