import { describe, it, expect } from 'vitest';
import {
  parseTimeExpression,
  extractFilePatterns,
  getLanguageFromPath,
  batchArray,
  truncateText,
} from '../src/utils';

describe('parseTimeExpression', () => {
  it('parses relative ranges', () => {
    expect(parseTimeExpression('changes from today')).not.toBeNull();
    expect(parseTimeExpression('last week')).not.toBeNull();
    expect(parseTimeExpression('3 days ago')).not.toBeNull();
  });

  it('returns null when no time expression is present', () => {
    expect(parseTimeExpression('the authentication code')).toBeNull();
  });

  it('produces start < end ranges', () => {
    const range = parseTimeExpression('2 hours ago');
    expect(range).not.toBeNull();
    expect(range!.start).toBeLessThan(range!.end);
  });
});

describe('extractFilePatterns', () => {
  it('maps language keywords to globs', () => {
    expect(extractFilePatterns('changes in typescript files')).toContain('**/*.ts');
  });

  it('returns an empty array when nothing matches', () => {
    expect(extractFilePatterns('something generic')).toEqual([]);
  });
});

describe('getLanguageFromPath', () => {
  it('maps known extensions', () => {
    expect(getLanguageFromPath('src/index.ts')).toBe('typescript');
    expect(getLanguageFromPath('app.py')).toBe('python');
  });

  it('falls back to plaintext', () => {
    expect(getLanguageFromPath('file.unknownext')).toBe('plaintext');
  });
});

describe('batchArray', () => {
  it('splits into chunks of the given size', () => {
    expect(batchArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe('truncateText', () => {
  it('adds an ellipsis when over the limit', () => {
    expect(truncateText('abcdefgh', 5)).toBe('ab...');
  });

  it('leaves short strings untouched', () => {
    expect(truncateText('abc', 5)).toBe('abc');
  });
});
