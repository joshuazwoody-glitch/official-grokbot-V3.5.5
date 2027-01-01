import { createHash } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIGRATION_ID = /^[0-9]{3,6}_[a-z0-9][a-z0-9_-]{1,100}$/;
const MODES = new Set(['DEFERRED', 'IMMEDIATE', 'EXCLUSIVE']);

export class SqliteDatabaseError extends Error {
  constructor(code, message) { super(message); this.name = 'SqliteDatabaseError'; this.code = code; }
}
function assertMigration(migration) {
  if (!migration || typeof migration !== 'object' || typeof migration.id !== 'string' ||
      !MIGRATION_ID.test(migration.id) || typeof migration.up !== 'function') {
    throw new SqliteDatabaseError('INVALID_MIGRATION', 'Migration requires a sortable numeric ID and synchronous up(db) function');
  }
  if (migration.up.constructor?.name === 'AsyncFunction') {
    throw new SqliteDatabaseError('ASYNC_MIGRATION', 'SQLite migration callbacks must be synchronous and must not be async functions');
  }
  if (typeof migration.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(migration.checksum)) {
    throw new SqliteDatabaseError('INVALID_MIGRATION', 'Migration requires a SHA-256 checksum');
  }
  return migration;
}
function execWithBusyRetry(handle, sql, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try { return handle.exec(sql); }
    catch (error) {
      const busy = /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(error?.message ?? error));
      const remaining = deadline - Date.now();
      if (!busy || remaining <= 0) throw error;
      const waitMs = Math.min(25, remaining);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}
function isPromise(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

/** Synchronous local SQLite adapter. Never await inside a transaction or migration callback. */
export async function createSqliteDatabase(options = {}) {
  const filename = options.filename ?? './data/grokbot/grokbot.sqlite';
  const location = filename === ':memory:' ? filename : path.resolve(filename);
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60000) throw new TypeError('busyTimeoutMs must be an integer from 0 to 60000');
  if (location !== ':memory:') {
    await mkdir(path.dirname(location), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(location), 0o700);
  }
  let handle;
  try {
    handle = new DatabaseSync(location);
    handle.exec('PRAGMA foreign_keys = ON');
    handle.exec('PRAGMA trusted_schema = OFF');
    handle.exec('PRAGMA busy_timeout = ' + busyTimeoutMs);
    if (location !== ':memory:') {
      execWithBusyRetry(handle, 'PRAGMA journal_mode = WAL', busyTimeoutMs);
      handle.exec('PRAGMA synchronous = FULL');
      await chmod(location, 0o600);
    }
  } catch (error) {
    try { handle?.close(); } catch {}
    throw new SqliteDatabaseError('DATABASE_OPEN_FAILED', String(error?.message ?? error).slice(0, 500));
  }
  let closed = false;
  let inTransaction = false;
  function assertOpen() { if (closed) throw new SqliteDatabaseError('DATABASE_CLOSED', 'Database connection is closed'); }
  function exec(sql) {
    assertOpen();
    if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('SQL must be a non-empty string');
    return handle.exec(sql);
  }
  function prepare(sql) {
    assertOpen();
    if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('SQL must be a non-empty string');
    return handle.prepare(sql);
  }
  function transaction(work, mode = 'IMMEDIATE') {
    assertOpen();
    if (typeof work !== 'function') throw new TypeError('Transaction callback is required');
    if (!MODES.has(mode)) throw new TypeError('Unsupported SQLite transaction mode');
    if (inTransaction) throw new SqliteDatabaseError('NESTED_TRANSACTION', 'Nested transactions are not supported');
    // Reject native async functions before they can start work that outlives a rollback.
    if (work.constructor?.name === 'AsyncFunction') {
      throw new SqliteDatabaseError('ASYNC_TRANSACTION', 'SQLite transaction callbacks must be synchronous; do not await inside a transaction');
    }
    handle.exec('BEGIN ' + mode);
    inTransaction = true;
    try {
      const result = work(api);
      if (isPromise(result)) throw new SqliteDatabaseError('ASYNC_TRANSACTION', 'SQLite transaction callbacks must be synchronous; do not await inside a transaction');
      handle.exec('COMMIT');
      return result;
    } catch (error) {
      try { handle.exec('ROLLBACK'); } catch {}
      throw error;
    } finally { inTransaction = false; }
  }
  function migrate(migrations = []) {
    assertOpen();
    if (!Array.isArray(migrations)) throw new TypeError('Migrations must be an array');
    const ordered = migrations.map(assertMigration).sort((a, b) => a.id.localeCompare(b.id));
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i - 1].id === ordered[i].id) throw new SqliteDatabaseError('DUPLICATE_MIGRATION', 'Duplicate migration ID: ' + ordered[i].id);
    }
    exec(`CREATE TABLE IF NOT EXISTS _grokbot_schema_migrations (
      id TEXT PRIMARY KEY NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL
    ) STRICT`);
    transaction((db) => {
      const find = db.prepare('SELECT checksum FROM _grokbot_schema_migrations WHERE id = ?');
      const insert = db.prepare('INSERT INTO _grokbot_schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)');
      for (const migration of ordered) {
        const existing = find.get(migration.id);
        if (existing) {
          if (existing.checksum !== migration.checksum) throw new SqliteDatabaseError('MIGRATION_CHECKSUM_MISMATCH', 'Applied migration was modified: ' + migration.id);
          continue;
        }
        const result = migration.up(db);
        if (isPromise(result)) {
          throw new SqliteDatabaseError('ASYNC_MIGRATION', 'SQLite migration callbacks must return synchronously');
        }
        insert.run(migration.id, migration.checksum, new Date().toISOString());
      }
    });
    return prepare('SELECT id, checksum, applied_at AS appliedAt FROM _grokbot_schema_migrations ORDER BY id').all();
  }
  async function close() {
    if (closed) return;
    if (inTransaction) throw new SqliteDatabaseError('TRANSACTION_ACTIVE', 'Cannot close during a transaction');
    handle.close(); closed = true;
  }
  const api = { filename: location, exec, prepare, transaction, migrate, close, get isOpen() { return !closed; } };
  return api;
}
export function migrationChecksum(source) {
  if (typeof source !== 'string' || !source) throw new TypeError('Migration source must be a non-empty string');
  return createHash('sha256').update(source, 'utf8').digest('hex');
}
