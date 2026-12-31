#!/usr/bin/python3
"""Bounded, per-desktop terminal job runner. Never talks to the Docker API."""
import json
import os
import re
import resource
import shutil
import selectors
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path("/home/grokbot/workspace").resolve()
STATE = Path("/home/grokbot/.grokbot/terminal")
SCRIPT = "/usr/local/bin/grokbot-terminal"
JOB_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
MAX_COMMAND = 8192
MAX_TIMEOUT_MS = 120000
MAX_OUTPUT = 64 * 1024
MAX_ACTIVE = 3
MAX_HISTORY = 50
TERMINATION_GRACE = 1.5


def fail(message):
    raise ValueError(message)


def job_dir(job_id):
    if not isinstance(job_id, str) or not JOB_ID.fullmatch(job_id):
        fail("Invalid command ID")
    return STATE / job_id


def atomic_json(path, value):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value, separators=(",", ":")), encoding="utf-8")
    os.chmod(temp, 0o600)
    os.replace(temp, path)


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def validate_cwd(value):
    if value is None or value in ("", "."):
        return str(ROOT)
    if not isinstance(value, str) or len(value) > 1024 or "\x00" in value or value.startswith("/") or "\\" in value:
        fail("Working directory must be a relative workspace path")
    parts = value.split("/")
    if any(part in ("", ".", "..") or len(part) > 255 for part in parts):
        fail("Working directory contains an invalid path segment")
    resolved = Path(os.path.realpath(ROOT / value))
    try:
        resolved.relative_to(ROOT)
    except ValueError:
        fail("Working directory resolves outside the assigned workspace")
    if not resolved.is_dir():
        fail("Working directory does not exist")
    return str(resolved)


def preexec_limits(timeout_ms):
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024 * 1024, 64 * 1024 * 1024))
    cpu_seconds = max(2, (timeout_ms + 999) // 1000 + 2)
    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds + 1))


def proc_start_ticks(pid):
    try:
        raw = Path("/proc", str(pid), "stat").read_text(encoding="ascii")
        return raw[raw.rfind(")") + 2:].split()[19]
    except Exception:
        return None


def signal_job(status_path, cancel_path):
    cancel_path.write_text("cancelled", encoding="ascii")
    try:
        status = load_json(status_path)
    except Exception:
        return
    pid = status.get("processPid")
    ticks = status.get("processStartTicks")
    if not isinstance(pid, int) or pid <= 1 or not isinstance(ticks, str):
        return
    if proc_start_ticks(pid) != ticks:
        return
    try:
        if os.getpgid(pid) != pid:
            return
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except PermissionError:
        fail("Command process could not be signalled")


def start(req):
    command = req.get("command")
    if not isinstance(command, str) or not command.strip() or len(command.encode("utf-8")) > MAX_COMMAND:
        fail("Command must contain 1-8192 UTF-8 bytes")
    timeout_ms = req.get("timeoutMs", 60000)
    output_limit = req.get("maxOutputBytes", MAX_OUTPUT)
    if not isinstance(timeout_ms, int) or isinstance(timeout_ms, bool) or not 1000 <= timeout_ms <= MAX_TIMEOUT_MS:
        fail("timeoutMs must be an integer from 1000 to 120000")
    if not isinstance(output_limit, int) or isinstance(output_limit, bool) or not 1024 <= output_limit <= MAX_OUTPUT:
        fail("maxOutputBytes must be an integer from 1024 to 131072")
    cwd = validate_cwd(req.get("cwd", "."))
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    active = 0
    finished = []
    for item in STATE.iterdir():
        if not item.is_dir() or not JOB_ID.fullmatch(item.name):
            continue
        try:
            state = load_json(item / "status.json")
            state_name = state.get("status")
            if state_name == "running":
                pid = state.get("processPid")
                if not isinstance(pid, int) or proc_start_ticks(pid) != state.get("processStartTicks"):
                    state.update(status="interrupted", finishedAt=time.time(),
                                 processPid=None, processStartTicks=None)
                    atomic_json(item / "status.json", state)
                    state_name = "interrupted"
            elif state_name == "queued" and time.time() - float(state.get("createdAt", 0)) > 120:
                state.update(status="interrupted", finishedAt=time.time())
                atomic_json(item / "status.json", state)
                state_name = "interrupted"
            if state_name in ("queued", "running"):
                active += 1
            else:
                finished.append((item.stat().st_mtime, item))
        except Exception:
            continue
    if active >= MAX_ACTIVE:
        fail("This desktop already has the maximum of 3 concurrent terminal jobs")
    # Keep recent command output for inspection without allowing unbounded
    # command-history growth in the persistent home volume.
    finished.sort(key=lambda pair: pair[0])
    for _, old_directory in finished[:max(0, len(finished) - (MAX_HISTORY - 1))]:
        shutil.rmtree(old_directory, ignore_errors=True)
    command_id = req.get("commandId")
    directory = job_dir(command_id)
    if directory.exists():
        if (directory / "cancel").exists() and not (directory / "status.json").exists():
            atomic_json(directory / "status.json", {
                "commandId": command_id, "status": "cancelled",
                "createdAt": time.time(), "finishedAt": time.time(),
                "processPid": None, "processStartTicks": None, "exitCode": None
            })
            return {"ok": True, "commandId": command_id, "status": "cancelled"}
        fail("Command ID has already been used")
    directory.mkdir(mode=0o700)
    atomic_json(directory / "request.json", {
        "command": command,
        "cwd": cwd,
        "timeoutMs": timeout_ms,
        "maxOutputBytes": output_limit,
        "startedAt": time.time()
    })
    atomic_json(directory / "status.json", {
        "commandId": command_id, "status": "queued", "createdAt": time.time(),
        "processPid": None, "processStartTicks": None, "exitCode": None
    })
    subprocess.Popen(
        [sys.executable, SCRIPT, "worker", command_id],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        close_fds=True, start_new_session=True, cwd=str(ROOT)
    )
    return {"ok": True, "commandId": command_id, "status": "queued"}


def terminate(proc):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        proc.wait(timeout=TERMINATION_GRACE)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()


def worker(command_id):
    directory = job_dir(command_id)
    request = load_json(directory / "request.json")
    timeout_ms = request["timeoutMs"]
    output_limit = request["maxOutputBytes"]
    stdout_path = directory / "stdout.log"
    stderr_path = directory / "stderr.log"
    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    status = load_json(directory / "status.json")
    if (directory / "cancel").exists():
        status.update(status="cancelled", finishedAt=time.time(), exitCode=None)
        atomic_json(directory / "status.json", status)
        return
    env = {
        "HOME": "/home/grokbot", "USER": "grokbot", "LOGNAME": "grokbot",
        "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8",
        "TERM": "xterm-256color", "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1", "NPM_CONFIG_UPDATE_NOTIFIER": "false"
    }
    proc = subprocess.Popen(
        ["/bin/bash", "--noprofile", "--norc", "-c", request["command"]],
        cwd=request["cwd"], env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        close_fds=True, start_new_session=True,
        preexec_fn=lambda: preexec_limits(timeout_ms)
    )
    status.update(status="running", startedAt=time.time(), processPid=proc.pid,
                  processStartTicks=proc_start_ticks(proc.pid))
    atomic_json(directory / "status.json", status)
    selector = selectors.DefaultSelector()
    selector.register(proc.stdout, selectors.EVENT_READ, "stdout")
    selector.register(proc.stderr, selectors.EVENT_READ, "stderr")
    outputs = {"stdout": open(stdout_path, "wb"), "stderr": open(stderr_path, "wb")}
    total = 0
    timed_out = False
    cancelled = False
    output_limited = False
    try:
        while selector.get_map():
            if (directory / "cancel").exists():
                cancelled = True
                terminate(proc)
            elif time.monotonic() >= deadline:
                timed_out = True
                terminate(proc)
            if cancelled or timed_out:
                # Drain only whatever the child wrote before termination.
                stop_at = time.monotonic() + 0.25
            else:
                stop_at = min(deadline, time.monotonic() + 0.2)
            events = selector.select(max(0, stop_at - time.monotonic()))
            for key, _ in events:
                chunk = os.read(key.fd, 8192)
                if not chunk:
                    selector.unregister(key.fileobj)
                    key.fileobj.close()
                    continue
                remaining = output_limit - total
                if remaining > 0:
                    kept = chunk[:remaining]
                    outputs[key.data].write(kept)
                    outputs[key.data].flush()
                    total += len(kept)
                if len(chunk) > remaining:
                    output_limited = True
                    terminate(proc)
            if proc.poll() is not None and not events:
                # Pipes may still contain buffered output; selector drains them.
                if not selector.get_map():
                    break
            if cancelled or timed_out or output_limited:
                if proc.poll() is not None and not selector.get_map():
                    break
                if time.monotonic() >= stop_at:
                    for key in list(selector.get_map().values()):
                        selector.unregister(key.fileobj)
                        key.fileobj.close()
                    break
        return_code = proc.wait(timeout=2)
    finally:
        selector.close()
        for stream in outputs.values():
            stream.close()
        for stream in (proc.stdout, proc.stderr):
            if not stream.closed:
                stream.close()
    elapsed_ms = int((time.monotonic() - started) * 1000)
    final_status = "cancelled" if cancelled or (directory / "cancel").exists() else (
        "timed_out" if timed_out else "output_limited" if output_limited else
        "completed" if return_code == 0 else "failed"
    )
    status.update(status=final_status, exitCode=return_code, durationMs=elapsed_ms,
                  finishedAt=time.time(), processPid=None, processStartTicks=None,
                  outputTruncated=output_limited)
    atomic_json(directory / "status.json", status)


def poll(command_id):
    directory = job_dir(command_id)
    status = load_json(directory / "status.json")
    if status.get("status") == "running":
        pid = status.get("processPid")
        ticks = status.get("processStartTicks")
        if not isinstance(pid, int) or proc_start_ticks(pid) != ticks:
            status.update(status="interrupted", finishedAt=time.time(),
                          processPid=None, processStartTicks=None)
            atomic_json(directory / "status.json", status)
    elif status.get("status") == "queued" and time.time() - float(status.get("createdAt", 0)) > 120:
        status.update(status="interrupted", finishedAt=time.time())
        atomic_json(directory / "status.json", status)
    def read_bounded(filename):
        try:
            with open(directory / filename, "rb") as stream:
                raw = stream.read(MAX_OUTPUT)
            text = raw.decode("utf-8", errors="replace")
            return "".join(ch if ord(ch) >= 32 or ch in "\\t\\r\\n" else "?" for ch in text)
        except FileNotFoundError:
            return ""
    return {
        "ok": True, **{key: status.get(key) for key in
            ("commandId", "status", "exitCode", "durationMs", "outputTruncated")},
        "stdout": read_bounded("stdout.log"), "stderr": read_bounded("stderr.log")
    }


def cancel(command_id):
    directory = job_dir(command_id)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    status_path = directory / "status.json"
    cancel_path = directory / "cancel"
    cancel_path.write_text("cancelled", encoding="ascii")
    try:
        status = load_json(status_path)
    except FileNotFoundError:
        return {"ok": True, "commandId": command_id, "status": "cancellation_requested"}
    if status.get("status") not in ("queued", "running"):
        return {"ok": True, "commandId": command_id, "status": status.get("status")}
    signal_job(status_path, cancel_path)
    return {"ok": True, "commandId": command_id, "status": "cancellation_requested"}


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "request"
    if mode == "worker":
        worker(sys.argv[2])
        return
    if mode == "cancel":
        result = cancel(sys.argv[2])
    else:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            fail("Request must be a JSON object")
        operation = request.get("operation")
        if operation == "start":
            result = start(request)
        elif operation == "poll":
            result = poll(request.get("commandId"))
        elif operation == "cancel":
            result = cancel(request.get("commandId"))
        else:
            fail("Unsupported terminal operation")
    print(json.dumps(result, separators=(",", ":")))


try:
    main()
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)[:500]}, separators=(",", ":")))
    sys.exit(2)
