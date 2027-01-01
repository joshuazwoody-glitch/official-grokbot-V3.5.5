import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import {
  exportDockerVolume, restoreDockerVolume
} from '../../apps/desktop-manager/src/volume-backup.mjs';

const execFile = promisify(execFileCallback);
const image = process.env.GROKBOT_DESKTOP_IMAGE ?? 'grokbot-desktop:dev';
const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-volume-security-'));
const volumes = [];

function volumeName() {
  return 'grokbot-' + randomUUID().replaceAll('-', '').slice(0, 16) + '-home';
}

async function docker(args, options = {}) {
  return execFile('docker', args, {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    ...options
  });
}

async function createVolume(name) {
  await docker(['volume', 'create', '--label', 'com.grokbot.managed=true', name]);
  volumes.push(name);
}

async function seedVolume(name, command) {
  await docker([
    'run', '--rm', '--network', 'none', '--read-only', '--user', '0:0',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--mount', `type=volume,src=${name},dst=/target`,
    '--entrypoint', '/bin/sh', image, '-c', command
  ]);
}

async function assertEmpty(name) {
  await docker([
    'run', '--rm', '--network', 'none', '--read-only', '--user', '10001:10001',
    '--mount', `type=volume,src=${name},dst=/target,readonly`,
    '--entrypoint', '/usr/bin/python3', image, '-c',
    "import os,sys; sys.exit(0 if not os.listdir('/target') else 1)"
  ]);
}

async function makeArchive(filename, kind) {
  const script = String.raw`
import io, tarfile, sys
name, kind = sys.argv[1], sys.argv[2]
with tarfile.open(name, 'w:gz', format=tarfile.PAX_FORMAT) as tf:
    if kind == 'traversal':
        item = tarfile.TarInfo('../escape.txt')
        data = b'escape-attempt'
        item.size = len(data)
        tf.addfile(item, io.BytesIO(data))
    elif kind == 'symlink':
        item = tarfile.TarInfo('safe-link')
        item.type = tarfile.SYMTYPE
        item.linkname = '/etc/passwd'
        tf.addfile(item)
    elif kind == 'hardlink':
        item = tarfile.TarInfo('safe-hardlink')
        item.type = tarfile.LNKTYPE
        item.linkname = 'existing-file'
        tf.addfile(item)
`;
  await execFile('python3', ['-c', script, filename, kind], {
    encoding: 'utf8', windowsHide: true, shell: false, timeout: 15_000
  });
}

try {
  const symlinkVolume = volumeName();
  await createVolume(symlinkVolume);
  await seedVolume(symlinkVolume, 'mkdir -p /target && printf sample > /target/file && ln -s /etc/passwd /target/link');
  await assert.rejects(
    () => exportDockerVolume({
      image, volume: symlinkVolume,
      destination: path.join(parent, 'symlink-volume.tar.gz')
    }),
    { code: 'VOLUME_BACKUP_EXPORT_FAILED' }
  );

  const xfceVolume = volumeName();
  await createVolume(xfceVolume);
  await seedVolume(xfceVolume,
    'mkdir -p /target/.config/xfce4/desktop && ' +
    'printf monitor-state > /target/.config/xfce4/desktop/icons.screen0-0.rc && ' +
    'ln -s icons.screen0-0.rc /target/.config/xfce4/desktop/icons.screen.latest.rc');
  const xfceArchive = path.join(parent, 'xfce-desktop-state.tar.gz');
  const xfceExport = await exportDockerVolume({
    image, volume: xfceVolume, destination: xfceArchive
  });
  assert.ok(xfceExport.bytes > 0);
  await execFile('python3', ['-c', String.raw`
import sys, tarfile
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    names = set(archive.getnames())
    target = '.config/xfce4/desktop/icons.screen0-0.rc'
    alias = '.config/xfce4/desktop/icons.screen.latest.rc'
    assert target in names
    assert alias not in names
    assert archive.extractfile(target).read() == b'monitor-state'
`, xfceArchive], { encoding: 'utf8', windowsHide: true, shell: false, timeout: 15_000 });

  const chromiumVolume = volumeName();
  await createVolume(chromiumVolume);
  await seedVolume(chromiumVolume,
    'mkdir -p /target/.config/chromium && printf profile-data > /target/.config/chromium/Preferences && ' +
    'ln -s /tmp/chromium-cookie /target/.config/chromium/SingletonCookie && ' +
    'ln -s /tmp/chromium-lock /target/.config/chromium/SingletonLock && ' +
    'ln -s /tmp/chromium-socket /target/.config/chromium/SingletonSocket');
  const chromiumArchive = path.join(parent, 'chromium-profile.tar.gz');
  const chromiumExport = await exportDockerVolume({
    image, volume: chromiumVolume, destination: chromiumArchive
  });
  assert.ok(chromiumExport.bytes > 0);
  await execFile('python3', ['-c', String.raw`
import sys, tarfile
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    names = set(archive.getnames())
    assert '.config/chromium/Preferences' in names
    assert not any(name.startswith('.config/chromium/Singleton') for name in names)
`, chromiumArchive], { encoding: 'utf8', windowsHide: true, shell: false, timeout: 15_000 });

  const socketVolume = volumeName();
  await createVolume(socketVolume);
  await seedVolume(socketVolume,
    "mkdir -p /target/.gnupg && printf public-key-data > /target/.gnupg/pubring.kbx && " +
    "python3 -c \"import socket; s=socket.socket(socket.AF_UNIX); s.bind('/target/.gnupg/S.gpg-agent')\"");
  const socketArchive = path.join(parent, 'gnupg-socket.tar.gz');
  const socketExport = await exportDockerVolume({
    image, volume: socketVolume, destination: socketArchive
  });
  assert.ok(socketExport.bytes > 0);
  await execFile('python3', ['-c', String.raw`
import sys, tarfile
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    names = set(archive.getnames())
    assert '.gnupg/pubring.kbx' in names
    assert not any(name.startswith('.gnupg/S.gpg-agent') for name in names)
`, socketArchive], { encoding: 'utf8', windowsHide: true, shell: false, timeout: 15_000 });

  const unknownSocketVolume = volumeName();
  await createVolume(unknownSocketVolume);
  await seedVolume(unknownSocketVolume,
    "mkdir -p /target/.gnupg && python3 -c \"import socket; s=socket.socket(socket.AF_UNIX); s.bind('/target/.gnupg/unknown.sock')\"");
  await assert.rejects(
    () => exportDockerVolume({
      image, volume: unknownSocketVolume,
      destination: path.join(parent, 'unknown-socket.tar.gz')
    }),
    { code: 'VOLUME_BACKUP_EXPORT_FAILED' }
  );

  const hardlinkVolume = volumeName();
  await createVolume(hardlinkVolume);
  await seedVolume(hardlinkVolume, 'mkdir -p /target && printf sample > /target/file && ln /target/file /target/alias');
  await assert.rejects(
    () => exportDockerVolume({
      image, volume: hardlinkVolume,
      destination: path.join(parent, 'hardlink-volume.tar.gz')
    }),
    { code: 'VOLUME_BACKUP_EXPORT_FAILED' }
  );

  for (const kind of ['traversal', 'symlink', 'hardlink']) {
    const targetVolume = volumeName();
    await createVolume(targetVolume);
    const archivePath = path.join(parent, kind + '.tar.gz');
    await makeArchive(archivePath, kind);
    await assert.rejects(
      () => restoreDockerVolume({ image, volume: targetVolume, archivePath }),
      { code: 'VOLUME_BACKUP_RESTORE_FAILED' }
    );
    await assertEmpty(targetVolume);
  }

  console.log('Docker named-volume archive security passed: arbitrary source-symlink/hard-link/socket rejection, exact Chromium/GnuPG/Xfce transient runtime-entry omission, traversal/symlink/hard-link archive rejection, and clean-target preservation.');
} finally {
  for (const volume of volumes.reverse()) {
    await docker(['volume', 'rm', '--force', volume]).catch(() => {});
  }
  await fs.rm(parent, { recursive: true, force: true });
}
