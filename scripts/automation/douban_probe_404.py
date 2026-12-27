#!/usr/bin/env python3
"""批量探测已核验豆瓣 subject 链接是否明确 404。

CLI 用法（默认只读 --dry-run，--dry-run 与 --apply 互斥；显式 --apply 仅允许写入独立 staging）：
  python3 scripts/automation/douban_probe_404.py
  CINESCOPE_OUTPUT_ROOT=/tmp/staging python3 scripts/automation/douban_probe_404.py --apply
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
    AccessBlocked,
    assert_staging_output_root,
    atomic_write_json,
    extract_douban_subject_id_from_url,
    extract_verified_douban_subject_id,
    has_explicit_output_root,
    is_ascii_digits,
    is_subject_cache_file_valid,
    make_lazy_browser_skill_caller,
    resolve_output_root,
    resolve_path_under_root,
    resolve_project_root,
    resolve_project_suggest_cache_path,
    resolve_subject_cache_dir,
    resolve_suggest_cache_path,
    sanitize_suggest_cache,
)

SESSION = "douban-404-probe"

PROJECT_ROOT = resolve_project_root()
OUTPUT_ROOT = resolve_output_root()
CACHE_DIR = PROJECT_ROOT / ".cache" / "douban" / "subjects" / "movie"
MOVIE_JSON = OUTPUT_ROOT / "json" / "movie_cn_complete.json"

EVAL_CODE = """(() => {
  const title = (document.title || '').trim();
  const hasLd = !!document.querySelector('script[type="application/ld+json"]');
  const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600);
  return JSON.stringify({title, hasLd, url: location.href, bodyText});
})()"""

_EXPLICIT_404_TITLES = {"页面不存在", "404", "404 Not Found"}
_GENERIC_TITLES = {"豆瓣", "豆瓣电影"}
_BLOCKED_TITLES = {"登录豆瓣", "没有访问权限", "禁止访问", "异常请求", "访问受限", "验证"}
_BLOCKED_MARKERS = (
    "登录豆瓣",
    "请先登录",
    "账号登录",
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
_CLEAR_FIELDS = (
    ("douban_link_google", None),
    ("douban_link_verified", False),
    ("douban_rating", None),
    ("rating_count", None),
    ("rating_star_count", None),
)


def access_denied(info: dict) -> bool:
    title = str(info.get("title") or "").strip()
    body = str(info.get("bodyText") or "")
    error = str(info.get("error") or "")
    return (title in _BLOCKED_TITLES or str(info.get("status")) in ("401", "403", "429")
            or any(code in error.lower() for code in ("http 401", "http 403", "http 429", "too many requests"))
            or any(marker in title or marker in body or marker in error for marker in _BLOCKED_MARKERS))


def make_caller(daemon: str | None = None, session: str = SESSION) -> Callable[..., dict[str, Any]]:
    """返回懒加载绑定到一个 BrowserSkill session 的 call(action, args, timeout) 函数。"""
    _ = daemon
    return make_lazy_browser_skill_caller(session=session)


def classify_probe_info(
    info: Any,
    expected_subject_id: str | None = None,
) -> str:
    """把 probe 页面信息分类为 ``'404'`` / ``'valid'`` / ``'unknown'``。

    - 排除常规导航栏“登录/注册”，仅匹配明确拦截页特征；
    - 存在正常作品详情信号（有效 JSON-LD 或正常片名）时优先判 ``'valid'``，防止正文台词/简介误判 404；
    - 仅在无详情信号且命中明确 404 特征时判 ``'404'``。
    """
    if not isinstance(info, dict):
        return "unknown"

    title = str(info.get("title") or "").strip()
    url = info.get("url")
    body_text = str(info.get("bodyText") or "").strip()
    has_ld = bool(info.get("hasLd"))

    if not isinstance(url, str):
        return "unknown"
    page_sid = extract_douban_subject_id_from_url(url)
    if expected_subject_id is not None:
        if not is_ascii_digits(expected_subject_id) or page_sid != str(expected_subject_id).strip():
            return "unknown"
    elif page_sid is None:
        return "unknown"

    if access_denied(info):
        return "unknown"

    has_detail_title = bool(title) and title not in _GENERIC_TITLES and title not in _EXPLICIT_404_TITLES
    if has_ld or has_detail_title:
        return "valid"

    if title in _EXPLICIT_404_TITLES or "你想访问的页面不存在" in body_text:
        return "404"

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
    stop_on_block: bool = False,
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
            if not is_ascii_digits(raw_sid):
                errors.append((str(raw_sid), "invalid subject id"))
                print(f"[{i + 1}/{n}] {raw_sid} ... ❌ invalid subject id", file=sys.stderr, flush=True)
                continue
            sid = str(raw_sid).strip()

            url = f"https://movie.douban.com/subject/{sid}/"
            nav = active_caller("navigate", {"url": url}, timeout=30)
            if stop_on_block and isinstance(nav, dict) and access_denied(nav):
                raise AccessBlocked("豆瓣拒绝访问")
            if not isinstance(nav, dict) or nav.get("ok") is False or not nav.get("final_url"):
                reason = str(nav.get("error") if isinstance(nav, dict) else "invalid navigate response") or "navigate fail"
                errors.append((sid, reason))
                print(f"[{i + 1}/{n}] {sid} ... ❌ {reason}", file=sys.stderr, flush=True)
                continue

            final_url = nav.get("final_url")
            if extract_douban_subject_id_from_url(final_url) != sid:
                if stop_on_block:
                    raise AccessBlocked("豆瓣页面跳转，停止探测")
                reason = f"redirected or mismatched final_url: {final_url}"
                errors.append((sid, reason))
                print(f"[{i + 1}/{n}] {sid} ... ⚠️ {reason}", file=sys.stderr, flush=True)
                continue

            if delay > 0:
                time.sleep(delay)

            ev = active_caller("evaluate", {"code": EVAL_CODE}, timeout=15)
            if stop_on_block and isinstance(ev, dict) and access_denied(ev):
                raise AccessBlocked("豆瓣拒绝读取页面")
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

            if stop_on_block and (access_denied(info) or (info.get("url") and
                    extract_douban_subject_id_from_url(info["url"]) != sid)):
                raise AccessBlocked("豆瓣页面受限，停止探测")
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
    *,
    fallback_cache_dir: Path | None = None,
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
        if cache_file is not None and is_subject_cache_file_valid(cache_file, sid):
            continue
        if fallback_cache_dir is not None:
            fb_file = resolve_path_under_root(fallback_cache_dir, f"{sid}.json")
            if fb_file is not None and is_subject_cache_file_valid(fb_file, sid):
                continue
        missing.append(sid)
        seen.add(sid)
    return missing


def _clear_stale_douban_link(movie: dict[str, Any]) -> bool:
    """成组清理失效的豆瓣链接、核验状态、评分及评分计数，保留 TMDB 作品元数据。"""
    changed = False
    for key, empty_value in _CLEAR_FIELDS:
        if key in movie and movie.get(key) not in (None, False, ""):
            movie[key] = empty_value
            changed = True
        elif key in ("douban_link_google", "douban_link_verified", "douban_rating") and movie.get(key) != empty_value:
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
    metadata = data.get("metadata")
    total_fixed = False
    if not isinstance(metadata, dict):
        data["metadata"] = {"total_items": len(movies)}
        total_fixed = True
    elif metadata.get("total_items") != len(movies):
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
    """从 ``suggest_matches.json`` 清退指向失效 404 subject ID 的正缓存映射并清洗非有限坏条。

    严格区分缓存不存在（返回 0）与已有缓存读/解码失败（向上抛错中止后续写盘）。
    """
    target_write = Path(write_path)
    if has_explicit_output_root():
        assert_staging_output_root(
            resolve_output_root(),
            resolve_project_root(),
            target_paths=(target_write,),
        )
    not_found_set = {str(sid).strip() for sid in not_found_ids if is_ascii_digits(sid)}
    if not not_found_set:
        return 0

    read_candidate = Path(read_path) if read_path is not None else None
    if read_candidate is not None and (read_candidate.exists() or read_candidate.is_symlink()):
        source = read_candidate
    elif target_write.exists() or target_write.is_symlink():
        source = target_write
    else:
        return 0

    try:
        raw_text = source.read_text(encoding="utf-8")
    except FileNotFoundError:
        return 0
    raw_cache = json.loads(raw_text)
    if not isinstance(raw_cache, dict):
        raise ValueError(f"suggest_matches 缓存顶层结构非法（非 dict）: {source}")

    remaining: dict[str, Any] = {}
    removed = 0
    for key, entry in raw_cache.items():
        if isinstance(entry, dict) and entry.get("status") == "matched":
            entry_sid = str(entry.get("subject_id") or "").strip()
            link_sid = extract_douban_subject_id_from_url(entry.get("link"))
            if entry_sid in not_found_set or (link_sid and link_sid in not_found_set):
                removed += 1
                continue
        remaining[key] = entry

    if removed:
        pruned = sanitize_suggest_cache(remaining)
        atomic_write_json(target_write, pruned, indent=2, ensure_ascii=False, sort_keys=True)
    return removed


def delete_ids_from_json(
    not_found_ids: list[str],
    complete_json: Path | None = None,
    latest_json: Path | None = None,
    *,
    suggest_cache_path: Path | None = None,
    suggest_cache_read_path: Path | None = None,
) -> tuple[int, int]:
    """成组清理明确 404 的失效豆瓣链接/评分/计数并同步清退 ``suggest_matches.json`` 映射。"""
    explicit_output = has_explicit_output_root()
    target_root = resolve_output_root()
    project_root = resolve_project_root()
    complete_path = complete_json if complete_json is not None else target_root / "json" / "movie_cn_complete.json"
    latest_path = latest_json if latest_json is not None else target_root / "json" / "movie_cn_latest.json"

    project_cache = resolve_project_suggest_cache_path(project_root)
    if suggest_cache_path is not None:
        write_cache_path = Path(suggest_cache_path)
    else:
        write_cache_path = resolve_suggest_cache_path(
            output_root=target_root if explicit_output else None,
            project_root=project_root,
            for_write=explicit_output,
        )
    if suggest_cache_read_path is not None:
        read_cache_path = Path(suggest_cache_read_path)
    else:
        read_cache_path = write_cache_path if (write_cache_path.exists() or write_cache_path.is_symlink()) else project_cache

    if explicit_output:
        assert_staging_output_root(
            target_root,
            project_root,
            target_paths=(complete_path, latest_path, write_cache_path),
        )

    not_found_set = {str(sid).strip() for sid in not_found_ids if is_ascii_digits(sid)}
    if not not_found_set:
        return 0, 0
    # 先清洗并成功写出 staging suggest_matches.json，再修改双份 JSON，避免异常留半成品。
    prune_suggest_cache(not_found_set, write_cache_path, read_path=read_cache_path)
    cleaned_complete = _update_movie_file(complete_path, not_found_set)
    cleaned_latest = _update_movie_file(latest_path, not_found_set)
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

    explicit_output = has_explicit_output_root()
    output_root = resolve_output_root()
    project_root = resolve_project_root()
    complete_path = output_root / "json" / "movie_cn_complete.json"
    latest_path = output_root / "json" / "movie_cn_latest.json"
    formal_cache_dir = resolve_subject_cache_dir("movie", project_root=project_root, for_write=False)
    project_suggest_cache = resolve_project_suggest_cache_path(project_root)

    if args.apply:
        try:
            staging_cache_dir = resolve_subject_cache_dir(
                "movie",
                output_root=output_root,
                project_root=project_root,
                for_write=True,
            )
            staging_suggest_cache = resolve_suggest_cache_path(
                output_root=output_root,
                project_root=project_root,
                for_write=True,
            )
            assert_staging_output_root(
                output_root,
                project_root,
                target_paths=(complete_path, latest_path, staging_suggest_cache, staging_cache_dir),
            )
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
    else:
        staging_cache_dir = formal_cache_dir
        staging_suggest_cache = project_suggest_cache
        if explicit_output:
            try:
                assert_staging_output_root(output_root, project_root)
            except ValueError as exc:
                print(str(exc), file=sys.stderr)
                return 2

    if not complete_path.exists():
        print(f"找不到 {complete_path}", file=sys.stderr)
        return 0

    missing = get_missing_ids_from_json(
        complete_path,
        staging_cache_dir,
        fallback_cache_dir=formal_cache_dir if staging_cache_dir != formal_cache_dir else None,
    )
    if not missing:
        print("没有带已核验豆瓣链接的 missing IDs")
        return 0

    _valid, not_found, errors = probe_missing_ids(missing)

    if not_found and args.apply:
        read_cache = staging_suggest_cache if (staging_suggest_cache.exists() or staging_suggest_cache.is_symlink()) else project_suggest_cache
        try:
            cc, cl = delete_ids_from_json(
                not_found,
                complete_path,
                latest_path,
                suggest_cache_path=staging_suggest_cache,
                suggest_cache_read_path=read_cache,
            )
        except (OSError, json.JSONDecodeError, UnicodeDecodeError, ValueError) as exc:
            print(f"清理 404 缓存/JSON 失败: {exc}", file=sys.stderr, flush=True)
            return 1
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
