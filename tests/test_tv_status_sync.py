"""tv_status_sync 单元测试。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

AUTOMATION_DIR = Path(__file__).resolve().parents[1] / "scripts" / "automation"
sys.path.insert(0, str(AUTOMATION_DIR))

import douban_common  # noqa: E402
import tv_status_sync as sync  # noqa: E402


class FakeResponse:
    def __init__(self, status_code: int, payload=None, *, url: str = ""):
        self.status_code = status_code
        self._payload = payload
        self.url = url
        self.content = json.dumps(self._payload).encode("utf-8")

    def json(self):
        return self._payload


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = 0

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    def get(self, _url, **_kwargs):
        self.calls += 1
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class TvStatusSyncTests(unittest.TestCase):
    def test_extracts_long_douban_subject_even_when_tmdb_id_is_short(self):
        show = {
            "id": 12345,
            "name": "国产测试剧",
            "seasons": [
                {
                    "douban_link_verified": True,
                    "douban_link_google": "https://movie.douban.com/subject/36123456/",
                }
            ],
        }
        self.assertEqual(sync.extract_verified_douban_subject_id(show, "tv"), "36123456")

    def test_fetch_api_rejects_empty_url_bad_types_and_error_keys(self):
        # 空 response.url 的 404 不得计入 not_found
        empty_url_404 = FakeSession([FakeResponse(404, {}, url="")])
        data, outcome = sync.fetch_api_with_status("36123456", session=empty_url_404, max_retries=0)
        self.assertIsNone(data)
        self.assertEqual(outcome, "transient")

        # 合法匹配 URL 的 404 才返回 not_found
        valid_404 = FakeSession(
            [FakeResponse(404, {}, url="https://m.douban.com/rexxar/api/v2/tv/36123456")]
        )
        data, outcome = sync.fetch_api_with_status("36123456", session=valid_404, max_retries=0)
        self.assertIsNone(data)
        self.assertEqual(outcome, "not_found")

        # 非字符串 episodes_info、banned/error 字段、错 ID 一律 transient
        for bad_payload in (
            {"id": "111", "episodes_info": {"bad": "12集全"}},
            {"id": "111", "banned": "rate limit", "episodes_info": "12集全"},
            {"id": "111", "error": "blocked", "episodes_info": "12集全"},
            {"id": "222", "episodes_info": "24集全"},
        ):
            session = FakeSession(
                [FakeResponse(200, bad_payload, url="https://m.douban.com/rexxar/api/v2/tv/111")]
            )
            data, outcome = sync.fetch_api_with_status("111", session=session, max_retries=0)
            self.assertIsNone(data, bad_payload)
            self.assertEqual(outcome, "transient", bad_payload)

        # 仅含 episodes_info=null / 空字符串 / 占位文案（如 '待定'/'暂无'/'未知'）+ 无正整数 episodes_count 一律 transient
        for empty_payload in (
            {"id": "111", "episodes_info": None, "episodes_count": "待定", "title": ""},
            {"id": "111", "episodes_info": "", "episodes_count": "待定", "title": "测试"},
            {"id": "111", "episodes_info": "待定", "episodes_count": 0, "title": "不为人知的故事"},
            {"id": "111", "episodes_info": "暂无", "title": "不为人知的故事"},
            {"id": "111", "episodes_info": "未知", "title": "不为人知的故事"},
            {"id": "111", "title": "测试"},
        ):
            empty_session = FakeSession(
                [FakeResponse(200, empty_payload, url="https://m.douban.com/rexxar/api/v2/tv/111")]
            )
            data, outcome = sync.fetch_api_with_status("111", session=empty_session, max_retries=0)
            self.assertIsNone(data, empty_payload)
            self.assertEqual(outcome, "transient", empty_payload)

        # 直接传占位 episodes_info 给 apply_api_update 也绝不覆盖原连载状态
        ongoing = {
            "id": "s-ongoing",
            "name": "不为人知的故事",
            "status": "更新至19集",
            "episodes_info": "更新至19集",
            "in_production": True,
            "seasons": [{"episode_count": 19}],
        }
        c_changed, t_changed, _ = sync.apply_api_update(
            ongoing, {"episodes_info": "待定", "episodes_count": 0}, today=date(2026, 12, 24)
        )
        self.assertFalse(c_changed)
        self.assertFalse(t_changed)
        self.assertEqual(ongoing["episodes_info"], "更新至19集")
        self.assertTrue(ongoing["in_production"])

        # 合法正整数 episodes_count 仍返回 ok
        only_count_session = FakeSession(
            [
                FakeResponse(
                    200,
                    {"id": "111", "episodes_count": 24, "title": "测试"},
                    url="https://m.douban.com/rexxar/api/v2/tv/111",
                )
            ]
        )
        data, outcome = sync.fetch_api_with_status("111", session=only_count_session, max_retries=0)
        self.assertEqual(outcome, "ok")
        self.assertEqual(data["episodes_count"], 24)

        # 超时重试次数与 transient
        timeout_session = FakeSession([TimeoutError("slow"), TimeoutError("slow")])
        with patch.object(sync.time, "sleep", lambda _s: None):
            data, outcome = sync.fetch_api_with_status("36123456", session=timeout_session, max_retries=1)
        self.assertIsNone(data)
        self.assertEqual(outcome, "transient")
        self.assertEqual(timeout_session.calls, 2)

        # episodes_count='待定' 但带有效 episodes_info 仍正常 ok 且 count 安全转为 0
        ok_session = FakeSession(
            [
                FakeResponse(
                    200,
                    {"id": "111", "episodes_info": "未完结", "episodes_count": "待定", "title": "测试"},
                    url="https://m.douban.com/rexxar/api/v2/tv/111",
                )
            ]
        )
        data, outcome = sync.fetch_api_with_status("111", session=ok_session, max_retries=0)
        self.assertEqual(outcome, "ok")
        self.assertEqual(data["episodes_count"], 0)

    def test_select_and_apply_bidirectional_conflict_future_and_negated_finish(self):
        shows = [
            {
                "id": "conflict-true",
                "name": "完结却在制",
                "first_air_date": "2025-01-01",
                "status": "12集全",
                "episodes_info": "12集全",
                "in_production": True,
            },
            {
                "id": "future-returning-false",
                "name": "美顺与长生",
                "first_air_date": "2026-12-28",
                "status": "Returning Series",
                "episodes_info": "",
                "in_production": False,
                "seasons": [{"air_date": "2026-12-28"}],
            },
            {
                "id": "negated",
                "name": "尚未完结剧",
                "first_air_date": "2026-12-01",
                "status": "未完结",
                "episodes_info": "暂未完结",
                "in_production": False,
            },
            {
                "id": "done",
                "name": "真完结剧",
                "first_air_date": "2020-01-01",
                "status": "24集全",
                "episodes_info": "24集全",
                "in_production": False,
            },
        ]
        selected = sync.select_shows_to_sync(shows, today=date(2026, 12, 24))
        self.assertEqual(
            [s["id"] for s in selected],
            ["conflict-true", "future-returning-false", "negated"],
        )

        # 端到端经过 select -> apply_api_update：
        # 1) 12集全 + in_production=True 被修正为 False
        c_changed, _, _ = sync.apply_api_update(
            selected[0], {"episodes_info": "12集全", "episodes_count": 12}, today=date(2026, 12, 24)
        )
        self.assertTrue(c_changed)
        self.assertFalse(selected[0]["in_production"])

        # 2) 《美顺与长生》在 12/24 仅收到总集数或提前完结时，恢复 in_production=True 防 12/28 锁死跳过
        c_changed, total_changed, _ = sync.apply_api_update(
            selected[1], {"episodes_info": "", "episodes_count": 24}, today=date(2026, 12, 24)
        )
        self.assertTrue(c_changed)
        self.assertTrue(total_changed)
        self.assertTrue(selected[1]["in_production"])
        self.assertEqual(selected[1]["number_of_episodes"], 24)

        # 3) "未完结" 不被误判为完结
        c_changed, _, _ = sync.apply_api_update(
            selected[2], {"episodes_info": "未完结", "episodes_count": 16}, today=date(2026, 12, 24)
        )
        self.assertTrue(c_changed)
        self.assertTrue(selected[2]["in_production"])

    def test_sync_latest_creates_missing_metadata_and_clears_stale_api_fail_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = Path(tmp) / "tv_cn_latest.json"
            latest_path.write_text(
                json.dumps(
                    {
                        "shows": [
                            {
                                "id": 12345,
                                "name": "她们的罪名",
                                "status": "更新至11集",
                                "episodes_info": "更新至11集",
                                "in_production": True,
                                "number_of_episodes": 11,
                                "api_fail_count": 3,
                                "seasons": [{}],
                            }
                        ]
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            complete_shows = [
                {
                    "id": 12345,
                    "name": "她们的罪名",
                    "status": "更新至13集",
                    "episodes_info": "更新至13集",
                    "in_production": False,
                    "number_of_episodes": 24,
                    "seasons": [{"episode_count": 24}],
                }
            ]
            updated = sync.sync_latest_from_complete(complete_shows, latest_path, dry_run=False)
            self.assertEqual(updated, 1)
            latest_data = json.loads(latest_path.read_text(encoding="utf-8"))
            self.assertEqual(latest_data["metadata"]["total_items"], 1)
            self.assertNotIn("api_fail_count", latest_data["shows"][0])
            self.assertEqual(latest_data["shows"][0]["seasons"][0]["episode_count"], 24)

    def test_main_blocks_symlinked_staging_json_escape_and_repo_subdir(self):
        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            staging.mkdir()
            (staging / "json").symlink_to(douban_common.REPO_ROOT / "json")
            with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": str(staging)}):
                self.assertEqual(sync.main(["--quiet"]), 2)
        # 显式传入位于真实仓库内部的子目录也必须直接退出 2，绝不静默写正式目录
        with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": str(douban_common.REPO_ROOT / ".cache" / "staging")}):
            self.assertEqual(sync.main(["--quiet"]), 2)

    def test_main_repairs_stale_latest_when_all_shows_finished(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "json").mkdir()
            (root / "json" / "tv_cn_complete.json").write_text(
                json.dumps(
                    {
                        "metadata": {"total_items": 1},
                        "shows": [
                            {
                                "id": 1,
                                "name": "已完结剧",
                                "status": "24集全",
                                "episodes_info": "24集全",
                                "in_production": False,
                                "number_of_episodes": 24,
                                "seasons": [{"episode_count": 24}],
                            }
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            latest = root / "json" / "tv_cn_latest.json"
            latest.write_text(
                json.dumps(
                    {
                        "metadata": {"total_items": 5},
                        "shows": [
                            {
                                "id": 1,
                                "name": "已完结剧",
                                "status": "更新至11集",
                                "episodes_info": "更新至11集",
                                "in_production": True,
                                "number_of_episodes": 11,
                                "seasons": [{}],
                            }
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"CINESCOPE_OUTPUT_ROOT": str(root)}):
                self.assertEqual(sync.main(["--quiet"]), 0)
            fixed = json.loads(latest.read_text(encoding="utf-8"))
            self.assertEqual(fixed["metadata"]["total_items"], 1)
            self.assertEqual(fixed["shows"][0]["episodes_info"], "24集全")
            self.assertFalse(fixed["shows"][0]["in_production"])


if __name__ == "__main__":
    unittest.main()
