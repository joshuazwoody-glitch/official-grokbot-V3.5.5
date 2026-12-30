#!/usr/bin/python3
import base64
import json
import os
import stat
import sys

ROOT = "/home/grokbot/workspace"
MAX_READ = 512 * 1024
MAX_WRITE = 128 * 1024
MAX_ITEMS = 300
MAX_SEARCH_FILES = 500
MAX_SEARCH_RESULTS = 50
MAX_SEARCH_DEPTH = 5
MAX_SEARCH_DIRS = 100
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)

class FsError(Exception):
    pass

def fail(message):
    raise FsError(message)

def parts(value, allow_dot=False):
    if not isinstance(value, str) or len(value) > 1024 or "\x00" in value:
        fail("Invalid workspace-relative path")
    if value.startswith("/") or "\\" in value:
        fail("Absolute paths and backslashes are not allowed")
    if value in ("", ".") and allow_dot:
        return []
    chunks = value.split("/")
    if not chunks or any(x in ("", ".", "..") or len(x) > 255 for x in chunks):
        fail("Path traversal or empty path components are not allowed")
    return chunks

def open_root():
    os.makedirs(ROOT, mode=0o700, exist_ok=True)
    return os.open(ROOT, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW)

def open_dir(root_fd, names, create=False):
    fd = os.dup(root_fd)
    try:
        for name in names:
            try:
                nxt = os.open(name, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(name, 0o700, dir_fd=fd)
                nxt = os.open(name, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except Exception:
        os.close(fd)
        raise

def parent_and_name(root_fd, value):
    names = parts(value)
    if not names:
        fail("A file or directory name is required")
    parent = open_dir(root_fd, names[:-1])
    return parent, names[-1]

def search_files(root_fd, path, query):
    if not isinstance(query, str) or not (1 <= len(query) <= 256) or chr(0) in query:
        fail("Search query must contain 1-256 characters")
    names = parts(path, allow_dot=True)
    needle = query.casefold()
    pending = [(names, 0)]
    results = []
    scanned = 0
    visited_dirs = 0
    truncated = False
    while pending and scanned < MAX_SEARCH_FILES and len(results) < MAX_SEARCH_RESULTS and visited_dirs < MAX_SEARCH_DIRS:
        current, depth = pending.pop()
        visited_dirs += 1
        try:
            directory_fd = open_dir(root_fd, current)
        except OSError:
            continue
        try:
            try:
                children = []
                with os.scandir(directory_fd) as entries:
                    for entry in entries:
                        children.append(entry.name)
                        if len(children) > MAX_ITEMS:
                            break
                if len(children) > MAX_ITEMS:
                    children = children[:MAX_ITEMS]
                    truncated = True
                children.sort()
            except OSError:
                continue
            for name in children:
                if scanned >= MAX_SEARCH_FILES or len(results) >= MAX_SEARCH_RESULTS:
                    truncated = True
                    break
                if name in (".", "..") or chr(92) in name:
                    continue
                try:
                    meta = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                except OSError:
                    continue
                child_parts = current + [name]
                if stat.S_ISLNK(meta.st_mode):
                    continue
                if stat.S_ISDIR(meta.st_mode):
                    if depth < MAX_SEARCH_DEPTH:
                        if visited_dirs + len(pending) < MAX_SEARCH_DIRS:
                            pending.append((child_parts, depth + 1))
                        else:
                            truncated = True
                    continue
                if not stat.S_ISREG(meta.st_mode) or meta.st_size > MAX_READ:
                    continue
                scanned += 1
                try:
                    fd = os.open(name, os.O_RDONLY | O_NOFOLLOW, dir_fd=directory_fd)
                    try:
                        opened = os.fstat(fd)
                        if not stat.S_ISREG(opened.st_mode) or opened.st_size > MAX_READ:
                            continue
                        data = b""
                        while len(data) <= MAX_READ:
                            chunk = os.read(fd, min(65536, MAX_READ + 1 - len(data)))
                            if not chunk:
                                break
                            data += chunk
                        if len(data) > MAX_READ:
                            continue
                    finally:
                        os.close(fd)
                    text = data.decode("utf-8")
                except (OSError, UnicodeDecodeError):
                    continue
                for line_number, line in enumerate(text.splitlines(), 1):
                    if needle in line.casefold():
                        results.append({
                            "path": "/".join(child_parts),
                            "line": line_number,
                            "excerpt": line[:200]
                        })
                        if len(results) >= MAX_SEARCH_RESULTS:
                            truncated = True
                            break
        finally:
            os.close(directory_fd)
    if pending or scanned >= MAX_SEARCH_FILES:
        truncated = True
    return {
        "ok": True,
        "path": path,
        "query": query,
        "results": results,
        "filesScanned": scanned,
        "directoriesVisited": visited_dirs,
        "truncated": truncated
    }

def run(req):
    if not isinstance(req, dict):
        fail("Request must be a JSON object")
    op = req.get("operation")
    path = req.get("path", ".")
    root_fd = open_root()
    try:
        if op == "search":
            return search_files(root_fd, path, req.get("query"))
        if op == "list":
            names = parts(path, allow_dot=True)
            fd = open_dir(root_fd, names)
            try:
                result = []
                names = []
                with os.scandir(fd) as entries:
                    for entry in entries:
                        names.append(entry.name)
                        if len(names) > MAX_ITEMS:
                            break
                truncated = len(names) > MAX_ITEMS
                names = sorted(names[:MAX_ITEMS])
                for name in names:
                    meta = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    if stat.S_ISLNK(meta.st_mode):
                        continue
                    kind = "directory" if stat.S_ISDIR(meta.st_mode) else "file" if stat.S_ISREG(meta.st_mode) else "other"
                    result.append({"name": name, "type": kind, "size": meta.st_size})
                return {"ok": True, "path": path, "entries": result, "truncated": truncated}
            finally:
                os.close(fd)
        parent, name = parent_and_name(root_fd, path)
        try:
            if op == "stat":
                meta = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if stat.S_ISLNK(meta.st_mode):
                    fail("Symbolic links are not accessible")
                kind = "directory" if stat.S_ISDIR(meta.st_mode) else "file" if stat.S_ISREG(meta.st_mode) else "other"
                return {"ok": True, "path": path, "type": kind, "size": meta.st_size, "modified": int(meta.st_mtime)}
            if op == "read":
                fd = os.open(name, os.O_RDONLY | O_NOFOLLOW, dir_fd=parent)
                try:
                    meta = os.fstat(fd)
                    if not stat.S_ISREG(meta.st_mode) or meta.st_size > MAX_READ:
                        fail("Only regular files up to 512 KiB can be read")
                    data = b""
                    while len(data) <= MAX_READ:
                        chunk = os.read(fd, min(65536, MAX_READ + 1 - len(data)))
                        if not chunk:
                            break
                        data += chunk
                    if len(data) > MAX_READ:
                        fail("File exceeds the 512 KiB read limit")
                    return {"ok": True, "path": path, "encoding": "base64", "content": base64.b64encode(data).decode("ascii"), "bytes": len(data)}
                finally:
                    os.close(fd)
            if op == "write":
                content = req.get("content")
                if not isinstance(content, str):
                    fail("File content must be UTF-8 text")
                data = content.encode("utf-8")
                if len(data) > MAX_WRITE:
                    fail("File writes are limited to 128 KiB")
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | O_NOFOLLOW, 0o600, dir_fd=parent)
                try:
                    offset = 0
                    while offset < len(data):
                        offset += os.write(fd, data[offset:])
                    os.fsync(fd)
                finally:
                    os.close(fd)
                return {"ok": True, "path": path, "bytes": len(data)}
            if op == "mkdir":
                os.mkdir(name, 0o700, dir_fd=parent)
                return {"ok": True, "path": path}
            if op == "delete":
                meta = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if stat.S_ISLNK(meta.st_mode) or not stat.S_ISREG(meta.st_mode):
                    fail("Only regular files can be deleted")
                os.unlink(name, dir_fd=parent)
                return {"ok": True, "path": path}
            fail("Unsupported filesystem operation")
        finally:
            os.close(parent)
    finally:
        os.close(root_fd)

try:
    request = json.load(sys.stdin)
    response = run(request)
    print(json.dumps(response, separators=(",", ":")))
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)[:500]}, separators=(",", ":")))
    sys.exit(2)
