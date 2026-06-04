/**
 * SQLite Database Layer for Code Historian
 * Uses sql.js (pure JavaScript SQLite) for cross-platform compatibility
 */

import * as path from 'path';
import * as fs from 'fs';
import * as https from 'https';
import * as zlib from 'zlib';
import type { ChangeRecord, Session, HistoryStats, SearchFilters } from '../types';
import { TABLES, METADATA_DB_NAME } from '../constants';
import { logger } from '../utils/logger';
import { generateId } from '../utils';
import { bm25Rank } from '../services/bm25';

/** Diffs larger than this are gzip-compressed before being stored. */
const DIFF_COMPRESSION_THRESHOLD_BYTES = 256;

/** How long a cached stats snapshot stays fresh. */
const STATS_CACHE_TTL_MS = 60 * 1000;

// sql.js types
type SqlValue = string | number | null | Uint8Array;
type SqlRow = SqlValue[];

interface SqlJsDatabase {
  run(sql: string, params?: SqlValue[]): void;
  exec(sql: string, params?: SqlValue[]): Array<{ columns: string[]; values: SqlRow[] }>;
  export(): Uint8Array;
  close(): void;
  getRowsModified(): number;
}

interface SqlJsStatic {
  Database: new (data?: ArrayLike<number>) => SqlJsDatabase;
}

interface InitSqlJsOptions {
  wasmBinary?: ArrayBuffer;
}

// Dynamic import for sql.js
let initSqlJs: (options?: InitSqlJsOptions) => Promise<SqlJsStatic>;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  initSqlJs = require('sql.js');
} catch {
  // Will be loaded dynamically
}

/**
 * Download WASM binary from CDN
 */
async function downloadWasm(url: string): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    https.get(url, (response) => {
      // Handle redirects
      if (response.statusCode === 301 || response.statusCode === 302) {
        const redirectUrl = response.headers.location;
        if (redirectUrl) {
          downloadWasm(redirectUrl).then(resolve).catch(reject);
          return;
        }
      }
      
      if (response.statusCode !== 200) {
        reject(new Error(`Failed to download WASM: ${response.statusCode}`));
        return;
      }

      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
      });
      response.on('error', reject);
    }).on('error', reject);
  });
}

export class MetadataDatabase {
  private db: SqlJsDatabase | null = null;
  private storagePath: string;
  private dbPath: string;
  private wasmPath: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private isDirty: boolean = false;
  private statsCache: Map<string, { computedAt: number; stats: HistoryStats }> = new Map();

  constructor(storagePath: string) {
    this.storagePath = storagePath;
    this.dbPath = path.join(storagePath, METADATA_DB_NAME);
    this.wasmPath = path.join(storagePath, 'sql-wasm.wasm');
  }

  /**
   * Initialize the database connection and create tables
   */
  async initialize(): Promise<void> {
    try {
      // Ensure storage directory exists
      if (!fs.existsSync(this.storagePath)) {
        fs.mkdirSync(this.storagePath, { recursive: true });
      }

      // Get or download WASM binary
      let wasmBinary: ArrayBuffer;
      if (fs.existsSync(this.wasmPath)) {
        const buffer = fs.readFileSync(this.wasmPath);
        wasmBinary = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      } else {
        logger.info('Downloading sql.js WASM binary...');
        wasmBinary = await downloadWasm('https://sql.js.org/dist/sql-wasm.wasm');
        // Cache it for future use
        fs.writeFileSync(this.wasmPath, Buffer.from(wasmBinary));
        logger.info('WASM binary cached');
      }

      // Initialize sql.js with the WASM binary
      const SQL = await initSqlJs({ wasmBinary });

      // Load existing database or create new one
      if (fs.existsSync(this.dbPath)) {
        const buffer = fs.readFileSync(this.dbPath);
        try {
          this.db = new SQL.Database(buffer);
          // Integrity probe: a corrupt file may construct but fail on query.
          this.db.exec('SELECT 1');
        } catch (corruptionError) {
          logger.error(
            'Existing metadata database is corrupt, starting a fresh one (a backup of the corrupt file is kept)',
            corruptionError as Error
          );
          try {
            fs.renameSync(this.dbPath, `${this.dbPath}.corrupt-${Date.now()}`);
          } catch {
            // If we cannot rename it, overwrite it below.
          }
          this.db = new SQL.Database();
        }
      } else {
        this.db = new SQL.Database();
      }

      this.createTables();
      this.createIndexes();
      this.scheduleSave();

      logger.info(`Database initialized at ${this.dbPath}`);
    } catch (error) {
      logger.error('Failed to initialize database', error as Error);
      throw error;
    }
  }

  /**
   * Schedule periodic database saves
   */
  private scheduleSave(): void {
    // Save every 30 seconds if dirty
    this.saveTimer = setInterval(() => {
      if (this.isDirty) {
        this.saveToFile();
      }
    }, 30000);
  }

  /**
   * Save database to file
   */
  private saveToFile(): void {
    if (!this.db) return;

    try {
      const data = this.db.export();
      const buffer = Buffer.from(data);
      fs.writeFileSync(this.dbPath, buffer);
      this.isDirty = false;
    } catch (error) {
      logger.error('Failed to save database', error as Error);
    }
  }

  /**
   * Mark database as dirty (needs save)
   */
  private markDirty(): void {
    this.isDirty = true;
    // Any mutation invalidates cached statistics.
    this.statsCache.clear();
  }

  /**
   * Create database tables
   */
  private createTables(): void {
    if (!this.db) throw new Error('Database not initialized');

    // Changes table
    this.db.run(`
      CREATE TABLE IF NOT EXISTS ${TABLES.CHANGES} (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        absolute_path TEXT NOT NULL,
        language TEXT NOT NULL,
        file_extension TEXT NOT NULL,
        event_type TEXT NOT NULL,
        diff TEXT NOT NULL,
        diff_compressed BLOB,
        lines_added INTEGER NOT NULL DEFAULT 0,
        lines_deleted INTEGER NOT NULL DEFAULT 0,
        total_lines INTEGER NOT NULL DEFAULT 0,
        content_before TEXT,
        content_after TEXT,
        context_lines TEXT,
        symbols TEXT,
        imports TEXT,
        active_function TEXT,
        active_class TEXT,
        git_branch TEXT,
        git_commit TEXT,
        git_author TEXT,
        embedding_id TEXT,
        summary TEXT,
        searchable_text TEXT,
        metadata TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
      )
    `);

    // Sessions table
    this.db.run(`
      CREATE TABLE IF NOT EXISTS ${TABLES.SESSIONS} (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        start_time INTEGER NOT NULL,
        end_time INTEGER,
        is_active INTEGER NOT NULL DEFAULT 1,
        total_changes INTEGER NOT NULL DEFAULT 0,
        files_modified TEXT,
        summary TEXT,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
      )
    `);

    // Settings table
    this.db.run(`
      CREATE TABLE IF NOT EXISTS ${TABLES.SETTINGS} (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
      )
    `);

    // Stats table (for caching computed statistics)
    this.db.run(`
      CREATE TABLE IF NOT EXISTS ${TABLES.STATS} (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        stat_type TEXT NOT NULL,
        stat_value TEXT NOT NULL,
        computed_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
      )
    `);

    // Bookmarks table (user-pinned changes, e.g. "before the refactor")
    this.db.run(`
      CREATE TABLE IF NOT EXISTS bookmarks (
        change_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        label TEXT,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
      )
    `);

    this.markDirty();
  }

  /**
   * Create database indexes for faster queries
   */
  private createIndexes(): void {
    if (!this.db) throw new Error('Database not initialized');

    const indexes = [
      `CREATE INDEX IF NOT EXISTS idx_changes_timestamp ON ${TABLES.CHANGES}(timestamp)`,
      `CREATE INDEX IF NOT EXISTS idx_changes_workspace ON ${TABLES.CHANGES}(workspace_id)`,
      `CREATE INDEX IF NOT EXISTS idx_changes_session ON ${TABLES.CHANGES}(session_id)`,
      `CREATE INDEX IF NOT EXISTS idx_changes_file_path ON ${TABLES.CHANGES}(file_path)`,
      `CREATE INDEX IF NOT EXISTS idx_changes_language ON ${TABLES.CHANGES}(language)`,
      `CREATE INDEX IF NOT EXISTS idx_changes_event_type ON ${TABLES.CHANGES}(event_type)`,
      `CREATE INDEX IF NOT EXISTS idx_changes_git_branch ON ${TABLES.CHANGES}(git_branch)`,
      `CREATE INDEX IF NOT EXISTS idx_changes_embedding ON ${TABLES.CHANGES}(embedding_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON ${TABLES.SESSIONS}(workspace_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_active ON ${TABLES.SESSIONS}(is_active)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_time ON ${TABLES.SESSIONS}(start_time)`,
      `CREATE INDEX IF NOT EXISTS idx_bookmarks_workspace ON bookmarks(workspace_id)`,
    ];

    for (const index of indexes) {
      this.db.run(index);
    }

    this.markDirty();
  }

  /**
   * Insert a change record
   */
  insertChange(change: ChangeRecord): void {
    if (!this.db) throw new Error('Database not initialized');

    // Compress large diffs to save disk space. We then store an empty `diff`
    // column and reconstruct it on read. Small diffs stay as plain text so
    // simple inspection / LIKE filtering still works.
    let diffText = change.diff;
    let diffCompressed: Uint8Array | null = change.diffCompressed ?? null;
    if (!diffCompressed && change.diff.length > DIFF_COMPRESSION_THRESHOLD_BYTES) {
      diffCompressed = zlib.gzipSync(Buffer.from(change.diff, 'utf-8'));
      diffText = '';
    }

    this.db.run(
      `INSERT INTO ${TABLES.CHANGES} (
        id, timestamp, workspace_id, session_id, file_path, absolute_path,
        language, file_extension, event_type, diff, diff_compressed,
        lines_added, lines_deleted, total_lines, content_before, content_after,
        context_lines, symbols, imports, active_function, active_class,
        git_branch, git_commit, git_author, embedding_id, summary,
        searchable_text, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        change.id,
        change.timestamp,
        change.workspaceId,
        change.sessionId,
        change.filePath,
        change.absolutePath,
        change.language,
        change.fileExtension,
        change.eventType,
        diffText,
        diffCompressed,
        change.linesAdded,
        change.linesDeleted,
        change.totalLines,
        change.contentBefore || null,
        change.contentAfter || null,
        JSON.stringify(change.contextLines),
        JSON.stringify(change.symbols),
        JSON.stringify(change.imports),
        change.activeFunction || null,
        change.activeClass || null,
        change.gitBranch || null,
        change.gitCommit || null,
        change.gitAuthor || null,
        change.embeddingId || null,
        change.summary || null,
        change.searchableText,
        JSON.stringify(change.metadata),
      ]
    );

    this.markDirty();
  }

  /**
   * Insert multiple changes
   */
  insertChanges(changes: ChangeRecord[]): void {
    if (!this.db) throw new Error('Database not initialized');
    if (changes.length === 0) {
      return;
    }

    // Wrap the batch in a transaction so a failure leaves the database in a
    // consistent state (all-or-nothing) instead of partially written.
    this.db.run('BEGIN TRANSACTION');
    try {
      for (const change of changes) {
        this.insertChange(change);
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      logger.error('Batch insert failed, rolled back', error as Error);
      throw error;
    }
  }

  /**
   * Get a change by ID
   */
  getChange(id: string): ChangeRecord | null {
    if (!this.db) throw new Error('Database not initialized');

    const results = this.db.exec(
      `SELECT * FROM ${TABLES.CHANGES} WHERE id = ?`,
      [id]
    );

    if (results.length === 0 || results[0].values.length === 0) {
      return null;
    }

    return this.resultToChangeRecord(results[0].columns, results[0].values[0]);
  }

  /**
   * Get changes with optional filters
   */
  getChanges(
    workspaceId: string,
    filters?: SearchFilters,
    limit: number = 100,
    offset: number = 0
  ): ChangeRecord[] {
    if (!this.db) throw new Error('Database not initialized');

    let query = `SELECT * FROM ${TABLES.CHANGES} WHERE workspace_id = ?`;
    const params: unknown[] = [workspaceId];

    if (filters) {
      if (filters.timeRange) {
        query += ' AND timestamp >= ? AND timestamp <= ?';
        params.push(filters.timeRange.start, filters.timeRange.end);
      }

      if (filters.filePatterns && filters.filePatterns.length > 0) {
        const patterns = filters.filePatterns.map(() => 'file_path GLOB ?').join(' OR ');
        query += ` AND (${patterns})`;
        params.push(...filters.filePatterns);
      }

      if (filters.languages && filters.languages.length > 0) {
        const placeholders = filters.languages.map(() => '?').join(',');
        query += ` AND language IN (${placeholders})`;
        params.push(...filters.languages);
      }

      if (filters.eventTypes && filters.eventTypes.length > 0) {
        const placeholders = filters.eventTypes.map(() => '?').join(',');
        query += ` AND event_type IN (${placeholders})`;
        params.push(...filters.eventTypes);
      }

      if (filters.branches && filters.branches.length > 0) {
        const placeholders = filters.branches.map(() => '?').join(',');
        query += ` AND git_branch IN (${placeholders})`;
        params.push(...filters.branches);
      }

      if (filters.sessions && filters.sessions.length > 0) {
        const placeholders = filters.sessions.map(() => '?').join(',');
        query += ` AND session_id IN (${placeholders})`;
        params.push(...filters.sessions);
      }
    }

    query += ' ORDER BY timestamp DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    const results = this.db.exec(query, params as SqlValue[]);

    if (results.length === 0) {
      return [];
    }

    return results[0].values.map((row: SqlRow) =>
      this.resultToChangeRecord(results[0].columns, row)
    );
  }

  /**
   * Keyword search with BM25 ranking.
   *
   * sql.js is not built with FTS5, so we retrieve a candidate set with cheap
   * per-term LIKE filtering (recall) and then rank the candidates with BM25 in
   * JavaScript (precision). `rank` in the result is the 1-based BM25 ordering,
   * which the hybrid search engine feeds into Reciprocal Rank Fusion.
   */
  searchChanges(
    workspaceId: string,
    query: string,
    limit: number = 50
  ): Array<{ change: ChangeRecord; rank: number }> {
    if (!this.db) throw new Error('Database not initialized');

    // Build an OR of LIKE clauses across query terms to gather candidates.
    const terms = query
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(t => t.length > 1)
      .slice(0, 12);

    let rows: SqlRow[] = [];
    let columns: string[] = [];

    if (terms.length === 0) {
      // Empty query: just return the most recent changes.
      const recent = this.db.exec(
        `SELECT * FROM ${TABLES.CHANGES} WHERE workspace_id = ? ORDER BY timestamp DESC LIMIT ?`,
        [workspaceId, Math.max(limit * 4, 200)]
      );
      if (recent.length > 0) {
        rows = recent[0].values;
        columns = recent[0].columns;
      }
    } else {
      const likeClauses = terms
        .map(() => '(file_path LIKE ? OR symbols LIKE ? OR summary LIKE ? OR searchable_text LIKE ?)')
        .join(' OR ');
      const params: SqlValue[] = [workspaceId];
      for (const term of terms) {
        const like = `%${term}%`;
        params.push(like, like, like, like);
      }
      // Pull a generous candidate pool so BM25 has something to rank.
      params.push(Math.max(limit * 6, 300));

      const candidates = this.db.exec(
        `SELECT * FROM ${TABLES.CHANGES}
         WHERE workspace_id = ? AND (${likeClauses})
         ORDER BY timestamp DESC
         LIMIT ?`,
        params
      );
      if (candidates.length > 0) {
        rows = candidates[0].values;
        columns = candidates[0].columns;
      }
    }

    if (rows.length === 0) {
      return [];
    }

    const changes = rows.map(row => this.resultToChangeRecord(columns, row));

    if (terms.length === 0) {
      return changes.slice(0, limit).map((change, index) => ({ change, rank: index + 1 }));
    }

    // Rank candidates with BM25 over their searchable text.
    const changeById = new Map(changes.map(c => [c.id, c]));
    const ranked = bm25Rank(
      query,
      changes.map(c => ({
        id: c.id,
        text: `${c.filePath}\n${c.symbols.join(' ')}\n${c.summary ?? ''}\n${c.searchableText}`,
      }))
    );

    const result: Array<{ change: ChangeRecord; rank: number }> = [];
    for (const r of ranked.slice(0, limit)) {
      const change = changeById.get(r.id);
      if (change) {
        result.push({ change, rank: result.length + 1 });
      }
    }

    // If BM25 dropped everything (e.g. all candidates matched only on file
    // path tokens shorter than the tokenizer keeps), fall back to recency.
    if (result.length === 0) {
      return changes.slice(0, limit).map((change, index) => ({ change, rank: index + 1 }));
    }

    return result;
  }

  /**
   * Get changes for a specific file by its workspace-relative path (exact match).
   */
  getChangesForFile(workspaceId: string, relativePath: string, limit: number = 100): ChangeRecord[] {
    if (!this.db) throw new Error('Database not initialized');

    const results = this.db.exec(
      `SELECT * FROM ${TABLES.CHANGES}
       WHERE workspace_id = ? AND file_path = ?
       ORDER BY timestamp DESC
       LIMIT ?`,
      [workspaceId, relativePath, limit]
    );

    if (results.length === 0) {
      return [];
    }
    return results[0].values.map(row => this.resultToChangeRecord(results[0].columns, row));
  }

  /**
   * Find the history of a specific symbol (function/class/variable name).
   * Matches the stored `symbols` JSON array and the searchable text.
   */
  getSymbolHistory(workspaceId: string, symbol: string, limit: number = 100): ChangeRecord[] {
    if (!this.db) throw new Error('Database not initialized');

    // Match the symbol as a JSON array element (e.g. "getUser") or anywhere in
    // the searchable text. The leading/trailing quote keeps it reasonably
    // precise for the symbols column.
    const quoted = `%"${symbol}"%`;
    const loose = `%${symbol}%`;
    const results = this.db.exec(
      `SELECT * FROM ${TABLES.CHANGES}
       WHERE workspace_id = ? AND (symbols LIKE ? OR searchable_text LIKE ?)
       ORDER BY timestamp DESC
       LIMIT ?`,
      [workspaceId, quoted, loose, limit]
    );

    if (results.length === 0) {
      return [];
    }

    return results[0].values.map(row => this.resultToChangeRecord(results[0].columns, row));
  }

  /**
   * Update embedding ID for a change
   */
  updateEmbeddingId(changeId: string, embeddingId: string): void {
    if (!this.db) throw new Error('Database not initialized');

    this.db.run(
      `UPDATE ${TABLES.CHANGES} SET embedding_id = ? WHERE id = ?`,
      [embeddingId, changeId]
    );
    this.markDirty();
  }

  /**
   * Update summary for a change
   */
  updateSummary(changeId: string, summary: string): void {
    if (!this.db) throw new Error('Database not initialized');

    this.db.run(
      `UPDATE ${TABLES.CHANGES} SET summary = ? WHERE id = ?`,
      [summary, changeId]
    );
    this.markDirty();
  }

  /**
   * Clear the embedding id on every change in a workspace, so they are picked up
   * for re-embedding. Used when the embedding backend changes.
   */
  clearEmbeddingIds(workspaceId: string): number {
    if (!this.db) throw new Error('Database not initialized');

    this.db.run(`UPDATE ${TABLES.CHANGES} SET embedding_id = NULL WHERE workspace_id = ?`, [
      workspaceId,
    ]);
    const affected = this.db.getRowsModified();
    this.markDirty();
    return affected;
  }

  /**
   * Read a persisted key/value setting (returns undefined if absent).
   */
  getSetting(key: string): string | undefined {
    if (!this.db) throw new Error('Database not initialized');

    const results = this.db.exec(`SELECT value FROM ${TABLES.SETTINGS} WHERE key = ?`, [key]);
    if (results.length === 0 || results[0].values.length === 0) {
      return undefined;
    }
    return results[0].values[0][0] as string;
  }

  /**
   * Persist a key/value setting.
   */
  setSetting(key: string, value: string): void {
    if (!this.db) throw new Error('Database not initialized');

    this.db.run(
      `INSERT INTO ${TABLES.SETTINGS} (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, Date.now()]
    );
    this.markDirty();
  }

  /**
   * Get changes without embeddings
   */
  getChangesWithoutEmbeddings(workspaceId: string, limit: number = 100): ChangeRecord[] {
    if (!this.db) throw new Error('Database not initialized');

    const results = this.db.exec(
      `SELECT * FROM ${TABLES.CHANGES}
       WHERE workspace_id = ? AND embedding_id IS NULL
       ORDER BY timestamp DESC
       LIMIT ?`,
      [workspaceId, limit]
    );

    if (results.length === 0) {
      return [];
    }

    return results[0].values.map((row) =>
      this.resultToChangeRecord(results[0].columns, row)
    );
  }

  /**
   * Create a new session
   */
  createSession(workspaceId: string): Session {
    if (!this.db) throw new Error('Database not initialized');

    const session: Session = {
      id: generateId(),
      workspaceId,
      startTime: Date.now(),
      isActive: true,
      totalChanges: 0,
      filesModified: [],
    };

    this.db.run(
      `INSERT INTO ${TABLES.SESSIONS} (
        id, workspace_id, start_time, is_active, total_changes, files_modified
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [session.id, session.workspaceId, session.startTime, 1, 0, JSON.stringify([])]
    );

    this.markDirty();
    return session;
  }

  /**
   * End a session
   */
  endSession(sessionId: string, summary?: string): void {
    if (!this.db) throw new Error('Database not initialized');

    this.db.run(
      `UPDATE ${TABLES.SESSIONS}
       SET end_time = ?, is_active = 0, summary = ?
       WHERE id = ?`,
      [Date.now(), summary || null, sessionId]
    );
    this.markDirty();
  }

  /**
   * Get active session for workspace
   */
  getActiveSession(workspaceId: string): Session | null {
    if (!this.db) throw new Error('Database not initialized');

    const results = this.db.exec(
      `SELECT * FROM ${TABLES.SESSIONS}
       WHERE workspace_id = ? AND is_active = 1
       ORDER BY start_time DESC
       LIMIT 1`,
      [workspaceId]
    );

    if (results.length === 0 || results[0].values.length === 0) {
      return null;
    }

    return this.resultToSession(results[0].columns, results[0].values[0]);
  }

  /**
   * Update session stats
   */
  updateSessionStats(sessionId: string, totalChanges: number, filesModified: string[]): void {
    if (!this.db) throw new Error('Database not initialized');

    this.db.run(
      `UPDATE ${TABLES.SESSIONS}
       SET total_changes = ?, files_modified = ?
       WHERE id = ?`,
      [totalChanges, JSON.stringify(filesModified), sessionId]
    );
    this.markDirty();
  }

  /**
   * Get sessions for workspace
   */
  getSessions(workspaceId: string, limit: number = 50): Session[] {
    if (!this.db) throw new Error('Database not initialized');

    const results = this.db.exec(
      `SELECT * FROM ${TABLES.SESSIONS}
       WHERE workspace_id = ?
       ORDER BY start_time DESC
       LIMIT ?`,
      [workspaceId, limit]
    );

    if (results.length === 0) {
      return [];
    }

    return results[0].values.map((row: SqlRow) =>
      this.resultToSession(results[0].columns, row)
    );
  }

  /**
   * Get history statistics, served from a short-lived cache.
   *
   * The stats query does several full-table aggregations and is called on every
   * webview refresh, so we memoize the result for a minute (and bust the cache
   * on any write via markDirty()).
   */
  getStats(workspaceId: string): HistoryStats {
    const cached = this.statsCache.get(workspaceId);
    if (cached && Date.now() - cached.computedAt < STATS_CACHE_TTL_MS) {
      return cached.stats;
    }

    const stats = this.computeStats(workspaceId);
    this.statsCache.set(workspaceId, { computedAt: Date.now(), stats });
    return stats;
  }

  /**
   * Compute history statistics (uncached).
   */
  private computeStats(workspaceId: string): HistoryStats {
    if (!this.db) throw new Error('Database not initialized');

    // Total counts
    const countResults = this.db.exec(
      `SELECT 
        COUNT(*) as totalChanges,
        COUNT(DISTINCT file_path) as totalFiles,
        SUM(lines_added) as totalLinesAdded,
        SUM(lines_deleted) as totalLinesDeleted,
        MIN(timestamp) as oldestChange,
        MAX(timestamp) as newestChange
      FROM ${TABLES.CHANGES}
      WHERE workspace_id = ?`,
      [workspaceId]
    );

    const counts = countResults.length > 0 && countResults[0].values.length > 0
      ? {
          totalChanges: countResults[0].values[0][0] as number || 0,
          totalFiles: countResults[0].values[0][1] as number || 0,
          totalLinesAdded: countResults[0].values[0][2] as number || 0,
          totalLinesDeleted: countResults[0].values[0][3] as number || 0,
          oldestChange: countResults[0].values[0][4] as number || 0,
          newestChange: countResults[0].values[0][5] as number || 0,
        }
      : { totalChanges: 0, totalFiles: 0, totalLinesAdded: 0, totalLinesDeleted: 0, oldestChange: 0, newestChange: 0 };

    // Session count
    const sessionResults = this.db.exec(
      `SELECT COUNT(*) as count FROM ${TABLES.SESSIONS} WHERE workspace_id = ?`,
      [workspaceId]
    );
    const sessionCount = sessionResults.length > 0 && sessionResults[0].values.length > 0
      ? sessionResults[0].values[0][0] as number
      : 0;

    // Top languages
    const langResults = this.db.exec(
      `SELECT language, COUNT(*) as count
       FROM ${TABLES.CHANGES}
       WHERE workspace_id = ?
       GROUP BY language
       ORDER BY count DESC
       LIMIT 10`,
      [workspaceId]
    );
    const topLanguages = langResults.length > 0
      ? langResults[0].values.map((row: SqlRow) => ({
          language: row[0] as string,
          count: row[1] as number,
        }))
      : [];

    // Top files
    const fileResults = this.db.exec(
      `SELECT file_path as filePath, COUNT(*) as count
       FROM ${TABLES.CHANGES}
       WHERE workspace_id = ?
       GROUP BY file_path
       ORDER BY count DESC
       LIMIT 10`,
      [workspaceId]
    );
    const topFiles = fileResults.length > 0
      ? fileResults[0].values.map((row: SqlRow) => ({
          filePath: row[0] as string,
          count: row[1] as number,
        }))
      : [];

    // Changes by day (last 30 days)
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const dayResults = this.db.exec(
      `SELECT 
        date(timestamp / 1000, 'unixepoch') as date,
        COUNT(*) as count
       FROM ${TABLES.CHANGES}
       WHERE workspace_id = ? AND timestamp >= ?
       GROUP BY date
       ORDER BY date DESC`,
      [workspaceId, thirtyDaysAgo]
    );
    const changesByDay = dayResults.length > 0
      ? dayResults[0].values.map((row: SqlRow) => ({
          date: row[0] as string,
          count: row[1] as number,
        }))
      : [];

    // Storage size
    let storageMB = 0;
    if (fs.existsSync(this.dbPath)) {
      const stats = fs.statSync(this.dbPath);
      storageMB = stats.size / (1024 * 1024);
    }

    return {
      totalChanges: counts.totalChanges,
      totalFiles: counts.totalFiles,
      totalSessions: sessionCount,
      totalLinesChanged: counts.totalLinesAdded + counts.totalLinesDeleted,
      oldestChange: counts.oldestChange,
      newestChange: counts.newestChange,
      topLanguages,
      topFiles,
      changesByDay,
      storageUsedMB: Math.round(storageMB * 100) / 100,
    };
  }

  /**
   * Delete old changes (retention policy)
   */
  deleteOldChanges(workspaceId: string, maxAgeDays: number): number {
    if (!this.db) throw new Error('Database not initialized');

    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;

    this.db.run(
      `DELETE FROM ${TABLES.CHANGES}
       WHERE workspace_id = ? AND timestamp < ?`,
      [workspaceId, cutoff]
    );

    this.markDirty();
    return this.db.getRowsModified();
  }

  /**
   * Get the IDs of changes that are older than the retention window. Used to
   * cascade deletes into the vector store before pruning the metadata rows.
   */
  getExpiredChangeIds(workspaceId: string, maxAgeDays: number): string[] {
    if (!this.db) throw new Error('Database not initialized');

    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const results = this.db.exec(
      `SELECT id FROM ${TABLES.CHANGES} WHERE workspace_id = ? AND timestamp < ?`,
      [workspaceId, cutoff]
    );

    if (results.length === 0) {
      return [];
    }
    return results[0].values.map(row => row[0] as string);
  }

  /**
   * Get the cutoff timestamp for a retention window (helper for vector pruning).
   */
  getRetentionCutoff(maxAgeDays: number): number {
    return Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  }

  // ---------------------------------------------------------------------------
  // Bookmarks (pinned changes)
  // ---------------------------------------------------------------------------

  /** Pin a change with an optional human label. */
  addBookmark(workspaceId: string, changeId: string, label?: string): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run(
      `INSERT OR REPLACE INTO bookmarks (change_id, workspace_id, label, created_at)
       VALUES (?, ?, ?, ?)`,
      [changeId, workspaceId, label ?? null, Date.now()]
    );
    this.markDirty();
  }

  /** Remove a pinned change. */
  removeBookmark(changeId: string): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run(`DELETE FROM bookmarks WHERE change_id = ?`, [changeId]);
    this.markDirty();
  }

  /** Whether a change is currently pinned. */
  isBookmarked(changeId: string): boolean {
    if (!this.db) throw new Error('Database not initialized');
    const results = this.db.exec(`SELECT 1 FROM bookmarks WHERE change_id = ? LIMIT 1`, [changeId]);
    return results.length > 0 && results[0].values.length > 0;
  }

  /** List pinned changes (most recent first). */
  getBookmarks(workspaceId: string, limit: number = 100): ChangeRecord[] {
    if (!this.db) throw new Error('Database not initialized');
    const results = this.db.exec(
      `SELECT c.* FROM ${TABLES.CHANGES} c
       INNER JOIN bookmarks b ON b.change_id = c.id
       WHERE c.workspace_id = ?
       ORDER BY b.created_at DESC
       LIMIT ?`,
      [workspaceId, limit]
    );
    if (results.length === 0) {
      return [];
    }
    return results[0].values.map(row => this.resultToChangeRecord(results[0].columns, row));
  }

  /**
   * Clear all history for workspace
   */
  clearHistory(workspaceId: string): void {
    if (!this.db) throw new Error('Database not initialized');

    this.db.run(`DELETE FROM ${TABLES.CHANGES} WHERE workspace_id = ?`, [workspaceId]);
    this.db.run(`DELETE FROM ${TABLES.SESSIONS} WHERE workspace_id = ?`, [workspaceId]);
    this.markDirty();
  }

  /**
   * Vacuum database to reclaim space
   */
  vacuum(): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run('VACUUM');
    this.markDirty();
  }

  /**
   * Close database connection
   */
  close(): void {
    if (this.saveTimer) {
      clearInterval(this.saveTimer);
      this.saveTimer = null;
    }

    if (this.db) {
      // Final save
      this.saveToFile();
      this.db.close();
      this.db = null;
      logger.info('Database connection closed');
    }
  }

  /**
   * Convert sql.js result to ChangeRecord
   */
  private resultToChangeRecord(columns: string[], values: unknown[]): ChangeRecord {
    const row: Record<string, unknown> = {};
    columns.forEach((col, i) => {
      row[col] = values[i];
    });

    // Reconstruct the diff: prefer the plain-text column, otherwise gunzip the
    // compressed blob written for large diffs.
    let diff = (row.diff as string) || '';
    const compressed = row.diff_compressed as Uint8Array | null | undefined;
    if (!diff && compressed) {
      try {
        diff = zlib.gunzipSync(Buffer.from(compressed)).toString('utf-8');
      } catch (error) {
        logger.warn(`Failed to decompress diff for change ${row.id}`);
      }
    }

    return {
      id: row.id as string,
      timestamp: row.timestamp as number,
      workspaceId: row.workspace_id as string,
      sessionId: row.session_id as string,
      filePath: row.file_path as string,
      absolutePath: row.absolute_path as string,
      language: row.language as string,
      fileExtension: row.file_extension as string,
      eventType: row.event_type as ChangeRecord['eventType'],
      diff,
      diffCompressed: compressed ? Buffer.from(compressed) : undefined,
      linesAdded: row.lines_added as number,
      linesDeleted: row.lines_deleted as number,
      totalLines: row.total_lines as number,
      contentBefore: row.content_before as string | undefined,
      contentAfter: row.content_after as string | undefined,
      contextLines: JSON.parse((row.context_lines as string) || '[]'),
      symbols: JSON.parse((row.symbols as string) || '[]'),
      imports: JSON.parse((row.imports as string) || '[]'),
      activeFunction: row.active_function as string | undefined,
      activeClass: row.active_class as string | undefined,
      gitBranch: row.git_branch as string | undefined,
      gitCommit: row.git_commit as string | undefined,
      gitAuthor: row.git_author as string | undefined,
      embeddingId: row.embedding_id as string | undefined,
      summary: row.summary as string | undefined,
      searchableText: row.searchable_text as string,
      metadata: JSON.parse(row.metadata as string),
    };
  }

  /**
   * Convert sql.js result to Session
   */
  private resultToSession(columns: string[], values: unknown[]): Session {
    const row: Record<string, unknown> = {};
    columns.forEach((col, i) => {
      row[col] = values[i];
    });

    return {
      id: row.id as string,
      workspaceId: row.workspace_id as string,
      startTime: row.start_time as number,
      endTime: row.end_time as number | undefined,
      isActive: (row.is_active as number) === 1,
      totalChanges: row.total_changes as number,
      filesModified: JSON.parse((row.files_modified as string) || '[]'),
      summary: row.summary as string | undefined,
    };
  }
}
