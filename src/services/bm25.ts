/**
 * BM25 keyword ranking for Code Historian.
 *
 * sql.js (the WASM SQLite build we ship) is not compiled with the FTS5
 * extension, so we cannot rely on SQLite's built-in BM25. Instead we retrieve
 * a candidate set with cheap LIKE filtering and rank it in JavaScript using the
 * Okapi BM25 scoring function. This keeps the "keyword search with BM25
 * ranking" promise true without depending on a native SQLite build.
 *
 * This module is intentionally free of any VS Code / Node-only imports so it
 * can be unit tested in isolation.
 */

/** A document that can be scored. `id` is opaque to the ranker. */
export interface ScorableDocument {
  id: string;
  text: string;
}

export interface RankedDocument {
  id: string;
  score: number;
}

/** Okapi BM25 tuning parameters. */
export interface Bm25Params {
  k1: number;
  b: number;
}

export const DEFAULT_BM25_PARAMS: Bm25Params = { k1: 1.5, b: 0.75 };

/**
 * Tokenize a string into lowercase word/identifier tokens.
 *
 * Splits camelCase and snake_case so that searching for "user" matches
 * `getUserName` and `user_name`.
 */
export function tokenize(text: string): string[] {
  if (!text) {
    return [];
  }

  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // camelCase -> camel Case
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length > 1);
}

/**
 * Rank documents against a query using BM25.
 *
 * Returns documents sorted by descending relevance. Documents that share no
 * terms with the query are dropped (score 0).
 */
export function bm25Rank(
  query: string,
  documents: ScorableDocument[],
  params: Bm25Params = DEFAULT_BM25_PARAMS
): RankedDocument[] {
  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0 || documents.length === 0) {
    return [];
  }

  // Tokenize every document once.
  const tokenizedDocs = documents.map(doc => ({
    id: doc.id,
    terms: tokenize(doc.text),
  }));

  const totalDocs = tokenizedDocs.length;
  const avgDocLength =
    tokenizedDocs.reduce((sum, doc) => sum + doc.terms.length, 0) / totalDocs || 1;

  // Document frequency per query term.
  const docFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of tokenizedDocs) {
      if (doc.terms.includes(term)) {
        count++;
      }
    }
    docFrequency.set(term, count);
  }

  const { k1, b } = params;
  const scored: RankedDocument[] = [];

  for (const doc of tokenizedDocs) {
    const docLength = doc.terms.length || 1;

    // Term frequency within this document.
    const termFreq = new Map<string, number>();
    for (const term of doc.terms) {
      termFreq.set(term, (termFreq.get(term) ?? 0) + 1);
    }

    let score = 0;
    for (const term of queryTerms) {
      const tf = termFreq.get(term);
      if (!tf) {
        continue;
      }

      const df = docFrequency.get(term) ?? 0;
      // BM25 idf with +1 smoothing so it never goes negative.
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const numerator = tf * (k1 + 1);
      const denominator = tf + k1 * (1 - b + b * (docLength / avgDocLength));
      score += idf * (numerator / denominator);
    }

    if (score > 0) {
      scored.push({ id: doc.id, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}
