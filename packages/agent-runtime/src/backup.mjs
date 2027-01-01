import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const MANIFEST = 'manifest.json';
const FORMAT = 'grokbot-backup';
const VERSION = 1;

export class BackupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

async function resolvePhysicalDirectory(candidate) {
  let current = path.resolve(candidate);
  const missing = [];
  for (;;) {
    try {
      const canonical = await realpath(current);
      const info = await stat(canonical);
      if (!info.isDirectory()) {
        throw new BackupError('BACKUP_PATH_INVALID', 'Backup path parents must resolve to directories');
      }
      return path.resolve(canonical, ...missing.reverse());
    } catch (error) {
      if (error instanceof BackupError) throw error;
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        throw new BackupError('BACKUP_PATH_INVALID', 'Cannot resolve backup path parent: ' + String(error?.message ?? error).slice(0, 200));
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new BackupError('BACKUP_PATH_INVALID', 'Cannot resolve a physical backup path');
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function resolvePhysicalTarget(candidate) {
  const absolute = path.resolve(candidate);
  const parent = await resolvePhysicalDirectory(path.dirname(absolute));
  return path.join(parent, path.basename(absolute));
}

function normalizeManifestPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0') ||
      value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new BackupError('BACKUP_INVALID_MANIFEST', 'Backup manifest contains an invalid relative file path');
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new BackupError('BACKUP_INVALID_MANIFEST', 'Backup manifest contains path traversal');
  }
  return parts;
}

async function assertRealDirectory(directory, code) {
  let entry;
  try { entry = await lstat(directory); }
  catch (error) { throw new BackupError(code, String(error?.message ?? error).slice(0, 300)); }
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw new BackupError(code, 'Backup paths must be real directories, not symbolic links');
  }
  return entry;
}

async function listFiles(root, relativeRoot = '') {
  const rootStat = await assertRealDirectory(root, 'BACKUP_SOURCE_UNSAFE');
  void rootStat;
  const files = [];
  async function visit(directory, prefix) {
    const names = (await readdir(directory)).sort();
    for (const name of names) {
      const source = path.join(directory, name);
      const relativeName = prefix ? prefix + '/' + name : name;
      const entry = await lstat(source);
      if (entry.isSymbolicLink()) {
        throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source contains a symbolic link: ' + relativeName);
      }
      if (entry.isDirectory()) {
        await visit(source, relativeName);
      } else if (entry.isFile()) {
        files.push({ source, path: relativeName, size: entry.size, mode: entry.mode & 0o777 });
      } else {
        throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source contains a non-regular file: ' + relativeName);
      }
    }
  }
  await visit(root, relativeRoot);
  return files;
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && (left.ino === 0 || right.ino === 0 || left.ino === right.ino);
}

async function copyRegularFile(source, destination, expected, relativeName) {
  let input;
  let output;
  let createdDestination = false;
  let complete = false;
  try {
    const before = await lstat(source);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1 ||
        expected.nlink > 1 || !sameFileIdentity(before, expected)) {
      throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source file is unsafe, hard-linked, or changed before secure open: ' + relativeName);
    }
    input = await open(source, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await input.stat();
    const afterOpen = await lstat(source);
    if (!opened.isFile() || opened.nlink > 1 || afterOpen.isSymbolicLink() ||
        !afterOpen.isFile() || afterOpen.nlink > 1 ||
        !sameFileIdentity(before, opened) || !sameFileIdentity(opened, afterOpen)) {
      throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source file changed during secure open: ' + relativeName);
    }
    output = await open(destination,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600);
    createdDestination = true;
    const buffer = Buffer.alloc(1024 * 1024);
    let copied = 0;
    while (true) {
      const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, null);
        if (!bytesWritten) throw new Error('Backup file copy stopped before all bytes were written');
        offset += bytesWritten;
      }
      copied += bytesRead;
    }
    const afterRead = await lstat(source);
    if (afterRead.isSymbolicLink() || !afterRead.isFile() || afterRead.nlink > 1 ||
        !sameFileIdentity(opened, afterRead) || copied !== opened.size || afterRead.size !== opened.size) {
      throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source file changed while being copied: ' + relativeName);
    }
    await output.sync();
    if (process.platform !== 'win32') await output.chmod(expected.mode & 0o777);
    complete = true;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('BACKUP_COPY_FAILED', 'Could not securely copy ' + relativeName + ': ' + String(error?.message ?? error).slice(0, 300));
  } finally {
    await input?.close().catch(() => {});
    await output?.close().catch(() => {});
    if (createdDestination && !complete) await rm(destination, { force: true }).catch(() => {});
  }
}

async function copyTree(source, destination) {
  const sourceBefore = await assertRealDirectory(source, 'BACKUP_SOURCE_UNSAFE');
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const entries = (await readdir(source)).sort();
  for (const name of entries) {
    const from = path.join(source, name);
    const to = path.join(destination, name);
    const entry = await lstat(from);
    if (entry.isSymbolicLink()) {
      throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source contains a symbolic link: ' + name);
    }
    if (entry.isDirectory()) {
      await copyTree(from, to);
      if (process.platform !== 'win32') await chmod(to, entry.mode & 0o777);
    } else if (entry.isFile()) {
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await copyRegularFile(from, to, entry, name);
    } else {
      throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source contains a non-regular file: ' + name);
    }
  }
  const sourceAfter = await lstat(source);
  if (sourceAfter.isSymbolicLink() || !sourceAfter.isDirectory() ||
      !sameFileIdentity(sourceBefore, sourceAfter)) {
    throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup source directory changed while being copied');
  }
}

async function sha256File(filename) {
  const before = await lstat(filename);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1) {
    throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup files must be regular, single-link files');
  }
  let handle;
  try {
    handle = await open(filename, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    const after = await lstat(filename);
    if (!opened.isFile() || opened.nlink > 1 || !after.isFile() ||
        after.isSymbolicLink() || after.nlink > 1 ||
        opened.dev !== after.dev ||
        (opened.ino !== 0 && after.ino !== 0 && opened.ino !== after.ino) ||
        before.dev !== after.dev ||
        (before.ino !== 0 && after.ino !== 0 && before.ino !== after.ino)) {
      throw new BackupError('BACKUP_SOURCE_UNSAFE', 'Backup file changed during secure open');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function collectManifestFiles(dataDirectory) {
  const files = await listFiles(dataDirectory);
  const result = [];
  for (const entry of files) {
    result.push({
      path: entry.path,
      size: entry.size,
      mode: entry.mode,
      sha256: await sha256File(entry.source)
    });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

async function checkSqliteIntegrity(dataDirectory, files) {
  const databases = files.filter((file) => /\.(?:sqlite|sqlite3|db)$/i.test(file.path));
  for (const file of databases) {
    const absolute = path.join(dataDirectory, ...normalizeManifestPath(file.path));
    let database;
    try {
      database = new DatabaseSync(absolute, { readOnly: true });
      const result = database.prepare('PRAGMA integrity_check').get();
      if (result?.integrity_check !== 'ok') {
        throw new BackupError('BACKUP_SQLITE_CORRUPT', 'SQLite integrity check failed for ' + file.path);
      }
      const foreignKeyErrors = database.prepare('PRAGMA foreign_key_check').all();
      if (foreignKeyErrors.length) {
        throw new BackupError('BACKUP_SQLITE_CORRUPT', 'SQLite foreign-key check failed for ' + file.path);
      }
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError('BACKUP_SQLITE_INVALID', 'Cannot verify SQLite database ' + file.path + ': ' + String(error?.message ?? error).slice(0, 300));
    } finally {
      try { database?.close(); } catch {}
    }
  }
  return databases.map((file) => file.path);
}

async function assertSqliteDatabasesClosed(dataDirectory, files) {
  const databases = files.filter((file) => /\.(?:sqlite|sqlite3|db)$/i.test(file.path));
  for (const database of databases) {
    const absolute = path.join(dataDirectory, ...normalizeManifestPath(database.path));
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try {
        const info = await lstat(absolute + suffix);
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new BackupError('BACKUP_DATABASE_BUSY', 'SQLite journal sidecar is not a regular file: ' + database.path + suffix);
        }
        throw new BackupError('BACKUP_DATABASE_BUSY',
          'SQLite journal sidecar exists; stop all GrokBot processes and close every database connection before backing up: ' +
          database.path + suffix);
      } catch (error) {
        if (error instanceof BackupError) throw error;
        if (error?.code !== 'ENOENT') throw new BackupError('BACKUP_DATABASE_BUSY', 'Cannot inspect SQLite journal sidecar for ' + database.path);
      }
    }
  }
}

async function checkTaskArtifactIntegrity(dataDirectory, files) {
  const fileMap = new Map(files.map((file) => [file.path, file]));
  const databases = files.filter((file) => /\.(?:sqlite|sqlite3|db)$/i.test(file.path));
  for (const file of databases) {
    const absolute = path.join(dataDirectory, ...normalizeManifestPath(file.path));
    let database;
    try {
      database = new DatabaseSync(absolute, { readOnly: true });
      const table = database.prepare("SELECT 1 AS found FROM sqlite_schema WHERE type='table' AND name='task_artifacts'").get();
      if (!table) continue;
      const rows = database.prepare('SELECT sha256, byte_length AS byteLength FROM task_artifacts GROUP BY sha256, byte_length').all();
      const parent = path.posix.dirname(file.path);
      const artifactDirectory = parent === '.' ? 'task-artifacts' : parent + '/task-artifacts';
      for (const row of rows) {
        if (typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
            !Number.isSafeInteger(row.byteLength) || row.byteLength < 0) {
          throw new BackupError('BACKUP_ARTIFACT_METADATA_INVALID', 'SQLite contains invalid task-artifact metadata');
        }
        const relativePath = artifactDirectory + '/' + row.sha256 + '.blob';
        const artifact = fileMap.get(relativePath);
        if (!artifact) {
          throw new BackupError('BACKUP_ARTIFACT_MISSING', 'Backup is missing a task artifact referenced by SQLite: ' + relativePath);
        }
        if (artifact.size !== row.byteLength || artifact.sha256 !== row.sha256) {
          throw new BackupError('BACKUP_ARTIFACT_INTEGRITY_ERROR', 'Task artifact size or digest does not match SQLite metadata: ' + relativePath);
        }
      }
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError('BACKUP_ARTIFACT_VERIFY_FAILED', 'Could not verify SQLite task artifacts for ' + file.path + ': ' + String(error?.message ?? error).slice(0, 300));
    } finally {
      try { database?.close(); } catch {}
    }
  }
}

async function readManifest(backupDirectory) {
  await assertRealDirectory(backupDirectory, 'BACKUP_NOT_FOUND');
  const manifestPath = path.join(backupDirectory, MANIFEST);
  let handle;
  try {
    handle = await open(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const entry = await handle.stat();
    if (!entry.isFile() || entry.nlink > 1 || entry.size > 16 * 1024 * 1024) {
      throw new BackupError('BACKUP_INVALID_MANIFEST', 'Backup manifest must be a single-link regular file no larger than 16 MiB');
    }
    const after = await lstat(manifestPath);
    if (after.isSymbolicLink() || !after.isFile() ||
        after.dev !== entry.dev || (entry.ino !== 0 && after.ino !== 0 && entry.ino !== after.ino)) {
      throw new BackupError('BACKUP_INVALID_MANIFEST', 'Backup manifest path changed during open');
    }
    const value = JSON.parse(await handle.readFile('utf8'));
    if (value?.format !== FORMAT || value.version !== VERSION ||
        !Array.isArray(value.files) || !Number.isFinite(Date.parse(value.createdAt))) {
      throw new BackupError('BACKUP_INVALID_MANIFEST', 'Backup manifest format or metadata is invalid');
    }
    const seen = new Set();
    for (const file of value.files) {
      normalizeManifestPath(file?.path);
      if (seen.has(file.path) || !Number.isInteger(file.size) || file.size < 0 ||
          !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777 ||
          typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
        throw new BackupError('BACKUP_INVALID_MANIFEST', 'Backup manifest contains an invalid or duplicate file record');
      }
      seen.add(file.path);
    }
    return value;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    if (error?.code === 'ENOENT') throw new BackupError('BACKUP_MANIFEST_MISSING', 'Backup manifest is missing; this may be an interrupted backup');
    if (error?.code === 'ELOOP') throw new BackupError('BACKUP_INVALID_MANIFEST', 'Backup manifest must not be a symbolic link');
    throw new BackupError('BACKUP_INVALID_MANIFEST', 'Cannot read backup manifest: ' + String(error?.message ?? error).slice(0, 300));
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function verifyBackup(backupDirectory) {
  const root = path.resolve(backupDirectory);
  const manifest = await readManifest(root);
  const dataDirectory = path.join(root, 'data');
  await assertRealDirectory(dataDirectory, 'BACKUP_DATA_MISSING');
  const actual = await collectManifestFiles(dataDirectory);
  const expected = [...manifest.files].sort((a, b) => a.path.localeCompare(b.path));
  if (actual.length !== expected.length) {
    throw new BackupError('BACKUP_FILE_SET_MISMATCH', 'Backup contains missing or unexpected data files');
  }
  for (let index = 0; index < expected.length; index++) {
    const wanted = expected[index], found = actual[index];
    if (wanted.path !== found.path || wanted.size !== found.size ||
        wanted.mode !== found.mode || wanted.sha256 !== found.sha256) {
      throw new BackupError('BACKUP_INTEGRITY_ERROR', 'Backup file failed its size or SHA-256 integrity check: ' + wanted.path);
    }
  }
  const sqliteDatabases = await checkSqliteIntegrity(dataDirectory, expected);
  await checkTaskArtifactIntegrity(dataDirectory, expected);
  return {
    ok: true, format: FORMAT, version: VERSION,
    createdAt: manifest.createdAt, fileCount: expected.length,
    bytes: expected.reduce((sum, file) => sum + file.size, 0),
    sqliteDatabases
  };
}

async function publishManifest(stagingDirectory, manifest) {
  const target = path.join(stagingDirectory, MANIFEST);
  const handle = await open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    await handle.writeFile(JSON.stringify(manifest, null, 2), 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
}

export async function backupDirectory(sourceDirectory, backupDirectory) {
  const sourceInput = path.resolve(sourceDirectory);
  await assertRealDirectory(sourceInput, 'BACKUP_SOURCE_UNSAFE');
  const source = await realpath(sourceInput);
  let destination = await resolvePhysicalTarget(path.resolve(backupDirectory));
  if (inside(source, destination)) {
    throw new BackupError('BACKUP_DESTINATION_INVALID', 'Backup destination must be outside the physical source data directory');
  }
  try {
    await lstat(destination);
    throw new BackupError('BACKUP_DESTINATION_EXISTS', 'Backup destination already exists');
  } catch (error) {
    if (error instanceof BackupError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  const sourceFiles = await listFiles(source);
  await assertSqliteDatabasesClosed(source, sourceFiles);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  destination = path.join(await realpath(path.dirname(destination)), path.basename(destination));
  if (inside(source, destination)) {
    throw new BackupError('BACKUP_DESTINATION_INVALID', 'Backup destination resolves inside the physical source data directory');
  }
  try {
    await lstat(destination);
    throw new BackupError('BACKUP_DESTINATION_EXISTS', 'Backup destination already exists');
  } catch (error) {
    if (error instanceof BackupError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  const staging = destination + '.partial-' + randomUUID();
  try {
    await mkdir(staging, { mode: 0o700 });
    const dataDirectory = path.join(staging, 'data');
    await copyTree(source, dataDirectory);
    const provisionalFiles = await collectManifestFiles(dataDirectory);
    const sqliteDatabases = await checkSqliteIntegrity(dataDirectory, provisionalFiles);
    const files = await collectManifestFiles(dataDirectory);
    const manifest = {
      format: FORMAT, version: VERSION,
      createdAt: new Date().toISOString(),
      sourceLabel: path.basename(source),
      sqliteDatabases,
      files
    };
    await publishManifest(staging, manifest);
    await verifyBackup(staging);
    await rename(staging, destination);
    return {
      ok: true, backupDirectory: destination, fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.size, 0), sqliteDatabases
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function recoverIncompleteBackups(parentDirectory) {
  const parent = path.resolve(parentDirectory);
  await assertRealDirectory(parent, 'BACKUP_PARENT_UNSAFE');
  const recovered = [];
  const incomplete = [];
  for (const name of (await readdir(parent)).sort()) {
    const match = name.match(/^(.*)\.partial-([0-9a-f-]{36})$/i);
    if (!match) continue;
    const partial = path.join(parent, name);
    const destination = path.join(parent, match[1]);
    try {
      await verifyBackup(partial);
      try {
        await lstat(destination);
        incomplete.push({ path: partial, status: 'complete-destination-exists' });
        continue;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      await rename(partial, destination);
      recovered.push({ backupDirectory: destination, status: 'recovered' });
    } catch (error) {
      incomplete.push({
        path: partial,
        status: 'incomplete',
        reason: error?.code ?? 'BACKUP_VERIFY_FAILED'
      });
    }
  }
  return { recovered, incomplete };
}

export async function restoreBackup(backupDirectory, targetDirectory) {
  const backupInput = path.resolve(backupDirectory);
  const verified = await verifyBackup(backupInput);
  const backup = await realpath(backupInput);
  let target = await resolvePhysicalTarget(path.resolve(targetDirectory));
  if (inside(backup, target)) {
    throw new BackupError('RESTORE_TARGET_INVALID', 'Restore target must be outside the physical backup directory');
  }
  try {
    await lstat(target);
    throw new BackupError('RESTORE_TARGET_EXISTS', 'Restore target must not exist; restore into a clean installation directory');
  } catch (error) {
    if (error instanceof BackupError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  target = path.join(await realpath(path.dirname(target)), path.basename(target));
  if (inside(backup, target)) {
    throw new BackupError('RESTORE_TARGET_INVALID', 'Restore target resolves inside the physical backup directory');
  }
  try {
    await lstat(target);
    throw new BackupError('RESTORE_TARGET_EXISTS', 'Restore target must not exist; restore into a clean installation directory');
  } catch (error) {
    if (error instanceof BackupError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  const staging = target + '.restore-' + randomUUID();
  try {
    await copyTree(path.join(backup, 'data'), staging);
    const restoredFiles = await collectManifestFiles(staging);
    const manifest = await readManifest(backup);
    if (restoredFiles.length !== manifest.files.length) throw new BackupError('RESTORE_INTEGRITY_ERROR', 'Restored file count does not match backup manifest');
    for (let index = 0; index < manifest.files.length; index++) {
      if (restoredFiles[index].path !== manifest.files[index].path ||
          restoredFiles[index].size !== manifest.files[index].size ||
          restoredFiles[index].mode !== manifest.files[index].mode ||
          restoredFiles[index].sha256 !== manifest.files[index].sha256) {
        throw new BackupError('RESTORE_INTEGRITY_ERROR', 'Restored file failed integrity verification: ' + manifest.files[index].path);
      }
    }
    const sqliteDatabases = await checkSqliteIntegrity(staging, manifest.files);
    await checkTaskArtifactIntegrity(staging, restoredFiles);
    await rename(staging, target);
    return { ok: true, targetDirectory: target, restoredFiles: verified.fileCount, sqliteDatabases };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
