import { describe, it, expect, beforeEach } from 'vitest';
import {
  getNeuralEmbedder,
  resetNeuralEmbedderForTests,
  NEURAL_EMBEDDING_DIMENSIONS,
  type TransformersLoader,
} from '../src/services/neuralEmbedding';
import { BuiltInEmbeddingProvider } from '../src/services/embedding';

/** A fake Transformers.js module whose pipeline returns deterministic vectors. */
function fakeLoader(): { loader: TransformersLoader; cacheDirSeen: () => string } {
  let seen = '';
  const loader: TransformersLoader = async () => ({
    env: {
      get cacheDir() {
        return seen;
      },
      set cacheDir(v: string) {
        seen = v;
      },
      allowRemoteModels: false,
    },
    pipeline: async () => {
      return async (texts: string[]) => ({
        // One simple, distinct vector per input.
        tolist: () => texts.map((t, i) => new Array(NEURAL_EMBEDDING_DIMENSIONS).fill(i + t.length)),
      });
    },
  });
  return { loader, cacheDirSeen: () => seen };
}

const failingLoader: TransformersLoader = async () => {
  throw new Error('onnxruntime not available');
};

describe('getNeuralEmbedder', () => {
  beforeEach(() => resetNeuralEmbedderForTests());

  it('loads via the injected loader and configures the cache dir', async () => {
    const { loader, cacheDirSeen } = fakeLoader();
    const embedder = await getNeuralEmbedder('/tmp/models', loader);
    expect(cacheDirSeen()).toBe('/tmp/models');
    expect(embedder.dimensions).toBe(NEURAL_EMBEDDING_DIMENSIONS);

    const vecs = await embedder.embedBatch(['ab', 'cde']);
    expect(vecs).toHaveLength(2);
    expect(vecs[0]).toHaveLength(NEURAL_EMBEDDING_DIMENSIONS);
  });

  it('does not cache a rejected load (allows retry)', async () => {
    await expect(getNeuralEmbedder('/tmp/models', failingLoader)).rejects.toThrow();
    // A subsequent call with a working loader should succeed.
    const { loader } = fakeLoader();
    const embedder = await getNeuralEmbedder('/tmp/models', loader);
    expect(embedder.dimensions).toBe(NEURAL_EMBEDDING_DIMENSIONS);
  });
});

describe('BuiltInEmbeddingProvider', () => {
  beforeEach(() => resetNeuralEmbedderForTests());

  it('uses the neural backend when the model loads', async () => {
    const { loader } = fakeLoader();
    const provider = new BuiltInEmbeddingProvider('/tmp/models', loader);
    await provider.init();
    expect(provider.getSignature()).toContain('local-neural');
    const [vec] = await provider.embedBatch(['hello world']);
    // The fake returns a constant fill; the hashing fallback would not.
    expect(new Set(vec).size).toBe(1);
  });

  it('falls back to hashing embeddings when the model fails to load', async () => {
    const provider = new BuiltInEmbeddingProvider('/tmp/models', failingLoader);
    await provider.init();
    expect(provider.getSignature()).toBe('local-hash:v1');
    const [vec] = await provider.embedBatch(['hello world']);
    expect(vec).toHaveLength(NEURAL_EMBEDDING_DIMENSIONS);
    // Hashing output is L2-normalized -> magnitude ~1.
    const mag = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
    expect(mag).toBeCloseTo(1, 5);
  });

  it('uses hashing when no cache dir is available', async () => {
    const provider = new BuiltInEmbeddingProvider(undefined);
    await provider.init();
    expect(provider.getSignature()).toBe('local-hash:v1');
  });
});

// Opt-in test against the real model. Run with: RUN_NEURAL=1 npm test
describe.skipIf(!process.env.RUN_NEURAL)('real all-MiniLM-L6-v2', () => {
  beforeEach(() => resetNeuralEmbedderForTests());

  it('embeds and ranks semantically related text higher', async () => {
    const provider = new BuiltInEmbeddingProvider('/tmp/ch-neural-models');
    await provider.init();
    expect(provider.getSignature()).toContain('local-neural');

    const [q, related, unrelated] = await provider.embedBatch([
      'how do I authenticate a user with a password',
      'login and password verification for accounts',
      'render a chart of monthly sales figures',
    ]);
    const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
    expect(cos(q, related)).toBeGreaterThan(cos(q, unrelated));
  }, 120000);
});
