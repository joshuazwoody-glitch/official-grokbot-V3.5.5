#!/usr/bin/env python3
"""GrokBot named-volume archive helper. Runs only in a short-lived manager-owned container."""
import io
import json
import os
import stat
import sys
import tarfile

MAX_ENTRIES = 250000
MAX_UNPACKED_BYTES = 32 * 1024 * 1024 * 1024
CHUNK = 1024 * 1024
TRANSIENT_CHROMIUM_LINKS = {
    '.config/chromium/SingletonCookie',
    '.config/chromium/SingletonLock',
    '.config/chromium/SingletonSocket',
}
TRANSIENT_USER_SOCKETS = {
    '.gnupg/S.gpg-agent',
    '.gnupg/S.gpg-agent.browser',
    '.gnupg/S.gpg-agent.extra',
    '.gnupg/S.gpg-agent.ssh',
    '.gnupg/S.gpg-agent.ldap',
    '.gnupg/S.dirmngr',
}
TRANSIENT_DESKTOP_LINKS = {
    # Xfce maintains this latest-screen alias in addition to its regular
    # per-monitor .rc file. It is an indirection only, never content; do not
    # follow it or restore the symlink into a new desktop.
    '.config/xfce4/desktop/icons.screen.latest.rc',
}


def fail(message):
    print("grokbot-volume: " + str(message)[:500], file=sys.stderr)
    raise SystemExit(2)


def tar_info(name, st, is_dir=False):
    info = tarfile.TarInfo(name + ("/" if is_dir and not name.endswith("/") else ""))
    info.type = tarfile.DIRTYPE if is_dir else tarfile.REGTYPE
    info.mode = stat.S_IMODE(st.st_mode)
    info.uid = st.st_uid
    info.gid = st.st_gid
    info.mtime = st.st_mtime
    info.size = 0 if is_dir else st.st_size
    return info


def export_volume():
    root = "/source"
    root_stat = os.lstat(root)
    if not stat.S_ISDIR(root_stat.st_mode) or stat.S_ISLNK(root_stat.st_mode):
        fail("volume root is not a real directory")
    root_metadata_name = ".grokbot-volume-root-metadata.json"
    if os.path.lexists(os.path.join(root, root_metadata_name)):
        fail("volume contains a reserved backup metadata filename")
    root_metadata = json.dumps({
        "uid": root_stat.st_uid, "gid": root_stat.st_gid,
        "mode": stat.S_IMODE(root_stat.st_mode), "mtime": root_stat.st_mtime
    }, separators=(",", ":")).encode("utf-8")
    entries = 0
    total = 0
    skipped_runtime_entries = 0
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|gz", format=tarfile.PAX_FORMAT) as archive:
        metadata = tarfile.TarInfo(root_metadata_name)
        metadata.mode = 0o600
        metadata.uid = 0
        metadata.gid = 0
        metadata.size = len(root_metadata)
        archive.addfile(metadata, io.BytesIO(root_metadata))
        entries += 1
        def visit(directory, prefix):
            nonlocal entries, total, skipped_runtime_entries
            before = os.lstat(directory)
            if not stat.S_ISDIR(before.st_mode) or stat.S_ISLNK(before.st_mode):
                fail("volume directory changed or contains a link")
            with os.scandir(directory) as iterator:
                children = sorted(list(iterator), key=lambda item: item.name)
            for child in children:
                name = child.name
                if name in ("", ".", "..") or "/" in name or "\\" in name or "\x00" in name:
                    fail("invalid filename in volume")
                relative = name if not prefix else prefix + "/" + name
                full = os.path.join(directory, name)
                st = os.lstat(full)
                entries += 1
                if entries > MAX_ENTRIES:
                    fail("volume contains too many entries")
                if stat.S_ISLNK(st.st_mode):
                    # Chromium creates these three symlink lock records in its user-data
                    # root while running. They are process/socket coordination markers,
                    # not browser profile state. Never follow or restore them.
                    if relative in TRANSIENT_CHROMIUM_LINKS or relative in TRANSIENT_DESKTOP_LINKS:
                        skipped_runtime_entries += 1
                        continue
                    fail("volume contains a symbolic link: " + relative)
                if stat.S_ISSOCK(st.st_mode):
                    # GnuPG agent and dirmngr sockets are live IPC endpoints.
                    # Never copy or recreate them; only exact standard paths are ignored.
                    if relative in TRANSIENT_USER_SOCKETS:
                        skipped_runtime_entries += 1
                        continue
                    fail("volume contains an unsupported special file: " + relative)
                if stat.S_ISDIR(st.st_mode):
                    archive.addfile(tar_info(relative, st, True))
                    visit(full, relative)
                    after = os.lstat(full)
                    if (after.st_dev, after.st_ino) != (st.st_dev, st.st_ino):
                        fail("directory changed during backup: " + relative)
                elif stat.S_ISREG(st.st_mode):
                    if st.st_nlink != 1:
                        fail("volume contains a hard-linked file: " + relative)
                    if st.st_size < 0 or total + st.st_size > MAX_UNPACKED_BYTES:
                        fail("volume exceeds the configured archive size limit")
                    fd = os.open(full, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
                    try:
                        opened = os.fstat(fd)
                        if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or (opened.st_dev, opened.st_ino) != (st.st_dev, st.st_ino):
                            fail("file changed before backup: " + relative)
                        with os.fdopen(fd, "rb", closefd=False) as source:
                            archive.addfile(tar_info(relative, opened), source)
                        after = os.fstat(fd)
                        path_after = os.lstat(full)
                        if (after.st_nlink != 1 or
                            (after.st_dev, after.st_ino, after.st_size) != (opened.st_dev, opened.st_ino, opened.st_size)):
                            fail("file changed while backing up: " + relative)
                        if (stat.S_ISLNK(path_after.st_mode) or path_after.st_nlink != 1 or
                            (path_after.st_dev, path_after.st_ino) != (opened.st_dev, opened.st_ino)):
                            fail("file path changed while backing up: " + relative)
                        total += opened.st_size
                    finally:
                        os.close(fd)
                else:
                    fail("volume contains an unsupported special file: " + relative)
            after_dir = os.lstat(directory)
            if (after_dir.st_dev, after_dir.st_ino) != (before.st_dev, before.st_ino):
                fail("directory changed during backup")
        visit(root, "")
    print(json.dumps({"ok": True, "entries": entries, "unpackedBytes": total,
                      "skippedTransientChromiumLinks": skipped_runtime_entries}), file=sys.stderr)


def safe_parts(name):
    if not isinstance(name, str) or not name or name.startswith("/") or "\\" in name or "\x00" in name:
        fail("archive contains an invalid path")
    trimmed = name[:-1] if name.endswith("/") else name
    parts = trimmed.split("/")
    if not trimmed or any(part in ("", ".", "..") for part in parts):
        fail("archive path traversal rejected")
    return parts


def ensure_directory(root, parts):
    current = root
    for component in parts:
        current = os.path.join(current, component)
        try:
            os.mkdir(current, 0o700)
        except FileExistsError:
            pass
        st = os.lstat(current)
        if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode):
            fail("archive parent is not a real directory")
    return current


def restore_volume():
    root = "/target"
    if os.listdir(root):
        fail("restore target volume must be empty")
    seen = set()
    directories = []
    root_metadata = None
    entries = 0
    total = 0
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|gz") as archive:
        for member in archive:
            parts = safe_parts(member.name)
            relative = "/".join(parts)
            if relative in seen:
                fail("archive contains duplicate paths")
            seen.add(relative)
            entries += 1
            if entries > MAX_ENTRIES:
                fail("archive contains too many entries")
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                fail("archive links and special files are forbidden")
            if relative == ".grokbot-volume-root-metadata.json":
                if not member.isfile() or member.size > 1024:
                    fail("archive root metadata is invalid")
                stream = archive.extractfile(member)
                if stream is None:
                    fail("archive root metadata is missing")
                try:
                    root_metadata = json.loads(stream.read(1025).decode("utf-8"))
                except Exception:
                    fail("archive root metadata is invalid")
                if (not isinstance(root_metadata, dict) or
                    not isinstance(root_metadata.get("uid"), int) or root_metadata["uid"] < 0 or root_metadata["uid"] > 2147483647 or
                    not isinstance(root_metadata.get("gid"), int) or root_metadata["gid"] < 0 or root_metadata["gid"] > 2147483647 or
                    not isinstance(root_metadata.get("mode"), int) or root_metadata["mode"] < 0 or root_metadata["mode"] > 0o777 or
                    not isinstance(root_metadata.get("mtime"), (int, float))):
                    fail("archive root metadata fields are invalid")
                continue
            parent = ensure_directory(root, parts[:-1]) if len(parts) > 1 else root
            destination = os.path.join(parent, parts[-1])
            if member.isdir():
                try:
                    os.mkdir(destination, 0o700)
                except FileExistsError:
                    fail("archive contains conflicting directory paths")
                directories.append((destination, member))
                continue
            if not member.isfile():
                fail("archive contains an unsupported entry type")
            if member.size < 0 or total + member.size > MAX_UNPACKED_BYTES:
                fail("archive exceeds the configured extraction size limit")
            source = archive.extractfile(member)
            if source is None:
                fail("archive file has no content stream")
            fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            try:
                remaining = member.size
                while remaining:
                    chunk = source.read(min(CHUNK, remaining))
                    if not chunk:
                        fail("archive ended before a file was complete")
                    view = memoryview(chunk)
                    while view:
                        count = os.write(fd, view)
                        if count <= 0:
                            fail("restore write did not make progress")
                        view = view[count:]
                    remaining -= len(chunk)
                if source.read(1):
                    fail("archive file exceeded its declared size")
                os.fchown(fd, member.uid, member.gid)
                os.fchmod(fd, member.mode & 0o777)
                os.utime(fd, (member.mtime, member.mtime))
                os.fsync(fd)
            finally:
                os.close(fd)
                source.close()
            total += member.size
    if root_metadata is None:
        fail("archive root metadata is missing")
    for directory, member in reversed(directories):
        fd = os.open(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
        try:
            os.fchown(fd, member.uid, member.gid)
            os.fchmod(fd, member.mode & 0o777)
            os.utime(fd, (member.mtime, member.mtime))
            os.fsync(fd)
        finally:
            os.close(fd)
    root_fd = os.open(root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
    try:
        os.fchown(root_fd, root_metadata["uid"], root_metadata["gid"])
        os.fchmod(root_fd, root_metadata["mode"])
        os.utime(root_fd, (root_metadata["mtime"], root_metadata["mtime"]))
        os.fsync(root_fd)
    finally:
        os.close(root_fd)
    print(json.dumps({"ok": True, "entries": entries, "unpackedBytes": total}))


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("backup", "restore"):
        fail("usage: grokbot-volume backup|restore")
    if sys.argv[1] == "backup":
        export_volume()
    else:
        restore_volume()


if __name__ == "__main__":
    main()
