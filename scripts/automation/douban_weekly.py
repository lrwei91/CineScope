"""豆瓣周更的持久队列。只有 runner 在更新锁内保存跨 staging 的进度。"""

from __future__ import annotations

import json
import secrets
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from douban_common import (
    DEFAULT_SUBJECT_CACHE_TTL_DAYS,
    assert_staging_output_root,
    atomic_write_json,
    is_ascii_digits,
    is_subject_cache_fresh,
    resolve_project_suggest_cache_path,
    resolve_subject_cache_dir,
    resolve_suggest_cache_path,
)
from douban_probe_404 import AccessBlocked, delete_ids_from_json, get_missing_ids_from_json


@dataclass(frozen=True)
class Limits:
    limit: int
    chunk_size: int
    seconds: int

    @classmethod
    def from_env(cls, env: dict[str, str]) -> Limits:
        def positive(key: str, default: int) -> int:
            raw = env.get(key, str(default)).strip()
            if not raw.isascii() or not raw.isdigit() or not 0 < int(raw) <= sys.maxsize:
                raise ValueError(f"{key} 必须是正整数")
            return int(raw)

        return cls(
            positive("DOUBAN_CACHE_LIMIT", 100),
            positive("DOUBAN_CACHE_CHUNK_SIZE", 10),
            positive("DOUBAN_CACHE_BUDGET_SECONDS", 1500),
        )


class IncompleteRefresh(RuntimeError):
    def __init__(self, metrics: dict[str, Any], reason: str, *, stop: str):
        self.metrics = {**metrics, "stop": stop}
        self.status = "partial" if metrics["resolved"] or stop == "timeout" else "failed"
        super().__init__(f"豆瓣缓存{'部分进度' if self.status == 'partial' else '刷新失败'}"
                         f"（{reason}），本次处理 {metrics['attempted']}，解决 {metrics['resolved']}，"
                         f"尚余 {metrics['remaining']}，已保存队列，未发布")


def checkpoint_path(root: Path) -> Path:
    path = root.resolve()
    for part in (".cache", "automation", "douban-weekly.json"):
        path /= part
        if path.is_symlink():
            raise ValueError("拒绝通过符号链接读写豆瓣周更进度")
    return path


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def read_checkpoint(path: Path) -> dict:
    if not path.exists():
        return {"pending": [], "cached": {}, "not_found": {}}
    state = _read_json(path)
    if not isinstance(state, dict) or state.get("version") != 1:
        raise ValueError("豆瓣周更进度格式错误")
    pending, cached, removed = (state.get(key) for key in ("pending", "cached", "not_found"))
    if (not isinstance(pending, list) or not isinstance(cached, dict) or not isinstance(removed, dict)
            or not all(isinstance(sid, str) and is_ascii_digits(sid) and sid == sid.strip()
                       for sid in [*pending, *cached, *removed])):
        raise ValueError("豆瓣周更进度含非法队列")
    state["pending"] = list(dict.fromkeys(pending))
    if set(pending) & (cached.keys() | removed.keys()) or cached.keys() & removed.keys():
        raise ValueError("豆瓣周更进度含重复 ID")
    return state


def verify_checkpoint(state: dict, metrics: dict) -> bool:
    """核对本轮回执与实际落盘的同一批结果，不能仅相信退出码。"""
    cached, removed = state["cached"], state["not_found"]
    now = datetime.now(timezone.utc)
    return bool(
        state.get("batch") and state["batch"] == metrics.get("batch")
        and len(state["pending"]) == metrics["remaining"]
        and len(cached) + len(removed) == metrics["resumed"] + metrics["resolved"]
        and len(cached) + len(removed) + len(state["pending"]) == metrics["missing"]
        and all(_valid_movie(entry, sid, historical=True) for sid, entry in cached.items())
        and all((stamp := _timestamp(raw)) and stamp <= now for raw in removed.values())
    )


def _valid_movie(entry: Any, sid: str, *, historical: bool = False) -> bool:
    # 跨周的抓取结果可以作为历史缓存供编目回退，绝不重置 fetched_at 或延长正式缓存 TTL。
    try:
        ttl = datetime.max.toordinal() if historical else DEFAULT_SUBJECT_CACHE_TTL_DAYS
        if (not isinstance(entry, dict) or entry.get("kind", "movie") != "movie"
                or entry.get("blocked_status") is not None
                or not is_subject_cache_fresh(entry, sid, ttl_days=ttl)):
            return False
        json.dumps(entry, ensure_ascii=False, allow_nan=False).encode()
        return True
    except (ValueError, OverflowError, RecursionError):
        return False


def _read_movie(path: Path, sid: str, *, historical: bool = False) -> dict | None:
    if path.is_symlink() or not path.is_file():
        return None
    try:
        entry = _read_json(path)
    except (ValueError, RecursionError):
        return None
    return entry if _valid_movie(entry, sid, historical=historical) else None


def _timestamp(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        value = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def missing_movies(staging: Path, project: Path) -> list[str]:
    catalog = staging / "json" / "movie_cn_complete.json"
    data = _read_json(catalog)
    if not isinstance(data, dict) or not isinstance(data.get("movies"), list):
        raise ValueError("movie_cn_complete.json 缺少 movies 列表")
    return get_missing_ids_from_json(
        catalog, staging / ".cache/douban/subjects/movie",
        fallback_cache_dir=resolve_subject_cache_dir("movie", project_root=project),
    )


def run_cycle(
    staging: Path, project: Path, checkpoint: Path, limits: Limits,
    process: Callable[[list[str], float], list[str]], *, cache_only: bool = False,
) -> dict[str, Any]:
    """按 ID 轮转，分段确认结果，全部解决后才向本次 staging 回放缓存与 404。"""
    deadline = time.monotonic() + limits.seconds
    complete = staging / "json/movie_cn_complete.json"
    latest = staging / "json/movie_cn_latest.json"
    subjects = resolve_subject_cache_dir("movie", output_root=staging, project_root=project, for_write=True)
    suggest = resolve_suggest_cache_path(output_root=staging, project_root=project, for_write=True)
    assert_staging_output_root(staging, project, target_paths=(complete, latest, subjects, suggest))
    missing = missing_movies(staging, project)
    state = read_checkpoint(checkpoint)
    previous, saved, removed = state["pending"], state["cached"], state["not_found"]
    formal = resolve_subject_cache_dir("movie", project_root=project)
    cached, not_found = {}, {}
    for sid in missing:
        if sid not in saved and sid not in removed:
            continue
        # 新一轮以当前基线为准，已下架、已变更链接或另有新鲜缓存的 ID 不再回放。
        old = _read_movie(formal / f"{sid}.json", sid, historical=True)
        old_time = _timestamp(old["fetched_at"]) if old else None
        if _valid_movie(saved.get(sid), sid, historical=True):
            entry = saved[sid]
            if not old_time or old_time <= _timestamp(entry["fetched_at"]):
                cached[sid] = entry
        elif sid in removed:
            observed = _timestamp(removed[sid])
            if observed and observed <= datetime.now(timezone.utc) and (not old_time or old_time < observed):
                not_found[sid] = removed[sid]

    unresolved = set(missing) - cached.keys() - not_found.keys()
    pending = [sid for sid in dict.fromkeys([*previous, *missing]) if sid in unresolved]
    metrics = {"batch": secrets.token_hex(16), "limit": limits.limit, "missing": len(missing), "resumed": len(cached) + len(not_found),
               "attempted": 0, "resolved": 0, "remaining": len(pending)}

    def save(queue: list[str]) -> None:
        atomic_write_json(checkpoint, {
            "version": 1, "batch": metrics["batch"], "pending": queue,
            "cached": cached, "not_found": not_found,
        })

    # 固定本次候选，失败项只能在后续调用重试。先轮转落盘，即使本段被 SIGKILL 也不堵住队首。
    selected = pending[:limits.limit]
    for start in range(0, len(selected), limits.chunk_size):
        if time.monotonic() >= deadline:
            save(pending)
            raise IncompleteRefresh(metrics, "时间预算耗尽", stop="timeout")
        chunk = selected[start:start + limits.chunk_size]
        # 中断时无法确定段内已走到哪一条。预先轮转一位，即便反复卡在第一条也能换队首。
        rotated = pending[1:] + pending[:1]
        save(rotated)
        metrics["attempted"] += len(chunk)
        stop = ""
        try:
            absent = process(chunk, deadline)
            if not isinstance(absent, list) or any(sid not in chunk for sid in absent):
                raise ValueError("豆瓣探测返回了本段以外的 404")
            for sid in absent:
                not_found[sid] = datetime.now(timezone.utc).isoformat()
        except (subprocess.TimeoutExpired, TimeoutError):
            reason, stop = "时间预算耗尽", "timeout"
        except AccessBlocked:
            reason, stop = "访问受限或需登录验证", "blocked"
        except (RuntimeError, OSError, subprocess.SubprocessError) as exc:
            print(f"豆瓣抓取段失败: {exc}", file=sys.stderr)
            reason, stop = "抓取子任务失败", "worker"

        for sid in chunk:
            path = subjects / f"{sid}.json"
            assert_staging_output_root(staging, project, target_paths=(path,))
            entry = _read_movie(path, sid)
            if entry and sid not in not_found:
                cached[sid] = entry
            elif path.exists():
                # 工具只在独立 staging 内工作。坏结果不得被后续编目当作新缓存读取。
                path.unlink()
        queue = rotated if stop in {"timeout", "blocked"} else pending[len(chunk):] + chunk
        pending = [sid for sid in queue if sid not in cached and sid not in not_found]
        metrics.update(remaining=len(pending), resolved=len(unresolved) - len(pending))
        save(pending)
        print(f"豆瓣周更 本次解决 {metrics['resolved']}，剩余 {len(pending)}", file=sys.stderr, flush=True)
        if stop:
            raise IncompleteRefresh(metrics, reason, stop=stop)
        if any(sid in pending for sid in chunk):
            raise IncompleteRefresh(metrics, "本段存在无效或缺失缓存", stop="invalid")

    if pending:
        raise IncompleteRefresh(metrics, "达到单轮上限", stop="limit")

    if cache_only:
        save([])
        return {**metrics, "stop": "ready"}

    for sid, entry in cached.items():
        target = subjects / f"{sid}.json"
        assert_staging_output_root(staging, project, target_paths=(target,))
        atomic_write_json(target, entry)
    if not_found:
        delete_ids_from_json(
            list(not_found), complete, latest, suggest_cache_path=suggest,
            suggest_cache_read_path=suggest if suggest.exists() else resolve_project_suggest_cache_path(project),
        )
    metrics.update(cached=len(cached), not_found=len(not_found))
    return metrics
