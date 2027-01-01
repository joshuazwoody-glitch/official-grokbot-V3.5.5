import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  createVolumeBackupSet, verifyVolumeBackupSet, restoreDockerVolume, buildVolumeHelperArgs
} from '../src/volume-backup.mjs';

const RECORD = {
  id: '10000000-0000-4000-8000-000000000001',
  agentId: 'agent-volume-test',
  container: 'grokbot-1000000000004000-desktop',
  volume: 'grokbot-1000000000004000-home',
  image: 'grokbot-desktop:dev',
  createdAt: '2027-01-01T00:00:00.000Z'
};

function volumeInfo(record = RECORD) {
  return {
    Name: record.volume,
    Driver: 'local',
    Scope: 'local',
    Options: {},
    Labels: {
      'com.grokbot.managed': 'true',
      'com.grokbot.agent-id': record.agentId,
      'com.grokbot.desktop-id': record.id
    }
  };
}

test('volume backup set publishes a SHA-256 manifest and detects archive tampering', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-volume-backup-'));
  const backupRoot = path.join(parent, 'volume-backups');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  const archive = Buffer.from('small deterministic volume archive fixture');
  const result = await createVolumeBackupSet({
    backupRoot,
    records: [RECORD],
    image: RECORD.image,
    inspectVolume: async (record) => volumeInfo(record),
    exportVolume: async ({ destination }) => {
      await fs.writeFile(destination, archive, { mode: 0o600 });
      return {
        bytes: archive.length,
        sha256: createHash('sha256').update(archive).digest('hex')
      };
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.volumes.length, 1);
  const verified = await verifyVolumeBackupSet(backupRoot, result.backupId);
  assert.equal(verified.ok, true);
  assert.equal(verified.volumes[0].agentId, RECORD.agentId);
  assert.equal(verified.volumes[0].volumeMetadata.driver, 'local');

  await fs.writeFile(path.join(verified.root, 'volumes', '000.tar.gz'), Buffer.from('tampered'));
  await assert.rejects(
    () => verifyVolumeBackupSet(backupRoot, result.backupId),
    { code: 'VOLUME_BACKUP_INTEGRITY_ERROR' }
  );
});

test('volume backup rejects non-manager volumes and incompatible driver options', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-volume-incompatible-'));
  const backupRoot = path.join(parent, 'volume-backups');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  await assert.rejects(() => createVolumeBackupSet({
    backupRoot,
    records: [RECORD],
    image: RECORD.image,
    inspectVolume: async () => ({ ...volumeInfo(), Driver: 'third-party' }),
    exportVolume: async () => { throw new Error('must not export incompatible volume'); }
  }), { code: 'VOLUME_BACKUP_INCOMPATIBLE' });

  await assert.rejects(() => createVolumeBackupSet({
    backupRoot,
    records: [RECORD],
    image: RECORD.image,
    inspectVolume: async () => ({ ...volumeInfo(), Options: { device: '/host/path' } }),
    exportVolume: async () => { throw new Error('must not export a host-backed volume'); }
  }), { code: 'VOLUME_BACKUP_INCOMPATIBLE' });
  assert.deepEqual((await fs.readdir(backupRoot)), []);
});

test('restore refuses linked archive files before starting Docker', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-volume-restore-link-'));
  const outside = path.join(parent, 'outside.tar.gz');
  const linked = path.join(parent, 'linked.tar.gz');
  await fs.writeFile(outside, 'archive');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });
  try {
    await fs.link(outside, linked);
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EMLINK'].includes(error?.code)) {
      t.skip('hard-link creation is unavailable on this runner');
      return;
    }
    throw error;
  }
  await assert.rejects(
    () => restoreDockerVolume({
      dockerExecutable: 'this-must-not-run',
      image: RECORD.image,
      volume: RECORD.volume,
      archivePath: linked
    }),
    { code: 'VOLUME_BACKUP_ARCHIVE_UNSAFE' }
  );
});


test('volume backup manifest rejects traversal and archive symlinks', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-volume-manifest-'));
  const backupRoot = path.join(parent, 'volume-backups');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });
  const bytes = Buffer.from('archive bytes');
  const made = await createVolumeBackupSet({
    backupRoot,
    records: [RECORD],
    image: RECORD.image,
    inspectVolume: async (record) => volumeInfo(record),
    exportVolume: async ({ destination }) => {
      await fs.writeFile(destination, bytes);
      return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }
  });
  const root = path.join(backupRoot, made.backupId);
  const manifestPath = path.join(root, 'manifest.json');
  const original = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  original.volumes[0].archive.path = '../../outside.tar.gz';
  await fs.writeFile(manifestPath, JSON.stringify(original));
  await assert.rejects(
    () => verifyVolumeBackupSet(backupRoot, made.backupId),
    { code: 'VOLUME_BACKUP_MANIFEST_INVALID' }
  );

  original.volumes[0].archive.path = 'volumes/000.tar.gz';
  await fs.writeFile(manifestPath, JSON.stringify(original));
  const outside = path.join(parent, 'outside.tar.gz');
  await fs.writeFile(outside, bytes);
  await fs.rm(path.join(root, 'volumes', '000.tar.gz'));
  try {
    await fs.symlink(outside, path.join(root, 'volumes', '000.tar.gz'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
      t.skip('symlink creation is unavailable on this runner');
      return;
    }
    throw error;
  }
  await assert.rejects(
    () => verifyVolumeBackupSet(backupRoot, made.backupId),
    { code: 'VOLUME_BACKUP_ARCHIVE_UNSAFE' }
  );
});
\n
test('Docker volume helper argv keeps validated image, command and volume mount as distinct ordered arguments', () => {
  const volume = 'grokbot-0123456789abcdef-home';
  const backup = buildVolumeHelperArgs({
    image: 'grokbot-desktop:dev', volume, operation: 'backup'
  });
  assert.equal(backup[0], 'run');
  assert.equal(backup.includes('--network=none'), true);
  assert.equal(backup.includes('--volume'), true);
  const volumeFlagIndex = backup.indexOf('--volume');
  assert.equal(backup[volumeFlagIndex + 1], volume + ':/source:ro');
  const imageIndex = backup.indexOf('grokbot-desktop:dev');
  assert.equal(imageIndex, backup.length - 2);
  assert.equal(backup[imageIndex + 1], 'backup');
  assert.equal(backup[imageIndex - 2], '--entrypoint');
  assert.equal(backup[imageIndex - 1], '/usr/local/bin/grokbot-volume');

  const restore = buildVolumeHelperArgs({
    image: 'ghcr.io/example/grokbot-desktop:2027.01',
    volume, operation: 'restore'
  });
  const restoreImageIndex = restore.indexOf('ghcr.io/example/grokbot-desktop:2027.01');
  assert.equal(restoreImageIndex, restore.length - 2);
  assert.equal(restore[restoreImageIndex + 1], 'restore');
  assert.ok(restore.includes('--interactive'));
  const restoreVolumeFlagIndex = restore.indexOf('--volume');
  assert.equal(restore[restoreVolumeFlagIndex + 1], volume + ':/target');

  assert.throws(() => buildVolumeHelperArgs({
    image: 'grokbot-desktop:dev;whoami', volume, operation: 'backup'
  }), { code: 'VOLUME_BACKUP_INVALID_IMAGE' });
  assert.throws(() => buildVolumeHelperArgs({
    image: 'BadCase:tag', volume, operation: 'backup'
  }), { code: 'VOLUME_BACKUP_INVALID_IMAGE' });
  assert.throws(() => buildVolumeHelperArgs({
    image: 'grokbot-desktop:dev', volume: 'other-volume', operation: 'backup'
  }), { code: 'VOLUME_BACKUP_INVALID_VOLUME' });
});
