#!/usr/bin/env python3
"""批量探测已核验豆瓣 subject 链接是否明确 404。

CLI 用法（默认只读 dry-run，显式 --apply 才会改写 CINESCOPE_OUTPUT_ROOT 下的 JSON）：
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
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import (  # noqa: E402
    atomic_write_json,
    extract_verified_douban_subject_id,
    make_lazy_browser_skill_caller,
    resolve_output_root,
    resolve_project_root,
)

SESSION = "douban-404-probe"

PROJECT_ROOT = resolve_project_root()
OUTPUT_ROOT = resolve_output_root()
CACHE_DIR = PROJECT_ROOT / ".cache" / "douban" / "subjects" / "movie"
MOVIE_JSON = OUTPUT_ROOT / "json" / "movie_cn_complete.json"
LATEST_JSON = OUTPUT_ROOT / "json" / "movie_cn_latest.json"

# 检查页面 title / URL / JSON-LD / 正文 404 特征，用于区分真实 404 与登录/限流/首页重定向。
EVAL_CODE = """(() => {
  const title = (document.title || '').trim();
  const hasLd = !!document.querySelector('script[type="application/ld+json"]');
  const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600);
  return JSON.stringify({title, hasLd, url: location.href, bodyText});
})()"""

_EXPLICIT_404_TITLES = {"页面不存在", "404", "404 Not Found"}
_UNKNOWN_MARKERS = ("登录", "验证码", "异常请求", "访问受限", "禁止访问", "没有访问权限", "sec.douban.com")
_UNKNOWN_HOSTS = {"sec.douban.com", "accounts.douban.com"}


def make_caller(daemon: str | None = None, session: str = SESSION) -> Callable[..., dict[str, Any]]:
    """返回懒加载绑定到一个 BrowserSkill session 的 call(action, args, timeout) 函数。

    ``daemon`` 仅为兼容旧调用方保留，不再作为 HTTP 地址使用。
    """
    _ = daemon
    return make_lazy_browser_skill_caller(session=session)


def classify_probe_info(info: dict[str, Any]) -> str:
    """把 probe 页面信息分类为 ``'404'`` / ``'valid'`` / ``'unknown'``。

    只有明确的豆瓣 404 页面才返回 ``'404'``；首页重定向、登录页、风控/限流页或
    信息缺失一律返回 ``'unknown'``，避免误删有效条目或误清链接。
    """
    if not isinstance(info, dict):
        return "unknown"

    title = str(info.get("title") or "").strip()
    url = str(info.get("url") or "").strip()
    body_text = str(info.get("bodyText") or "").strip()
    has_ld = bool(info.get("hasLd"))

    parsed_host = ""
    parsed_path = ""
    if url:
        try:
            parsed = urlparse(url)
            parsed_host = (parsed.hostname or "").lower()
            parsed_path = parsed.path or ""
        except ValueError:
            return "unknown"

    if parsed_host in _UNKNOWN_HOSTS:
        return "unknown"
    if any(marker in title or marker in body_text for marker in _UNKNOWN_MARKERS):
        return "unknown"

    # 明确重定向到首页或非 subject 路径时视为 unknown（限流或反爬也可能触发首页跳回）。
    if url and (parsed_path in {"", "/"} or "/subject/" not in parsed_path):
        return "unknown"

    if title in _EXPLICIT_404_TITLES or "你想访问的页面不存在" in body_text:
        return "404"

    if title == "豆瓣电影" and not has_ld:
        return "unknown"

    if has_ld or (title and title != "豆瓣电影"):
        return "valid"

    return "unknown"


def is_404(info: dict[str, Any]) -> bool:
    """判定 probe 返回的 page info 是否为明确的豆瓣 404 页面。"""
    return classify_probe_info(info) == "404"


def probe_missing_ids(
    ids: list[str],
    session: str | None = None,
    delay: float = 2.0,
    verbose: bool = True,
    caller: Callable[..., dict[str, Any]] | None = None,
) -> tuple[list[str], list[str], list[tuple[str, str]]]:
    """批量 probe 豆瓣 subject IDs，返回 ``(valid_ids, not_found_ids, errors)``。

    - ``valid_ids``：页面正常，可安全抓取
    - ``not_found_ids``：确认明确 404（需清理失效豆瓣链接）
    - ``errors``：网络/daemon/登录/风控/首页重定向等 ``unknown`` 状态，保留重试
    """
    owns_caller = caller is None
    active_caller = caller if caller is not None else (make_caller(session=session) if session else make_caller())
    n = len(ids)
    if verbose:
        print(f"probe 总数: {n}", flush=True)

    valid: list[str] = []
    not_found: list[str] = []
    errors: list[tuple[str, str]] = []

    try:
        for i, sid in enumerate(ids):
            url = f"https://movie.douban.com/subject/{sid}/"
            nav = active_caller("navigate", {"url": url}, timeout=30)
            if nav.get("ok") is False or not nav.get("final_url"):
                errors.append((sid, str(nav.get("error") or "navigate fail")))
                if verbose:
                    print(f"[{i + 1}/{n}] {sid} ... ❌ navigate err", flush=True)
                continue

            if delay > 0:
                time.sleep(delay)

            ev = active_caller("evaluate", {"code": EVAL_CODE}, timeout=15)
            if ev.get("ok") is False or not isinstance(ev.get("value"), str):
                errors.append((sid, str(ev.get("error") or "evaluate fail")))
                if verbose:
                    print(f"[{i + 1}/{n}] {sid} ... ❌ evaluate err", flush=True)
                continue

            try:
                info = json.loads(ev["value"])
            except (TypeError, json.JSONDecodeError):
                errors.append((sid, "JSON parse"))
                continue

            status = classify_probe_info(info)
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
                if verbose:
                    print(f"[{i + 1}/{n}] {sid} ... ⚠️ {reason}", flush=True)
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
    """仅从带 ``douban_link_verified is True`` 且合法豆瓣链接的条目提取未缓存 subject ID。

    无豆瓣链接的 TMDB 条目会被跳过（留给 ``douban-match`` 补链，绝不进 404 探测）。
    """
    data = json.loads(movie_json.read_text(encoding="utf-8"))
    missing: list[str] = []
    seen: set[str] = set()
    for movie in data.get("movies", []):
        sid = extract_verified_douban_subject_id(movie, "movie")
        if not sid or sid in seen:
            continue
        if not (cache_dir / f"{sid}.json").exists():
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
    if cleaned:
        metadata = data.setdefault("metadata", {})
        if isinstance(metadata, dict):
            metadata["total_items"] = len(movies)
        atomic_write_json(path, data)
    return cleaned


def delete_ids_from_json(
    not_found_ids: list[str],
    complete_json: Path | None = None,
    latest_json: Path | None = None,
) -> tuple[int, int]:
    """清理明确 404 的失效豆瓣链接（保留 TMDB 作品元数据并同步 total_items）。

    为兼容既有调用方保留函数名，但不再整条删除有效 TMDB 电影记录。
    返回 ``(complete_cleaned, latest_cleaned)``。
    """
    target_root = resolve_output_root()
    complete_path = complete_json if complete_json is not None else target_root / "json" / "movie_cn_complete.json"
    latest_path = latest_json if latest_json is not None else target_root / "json" / "movie_cn_latest.json"
    not_found_set = {str(sid).strip() for sid in not_found_ids if str(sid).strip()}
    if not not_found_set:
        return 0, 0
    cleaned_complete = _update_movie_file(complete_path, not_found_set)
    cleaned_latest = _update_movie_file(latest_path, not_found_set)
    return cleaned_complete, cleaned_latest


def main() -> int:
    """CLI 默认只读 ``--dry-run``；显式 ``--apply`` 仅允许写入独立 staging ``CINESCOPE_OUTPUT_ROOT``。"""
    parser = argparse.ArgumentParser(description="探测已核验豆瓣电影链接是否明确 404")
    parser.add_argument(
        "--apply",
        action="store_true",
        help="将明确 404 的失效豆瓣链接清理结果写入 CINESCOPE_OUTPUT_ROOT（不得直接指向正式仓库）",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只读探测并汇总（默认行为）",
    )
    args = parser.parse_args()

    output_root = resolve_output_root()
    project_root = resolve_project_root()
    if args.apply and output_root == project_root:
        print(
            "拒绝直接改写正式仓库 JSON：请先设置独立 staging 目录的 CINESCOPE_OUTPUT_ROOT 后再传 --apply。",
            file=sys.stderr,
        )
        return 2

    complete_path = output_root / "json" / "movie_cn_complete.json"
    latest_path = output_root / "json" / "movie_cn_latest.json"
    cache_dir = project_root / ".cache" / "douban" / "subjects" / "movie"

    if not complete_path.exists():
        print(f"找不到 {complete_path}")
        return 0

    missing = get_missing_ids_from_json(complete_path, cache_dir)
    if not missing:
        print("没有带已核验豆瓣链接的 missing IDs")
        return 0

    _valid, not_found, errors = probe_missing_ids(missing)

    if not_found and args.apply:
        cc, cl = delete_ids_from_json(not_found, complete_path, latest_path)
        print(f"\n已在 staging 清理 movie_cn_complete 失效豆瓣链接 {cc} 条", flush=True)
        print(f"已在 staging 清理 movie_cn_latest 失效豆瓣链接 {cl} 条", flush=True)
    elif not_found:
        print(f"\n[DRY RUN] 发现 {len(not_found)} 个明确 404 链接，未改写 JSON: {', '.join(not_found)}", flush=True)
    else:
        print("\n无需清理", flush=True)

    if errors:
        print(f"\n⚠️ {len(errors)} 个 probe unknown/错误（保留重试）", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
