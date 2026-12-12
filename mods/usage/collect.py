#!/usr/bin/env python3
"""Collect live subscription usage & limits for Claude, Codex, and Antigravity.

Outputs a single sanitized JSON object to stdout. Never prints tokens or secrets.
"""

from __future__ import annotations

import concurrent.futures
import getpass
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from typing import Any


def now_unix() -> int:
    return int(time.time())


def clamp_pct(value: float) -> float:
    return max(0.0, min(100.0, round(value, 1)))


def fetch_claude() -> dict[str, Any]:
    token = None
    # 1. macOS Keychain (Claude Code's default store)
    if sys.platform == "darwin":
        try:
            raw = subprocess.check_output(
                [
                    "security",
                    "find-generic-password",
                    "-s",
                    "Claude Code-credentials",
                    "-a",
                    getpass.getuser(),
                    "-w",
                ],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=5,
            ).strip()
            if raw:
                creds = json.loads(raw)
                token = (creds.get("claudeAiOauth") or {}).get("accessToken") or creds.get("accessToken")
        except Exception:
            pass

    # 2. Fallback: $CLAUDE_CONFIG_DIR/.credentials.json or ~/.claude/.credentials.json
    if not token:
        claude_dir = os.path.expanduser(os.environ.get("CLAUDE_CONFIG_DIR", "~/.claude"))
        cred_path = os.path.join(claude_dir, ".credentials.json")
        if os.path.exists(cred_path):
            try:
                with open(cred_path, "r", encoding="utf-8") as f:
                    creds = json.load(f)
                token = (creds.get("claudeAiOauth") or {}).get("accessToken") or creds.get("accessToken")
            except Exception:
                pass

    if not token:
        return {"id": "claude", "name": "Claude", "icon": "icons/claude.svg", "configured": False, "ok": False}

    req = urllib.request.Request(
        "https://api.anthropic.com/api/oauth/usage",
        headers={
            "Authorization": f"Bearer {token}",
            "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": "claude-code/2.1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return {
            "id": "claude",
            "name": "Claude",
            "icon": "icons/claude.svg",
            "ok": False,
            "error": f"HTTP {e.code}",
        }
    except Exception as e:
        return {
            "id": "claude",
            "name": "Claude",
            "icon": "icons/claude.svg",
            "ok": False,
            "error": str(e)[:80],
        }

    windows: list[dict[str, Any]] = []
    five = data.get("five_hour")
    if isinstance(five, dict) and five.get("utilization") is not None:
        used = clamp_pct(float(five.get("utilization_precise") or five["utilization"]))
        windows.append({
            "id": "5h",
            "label": "5h",
            "used_pct": used,
            "remaining_pct": clamp_pct(100.0 - used),
            "resets_at": five.get("resets_at"),
        })

    seven = data.get("seven_day")
    if isinstance(seven, dict) and seven.get("utilization") is not None:
        used = clamp_pct(float(seven.get("utilization_precise") or seven["utilization"]))
        windows.append({
            "id": "7d",
            "label": "7d",
            "used_pct": used,
            "remaining_pct": clamp_pct(100.0 - used),
            "resets_at": seven.get("resets_at"),
        })

    # Include any scoped weekly limits (e.g. model-specific pools) if present
    for lim in data.get("limits") or []:
        if not isinstance(lim, dict):
            continue
        if lim.get("kind") != "weekly_scoped":
            continue
        scope_model = ((lim.get("scope") or {}).get("model") or {}).get("display_name")
        if not scope_model or lim.get("percent") is None:
            continue
        used = clamp_pct(float(lim.get("percent_precise") or lim["percent"]))
        windows.append({
            "id": f"7d-{scope_model.lower()}",
            "label": f"{scope_model} 7d",
            "used_pct": used,
            "remaining_pct": clamp_pct(100.0 - used),
            "resets_at": lim.get("resets_at"),
            "secondary": True,
        })

    extra = data.get("extra_usage") or {}
    note = None
    if extra.get("is_enabled") and extra.get("utilization") is not None:
        note = f"Extra usage {clamp_pct(float(extra['utilization']))}% used"

    return {
        "id": "claude",
        "name": "Claude",
        "icon": "icons/claude.svg",
        "ok": True,
        "fetched_at": now_unix(),
        "windows": windows,
        "note": note,
    }


def _codex_wham_usage() -> dict[str, Any] | None:
    auth_path = os.path.expanduser(os.environ.get("CODEX_HOME", "~/.codex") + "/auth.json")
    if not os.path.exists(auth_path):
        return None
    with open(auth_path, "r", encoding="utf-8") as f:
        auth = json.load(f)
    tokens = auth.get("tokens") or {}
    tok = tokens.get("access_token")
    if not tok:
        return None
    headers = {"Authorization": f"Bearer {tok}", "User-Agent": "codex-cli"}
    if tokens.get("account_id"):
        headers["ChatGPT-Account-Id"] = tokens["account_id"]
    req = urllib.request.Request("https://chatgpt.com/backend-api/wham/usage", headers=headers)
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _codex_app_server_usage() -> dict[str, Any] | None:
    codex_bin = shutil.which("codex")
    if not codex_bin:
        return None
    proc = subprocess.Popen(
        [codex_bin, "app-server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    try:
        assert proc.stdin and proc.stdout
        for msg in (
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"clientInfo": {"name": "herdr-usage", "version": "0.1.0"}}},
            {"jsonrpc": "2.0", "method": "initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "account/rateLimits/read", "params": {}},
        ):
            proc.stdin.write(json.dumps(msg) + "\n")
        proc.stdin.flush()
        deadline = time.time() + 10.0
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            try:
                parsed = json.loads(line)
            except Exception:
                continue
            if parsed.get("id") == 2:
                return parsed.get("result") or {}
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except Exception:
            proc.kill()
    return None


def _parse_codex_window(win: Any, fallback_label: str) -> dict[str, Any] | None:
    if not isinstance(win, dict):
        return None
    used = win.get("used_percent")
    if used is None:
        used = win.get("usedPercent")
    if used is None:
        return None
    used_f = clamp_pct(float(used))
    mins = win.get("limit_window_seconds")
    if mins is not None:
        mins = int(mins) // 60
    else:
        mins = win.get("windowDurationMins") or win.get("window_duration_mins") or win.get("window_minutes")
    if mins == 300:
        label = "5h"
    elif mins == 10080:
        label = "7d"
    elif mins:
        label = f"{mins // 60}h" if mins < 1440 else f"{mins // 1440}d"
    else:
        label = fallback_label
    reset_at = win.get("reset_at") or win.get("resetsAt") or win.get("resets_at")
    return {
        "id": label,
        "label": label,
        "used_pct": used_f,
        "remaining_pct": clamp_pct(100.0 - used_f),
        "resets_at": reset_at,
    }


def fetch_codex() -> dict[str, Any]:
    auth_path = os.path.expanduser(os.environ.get("CODEX_HOME", "~/.codex") + "/auth.json")
    has_auth = os.path.exists(auth_path)
    has_bin = bool(shutil.which("codex"))
    if not has_auth and not has_bin:
        return {"id": "codex", "name": "Codex", "icon": "icons/codex.svg", "configured": False, "ok": False}

    data = None
    err = None
    if has_auth:
        try:
            data = _codex_wham_usage()
        except Exception as e:
            err = str(e)[:80]

    # Fallback to codex app-server (handles OAuth token refresh automatically)
    if data is None and has_bin:
        try:
            app_data = _codex_app_server_usage()
            if app_data:
                rl = app_data.get("rateLimits") or {}
                data = {
                    "plan_type": rl.get("planType"),
                    "rate_limit": {
                        "primary_window": rl.get("primary"),
                        "secondary_window": rl.get("secondary"),
                    }
                    if (rl.get("primary") or rl.get("secondary"))
                    else None,
                    "credits": rl.get("credits"),
                    "spend_control": {"reached": rl.get("spendControlReached", False)},
                }
        except Exception as e:
            err = err or str(e)[:80]

    if data is None:
        if not has_auth and not err:
            return {"id": "codex", "name": "Codex", "icon": "icons/codex.svg", "configured": False, "ok": False}
        return {
            "id": "codex",
            "name": "Codex",
            "icon": "icons/codex.svg",
            "ok": False,
            "error": err or "Not signed in",
        }

    plan = data.get("plan_type") or ""
    windows: list[dict[str, Any]] = []
    rl = data.get("rate_limit")
    if isinstance(rl, dict):
        for key, fallback in (("primary_window", "5h"), ("secondary_window", "7d")):
            w = _parse_codex_window(rl.get(key), fallback)
            if w:
                windows.append(w)

    credits = data.get("credits") or {}
    spend = data.get("spend_control") or {}
    status_text = None
    if not windows:
        if credits.get("unlimited"):
            status_text = "Unlimited"
        elif spend.get("reached"):
            status_text = "Spend limit reached"
        else:
            bal = credits.get("balance")
            if bal and str(bal) not in ("0", "0.0", "0.00"):
                status_text = f"No fixed window · {bal} credits"
            else:
                status_text = "No fixed window · OK"

    return {
        "id": "codex",
        "name": "Codex",
        "icon": "icons/codex.svg",
        "plan": plan or None,
        "ok": True,
        "fetched_at": now_unix(),
        "windows": windows,
        "status_text": status_text,
    }


def fetch_antigravity() -> dict[str, Any]:
    agy_bin = shutil.which("agy") or os.path.expanduser("~/.local/bin/agy")
    if not agy_bin or not os.path.exists(agy_bin):
        return {
            "id": "antigravity",
            "name": "Antigravity",
            "icon": "icons/antigravity.svg",
            "configured": False,
            "ok": False,
        }

    try:
        out = subprocess.check_output(
            [agy_bin, "usage", "--json"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=15,
        )
        parsed = json.loads(out)
    except subprocess.CalledProcessError:
        return {
            "id": "antigravity",
            "name": "Antigravity",
            "icon": "icons/antigravity.svg",
            "configured": False,
            "ok": False,
        }
    except Exception as e:
        return {
            "id": "antigravity",
            "name": "Antigravity",
            "icon": "icons/antigravity.svg",
            "ok": False,
            "error": str(e)[:80],
        }

    groups = ((parsed.get("command") or {}).get("data") or {}).get("groups") or []
    windows: list[dict[str, Any]] = []
    group_short = {
        "Gemini Models": "Gemini",
        "Claude and GPT models": "3P",
    }
    window_short = {
        "5h": "5h",
        "weekly": "7d",
    }
    for group in groups:
        gname = group_short.get(group.get("name", ""), group.get("name", ""))
        buckets = group.get("buckets") or []
        # Sort 5h before weekly
        buckets = sorted(buckets, key=lambda b: 0 if b.get("window") == "5h" else 1)
        for b in buckets:
            frac = b.get("remaining_fraction")
            if frac is None:
                continue
            rem = clamp_pct(float(frac) * 100.0)
            used = clamp_pct(100.0 - rem)
            wlabel = window_short.get(b.get("window", ""), b.get("window", ""))
            windows.append({
                "id": b.get("id") or f"{gname}-{wlabel}",
                "label": f"{gname} {wlabel}".strip(),
                "used_pct": used,
                "remaining_pct": rem,
                "resets_at": b.get("reset_time"),
                "secondary": gname == "3P",
            })

    return {
        "id": "antigravity",
        "name": "Antigravity",
        "icon": "icons/antigravity.svg",
        "ok": True,
        "fetched_at": now_unix(),
        "windows": windows,
    }


def main() -> None:
    skip: set[str] = set()
    if "--skip" in sys.argv:
        idx = sys.argv.index("--skip")
        if idx + 1 < len(sys.argv):
            skip = {s.strip() for s in sys.argv[idx + 1].split(",") if s.strip()}

    fetchers = {
        "claude": fetch_claude,
        "antigravity": fetch_antigravity,
        "codex": fetch_codex,
    }
    results: dict[str, dict[str, Any]] = {}
    active = {k: fn for k, fn in fetchers.items() if k not in skip}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(active))) as pool:
        futs = {pool.submit(fn): key for key, fn in active.items()}
        for fut in concurrent.futures.as_completed(futs):
            key = futs[fut]
            try:
                res = fut.result()
                results[res["id"]] = res
            except Exception as e:
                results[key] = {"id": key, "name": key.title(), "ok": False, "error": str(e)[:80]}

    order = ["claude", "antigravity", "codex"]
    providers = []
    for k in order:
        if k in results:
            if results[k].get("configured", True):
                providers.append(results[k])
        elif k in skip:
            providers.append({"id": k, "name": k.title(), "ok": False, "error": "Backoff active"})

    payload = {
        "fetched_at": now_unix(),
        "providers": providers,
    }
    sys.stdout.write(json.dumps(payload))


if __name__ == "__main__":
    main()
