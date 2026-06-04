import { describe, it, expect } from 'vitest';
import { localEmbed, LOCAL_EMBEDDING_DIMENSIONS } from '../src/services/localEmbedding';

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot; // vectors are already L2-normalized
}

describe('localEmbed', () => {
  it('produces a vector of the requested dimensionality', () => {
    expect(localEmbed('hello world')).toHaveLength(LOCAL_EMBEDDING_DIMENSIONS);
    expect(localEmbed('hello world', 128)).toHaveLength(128);
  });

  it('is deterministic across calls', () => {
    expect(localEmbed('refactor authentication module')).toEqual(
      localEmbed('refactor authentication module')
    );
  });

  it('is L2-normalized (unit length) for non-empty input', () => {
    const v = localEmbed('some meaningful code change');
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it('returns a zero vector for empty input', () => {
    const v = localEmbed('');
    expect(v.every(x => x === 0)).toBe(true);
  });

  it('scores similar texts higher than unrelated ones', () => {
    const query = localEmbed('user authentication login');
    const related = localEmbed('login authentication for users');
    const unrelated = localEmbed('css grid layout colors');
    expect(cosine(query, related)).toBeGreaterThan(cosine(query, unrelated));
  });
});
