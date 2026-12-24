"""trailer_fields_merge 的单元测试：只动 trailers，其它字段保持原样。"""

import json
import sys
import tempfile
import unittest
from pathlib import Path


AUTOMATION_DIR = Path(__file__).resolve().parents[1] / "scripts" / "automation"
sys.path.insert(0, str(AUTOMATION_DIR))

from trailer_fields_merge import merge_trailers  # noqa: E402


def write(root: Path, name: str, payload: dict) -> None:
    path = root / "json" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


class MergeTests(unittest.TestCase):
    def test_only_trailers_are_replaced(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            generated = root / "generated"
            target = root / "target"
            target_item = {
                "id": "1",
                "title": "片名",
                "poster_path": "posters/douban/movie_cn/1.jpg",
                "douban_link_google": "https://movie.douban.com/subject/1/",
                "douban_rating": 8.1,
                "trailers": [],
            }
            generated_item = {
                "id": "1",
                "title": "片名",
                "poster_path": None,
                "trailers": [{"bvid": "BV1xx", "url": "https://www.bilibili.com/video/BV1xx"}],
            }
            write(target, "movie_cn_complete.json", {"movies": [target_item]})
            write(generated, "movie_cn_complete.json", {"movies": [generated_item]})

            report = merge_trailers(generated, target, ["movie_cn"])

            merged = json.loads((target / "json" / "movie_cn_complete.json").read_text())
            item = merged["movies"][0]
            self.assertEqual(report["movie_cn"]["updated"], 1)
            self.assertEqual(item["trailers"][0]["bvid"], "BV1xx")
            self.assertEqual(item["douban_link_google"], "https://movie.douban.com/subject/1/")
            self.assertEqual(item["douban_rating"], 8.1)
            self.assertEqual(item["poster_path"], "posters/douban/movie_cn/1.jpg")

    def test_items_absent_from_generated_are_untouched(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            generated = root / "generated"
            target = root / "target"
            write(
                target,
                "tv_cn_complete.json",
                {"shows": [{"id": "keep", "name": "历史剧", "seasons": [], "trailers": []}]},
            )
            write(generated, "tv_cn_complete.json", {"shows": [{"id": "other", "trailers": [{"bvid": "x"}]}]})

            report = merge_trailers(generated, target, ["tv_cn"])

            merged = json.loads((target / "json" / "tv_cn_complete.json").read_text())
            self.assertEqual(report["tv_cn"]["updated"], 0)
            self.assertEqual(merged["shows"][0]["trailers"], [])

    def test_missing_files_are_reported_not_raised(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            report = merge_trailers(root / "nope", root / "nope2", ["movie_cn"])
            self.assertIn("skipped", report["movie_cn"])

    def test_merges_latest_and_rejects_traversal_or_protected_root(self):
        import os
        from unittest.mock import patch
        import trailer_fields_merge as merge_mod

        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            generated = root / "generated"
            target = root / "target"
            write(target, "movie_cn_complete.json", {"movies": [{"id": "1", "title": "甲", "trailers": []}]})
            write(target, "movie_cn_latest.json", {"movies": [{"id": "1", "title": "甲", "trailers": []}]})
            write(
                generated,
                "movie_cn_complete.json",
                {"movies": [{"id": "1", "title": "甲", "trailers": [{"bvid": "BV1comp"}]}]},
            )
            write(
                generated,
                "movie_cn_latest.json",
                {"movies": [{"id": "1", "title": "甲", "trailers": [{"bvid": "BV1lat"}]}]},
            )

            report = merge_trailers(generated, target, ["movie_cn", "../evil"])
            self.assertEqual(report["movie_cn"]["updated"], 1)
            self.assertEqual(report["movie_cn"]["latest_updated"], 1)
            self.assertIn("skipped", report["../evil"])

            # 显式 CINESCOPE_OUTPUT_ROOT 指向独立 staging 时，写向外部正式目录必须拒绝
            staging = root / "staging"
            staging.mkdir()
            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(target), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                with self.assertRaises(ValueError):
                    merge_trailers(generated, target, ["movie_cn"])

            self.assertEqual(merge_mod.main(["--generated", str(generated), "--target", str(target), "--categories", "movie_cn"]), 0)

    def test_rejects_internal_symlinks_on_target_and_generated_before_dereference(self):
        import os
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            project = root / "project"
            project.mkdir()
            generated = root / "generated"
            staging = root / "staging"
            write(generated, "movie_cn_complete.json", {"movies": [{"id": "1", "title": "甲", "trailers": [{"bvid": "BV1new"}]}]})
            write(generated, "movie_cn_latest.json", {"movies": [{"id": "1", "title": "甲", "trailers": [{"bvid": "BV1new"}]}]})
            write(staging, "other.json", {"movies": [{"id": "1", "title": "甲", "trailers": [{"bvid": "BV1keep"}]}]})

            # 1) 目标侧内部文件软链：staging/json/movie_cn_complete.json -> staging/json/other.json
            complete_link = staging / "json" / "movie_cn_complete.json"
            complete_link.symlink_to(staging / "json" / "other.json")
            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                with self.assertRaisesRegex(ValueError, "符号链接"):
                    merge_trailers(generated, staging, ["movie_cn"])
            other_payload = json.loads((staging / "json" / "other.json").read_text(encoding="utf-8"))
            self.assertEqual(other_payload["movies"][0]["trailers"][0]["bvid"], "BV1keep")

            # 2) 目标侧 latest 文件内部软链：complete 为普通文件，latest 指向 other.json
            complete_link.unlink()
            write(staging, "movie_cn_complete.json", {"movies": [{"id": "1", "title": "甲", "trailers": []}]})
            latest_link = staging / "json" / "movie_cn_latest.json"
            latest_link.symlink_to(staging / "json" / "other.json")
            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                with self.assertRaisesRegex(ValueError, "符号链接"):
                    merge_trailers(generated, staging, ["movie_cn"])
            other_payload = json.loads((staging / "json" / "other.json").read_text(encoding="utf-8"))
            self.assertEqual(other_payload["movies"][0]["trailers"][0]["bvid"], "BV1keep")

            # 3) 目标侧祖先目录 json/ 自身为内部软链
            staging_dir_link = root / "staging_dir_link"
            (staging_dir_link / "real_json").mkdir(parents=True)
            (staging_dir_link / "real_json" / "movie_cn_complete.json").write_text(
                json.dumps({"movies": [{"id": "1", "title": "甲", "trailers": []}]}, ensure_ascii=False),
                encoding="utf-8",
            )
            (staging_dir_link / "json").symlink_to(staging_dir_link / "real_json")
            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging_dir_link)},
            ):
                with self.assertRaisesRegex(ValueError, "符号链接"):
                    merge_trailers(generated, staging_dir_link, ["movie_cn"])

            # 4) 源侧 generated 内部文件软链同样拒绝
            gen_symlink_root = root / "gen_symlink"
            write(gen_symlink_root, "other_gen.json", {"movies": [{"id": "1", "title": "甲", "trailers": [{"bvid": "BV1evil"}]}]})
            (gen_symlink_root / "json" / "movie_cn_complete.json").symlink_to(gen_symlink_root / "json" / "other_gen.json")
            latest_link.unlink()
            with self.assertRaisesRegex(ValueError, "符号链接"):
                merge_trailers(gen_symlink_root, staging, ["movie_cn"])


if __name__ == "__main__":
    unittest.main()
