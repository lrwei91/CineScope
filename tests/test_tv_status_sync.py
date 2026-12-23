"""tv_status_sync 单元测试。"""

from __future__ import annotations

import json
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
    def __init__(self, status_code: int, payload: dict | None = None):
        self.status_code = status_code
        self._payload = payload or {}
        self.content = json.dumps(self._payload).encode("utf-8")

    def json(self):
        return self._payload


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = 0

    def get(self, _url, **_kwargs):
        self.calls += 1
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class TvStatusSyncTests(unittest.TestCase):
    def test_extracts_long_douban_subject_even_when_tmdb_id_is_short(self):
        show = {
            "id": 12345,  # 短 TMDB ID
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

    def test_fetch_api_distinguishes_404_from_transient_timeout(self):
        not_found_session = FakeSession([FakeResponse(404)])
        data, outcome = sync.fetch_api_with_status("36123456", session=not_found_session, max_retries=0)
        self.assertIsNone(data)
        self.assertEqual(outcome, "not_found")

        timeout_session = FakeSession([TimeoutError("slow"), TimeoutError("slow")])
        with patch.object(sync.time, "sleep", lambda _s: None):
            data, outcome = sync.fetch_api_with_status("36123456", session=timeout_session, max_retries=1)
        self.assertIsNone(data)
        self.assertEqual(outcome, "transient")
        self.assertEqual(timeout_session.calls, 2)

    def test_apply_api_update_corrects_total_episodes_calibrates_in_production_and_protects_future(self):
        # 仅返回总集数时也要纠正错误总集数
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

        # new_status == old_status 时仍校准 in_production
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

        # 首播日期在未来时不误判完结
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

    def test_sync_latest_from_complete_updates_status_episodes_and_total_items(self):
        with tempfile.TemporaryDirectory() as tmp:
            latest_path = Path(tmp) / "tv_cn_latest.json"
            latest_path.write_text(
                json.dumps(
                    {
                        "metadata": {"total_items": 1},
                        "shows": [
                            {
                                "id": 12345,
                                "name": "国产测试剧",
                                "status": "更新至11集",
                                "episodes_info": "更新至11集",
                                "in_production": True,
                                "number_of_episodes": 11,
                                "seasons": [{"episode_count": 11}],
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
                    "name": "国产测试剧",
                    "status": "更新至13集",
                    "episodes_info": "更新至13集",
                    "in_production": True,
                    "number_of_episodes": 24,
                    "seasons": [{"episode_count": 24}],
                }
            ]
            updated = sync.sync_latest_from_complete(complete_shows, latest_path, dry_run=False)
            self.assertEqual(updated, 1)
            latest_data = json.loads(latest_path.read_text(encoding="utf-8"))
            self.assertEqual(latest_data["metadata"]["total_items"], 1)
            self.assertEqual(latest_data["shows"][0]["episodes_info"], "更新至13集")
            self.assertEqual(latest_data["shows"][0]["number_of_episodes"], 24)
            self.assertEqual(latest_data["shows"][0]["seasons"][0]["episode_count"], 24)


if __name__ == "__main__":
    unittest.main()
