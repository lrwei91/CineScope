#!/usr/bin/env python3
"""批量探测已核验豆瓣 subject 链接是否明确 404。

CLI 用法（默认只读 --dry-run，--dry-run 与 --apply 互斥；显式 --apply 仅允许写入独立 staging）：
  python3 scripts/automation/douban_probe_404.py
  CINESCOPE_OUTPUT_ROOT=/tmp/staging python3 scripts/automation/douban_probe_404.py --apply

作为模块导入：
  from douban_probe_404 import probe_missing_ids, get_missing_ids_from_json
  valid, not_found, errors = probe_missing_ids(["123", "456"])
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import (  # noqa: E402
    assert_staging_output_root,
    atomic_write_json,
    extract_douban_subject_id_from_url,
    extract_verified_douban_subject_id,
    is_ascii_digits,
    is_subject_cache_file_valid,
    make_lazy_browser_skill_caller,
    resolve_output_root,
    resolve_path_under_root,
    resolve_project_root,
    resolve_suggest_cache_path,
)

SESSION = "douban-404-probe"

PROJECT_ROOT = resolve_project_root()
OUTPUT_ROOT = resolve_output_root()
CACHE_DIR = PROJECT_ROOT / ".cache" / "douban" / "subjects" / "movie"
MOVIE_JSON = OUTPUT_ROOT / "json" / "movie_cn_complete.json"
LATEST_JSON = OUTPUT_ROOT / "json" / "movie_cn_latest.json"

EVAL_CODE = """(() => {
  const title = (document.title || '').trim();
  const hasLd = !!document.querySelector('script[type="application/ld+json"]');
  const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600);
  return JSON.stringify({title, hasLd, url: location.href, bodyText});
})()"""

_EXPLICIT_404_TITLES = {"页面不存在", "404", "404 Not Found"}
_UNKNOWN_MARKERS = (
    "登录",
    "请先登录",
    "验证码",
    "安全验证",
    "滑块",
    "异常请求",
    "访问频繁",
    "操作过于频繁",
    "请求过于频繁",
    "访问受限",
    "禁止访问",
    "没有访问权限",
    "sec.douban.com",
)


def make_caller(daemon: str | None = None, session: str = SESSION) -> Callable[..., dict[str, Any]]:
    """返回懒加载绑定到一个 BrowserSkill session 的 call(action, args, timeout) 函数。"""
    _ = daemon
    return make_lazy_browser_skill_caller(session=session)


def classify_probe_info(
    info: Any,
    expected_subject_id: str | None = None,
) -> str:
    """把 probe 页面信息分类为 ``'404'`` / ``'valid'`` / ``'unknown'``。

    要求页面 URL 为合法标准 HTTPS 豆瓣 subject 地址；若提供 ``expected_subject_id``，
    则必须严格匹配请求的 subject ID。登录、验证码、风控、访问频繁或信息不足一律返回
    ``'unknown'``，绝不误判为 404 或 valid。
    """
    if not isinstance(info, dict):
        return "unknown"

    title = str(info.get("title") or "").strip()
    url = str(info.get("url") or "").strip()
    body_text = str(info.get("bodyText") or "").strip()
    has_ld = bool(info.get("hasLd"))

    if expected_subject_id is not None:
        if not is_ascii_digits(expected_subject_id):
            return "unknown"
        page_sid = extract_douban_subject_id_from_url(url)
        if page_sid != str(expected_subject_id).strip():
            return "unknown"
    elif url:
        if extract_douban_subject_id_from_url(url) is None:
            return "unknown"
    else:
        return "unknown"

    if any(marker in title or marker in body_text for marker in _UNKNOWN_MARKERS):
        return "unknown"

    if title in _EXPLICIT_404_TITLES or "你想访问的页面不存在" in body_text:
        return "404"

    if title == "豆瓣电影" and not has_ld:
        return "unknown"

    if has_ld or (title and title != "豆瓣电影"):
        return "valid"

    return "unknown"


def is_404(info: Any, expected_subject_id: str | None = None) -> bool:
    """判定 probe 返回的 page info 是否为明确的豆瓣 404 页面。"""
    return classify_probe_info(info, expected_subject_id=expected_subject_id) == "404"


def probe_missing_ids(
    ids: list[str],
    session: str | None = None,
    delay: float = 2.0,
    verbose: bool = True,
    caller: Callable[..., dict[str, Any]] | None = None,
) -> tuple[list[str], list[str], list[tuple[str, str]]]:
    """批量 probe 豆瓣 subject IDs，返回 ``(valid_ids, not_found_ids, errors)``。"""
    owns_caller = caller is None
    active_caller = caller if caller is not None else (make_caller(session=session) if session else make_caller())
    n = len(ids)
    if verbose:
        print(f"probe 总数: {n}", flush=True)

    valid: list[str] = []
    not_found: list[str] = []
    errors: list[tuple[str, str]] = []

    try:
        for i, raw_sid in enumerate(ids):
            sid = str(raw_sid or "").strip()
            if not is_ascii_digits(sid):
                errors.append((sid, "invalid subject id"))
                print(f"[{i + 1}/{n}] {sid} ... ❌ invalid subject id", file=sys.stderr, flush=True)
                continue

            url = f"https://movie.douban.com/subject/{sid}/"
            nav = active_caller("navigate", {"url": url}, timeout=30)
            if not isinstance(nav, dict) or nav.get("ok") is False or not nav.get("final_url"):
                reason = str(nav.get("error") if isinstance(nav, dict) else "invalid navigate response") or "navigate fail"
                errors.append((sid, reason))
                print(f"[{i + 1}/{n}] {sid} ... ❌ {reason}", file=sys.stderr, flush=True)
                continue

            final_url = str(nav.get("final_url") or "")
            if extract_douban_subject_id_from_url(final_url) != sid:
                reason = f"redirected or mismatched final_url: {final_url}"
                errors.append((sid, reason))
                print(f"[{i + 1}/{n}] {sid} ... ⚠️ {reason}", file=sys.stderr, flush=True)
                continue

            if delay > 0:
                time.sleep(delay)

            ev = active_caller("evaluate", {"code": EVAL_CODE}, timeout=15)
            if not isinstance(ev, dict) or ev.get("ok") is False or not isinstance(ev.get("value"), str):
                reason = str(ev.get("error") if isinstance(ev, dict) else "invalid evaluate response") or "evaluate fail"
                errors.append((sid, reason))
                print(f"[{i + 1}/{n}] {sid} ... ❌ {reason}", file=sys.stderr, flush=True)
                continue

            try:
                info = json.loads(ev["value"])
            except (TypeError, json.JSONDecodeError):
                errors.append((sid, "JSON parse"))
                print(f"[{i + 1}/{n}] {sid} ... ❌ JSON parse", file=sys.stderr, flush=True)
                continue

            if not isinstance(info, dict):
                errors.append((sid, "invalid probe payload"))
                print(f"[{i + 1}/{n}] {sid} ... ❌ invalid probe payload", file=sys.stderr, flush=True)
                continue

            status = classify_probe_info(info, expected_subject_id=sid)
            if status == "404":
                not_found.append(sid)
                if verbose:
                    print(f"[{i + 1}/{n}] {sid} ... 🚫 404 ({info.get('title')})", flush=True)
            elif status == "valid":
                valid.append(sid)
                if verbose:
                    print(f"[{i + 1}/{n}] {sid} ... ✅ {info.get('title')}", flush=True)
            else:
                reason = f"unknown ({info.get('title') or info.get('url') or 'empty'})"
                errors.append((sid, reason))
                print(f"[{i + 1}/{n}] {sid} ... ⚠️ {reason}", file=sys.stderr, flush=True)
    finally:
        if owns_caller:
            getattr(active_caller, "close", lambda: None)()

    if verbose:
        print("\n=== 汇总 ===", flush=True)
        print(f"✅ 仍存在: {len(valid)}", flush=True)
        print(f"🚫 明确 404: {len(not_found)}", flush=True)
        print(f"⚠️ unknown/错误（保留重试）: {len(errors)}", flush=True)

    return valid, not_found, errors


def get_missing_ids_from_json(
    movie_json: Path = MOVIE_JSON,
    cache_dir: Path = CACHE_DIR,
) -> list[str]:
    """仅从带 ``douban_link_verified is True`` 且合法豆瓣链接的条目提取缺失或失效缓存的 subject ID。"""
    data = json.loads(movie_json.read_text(encoding="utf-8"))
    missing: list[str] = []
    seen: set[str] = set()
    for movie in data.get("movies", []):
        sid = extract_verified_douban_subject_id(movie, "movie")
        if not sid or sid in seen:
            continue
        cache_file = resolve_path_under_root(cache_dir, f"{sid}.json")
        if cache_file is None:
            continue
        if not is_subject_cache_file_valid(cache_file, sid):
            missing.append(sid)
            seen.add(sid)
    return missing


def _clear_stale_douban_link(movie: dict[str, Any]) -> bool:
    """清理失效的豆瓣链接与未可信评分，保留整条 TMDB 作品元数据。"""
    changed = False
    for key, empty_value in (
        ("douban_link_google", None),
        ("douban_link_verified", False),
        ("douban_rating", None),
    ):
        if movie.get(key) not in (None, False, ""):
            movie[key] = empty_value
            changed = True
    return changed


def _update_movie_file(path: Path, not_found: set[str]) -> int:
    if not path.exists():
        return 0
    data = json.loads(path.read_text(encoding="utf-8"))
    movies = data.get("movies")
    if not isinstance(movies, list):
        return 0
    cleaned = 0
    for movie in movies:
        sid = extract_verified_douban_subject_id(movie, "movie")
        if sid and sid in not_found and _clear_stale_douban_link(movie):
            cleaned += 1
    metadata = data.setdefault("metadata", {})
    total_fixed = False
    if isinstance(metadata, dict) and metadata.get("total_items") != len(movies):
        metadata["total_items"] = len(movies)
        total_fixed = True
    if cleaned or total_fixed:
        atomic_write_json(path, data)
    return cleaned


def prune_suggest_cache(
    not_found_ids: list[str] | set[str],
    write_path: Path,
    *,
    read_path: Path | None = None,
) -> int:
    """从 ``suggest_matches.json`` 清退指向失效 404 subject ID 的正缓存映射。"""
    not_found_set = {str(sid).strip() for sid in not_found_ids if is_ascii_digits(sid)}
    if not not_found_set:
        return 0
    source = read_path if (read_path is not None and read_path.is_file()) else write_path
    if not source.is_file():
        return 0
    try:
        cache = json.loads(source.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return 0
    if not isinstance(cache, dict):
        return 0

    pruned: dict[str, Any] = {}
    removed = 0
    for key, entry in cache.items():
        if isinstance(entry, dict) and entry.get("status") == "matched":
            entry_sid = str(entry.get("subject_id") or "").strip()
            link_sid = extract_douban_subject_id_from_url(entry.get("link"))
            if entry_sid in not_found_set or (link_sid and link_sid in not_found_set):
                removed += 1
                continue
        pruned[key] = entry

    if removed:
        atomic_write_json(write_path, pruned, indent=2, ensure_ascii=False, sort_keys=True)
    return removed


def delete_ids_from_json(
    not_found_ids: list[str],
    complete_json: Path | None = None,
    latest_json: Path | None = None,
    *,
    suggest_cache_path: Path | None = None,
    suggest_cache_read_path: Path | None = None,
) -> tuple[int, int]:
    """清理明确 404 的失效豆瓣链接并同步清退 ``suggest_matches.json`` 映射。

    保留 TMDB 作品元数据与准确的 ``metadata.total_items``。
    返回 ``(complete_cleaned, latest_cleaned)``。
    """
    target_root = resolve_output_root()
    project_root = resolve_project_root()
    complete_path = complete_json if complete_json is not None else target_root / "json" / "movie_cn_complete.json"
    latest_path = latest_json if latest_json is not None else target_root / "json" / "movie_cn_latest.json"
    not_found_set = {str(sid).strip() for sid in not_found_ids if is_ascii_digits(sid)}
    if not not_found_set:
        return 0, 0
    cleaned_complete = _update_movie_file(complete_path, not_found_set)
    cleaned_latest = _update_movie_file(latest_path, not_found_set)

    if suggest_cache_path is not None:
        write_cache_path = suggest_cache_path
        read_cache_path = suggest_cache_read_path
    else:
        write_cache_path = resolve_suggest_cache_path(target_root, project_root)
        project_cache = resolve_suggest_cache_path(project_root, project_root)
        read_cache_path = (
            suggest_cache_read_path
            if suggest_cache_read_path is not None
            else (write_cache_path if write_cache_path.is_file() else project_cache)
        )
    prune_suggest_cache(not_found_set, write_cache_path, read_path=read_cache_path)
    return cleaned_complete, cleaned_latest


def main(argv: list[str] | None = None) -> int:
    """CLI 默认只读 ``--dry-run``；``--dry-run`` 与 ``--apply`` 互斥，``--apply`` 仅允许写入独立 staging。"""
    parser = argparse.ArgumentParser(description="探测已核验豆瓣电影链接是否明确 404")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--apply",
        action="store_true",
        help="将明确 404 的失效豆瓣链接清理结果写入独立 staging CINESCOPE_OUTPUT_ROOT",
    )
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="只读探测并汇总（默认行为）",
    )
    args = parser.parse_args(argv)

    output_root = resolve_output_root()
    project_root = resolve_project_root()
    complete_path = output_root / "json" / "movie_cn_complete.json"
    latest_path = output_root / "json" / "movie_cn_latest.json"
    cache_dir = project_root / ".cache" / "douban" / "subjects" / "movie"
    staging_suggest_cache = resolve_suggest_cache_path(output_root, project_root)
    project_suggest_cache = resolve_suggest_cache_path(project_root, project_root)

    if args.apply:
        try:
            assert_staging_output_root(
                output_root,
                project_root,
                target_paths=(complete_path, latest_path, staging_suggest_cache),
            )
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2

    if not complete_path.exists():
        print(f"找不到 {complete_path}", file=sys.stderr)
        return 0

    missing = get_missing_ids_from_json(complete_path, cache_dir)
    if not missing:
        print("没有带已核验豆瓣链接的 missing IDs")
        return 0

    _valid, not_found, errors = probe_missing_ids(missing)

    if not_found and args.apply:
        read_cache = staging_suggest_cache if staging_suggest_cache.is_file() else project_suggest_cache
        cc, cl = delete_ids_from_json(
            not_found,
            complete_path,
            latest_path,
            suggest_cache_path=staging_suggest_cache,
            suggest_cache_read_path=read_cache,
        )
        print(f"\n已在 staging 清理 movie_cn_complete 失效豆瓣链接 {cc} 条", flush=True)
        print(f"已在 staging 清理 movie_cn_latest 失效豆瓣链接 {cl} 条", flush=True)
    elif not_found:
        print(f"\n[DRY RUN] 发现 {len(not_found)} 个明确 404 链接，未改写 JSON: {', '.join(not_found)}", flush=True)
    else:
        print("\n无需清理", flush=True)

    if errors:
        print(f"\n⚠️ {len(errors)} 个 probe unknown/错误（保留重试）", file=sys.stderr, flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
