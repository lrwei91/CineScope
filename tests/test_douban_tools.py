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
    def test_extract_verified_douban_subject_id_strict_url_and_control_chars(self):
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
            douban_common.extract_douban_subject_id_from_url("https://movie.douban.com:443/subject/35736156/"),
            "35736156",
        )
        # strip 前拒绝控制字符（制表符/换行）
        self.assertFalse(douban_common.is_ascii_digits("123\n"))
        self.assertFalse(douban_common.is_ascii_digits("\t123"))
        self.assertIsNone(douban_common.extract_douban_subject_id_from_url("https://movie.douban.com/subject/123/\n"))
        self.assertIsNone(douban_common.extract_douban_subject_id_from_url("\thttps://movie.douban.com/subject/123/"))
        # safe_urljoin 对未闭合 '[' 返回 None 不抛 ValueError
        self.assertIsNone(douban_common.safe_urljoin("https://movie.douban.com/subject/1/", "https://[bad"))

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

    def test_assert_staging_protects_real_repo_root_and_symlink_escape(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_project = Path(tmp) / "fake_project"
            staging = Path(tmp) / "staging"
            fake_project.mkdir()
            staging.mkdir()
            # 即使 CINESCOPE_PROJECT_ROOT 被改指向 fake_project，真实 REPO_ROOT 仍受保护
            with patch.dict(os.environ, {"CINESCOPE_PROJECT_ROOT": str(fake_project)}):
                with self.assertRaises(ValueError):
                    douban_common.assert_staging_output_root(douban_common.REPO_ROOT, fake_project)
                with self.assertRaises(ValueError):
                    douban_common.assert_staging_output_root(douban_common.REPO_ROOT / "json", fake_project)
                # staging/json 符号链接指向真实仓库 json 必须被拒绝
                symlink_json = staging / "json"
                symlink_json.symlink_to(douban_common.REPO_ROOT / "json")
                with self.assertRaises(ValueError):
                    douban_common.assert_staging_output_root(staging, fake_project, (symlink_json / "movie_cn_complete.json",))
                # staging 内目标解析到外部目录也必须被拒绝
                outside = Path(tmp) / "outside"
                outside.mkdir()
                escape_link = staging / "escape"
                escape_link.symlink_to(outside)
                with self.assertRaises(ValueError):
                    douban_common.assert_staging_output_root(staging, fake_project, (escape_link / "a.json",))

    def test_is_subject_cache_fresh_rejects_future_and_bad_payload_fields(self):
        now = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc)
        fresh = (now - timedelta(hours=1)).isoformat()
        # 严格拒绝未来 fetched_at（即使仅超前 10 秒）
        future_10s = (now + timedelta(seconds=10)).isoformat()
        base = {"fetched_at": fresh, "subject_id": "123", "blocked_status": None, "payload": {"id": "123", "title": "好片"}}
        self.assertTrue(douban_common.is_subject_cache_fresh(base, "123", now=now))
        self.assertFalse(douban_common.is_subject_cache_fresh({**base, "fetched_at": future_10s}, "123", now=now))
        # 拒绝 payload.code!=0、error/msg/message 非空、title 非字符串
        for bad_payload in (
            {"id": "123", "title": "好片", "code": 403},
            {"id": "123", "title": "好片", "error": "blocked"},
            {"id": "123", "title": "好片", "msg": "denied"},
            {"id": "123", "title": "好片", "message": "rate limit"},
            {"id": "123", "title": {"nested": "bad"}},
        ):
            self.assertFalse(douban_common.is_subject_cache_fresh({**base, "payload": bad_payload}, "123", now=now), bad_payload)
        # 拒绝非有限/超范围评分（含标量 rating=11 与 rating.count=NaN）及 atomic_write_json 拒绝 NaN
        for bad_rating_payload in (
            {"id": "123", "title": "好片", "rating": 11},
            {"id": "123", "title": "好片", "rating": float("nan")},
            {"id": "123", "title": "好片", "rating": {"value": float("nan")}},
            {"id": "123", "title": "好片", "rating": {"value": float("inf")}},
            {"id": "123", "title": "好片", "rating": {"value": 0}},
            {"id": "123", "title": "好片", "rating": {"value": -1}},
            {"id": "123", "title": "好片", "rating": {"value": 10.5}},
            {"id": "123", "title": "好片", "rating": {"value": True}},
            {"id": "123", "title": "好片", "rating": {"value": 8.5, "count": float("nan")}},
            {"id": "123", "title": "好片", "rating": {"value": 8.5, "star_count": float("inf")}},
        ):
            self.assertFalse(
                douban_common.is_subject_cache_fresh(
                    {**base, "payload": bad_rating_payload},
                    "123",
                    now=now,
                ),
                bad_rating_payload,
            )
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                douban_common.atomic_write_json(Path(tmp) / "bad.json", {"score": float("nan")})

    def test_resolve_path_under_root_image_magic_and_lazy_caller(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertIsNone(douban_common.resolve_path_under_root(root, "..", "escape.json"))
            self.assertIsNone(douban_common.resolve_path_under_root(root, "../escape.json"))
            self.assertIsNone(douban_common.resolve_path_under_root(root, "/etc/passwd"))
            self.assertEqual(douban_common.resolve_path_under_root(root, "12345.json"), (root / "12345.json").resolve())

        self.assertTrue(douban_common.is_valid_image_bytes(b"\xff\xd8\xff\xe0" + b"0" * 1024))
        self.assertTrue(douban_common.is_valid_image_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 1024))
        self.assertTrue(douban_common.is_valid_image_bytes(b"RIFF\x00\x00\x00\x00WEBP" + b"0" * 1024))
        self.assertFalse(douban_common.is_valid_image_bytes(b"<html>403 forbidden</html>" * 100))
        self.assertFalse(douban_common.is_valid_image_bytes(b"\xff\xd8\xff\xe0short"))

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

    def test_explicit_invalid_output_root_never_falls_back_to_repo_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            link_to_repo = Path(tmp) / "stage_link"
            link_to_repo.symlink_to(douban_common.REPO_ROOT)
            with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": str(link_to_repo)}):
                with self.assertRaises(ValueError):
                    douban_common.resolve_suggest_cache_path(for_write=True)
                with self.assertRaises(ValueError):
                    douban_common.resolve_subject_cache_dir("movie", for_write=True)
                with self.assertRaises(ValueError):
                    scraper.cache_path("movie", "333", for_write=True)
                with self.assertRaises(ValueError):
                    probe.delete_ids_from_json(["333"])
            # 显式输出根落在项目子目录 .cache/staging 时，直接调 delete_ids_from_json 也必须拒绝
            with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": str(douban_common.REPO_ROOT / ".cache" / "staging")}):
                with self.assertRaises(ValueError):
                    probe.delete_ids_from_json(["333"])


class DoubanProbe404Tests(unittest.TestCase):
    def test_classify_probe_info_prefers_detail_signal_and_ignores_navbar_login(self):
        # 正常页面包含顶部导航“登录 / 注册”且正文恰含“你想访问的页面不存在”，有 LD 或正常片名仍判 valid
        self.assertEqual(
            probe.classify_probe_info(
                {
                    "title": "肖申克的救赎 (豆瓣)",
                    "hasLd": True,
                    "url": "https://movie.douban.com/subject/1292052/",
                    "bodyText": "登录 / 注册 简介：你想访问的页面不存在是一句台词",
                },
                expected_subject_id="1292052",
            ),
            "valid",
        )
        # 明确无详情信号的 404 页才判 404
        self.assertEqual(
            probe.classify_probe_info(
                {"title": "页面不存在", "hasLd": False, "url": "https://movie.douban.com/subject/1/"},
                expected_subject_id="1",
            ),
            "404",
        )
        self.assertEqual(
            probe.classify_probe_info(
                {"title": "豆瓣", "hasLd": False, "url": "https://movie.douban.com/subject/1/", "bodyText": "你想访问的页面不存在"},
                expected_subject_id="1",
            ),
            "404",
        )
        # 拦截/风控/错页一律 unknown
        for info in (
            {"title": "404"},
            {"title": "404", "url": "https://evil.example/subject/1/"},
            {"title": "页面不存在", "url": "https://movie.douban.com/subject/2/"},
            {"title": "豆瓣电影", "bodyText": "你的访问频繁，请稍后重试", "url": "https://movie.douban.com/subject/1/"},
            {"title": "登录豆瓣", "hasLd": False, "url": "https://movie.douban.com/subject/1/"},
            {"title": "异常请求", "url": "https://movie.douban.com/subject/1/"},
            None,
        ):
            self.assertEqual(probe.classify_probe_info(info, expected_subject_id="1"), "unknown", repr(info))

    def test_probe_missing_ids_handles_null_json_and_mismatched_redirect(self):
        def null_caller(action, _args=None, timeout=30):
            if action == "navigate":
                return {"ok": True, "final_url": "https://movie.douban.com/subject/111/"}
            return {"ok": True, "value": "null"}

        valid, not_found, errors = probe.probe_missing_ids(["111"], delay=0, verbose=False, caller=null_caller)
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

    def test_delete_ids_clears_rating_counts_and_prunes_suggest_cache(self):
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
                        "rating_count": 12000,
                        "rating_star_count": 4,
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
            movie = updated["movies"][0]
            self.assertIsNone(movie["douban_link_google"])
            self.assertFalse(movie["douban_link_verified"])
            self.assertIsNone(movie["douban_rating"])
            self.assertIsNone(movie["rating_count"])
            self.assertIsNone(movie["rating_star_count"])
            self.assertEqual(updated["metadata"]["total_items"], 2)
            self.assertNotIn("movie_cn:tmdb-1", json.loads(write_cache.read_text(encoding="utf-8")))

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

    def test_probe_apply_prunes_formal_cache_into_staging_and_prevents_match_revival(self):
        import douban_suggest_match as suggest_match

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            staging = root / "staging"
            (project / ".cache" / "douban" / "subjects" / "movie").mkdir(parents=True)
            (staging / "json").mkdir(parents=True)

            # 仅正式仓库存在 suggest_matches.json（含 333 与 444），staging 初始无缓存
            formal_cache_path = project / ".cache" / "douban" / "suggest_matches.json"
            formal_cache_data = {
                "movie_cn:m-333": {
                    "status": "matched",
                    "subject_id": "333",
                    "link": "https://movie.douban.com/subject/333/",
                    "type": "movie",
                    "title": "已删电影",
                    "year": "2026",
                    "rating": 7.5,
                },
                "movie_cn:m-444": {
                    "status": "matched",
                    "subject_id": "444",
                    "link": "https://movie.douban.com/subject/444/",
                    "type": "movie",
                    "title": "正常电影",
                    "year": "2026",
                    "rating": 8.0,
                },
            }
            formal_cache_path.write_text(json.dumps(formal_cache_data, ensure_ascii=False), encoding="utf-8")

            movie_payload = {
                "metadata": {"total_items": 1},
                "movies": [
                    {
                        "id": "m-333",
                        "title": "已删电影",
                        "release_date": "2026-01-01",
                        "douban_link_verified": True,
                        "douban_link_google": "https://movie.douban.com/subject/333/",
                        "douban_rating": 7.5,
                    }
                ],
            }
            (staging / "json" / "movie_cn_complete.json").write_text(
                json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
            )
            (staging / "json" / "movie_cn_latest.json").write_text(
                json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
            )

            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                with patch.object(probe, "probe_missing_ids", return_value=([], ["333"], [])):
                    self.assertEqual(probe.main(["--apply"]), 0)

                staging_cache_path = staging / ".cache" / "douban" / "suggest_matches.json"
                self.assertTrue(staging_cache_path.is_file())
                staging_cache = json.loads(staging_cache_path.read_text(encoding="utf-8"))
                self.assertNotIn("movie_cn:m-333", staging_cache)
                self.assertIn("movie_cn:m-444", staging_cache)
                # 正式缓存不被改动
                self.assertIn("movie_cn:m-333", json.loads(formal_cache_path.read_text(encoding="utf-8")))

                # 下轮 douban_suggest_match 在 --budget 0 下绝不复活 333
                loaded_cache = suggest_match.load_cache()
                stats = suggest_match.process_category(
                    "movie_cn", "movie", None, loaded_cache, budget=0, dry_run=False
                )
                self.assertEqual(stats["matched"], 0)
                updated_movies = json.loads((staging / "json" / "movie_cn_complete.json").read_text(encoding="utf-8"))["movies"]
                self.assertIsNone(updated_movies[0]["douban_link_google"])
                self.assertFalse(updated_movies[0]["douban_link_verified"])

    def test_probe_and_refresh_handle_mixed_nan_formal_cache_without_reviving_404(self):
        import douban_suggest_match as suggest_match

        for mode in ("probe_cli", "cache_refresh"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                project = root / "project"
                staging = root / "staging"
                (project / ".cache" / "douban" / "subjects" / "movie").mkdir(parents=True)
                (staging / "json").mkdir(parents=True)

                # 正式缓存混合 333(404) + 444(健康) + 555(NaN 坏条)
                formal_cache_path = project / ".cache" / "douban" / "suggest_matches.json"
                formal_cache_path.write_text(
                    '{"movie_cn:m-333": {"status": "matched", "subject_id": "333", '
                    '"link": "https://movie.douban.com/subject/333/", "type": "movie", "title": "已删电影", "year": "2026", "rating": 7.5}, '
                    '"movie_cn:m-444": {"status": "matched", "subject_id": "444", '
                    '"link": "https://movie.douban.com/subject/444/", "type": "movie", "title": "正常电影", "year": "2026", "rating": 8.0}, '
                    '"movie_cn:m-555": {"status": "matched", "subject_id": "555", '
                    '"link": "https://movie.douban.com/subject/555/", "type": "movie", "title": "坏分电影", "year": "2026", "rating": NaN}}',
                    encoding="utf-8",
                )
                movie_payload = {
                    "metadata": {"total_items": 1},
                    "movies": [
                        {
                            "id": "m-333",
                            "title": "已删电影",
                            "release_date": "2026-01-01",
                            "douban_link_verified": True,
                            "douban_link_google": "https://movie.douban.com/subject/333/",
                            "douban_rating": 7.5,
                        }
                    ],
                }
                (staging / "json" / "movie_cn_complete.json").write_text(
                    json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
                )
                (staging / "json" / "movie_cn_latest.json").write_text(
                    json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
                )

                with patch.dict(
                    os.environ,
                    {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
                ):
                    with redirect_stderr(io.StringIO()):
                        if mode == "probe_cli":
                            with patch.object(probe, "probe_missing_ids", return_value=([], ["333"], [])):
                                self.assertEqual(probe.main(["--apply"]), 0)
                        else:
                            with patch.object(cache_refresh, "probe_missing_ids", return_value=([], ["333"], [])):
                                cache_refresh.probe_and_dedup(["333"], apply_changes=True)

                    staging_cache_path = staging / ".cache" / "douban" / "suggest_matches.json"
                    self.assertTrue(staging_cache_path.is_file())
                    staging_cache = json.loads(staging_cache_path.read_text(encoding="utf-8"))
                    self.assertNotIn("movie_cn:m-333", staging_cache)
                    self.assertNotIn("movie_cn:m-555", staging_cache)
                    self.assertIn("movie_cn:m-444", staging_cache)

                    loaded_cache = suggest_match.load_cache()
                    stats = suggest_match.process_category(
                        "movie_cn", "movie", None, loaded_cache, budget=0, dry_run=False
                    )
                    self.assertEqual(stats["matched"], 0)
                    updated_complete = json.loads((staging / "json" / "movie_cn_complete.json").read_text(encoding="utf-8"))
                    updated_latest = json.loads((staging / "json" / "movie_cn_latest.json").read_text(encoding="utf-8"))
                    self.assertIsNone(updated_complete["movies"][0]["douban_link_google"])
                    self.assertIsNone(updated_latest["movies"][0]["douban_link_google"])

    def test_delete_ids_keeps_json_untouched_if_cache_prune_fails_and_prune_enforces_explicit_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            staging = root / "staging"
            (project / ".cache" / "douban").mkdir(parents=True)
            (staging / "json").mkdir(parents=True)
            movie_payload = {
                "metadata": {"total_items": 1},
                "movies": [
                    {
                        "id": "m-333",
                        "title": "已删电影",
                        "douban_link_verified": True,
                        "douban_link_google": "https://movie.douban.com/subject/333/",
                    }
                ],
            }
            comp = staging / "json" / "movie_cn_complete.json"
            lat = staging / "json" / "movie_cn_latest.json"
            comp.write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")
            lat.write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")

            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                # 显式传入正式目录路径给 prune_suggest_cache 必须拒绝
                with self.assertRaises(ValueError):
                    probe.prune_suggest_cache(["333"], project / ".cache" / "douban" / "suggest_matches.json")

                # 若 prune_suggest_cache 失败抛异常，双份 JSON 均不得被改写
                with patch.object(probe, "prune_suggest_cache", side_effect=OSError("disk full")):
                    with self.assertRaises(OSError):
                        probe.delete_ids_from_json(["333"], comp, lat)
                self.assertEqual(
                    json.loads(comp.read_text(encoding="utf-8"))["movies"][0]["douban_link_google"],
                    "https://movie.douban.com/subject/333/",
                )
                self.assertEqual(
                    json.loads(lat.read_text(encoding="utf-8"))["movies"][0]["douban_link_google"],
                    "https://movie.douban.com/subject/333/",
                )

    def test_prune_read_error_aborts_without_modifying_json_and_omitted_read_path_falls_back_to_formal(self):
        import errno
        import douban_suggest_match as suggest_match

        # 复现 A: 首次 read_text 抛 OSError(EIO) 时，probe --apply 与 probe_and_dedup 必须中止且双份 JSON 原样不动
        for mode in ("probe_cli", "cache_refresh"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                project = root / "project"
                staging = root / "staging"
                (project / ".cache" / "douban" / "subjects" / "movie").mkdir(parents=True)
                (staging / "json").mkdir(parents=True)
                formal_cache = project / ".cache" / "douban" / "suggest_matches.json"
                formal_cache.write_text(
                    json.dumps(
                        {
                            "movie_cn:m-333": {
                                "status": "matched",
                                "subject_id": "333",
                                "link": "https://movie.douban.com/subject/333/",
                                "type": "movie",
                                "title": "已删电影",
                                "year": "2026",
                            },
                            "movie_cn:m-444": {
                                "status": "matched",
                                "subject_id": "444",
                                "link": "https://movie.douban.com/subject/444/",
                                "type": "movie",
                                "title": "正常电影",
                                "year": "2026",
                            },
                        },
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )
                movie_payload = {
                    "metadata": {"total_items": 1},
                    "movies": [
                        {
                            "id": "m-333",
                            "title": "已删电影",
                            "release_date": "2026-01-01",
                            "douban_link_verified": True,
                            "douban_link_google": "https://movie.douban.com/subject/333/",
                        }
                    ],
                }
                comp = staging / "json" / "movie_cn_complete.json"
                lat = staging / "json" / "movie_cn_latest.json"
                comp.write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")
                lat.write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")

                orig_read_text = Path.read_text
                injected = {"fired": False}

                def flaky_read_text(path_self, *args, **kwargs):
                    if path_self.resolve() == formal_cache.resolve() and not injected["fired"]:
                        injected["fired"] = True
                        raise OSError(errno.EIO, "Input/output error")
                    return orig_read_text(path_self, *args, **kwargs)

                with patch.dict(
                    os.environ,
                    {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
                ), patch.object(Path, "read_text", flaky_read_text):
                    if mode == "probe_cli":
                        with patch.object(probe, "probe_missing_ids", return_value=([], ["333"], [])), redirect_stderr(
                            io.StringIO()
                        ):
                            self.assertNotEqual(probe.main(["--apply"]), 0)
                    else:
                        with patch.object(cache_refresh, "probe_missing_ids", return_value=([], ["333"], [])):
                            with self.assertRaises(OSError):
                                cache_refresh.probe_and_dedup(["333"], apply_changes=True)

                # 双份 JSON 均未被部分改写
                self.assertEqual(
                    json.loads(comp.read_text(encoding="utf-8"))["movies"][0]["douban_link_google"],
                    "https://movie.douban.com/subject/333/",
                )
                self.assertEqual(
                    json.loads(lat.read_text(encoding="utf-8"))["movies"][0]["douban_link_google"],
                    "https://movie.douban.com/subject/333/",
                )
                self.assertFalse((staging / ".cache" / "douban" / "suggest_matches.json").exists())

        # 复现 B: 传 suggest_cache_path 但省略 suggest_cache_read_path 时自动回退读取正式缓存，下轮补链不复活 333
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            staging = root / "staging"
            (project / ".cache" / "douban").mkdir(parents=True)
            (staging / "json").mkdir(parents=True)
            formal_cache = project / ".cache" / "douban" / "suggest_matches.json"
            formal_cache.write_text(
                json.dumps(
                    {
                        "movie_cn:m-333": {
                            "status": "matched",
                            "subject_id": "333",
                            "link": "https://movie.douban.com/subject/333/",
                            "type": "movie",
                            "title": "已删电影",
                            "year": "2026",
                        },
                        "movie_cn:m-444": {
                            "status": "matched",
                            "subject_id": "444",
                            "link": "https://movie.douban.com/subject/444/",
                            "type": "movie",
                            "title": "正常电影",
                            "year": "2026",
                        },
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            movie_payload = {
                "metadata": {"total_items": 1},
                "movies": [
                    {
                        "id": "m-333",
                        "title": "已删电影",
                        "release_date": "2026-01-01",
                        "douban_link_verified": True,
                        "douban_link_google": "https://movie.douban.com/subject/333/",
                    }
                ],
            }
            comp = staging / "json" / "movie_cn_complete.json"
            lat = staging / "json" / "movie_cn_latest.json"
            comp.write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")
            lat.write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")
            staging_cache = staging / ".cache" / "douban" / "suggest_matches.json"

            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                self.assertEqual(probe.delete_ids_from_json(["333"], suggest_cache_path=staging_cache), (1, 1))
                self.assertTrue(staging_cache.is_file())
                pruned = json.loads(staging_cache.read_text(encoding="utf-8"))
                self.assertNotIn("movie_cn:m-333", pruned)
                self.assertIn("movie_cn:m-444", pruned)
                loaded = suggest_match.load_cache()
                stats = suggest_match.process_category("movie_cn", "movie", None, loaded, budget=0, dry_run=False)
                self.assertEqual(stats["matched"], 0)

    def test_file_level_symlink_in_formal_dir_to_staging_is_rejected(self):
        import douban_suggest_match as suggest_match

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            staging = root / "staging"
            (project / ".cache" / "douban").mkdir(parents=True)
            (staging / ".cache" / "douban").mkdir(parents=True)
            real_staging_file = staging / ".cache" / "douban" / "suggest_matches.json"
            real_staging_file.write_text('{"movie_cn:m-333": {"status": "matched", "subject_id": "333"}}', encoding="utf-8")
            formal_symlink = project / ".cache" / "douban" / "suggest_matches.json"
            formal_symlink.symlink_to(real_staging_file)

            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                with self.assertRaises(ValueError):
                    suggest_match.save_cache({"k": {"status": "matched"}}, formal_symlink)
                with self.assertRaises(ValueError):
                    probe.prune_suggest_cache(["333"], formal_symlink)

    def test_cli_apply_refuses_formal_repo_root_and_mutex_flags(self):
        with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": ""}, clear=False):
            self.assertEqual(probe.main(["--apply"]), 2)
        with self.assertRaises(SystemExit) as ctx, redirect_stderr(io.StringIO()):
            probe.main(["--dry-run", "--apply"])
        self.assertEqual(ctx.exception.code, 2)


class DoubanCacheRefreshTests(unittest.TestCase):
    def test_run_scraper_passes_staging_env_and_cleans_tempfile(self):
        captured: dict[str, object] = {}

        def fake_run(cmd, env=None, **_kwargs):
            captured["cmd"] = cmd
            captured["env"] = env
            file_arg = Path(cmd[cmd.index("--file") + 1])
            self.assertEqual(file_arg.read_text(encoding="utf-8").strip().splitlines(), ["111", "222"])
            return type("Res", (), {"returncode": 0})()

        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            staging.mkdir()
            with patch.object(cache_refresh.subprocess, "run", side_effect=fake_run):
                self.assertTrue(cache_refresh.run_scraper(["111", "222", "../bad"], output_root=staging))
            self.assertEqual(captured["env"]["CINESCOPE_OUTPUT_ROOT"], str(staging.resolve()))
            tmp_file = Path(captured["cmd"][captured["cmd"].index("--file") + 1])
            self.assertFalse(tmp_file.exists())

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


class DoubanBrowserScraperTests(unittest.TestCase):
    def test_staging_writes_subject_cache_under_output_root_not_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            staging.mkdir()
            with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": str(staging)}):
                target = scraper.cache_path("movie", "333", for_write=True)
                self.assertTrue(target.is_relative_to(staging.resolve()))
                self.assertFalse(target.is_relative_to(douban_common.REPO_ROOT.resolve()))

    def test_validate_scraped_page_requires_identity_type_and_handles_navbar_login(self):
        good_raw = {
            "url": "https://movie.douban.com/subject/123/",
            "title": "好片 (豆瓣)",
            "bodyText": "登录 / 注册 影片简介",
            "ld": {"@type": "Movie", "name": "好片", "url": "/subject/123/"},
        }
        payload, err = scraper.validate_scraped_page("123", "movie", "https://movie.douban.com/subject/123/", good_raw)
        self.assertIsNotNone(payload)
        self.assertIsNone(err)
        self.assertEqual(payload["title"], "好片")

        # 缺 page url、缺 LD url/@id、@id 指向 999、@type 为 TVSeries 串类、畸形 urljoin '[' 全部拒绝不抛异常
        for bad_final, bad_raw in (
            ("https://movie.douban.com/subject/123/", {**good_raw, "url": ""}),
            ("https://movie.douban.com/subject/123/", {**good_raw, "ld": {"@type": "Movie", "name": "缺身份"}}),
            (
                "https://movie.douban.com/subject/123/",
                {**good_raw, "ld": {"@type": "TVSeries", "name": "错类", "url": "/subject/123/"}},
            ),
            (
                "https://movie.douban.com/subject/123/",
                {**good_raw, "ld": {"@type": "Movie", "name": "错ID", "@id": "/subject/999/"}},
            ),
            (
                "https://movie.douban.com/subject/123/",
                {**good_raw, "ld": {"@type": "Movie", "name": "畸形", "url": "https://[unclosed"}},
            ),
            # 空白 / #fragment / ?query 不得借 urljoin 继承 page_url 覆写缓存
            (
                "https://movie.douban.com/subject/123/",
                {**good_raw, "ld": {"@type": "Movie", "name": "错片", "url": "   "}},
            ),
            (
                "https://movie.douban.com/subject/123/",
                {**good_raw, "ld": {"@type": "Movie", "name": "错片", "url": "#other"}},
            ),
            (
                "https://movie.douban.com/subject/123/",
                {**good_raw, "ld": {"@type": "Movie", "name": "错片", "@id": "?a=1"}},
            ),
            ("https://movie.douban.com/subject/123/", {**good_raw, "bodyText": "访问频繁请稍后再试"}),
        ):
            payload, err = scraper.validate_scraped_page("123", "movie", bad_final, bad_raw)
            self.assertIsNone(payload, f"should reject {bad_final} / {bad_raw}")
            self.assertIsNotNone(err)

    def test_cache_path_rejects_traversal_and_rating_checks_bounds(self):
        with self.assertRaises(ValueError):
            scraper.cache_path("movie", "../evil")
        with self.assertRaises(ValueError):
            scraper.cache_path("movie", "１２３")
        self.assertEqual(scraper._rating_or_none({"value": "NaN", "count": "10"}), (None, 0))
        self.assertEqual(scraper._rating_or_none({"value": "99.9", "count": "10"}), (None, 0))
        self.assertEqual(scraper._rating_or_none({"value": "0", "count": "10"}), (None, 0))
        self.assertEqual(scraper._rating_or_none({"value": "8.5", "count": "100"}), (8.5, 100))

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


class BrowserSkillLoaderTests(unittest.TestCase):
    def test_candidate_dirs_respects_explicit_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {browser_skill_loader.BROWSER_SKILL_LIB_ENV: tmp}):
                dirs = browser_skill_loader.candidate_dirs()
                self.assertEqual(dirs[0].resolve(), Path(tmp).resolve())


if __name__ == "__main__":
    unittest.main()
