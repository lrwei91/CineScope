"""Mac 周更和补批共用的静默/告警适配器。仅原周更能进入发布链。"""

from __future__ import annotations

import fcntl
import json
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from douban_common import atomic_write_json
from douban_weekly import checkpoint_path, read_checkpoint, verify_checkpoint

# 先登记在途尝试，进程被杀也占用一次。下一次周更开启新窗口。
MAX_ATTEMPTS = 2
BACKOFF = 6 * 3600
COUNT_KEYS = ("limit", "missing", "resumed", "attempted", "resolved", "remaining")
REASONS = {
    "blocked": "访问受限、跳转或需登录验证",
    "timeout": "刷新超时",
    "worker": "探测或抓取进程失败",
    "invalid": "抓取结果缺失或无效",
    "lock": "项目更新锁占用或异常",
    "checkpoint": "进度损坏或与回执不符",
    "runner": "更新流程失败",
    "receipt": "更新回执无效",
}


def quiet_window(now: float) -> bool:
    """防止唤醒后补触发与周更、每日补链或预告片更新相撞。"""
    local = datetime.fromtimestamp(now, ZoneInfo("Asia/Shanghai"))
    return local.hour in (5, 6, 7, 8, 9, 12, 13, 14, 19, 20)


def invoke(root: Path, mode: str, env: dict) -> tuple[int, dict]:
    cmd = [sys.executable, str(root / "scripts/automation/run_update.py"), "--task", "douban-cache"]
    if mode == "weekly":
        cmd.append("--publish")
    else:
        cmd.append("--cache-only")
        if mode == "resume":
            cmd.append("--resume-cache")
    result = subprocess.run(cmd, capture_output=True, text=True, cwd=root,
                            env={**env, "DOUBAN_MATCH_BUDGET": "0"})
    lines = result.stdout.strip().splitlines()
    try:
        payload = json.loads(lines[-1]) if lines else {}
    except ValueError:
        payload = {}
    return result.returncode, payload


def classify(code: int, result: dict, mode: str, path: Path, previous: dict) -> str:
    if (not isinstance(result, dict) or result.get("schema_version") != 1
            or result.get("task") != "douban-cache" or result.get("dry_run") is not False
            or not isinstance(result.get("metrics"), dict)):
        return "receipt"
    metrics, status = result["metrics"], result.get("status")
    if mode == "weekly" and code == 0 and status == "success":
        return "complete" if metrics.get("remaining") == 0 and not path.exists() else "receipt"
    if result.get("published") is not False or result.get("changed_files") != []:
        return "receipt"
    stop = metrics.get("stop")
    if status in ("failed", "partial") and code in (1, 3):
        if stop in ("blocked", "timeout", "invalid", "worker"):
            return stop
        if "update lock" in str(result.get("error")) or "update is running" in str(result.get("error")):
            return "lock"
        if status == "failed":
            return "runner"
    if code == 0 and status == "success" and mode == "resume" and stop == "idle":
        return "idle" if not read_checkpoint(path)["pending"] else "receipt"
    if any(type(metrics.get(k)) is not int or metrics[k] < 0 for k in COUNT_KEYS):
        return "receipt"
    current = read_checkpoint(path)
    if (not path.is_file() or metrics.get("batch") == previous.get("batch")
            or not verify_checkpoint(current, metrics)):
        return "checkpoint"
    resolved = metrics["resolved"]
    newly_saved = sum(1 for key in ("cached", "not_found") for sid, value in current[key].items()
                      if previous[key].get(sid) != value)
    if newly_saved != resolved:
        return "checkpoint"
    if resolved != metrics["attempted"] or resolved > metrics["limit"]:
        return "receipt"
    if (status == "partial" and code == 3 and stop == "limit" and metrics["remaining"] > 0
            and resolved == metrics["limit"] and resolved > 0):
        return "partial"
    if (mode != "weekly" and status == "success" and code == 0
            and stop == "ready" and metrics["remaining"] == 0):
        return "ready"
    return "receipt"


def run(root: Path, mode: str, env: dict) -> int:
    if mode not in {"weekly", "resume", "seed"}:
        raise ValueError("未识别的周更模式")
    path = checkpoint_path(root)
    if mode == "resume" and quiet_window(time.time()):
        return 0
    state = path.with_name("douban-schedule.json")
    if mode == "resume" and not path.exists() and not state.exists():
        return 0
    if state.is_symlink():
        raise ValueError("进度路径异常")
    path.parent.mkdir(parents=True, exist_ok=True)
    lock = path.with_name("douban-schedule.lock")
    with os.fdopen(os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("豆瓣周更调度锁占用")
            return 1
        return run_locked(root, mode, env, path, state)


def run_locked(root: Path, mode: str, env: dict, path: Path, state: Path) -> int:
    now = int(time.time())
    attempt = 1
    record = {"version": 1, "started_at": now, "mode": mode}
    outcome = "checkpoint"
    try:
        last = {}
        if mode == "resume" and state.exists():
            last = json.loads(state.read_text(encoding="utf-8"))
            if (not isinstance(last, dict) or last.get("version") != 1
                    or type(last.get("attempts")) is not int or not 0 <= last["attempts"] <= MAX_ATTEMPTS
                    or type(last.get("retry_after")) is not int or last["retry_after"] < 0):
                raise ValueError("进度格式异常")
            if last["attempts"] >= MAX_ATTEMPTS or now < last["retry_after"]:
                return 0
            attempt += last["attempts"]
        previous = read_checkpoint(path)
        if mode == "resume" and path.exists() and last.get("status") in ("partial", "ready"):
            if not verify_checkpoint(previous, {**last, "batch": last.get("batch", previous.get("batch"))}):
                raise ValueError("上轮落盘证据与调度回执不一致")
        elif mode == "resume" and last.get("status") == "partial":
            raise ValueError("上轮落盘证据缺失")
        if mode == "resume" and not previous["pending"]:
            return 0
        if previous["pending"]:
            record["remaining"] = len(previous["pending"])
        atomic_write_json(state, {**record, "status": "running", "attempts": attempt,
                                  "retry_after": now + BACKOFF, "remaining": len(previous["pending"])})
        outcome = "runner"
        code, result = invoke(root, mode, env)
        record["exit"] = code
        outcome = "checkpoint"
        outcome = classify(code, result, mode, path, previous)
        if isinstance(result, dict) and isinstance(result.get("metrics"), dict):
            metrics = result["metrics"]
            record.update({k: metrics[k] for k in COUNT_KEYS if type(metrics.get(k)) is int})
            if outcome in ("partial", "ready"):
                record["batch"] = metrics["batch"]
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError, RecursionError) as exc:
        record["exception"] = type(exc).__name__

    failed = outcome in REASONS
    if outcome in {"blocked", "checkpoint", "receipt"}:
        attempt = MAX_ATTEMPTS
    finished = int(time.time())
    atomic_write_json(state, {**record, "finished_at": finished, "status": outcome,
                              "attempts": attempt if failed else 0,
                              "retry_after": finished + (BACKOFF if failed else 1800)})
    if failed:
        print(f"豆瓣缓存更新异常：{REASONS[outcome]}，剩余 {record.get('remaining', '未知')}。"
              "详见 .cache/automation/douban-schedule.json")
        return 1
    return 0
