import {
  backupDirectory, verifyBackup, restoreBackup, recoverIncompleteBackups
} from '../packages/agent-runtime/src/backup.mjs';

function usage() {
  return [
    'Usage:',
    '  node scripts/data-backup.mjs backup <stopped-data-directory> <new-backup-directory>',
    '  node scripts/data-backup.mjs verify <backup-directory>',
    '  node scripts/data-backup.mjs restore <verified-backup-directory> <new-empty-data-directory>',
    '  node scripts/data-backup.mjs recover-incomplete <backup-parent-directory>'
  ].join('\n');
}

async function main() {
  const [operation, ...args] = process.argv.slice(2);
  let result;
  if (operation === 'backup' && args.length === 2) {
    result = await backupDirectory(args[0], args[1]);
  } else if (operation === 'verify' && args.length === 1) {
    result = await verifyBackup(args[0]);
  } else if (operation === 'restore' && args.length === 2) {
    result = await restoreBackup(args[0], args[1]);
  } else if (operation === 'recover-incomplete' && args.length === 1) {
    result = await recoverIncompleteBackups(args[0]);
  } else {
    throw new Error(usage());
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch((error) => {
  process.stderr.write(String(error?.code ?? 'BACKUP_FAILED') + ': ' + String(error?.message ?? error) + '\n');
  process.exitCode = 1;
});
