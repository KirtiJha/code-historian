/**
 * Browser-safe diff helpers for the webview.
 *
 * Used by the timeline diff view. Kept dependency-free so it can be unit
 * tested in node via vitest and bundled into the webview by esbuild.
 */

export type DiffLineType = 'added' | 'removed' | 'context' | 'header';

export interface DiffLine {
  type: DiffLineType;
  content: string;
  oldLineNum?: number;
  newLineNum?: number;
}

/**
 * Parse a unified diff string into structured lines with running line numbers.
 */
export function parseUnifiedDiff(rawDiff: string): DiffLine[] {
  const lines = rawDiff.split('\n');
  const result: DiffLine[] = [];

  let oldLineNum = 0;
  let newLineNum = 0;

  for (const line of lines) {
    if (
      line.startsWith('---') ||
      line.startsWith('+++') ||
      line.startsWith('Index:') ||
      line.startsWith('===') ||
      line.startsWith('diff ')
    ) {
      continue;
    }

    if (line.startsWith('@@')) {
      const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        oldLineNum = parseInt(match[1], 10);
        newLineNum = parseInt(match[2], 10);
      }
      result.push({ type: 'header', content: line });
      continue;
    }

    if (line.startsWith('+')) {
      result.push({ type: 'added', content: line.slice(1), newLineNum: newLineNum++ });
    } else if (line.startsWith('-')) {
      result.push({ type: 'removed', content: line.slice(1), oldLineNum: oldLineNum++ });
    } else if (line.startsWith(' ') || line === '') {
      result.push({
        type: 'context',
        content: line.slice(1) || '',
        oldLineNum: oldLineNum++,
        newLineNum: newLineNum++,
      });
    }
  }

  return result;
}

/**
 * Compute a line-level diff between two texts using a longest-common-subsequence
 * (LCS) algorithm. Unlike a naive "is this line present in the other side"
 * check, this correctly reports both additions *and* deletions and preserves
 * ordering, so it is a faithful fallback when no unified diff is available.
 */
export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.length ? oldText.split('\n') : [];
  const newLines = newText.length ? newText.split('\n') : [];
  const n = oldLines.length;
  const m = newLines.length;

  // LCS length table.
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] =
        oldLines[i] === newLines[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let oldLineNum = 1;
  let newLineNum = 1;

  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      result.push({
        type: 'context',
        content: oldLines[i],
        oldLineNum: oldLineNum++,
        newLineNum: newLineNum++,
      });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      result.push({ type: 'removed', content: oldLines[i], oldLineNum: oldLineNum++ });
      i++;
    } else {
      result.push({ type: 'added', content: newLines[j], newLineNum: newLineNum++ });
      j++;
    }
  }

  while (i < n) {
    result.push({ type: 'removed', content: oldLines[i++], oldLineNum: oldLineNum++ });
  }
  while (j < m) {
    result.push({ type: 'added', content: newLines[j++], newLineNum: newLineNum++ });
  }

  return result;
}
