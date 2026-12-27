#!/usr/bin/env python3
"""Render GitHub Actions step summary for CineScope automated data updates.

Parses the last-line JSON v1 output from ``run_update.py`` together with
``json/build_report.json`` and optional Maoyan auxiliary caches. Missing or
corrupt report files degrade gracefully so CI summary reporting never masks
the real update outcome.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

_SAFE_CATEGORY_ID = re.compile(r"^[a-zA-Z0-9_-]+$")


def parse_runner_last_line(log_path: Path) -> dict[str, Any] | None:
    """读取并校验 ``run_update.py`` 末行 JSON v1 契约。"""
    if not log_path.is_file():
        print(f"ci_summary: runner log not found: {log_path}", file=sys.stderr)
        return None
    try:
        lines = [line.strip() for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    except (OSError, UnicodeDecodeError) as exc:
        print(f"ci_summary: failed to read runner log ({log_path}): {exc}", file=sys.stderr)
        return None
    if not lines:
        print(f"ci_summary: runner log is empty: {log_path}", file=sys.stderr)
        return None

    try:
        result = json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        print(f"ci_summary: invalid runner last-line JSON: {exc}", file=sys.stderr)
        return None

    if not _is_valid_runner_v1(result):
        print("ci_summary: runner last-line JSON does not satisfy v1 schema", file=sys.stderr)
        return None
    return result


def _is_valid_runner_v1(payload: Any) -> bool:
    if not isinstance(payload, dict):
        return False
    if payload.get("schema_version") != 1:
        return False
    task = payload.get("task")
    status = payload.get("status")
    dry_run = payload.get("dry_run")
    published = payload.get("published")
    changed_files = payload.get("changed_files")
    if not isinstance(task, str) or not task.strip():
        return False
    if status == "partial":
        if task != "douban-cache" or published is not False or dry_run is not False or changed_files != []:
            return False
    elif status not in {"success", "failed"}:
        return False
    if not isinstance(dry_run, bool) or not isinstance(published, bool):
        return False
    if not isinstance(changed_files, list) or not all(isinstance(name, str) for name in changed_files):
        return False
    return True


def load_json_dict(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        print(f"ci_summary: failed to load JSON ({path}): {exc}", file=sys.stderr)
        return None
    return data if isinstance(data, dict) else None


def _format_fallback_note(fallback_summary: Any) -> str:
    if not isinstance(fallback_summary, dict):
        return ""
    total = fallback_summary.get("total")
    if not isinstance(total, int) or isinstance(total, bool) or total <= 0:
        return ""
    by_status = fallback_summary.get("byStatus")
    status_parts: list[str] = []
    if isinstance(by_status, dict):
        for code, count in sorted(by_status.items(), key=lambda pair: str(pair[0])):
            if isinstance(count, int) and not isinstance(count, bool) and count > 0:
                status_parts.append(f"{code}:{count}")
    elif isinstance(by_status, list):
        for pair in by_status:
            if isinstance(pair, (list, tuple)) and len(pair) == 2:
                code, count = pair
                if isinstance(count, int) and not isinstance(count, bool) and count > 0:
                    status_parts.append(f"{code}:{count}")
    samples_by_status = fallback_summary.get("sampleIdsByStatus")
    sample_note = ""
    if isinstance(samples_by_status, dict):
        s403 = samples_by_status.get("403")
        if isinstance(s403, list) and s403:
            sample_note = f", 403 samples: {len(s403)}"
    detail = ", ".join(status_parts) if status_parts else f"total:{total}"
    return f" (fallback {detail}{sample_note})"


def _collect_maoyan_stale_notes(project_root: Path) -> list[str]:
    notes: list[str] = []
    for filename, label in (
        ("json/maoyan_box_office.json", "maoyan_box_office"),
        ("json/maoyan_tv_heat.json", "maoyan_tv_heat"),
    ):
        payload = load_json_dict(project_root / filename)
        if not payload:
            continue
        metadata = payload.get("metadata")
        if isinstance(metadata, dict) and metadata.get("status") == "stale_upstream":
            updated = str(metadata.get("last_updated") or "unknown")
            notes.append(f"- `{label}`: `stale_upstream`（沿用缓存快照 `{updated}`）")
    return notes


def render_summary(
    *,
    publish_outcome: str,
    tmdb_available: str,
    runner_result: dict[str, Any] | None,
    build_report: dict[str, Any] | None,
    project_root: Path | None = None,
) -> str:
    """生成 Markdown 格式的 GitHub Step Summary。"""
    lines: list[str] = [
        "## 每日更新摘要",
        f"- **TMDB**: `{tmdb_available or 'unknown'}`",
    ]

    if runner_result and runner_result.get("status") == "partial":
        lines.append("- **部分进度** 已保存豆瓣刷新队列，本轮未发布。")
        if runner_result.get("error"):
            lines.append(f"- {runner_result['error']}")
        return "\n".join(lines) + "\n"

    if publish_outcome != "success":
        lines.append("- **状态**: 本轮失败或未执行，不引用旧报告。")
        if runner_result and runner_result.get("error"):
            lines.append(f"- **错误**: `{runner_result['error']}`")
        return "\n".join(lines) + "\n"

    if runner_result is None:
        lines.append("- **状态**: 本轮结果日志缺失或不符合 JSON v1 契约，不引用旧报告。")
        return "\n".join(lines) + "\n"

    if runner_result["status"] != "success":
        lines.append(f"- **状态**: 任务 `{runner_result['task']}` 执行失败，不引用旧报告。")
        if runner_result.get("error"):
            lines.append(f"- **错误**: `{runner_result['error']}`")
        return "\n".join(lines) + "\n"

    changed_files: list[str] = runner_result["changed_files"]
    published: bool = runner_result["published"]
    if runner_result["dry_run"]:
        lines.append(f"- **状态**: 预演成功（`dry_run=true`，待变更文件 {len(changed_files)} 个，未发布）。")
        return "\n".join(lines) + "\n"

    if not published and not changed_files:
        lines.append("- **状态**: 本轮成功，无内容变更。")
        return "\n".join(lines) + "\n"

    if not published:
        lines.append(f"- **状态**: 本轮生成变更 {len(changed_files)} 个，但未发布（`published=false`）。")
        return "\n".join(lines) + "\n"

    lines.append(f"- **状态**: 发布成功（任务 `{runner_result['task']}`，变更文件数：{len(changed_files)}）。")

    if project_root is not None:
        stale_notes = _collect_maoyan_stale_notes(project_root)
        if stale_notes:
            lines.append("")
            lines.append("### 上游降级告警")
            lines.extend(stale_notes)

    if "json/build_report.json" not in changed_files:
        lines.append("- **数据质量报告**: 本轮未更新 `json/build_report.json`。")
        return "\n".join(lines) + "\n"

    if (
        not isinstance(build_report, dict)
        or build_report.get("schema_version") != 2
        or not isinstance(build_report.get("categories"), list)
        or not build_report["categories"]
    ):
        lines.append("- **数据质量报告**: 本轮数据质量报告缺失或格式异常，待人工核对。")
        return "\n".join(lines) + "\n"

    quality_lines: list[str] = []
    for item in build_report["categories"]:
        if not isinstance(item, dict):
            quality_lines = []
            break
        category = item.get("id")
        quality = item.get("quality")
        if not isinstance(category, str) or not _SAFE_CATEGORY_ID.fullmatch(category) or not isinstance(quality, dict):
            quality_lines = []
            break
        count = quality.get("total_items")
        missing_rate = quality.get("missing_rate")
        fraction = missing_rate.get("rating") if isinstance(missing_rate, dict) else None
        if (
            type(count) is not int
            or count < 0
            or type(fraction) not in (int, float)
            or not (0 <= float(fraction) <= 1)
        ):
            quality_lines = []
            break
        fallback_note = _format_fallback_note(item.get("fallback_summary"))
        quality_lines.append(f"- `{category}`: {count} items, rating missing: {float(fraction):.0%}{fallback_note}")

    if not quality_lines:
        lines.append("- **数据质量报告**: 分类质量字段异常，待人工核对。")
        return "\n".join(lines) + "\n"

    lines.append("")
    lines.append("### 数据质量")
    lines.extend(quality_lines)

    # 兼容 douban_search_cache: null，不强依赖已退役字段
    subject_cache = build_report.get("douban_subject_cache")
    if isinstance(subject_cache, dict):
        hits = subject_cache.get("hits")
        misses = subject_cache.get("misses")
        if isinstance(hits, int) and isinstance(misses, int):
            lines.append(f"\n- **豆瓣详情缓存**: hits={hits}, misses={misses}")

    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成 CineScope GitHub Actions 更新摘要")
    parser.add_argument("--log", type=Path, help="run_update.py 日志路径（默认读 RUNNER_LOG_PATH）")
    parser.add_argument("--report", type=Path, default=Path("json/build_report.json"), help="build_report.json 路径")
    parser.add_argument("--project-root", type=Path, default=Path("."), help="仓库根目录")
    parser.add_argument("--outcome", default=None, help="发布步骤 outcome（默认读 PUBLISH_OUTCOME）")
    parser.add_argument("--tmdb-available", default=None, help="TMDB 可用标记（默认读 TMDB_AVAILABLE/tmdb_available）")
    args = parser.parse_args(argv)

    outcome = args.outcome if args.outcome is not None else os.environ.get("PUBLISH_OUTCOME", "unknown")
    tmdb_available = (
        args.tmdb_available
        if args.tmdb_available is not None
        else os.environ.get("TMDB_AVAILABLE", os.environ.get("tmdb_available", "unknown"))
    )
    log_path = args.log
    if log_path is None:
        env_log = os.environ.get("RUNNER_LOG_PATH", "").strip()
        if env_log:
            log_path = Path(env_log)

    runner_result = parse_runner_last_line(log_path) if log_path is not None else None
    report_path = args.report if args.report.is_absolute() else (args.project_root / args.report)
    build_report = load_json_dict(report_path)

    summary = render_summary(
        publish_outcome=outcome,
        tmdb_available=tmdb_available,
        runner_result=runner_result,
        build_report=build_report,
        project_root=args.project_root,
    )
    sys.stdout.write(summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
