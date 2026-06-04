/**
 * Built-in neural embedding backend.
 *
 * Runs a small sentence-transformer (all-MiniLM-L6-v2, 384-dim) locally via
 * Transformers.js / ONNX Runtime. No API key and no external service: the model
 * weights (~23 MB, quantized) are downloaded once to the extension's storage
 * directory and cached for offline use thereafter.
 *
 * The dependency is loaded lazily with a dynamic import and is listed as an
 * optional dependency, so if the native ONNX runtime is unavailable on a given
 * platform the caller can fall back to the deterministic hashing embedding
 * without the extension failing to load.
 */

import { logger } from '../utils/logger';

/** The model we ship. 384-dim, matching the hashing fallback's dimensions. */
export const NEURAL_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
export const NEURAL_EMBEDDING_DIMENSIONS = 384;

/** A loaded embedder: turns texts into normalized vectors. */
export interface NeuralEmbedder {
  embedBatch(texts: string[]): Promise<number[][]>;
  dimensions: number;
}

// Minimal structural types for the bits of Transformers.js we use, so we don't
// need its (optional) type definitions at compile time.
type FeatureExtractionPipeline = (
  texts: string[],
  opts: { pooling: 'mean'; normalize: boolean }
) => Promise<{ tolist(): number[][] }>;

type TransformersModule = {
  pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<unknown>;
  env: { cacheDir: string; allowRemoteModels: boolean };
};

/**
 * Loader for the Transformers.js module. Pulled out so tests can inject a fake
 * (or a deliberately failing) loader without touching the real dependency.
 */
export type TransformersLoader = () => Promise<TransformersModule>;

const defaultLoader: TransformersLoader = () =>
  // Dynamic import keeps the heavy native dependency off the startup path and
  // lets the optional dependency be genuinely optional.
  import('@xenova/transformers') as unknown as Promise<TransformersModule>;

let cachedEmbedder: Promise<NeuralEmbedder> | null = null;

/**
 * Create (or reuse) the neural embedder. Rejects if the model/runtime cannot be
 * loaded; callers are expected to fall back to hashing embeddings on failure.
 *
 * @param cacheDir Directory to store/read model weights.
 * @param loader   Override for the Transformers.js loader (tests only).
 */
export function getNeuralEmbedder(
  cacheDir: string,
  loader: TransformersLoader = defaultLoader
): Promise<NeuralEmbedder> {
  if (cachedEmbedder) {
    return cachedEmbedder;
  }

  cachedEmbedder = (async () => {
    const transformers = await loader();
    transformers.env.cacheDir = cacheDir;
    transformers.env.allowRemoteModels = true;

    const started = Date.now();
    const extractor = (await transformers.pipeline('feature-extraction', NEURAL_MODEL_ID, {
      quantized: true,
    })) as FeatureExtractionPipeline;
    logger.info(`Neural embedding model ready (${NEURAL_MODEL_ID}) in ${Date.now() - started}ms`);

    return {
      dimensions: NEURAL_EMBEDDING_DIMENSIONS,
      async embedBatch(texts: string[]): Promise<number[][]> {
        if (texts.length === 0) {
          return [];
        }
        const output = await extractor(texts, { pooling: 'mean', normalize: true });
        return output.tolist();
      },
    };
  })();

  // Don't cache a rejected promise — allow a later retry.
  cachedEmbedder.catch(() => {
    cachedEmbedder = null;
  });

  return cachedEmbedder;
}

/** Reset the cached embedder (tests only). */
export function resetNeuralEmbedderForTests(): void {
  cachedEmbedder = null;
}
