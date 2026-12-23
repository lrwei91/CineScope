#!/usr/bin/env python3
"""豆瓣缓存每周自动更新脚本。

自动流程：
1. 提取带已核验豆瓣链接但本地尚无缓存文件的 subject IDs
2. probe 哪些是明确 404 → 仅清理失效豆瓣链接（保留 TMDB 作品元数据）
3. 抓取剩余有效 IDs（使用临时文件传递 ID 列表，不再硬编码 .tmp_missing_ids.txt）
4. 返回抓取结果；构建、验证和发布由统一任务入口处理
"""

from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import resolve_output_root, resolve_project_root  # noqa: E402
from douban_probe_404 import (  # noqa: E402
    delete_ids_from_json,
    get_missing_ids_from_json,
    probe_missing_ids,
)

PROJECT_ROOT = resolve_project_root()
OUTPUT_ROOT = resolve_output_root()
CACHE_DIR = PROJECT_ROOT / ".cache" / "douban" / "subjects" / "movie"
MOVIE_JSON = OUTPUT_ROOT / "json" / "movie_cn_complete.json"
LATEST_JSON = OUTPUT_ROOT / "json" / "movie_cn_latest.json"
SCRAPER = Path(__file__).resolve().parent / "douban_browser_scraper.py"


def get_missing_ids(
    movie_json: Path | None = None,
    cache_dir: Path | None = None,
) -> list[str]:
    """从 movie_cn_complete.json 提取有合法已核验豆瓣链接但未缓存的 subject ID（去重保序）。"""
    target_json = movie_json if movie_json is not None else MOVIE_JSON
    target_cache = cache_dir if cache_dir is not None else CACHE_DIR
    if not target_json.exists():
        print("找不到 movie_cn_complete.json，跳过")
        return []
    missing = get_missing_ids_from_json(target_json, target_cache)
    print(f"缺失缓存: {len(missing)} 个")
    return missing


def probe_and_dedup(missing: list[str]) -> list[str]:
    """probe missing IDs → 清理明确 404 的失效豆瓣链接 → 返回待抓取 IDs。"""
    if not missing:
        print("没有 missing IDs，跳过 probe")
        return []

    print("\n=== probe + dedup 阶段 ===")
    valid, not_found, errors = probe_missing_ids(
        missing,
        session="douban_weekly_probe",
        delay=2.0,
        verbose=True,
    )

    if not_found:
        print(f"\n🚫 发现 {len(not_found)} 个明确 404 链接，清理豆瓣字段并保留 TMDB 作品")
        rc, rl = delete_ids_from_json(not_found, MOVIE_JSON, LATEST_JSON)
        print(f"  movie_cn_complete 清理: {rc} 条")
        print(f"  movie_cn_latest   清理: {rl} 条")

    if errors:
        print(f"\n⚠️  {len(errors)} 个 probe unknown/错误（保留重试）", flush=True)
        for sid, err in errors:
            print(f"  {sid}: {err}")
        for sid, _ in errors:
            if sid not in valid:
                valid.append(sid)
        print("  → 将 unknown/错误 ID 加入 valid 列表，交由 scraper 重试")

    print(f"\nprobe 阶段完成，valid IDs: {len(valid)}")
    return valid


def run_scraper(ids: list[str]) -> bool:
    """运行豆瓣抓取脚本（通过 tempfile 传递 ID 列表并自动清理）。"""
    if not ids:
        print("没有缺失 ID，跳过抓取")
        return True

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
            handle.write("\n".join(ids) + "\n")

        cmd = [sys.executable, str(SCRAPER), "--kind", "movie", "--file", str(tmp_path), "--delay", "2"]
        print("\n=== 抓取阶段 ===")
        print(f"执行: {' '.join(cmd[:5])} ...")
        result = subprocess.run(cmd, capture_output=False, timeout=1800)
        return result.returncode == 0
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="刷新 CineScope 豆瓣详情缓存")
    parser.add_argument("--dry-run", action="store_true", help="只统计缺失缓存，不抓取或改写 JSON")
    args = parser.parse_args()
    print("=== 豆瓣缓存周更新开始 ===")

    missing = get_missing_ids()
    if args.dry_run:
        print(f"[DRY RUN] 将检查并抓取 {len(missing)} 个缺失 ID")
        return 0

    valid = probe_and_dedup(missing)
    if not run_scraper(valid):
        print("抓取失败", file=sys.stderr)
        return 1

    print("\n=== 豆瓣缓存周更新完成 ===")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
