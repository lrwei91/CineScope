"""douban_suggest_match 纯函数与写回逻辑的单元测试。"""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


AUTOMATION_DIR = Path(__file__).resolve().parents[1] / "scripts" / "automation"
sys.path.insert(0, str(AUTOMATION_DIR))

import douban_suggest_match as match  # noqa: E402


def tv_item(**overrides):
    item = {
        "id": "tmdb-1",
        "name": "辐射",
        "original_name": "Fallout",
        "first_air_date": "2024-04-10",
        "aka": [],
        "poster_path": "/abc.jpg",
        "seasons": [{"season_number": 1, "poster_path": "/abc.jpg", "douban_rating": None}],
    }
    item.update(overrides)
    return item


def search_entry(
    subject_id="35128081", title="辐射 第一季", year="2024", target_type="tv", rating=8.6
):
    return {
        "target": {
            "id": subject_id,
            "title": title,
            "year": year,
            "rating": {"value": rating},
            "cover_url": (
                "https://qnmob3-sign.doubanio.com/view/photo/large/public/p2928966665.jpg?sa_cv=x"
            ),
        },
        "target_type": target_type,
        "target_id": subject_id,
        "type_name": "电视剧",
    }


class NormalizeTests(unittest.TestCase):
    def test_normalize_strips_punctuation_and_space(self):
        self.assertEqual(match.normalize_title("嗜血法医：杀魔复生"), "嗜血法医杀魔复生")
        self.assertEqual(match.normalize_title("Dexter: Resurrection"), "dexterresurrection")

    def test_strip_season(self):
        self.assertEqual(match.normalize_title("辐射 第一季"), "辐射第一季")
        self.assertEqual(match.strip_season(match.normalize_title("辐射 第一季")), "辐射")
        self.assertEqual(match.strip_season(match.normalize_title("Fallout Season 2")), "fallout")

    def test_title_key_variants_dedupes(self):
        keys = match.title_key_variants("辐射", "辐射 第一季", "Fallout")
        self.assertIn("辐射", keys)
        self.assertIn("fallout", keys)
        self.assertEqual(len(keys), len(set(keys)))


class CandidateTests(unittest.TestCase):
    def test_candidate_from_search_flattens_fields(self):
        candidate = match.candidate_from_search(search_entry())
        self.assertEqual(candidate["id"], "35128081")
        self.assertEqual(candidate["title"], "辐射 第一季")
        self.assertEqual(candidate["year"], "2024")
        self.assertEqual(candidate["type"], "tv")
        self.assertEqual(candidate["rating"], 8.6)
        self.assertTrue(candidate["img"].startswith("https://"))

    def test_candidate_from_search_rejects_incomplete_conflict_and_out_of_range_rating(self):
        self.assertIsNone(match.candidate_from_search({"target": {"title": "缺 id"}}))
        self.assertIsNone(match.candidate_from_search({"target": {"id": "1"}}))
        self.assertIsNone(match.candidate_from_search({"target": {"id": "１２３", "title": "全角"}}))
        # target.id 与 target_id 冲突拒绝
        self.assertIsNone(
            match.candidate_from_search(
                {"target": {"id": "22", "title": "冲突"}, "target_id": "99", "target_type": "tv"}
            )
        )
        # 坏年份 "2026-invalid" 直接拒绝；有效年份但 >10 超范围评分被置为 None
        self.assertIsNone(
            match.candidate_from_search(
                {"target": {"id": "123", "title": "测试", "year": "2026-invalid", "rating": 8.0}, "target_type": "tv"}
            )
        )
        cand = match.candidate_from_search(
            {"target": {"id": "123", "title": "测试", "year": "2026", "rating": 99.9}, "target_type": "tv"}
        )
        self.assertEqual(cand["year"], "2026")
        self.assertIsNone(cand["rating"])

    def test_poster_candidates_prefers_standard_size(self):
        urls = match.poster_candidates(
            "https://qnmob3-sign.doubanio.com/view/photo/large/public/p2928966665.jpg?sa_cv=x"
        )
        self.assertEqual(
            urls[0], "https://img9.doubanio.com/view/photo/m_ratio_poster/public/p2928966665.jpg"
        )
        self.assertTrue(urls[1].startswith("https://qnmob3-sign"))

    def test_poster_candidates_without_id_falls_back_to_allowed_doubanio_host(self):
        self.assertEqual(
            match.poster_candidates("https://img1.doubanio.com/custom/cover.jpg"),
            ["https://img1.doubanio.com/custom/cover.jpg"],
        )
        self.assertEqual(
            match.poster_candidates("https://example.com/cover.jpg"),
            [],
        )


class ScoreTests(unittest.TestCase):
    def test_accepts_same_title_and_year(self):
        candidate = match.candidate_from_search(search_entry())
        self.assertEqual(match.score_candidate(tv_item(), "tv", candidate), 0)

    def test_accepts_one_year_off(self):
        candidate = match.candidate_from_search(search_entry(year="2025"))
        self.assertEqual(match.score_candidate(tv_item(), "tv", candidate), 1)

    def test_rejects_year_mismatch(self):
        candidate = match.candidate_from_search(search_entry(year="2011"))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", candidate))

    def test_rejects_title_mismatch(self):
        candidate = match.candidate_from_search(search_entry(title="辐射 电影版"))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", candidate))

    def test_rejects_wrong_media_type(self):
        candidate = match.candidate_from_search(search_entry(target_type="movie"))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", candidate))

    def test_matches_by_original_title(self):
        candidate = {
            "id": "1",
            "title": "其它译名",
            "sub_title": "Fallout",
            "year": "2024",
            "type": "tv",
        }
        self.assertEqual(match.score_candidate(tv_item(), "tv", candidate), 0)

    def test_pick_best_prefers_episode_candidate(self):
        plain = {"id": "1", "title": "辐射", "year": "2024", "type": "tv", "episode": ""}
        episodic = {"id": "2", "title": "辐射", "year": "2024", "type": "tv", "episode": "8"}
        self.assertEqual(match.pick_best(tv_item(), "tv", [plain, episodic])["id"], "2")

    def test_rejects_missing_or_invalid_year_and_missing_type(self):
        missing_year_item = tv_item(first_air_date="", seasons=[{"season_number": 1}])
        cand = match.candidate_from_search(search_entry())
        self.assertIsNone(match.score_candidate(missing_year_item, "tv", cand))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", {**cand, "year": ""}))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", {**cand, "year": "abcd"}))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", {**cand, "year": "20260"}))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", {**cand, "year": "2026-invalid"}))
        self.assertIsNone(match.score_candidate(tv_item(), "tv", {**cand, "type": ""}))

    def test_rejects_season_mismatch(self):
        s1 = tv_item(name="辐射 第一季", seasons=[{"season_number": 1}])
        s2_cand = match.candidate_from_search(search_entry(title="辐射 第二季", year="2024"))
        self.assertIsNone(match.score_candidate(s1, "tv", s2_cand))
        s2_item = tv_item(name="辐射 第二季", seasons=[{"season_number": 2}])
        unnumbered = match.candidate_from_search(search_entry(title="辐射", year="2024"))
        self.assertIsNone(match.score_candidate(s2_item, "tv", unnumbered))
        # 元数据 season_number >= 2 且标题无季号时仍拒绝无季号候选
        s2_meta_only = tv_item(name="辐射", seasons=[{"season_number": 2}])
        self.assertIsNone(match.score_candidate(s2_meta_only, "tv", unnumbered))

    def test_parse_search_batch_entry_rejects_malformed_items_and_allows_non_media(self):
        self.assertEqual(match.parse_search_batch_entry({"status": 200, "code": 403, "items": []}), (None, True))
        self.assertEqual(match.parse_search_batch_entry({"status": 200}), (None, True))
        self.assertEqual(match.parse_search_batch_entry([]), (None, True))
        self.assertEqual(match.parse_search_batch_entry({"status": 200, "items": None}), (None, True))
        self.assertEqual(match.parse_search_batch_entry({"status": 200, "items": [None]}), (None, True))
        self.assertEqual(match.parse_search_batch_entry({"status": 200, "items": [{"error": "blocked"}]}), (None, True))
        self.assertEqual(
            match.parse_search_batch_entry({"status": 200, "items": [{"target": {"id": "1"}, "target_type": "movie"}]}),
            (None, True),
        )
        # target 业务错误（含 book 非影视项）、subjects 层错误、缺 target_type、缺/空/坏 year、控制字符 ID 全部标记查询异常
        self.assertEqual(
            match.parse_search_batch_entry(
                {"status": 200, "subjects": {"code": 403, "items": []}, "items": []}
            ),
            (None, True),
        )
        for bad_item in (
            {"target_type": "tv", "target": {"id": "1", "title": "辐射", "year": "2024", "code": 403}},
            {"target_type": "tv", "target": {"id": "1", "title": "辐射", "year": "2024", "error": "blocked"}},
            {"target_type": "book", "target": {"id": "1", "title": "书", "error": "blocked"}},
            {"target": {"id": "1", "title": "缺类型", "year": "2024"}},
            {"target_type": "movie", "target": {"id": "1", "title": "缺年份"}},
            {"target_type": "movie", "target": {"id": "1", "title": "空年份", "year": None}},
            {"target_type": "movie", "target": {"id": "1", "title": "空串年份", "year": ""}},
            {"target_type": "tv", "target": {"id": "1", "title": "辐射", "year": "2026-invalid"}},
            {"target_type": "tv", "target": {"id": "\t123", "title": "控制符", "year": "2024"}},
            {"target_type": "tv", "target": {"id": "123\n", "title": "控制符", "year": "2024"}},
        ):
            self.assertEqual(match.parse_search_batch_entry({"status": 200, "items": [bad_item]}), (None, True), bad_item)
        # 合法无错的非影视结果（如 book）安全忽略不误报错误
        cands, is_err = match.parse_search_batch_entry(
            {"status": 200, "code": 0, "items": [{"target_type": "book", "target": {"id": "1", "title": "书"}}]}
        )
        self.assertEqual((cands, is_err), ([], False))

    def test_is_cached_match_valid_rejects_stale_mismatched_cache(self):
        item = tv_item()
        good = {
            "status": "matched",
            "subject_id": "35128081",
            "link": "https://movie.douban.com/subject/35128081/",
            "type": "tv",
            "title": "辐射 第一季",
            "year": "2024",
        }
        self.assertTrue(match.is_cached_match_valid(item, "tv", good))
        self.assertFalse(match.is_cached_match_valid(item, "tv", {**good, "year": "1999"}))
        self.assertFalse(match.is_cached_match_valid(item, "tv", {**good, "title": "别的片名"}))
        self.assertFalse(match.is_cached_match_valid(item, "tv", {**good, "type": "movie"}))
        self.assertFalse(match.is_cached_match_valid(item, "tv", {**good, "subject_id": "1"}))
        self.assertFalse(match.is_cached_match_valid(item, "tv", {**good, "subject_id": "35128081\n"}))
        self.assertFalse(match.is_cached_match_valid(item, "tv", {**good, "subject_id": "\t35128081"}))

    def test_curl_bytes_blocks_redirect_to_external_host(self):
        def fake_run(cmd, **_kwargs):
            header_path = Path(cmd[cmd.index("-D") + 1])
            header_path.write_text(
                "HTTP/2 302 \r\nLocation: https://evil.example/a.jpg\r\n\r\n",
                encoding="utf-8",
            )
            return type("Res", (), {"returncode": 0})()

        with patch.object(match.subprocess, "run", side_effect=fake_run) as mock_run:
            self.assertIsNone(match._curl_bytes("https://img9.doubanio.com/a.jpg", "https://movie.douban.com/", retries=0))
            self.assertEqual(mock_run.call_count, 1)
            self.assertNotIn("-L", mock_run.call_args.args[0])
            self.assertNotIn("-fsSL", mock_run.call_args.args[0])

    def test_pick_best_rejects_ambiguous_tie(self):
        c1 = {"id": "1", "title": "辐射", "year": "2024", "type": "tv", "episode": "8"}
        c2 = {"id": "2", "title": "辐射", "year": "2024", "type": "tv", "episode": "8"}
        self.assertIsNone(match.pick_best(tv_item(), "tv", [c1, c2]))

    def test_pick_best_returns_none_without_match(self):
        self.assertIsNone(
            match.pick_best(tv_item(), "tv", [{"title": "别的东西", "year": "2024"}])
        )


class CacheTests(unittest.TestCase):
    def test_expired_entry_detection(self):
        self.assertTrue(match.cache_entry_expired({"checked_at": "2020-01-01T00:00:00+00:00"}))
        self.assertFalse(match.cache_entry_expired({"checked_at": "2099-01-01T00:00:00+00:00"}))
        self.assertFalse(match.cache_entry_expired({}))


class ApplyTests(unittest.TestCase):
    def test_apply_match_writes_season_and_top_level_and_clears_stale_rating(self):
        item = tv_item(douban_rating=9.2, rating_count=500, rating_star_count=5)
        item["seasons"][0].update({"douban_rating": 9.2, "rating_count": 500, "rating_star_count": 5})
        match.apply_match(
            item,
            "tv",
            "https://movie.douban.com/subject/35128081/",
            None,
            "posters/douban/tv_us/35128081.jpg",
        )
        for target in (item["seasons"][0], item):
            self.assertEqual(target["douban_link_google"], "https://movie.douban.com/subject/35128081/")
            self.assertTrue(target["douban_link_verified"])
            self.assertIsNone(target["douban_rating"])
            self.assertIsNone(target["rating_count"])
            self.assertIsNone(target["rating_star_count"])
            self.assertEqual(target["poster_path"], "posters/douban/tv_us/35128081.jpg")

    def test_apply_match_writes_top_level_for_movie(self):
        item = {"id": "1", "title": "片名", "release_date": "2024-01-01", "poster_path": None}
        match.apply_match(item, "movie", "https://movie.douban.com/subject/1/", 7.0, None)
        self.assertTrue(item["douban_link_verified"])
        self.assertIsNone(item["poster_path"])
        self.assertEqual(item["douban_rating"], 7.0)

    def test_apply_poster_keeps_link_untouched(self):
        item = tv_item()
        match.apply_poster(item, "tv", "posters/tmdb/tv_us/123.jpg")
        self.assertEqual(item["seasons"][0]["poster_path"], "posters/tmdb/tv_us/123.jpg")
        self.assertNotIn("douban_link_google", item["seasons"][0])


class ProcessCategoryTests(unittest.TestCase):
    """端到端：用假 client 走完 search → 写回。"""

    class FakeClient:
        def __init__(self, results):
            self.results = results
            self.request_count = 0

        def ensure_healthy(self):
            return None

        def search(self, queries):
            self.request_count += len(queries)
            return {query: self.results.get(query, []) for query in queries}

    def test_matched_item_is_written_and_cached(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            payload = {
                "shows": [tv_item(), tv_item(id="tmdb-2", name="无对应条目", original_name="Nothing")]
            }
            (root / "json" / "tv_us_complete.json").write_text(
                json.dumps(payload, ensure_ascii=False), encoding="utf-8"
            )
            client = self.FakeClient({"辐射": [match.candidate_from_search(search_entry())]})
            cache = {}
            with patch.object(match, "OUTPUT_ROOT", root), patch.object(
                match, "save_cache", lambda _cache: None
            ), patch.object(match, "download_poster", return_value=None):
                stats = match.process_category(
                    "tv_us", "tv", client, cache, budget=10, dry_run=False
                )
            self.assertEqual(stats["matched"], 1)
            self.assertEqual(stats["unmatched"], 1)
            written = json.loads(
                (root / "json" / "tv_us_complete.json").read_text(encoding="utf-8")
            )
            season = written["shows"][0]["seasons"][0]
            self.assertEqual(
                season["douban_link_google"], "https://movie.douban.com/subject/35128081/"
            )
            self.assertEqual(season["douban_rating"], 8.6)
            self.assertEqual(cache["tv_us:tmdb-1"]["status"], "matched")
            self.assertEqual(cache["tv_us:tmdb-2"]["status"], "unmatched")

    def test_budget_limits_processed_items(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            payload = {"shows": [tv_item(id=f"t{i}", name=f"剧{i}") for i in range(5)]}
            (root / "json" / "tv_us_complete.json").write_text(
                json.dumps(payload, ensure_ascii=False), encoding="utf-8"
            )
            cache = {}
            with patch.object(match, "OUTPUT_ROOT", root), patch.object(
                match, "save_cache", lambda _cache: None
            ):
                stats = match.process_category(
                    "tv_us", "tv", self.FakeClient({}), cache, budget=2, dry_run=False
                )
            self.assertTrue(stats["budget_exhausted"])
            self.assertEqual(len(cache), 2)

    def test_dry_run_never_writes_json_or_cache(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            original = json.dumps({"shows": [tv_item()]}, ensure_ascii=False)
            target = root / "json" / "tv_us_complete.json"
            target.write_text(original, encoding="utf-8")
            client = self.FakeClient({"辐射": [match.candidate_from_search(search_entry())]})
            saved = []
            with patch.object(match, "OUTPUT_ROOT", root), patch.object(
                match, "save_cache", lambda _cache: saved.append(True)
            ):
                stats = match.process_category(
                    "tv_us", "tv", client, {}, budget=10, dry_run=True
                )
            self.assertEqual(stats["matched"], 1)
            self.assertEqual(target.read_text(encoding="utf-8"), original)
            self.assertEqual(saved, [])

    def test_cross_query_tie_rejected_and_exact_year_wins(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            (root / "json" / "tv_us_complete.json").write_text(
                json.dumps({"shows": [tv_item()]}, ensure_ascii=False), encoding="utf-8"
            )
            tie_client = self.FakeClient(
                {
                    "辐射": [match.candidate_from_search(search_entry(subject_id="101", title="辐射", year="2024"))],
                    "Fallout": [match.candidate_from_search(search_entry(subject_id="102", title="Fallout", year="2024"))],
                }
            )
            with patch.object(match, "OUTPUT_ROOT", root), patch.object(
                match, "save_cache", lambda _cache: None
            ):
                tie_stats = match.process_category("tv_us", "tv", tie_client, {}, budget=10, dry_run=False)
            self.assertEqual(tie_stats["matched"], 0)
            self.assertEqual(tie_stats["unmatched"], 1)

            exact_client = self.FakeClient(
                {
                    "辐射": [match.candidate_from_search(search_entry(subject_id="101", title="辐射", year="2025"))],
                    "Fallout": [match.candidate_from_search(search_entry(subject_id="102", title="Fallout", year="2024"))],
                }
            )
            with patch.object(match, "OUTPUT_ROOT", root), patch.object(
                match, "save_cache", lambda _cache: None
            ), patch.object(match, "download_poster", return_value=None):
                exact_stats = match.process_category("tv_us", "tv", exact_client, {}, budget=10, dry_run=False)
            self.assertEqual(exact_stats["matched"], 1)
            written = json.loads((root / "json" / "tv_us_complete.json").read_text(encoding="utf-8"))
            self.assertEqual(
                written["shows"][0]["seasons"][0]["douban_link_google"],
                "https://movie.douban.com/subject/102/",
            )

    def test_order_independent_cross_query_scoring(self):
        item = tv_item(first_air_date="2026-01-01")
        c11_2025 = match.candidate_from_search(search_entry(subject_id="11", title="辐射", year="2025"))
        c11_2026 = match.candidate_from_search(search_entry(subject_id="11", title="辐射", year="2026"))
        c22_2026 = match.candidate_from_search(search_entry(subject_id="22", title="Fallout", year="2026"))
        # 无论查询顺序如何，11/2026 与 22/2026 均构成全局并列最优 -> 拒绝
        self.assertIsNone(match.pick_best(item, "tv", [c11_2025, c11_2026, c22_2026]))
        self.assertIsNone(match.pick_best(item, "tv", [c22_2026, c11_2026, c11_2025]))

    def test_repair_posters_blocks_cross_subject_cache_reuse(self):
        items = [
            {
                **tv_item(),
                "poster_path": "/missing.jpg",
                "seasons": [
                    {
                        "season_number": 1,
                        "douban_link_verified": True,
                        "douban_link_google": "https://movie.douban.com/subject/333/",
                        "poster_path": "/missing.jpg",
                    }
                ],
            }
        ]
        mismatched_cache = {
            "tv_us:tmdb-1": {
                "status": "matched",
                "subject_id": "888",
                "link": "https://movie.douban.com/subject/888/",
                "type": "tv",
                "title": "辐射",
                "year": "2024",
                "poster_url": "https://img9.doubanio.com/view/photo/m_ratio_poster/public/p123.jpg",
            }
        }
        with patch.object(match, "download_poster") as mock_dl:
            repaired = match.repair_posters("tv_us", "tv", items, mismatched_cache, dry_run=False)
        self.assertEqual(repaired, 0)
        mock_dl.assert_not_called()

    def test_sync_latest_propagates_false_and_none_and_fixes_total_items(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            complete = {
                "shows": [
                    {
                        **tv_item(),
                        "douban_link_google": None,
                        "douban_link_verified": False,
                        "douban_rating": None,
                        "seasons": [
                            {
                                "season_number": 1,
                                "poster_path": "posters/douban/tv_us/35128081.jpg",
                                "douban_link_google": None,
                                "douban_link_verified": False,
                                "douban_rating": None,
                            }
                        ],
                    }
                ]
            }
            latest = {
                "metadata": {"total_items": 99},
                "shows": [
                    {
                        **tv_item(),
                        "douban_link_google": "https://movie.douban.com/subject/333/",
                        "douban_link_verified": True,
                        "douban_rating": 9.2,
                        "seasons": [
                            {
                                "season_number": 1,
                                "poster_path": "/abc.jpg",
                                "douban_link_google": "https://movie.douban.com/subject/404/",
                                "douban_link_verified": True,
                                "douban_rating": 9.9,
                            }
                        ],
                    }
                ],
            }
            latest_path = root / "json" / "tv_us_latest.json"
            latest_path.write_text(json.dumps(latest), encoding="utf-8")
            with patch.object(match, "OUTPUT_ROOT", root):
                updated = match.sync_latest("tv_us", "tv", complete["shows"], dry_run=False)
            self.assertEqual(updated, 1)
            written = json.loads(latest_path.read_text(encoding="utf-8"))
            self.assertEqual(written["metadata"]["total_items"], 1)
            show = written["shows"][0]
            self.assertIsNone(show["douban_link_google"])
            self.assertFalse(show["douban_link_verified"])
            self.assertIsNone(show["douban_rating"])
            season = show["seasons"][0]
            self.assertIsNone(season["douban_link_google"])
            self.assertFalse(season["douban_link_verified"])
            self.assertIsNone(season["douban_rating"])

    def test_sync_latest_copies_douban_fields(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            complete = {
                "shows": [
                    {
                        **tv_item(),
                        "seasons": [
                            {
                                "season_number": 1,
                                "poster_path": "posters/douban/tv_us/35128081.jpg",
                                "douban_link_google": "https://movie.douban.com/subject/35128081/",
                                "douban_link_verified": True,
                                "douban_rating": 8.6,
                            }
                        ],
                    }
                ]
            }
            latest = {
                "shows": [
                    {
                        **tv_item(),
                        "seasons": [
                            {
                                "season_number": 1,
                                "poster_path": "/abc.jpg",
                                "douban_rating": None,
                            }
                        ],
                    }
                ]
            }
            (root / "json" / "tv_us_complete.json").write_text(
                json.dumps(complete), encoding="utf-8"
            )
            latest_path = root / "json" / "tv_us_latest.json"
            latest_path.write_text(json.dumps(latest), encoding="utf-8")
            with patch.object(match, "OUTPUT_ROOT", root):
                updated = match.sync_latest("tv_us", "tv", complete["shows"], dry_run=False)
            self.assertEqual(updated, 1)
            written = json.loads(latest_path.read_text(encoding="utf-8"))
            season = written["shows"][0]["seasons"][0]
            self.assertEqual(
                season["douban_link_google"], "https://movie.douban.com/subject/35128081/"
            )
            self.assertEqual(season["poster_path"], "posters/douban/tv_us/35128081.jpg")

    def test_query_error_does_not_write_negative_cache(self):
        class FlakyClient:
            def __init__(self):
                self.request_count = 0
                self.last_query_errors = {"辐射", "Fallout"}

            def search(self, queries):
                self.request_count += len(queries)
                return {q: [] for q in queries}

        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            (root / "json" / "tv_us_complete.json").write_text(
                json.dumps({"shows": [tv_item()]}, ensure_ascii=False), encoding="utf-8"
            )
            cache = {}
            with patch.object(match, "OUTPUT_ROOT", root), patch.object(
                match, "save_cache", lambda _cache: None
            ):
                stats = match.process_category(
                    "tv_us", "tv", FlakyClient(), cache, budget=10, dry_run=False
                )
            self.assertEqual(stats["skipped_errors"], 1)
            self.assertEqual(stats["unmatched"], 0)
            self.assertNotIn("tv_us:tmdb-1", cache)

    def test_save_cache_writes_atomically(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            cache_file = Path(temporary_dir) / "suggest_matches.json"
            match.save_cache({"tv_us:1": {"status": "matched"}}, cache_file)
            loaded = match.load_cache(cache_file)
            self.assertEqual(loaded["tv_us:1"]["status"], "matched")
            self.assertEqual([p.name for p in Path(temporary_dir).iterdir()], ["suggest_matches.json"])

    def test_single_char_title_without_queries_skips_budget_and_negative_cache(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            single_char = {"id": "sc1", "title": "影", "original_title": "", "aka": [], "release_date": "2026-01-01"}
            normal_movie = {"id": "m2", "title": "辐射电影", "original_title": "", "aka": [], "release_date": "2026-01-01"}
            (root / "json" / "movie_cn_complete.json").write_text(
                json.dumps({"movies": [single_char, normal_movie]}, ensure_ascii=False), encoding="utf-8"
            )
            client = self.FakeClient(
                {
                    "辐射电影": [
                        match.candidate_from_search(
                            search_entry(subject_id="35128082", title="辐射电影", year="2026", target_type="movie")
                        )
                    ]
                }
            )
            cache = {}
            with patch.object(match, "OUTPUT_ROOT", root), patch.object(
                match, "save_cache", lambda _c: None
            ), patch.object(match, "download_poster", return_value=None):
                stats = match.process_category("movie_cn", "movie", client, cache, budget=1, dry_run=False)
            self.assertEqual(stats["skipped_errors"], 1)
            self.assertEqual(stats["matched"], 1)
            self.assertEqual(stats["unmatched"], 0)
            self.assertFalse(stats["budget_exhausted"])
            self.assertNotIn("movie_cn:sc1", cache)
            self.assertIn("movie_cn:m2", cache)

    def test_cached_match_poster_rejects_control_chars_and_returns_canonical_path(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            bad_poster = root / "posters" / "douban" / "tv_us" / "99999.jpg"
            bad_poster.parent.mkdir(parents=True, exist_ok=True)
            bad_poster.write_bytes(b"\xff\xd8\xff\xe0" + b"0" * 1024)
            corrupt_poster = root / "posters" / "douban" / "tv_us" / "35128081.jpg"
            corrupt_poster.write_bytes(b"not-an-image")
            with patch.object(match, "OUTPUT_ROOT", root):
                self.assertIsNone(match._is_valid_expected_poster("posters/douban/tv_us/99999.jpg", "tv_us", "35128081"))
                self.assertIsNone(match._is_valid_expected_poster("posters/douban/tv_us/35128081.jpg", "tv_us", "35128081"))
                corrupt_poster.write_bytes(b"\xff\xd8\xff\xe0" + b"0" * 1024)
                # 尾随换行/制表符必须在 strip 前被拒绝
                self.assertIsNone(match._is_valid_expected_poster("posters/douban/tv_us/35128081.jpg\n", "tv_us", "35128081"))
                self.assertIsNone(match._is_valid_expected_poster("\tposters/douban/tv_us/35128081.jpg", "tv_us", "35128081"))
                self.assertEqual(
                    match._is_valid_expected_poster("posters/douban/tv_us/35128081.jpg", "tv_us", "35128081"),
                    "posters/douban/tv_us/35128081.jpg",
                )
                # 大写后缀校验通过后保留磁盘原始大小写文件名，不改写为小写（含 process_category 与双份 JSON）
                upper_poster = root / "posters" / "douban" / "movie_cn" / "333.JPG"
                upper_poster.parent.mkdir(parents=True, exist_ok=True)
                upper_poster.write_bytes(b"\xff\xd8\xff\xe0" + b"0" * 1024)
                self.assertEqual(
                    match._is_valid_expected_poster("posters/douban/movie_cn/333.JPG", "movie_cn", "333"),
                    "posters/douban/movie_cn/333.JPG",
                )
                (root / "json").mkdir(parents=True, exist_ok=True)
                movie_payload = {
                    "metadata": {"total_items": 1},
                    "movies": [{"id": "m-333", "title": "大写海报电影", "release_date": "2026-01-01"}],
                }
                (root / "json" / "movie_cn_complete.json").write_text(
                    json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
                )
                (root / "json" / "movie_cn_latest.json").write_text(
                    json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
                )
                cache = {
                    "movie_cn:m-333": {
                        "status": "matched",
                        "subject_id": "333",
                        "link": "https://movie.douban.com/subject/333/",
                        "type": "movie",
                        "title": "大写海报电影",
                        "year": "2026",
                        "rating": 8.1,
                        "poster": "posters/douban/movie_cn/333.JPG",
                    }
                }
                match.process_category("movie_cn", "movie", None, cache, budget=0, dry_run=False)
                self.assertEqual(cache["movie_cn:m-333"]["poster"], "posters/douban/movie_cn/333.JPG")
                comp = json.loads((root / "json" / "movie_cn_complete.json").read_text(encoding="utf-8"))
                lat = json.loads((root / "json" / "movie_cn_latest.json").read_text(encoding="utf-8"))
                self.assertEqual(comp["movies"][0]["poster_path"], "posters/douban/movie_cn/333.JPG")
                self.assertEqual(lat["movies"][0]["poster_path"], "posters/douban/movie_cn/333.JPG")

    def test_staging_reads_uppercase_poster_from_formal_project_root_without_downgrading_case(self):
        import os

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            staging = root / "staging"
            formal_poster = project / "posters" / "douban" / "movie_cn" / "333.JPG"
            formal_poster.parent.mkdir(parents=True, exist_ok=True)
            formal_poster.write_bytes(b"\xff\xd8\xff\xe0" + b"0" * 1024)
            (staging / "json").mkdir(parents=True, exist_ok=True)
            movie_payload = {
                "metadata": {"total_items": 1},
                "movies": [{"id": "m-333", "title": "正式根大写海报", "release_date": "2026-01-01"}],
            }
            (staging / "json" / "movie_cn_complete.json").write_text(
                json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
            )
            (staging / "json" / "movie_cn_latest.json").write_text(
                json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8"
            )
            cache = {
                "movie_cn:m-333": {
                    "status": "matched",
                    "subject_id": "333",
                    "link": "https://movie.douban.com/subject/333/",
                    "type": "movie",
                    "title": "正式根大写海报",
                    "year": "2026",
                    "rating": 8.2,
                    "poster": "posters/douban/movie_cn/333.JPG",
                }
            }
            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                # 独立 staging 仅有 JSON、正式目录存在 333.JPG 且无 poster_url -> 保留 333.JPG
                stats = match.process_category("movie_cn", "movie", None, cache, budget=0, dry_run=False)
                self.assertEqual(stats["matched"], 1)
                self.assertEqual(cache["movie_cn:m-333"]["poster"], "posters/douban/movie_cn/333.JPG")
                comp = json.loads((staging / "json" / "movie_cn_complete.json").read_text(encoding="utf-8"))
                lat = json.loads((staging / "json" / "movie_cn_latest.json").read_text(encoding="utf-8"))
                self.assertEqual(comp["movies"][0]["poster_path"], "posters/douban/movie_cn/333.JPG")
                self.assertEqual(lat["movies"][0]["poster_path"], "posters/douban/movie_cn/333.JPG")
                # download_poster 回退查找也保留正式根 333.JPG，不强改 333.jpg
                self.assertEqual(
                    match.download_poster("movie_cn", "333", ""),
                    "posters/douban/movie_cn/333.JPG",
                )
                # repair_posters 对缺失 poster_path 的已核验条目也能从正式根修回 333.JPG（无 poster_url）
                items_for_repair = [
                    {
                        "id": "m-333",
                        "title": "正式根大写海报",
                        "release_date": "2026-01-01",
                        "douban_link_verified": True,
                        "douban_link_google": "https://movie.douban.com/subject/333/",
                    }
                ]
                repaired = match.repair_posters("movie_cn", "movie", items_for_repair, cache, dry_run=False)
                self.assertEqual(repaired, 1)
                self.assertEqual(items_for_repair[0]["poster_path"], "posters/douban/movie_cn/333.JPG")

    def test_save_cache_explicit_path_enforces_explicit_output_root(self):
        import os
        import douban_common

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            staging = root / "staging"
            (project / ".cache" / "douban").mkdir(parents=True)
            staging.mkdir()
            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging)},
            ):
                # 显式传入正式项目路径必须拒绝
                with self.assertRaises(ValueError):
                    match.save_cache({"k": {"status": "matched"}}, project / ".cache" / "douban" / "suggest_matches.json")
                # 显式传入 staging 内合法路径允许写入
                ok_path = staging / ".cache" / "douban" / "custom.json"
                match.save_cache({"k": {"status": "matched"}}, ok_path)
                self.assertTrue(ok_path.is_file())

            # 显式输出根落在真实仓库内时，即便传外部路径也必须拒绝
            with patch.dict(
                os.environ,
                {"CINESCOPE_OUTPUT_ROOT": str(douban_common.REPO_ROOT / ".cache" / "staging")},
            ):
                with self.assertRaises(ValueError):
                    match.save_cache({"k": {"status": "matched"}}, staging / "other.json")

    def test_search_batch_js_treats_string_zero_subjects_code_as_success(self):
        import subprocess

        js_code = match.SEARCH_BATCH_CODE % (json.dumps(["测试片", "报错片"]), 0, 10)
        harness = (
            "globalThis.fetch = async (url) => {\n"
            "  if (url.includes(encodeURIComponent('测试片'))) {\n"
            "    return { status: 200, text: async () => JSON.stringify({ code: '0', subjects: { code: '0', items: [{ target_type: 'movie', target: { id: '123', title: '测试片', year: '2026' } }] } }) };\n"
            "  }\n"
            "  return { status: 200, text: async () => JSON.stringify({ code: 0, subjects: { code: '403', items: [] } }) };\n"
            "};\n"
            f"const res = await ({js_code});\n"
            "console.log(JSON.stringify(res));\n"
        )
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", harness],
            capture_output=True,
            text=True,
            check=True,
        )
        parsed = json.loads(proc.stdout)
        items_ok, err_ok = match.parse_search_batch_entry(parsed["测试片"])
        self.assertFalse(err_ok)
        self.assertEqual(len(items_ok or []), 1)
        self.assertEqual((items_ok or [])[0]["id"], "123")
        items_bad, err_bad = match.parse_search_batch_entry(parsed["报错片"])
        self.assertTrue(err_bad)
        self.assertIsNone(items_bad)

    def test_load_cache_isolates_legacy_nan_entries_for_safe_save(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            cache_file = Path(temporary_dir) / "suggest_matches.json"
            cache_file.write_text(
                '{"tv_us:bad": {"status": "matched", "rating": NaN}, "tv_us:ok": {"status": "matched", "rating": 8.5}}',
                encoding="utf-8",
            )
            loaded = match.load_cache(cache_file)
            self.assertNotIn("tv_us:bad", loaded)
            self.assertIn("tv_us:ok", loaded)
            match.save_cache(loaded, cache_file)
            self.assertIn("tv_us:ok", json.loads(cache_file.read_text(encoding="utf-8")))

    def test_unset_output_root_main_and_invalid_explicit_download_poster(self):
        import os
        import douban_common

        class DummyClient:
            def __init__(self, **_kwargs):
                self.request_count = 0

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return None

        # 未设 CINESCOPE_OUTPUT_ROOT 运行 main(['--categories', 'movie_cn', '--budget', '0']) 不得抛 ValueError
        with tempfile.TemporaryDirectory() as tmp:
            fake_proj = Path(tmp) / "proj"
            (fake_proj / "json").mkdir(parents=True)
            (fake_proj / "json" / "movie_cn_complete.json").write_text(
                json.dumps({"metadata": {"total_items": 0}, "movies": []}), encoding="utf-8"
            )
            env = {k: v for k, v in os.environ.items() if k != "CINESCOPE_OUTPUT_ROOT"}
            env["CINESCOPE_PROJECT_ROOT"] = str(fake_proj)
            with patch.dict(os.environ, env, clear=True), patch.object(match, "DoubanSearchClient", DummyClient):
                self.assertEqual(match.main(["--categories", "movie_cn", "--budget", "0"]), 0)
            self.assertTrue((fake_proj / ".cache" / "douban" / "suggest_matches.json").is_file())

        # 显式 CINESCOPE_OUTPUT_ROOT 指向仓库内子目录时，直接调 download_poster 必须抛 ValueError 拒绝
        with patch.dict(
            os.environ,
            {"CINESCOPE_OUTPUT_ROOT": str(douban_common.REPO_ROOT / ".cache" / "staging")},
        ):
            with self.assertRaises(ValueError):
                match.download_poster("tv_us", "35128081", "https://img9.doubanio.com/view/photo/m_ratio_poster/public/p1.jpg")

    def test_until_empty_stops_when_no_progress(self):
        class DummyClient:
            def __init__(self, **_kwargs):
                self.request_count = 0

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return None

        calls = 0

        def fake_process(*_args, **_kwargs):
            nonlocal calls
            calls += 1
            return {
                "category": "tv_us",
                "matched": 0,
                "cache_hits": 0,
                "unmatched": 5,
                "new_unmatched": 0,
                "poster_from_douban": 0,
                "budget_exhausted": True,
            }

        with patch.object(match, "DoubanSearchClient", DummyClient), patch.object(
            match, "load_cache", return_value={}
        ), patch.object(match, "process_category", side_effect=fake_process):
            self.assertEqual(match.main(["--categories", "tv_us", "--until-empty"]), 0)
        self.assertEqual(calls, 1)


if __name__ == "__main__":
    unittest.main()
