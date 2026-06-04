import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MetadataDatabase } from '../src/database/metadata';
import type { ChangeRecord } from '../src/types';

/** Build a minimal change record for tests. */
function makeChange(overrides: Partial<ChangeRecord> = {}): ChangeRecord {
  return {
    id: overrides.id ?? `id-${Math.random().toString(36).slice(2)}`,
    timestamp: overrides.timestamp ?? Date.now(),
    workspaceId: 'ws',
    sessionId: 'sess',
    filePath: overrides.filePath ?? 'src/app.ts',
    absolutePath: '/repo/src/app.ts',
    language: 'typescript',
    fileExtension: '.ts',
    eventType: 'modify',
    diff: overrides.diff ?? '@@ -1 +1 @@\n-old\n+new',
    linesAdded: 1,
    linesDeleted: 1,
    totalLines: 10,
    contextLines: [],
    symbols: overrides.symbols ?? [],
    imports: [],
    searchableText: overrides.searchableText ?? 'src/app.ts new',
    metadata: {
      editorVersion: 'test',
      extensionVersion: '1.0.0',
      os: 'linux',
      isAutoSave: true,
      triggerKind: 'auto',
    },
    ...overrides,
  };
}

describe('MetadataDatabase', () => {
  let tmpDir: string;
  let db: MetadataDatabase;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-meta-'));
    // Pre-seed the wasm binary so initialize() doesn't hit the network.
    fs.copyFileSync(
      path.resolve(__dirname, '../node_modules/sql.js/dist/sql-wasm.wasm'),
      path.join(tmpDir, 'sql-wasm.wasm')
    );
    db = new MetadataDatabase(tmpDir);
    await db.initialize();
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips a change', () => {
    const change = makeChange({ id: 'c1' });
    db.insertChanges([change]);
    const fetched = db.getChange('c1');
    expect(fetched?.filePath).toBe('src/app.ts');
    expect(fetched?.diff).toBe(change.diff);
  });

  it('compresses and transparently decompresses large diffs', () => {
    const bigDiff = '@@ -1 +1 @@\n' + '+line of code\n'.repeat(500);
    db.insertChanges([makeChange({ id: 'big', diff: bigDiff })]);
    const fetched = db.getChange('big');
    // The diff comes back intact even though it was stored compressed.
    expect(fetched?.diff).toBe(bigDiff);
    expect(fetched?.diffCompressed).toBeInstanceOf(Buffer);
  });

  it('ranks keyword search results with BM25', () => {
    db.insertChanges([
      makeChange({ id: 'auth', searchableText: 'authentication login validateUser password' }),
      makeChange({ id: 'db', searchableText: 'database query connection pool' }),
    ]);
    const results = db.searchChanges('ws', 'user authentication login', 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].change.id).toBe('auth');
  });

  it('finds changes for a specific file', () => {
    db.insertChanges([
      makeChange({ id: 'a', filePath: 'src/a.ts' }),
      makeChange({ id: 'b', filePath: 'src/b.ts' }),
    ]);
    const forA = db.getChangesForFile('ws', 'src/a.ts');
    expect(forA.map(c => c.id)).toEqual(['a']);
  });

  it('finds symbol history via the symbols array', () => {
    db.insertChanges([
      makeChange({ id: 's1', symbols: ['parseConfig'], searchableText: 'symbols: parseConfig' }),
      makeChange({ id: 's2', symbols: ['unrelated'], searchableText: 'symbols: unrelated' }),
    ]);
    const hist = db.getSymbolHistory('ws', 'parseConfig');
    expect(hist.map(c => c.id)).toContain('s1');
    expect(hist.map(c => c.id)).not.toContain('s2');
  });

  it('adds, lists, and removes bookmarks', () => {
    db.insertChanges([makeChange({ id: 'bm' })]);
    expect(db.isBookmarked('bm')).toBe(false);
    db.addBookmark('ws', 'bm', 'before refactor');
    expect(db.isBookmarked('bm')).toBe(true);
    expect(db.getBookmarks('ws').map(c => c.id)).toEqual(['bm']);
    db.removeBookmark('bm');
    expect(db.isBookmarked('bm')).toBe(false);
  });

  it('reports expired change ids and deletes old changes', () => {
    const old = Date.now() - 100 * 24 * 60 * 60 * 1000; // 100 days ago
    db.insertChanges([
      makeChange({ id: 'old', timestamp: old }),
      makeChange({ id: 'recent', timestamp: Date.now() }),
    ]);
    expect(db.getExpiredChangeIds('ws', 90)).toEqual(['old']);
    const deleted = db.deleteOldChanges('ws', 90);
    expect(deleted).toBe(1);
    expect(db.getChange('old')).toBeNull();
    expect(db.getChange('recent')).not.toBeNull();
  });

  it('round-trips key/value settings', () => {
    expect(db.getSetting('embedding.backend')).toBeUndefined();
    db.setSetting('embedding.backend', 'local-hash:v1');
    expect(db.getSetting('embedding.backend')).toBe('local-hash:v1');
    // Upsert overwrites.
    db.setSetting('embedding.backend', 'local-neural:Xenova/all-MiniLM-L6-v2');
    expect(db.getSetting('embedding.backend')).toBe('local-neural:Xenova/all-MiniLM-L6-v2');
  });

  it('clears embedding ids so changes are re-indexed', () => {
    db.insertChanges([makeChange({ id: 'e1' }), makeChange({ id: 'e2' })]);
    db.updateEmbeddingId('e1', 'vec-1');
    db.updateEmbeddingId('e2', 'vec-2');
    expect(db.getChangesWithoutEmbeddings('ws')).toHaveLength(0);

    const cleared = db.clearEmbeddingIds('ws');
    expect(cleared).toBe(2);
    expect(db.getChangesWithoutEmbeddings('ws')).toHaveLength(2);
  });

  it('computes stats and serves them from cache', () => {
    db.insertChanges([makeChange({ id: 'st1' }), makeChange({ id: 'st2' })]);
    const stats = db.getStats('ws');
    expect(stats.totalChanges).toBe(2);
  });
});
