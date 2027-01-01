# Backup and restore

GrokBot's application data is stored under the configured data directory. It contains the SQLite agent database, conversation history, task state, durable messages, DAG progress, shared artifact blobs, tool audit/result records, and any configuration files stored below that directory.

## Important operating rule

**Stop GrokBot before making a backup.** Close the runtime host/system so SQLite connections are closed, stop the desktop manager, and stop any process that writes to the data directory. The backup tool deliberately does not attempt a live SQLite snapshot. It copies the configured data directory as a consistent offline filesystem snapshot, then checks each copied SQLite database with both `PRAGMA integrity_check` and `PRAGMA foreign_key_check`.

The backup command rejects symlinked and hard-linked source files, records a SHA-256 digest, size and mode for each file, writes into a uniquely named staging directory, verifies the staging backup, and publishes the final directory by rename. It resolves physical parent paths before checking that the destination is outside the source tree, including when an ancestor is a symlink or junction. Verification and restore compare path, size, digest and mode. A backup without a valid manifest is treated as incomplete.

## Commands

From the repository root, using Node.js 22.22.3 or newer:

```powershell
# 1. Stop GrokBot and ensure all writers are closed.
# 2. Create a new backup directory that does not already exist.
npm run data:backup -- backup "C:\GrokBot\data" "D:\GrokBotBackups\snapshot-2027-01-01"

# Verify a backup before relying on it.
npm run data:backup -- verify "D:\GrokBotBackups\snapshot-2027-01-01"

# Restore into a new, empty data directory.
npm run data:backup -- restore "D:\GrokBotBackups\snapshot-2027-01-01" "C:\GrokBot\restored-data"

# Inspect/recover fully written backups left with a .partial-<UUID> suffix.
npm run data:backup -- recover-incomplete "D:\GrokBotBackups"
```

The backup destination must not already exist and must be outside the physical source directory. Restore refuses to overwrite an existing target and rejects a target whose physical parent path resolves inside the backup. Both operations resolve existing parent directories through realpath and recheck containment after creating missing parents. Restore verifies the manifest, file hashes, file modes and SQLite databases before publishing the restored directory.

## What's included and what is not

The tool backs up exactly the directory passed as its source. Include the configured runtime/agent data directory and any separate directory containing tool-execution audit/results or desktop-manager state. If these are in separate roots, back each root up separately and label the snapshots so they can be matched.

**Docker named home volumes are not included by this filesystem backup.** The desktop manager records the volume names in its state file, but the volume contents live in Docker's volume store. Back up those volumes separately using an approved Docker-volume backup procedure before considering desktop workspaces recoverable. This repository does not yet automate those volume snapshots.

Provider API keys held only in environment variables or an external secret manager are not copied. The backup tool copies files beneath the exact source directory byte-for-byte; it does not scan arbitrary configuration files for secrets or redact their contents. Do not place raw API keys, .env files, private keys or other credentials under the selected data directory unless you deliberately intend to back them up. Preserve external secret-store configuration separately using the provider's secure procedure. Backup folders may contain private conversations, source code and tool outputs; keep them on an access-controlled disk and encrypt the backup volume or archive with an independently managed key.

## Recovery guarantees and boundaries

- Interrupted staging directories with a valid manifest can be published by `recover-incomplete`; incomplete or modified staging directories are reported, not promoted.
- A missing manifest, changed file, unexpected extra file, or invalid SQLite database causes verification/restore to fail closed.
- Restore creates a new directory. It never merges with or deletes the current installation.
- This is an offline local backup, not a point-in-time live backup, remote replication system, or protection against a compromised host.
- Windows filesystem semantics do not provide the same POSIX directory-handle guarantees. Source symlinks are rejected, but the source must be stopped and protected from concurrent local modification during backup.
- CI exercises backup and restore on GitHub-hosted Linux and Windows runners. It does not prove a backup of the user's actual Windows 11/Docker Desktop named volumes.


## Additional integrity checks — verified 2027-01-01

- Hard-linked files are rejected during source copying and backup verification so a file alias outside the chosen data tree cannot be silently included.
- The manifest's per-file mode bits are verified alongside SHA-256 and size. POSIX mode tampering is tested; Windows ACLs have distinct semantics and are not claimed to be equivalent.
- Symlinked parent directories cannot bypass backup/restore containment checks; tests cover physical aliases and creating new nested destination/restore parents.
- Full cross-platform CI [53149000427](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53149000427) passed, including backup tests on Linux and Windows.
