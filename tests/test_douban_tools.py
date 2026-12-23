"""douban_common / douban_probe_404 / douban_cache_refresh / douban_browser_scraper / browser_skill_loader 单元测试。"""

from __future__ import annotations

import importlib
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

AUTOMATION_DIR = Path(__file__).resolve().parents[1] / "scripts" / "automation"
sys.path.insert(0, str(AUTOMATION_DIR))

import browser_skill_loader  # noqa: E402
import douban_browser_scraper as scraper  # noqa: E402
import douban_cache_refresh as cache_refresh  # noqa: E402
import douban_common  # noqa: E402
import douban_probe_404 as probe  # noqa: E402


class DoubanCommonTests(unittest.TestCase):
    def test_extract_verified_douban_subject_id_rejects_unverified_and_tmdb_id(self):
        self.assertEqual(
            douban_common.extract_verified_douban_subject_id(
                {
                    "id": "12345",
                    "douban_link_verified": True,
                    "douban_link_google": "https://movie.douban.com/subject/35736156/",
                },
                "movie",
            ),
            "35736156",
        )
        self.assertEqual(
            douban_common.extract_verified_douban_subject_id(
                {
                    "id": "12345",
                    "seasons": [
                        {
                            "douban_link_verified": True,
                            "douban_link_google": "https://m.douban.com/movie/subject/36053104/",
                        }
                    ],
                },
                "tv",
            ),
            "36053104",
        )
        # 无豆瓣链绝不回退 TMDB id
        self.assertIsNone(
            douban_common.extract_verified_douban_subject_id({"id": "999999"}, "movie")
        )
        # 未核验、字符串 "false"、非默认端口、外域、额外子路径全部拒绝
        for bad in (
            {"douban_link_verified": False, "douban_link_google": "https://movie.douban.com/subject/111/"},
            {"douban_link_verified": "false", "douban_link_google": "https://movie.douban.com/subject/111/"},
            {"douban_link_verified": True, "douban_link_google": "https://movie.douban.com:8443/subject/111/"},
            {"douban_link_verified": True, "douban_link_google": "https://evil.example/subject/111/"},
            {"douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/111/reviews"},
        ):
            self.assertIsNone(douban_common.extract_verified_douban_subject_id(bad, "movie"))

    def test_is_valid_image_bytes_checks_magic_and_size(self):
        self.assertTrue(douban_common.is_valid_image_bytes(b"\xff\xd8\xff\xe0" + b"0" * 1024))
        self.assertTrue(douban_common.is_valid_image_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 1024))
        self.assertTrue(douban_common.is_valid_image_bytes(b"RIFF\x00\x00\x00\x00WEBP" + b"0" * 1024))
        self.assertFalse(douban_common.is_valid_image_bytes(b"<html>403 forbidden</html>" * 100))
        self.assertFalse(douban_common.is_valid_image_bytes(b"\xff\xd8\xff\xe0short"))

    def test_lazy_browser_skill_caller_captures_exception_string_safely(self):
        with patch.object(
            browser_skill_loader,
            "load_browser_skill_module",
            side_effect=browser_skill_loader.BrowserSkillUnavailable("missing bsk"),
        ):
            caller = douban_common.make_lazy_browser_skill_caller("test-session")
            res = caller("navigate", {"url": "https://movie.douban.com/subject/1/"})
            self.assertFalse(res["ok"])
            self.assertIn("missing bsk", res["error"])
            caller.close()


class DoubanProbe404Tests(unittest.TestCase):
    def test_classify_probe_info_treats_redirects_login_and_ratelimit_as_unknown(self):
        self.assertEqual(probe.classify_probe_info({"title": "页面不存在", "url": "https://movie.douban.com/subject/1/"}), "404")
        self.assertEqual(probe.classify_probe_info({"title": "豆瓣", "url": "https://movie.douban.com/subject/1/", "bodyText": "你想访问的页面不存在"}), "404")
        # 首页重定向、登录页、风控页、空响应一律 unknown
        self.assertEqual(probe.classify_probe_info({"title": "豆瓣电影", "hasLd": False, "url": "https://movie.douban.com/"}), "unknown")
        self.assertEqual(probe.classify_probe_info({"title": "豆瓣电影", "hasLd": False, "url": "https://movie.douban.com/subject/1/"}), "unknown")
        self.assertEqual(probe.classify_probe_info({"title": "登录豆瓣", "url": "https://accounts.douban.com/passport/login"}), "unknown")
        self.assertEqual(probe.classify_probe_info({"title": "验证", "url": "https://sec.douban.com/b"}), "unknown")
        self.assertEqual(probe.classify_probe_info({"title": "异常请求", "url": "https://movie.douban.com/subject/1/"}), "unknown")
        # 正常页面
        self.assertEqual(probe.classify_probe_info({"title": "肖申克的救赎 (豆瓣)", "hasLd": True, "url": "https://movie.douban.com/subject/1292052/"}), "valid")

    def test_get_missing_ids_skips_unlinked_tmdb_movies(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache_dir = root / "cache"
            cache_dir.mkdir()
            (cache_dir / "111.json").write_text("{}", encoding="utf-8")
            movie_json = root / "movie_cn_complete.json"
            movie_json.write_text(
                json.dumps(
                    {
                        "movies": [
                            {"id": "tmdb-no-link"},
                            {"id": "tmdb-unverified", "douban_link_verified": False, "douban_link_google": "https://movie.douban.com/subject/222/"},
                            {"id": "tmdb-cached", "douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/111/"},
                            {"id": "tmdb-missing", "douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/333/"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            self.assertEqual(probe.get_missing_ids_from_json(movie_json, cache_dir), ["333"])

    def test_delete_ids_clears_stale_link_but_preserves_tmdb_movie_and_total_items(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            complete = root / "movie_cn_complete.json"
            latest = root / "movie_cn_latest.json"
            payload = {
                "metadata": {"total_items": 2},
                "movies": [
                    {
                        "id": "tmdb-1",
                        "title": "保留片",
                        "douban_link_verified": True,
                        "douban_link_google": "https://movie.douban.com/subject/404/",
                        "douban_rating": 7.5,
                    },
                    {"id": "tmdb-2", "title": "正常片"},
                ],
            }
            complete.write_text(json.dumps(payload), encoding="utf-8")
            latest.write_text(json.dumps(payload), encoding="utf-8")
            cc, cl = probe.delete_ids_from_json(["404"], complete, latest)
            self.assertEqual((cc, cl), (1, 1))
            updated = json.loads(complete.read_text(encoding="utf-8"))
            self.assertEqual(len(updated["movies"]), 2)
            self.assertEqual(updated["metadata"]["total_items"], 2)
            self.assertIsNone(updated["movies"][0]["douban_link_google"])
            self.assertFalse(updated["movies"][0]["douban_link_verified"])
            self.assertIsNone(updated["movies"][0]["douban_rating"])

    def test_cache_dir_uses_project_root_not_output_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            staging.mkdir()
            with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": str(staging)}):
                reloaded = importlib.reload(probe)
                self.assertEqual(reloaded.PROJECT_ROOT, douban_common.PROJECT_ROOT)
                self.assertEqual(reloaded.CACHE_DIR, douban_common.PROJECT_ROOT / ".cache" / "douban" / "subjects" / "movie")
                self.assertEqual(reloaded.OUTPUT_ROOT, staging.resolve())
            importlib.reload(probe)

    def test_cli_apply_refuses_formal_repo_root(self):
        with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": ""}, clear=False), patch.object(
            sys, "argv", ["douban_probe_404.py", "--apply"]
        ):
            self.assertEqual(probe.main(), 2)


class DoubanCacheRefreshTests(unittest.TestCase):
    def test_run_scraper_uses_tempfile_and_cleans_up(self):
        captured_cmd: list[str] = []

        def fake_run(cmd, **_kwargs):
            captured_cmd.extend(cmd)
            file_arg = Path(cmd[cmd.index("--file") + 1])
            self.assertTrue(file_arg.exists())
            self.assertEqual(file_arg.read_text(encoding="utf-8").strip().splitlines(), ["111", "222"])
            return type("Res", (), {"returncode": 0})()

        with patch.object(cache_refresh.subprocess, "run", side_effect=fake_run):
            self.assertTrue(cache_refresh.run_scraper(["111", "222"]))

        tmp_file = Path(captured_cmd[captured_cmd.index("--file") + 1])
        self.assertFalse(tmp_file.exists())


class DoubanBrowserScraperTests(unittest.TestCase):
    def test_get_failed_ids_from_report_handles_int_status_count_and_groups_by_kind(self):
        with tempfile.TemporaryDirectory() as tmp:
            report_path = Path(tmp) / "build_report.json"
            report_path.write_text(
                json.dumps(
                    {
                        "categories": [
                            {
                                "id": "movie_cn",
                                "fallback_summary": {"total": 2, "byStatus": [["403", 2]], "sampleIds": ["101", "102"]},
                            },
                            {
                                "id": "tv_cn",
                                "fallback_summary": {"total": 1, "byStatus": {"403": 1}, "sampleIds": ["201"]},
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            failed = scraper.get_failed_ids_from_report(report_path)
            self.assertEqual(failed, {"movie_cn": ["101", "102"], "tv_cn": ["201"]})
            grouped = scraper.group_failed_ids_by_kind(failed)
            self.assertEqual(grouped, {"movie": ["101", "102"], "tv": ["201"]})

    def test_is_cache_fresh_and_valid_enforces_ttl_title_and_id(self):
        now = datetime(2026, 12, 24, tzinfo=timezone.utc)
        fresh_ts = (now - timedelta(days=1)).isoformat()
        stale_ts = (now - timedelta(days=10)).isoformat()

        valid = {
            "fetched_at": fresh_ts,
            "blocked_status": None,
            "payload": {"id": "123", "title": "测试片"},
        }
        self.assertTrue(scraper.is_cache_fresh_and_valid(valid, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "fetched_at": stale_ts}, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "payload": {"id": "123", "title": ""}}, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "payload": {"id": "999", "title": "测试片"}}, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "blocked_status": 403}, "123", now=now))


class BrowserSkillLoaderTests(unittest.TestCase):
    def test_candidate_dirs_respects_explicit_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {browser_skill_loader.BROWSER_SKILL_LIB_ENV: tmp}):
                dirs = browser_skill_loader.candidate_dirs()
                self.assertEqual(dirs[0].resolve(), Path(tmp).resolve())


if __name__ == "__main__":
    unittest.main()
