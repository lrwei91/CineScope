"""douban_common / douban_probe_404 / douban_cache_refresh / douban_browser_scraper / browser_skill_loader 单元测试。"""

from __future__ import annotations

import importlib
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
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
    def test_extract_verified_douban_subject_id_strict_url_and_ascii_digits(self):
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
        # 显式默认端口 443 允许，无豆瓣链绝不回退 TMDB id
        self.assertEqual(
            douban_common.extract_douban_subject_id_from_url("https://movie.douban.com:443/subject/35736156/"),
            "35736156",
        )
        self.assertIsNone(
            douban_common.extract_verified_douban_subject_id({"id": "999999"}, "movie")
        )
        # 未核验、字符串 "false"、非默认/非法/超范围端口、空 userinfo、分号路径参数、全角数字、外域、额外子路径全部拒绝且不抛 ValueError
        for bad_url in (
            "https://movie.douban.com:8443/subject/111/",
            "https://movie.douban.com:abc/subject/111/",
            "https://movie.douban.com:99999/subject/111/",
            "https://movie.douban.com:/subject/111/",
            "https://@movie.douban.com/subject/111/",
            "https://user:pass@movie.douban.com/subject/111/",
            "https://movie.douban.com/subject/111/;x=1",
            "https://movie.douban.com/subject/１２３/",
            "https://evil.example/subject/111/",
            "https://movie.douban.com/subject/111/reviews",
            "http://movie.douban.com/subject/111/",
        ):
            self.assertIsNone(douban_common.extract_douban_subject_id_from_url(bad_url), bad_url)
        for bad in (
            {"douban_link_verified": False, "douban_link_google": "https://movie.douban.com/subject/111/"},
            {"douban_link_verified": "false", "douban_link_google": "https://movie.douban.com/subject/111/"},
        ):
            self.assertIsNone(douban_common.extract_verified_douban_subject_id(bad, "movie"))

    def test_assert_staging_output_root_blocks_repo_and_allows_external(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "repo"
            staging = Path(tmp) / "staging"
            project.mkdir()
            staging.mkdir()
            with self.assertRaises(ValueError):
                douban_common.assert_staging_output_root(project, project)
            with self.assertRaises(ValueError):
                douban_common.assert_staging_output_root(project / "json", project)
            # 不抛错
            douban_common.assert_staging_output_root(staging, project, (staging / "json" / "a.json",))

    def test_resolve_path_under_root_blocks_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertIsNone(douban_common.resolve_path_under_root(root, "..", "escape.json"))
            self.assertIsNone(douban_common.resolve_path_under_root(root, "../escape.json"))
            self.assertIsNone(douban_common.resolve_path_under_root(root, "/etc/passwd"))
            safe = douban_common.resolve_path_under_root(root, "12345.json")
            self.assertEqual(safe, (root / "12345.json").resolve())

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
    def test_classify_probe_info_requires_matching_subject_url_and_blocks_antibot(self):
        self.assertEqual(
            probe.classify_probe_info(
                {"title": "页面不存在", "url": "https://movie.douban.com/subject/1/"},
                expected_subject_id="1",
            ),
            "404",
        )
        self.assertEqual(
            probe.classify_probe_info(
                {"title": "豆瓣", "url": "https://movie.douban.com/subject/1/", "bodyText": "你想访问的页面不存在"},
                expected_subject_id="1",
            ),
            "404",
        )
        # 缺 URL、外域 /subject/1/、另一 subject 2 的页面不存在、访问频繁、首页重定向、登录/风控一律 unknown
        for info in (
            {"title": "404"},
            {"title": "404", "url": "https://evil.example/subject/1/"},
            {"title": "页面不存在", "url": "https://movie.douban.com/subject/2/"},
            {"title": "豆瓣电影", "bodyText": "你的访问频繁，请稍后重试", "url": "https://movie.douban.com/subject/1/"},
            {"title": "豆瓣电影", "hasLd": False, "url": "https://movie.douban.com/"},
            {"title": "豆瓣电影", "hasLd": False, "url": "https://movie.douban.com/subject/1/"},
            {"title": "登录豆瓣", "url": "https://accounts.douban.com/passport/login"},
            {"title": "验证", "url": "https://sec.douban.com/b"},
            {"title": "异常请求", "url": "https://movie.douban.com/subject/1/"},
            None,
        ):
            self.assertEqual(probe.classify_probe_info(info, expected_subject_id="1"), "unknown", repr(info))
        # 正常页面
        self.assertEqual(
            probe.classify_probe_info(
                {"title": "肖申克的救赎 (豆瓣)", "hasLd": True, "url": "https://movie.douban.com/subject/1292052/"},
                expected_subject_id="1292052",
            ),
            "valid",
        )

    def test_probe_missing_ids_handles_null_json_and_mismatched_redirect(self):
        def fake_caller(action, _args=None, timeout=30):
            if action == "navigate":
                return {"ok": True, "final_url": "https://movie.douban.com/subject/111/"}
            return {"ok": True, "value": "null"}

        valid, not_found, errors = probe.probe_missing_ids(["111"], delay=0, verbose=False, caller=fake_caller)
        self.assertEqual((valid, not_found), ([], []))
        self.assertEqual(len(errors), 1)

        def redirect_caller(action, _args=None, timeout=30):
            return {"ok": True, "final_url": "https://movie.douban.com/subject/222/"}

        valid, not_found, errors = probe.probe_missing_ids(["111"], delay=0, verbose=False, caller=redirect_caller)
        self.assertEqual((valid, not_found), ([], []))
        self.assertEqual(len(errors), 1)

    def test_get_missing_ids_uses_unified_cache_validity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache_dir = root / "cache"
            cache_dir.mkdir()
            now_iso = datetime.now(timezone.utc).isoformat()
            future_iso = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
            # 111: 空对象（视为缺失）; 222: 有效新鲜; 333: 403 阻断（视为缺失）; 444: 404 短冷却内（跳过）; 555: 未来时间戳（视为缺失）
            (cache_dir / "111.json").write_text("{}", encoding="utf-8")
            (cache_dir / "222.json").write_text(
                json.dumps({"fetched_at": now_iso, "subject_id": "222", "blocked_status": None, "payload": {"id": "222", "title": "好片"}}),
                encoding="utf-8",
            )
            (cache_dir / "333.json").write_text(
                json.dumps({"fetched_at": now_iso, "subject_id": "333", "blocked_status": 403, "payload": None}),
                encoding="utf-8",
            )
            (cache_dir / "444.json").write_text(
                json.dumps({"fetched_at": now_iso, "subject_id": "444", "blocked_status": 404, "payload": None}),
                encoding="utf-8",
            )
            (cache_dir / "555.json").write_text(
                json.dumps({"fetched_at": future_iso, "subject_id": "555", "blocked_status": None, "payload": {"id": "555", "title": "未来"}}),
                encoding="utf-8",
            )
            movie_json = root / "movie_cn_complete.json"
            movie_json.write_text(
                json.dumps(
                    {
                        "movies": [
                            {"id": "tmdb-no-link"},
                            {"id": "tmdb-unverified", "douban_link_verified": False, "douban_link_google": "https://movie.douban.com/subject/999/"},
                            {"id": "m1", "douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/111/"},
                            {"id": "m2", "douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/222/"},
                            {"id": "m3", "douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/333/"},
                            {"id": "m4", "douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/444/"},
                            {"id": "m5", "douban_link_verified": True, "douban_link_google": "https://movie.douban.com/subject/555/"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            self.assertEqual(probe.get_missing_ids_from_json(movie_json, cache_dir), ["111", "333", "555"])

    def test_delete_ids_clears_stale_link_and_prunes_suggest_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            complete = root / "movie_cn_complete.json"
            latest = root / "movie_cn_latest.json"
            read_cache = root / "project_suggest_matches.json"
            write_cache = root / "staging_suggest_matches.json"
            payload = {
                "metadata": {"total_items": 99},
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
            read_cache.write_text(
                json.dumps(
                    {
                        "movie_cn:tmdb-1": {"status": "matched", "subject_id": "404", "link": "https://movie.douban.com/subject/404/"},
                        "movie_cn:tmdb-2": {"status": "matched", "subject_id": "200", "link": "https://movie.douban.com/subject/200/"},
                    }
                ),
                encoding="utf-8",
            )
            cc, cl = probe.delete_ids_from_json(
                ["404"],
                complete,
                latest,
                suggest_cache_path=write_cache,
                suggest_cache_read_path=read_cache,
            )
            self.assertEqual((cc, cl), (1, 1))
            updated = json.loads(complete.read_text(encoding="utf-8"))
            self.assertEqual(len(updated["movies"]), 2)
            self.assertEqual(updated["metadata"]["total_items"], 2)
            self.assertIsNone(updated["movies"][0]["douban_link_google"])
            self.assertFalse(updated["movies"][0]["douban_link_verified"])
            self.assertIsNone(updated["movies"][0]["douban_rating"])
            # 正式缓存未被修改，staging 缓存已清退 404 映射
            self.assertIn("movie_cn:tmdb-1", json.loads(read_cache.read_text(encoding="utf-8")))
            pruned = json.loads(write_cache.read_text(encoding="utf-8"))
            self.assertNotIn("movie_cn:tmdb-1", pruned)
            self.assertIn("movie_cn:tmdb-2", pruned)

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

    def test_cli_apply_refuses_formal_repo_root_and_mutex_flags(self):
        with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": ""}, clear=False):
            self.assertEqual(probe.main(["--apply"]), 2)
        with self.assertRaises(SystemExit) as ctx, redirect_stderr(io.StringIO()):
            probe.main(["--dry-run", "--apply"])
        self.assertEqual(ctx.exception.code, 2)


class DoubanCacheRefreshTests(unittest.TestCase):
    def test_cli_default_is_dry_run_and_apply_refuses_formal_root(self):
        with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": ""}, clear=False):
            with patch.object(cache_refresh, "probe_and_dedup") as mock_probe, patch.object(
                cache_refresh, "run_scraper"
            ) as mock_scrape:
                self.assertEqual(cache_refresh.main([]), 0)
                mock_probe.assert_not_called()
                mock_scrape.assert_not_called()
            self.assertEqual(cache_refresh.main(["--apply"]), 2)
        with self.assertRaises(SystemExit) as ctx, redirect_stderr(io.StringIO()):
            cache_refresh.main(["--dry-run", "--apply"])
        self.assertEqual(ctx.exception.code, 2)

    def test_run_scraper_uses_tempfile_and_cleans_up(self):
        captured_cmd: list[str] = []

        def fake_run(cmd, **_kwargs):
            captured_cmd.extend(cmd)
            file_arg = Path(cmd[cmd.index("--file") + 1])
            self.assertTrue(file_arg.exists())
            self.assertEqual(file_arg.read_text(encoding="utf-8").strip().splitlines(), ["111", "222"])
            return type("Res", (), {"returncode": 0})()

        with patch.object(cache_refresh.subprocess, "run", side_effect=fake_run):
            self.assertTrue(cache_refresh.run_scraper(["111", "222", "../bad"]))

        tmp_file = Path(captured_cmd[captured_cmd.index("--file") + 1])
        self.assertFalse(tmp_file.exists())


class DoubanBrowserScraperTests(unittest.TestCase):
    def test_cache_path_rejects_traversal_and_non_ascii_digits(self):
        with self.assertRaises(ValueError):
            scraper.cache_path("movie", "../evil")
        with self.assertRaises(ValueError):
            scraper.cache_path("movie", "１２３")

    def test_validate_scraped_page_checks_identity_url_ld_and_title(self):
        good_raw = {
            "url": "https://movie.douban.com/subject/123/",
            "title": "好片 (豆瓣)",
            "bodyText": "简介",
            "ld": {"name": "好片", "url": "/subject/123/"},
        }
        payload, err = scraper.validate_scraped_page("123", "movie", "https://movie.douban.com/subject/123/", good_raw)
        self.assertIsNotNone(payload)
        self.assertIsNone(err)
        self.assertEqual(payload["title"], "好片")

        # 外域 final_url、LD 指向另一 subject、空白标题、访问频繁全部拒绝
        for bad_final, bad_raw in (
            ("https://evil.example/subject/123/", good_raw),
            ("https://movie.douban.com/subject/123/", {**good_raw, "ld": {"name": "错片", "url": "/subject/999/"}}),
            ("https://movie.douban.com/subject/123/", {**good_raw, "ld": {"name": "   ", "url": "/subject/123/"}}),
            ("https://movie.douban.com/subject/123/", {**good_raw, "bodyText": "访问频繁请稍后再试"}),
            ("https://movie.douban.com/subject/123/", {**good_raw, "ld": None}),
        ):
            payload, err = scraper.validate_scraped_page("123", "movie", bad_final, bad_raw)
            self.assertIsNone(payload, f"should reject {bad_final} / {bad_raw}")
            self.assertIsNotNone(err)

    def test_scrape_all_failed_returns_nonzero_exit(self):
        with patch.object(scraper, "scrape_ids", return_value=(0, 2)):
            self.assertEqual(scraper.main(["--skip-daemon-check", "--ids", "111", "222"]), 1)

    def test_get_failed_ids_from_report_handles_int_status_and_mixed_statuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            report_path = Path(tmp) / "build_report.json"
            report_path.write_text(
                json.dumps(
                    {
                        "categories": [
                            {
                                "id": "movie_cn",
                                "fallback_summary": {"total": 2, "byStatus": [["403", 2]], "sampleIds": ["101", "102", "../bad"]},
                            },
                            {
                                "id": "tv_cn",
                                "fallback_summary": {"total": 1, "byStatus": {"403": 1}, "sampleIds": ["201"]},
                            },
                            {
                                "id": "tv_jp",
                                "fallback_summary": {
                                    "total": 2,
                                    "byStatus": {"403": 1, "404": 1},
                                    "sampleIds": ["301", "302"],
                                },
                            },
                            {
                                "id": "tv_kr",
                                "fallback_summary": {
                                    "total": 2,
                                    "byStatus": {"403": 1, "404": 1},
                                    "sampleIdsByStatus": {"403": ["401"], "404": ["402"]},
                                },
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            failed = scraper.get_failed_ids_from_report(report_path)
            self.assertEqual(failed, {"movie_cn": ["101", "102"], "tv_cn": ["201"], "tv_kr": ["401"]})
            grouped = scraper.group_failed_ids_by_kind(failed)
            self.assertEqual(grouped, {"movie": ["101", "102"], "tv": ["201", "401"]})

    def test_is_cache_fresh_and_valid_enforces_ttl_title_id_and_blocked(self):
        now = datetime(2026, 12, 24, tzinfo=timezone.utc)
        fresh_ts = (now - timedelta(days=1)).isoformat()
        stale_ts = (now - timedelta(days=10)).isoformat()
        future_ts = (now + timedelta(days=1)).isoformat()

        valid = {
            "fetched_at": fresh_ts,
            "blocked_status": None,
            "payload": {"id": "123", "title": "测试片"},
        }
        self.assertTrue(scraper.is_cache_fresh_and_valid(valid, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "fetched_at": stale_ts}, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "fetched_at": future_ts}, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "payload": {"id": "123", "title": ""}}, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "payload": {"id": "999", "title": "测试片"}}, "123", now=now))
        self.assertFalse(scraper.is_cache_fresh_and_valid({**valid, "blocked_status": 403}, "123", now=now))
        self.assertTrue(
            scraper.is_cache_fresh_and_valid(
                {"fetched_at": (now - timedelta(hours=2)).isoformat(), "blocked_status": 404, "payload": None},
                "123",
                now=now,
            )
        )


class BrowserSkillLoaderTests(unittest.TestCase):
    def test_candidate_dirs_respects_explicit_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {browser_skill_loader.BROWSER_SKILL_LIB_ENV: tmp}):
                dirs = browser_skill_loader.candidate_dirs()
                self.assertEqual(dirs[0].resolve(), Path(tmp).resolve())


if __name__ == "__main__":
    unittest.main()
