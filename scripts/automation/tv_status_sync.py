#!/usr/bin/env python3
"""国产剧豆瓣连载状态每日同步工具。

- 读取 tv_cn_complete.json，双向预筛未完结、未来首播或存在状态冲突的剧集
- 仅从 douban_link_verified is True 的合法豆瓣链接提取纯 ASCII 数字 subject ID
- 用 requests.Session 复用连接请求 Rexxar API，强制校验非空最终 URL、错误键、响应 ID 与严格字符串类型
- 独立检查并修复 tv_cn_complete.json 与 tv_cn_latest.json 的既有差异、残留字段和 metadata.total_items
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

try:
    import requests
except ImportError:
    requests = None  # type: ignore[assignment]

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import (  # noqa: E402
    assert_staging_output_root,
    atomic_write_json,
    ensure_season_zero,
    extract_rexxar_tv_id_from_url,
    extract_verified_douban_subject_id,
    has_explicit_output_root,
    is_ascii_digits,
    resolve_output_root,
    resolve_path_under_root,
    season_zero,
)

ROOT = resolve_output_root()
JSON_PATH = ROOT / "json" / "tv_cn_complete.json"

API_FAIL_THRESHOLD = 3
API_MAX_RETRIES = 2
API_RETRY_BACKOFF = 1.5

API_HEADERS = {
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
    "Referer": "https://m.douban.com/",
}

_NEGATED_FINISH_RE = re.compile(r"(?:暂未|尚未|没有|还没|并未|未)完结")
_UNFINISHED_STATUSES = {"Returning Series", "In Production", "Planned"}
_PLACEHOLDER_EPISODE_INFOS = {
    "待定",
    "暂无",
    "暂无信息",
    "未知",
    "敬请期待",
    "即将开播",
    "即将上线",
    "未定",
    "未开播",
    "未播出",
    "tbd",
    "tba",
    "n/a",
    "none",
    "null",
    "-",
    "--",
}
_SYNC_FIELDS = ("status", "episodes_info", "in_production", "number_of_episodes", "api_fail_count")


def _is_meaningful_episodes_info(text: str) -> bool:
    """区分真实集数/连载文案与“待定/暂无/未知”等无进展占位文案。"""
    cleaned = text.strip()
    return bool(cleaned) and cleaned.lower() not in _PLACEHOLDER_EPISODE_INFOS


def load_json(path: Path | None = None) -> dict[str, Any]:
    target = path if path is not None else JSON_PATH
    return json.loads(target.read_text(encoding="utf-8"))


def save_json(data: dict[str, Any], path: Path | None = None) -> None:
    target = path if path is not None else JSON_PATH
    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        metadata = {}
        data["metadata"] = metadata
    metadata["last_updated"] = datetime.now(timezone.utc).isoformat()
    shows = data.get("shows")
    if isinstance(shows, list):
        metadata["total_items"] = len(shows)
    atomic_write_json(target, data)


def _safe_positive_int(value: Any) -> int:
    """安全解析正整数集数；拒绝 bool、'待定'、负数或异常类型，不抛 ValueError。"""
    if isinstance(value, bool) or value is None:
        return 0
    if isinstance(value, int):
        return value if value > 0 else 0
    if not isinstance(value, str) or not is_ascii_digits(value):
        return 0
    parsed = int(value.strip())
    return parsed if parsed > 0 else 0


def _is_finished_text(text: str) -> bool:
    """判定文案是否表示已完结，显式排除“未完结”“暂未完结”“尚未完结”等否定表述。"""
    if not text:
        return False
    if "集全" in text:
        return True
    cleaned = _NEGATED_FINISH_RE.sub("", text)
    return "完结" in cleaned


def is_finished(show: dict[str, Any]) -> bool:
    """判断是否已完结（保留 in_production is False 完结约定并排除否定文案）。"""
    status = str(show.get("status") or "")
    ep_info = str(show.get("episodes_info") or "")
    if _is_finished_text(status) or _is_finished_text(ep_info):
        return True
    if status == "Ended":
        return True
    if show.get("in_production") is False:
        return True
    return False


def is_future_air_date(show: dict[str, Any], *, today: date | None = None) -> bool:
    """判断剧集首播日期是否仍在未来（未播剧不应被误判为完结）。"""
    s0 = season_zero(show)
    raw = str(show.get("first_air_date") or s0.get("air_date") or "").strip()[:10]
    if not raw:
        return False
    try:
        air_date = date.fromisoformat(raw)
    except ValueError:
        return False
    reference = today if today is not None else date.today()
    return air_date > reference


def has_status_conflict(show: dict[str, Any], *, today: date | None = None) -> bool:
    """识别双向状态冲突：未来剧误标完结、完结文案配 in_production=True、连载状态配 False 等。"""
    status = str(show.get("status") or "")
    ep_info = str(show.get("episodes_info") or "")
    in_prod = show.get("in_production")
    finished_text = _is_finished_text(status) or _is_finished_text(ep_info) or status == "Ended"
    unfinished_text = (
        status in _UNFINISHED_STATUSES
        or "更新至" in status
        or "更新至" in ep_info
        or bool(_NEGATED_FINISH_RE.search(status))
        or bool(_NEGATED_FINISH_RE.search(ep_info))
    )
    if is_future_air_date(show, today=today) and (in_prod is False or finished_text):
        return True
    if in_prod is False and unfinished_text:
        return True
    if in_prod is True and finished_text:
        return True
    if status == "Ended" and ("更新至" in ep_info or bool(_NEGATED_FINISH_RE.search(ep_info))):
        return True
    return False


def select_shows_to_sync(shows: list[dict[str, Any]], *, today: date | None = None) -> list[dict[str, Any]]:
    """筛选需要同步校准的剧集：未完结、未来首播或存在双向状态冲突。"""
    return [
        show
        for show in shows
        if not is_finished(show) or is_future_air_date(show, today=today) or has_status_conflict(show, today=today)
    ]


def _request_exceptions() -> tuple[type[BaseException], ...]:
    base: list[type[BaseException]] = [OSError, ValueError, TypeError, json.JSONDecodeError]
    if requests is not None and hasattr(requests, "RequestException"):
        base.append(requests.RequestException)
    return tuple(base)


def fetch_api_with_status(
    sid: str,
    *,
    session: Any | None = None,
    max_retries: int = API_MAX_RETRIES,
) -> tuple[dict[str, Any] | None, str]:
    """调用 Rexxar API 并严格校验非空最终 URL、错误键、响应 ID 与严格字符串字段。"""
    if not is_ascii_digits(sid):
        return None, "transient"
    clean_sid = str(sid).strip()
    if requests is None and session is None:
        return None, "transient"

    url = f"https://m.douban.com/rexxar/api/v2/tv/{clean_sid}"
    client = session if session is not None else requests
    last_outcome = "transient"
    handled_errors = _request_exceptions()

    for attempt in range(max_retries + 1):
        try:
            response = client.get(url, headers=API_HEADERS, timeout=10)
            status_code = response.status_code
            response_url = getattr(response, "url", None)
            if not isinstance(response_url, str) or extract_rexxar_tv_id_from_url(response_url) != clean_sid:
                print(
                    f"  ⚠ API 最终地址缺失或不匹配 ({response_url!r})，视为临时异常",
                    file=sys.stderr,
                )
                return None, "transient"

            if status_code == 200:
                data = response.json()
                if not isinstance(data, dict):
                    print("  ⚠ API 响应不是对象，视为临时异常", file=sys.stderr)
                    return None, "transient"
                if any(data.get(key) not in (None, False, "", 0, "0") for key in ("code", "banned", "error", "msg", "message")):
                    print("  ⚠ API 响应包含业务错误或封禁字段，视为临时异常", file=sys.stderr)
                    return None, "transient"
                resp_id = data.get("id")
                if resp_id is None or not is_ascii_digits(str(resp_id)) or str(resp_id).strip() != clean_sid:
                    print(
                        f"  ⚠ API 响应 ID 不匹配 (expected={clean_sid}, got={resp_id!r})",
                        file=sys.stderr,
                    )
                    return None, "transient"
                has_ep_info_key = "episodes_info" in data
                raw_ep_info = data.get("episodes_info")
                if has_ep_info_key and not isinstance(raw_ep_info, str):
                    print(f"  ⚠ API episodes_info 非字符串 ({type(raw_ep_info).__name__})，视为临时异常", file=sys.stderr)
                    return None, "transient"
                raw_title = data.get("title")
                if raw_title is not None and not isinstance(raw_title, str):
                    print(f"  ⚠ API title 非字符串 ({type(raw_title).__name__})，视为临时异常", file=sys.stderr)
                    return None, "transient"
                clean_ep_info = (raw_ep_info or "").strip()
                meaningful_info = _is_meaningful_episodes_info(clean_ep_info)
                safe_ep_count = _safe_positive_int(data.get("episodes_count"))
                if not meaningful_info and safe_ep_count <= 0:
                    print("  ⚠ API 响应既无有效 episodes_info（或仅为占位文案）也无正整数 episodes_count，视为临时异常", file=sys.stderr)
                    return None, "transient"
                return {
                    "id": clean_sid,
                    "episodes_info": clean_ep_info if meaningful_info else "",
                    "episodes_count": safe_ep_count,
                    "title": raw_title or "",
                }, "ok"
            if status_code == 404:
                print(f"  ⚠ HTTP 404 (size={len(response.content)})", file=sys.stderr)
                return None, "not_found"
            print(f"  ⚠ HTTP {status_code} (size={len(response.content)})", file=sys.stderr)
            last_outcome = "transient"
            if status_code not in {429, 500, 502, 503, 504}:
                return None, last_outcome
        except handled_errors as exc:
            print(f"  ⚠ 网络/解析异常: {type(exc).__name__}: {exc}", file=sys.stderr)
            last_outcome = "transient"

        if attempt < max_retries:
            time.sleep(API_RETRY_BACKOFF * (attempt + 1))

    return None, last_outcome


def fetch_api(sid: str) -> dict[str, Any] | None:
    """兼容旧调用方：仅返回 API 数据字典或 None。"""
    data, _ = fetch_api_with_status(sid)
    return data


def format_updated_line(updated: list[dict[str, Any]]) -> str:
    """将本次有状态变化的剧名整理成逐行通知。"""
    names = [str(item.get("name", "")).strip() for item in updated]
    names = [name for name in names if name]
    if not names:
        return ""
    lines = ["📊 本次更新："]
    lines.extend(f"📊 {name}" for name in names)
    return "\n".join(lines)


def apply_total_episodes(show: dict[str, Any], season0: dict[str, Any], total: int, changes: list[str]) -> bool:
    """把豆瓣 episodes_count 写进 number_of_episodes 与 season0.episode_count。"""
    safe_total = _safe_positive_int(total)
    if safe_total <= 0:
        return False

    changed = False
    if show.get("number_of_episodes") != safe_total:
        changes.append(f"number_of_episodes: {show.get('number_of_episodes')} → {safe_total}")
        show["number_of_episodes"] = safe_total
        changed = True

    if season0.get("episode_count") != safe_total:
        changes.append(f"s0.episode_count: {season0.get('episode_count')} → {safe_total}")
        target_s0 = ensure_season_zero(show)
        target_s0["episode_count"] = safe_total
        changed = True

    return changed


def apply_api_update(
    show: dict[str, Any],
    api_data: dict[str, Any],
    *,
    today: date | None = None,
) -> tuple[bool, bool, list[str]]:
    """将 API 数据应用到单条 show，返回 ``(content_changed, total_ep_changed, changes)``。"""
    raw_ep_info = api_data.get("episodes_info")
    if raw_ep_info is not None and not isinstance(raw_ep_info, str):
        return False, False, ["ignored non-string episodes_info"]

    api_ep_info = (raw_ep_info or "").strip()
    if not _is_meaningful_episodes_info(api_ep_info):
        api_ep_info = ""
    api_ep_count = _safe_positive_int(api_data.get("episodes_count"))
    s0 = season_zero(show)
    future_show = is_future_air_date(show, today=today)

    changes: list[str] = []
    content_changed = False
    old_ep_info = str(show.get("episodes_info") or "")
    old_status = str(show.get("status") or "")
    old_in_prod = show.get("in_production", True)

    # 未来未播剧收到仅集数或提前完结响应时，确保恢复在制/待播标志，防首播当天被锁死跳过。
    if future_show:
        if old_in_prod is not True:
            changes.append(f"in_production: {old_in_prod} → True (future air date)")
            show["in_production"] = True
            content_changed = True
        if old_status == "Ended" or _is_finished_text(old_status):
            changes.append(f"status: '{old_status}' → 'Returning Series' (future air date)")
            show["status"] = "Returning Series"
            content_changed = True
        if api_ep_info and api_ep_info != old_ep_info:
            if _is_finished_text(api_ep_info):
                changes.append(f"skipped premature finish for future air date: '{api_ep_info}'")
            else:
                changes.append(f"episodes_info: '{old_ep_info}' → '{api_ep_info}'")
                show["episodes_info"] = api_ep_info
                content_changed = True
                if api_ep_info.startswith("更新至") and old_status != api_ep_info:
                    changes.append(f"status: '{old_status}' → '{api_ep_info}'")
                    show["status"] = api_ep_info
        total_changed = apply_total_episodes(show, s0, api_ep_count, changes)
        return content_changed, total_changed, changes

    if not api_ep_info and api_ep_count > 0:
        total_changed = apply_total_episodes(show, s0, api_ep_count, changes)
        return False, total_changed, changes

    if api_ep_info and api_ep_info != old_ep_info:
        changes.append(f"episodes_info: '{old_ep_info}' → '{api_ep_info}'")
        show["episodes_info"] = api_ep_info
        content_changed = True

    if _is_finished_text(api_ep_info):
        new_status = api_ep_info
    elif api_ep_info.startswith("更新至") or _NEGATED_FINISH_RE.search(api_ep_info):
        new_status = api_ep_info
    else:
        new_status = old_status

    if new_status and new_status != old_status:
        changes.append(f"status: '{old_status}' → '{new_status}'")
        show["status"] = new_status
        content_changed = True

    if _is_finished_text(new_status) or new_status == "Ended":
        if old_in_prod is not False:
            changes.append(f"in_production: {old_in_prod} → False")
            show["in_production"] = False
            content_changed = True
    elif "更新至" in new_status or _NEGATED_FINISH_RE.search(new_status):
        if old_in_prod is not True:
            changes.append(f"in_production: {old_in_prod} → True")
            show["in_production"] = True
            content_changed = True

    total_changed = apply_total_episodes(show, s0, api_ep_count, changes)
    return content_changed, total_changed, changes


def sync_latest_from_complete(
    complete_shows: list[dict[str, Any]],
    latest_path: Path,
    *,
    dry_run: bool = False,
) -> int:
    """按条目 ID 同步 complete 与 latest（含清理残留 api_fail_count 与补建 metadata.total_items）。"""
    if not latest_path.exists():
        return 0
    latest_data = load_json(latest_path)
    latest_shows = latest_data.get("shows")
    if not isinstance(latest_shows, list):
        return 0

    by_id = {str(show.get("id")): show for show in complete_shows if isinstance(show, dict) and show.get("id") is not None}
    updated_count = 0

    for target in latest_shows:
        if not isinstance(target, dict):
            continue
        source = by_id.get(str(target.get("id")))
        if not source:
            continue
        changed = False
        for key in _SYNC_FIELDS:
            if key in source:
                if target.get(key) != source.get(key):
                    target[key] = source[key]
                    changed = True
            elif key == "api_fail_count" and key in target:
                del target[key]
                changed = True
        src_s0 = season_zero(source)
        if src_s0 and "episode_count" in src_s0:
            tgt_s0 = ensure_season_zero(target)
            if tgt_s0.get("episode_count") != src_s0.get("episode_count"):
                tgt_s0["episode_count"] = src_s0["episode_count"]
                changed = True
        if changed:
            updated_count += 1

    metadata = latest_data.get("metadata")
    total_fixed = not isinstance(metadata, dict) or metadata.get("total_items") != len(latest_shows)

    if (updated_count or total_fixed) and not dry_run:
        save_json(latest_data, latest_path)
    return updated_count if updated_count else (1 if total_fixed else 0)


def main(argv: list[str] | None = None) -> int:
    if requests is None:
        print("请先安装: pip install requests", file=sys.stderr)
        return 1

    parser = argparse.ArgumentParser(description="国产剧豆瓣连载状态每日同步")
    parser.add_argument("--dry-run", action="store_true", help="只打印，不写入")
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="只打摘要，不逐条 (cron 默认走 quiet，调试加 --verbose)",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="逐条打印详细信息",
    )
    args = parser.parse_args(argv)
    verbose = args.verbose
    quiet = args.quiet or not verbose

    explicit_output = has_explicit_output_root()
    output_root = resolve_output_root()
    if explicit_output:
        try:
            assert_staging_output_root(output_root)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
    complete_path = resolve_path_under_root(output_root, "json", "tv_cn_complete.json")
    latest_path = resolve_path_under_root(output_root, "json", "tv_cn_latest.json")
    if complete_path is None or latest_path is None:
        print(f"拒绝访问越界或符号链接逃逸路径（输出根目录: {output_root}）", file=sys.stderr)
        return 2
    if explicit_output:
        try:
            assert_staging_output_root(output_root, target_paths=(complete_path, latest_path))
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2

    if not complete_path.exists():
        print(f"找不到 {complete_path}", file=sys.stderr)
        return 1

    data = load_json(complete_path)
    shows = data["shows"]
    metadata = data.get("metadata")
    complete_total_mismatch = not isinstance(metadata, dict) or metadata.get("total_items") != len(shows)

    if not quiet:
        print(f"📺 共 {len(shows)} 部国产剧")

    active_shows = select_shows_to_sync(shows)
    finished_count = len(shows) - len(active_shows)
    if not quiet:
        print(f"  已完结跳过: {finished_count} 部")
        print(f"  待检查: {len(active_shows)} 部")

    updated: list[dict[str, Any]] = []
    metadata_updated = 0
    skipped = 0
    failed = 0
    auto_skipped = 0
    fail_counts_changed = False

    if active_shows:
        with requests.Session() as session:
            for i, show in enumerate(active_shows):
                name = str(show.get("name") or show.get("id") or "")
                sid = extract_verified_douban_subject_id(show, "tv")

                if show.get("api_fail_count", 0) >= API_FAIL_THRESHOLD:
                    auto_skipped += 1
                    skipped += 1
                    if not quiet:
                        print(f"  [{i + 1}/{len(active_shows)}] {name}... ⏭ 连续 404 {show['api_fail_count']} 次自动跳过")
                    continue

                if not sid:
                    skipped += 1
                    if not quiet:
                        print(f"  [{i + 1}/{len(active_shows)}] {name}... ⏭ 缺已核验豆瓣链接，跳过")
                    continue

                if not quiet:
                    print(f"  [{i + 1}/{len(active_shows)}] {name}({sid})...", end=" ", flush=True)

                api_data, outcome = fetch_api_with_status(sid, session=session)
                if api_data is None:
                    failed += 1
                    skipped += 1
                    if outcome == "not_found":
                        show["api_fail_count"] = int(show.get("api_fail_count", 0)) + 1
                        fail_counts_changed = True
                    if not quiet:
                        label = "404" if outcome == "not_found" else "临时异常"
                        print(f"⚠ API {label}", file=sys.stderr)
                    if i < len(active_shows) - 1:
                        time.sleep(1)
                    continue

                if show.get("api_fail_count", 0) > 0:
                    show["api_fail_count"] = 0
                    fail_counts_changed = True

                content_changed, total_changed, changes = apply_api_update(show, api_data)
                if content_changed:
                    updated.append({"name": name, "id": sid, "changes": changes})
                    if not quiet:
                        print(f"✅ {', '.join(changes)}")
                elif total_changed:
                    metadata_updated += 1
                    if not quiet:
                        print(f"✅ (校准总集数) {', '.join(changes)}")
                else:
                    skipped += 1
                    if not quiet:
                        print("无变化")

                if i < len(active_shows) - 1:
                    time.sleep(1)

    latest_synced = sync_latest_from_complete(shows, latest_path, dry_run=args.dry_run)

    if not active_shows and not latest_synced and not complete_total_mismatch:
        print("✅ 全部已完结，无需同步")
        return 0

    if quiet:
        tz = timezone(timedelta(hours=8))
        ts = datetime.now(tz).strftime("%m-%d %H:%M")
        print(f"📌 国产剧同步 · {ts}")
        print()
        parts = [
            f"共 {len(shows)}",
            f"完结跳过 {finished_count}",
            f"待检查 {len(active_shows)}",
            f"更新 {len(updated)}",
            f"无变化 {skipped}",
        ]
        if metadata_updated:
            parts.append(f"校准总集数 {metadata_updated}")
        if latest_synced:
            parts.append(f"同步latest {latest_synced}")
        if auto_skipped:
            parts.append(f"自动跳过 {auto_skipped}")
        if failed:
            parts.append(f"API 失败 {failed}")
        print("📊 " + " / ".join(parts))
        updated_line = format_updated_line(updated)
        if updated_line:
            print(updated_line)
    else:
        print("\n📊 同步完成:")
        print(f"  更新: {len(updated)} 部")
        print(f"  无变化: {skipped} 部")
        if metadata_updated:
            print(f"  校准总集数: {metadata_updated} 部")
        if latest_synced:
            print(f"  修复/同步 latest: {latest_synced} 条")
        if auto_skipped:
            print(f"  自动跳过: {auto_skipped} 部")
        print(f"  API 失败: {failed} 部")

    if not args.dry_run and (updated or metadata_updated or fail_counts_changed or complete_total_mismatch):
        save_json(data, complete_path)
        if not quiet:
            print(f"\n✅ 已原子写入 {complete_path.name}（同步 {latest_path.name}: {latest_synced} 条）")
    elif not args.dry_run and latest_synced:
        if not quiet:
            print(f"\n✅ 已修复并原子写入 {latest_path.name}: {latest_synced} 条")
    elif (updated or metadata_updated or latest_synced or complete_total_mismatch) and args.dry_run:
        if not quiet:
            print(
                f"\n[DRY RUN] 将更新 {len(updated)} 部剧，"
                f"校准总集数 {metadata_updated} 部，同步 latest {latest_synced} 条（未写入）"
            )
            for item in updated:
                print(f"  - {item['name']}({item['id']}): {', '.join(item['changes'])}")
    elif not quiet:
        print("\n✅ 无变化")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
