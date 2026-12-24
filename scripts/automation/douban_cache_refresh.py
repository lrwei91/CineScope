#!/usr/bin/env python3
"""豆瓣缓存每周自动更新脚本。

默认只读 ``--dry-run``；``--dry-run`` 与 ``--apply`` 互斥。
显式传 ``--apply`` 且 ``CINESCOPE_OUTPUT_ROOT`` 指向所有受保护仓库根之外的独立 staging 时，
才会清理明确 404 的失效豆瓣链接与 ``suggest_matches.json`` 映射，并将新抓取缓存写入 staging。
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import (  # noqa: E402
    assert_staging_output_root,
    has_explicit_output_root,
    is_ascii_digits,
    resolve_output_root,
    resolve_project_root,
    resolve_project_suggest_cache_path,
    resolve_subject_cache_dir,
    resolve_suggest_cache_path,
)
from douban_probe_404 import (  # noqa: E402
    delete_ids_from_json,
    get_missing_ids_from_json,
    probe_missing_ids,
)

SCRAPER = Path(__file__).resolve().parent / "douban_browser_scraper.py"


def get_missing_ids(
    movie_json: Path | None = None,
    cache_dir: Path | None = None,
) -> list[str]:
    """从 movie_cn_complete.json 提取有合法已核验豆瓣链接且缓存缺失/失效的 subject ID。"""
    project_root = resolve_project_root()
    output_root = resolve_output_root()
    target_json = movie_json if movie_json is not None else output_root / "json" / "movie_cn_complete.json"
    primary_cache = (
        cache_dir
        if cache_dir is not None
        else resolve_subject_cache_dir(
            "movie",
            output_root=output_root if has_explicit_output_root() else None,
            project_root=project_root,
            for_write=has_explicit_output_root(),
        )
    )
    formal_cache = resolve_subject_cache_dir("movie", output_root=output_root, project_root=project_root, for_write=False)
    if not target_json.exists():
        print(f"找不到 {target_json}，跳过", file=sys.stderr)
        return []
    missing = get_missing_ids_from_json(
        target_json,
        primary_cache,
        fallback_cache_dir=formal_cache if (cache_dir is None and primary_cache != formal_cache) else None,
    )
    print(f"缺失或失效缓存: {len(missing)} 个")
    return missing


def probe_and_dedup(
    missing: list[str],
    *,
    apply_changes: bool = False,
    complete_json: Path | None = None,
    latest_json: Path | None = None,
) -> list[str]:
    """probe missing IDs；仅在 ``apply_changes=True`` 且位于独立 staging 时才清理 404 链接。"""
    if not missing:
        print("没有 missing IDs，跳过 probe")
        return []

    project_root = resolve_project_root()
    output_root = resolve_output_root()
    target_complete = complete_json if complete_json is not None else output_root / "json" / "movie_cn_complete.json"
    target_latest = latest_json if latest_json is not None else output_root / "json" / "movie_cn_latest.json"
    staging_suggest_cache = resolve_suggest_cache_path(
        output_root=output_root if apply_changes else None,
        project_root=project_root,
        for_write=apply_changes,
    )
    project_suggest_cache = resolve_project_suggest_cache_path(project_root)

    if apply_changes:
        assert_staging_output_root(
            output_root,
            project_root,
            target_paths=(target_complete, target_latest, staging_suggest_cache),
        )

    print("\n=== probe + dedup 阶段 ===")
    valid, not_found, errors = probe_missing_ids(
        missing,
        session="douban_weekly_probe",
        delay=2.0,
        verbose=True,
    )

    if not_found and apply_changes:
        print(f"\n🚫 发现 {len(not_found)} 个明确 404 链接，已在 staging 清理豆瓣字段并保留 TMDB 作品")
        read_cache = staging_suggest_cache if (staging_suggest_cache.exists() or staging_suggest_cache.is_symlink()) else project_suggest_cache
        rc, rl = delete_ids_from_json(
            not_found,
            target_complete,
            target_latest,
            suggest_cache_path=staging_suggest_cache,
            suggest_cache_read_path=read_cache,
        )
        print(f"  movie_cn_complete 清理: {rc} 条")
        print(f"  movie_cn_latest   清理: {rl} 条")
    elif not_found:
        print(f"\n[DRY RUN] 发现 {len(not_found)} 个明确 404 链接，未改写 JSON: {', '.join(not_found)}")

    if errors:
        print(f"\n⚠️  {len(errors)} 个 probe unknown/错误（保留重试）", file=sys.stderr, flush=True)
        for sid, err in errors:
            print(f"  {sid}: {err}", file=sys.stderr)
        for sid, _ in errors:
            if is_ascii_digits(sid) and sid not in valid:
                valid.append(sid)
        print("  → 将合法 unknown/错误 ID 加入 valid 列表，交由 scraper 重试", file=sys.stderr)

    print(f"\nprobe 阶段完成，valid IDs: {len(valid)}")
    return valid


def run_scraper(ids: list[str], *, output_root: Path | None = None, project_root: Path | None = None) -> bool:
    """运行豆瓣抓取脚本（通过 tempfile 传递 ID 列表并传递 staging 环境确保不写正式仓库）。"""
    clean_ids = [str(sid).strip() for sid in ids if is_ascii_digits(sid)]
    if not clean_ids:
        print("没有合法缺失 ID，跳过抓取")
        return True

    env = os.environ.copy()
    if output_root is not None:
        env["CINESCOPE_OUTPUT_ROOT"] = str(output_root.resolve())
    if project_root is not None:
        env["CINESCOPE_PROJECT_ROOT"] = str(project_root.resolve())

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            prefix="cinescope-missing-ids-",
            suffix=".txt",
            delete=False,
        ) as handle:
            tmp_path = Path(handle.name)
            handle.write("\n".join(clean_ids) + "\n")

        cmd = [sys.executable, str(SCRAPER), "--kind", "movie", "--file", str(tmp_path), "--delay", "2"]
        print("\n=== 抓取阶段 ===")
        print(f"执行: {' '.join(cmd[:5])} ...")
        result = subprocess.run(cmd, env=env, capture_output=False, timeout=1800)
        return result.returncode == 0
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def main(argv: list[str] | None = None) -> int:
    """默认只读 ``--dry-run``；``--dry-run`` 与 ``--apply`` 互斥，``--apply`` 强制要求独立 staging。"""
    parser = argparse.ArgumentParser(description="刷新 CineScope 豆瓣详情缓存")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--apply",
        action="store_true",
        help="允许在独立 staging CINESCOPE_OUTPUT_ROOT 下清理明确 404 链接并抓取缺失缓存",
    )
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="只统计缺失/失效缓存，不抓取或改写 JSON（默认行为）",
    )
    args = parser.parse_args(argv)

    explicit_output = has_explicit_output_root()
    project_root = resolve_project_root()
    output_root = resolve_output_root()
    complete_json = output_root / "json" / "movie_cn_complete.json"
    latest_json = output_root / "json" / "movie_cn_latest.json"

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
                target_paths=(complete_json, latest_json, staging_suggest_cache, staging_cache_dir),
            )
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
    elif explicit_output:
        try:
            assert_staging_output_root(output_root, project_root)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2

    print("=== 豆瓣缓存周更新开始 ===")
    missing = get_missing_ids(complete_json)
    if not args.apply:
        print(f"[DRY RUN] 将检查并抓取 {len(missing)} 个缺失/失效 ID（未改写 JSON）")
        return 0

    try:
        valid = probe_and_dedup(
            missing,
            apply_changes=True,
            complete_json=complete_json,
            latest_json=latest_json,
        )
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        print(f"probe + dedup 清理失败: {exc}", file=sys.stderr, flush=True)
        return 1
    if not run_scraper(valid, output_root=output_root, project_root=project_root):
        print("抓取失败", file=sys.stderr)
        return 1

    print("\n=== 豆瓣缓存周更新完成 ===")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
