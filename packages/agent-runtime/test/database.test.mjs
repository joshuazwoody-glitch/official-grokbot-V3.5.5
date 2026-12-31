import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSqliteDatabase, migrationChecksum } from '../src/sqlite-database.mjs';

const migrations = [{
  id: '001_create_test_records',
  checksum: migrationChecksum('create test records table v1'),
  up(db) { db.exec('CREATE TABLE records (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT'); }
}];

test('opens SQLite with secure local permissions and closes cleanly', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-'));
  const filename = path.join(dir, 'nested', 'control.sqlite');
  const db = await createSqliteDatabase({ filename });
  t.after(async () => { await db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  assert.equal(db.isOpen, true);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal((await fs.stat(filename)).isFile(), true);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.dirname(filename))).mode & 0o777, 0o700);
  }
  await db.close();
  assert.equal(db.isOpen, false);
  assert.throws(() => db.prepare('SELECT 1'), { code: 'DATABASE_CLOSED' });
});

test('applies migrations once and safely reruns the migration set', async (t) => {
  const db = await createSqliteDatabase({ filename: ':memory:' }); t.after(() => db.close());
  assert.equal(db.migrate(migrations).length, 1);
  assert.equal(db.migrate(migrations).length, 1);
  db.prepare('INSERT INTO records (id, value) VALUES (?, ?)').run('a', 'persisted');
  assert.equal(db.prepare('SELECT value FROM records WHERE id = ?').get('a').value, 'persisted');
});

test('rejects changed and duplicate migrations', async (t) => {
  const db = await createSqliteDatabase({ filename: ':memory:' }); t.after(() => db.close());
  db.migrate(migrations);
  assert.throws(() => db.migrate([{ ...migrations[0], checksum: migrationChecksum('changed') }]), { code: 'MIGRATION_CHECKSUM_MISMATCH' });
  assert.throws(() => db.migrate([migrations[0], migrations[0]]), { code: 'DUPLICATE_MIGRATION' });
});

test('rolls back failed migrations and leaves them retryable', async (t) => {
  const db = await createSqliteDatabase({ filename: ':memory:' }); t.after(() => db.close());
  const broken = { id: '002_broken_migration', checksum: migrationChecksum('broken'), up(database) {
    database.exec('CREATE TABLE should_rollback (id TEXT)'); throw new Error('intentional migration failure');
  } };
  assert.throws(() => db.migrate([broken]), /intentional migration failure/);
  assert.throws(() => db.prepare('SELECT * FROM should_rollback'), /no such table/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM _grokbot_schema_migrations').get().count, 0);
  db.migrate(migrations);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM _grokbot_schema_migrations').get().count, 1);
});

test('uses transactions with rollback and rejects async callbacks', async (t) => {
  const db = await createSqliteDatabase({ filename: ':memory:' }); t.after(() => db.close());
  db.migrate(migrations);
  assert.throws(() => db.transaction((database) => {
    database.prepare('INSERT INTO records (id, value) VALUES (?, ?)').run('rollback', 'no'); throw new Error('abort');
  }), /abort/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM records').get().count, 0);
  let asyncCallbackExecuted = false;
  const asyncCallback = async () => { asyncCallbackExecuted = true; };
  assert.throws(() => db.transaction(asyncCallback), { code: 'ASYNC_TRANSACTION' });
  assert.equal(asyncCallbackExecuted, false, 'async transaction callback must be rejected before invocation');
  assert.throws(() => db.transaction(() => {}, 'UNSAFE'), /Unsupported SQLite transaction mode/);
});

test('rejects async migration callbacks before invocation', async (t) => {
  const db = await createSqliteDatabase({ filename: ':memory:' });
  t.after(() => db.close());
  let executed = false;
  const asyncMigration = {
    id: '003_async_migration',
    checksum: migrationChecksum('async migration must not execute'),
    async up(database) {
      executed = true;
      database.exec('CREATE TABLE async_migration_side_effect (id TEXT)');
    }
  };
  assert.throws(() => db.migrate([asyncMigration]), { code: 'ASYNC_MIGRATION' });
  assert.equal(executed, false, 'async migration must be rejected before its body executes');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM _grokbot_schema_migrations').get().count, 0);
  assert.throws(() => db.prepare('SELECT * FROM async_migration_side_effect'), /no such table/);
});

test('rolls back a synchronous migration that unexpectedly returns a thenable', async (t) => {
  const db = await createSqliteDatabase({ filename: ':memory:' });
  t.after(() => db.close());
  const migration = {
    id: '004_thenable_migration',
    checksum: migrationChecksum('thenable migration'),
    up(database) {
      database.exec('CREATE TABLE thenable_migration_side_effect (id TEXT)');
      return Promise.resolve();
    }
  };
  assert.throws(() => db.migrate([migration]), { code: 'ASYNC_MIGRATION' });
  assert.throws(() => db.prepare('SELECT * FROM thenable_migration_side_effect'), /no such table/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM _grokbot_schema_migrations').get().count, 0);
});
