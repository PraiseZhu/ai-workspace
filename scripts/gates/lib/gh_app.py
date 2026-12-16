"""Helper to invoke GitHub CLI via installed approve-exec `scripts/bin/gh-app`.

Rules:
- If caller already provides GH_TOKEN, call `gh` directly.
- Otherwise locate `gh-app` under $HOME and invoke it.
- If `gh-app` is missing, emit exactly one `gh_app_missing` line to stderr and fall back to `gh`.
- If `gh-app` errors or times out, emit `gh_app_error` once to stderr (never leaking tokens) and fall back to `gh`.
"""
import os
import re
import signal
import subprocess
import sys

_TOKEN_RE = re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b")
_WARNED_MISSING = False
_WARNED_ERROR = False


def gh_app_candidates(env=None):
    env = os.environ if env is None else env
    home = env.get("HOME") or env.get("USERPROFILE") or os.path.expanduser("~")
    if not home:
        return []
    return [
        os.path.join(home, ".claude", "skills", "approve-exec", "scripts", "bin", "gh-app"),
        os.path.join(home, ".agents", "skills", "approve-exec", "scripts", "bin", "gh-app"),
        os.path.join(home, "AI-Agent", "Claude", "projects", "Project ClaudeHome", "skills", "approve-exec", "scripts", "bin", "gh-app"),
    ]


def find_gh_app(env=None):
    for candidate in gh_app_candidates(env):
        if os.path.isfile(candidate):
            if os.name == "nt" or os.access(candidate, os.X_OK):
                return candidate
    return None


def sanitize_tokens(text, env=None):
    env = os.environ if env is None else env
    out = _TOKEN_RE.sub("[REDACTED]", str(text or ""))
    for key in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
        val = env.get(key)
        if val and len(val) >= 4:
            out = out.replace(val, "[REDACTED]")
    return out


def _timeout_sec(env, default=60):
    raw = env.get("GH_APP_TIMEOUT_SEC", "")
    if raw:
        try:
            val = float(raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return default


def _warn_missing():
    global _WARNED_MISSING
    if not _WARNED_MISSING:
        _WARNED_MISSING = True
        print("gh_app_missing", file=sys.stderr)


def _warn_error():
    global _WARNED_ERROR
    if not _WARNED_ERROR:
        _WARNED_ERROR = True
        print("gh_app_error", file=sys.stderr)


def run_gh(args, *, check=False, timeout=60, env=None):
    run_env = os.environ if env is None else env
    app_timeout = _timeout_sec(run_env, timeout)

    if run_env.get("GH_TOKEN") or _WARNED_ERROR:
        return subprocess.run(
            ["gh", *args],
            capture_output=True,
            text=True,
            check=check,
            timeout=timeout,
            env=run_env,
        )

    gh_app = find_gh_app(run_env)
    if not gh_app:
        _warn_missing()
        return subprocess.run(
            ["gh", *args],
            capture_output=True,
            text=True,
            check=check,
            timeout=timeout,
            env=run_env,
        )

    cmd = ["sh", gh_app, *args] if os.name == "nt" else [gh_app, *args]
    try:
        if os.name != "nt":
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=run_env,
                start_new_session=True,
            )
            try:
                stdout, stderr = proc.communicate(timeout=app_timeout)
                if proc.returncode == 0:
                    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except OSError:
                    proc.terminate()
                try:
                    proc.wait(timeout=0.2)
                except subprocess.TimeoutExpired:
                    pass
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    proc.kill()
                try:
                    proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    pass
                for stream in (proc.stdout, proc.stderr):
                    if stream is not None:
                        try:
                            stream.close()
                        except OSError:
                            pass
        else:
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                check=False,
                timeout=app_timeout,
                env=run_env,
            )
            if res.returncode == 0:
                return res
    except (OSError, subprocess.TimeoutExpired):
        pass

    _warn_error()
    return subprocess.run(
        ["gh", *args],
        capture_output=True,
        text=True,
        check=check,
        timeout=timeout,
        env=run_env,
    )
