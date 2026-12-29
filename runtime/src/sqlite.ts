import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';

const normalizeRow = <T>(row: Record<string, unknown>): T => Object.assign({}, row) as T;
const WRITE_OR_RETURNING = /^\s*(?:with\b[\s\S]*?\)\s*)?(?:insert|update|delete|replace)\b|\breturning\b/i;

// All SQL inside a batch runs synchronously before yielding to any other
// request. The transaction and SQLite constraints cover CAS and HOTP issuance.
export class SqliteStatement {
  constructor(readonly owner: SqliteDatabase, readonly sql: string, readonly values: SQLInputValue[] = []) {}
  bind(...values: unknown[]) {
    const inputs = values.map(value => {
      if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
      if (typeof value === 'boolean') return value ? 1 : 0;
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      throw new TypeError('Unsupported SQL binding');
    });
    return new SqliteStatement(this.owner, this.sql, inputs);
  }
  execute() {
    const start = performance.now(), statement = this.owner.handle.prepare(this.sql);
    const hasColumns = statement.columns().length > 0;
    let results: Record<string, unknown>[] = [];
    let changes = 0, lastRowId = 0;
    if (!hasColumns) {
      const result = statement.run(...this.values);
      changes = Number(result.changes);
      lastRowId = Number(result.lastInsertRowid);
    } else {
      const before = this.owner.totalChanges();
      results = statement.all(...this.values).map(row => normalizeRow(row as Record<string, unknown>));
      const modified = this.owner.totalChanges() - before;
      if (modified > 0) {
        changes = this.owner.changes() || modified;
        if (/\binsert\b/i.test(this.sql)) lastRowId = this.owner.lastInsertRowId();
      }
    }
    const owner = this.owner;
    return {
      success: true,
      results,
      meta: {
        changes,
        last_row_id: lastRowId,
        duration: performance.now() - start,
        rows_read: results.length,
        rows_written: changes,
        changed_db: changes > 0,
        // Lazy getter avoids a synchronous statSync syscall on every query.
        get size_after() { return owner.fileSize(); }
      }
    };
  }
  async all<T = Record<string, unknown>>() { return this.execute() as { success: boolean; results: T[]; meta: ReturnType<SqliteStatement['execute']>['meta'] }; }
  async run() { return this.execute(); }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    // Multi-row RETURNING writes must finish executing rather than stopping
    // after the first step() in StatementSync.get().
    const row = WRITE_OR_RETURNING.test(this.sql)
      ? this.execute().results[0]
      : (this.owner.handle.prepare(this.sql).get(...this.values) as Record<string, unknown> | undefined);
    if (!row) return null;
    if (column) { if (!Object.hasOwn(row, column)) throw new Error('SQL column missing'); return row[column] as T; }
    return normalizeRow<T>(row);
  }
}
export class SqliteDatabase {
  readonly handle: DatabaseSync;
  private readonly totalChangesStmt: StatementSync;
  private readonly changesStmt: StatementSync;
  private readonly lastInsertStmt: StatementSync;
  constructor(readonly path: string) {
    this.handle = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.handle.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    this.totalChangesStmt = this.handle.prepare('SELECT total_changes() AS count');
    this.changesStmt = this.handle.prepare('SELECT changes() AS count');
    this.lastInsertStmt = this.handle.prepare('SELECT last_insert_rowid() AS id');
  }
  totalChanges() { return Number(this.totalChangesStmt.get()!.count); }
  changes() { return Number(this.changesStmt.get()!.count); }
  lastInsertRowId() { return Number(this.lastInsertStmt.get()!.id); }
  fileSize(): number {
    if (this.path === ':memory:') return 0;
    let total = 0;
    for (const suffix of ['', '-wal']) {
      try { total += statSync(this.path + suffix).size; } catch { /* Missing WAL is normal. */ }
    }
    return total;
  }
  prepare(sql: string) { return new SqliteStatement(this, sql); }
  async batch(statements: SqliteStatement[]) {
    if (!statements.length) throw new Error('Batch cannot be empty');
    this.handle.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(statement => { if (statement.owner !== this) throw new Error('Foreign database statement'); return statement.execute(); });
      this.handle.exec('COMMIT'); return results;
    } catch (error) { try { this.handle.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back on SQLITE_FULL/IOERR. */ } throw error; }
  }
  migrate(directory: string) {
    this.handle.exec('CREATE TABLE IF NOT EXISTS vv_runtime_migrations(name TEXT PRIMARY KEY,sha256 TEXT NOT NULL,applied_at INTEGER NOT NULL)');
    const files = readdirSync(directory).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    if (!files.length) throw new Error('No migrations');
    const applied = this.handle.prepare('SELECT name,sha256 FROM vv_runtime_migrations').all();
    if (applied.some(row => !files.includes(String(row.name)))) throw new Error('Applied migration missing');
    for (const name of files) {
      const sql = readFileSync(join(directory, name), 'utf8'), digest = createHash('sha256').update(sql).digest('hex');
      const existing = applied.find(row => row.name === name);
      if (existing) { if (existing.sha256 !== digest) throw new Error('Applied migration changed'); continue; }
      this.handle.exec('BEGIN IMMEDIATE');
      try { this.handle.exec(sql); this.handle.prepare('INSERT INTO vv_runtime_migrations VALUES(?,?,?)').run(name, digest, Date.now()); this.handle.exec('COMMIT'); }
      catch (error) { try { this.handle.exec('ROLLBACK'); } catch { /* Preserve original migration error. */ } throw error; }
    }
  }
  close() {
    try { this.handle.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* Best-effort checkpoint; still close handle and release lock. */ }
    finally { this.handle.close(); }
  }
}
