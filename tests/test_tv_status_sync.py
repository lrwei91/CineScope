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
            "status": "更新至11集",
            "episodes_info": "更新至11集",
            "in_production": True,
            "seasons": [
                {
                    "douban_link_verified": True,
                    "douban_link_google": "https://movie.douban.com/subject/36123456/",
                    "episode_count": 11,
                }
            ],
        }
        self.assertEqual(sync.extract_verified_douban_subject_id(show, "tv"), "36123456")

    def test_fetch_api_validates_url_id_payload_and_episodes_count(self):
        # 合法 404（URL 匹配）
        not_found_session = FakeSession(
            [FakeResponse(404, {}, url="https://m.douban.com/rexxar/api/v2/tv/36123456")]
        )
        data, outcome = sync.fetch_api_with_status("36123456", session=not_found_session, max_retries=0)
        self.assertIsNone(data)
        self.assertEqual(outcome, "not_found")

        # 重定向后的 404 归为 transient
        redir_404 = FakeSession(
            [FakeResponse(404, {}, url="https://m.douban.com/rexxar/api/v2/tv/99999999")]
        )
        data, outcome = sync.fetch_api_with_status("36123456", session=redir_404, max_retries=0)
        self.assertIsNone(data)
        self.assertEqual(outcome, "transient")

        # 请求 ID 111 返回 ID 222 / {} / 业务 code=403 均归 transient
        for bad_payload in (
            {"id": "222", "episodes_info": "24集全"},
            {},
            {"id": "111", "code": 403, "msg": "blocked"},
        ):
            session = FakeSession(
                [FakeResponse(200, bad_payload, url="https://m.douban.com/rexxar/api/v2/tv/111")]
            )
            data, outcome = sync.fetch_api_with_status("111", session=session, max_retries=0)
            self.assertIsNone(data, bad_payload)
            self.assertEqual(outcome, "transient", bad_payload)

        # episodes_count='待定' 安全转为 0 不抛 ValueError
        ok_session = FakeSession(
            [
                FakeResponse(
                    200,
                    {"id": "111", "episodes_info": "更新至1集", "episodes_count": "待定", "title": "测试"},
                    url="https://m.douban.com/rexxar/api/v2/tv/111",
                )
            ]
        )
        data, outcome = sync.fetch_api_with_status("111", session=ok_session, max_retries=0)
        self.assertEqual(outcome, "ok")
        self.assertEqual(data["episodes_count"], 0)

        # 超时重试并归 transient
        timeout_session = FakeSession([TimeoutError("slow"), TimeoutError("slow")])
        with patch.object(sync.time, "sleep", lambda _s: None):
            data, outcome = sync.fetch_api_with_status("36123456", session=timeout_session, max_retries=1)
        self.assertIsNone(data)
        self.assertEqual(outcome, "transient")
        self.assertEqual(timeout_session.calls, 2)

    def test_select_shows_includes_future_air_date_and_status_conflicts(self):
        shows = [
            {
                "id": "future-false",
                "name": "美顺与长生",
                "first_air_date": "2099-12-28",
                "in_production": False,
                "status": "Ended",
            },
            {
                "id": "conflict-updating",
                "name": "冲突剧",
                "first_air_date": "2026-01-01",
                "in_production": False,
                "episodes_info": "更新至10集",
            },
            {
                "id": "done",
                "name": "已完结剧",
                "first_air_date": "2020-01-01",
                "in_production": False,
                "status": "24集全",
                "episodes_info": "24集全",
            },
        ]
        selected = sync.select_shows_to_sync(shows, today=date(2026, 12, 24))
        self.assertEqual([s["id"] for s in selected], ["future-false", "conflict-updating"])

    def test_apply_api_update_corrects_total_episodes_calibrates_in_production_and_protects_future(self):
        show = {
            "id": "s1",
            "status": "更新至10集",
            "episodes_info": "更新至10集",
            "in_production": True,
            "number_of_episodes": 10,
            "seasons": [{"episode_count": 10}],
        }
        content_changed, total_changed, _changes = sync.apply_api_update(
            show, {"episodes_info": "", "episodes_count": 24}, today=date(2026, 12, 24)
        )
        self.assertFalse(content_changed)
        self.assertTrue(total_changed)
        self.assertEqual(show["number_of_episodes"], 24)
        self.assertEqual(show["seasons"][0]["episode_count"], 24)

        drifted = {
            "id": "s2",
            "status": "12集全",
            "episodes_info": "12集全",
            "in_production": True,
            "first_air_date": "2026-01-01",
            "seasons": [{"episode_count": 12}],
        }
        content_changed, _, _ = sync.apply_api_update(
            drifted, {"episodes_info": "12集全", "episodes_count": 12}, today=date(2026, 12, 24)
        )
        self.assertTrue(content_changed)
        self.assertFalse(drifted["in_production"])

        future_show = {
            "id": "s3",
            "status": "",
            "episodes_info": "",
            "in_production": True,
            "first_air_date": "2099-01-01",
            "seasons": [{"air_date": "2099-01-01"}],
        }
        content_changed, _, _ = sync.apply_api_update(
            future_show, {"episodes_info": "12集全", "episodes_count": 12}, today=date(2026, 12, 24)
        )
        self.assertFalse(content_changed)
        self.assertTrue(future_show["in_production"])

    def test_sync_latest_initializes_empty_season_and_fixes_total_items(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = Path(tmp) / "tv_cn_latest.json"
            latest_path.write_text(
                json.dumps(
                    {
                        "metadata": {"total_items": 99},
                        "shows": [
                            {
                                "id": 12345,
                                "name": "她们的罪名",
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
            self.assertEqual(latest_data["shows"][0]["episodes_info"], "更新至13集")
            self.assertFalse(latest_data["shows"][0]["in_production"])
            self.assertEqual(latest_data["shows"][0]["number_of_episodes"], 24)
            self.assertEqual(latest_data["shows"][0]["seasons"][0]["episode_count"], 24)

    def test_main_repairs_stale_latest_diff_even_without_complete_updates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "json").mkdir()
            complete = root / "json" / "tv_cn_complete.json"
            latest = root / "json" / "tv_cn_latest.json"
            complete.write_text(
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
            fixed_latest = json.loads(latest.read_text(encoding="utf-8"))
            self.assertEqual(fixed_latest["metadata"]["total_items"], 1)
            self.assertEqual(fixed_latest["shows"][0]["episodes_info"], "24集全")
            self.assertFalse(fixed_latest["shows"][0]["in_production"])
            self.assertEqual(fixed_latest["shows"][0]["seasons"][0]["episode_count"], 24)


if __name__ == "__main__":
    unittest.main()
