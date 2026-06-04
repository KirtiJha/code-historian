/**
 * Built-in, zero-configuration embedding.
 *
 * Produces a deterministic dense vector from text using the hashing trick over
 * character n-grams plus word tokens, followed by L2 normalization. It requires
 * no model download, no API key and no local server, so semantic-ish search
 * works out of the box. Quality is well below a real neural embedding model, but
 * it is a meaningful upgrade over pure keyword search and gives the extension
 * value on first run before the user configures Ollama / HuggingFace / OpenAI.
 *
 * This module has no VS Code / Node-only imports so it can be unit tested and
 * bundled into either the extension host or the webview.
 */

import { tokenize } from './bm25';

/** Default dimensionality for the built-in embedding. */
export const LOCAL_EMBEDDING_DIMENSIONS = 384;

/**
 * Deterministic 32-bit FNV-1a hash. Stable across runs and platforms, unlike
 * anything based on object iteration order or Math.random.
 */
function fnv1a(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    // hash *= 16777619, kept in 32-bit range.
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Add a feature into the bucketed vector using the signed hashing trick. */
function addFeature(vector: Float64Array, feature: string, weight: number): void {
  const h = fnv1a(feature);
  const bucket = h % vector.length;
  // Use a second hash bit to decide the sign — reduces hash-collision bias.
  const sign = (h & 0x80000000) !== 0 ? -1 : 1;
  vector[bucket] += sign * weight;
}

/**
 * Generate a deterministic, L2-normalized embedding for the given text.
 */
export function localEmbed(
  text: string,
  dimensions: number = LOCAL_EMBEDDING_DIMENSIONS
): number[] {
  const vector = new Float64Array(dimensions);

  // Word tokens (camelCase / snake_case aware) carry the most signal.
  const tokens = tokenize(text);
  for (const token of tokens) {
    addFeature(vector, `w:${token}`, 1);

    // Character trigrams give partial-match / typo robustness.
    const padded = `#${token}#`;
    for (let i = 0; i < padded.length - 2; i++) {
      addFeature(vector, `t:${padded.slice(i, i + 3)}`, 0.5);
    }
  }

  // Word bigrams add a little ordering information.
  for (let i = 0; i < tokens.length - 1; i++) {
    addFeature(vector, `b:${tokens[i]}_${tokens[i + 1]}`, 0.75);
  }

  // L2 normalize so cosine similarity behaves and LanceDB distances are stable.
  let norm = 0;
  for (let i = 0; i < dimensions; i++) {
    norm += vector[i] * vector[i];
  }
  norm = Math.sqrt(norm);

  const result = new Array<number>(dimensions);
  if (norm === 0) {
    result.fill(0);
    return result;
  }
  for (let i = 0; i < dimensions; i++) {
    result[i] = vector[i] / norm;
  }
  return result;
}
