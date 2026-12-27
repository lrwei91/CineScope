#!/usr/bin/env python3
"""Canonical CineScope data-task runner.

All data tasks run against an external staged copy of ``json/`` outside the
repository root. Only a validated run is promoted to the working tree and
persisted to local ``.cache/douban/``; ``--dry-run`` always discards staged
output without mutating the repository or local cache.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import AbstractContextManager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import (  # noqa: E402
    assert_staging_output_root,
    atomic_write_bytes,
    has_control_chars,
    is_ascii_digits,
    resolve_path_under_root,
)
from trailer_report import diff_trailers, snapshot  # noqa: E402
from douban_weekly import (  # noqa: E402
    AccessBlocked, IncompleteRefresh, Limits, checkpoint_path, read_checkpoint, run_cycle,
)


PROJECT_ROOT = Path(__file__).resolve().parents[2]
CACHE_ROOT = PROJECT_ROOT / ".cache" / "automation"
LOCK_PATH = CACHE_ROOT / "update.lock"
PUBLISH_PATHS: tuple[str, ...] = ("json", "posters")
ALLOW_UNRELATED_WORKTREE_CHANGES_TASKS = frozenset(
    {"tv-status", "douban-cache", "douban-match", "trailers"}
)
# 本机调度器的共享重试策略在 ~/.hermes/scripts/lib/git_helpers.py；
# 没有它的环境（如 GitHub Actions）走下面的内置兜底实现。
FETCH_TIMEOUT_SECONDS = 45  # 单次 fetch 超时（冷启动实测可到 ~20s，15s 太紧）
SSH_DIAGNOSIS_TIMEOUT_SECONDS = 8  # fetch 失败后补一次 ssh 探测，超时不影响主流程
FALLBACK_RETRY_ATTEMPTS = 3
FALLBACK_RETRY_DELAY_SECONDS = 5
FALLBACK_FETCH_TIMEOUT_SECONDS = 60
FALLBACK_PUSH_TIMEOUT_SECONDS = 60
CONFLICT_PREVIEW_LIMIT = 5
TASK_TIMEOUTS: dict[str, int] = {
    "full": 2400,
    "tv-status": 900,
    "douban-cache": 3600,
    "douban-match": 21600,
    "trailers": 600,
}
COMMIT_MESSAGES: dict[str, str] = {
    "full": "chore: 每日数据更新",
    "tv-status": "chore: 同步国产剧状态",
    "douban-cache": "chore: 每周豆瓣缓存更新",
    "douban-match": "chore: 补齐豆瓣链接与封面",
    "trailers": "chore: 增量刷新国产影视预告片",
}

# 单轮补链预算：TMDB 回捞条目量大，靠每周小批量推进，避免一次性长跑限流。
DOUBAN_MATCH_BUDGET_DEFAULT = 150
DOUBAN_MATCH_BUDGET = os.environ.get("DOUBAN_MATCH_BUDGET", str(DOUBAN_MATCH_BUDGET_DEFAULT))
DOUBAN_MATCH_CATEGORIES = os.environ.get(
    "DOUBAN_MATCH_CATEGORIES", "movie_cn,tv_cn,tv_jp,tv_kr,tv_us"
)
TRAILER_CATEGORIES_DEFAULT = "movie_cn,tv_cn"
# 本机周更代理限制 3300 秒，给校验、远端复核及发布留出 600 秒。
WEEKLY_GENERATION_SECONDS = 2700


def load_project_env(env: dict[str, str], *, project_root: Path | None = None) -> None:
    """把仓库 .env 里的键补进任务环境。

    cron/launchd 环境没有 shell profile，读不到 TMDB_API_KEY 时
    `generate_douban_catalog.mjs` 会退化成只用豆瓣集合重建，把 TMDB 回捞的
    历史剧集整批冲掉（2026-10-31 tv_cn 989→365）。
    """
    base = project_root if project_root is not None else PROJECT_ROOT
    env_path = base / ".env"
    try:
        lines = env_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, _, value = stripped.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in env:
            env[key] = value


def task_timeout(task: str) -> int:
    """回捞/限流排查时可用 TASK_TIMEOUT_SECONDS 覆盖单任务超时。"""
    override = os.environ.get("TASK_TIMEOUT_SECONDS", "").strip()
    if override.isdigit():
        return int(override)
    return TASK_TIMEOUTS[task]


def resolve_staging_base_dir(*, project_root: Path | None = None) -> Path:
    """返回位于受保护仓库之外的独立 staging 根目录（支持 CINESCOPE_STAGING_BASE_DIR 覆盖）。"""
    override = os.environ.get("CINESCOPE_STAGING_BASE_DIR", "").strip()
    base = Path(override).resolve() if override else (Path(tempfile.gettempdir()) / "cinescope-staging").resolve()
    effective_project = (project_root if project_root is not None else PROJECT_ROOT).resolve()
    assert_staging_output_root(base, effective_project)
    return base


def _douban_match_budget() -> int:
    """``DOUBAN_MATCH_BUDGET=0`` 表示周更跳过补链；``douban-match`` 显式 0 预算走本地缓存补链。"""
    raw = str(os.environ.get("DOUBAN_MATCH_BUDGET", DOUBAN_MATCH_BUDGET)).strip()
    if not raw:
        return DOUBAN_MATCH_BUDGET_DEFAULT
    try:
        value = int(raw)
        return value if value >= 0 else DOUBAN_MATCH_BUDGET_DEFAULT
    except ValueError:
        return DOUBAN_MATCH_BUDGET_DEFAULT


class UpdateLock(AbstractContextManager):
    def __init__(self, path: Path | None = None) -> None:
        self.path = path if path is not None else LOCK_PATH
        self.acquired = False
        self._owner_pid = os.getpid()

    def _remove_stale_lock(self) -> None:
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
            pid = payload.get("pid")
            if type(pid) is not int:
                raise ValueError("missing lock PID")
        except FileNotFoundError:
            return
        except (OSError, ValueError, TypeError, AttributeError) as exc:
            # 另一个进程可能刚创建锁，还没来得及写 PID。不能把空锁当死锁。
            raise RuntimeError("invalid CineScope update lock") from exc
        if pid <= 0 or pid > 2**31 - 1 or self.path.is_symlink():
            raise RuntimeError("invalid CineScope update lock")
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            self.path.unlink(missing_ok=True)
        except PermissionError:
            return

    def __enter__(self) -> UpdateLock:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        for attempt in range(2):
            try:
                descriptor = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                    json.dump(
                        {"pid": self._owner_pid, "started_at": datetime.now(timezone.utc).isoformat()},
                        handle,
                    )
                self.acquired = True
                return self
            except FileExistsError:
                if attempt == 0:
                    self._remove_stale_lock()
                    continue
                raise RuntimeError(f"another CineScope update is running ({self.path})")
        raise RuntimeError(f"could not acquire update lock ({self.path})")

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> bool:
        if self.acquired:
            try:
                payload = json.loads(self.path.read_text(encoding="utf-8"))
                holder_pid = int(payload.get("pid", 0))
            except (OSError, ValueError, json.JSONDecodeError, TypeError):
                holder_pid = self._owner_pid
            if holder_pid == self._owner_pid:
                self.path.unlink(missing_ok=True)
            self.acquired = False
        return False


def run_command(args: list[str], *, env: dict[str, str], timeout: float) -> None:
    """运行子命令，过程日志统一输出到 stderr，确保 stdout 末行 JSON 契约不被污染。"""
    segment = "--segment" in args
    command = " ".join(args[:args.index("--segment")] if segment else args)
    print(f"+ {command}", file=sys.stderr, flush=True)
    if segment and os.name == "posix":
        # 终止整段（包括 scraper），不能让过期子进程在释放锁后继续抓取。
        with subprocess.Popen(args, cwd=PROJECT_ROOT, env=env, stdout=sys.stderr, start_new_session=True) as proc:
            try:
                code = proc.wait(timeout=timeout)
            except BaseException:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                raise
    else:
        code = subprocess.run(args, cwd=PROJECT_ROOT, env=env, stdout=sys.stderr, timeout=timeout).returncode
    if segment and code == 4:
        raise AccessBlocked("豆瓣页面拒绝访问")
    if code != 0:
        raise RuntimeError(f"command failed ({code}): {command}")


def file_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _validate_publish_relative_path(relative_path: str) -> Path:
    """校验待发布路径严格归属 PUBLISH_PATHS（json/、posters/）白名单，杜绝越界与 .cache/ 夹带。"""
    if not isinstance(relative_path, str) or not relative_path or has_control_chars(relative_path):
        raise ValueError(f"非法发布路径: {relative_path!r}")
    if "\\" in relative_path:
        raise ValueError(f"发布路径禁止反斜杠: {relative_path!r}")
    rel = Path(relative_path)
    if rel.is_absolute() or not rel.parts or rel.parts[0] not in PUBLISH_PATHS:
        raise ValueError(f"拒绝发布非白名单路径: {relative_path}")
    if any(part in {".", "..", ""} for part in rel.parts):
        raise ValueError(f"拒绝越界发布路径: {relative_path}")
    if len(rel.parts) < 2:
        raise ValueError(f"发布路径必须指向具体文件: {relative_path}")
    return rel


def collect_changed_files(staged_root: Path, *, project_root: Path | None = None) -> list[str]:
    base_project = (project_root if project_root is not None else PROJECT_ROOT).resolve()
    resolved_staged = staged_root.resolve()
    changed: list[str] = []
    for top_level in PUBLISH_PATHS:
        source_root = resolved_staged / top_level
        if not source_root.exists() or source_root.is_symlink():
            continue
        for source in source_root.rglob("*"):
            if source.is_symlink() or not source.is_file():
                continue
            resolved_source = source.resolve()
            if not resolved_source.is_relative_to(resolved_staged / top_level):
                continue
            relative = source.relative_to(resolved_staged)
            rel_posix = relative.as_posix()
            _validate_publish_relative_path(rel_posix)
            destination = base_project / relative
            if not destination.exists() or file_digest(source) != file_digest(destination):
                changed.append(rel_posix)
    return sorted(changed)


def copy_tracked_json_baseline(staged_root: Path, *, project_root: Path | None = None) -> None:
    """Copy only Git-tracked JSON files into staging.

    The worktree may contain editor/cloud-provider leftovers under ``json/``.
    They are not part of the catalog baseline and can even be temporarily
    unreadable, so copying the whole directory is unsafe.
    """
    base_project = (project_root if project_root is not None else PROJECT_ROOT).resolve()
    result = subprocess.run(
        ["git", "ls-files", "-z", "--", "json"],
        cwd=base_project,
        capture_output=True,
        check=True,
        timeout=30,
    )
    for encoded_path in result.stdout.split(b"\0"):
        if not encoded_path:
            continue
        relative = Path(os.fsdecode(encoded_path))
        if relative.is_absolute() or ".." in relative.parts or not relative.parts or relative.parts[0] != "json":
            raise RuntimeError(f"invalid tracked JSON path: {relative}")
        source = base_project / relative
        if not source.is_file():
            raise RuntimeError(f"tracked JSON file is missing: {relative}")
        destination = staged_root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)


def _assert_no_symlink_components(base: Path, parts: tuple[str, ...], *, label: str) -> Path:
    cursor = base
    for part in parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise RuntimeError(f"refusing {label} through symlink: {cursor}")
    return cursor


def promote(staged_root: Path, changed_files: list[str], *, project_root: Path | None = None) -> None:
    base_project = (project_root if project_root is not None else PROJECT_ROOT).resolve()
    resolved_staged = staged_root.resolve()
    for relative_path in changed_files:
        rel = _validate_publish_relative_path(relative_path)
        # 解引用前逐级拒绝 staged 源侧与目标侧的符号链接（含内部软链重定向）
        _assert_no_symlink_components(Path(staged_root), rel.parts, label="to promote symlink source")
        _assert_no_symlink_components(base_project, rel.parts, label="to promote over symlink")
        source = resolve_path_under_root(resolved_staged, *rel.parts)
        if source is None or not source.is_file():
            raise RuntimeError(f"invalid staged publish source: {relative_path}")
        destination = base_project / rel
        destination_resolved = destination.parent.resolve() / destination.name
        if not destination_resolved.is_relative_to(base_project / rel.parts[0]):
            raise RuntimeError(f"destination escapes publish root: {relative_path}")
        atomic_write_bytes(destination, source.read_bytes())


def persist_staged_douban_cache(
    staged_root: Path,
    *,
    project_root: Path | None = None,
) -> list[str]:
    """校验通过后原子持久化 staging ``.cache/douban/``（及 ``.cache/bilibili/``）到项目本地（绝不入 Git）。"""
    base_project = (project_root if project_root is not None else PROJECT_ROOT).resolve()
    resolved_staged = staged_root.resolve()
    persisted: list[str] = []

    def _safe_cache_target(*parts: str) -> Path:
        target = base_project.joinpath(*parts)
        if target.is_symlink():
            raise RuntimeError(f"refusing to overwrite symlink cache file: {target}")
        resolved_parent = target.parent.resolve()
        if not (resolved_parent / target.name).is_relative_to(base_project / ".cache"):
            raise RuntimeError(f"cache target escapes .cache/: {target}")
        return target

    staged_cache_root = resolved_staged / ".cache" / "douban"
    if staged_cache_root.exists() and not staged_cache_root.is_symlink():
        staged_suggest = staged_cache_root / "suggest_matches.json"
        if staged_suggest.is_file() and not staged_suggest.is_symlink():
            target_suggest = _safe_cache_target(".cache", "douban", "suggest_matches.json")
            atomic_write_bytes(target_suggest, staged_suggest.read_bytes())
            persisted.append(".cache/douban/suggest_matches.json")

        staged_subjects = staged_cache_root / "subjects"
        if staged_subjects.is_dir() and not staged_subjects.is_symlink():
            for media in ("movie", "tv"):
                media_dir = staged_subjects / media
                if not media_dir.is_dir() or media_dir.is_symlink():
                    continue
                for entry in sorted(media_dir.iterdir(), key=lambda p: p.name):
                    if entry.is_symlink() or not entry.is_file():
                        continue
                    if entry.suffix != ".json" or not is_ascii_digits(entry.stem):
                        continue
                    target_file = _safe_cache_target(".cache", "douban", "subjects", media, entry.name)
                    atomic_write_bytes(target_file, entry.read_bytes())
                    persisted.append(f".cache/douban/subjects/{media}/{entry.name}")

    staged_bili_root = resolved_staged / ".cache" / "bilibili"
    if staged_bili_root.is_dir() and not staged_bili_root.is_symlink():
        for entry in sorted(staged_bili_root.iterdir(), key=lambda p: p.name):
            if entry.is_symlink() or not entry.is_file() or entry.suffix != ".json":
                continue
            target_bili = _safe_cache_target(".cache", "bilibili", entry.name)
            atomic_write_bytes(target_bili, entry.read_bytes())
            persisted.append(f".cache/bilibili/{entry.name}")

    return persisted


def publish_allows_unrelated_worktree_changes(task: str) -> bool:
    return task in ALLOW_UNRELATED_WORKTREE_CHANGES_TASKS


def load_shared_git_helpers() -> Any:
    """Return the local scheduler's shared git policy module, or None off-host."""
    helper_dir = Path.home() / ".hermes" / "scripts" / "lib"
    if not helper_dir.is_dir():
        return None
    if str(helper_dir) not in sys.path:
        sys.path.insert(0, str(helper_dir))
    try:
        import git_helpers
    except ImportError:
        return None
    return git_helpers


def fetch_origin_with_retry() -> bool:
    """Fetch origin with retries; shared policy locally, inline fallback on CI."""
    helpers = load_shared_git_helpers()
    if helpers is not None:
        return bool(helpers.safe_fetch(PROJECT_ROOT, timeout=FETCH_TIMEOUT_SECONDS))
    return _fetch_origin_fallback()


def _fetch_origin_fallback() -> bool:
    for attempt in range(1, FALLBACK_RETRY_ATTEMPTS + 1):
        try:
            result = subprocess.run(
                ["git", "fetch", "origin", "main"],
                cwd=PROJECT_ROOT,
                capture_output=True,
                text=True,
                timeout=FALLBACK_FETCH_TIMEOUT_SECONDS,
            )
            if result.returncode == 0:
                return True
        except subprocess.TimeoutExpired:
            pass
        if attempt < FALLBACK_RETRY_ATTEMPTS:
            time.sleep(FALLBACK_RETRY_DELAY_SECONDS * attempt)
    return False


def _remote_ssh_host() -> str | None:
    """从 origin 地址里取主机名；本地路径或解析失败时返回 None。"""
    try:
        result = subprocess.run(
            ["git", "config", "--get", "remote.origin.url"],
            cwd=PROJECT_ROOT,
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    url = (result.stdout or "").strip()
    match = re.match(r"^(?:ssh://)?(?:[\w.-]+@)?([^/:]+)[/:]", url)
    return match.group(1) if match else None


def _diagnose_fetch_failure() -> str:
    """fetch 失败时补一句可行动的原因，区分链路问题和凭据问题。"""
    host = _remote_ssh_host()
    if not host:
        return "无法从 origin 地址解析主机名，先检查 git remote 配置"
    try:
        probe = subprocess.run(
            [
                "ssh",
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                f"ConnectTimeout={SSH_DIAGNOSIS_TIMEOUT_SECONDS}",
                f"git@{host}",
            ],
            capture_output=True,
            text=True,
            timeout=SSH_DIAGNOSIS_TIMEOUT_SECONDS + 4,
        )
    except subprocess.TimeoutExpired:
        return "SSH 探测超时，链路（含本机代理）不可用，不是凭据问题"
    except OSError as exc:
        return f"SSH 无法启动（{exc.__class__.__name__}），先查本机 ssh 与代理"
    text = f"{probe.stdout}\n{probe.stderr}".lower()
    if "successfully authenticated" in text:
        return "SSH 认证正常，远端暂时不可达，稍后重试即可"
    if "permission denied" in text or "publickey" in text:
        return "SSH 公钥被拒，检查本机密钥与远端授权"
    if "could not resolve" in text or "name or service not known" in text:
        return "域名解析失败，检查本机网络与 DNS"
    if "connection refused" in text:
        return "端口被拒，检查本机代理是否在运行"
    return "连不上远端，检查本机网络与代理"


def _fetch_failure_message(prefix: str) -> str:
    return f"{prefix}（诊断：{_diagnose_fetch_failure()}）"


def _assert_on_main_branch() -> None:
    branch = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    current = (branch.stdout or "").strip()
    if current != "main":
        raise RuntimeError(f"--publish must run on main branch (current: {current or 'detached'}); refusing publish")


def _assert_no_staged_changes() -> None:
    staged = subprocess.run(
        ["git", "diff", "--cached", "--name-only"],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    entries = [line.strip() for line in (staged.stdout or "").splitlines() if line.strip()]
    if entries:
        preview = ", ".join(entries[:CONFLICT_PREVIEW_LIMIT])
        raise RuntimeError(
            f"--publish refuses to run with pre-staged index changes ({preview}); unstage or commit them first"
        )


def _current_head_sha() -> str:
    result = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    return (result.stdout or "").strip()


def _merge_in_progress() -> bool:
    """True when a merge was already underway before this run touched git (supports worktrees)."""
    dot_git = PROJECT_ROOT / ".git"
    if dot_git.is_dir():
        return (dot_git / "MERGE_HEAD").exists()
    if dot_git.is_file():
        try:
            text = dot_git.read_text(encoding="utf-8").strip()
            if text.startswith("gitdir:"):
                git_dir = Path(text.split(":", 1)[1].strip())
                if not git_dir.is_absolute():
                    git_dir = (PROJECT_ROOT / git_dir).resolve()
                return (git_dir / "MERGE_HEAD").exists()
        except OSError:
            return False
    return False


def _origin_relation() -> str:
    """Classify HEAD vs origin/main: equal / local_ahead / remote_ahead / diverged."""
    remote_is_ancestor = subprocess.run(
        ["git", "merge-base", "--is-ancestor", "origin/main", "HEAD"],
        cwd=PROJECT_ROOT,
        timeout=30,
    )
    local_is_ancestor = subprocess.run(
        ["git", "merge-base", "--is-ancestor", "HEAD", "origin/main"],
        cwd=PROJECT_ROOT,
        timeout=30,
    )
    if remote_is_ancestor.returncode == 0:
        return "equal" if local_is_ancestor.returncode == 0 else "local_ahead"
    return "remote_ahead" if local_is_ancestor.returncode == 0 else "diverged"


def _merge_origin_ff_only(*, context: str) -> None:
    merge = subprocess.run(
        ["git", "merge", "--ff-only", "origin/main"],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        timeout=60,
    )
    if merge.returncode != 0:
        lines = (merge.stderr or merge.stdout or "").strip().splitlines()
        detail = lines[-1] if lines else "unknown error"
        raise RuntimeError(f"could not fast-forward to origin/main ({context}): {detail}")


def _remote_changed_paths(base_ref: str, target_ref: str = "origin/main") -> set[str]:
    result = subprocess.run(
        ["git", "diff", "--name-only", f"{base_ref}..{target_ref}"],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    return {line.strip() for line in (result.stdout or "").splitlines() if line.strip()}


def ensure_publish_branch_ready(*, allow_unrelated_worktree_changes: bool = False) -> str:
    """同步 ``origin/main`` 并严格校验分支、暂存区与工作区安全状态。

    严禁夹带本地未推送的无关提交（``local_ahead`` / ``diverged`` 一律安全中止），
    且禁止在非 ``main`` 分支、进行中合并或存在预暂存改动时发布。
    """
    if not fetch_origin_with_retry():
        raise RuntimeError(
            _fetch_failure_message(
                "git fetch failed after shared retry policy; refusing publish"
            )
        )

    if _merge_in_progress():
        raise RuntimeError("a git merge is already in progress; refusing publish")

    _assert_on_main_branch()
    _assert_no_staged_changes()

    status_command = ["git", "status", "--porcelain"]
    if allow_unrelated_worktree_changes:
        status_command.extend(["--untracked-files=no", "--", *PUBLISH_PATHS])
    status = subprocess.run(
        status_command,
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    if status.stdout.strip():
        if allow_unrelated_worktree_changes:
            raise RuntimeError("--publish output paths must be clean before syncing origin/main")
        raise RuntimeError("--publish requires a clean worktree before syncing origin/main")

    relation = _origin_relation()
    if relation == "equal":
        return _current_head_sha()
    if relation == "remote_ahead":
        _merge_origin_ff_only(context="before update")
        return _current_head_sha()
    if relation == "local_ahead":
        raise RuntimeError(
            "local main has unexpected unpushed commits ahead of origin/main; "
            "refusing publish to avoid bundling unrelated local commits"
        )
    raise RuntimeError(
        "local main diverged from origin/main with unpushed commits; "
        "refusing publish to avoid bundling or clobbering unrelated history"
    )


def reconcile_remote_before_promote(
    changed_files: list[str] | None = None,
    *,
    base_head: str | None = None,
) -> None:
    """生成完成、promote 前重新校验远端推进，杜绝以旧基线产物覆盖远端新数据。

    - 若 ``origin/main`` 仍与本地一致且未出现未预期本地提交，直接放行；
    - 若 ``origin/main`` 在生成期间前进，检查远端新增提交与本次 ``changed_files`` 是否存在交集：
      有交集时立即中止并报错（绝不覆写远端新数据）；无交集时仅允许 ``--ff-only`` 快进；
    - 出现未预期本地提交（``local_ahead`` / ``diverged``）或进行中合并时安全中止。
    """
    if not fetch_origin_with_retry():
        raise RuntimeError(
            _fetch_failure_message("re-check fetch failed before commit; refusing publish")
        )
    if _merge_in_progress():
        raise RuntimeError("a git merge is already in progress before promote; refusing publish")

    _assert_on_main_branch()
    _assert_no_staged_changes()

    relation = _origin_relation()
    if relation == "equal":
        if base_head:
            current_head = _current_head_sha()
            if current_head != base_head and changed_files:
                moved_paths = _remote_changed_paths(base_head, current_head)
                overlap = sorted(moved_paths.intersection(changed_files))
                if overlap:
                    preview = ", ".join(overlap[:CONFLICT_PREVIEW_LIMIT])
                    raise RuntimeError(
                        f"HEAD moved during generation and modified overlapping output files ({preview}); "
                        "refusing publish to avoid overwriting newer data"
                    )
        return

    if relation == "remote_ahead":
        if changed_files:
            remote_paths = _remote_changed_paths("HEAD", "origin/main")
            overlap = sorted(remote_paths.intersection(changed_files))
            if overlap:
                preview = ", ".join(overlap[:CONFLICT_PREVIEW_LIMIT])
                raise RuntimeError(
                    f"origin/main modified overlapping output files during generation ({preview}); "
                    "refusing publish to avoid overwriting remote data"
                )
        _merge_origin_ff_only(context="after generation")
        return

    if relation == "local_ahead":
        raise RuntimeError(
            "local main has unexpected unpushed commits ahead of origin/main before promote; refusing publish"
        )
    raise RuntimeError(
        "local main diverged from origin/main during generation; refusing publish"
    )


def ensure_clean_for_publish(changed_files: list[str]) -> None:
    if not changed_files:
        return
    for path_str in changed_files:
        _validate_publish_relative_path(path_str)
    result = subprocess.run(
        ["git", "status", "--porcelain", "--", *changed_files],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    dirty = [line for line in result.stdout.splitlines() if line.strip()]
    if dirty:
        raise RuntimeError("--publish output paths already contain uncommitted changes")


def publish(task: str, changed_files: list[str]) -> bool:
    if not changed_files:
        return False
    validated_files = [_validate_publish_relative_path(path_str).as_posix() for path_str in changed_files]
    _assert_no_staged_changes()
    subprocess.run(
        ["git", "add", "--", *validated_files],
        cwd=PROJECT_ROOT,
        stdout=sys.stderr,
        check=True,
        timeout=60,
    )
    staged = subprocess.run(["git", "diff", "--staged", "--quiet"], cwd=PROJECT_ROOT, timeout=30)
    if staged.returncode == 0:
        return False
    if staged.returncode != 1:
        raise RuntimeError("could not inspect staged update")

    timestamp = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M")
    message = f"{COMMIT_MESSAGES[task]} {timestamp}"
    subprocess.run(
        ["git", "commit", "--only", "-m", message, "--", *validated_files],
        cwd=PROJECT_ROOT,
        stdout=sys.stderr,
        check=True,
        timeout=60,
    )

    if push_main_with_retry():
        return True
    _raise_after_push_failure()
    raise RuntimeError("unreachable: _raise_after_push_failure() did not raise")


def push_main_with_retry() -> bool:
    """Push main with retries (never force-push); shared policy locally, inline fallback on CI."""
    helpers = load_shared_git_helpers()
    if helpers is not None:
        return bool(helpers.safe_push(PROJECT_ROOT, branch="main"))
    return _push_main_fallback()


def _push_main_fallback() -> bool:
    for attempt in range(1, FALLBACK_RETRY_ATTEMPTS + 1):
        try:
            result = subprocess.run(
                ["git", "push", "origin", "main"],
                cwd=PROJECT_ROOT,
                capture_output=True,
                text=True,
                timeout=FALLBACK_PUSH_TIMEOUT_SECONDS,
            )
            if result.returncode == 0:
                return True
            combined = f"{result.stdout or ''}\n{result.stderr or ''}".lower()
            if "non-fast-forward" in combined or "rejected" in combined or "fetch first" in combined:
                return False  # 远端已推进，重试救不了；交给上层重新对齐
        except subprocess.TimeoutExpired:
            pass
        if attempt < FALLBACK_RETRY_ATTEMPTS:
            time.sleep(FALLBACK_RETRY_DELAY_SECONDS * attempt)
    return False


def _raise_after_push_failure() -> None:
    """Report a failed push without moving HEAD or changing the index or worktree."""
    if not fetch_origin_with_retry():
        raise RuntimeError(
            "git push failed and fetch also failed; local commit kept for review"
        )
    behind = subprocess.run(
        ["git", "rev-list", "--count", "HEAD..origin/main"],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if behind.returncode != 0:
        raise RuntimeError("git push failed; cannot inspect origin/main; local commit kept")
    try:
        behind_count = int(behind.stdout.strip())
    except (AttributeError, ValueError) as exc:
        raise RuntimeError("git push failed; invalid remote comparison; local commit kept") from exc
    if behind_count > 0:
        raise RuntimeError(
            "origin/main advanced during publish; local commit kept; reconcile before republishing"
        )
    raise RuntimeError("git push failed after retries; local commit kept for review")


def update_task_report(staged_root: Path, task: str) -> None:
    report_path = staged_root / "json" / "build_report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    completed_at = datetime.now(timezone.utc).isoformat()
    report["schema_version"] = 2
    report["latest_run"] = {
        "task": task,
        "status": "success",
        "started_at": completed_at,
        "completed_at": completed_at,
        "category_ids": ["tv_cn"],
        "tmdb_enabled": False,
    }
    task_statuses = report.setdefault("task_statuses", {})
    previous = task_statuses.get(task, {})
    task_statuses[task] = {
        **previous,
        "status": "success",
        "last_run_at": completed_at,
        "last_success_at": completed_at,
    }
    atomic_write_bytes(
        report_path,
        (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )


def refresh_weekly_cache(
    staged_root: Path, env: dict[str, str], timeout: int, dry_run: bool, generation_deadline: float,
    *, cache_only: bool = False,
) -> dict[str, Any]:
    limits = Limits.from_env(env)
    command = [sys.executable, "scripts/automation/douban_cache_refresh.py"]
    if dry_run:
        run_command([*command, "--dry-run"], env=env, timeout=timeout)
        return {}

    def process(ids: list[str], deadline: float) -> list[str]:
        report = staged_root / "douban-segment.json"
        report.unlink(missing_ok=True)
        remaining = min(timeout, min(generation_deadline, deadline) - time.monotonic())
        if remaining <= 0:
            raise TimeoutError("豆瓣缓存时间预算耗尽")
        run_command([*command, "--apply", "--segment", *ids], env=env, timeout=remaining)
        data = json.loads(report.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("ids") != ids:
            raise ValueError("豆瓣分段结果与本次请求不一致")
        return data.get("not_found")

    return run_cycle(staged_root, PROJECT_ROOT, checkpoint_path(PROJECT_ROOT), limits, process, cache_only=cache_only)


def execute_task(
    task: str, staged_root: Path, *, dry_run: bool, allow_large_drop: bool, weekly_deadline: float | None = None,
    cache_only: bool = False,
) -> dict[str, Any]:
    assert_staging_output_root(staged_root, PROJECT_ROOT)
    env = os.environ.copy()
    load_project_env(env)
    env["CINESCOPE_OUTPUT_ROOT"] = str(staged_root.resolve())
    env["CINESCOPE_PROJECT_ROOT"] = str(PROJECT_ROOT.resolve())
    env["UPDATE_TASK"] = task
    timeout = task_timeout(task)
    node = ["node"]
    if env.get("CINESCOPE_NODE_USE_ENV_PROXY") == "1":
        node.append("--use-env-proxy")
    trailer_before = snapshot(PROJECT_ROOT) if task == "trailers" else None
    metrics: dict[str, Any] = {}

    if task == "full":
        category_ids = {value.strip() for value in env.get("CATEGORY_IDS", "").split(",") if value.strip()}
        if not category_ids or "movie_cn" in category_ids:
            run_command([*node, "scripts/generate_maoyan_cache.mjs"], env=env, timeout=timeout)
        run_command([*node, "scripts/generate_douban_catalog.mjs"], env=env, timeout=timeout)
    elif task == "tv-status":
        run_command([sys.executable, "scripts/automation/tv_status_sync.py", "--quiet"], env=env, timeout=timeout)
        update_task_report(staged_root, task)
    elif task in {"douban-cache", "douban-match"}:
        def generation_timeout() -> float:
            if weekly_deadline is None:
                return timeout
            remaining = weekly_deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("豆瓣周更生成时间预算耗尽，未提升或发布")
            return min(remaining, timeout)

        if task == "douban-cache":
            if weekly_deadline is None:
                weekly_deadline = time.monotonic() + WEEKLY_GENERATION_SECONDS
            metrics = refresh_weekly_cache(staged_root, env, timeout, dry_run, weekly_deadline, cache_only=cache_only)
            if cache_only:
                return metrics
        match_budget = _douban_match_budget()
        if task == "douban-match" or (match_budget > 0 and not dry_run):
            match_command = [
                sys.executable,
                "scripts/automation/douban_suggest_match.py",
                "--categories",
                os.environ.get("DOUBAN_MATCH_CATEGORIES", DOUBAN_MATCH_CATEGORIES),
                "--budget",
                str(match_budget),
            ]
            if dry_run:
                match_command.append("--dry-run")
            if os.environ.get("DOUBAN_MATCH_UNTIL_EMPTY") == "1":
                match_command.append("--until-empty")
            run_command(match_command, env=env, timeout=generation_timeout())
        if task == "douban-cache" and not dry_run:
            env["CATEGORY_IDS"] = "movie_cn"
            run_command([*node, "scripts/generate_douban_catalog.mjs"], env=env, timeout=generation_timeout())
    elif task == "trailers":
        # 轻量化预告片刷新：仅刷新指定分类预告片与 build_report，无需重跑全量豆瓣/TMDB 抓取。
        trailer_categories = os.environ.get("TRAILER_CATEGORIES", TRAILER_CATEGORIES_DEFAULT)
        run_command(
            [
                *node,
                "scripts/refresh_trailers.mjs",
                "--categories",
                trailer_categories,
                "--output-root",
                str(staged_root.resolve()),
                "--project-root",
                str(PROJECT_ROOT.resolve()),
            ],
            env=env,
            timeout=timeout,
        )
    else:
        raise ValueError(f"unknown task: {task}")

    validation_command = [
        "node",
        "scripts/validate-data.mjs",
        "--root",
        str(staged_root.resolve()),
        "--poster-root",
        str(PROJECT_ROOT.resolve()),
        "--baseline-root",
        str(PROJECT_ROOT.resolve()),
        "--baseline-ref",
        "HEAD",
    ]
    if allow_large_drop:
        validation_command.append("--allow-large-drop")
    run_command(
        validation_command,
        env=env,
        timeout=180,
    )

    return diff_trailers(trailer_before, staged_root) if trailer_before is not None else metrics


def parse_arguments(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run a staged CineScope data update")
    parser.add_argument("--task", required=True, choices=sorted(TASK_TIMEOUTS))
    parser.add_argument("--dry-run", action="store_true", help="validate staged output without promoting it")
    parser.add_argument("--publish", action="store_true", help="commit and push validated output")
    parser.add_argument("--allow-large-drop", action="store_true", help="allow an intentional count drop over 20%%")
    parser.add_argument("--cache-only", action="store_true", help="only accumulate private Douban checkpoints")
    parser.add_argument("--resume-cache", action="store_true", help="only continue an existing cache queue")
    args = parser.parse_args(argv)
    if args.resume_cache and not args.cache_only:
        parser.error("--resume-cache requires --cache-only")
    if args.cache_only and (args.task != "douban-cache" or args.publish or args.dry_run or args.allow_large_drop):
        parser.error("--cache-only is exclusive to non-publishing douban-cache runs")
    if args.dry_run and args.publish:
        parser.error("--dry-run and --publish cannot be used together")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_arguments(argv)
    result: dict[str, Any] = {
        "schema_version": 1,
        "task": args.task,
        "status": "failed",
        "dry_run": args.dry_run,
        "changed_files": [],
        "published": False,
        "metrics": {},
    }

    try:
        with UpdateLock():
            if args.resume_cache:
                path = checkpoint_path(PROJECT_ROOT)
                if not read_checkpoint(path)["pending"]:
                    result.update(status="success", metrics={"stop": "idle"})
                    print(json.dumps(result, ensure_ascii=False))
                    return 0
            weekly_deadline = time.monotonic() + WEEKLY_GENERATION_SECONDS if args.task == "douban-cache" else None
            base_head: str | None = None
            if args.publish:
                base_head = ensure_publish_branch_ready(
                    allow_unrelated_worktree_changes=publish_allows_unrelated_worktree_changes(args.task)
                )
            staging_base = resolve_staging_base_dir(project_root=PROJECT_ROOT)
            staging_base.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=f"{args.task}-", dir=staging_base) as temporary_dir:
                staged_root = Path(temporary_dir).resolve()
                copy_tracked_json_baseline(staged_root)
                metrics = execute_task(
                    args.task,
                    staged_root,
                    dry_run=args.dry_run,
                    allow_large_drop=args.allow_large_drop,
                    weekly_deadline=weekly_deadline,
                    cache_only=args.cache_only,
                )
                if args.cache_only:
                    result.update(status="success", metrics=metrics)
                    print(json.dumps(result, ensure_ascii=False))
                    return 0
                changed_files = collect_changed_files(staged_root)
                if not args.dry_run:
                    if args.publish:
                        if changed_files:
                            reconcile_remote_before_promote(changed_files, base_head=base_head)
                        ensure_clean_for_publish(changed_files)
                    promote(staged_root, changed_files)
                    persist_staged_douban_cache(staged_root)
                    if args.publish:
                        result["published"] = publish(args.task, changed_files)
                    if args.task == "douban-cache":
                        checkpoint_path(PROJECT_ROOT).unlink(missing_ok=True)
                result.update(status="success", changed_files=changed_files, metrics=metrics)
    except IncompleteRefresh as error:
        result.update(status=error.status, error=str(error), metrics=error.metrics)
        print(json.dumps(result, ensure_ascii=False))
        return 3 if error.status == "partial" else 1
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        result["error"] = str(error)
        print(json.dumps(result, ensure_ascii=False))
        return 1

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
