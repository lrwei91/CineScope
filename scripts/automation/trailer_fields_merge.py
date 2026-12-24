#!/usr/bin/env python3
"""只把生成结果里的 `trailers` 字段合并回现有目录。

背景：`trailers` 任务原先直接重建 movie_cn/tv_cn，重建用豆瓣集合+TMDB 重新组装条目，
会把历史回捞的剧集和豆瓣链接/评分冲掉（2026-10-31 tv_cn 989→365，链接缺失率上涨 40pp）。
预告片任务只应该更新预告片字段，其余主数据保持原样。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import (  # noqa: E402
    assert_staging_output_root,
    atomic_write_json,
    has_explicit_output_root,
    resolve_output_root,
    resolve_path_under_root,
    resolve_project_root,
)

_SAFE_CATEGORY = re.compile(r"^[a-z0-9_]+$")


def load_items(path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"{path}: 顶层结构必须为对象")
    items = payload.get("shows") if "shows" in payload else payload.get("movies")
    if not isinstance(items, list):
        raise ValueError(f"{path}: 未找到 shows/movies 数组")
    return payload, items


def _merge_single_file(generated_path: Path, target_path: Path) -> tuple[int, int]:
    _gen_payload, gen_items = load_items(generated_path)
    target_payload, target_items = load_items(target_path)
    gen_by_id = {
        str(item.get("id")): item
        for item in gen_items
        if isinstance(item, dict) and item.get("id") is not None
    }

    updated = 0
    for item in target_items:
        if not isinstance(item, dict):
            continue
        source = gen_by_id.get(str(item.get("id")))
        if not source:
            continue
        trailers = source.get("trailers")
        if not isinstance(trailers, list):
            continue
        if item.get("trailers") != trailers:
            item["trailers"] = trailers
            updated += 1

    if updated:
        atomic_write_json(target_path, target_payload, indent=2, ensure_ascii=False)
    return updated, len(target_items)


def _assert_no_symlink_components(base: Path, *parts: str) -> Path:
    cursor = base
    for part in parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise ValueError(f"拒绝通过符号链接访问路径: {cursor}")
    return cursor


def merge_trailers(generated_root: Path, target_root: Path, categories: list[str]) -> dict[str, dict[str, Any]]:
    generated_base = Path(generated_root)
    target_base = Path(target_root)
    explicit_output = has_explicit_output_root()
    output_root = resolve_output_root()
    project_root = resolve_project_root()

    report: dict[str, dict[str, Any]] = {}
    for category in categories:
        clean_category = str(category or "").strip()
        if not _SAFE_CATEGORY.fullmatch(clean_category):
            report[clean_category or str(category)] = {"skipped": "非法分类名"}
            continue

        raw_generated_complete = _assert_no_symlink_components(
            generated_base, "json", f"{clean_category}_complete.json"
        )
        raw_target_complete = _assert_no_symlink_components(
            target_base, "json", f"{clean_category}_complete.json"
        )
        generated_complete = resolve_path_under_root(generated_base, "json", f"{clean_category}_complete.json")
        target_complete = resolve_path_under_root(target_base, "json", f"{clean_category}_complete.json")
        if (
            generated_complete is None
            or target_complete is None
            or not raw_generated_complete.is_file()
            or not raw_target_complete.is_file()
        ):
            report[clean_category] = {"skipped": "缺少 generated 或 target"}
            continue

        if explicit_output:
            assert_staging_output_root(output_root, project_root, target_paths=(raw_target_complete,))

        updated, total = _merge_single_file(generated_complete, target_complete)
        category_entry: dict[str, Any] = {"updated": updated, "total": total}

        raw_generated_latest = _assert_no_symlink_components(
            generated_base, "json", f"{clean_category}_latest.json"
        )
        raw_target_latest = _assert_no_symlink_components(
            target_base, "json", f"{clean_category}_latest.json"
        )
        generated_latest = resolve_path_under_root(generated_base, "json", f"{clean_category}_latest.json")
        target_latest = resolve_path_under_root(target_base, "json", f"{clean_category}_latest.json")
        if (
            generated_latest is not None
            and target_latest is not None
            and raw_generated_latest.is_file()
            and raw_target_latest.is_file()
        ):
            if explicit_output:
                assert_staging_output_root(output_root, project_root, target_paths=(raw_target_latest,))
            latest_updated, latest_total = _merge_single_file(generated_latest, target_latest)
            category_entry["latest_updated"] = latest_updated
            category_entry["latest_total"] = latest_total

        report[clean_category] = category_entry
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="合并预告片字段")
    parser.add_argument("--generated", required=True, help="生成结果根目录（含 json/）")
    parser.add_argument("--target", required=True, help="要被更新的目录根（含 json/）")
    parser.add_argument("--categories", default="movie_cn,tv_cn")
    args = parser.parse_args(argv)

    categories = [value.strip() for value in args.categories.split(",") if value.strip()]
    try:
        report = merge_trailers(Path(args.generated), Path(args.target), categories)
    except (OSError, ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        print(f"合并预告片字段失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
