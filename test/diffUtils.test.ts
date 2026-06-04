import { describe, it, expect } from 'vitest';
import { parseUnifiedDiff, computeLineDiff } from '../src/webview/ui/diffUtils';

describe('parseUnifiedDiff', () => {
  it('parses additions, removals and context with line numbers', () => {
    const diff = ['@@ -1,2 +1,2 @@', ' context', '-old line', '+new line'].join('\n');
    const result = parseUnifiedDiff(diff);
    expect(result.map(l => l.type)).toEqual(['header', 'context', 'removed', 'added']);
    // The context line consumes line 1, so the removed line is old line 2.
    const removed = result.find(l => l.type === 'removed');
    expect(removed?.oldLineNum).toBe(2);
    const added = result.find(l => l.type === 'added');
    expect(added?.newLineNum).toBe(2);
  });

  it('skips file header lines', () => {
    const diff = ['--- a/file', '+++ b/file', '@@ -1 +1 @@', '+x'].join('\n');
    const result = parseUnifiedDiff(diff);
    expect(result.some(l => l.content.startsWith('a/file'))).toBe(false);
  });
});

describe('computeLineDiff', () => {
  it('reports both additions and deletions (LCS)', () => {
    const result = computeLineDiff('a\nb\nc', 'a\nx\nc');
    const types = result.map(l => `${l.type}:${l.content}`);
    expect(types).toContain('context:a');
    expect(types).toContain('removed:b');
    expect(types).toContain('added:x');
    expect(types).toContain('context:c');
  });

  it('treats everything as added when old is empty', () => {
    const result = computeLineDiff('', 'one\ntwo');
    expect(result.every(l => l.type === 'added')).toBe(true);
    expect(result).toHaveLength(2);
  });

  it('treats everything as removed when new is empty', () => {
    const result = computeLineDiff('one\ntwo', '');
    expect(result.every(l => l.type === 'removed')).toBe(true);
  });

  it('returns all context for identical input', () => {
    const result = computeLineDiff('same\nlines', 'same\nlines');
    expect(result.every(l => l.type === 'context')).toBe(true);
  });
});
