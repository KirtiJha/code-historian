import { describe, it, expect } from 'vitest';
import { tokenize, bm25Rank } from '../src/services/bm25';

describe('tokenize', () => {
  it('lowercases and splits on non-alphanumerics', () => {
    expect(tokenize('Hello, world!')).toEqual(['hello', 'world']);
  });

  it('splits camelCase and snake_case identifiers', () => {
    expect(tokenize('getUserName')).toEqual(['get', 'user', 'name']);
    expect(tokenize('user_name_field')).toEqual(['user', 'name', 'field']);
  });

  it('drops single-character tokens', () => {
    expect(tokenize('a bc d')).toEqual(['bc']);
  });

  it('handles empty input', () => {
    expect(tokenize('')).toEqual([]);
  });
});

describe('bm25Rank', () => {
  const docs = [
    { id: 'auth', text: 'authentication login validateUser password hashing' },
    { id: 'db', text: 'database query connection pool postgres' },
    { id: 'ui', text: 'react component button render timeline' },
  ];

  it('ranks the most relevant document first', () => {
    const ranked = bm25Rank('user authentication login', docs);
    expect(ranked[0].id).toBe('auth');
  });

  it('drops documents with no shared terms', () => {
    const ranked = bm25Rank('authentication', docs);
    expect(ranked.map(r => r.id)).not.toContain('ui');
  });

  it('returns empty for an empty query', () => {
    expect(bm25Rank('', docs)).toEqual([]);
  });

  it('returns empty when there are no documents', () => {
    expect(bm25Rank('anything', [])).toEqual([]);
  });

  it('produces positive, descending scores', () => {
    const ranked = bm25Rank('database query', docs);
    expect(ranked.length).toBeGreaterThan(0);
    for (let i = 1; i < ranked.length; i++) {
      expect(ranked[i - 1].score).toBeGreaterThanOrEqual(ranked[i].score);
    }
    expect(ranked[0].score).toBeGreaterThan(0);
  });
});
