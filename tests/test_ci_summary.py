import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

AUTOMATION_DIR = Path(__file__).resolve().parents[1] / "scripts" / "automation"
if str(AUTOMATION_DIR) not in sys.path:
    sys.path.insert(0, str(AUTOMATION_DIR))

import ci_summary  # noqa: E402


class CiSummaryTests(unittest.TestCase):
    def test_renders_success_summary_with_quality_fallback_and_stale_maoyan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "json").mkdir()
            log_file = root / "runner.log"
            log_file.write_text(
                "some progress line\n"
                + json.dumps(
                    {
                        "schema_version": 1,
                        "task": "full",
                        "status": "success",
                        "dry_run": False,
                        "changed_files": ["json/tv_cn_complete.json", "json/build_report.json"],
                        "published": True,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "json" / "build_report.json").write_text(
                json.dumps(
                    {
                        "schema_version": 2,
                        "douban_search_cache": None,
                        "douban_subject_cache": {"hits": 120, "misses": 5},
                        "categories": [
                            {
                                "id": "tv_cn",
                                "quality": {"total_items": 1056, "missing_rate": {"rating": 0.12}},
                                "fallback_summary": {
                                    "total": 2,
                                    "byStatus": {"403": 2},
                                    "sampleIdsByStatus": {"403": ["111", "222"]},
                                },
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (root / "json" / "maoyan_box_office.json").write_text(
                json.dumps(
                    {
                        "metadata": {
                            "status": "stale_upstream",
                            "last_updated": "2026-12-23T00:00:00Z",
                        },
                        "movies": [{"movie_name": "测试"}],
                    }
                ),
                encoding="utf-8",
            )

            out_buf, err_buf = io.StringIO(), io.StringIO()
            with redirect_stdout(out_buf), redirect_stderr(err_buf):
                rc = ci_summary.main(
                    [
                        "--log",
                        str(log_file),
                        "--project-root",
                        str(root),
                        "--outcome",
                        "success",
                        "--tmdb-available",
                        "true",
                    ]
                )
            self.assertEqual(rc, 0)
            output = out_buf.getvalue()
            self.assertIn("发布成功", output)
            self.assertIn("`tv_cn`: 1056 items, rating missing: 12%", output)
            self.assertIn("fallback 403:2, 403 samples: 2", output)
            self.assertIn("`maoyan_box_office`: `stale_upstream`", output)
            self.assertIn("hits=120, misses=5", output)

    def test_handles_failed_outcome_and_missing_or_corrupt_files_gracefully(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 1) 失败 outcome 不引用旧报告
            out_buf = io.StringIO()
            with redirect_stdout(out_buf), redirect_stderr(io.StringIO()):
                rc = ci_summary.main(["--log", str(root / "missing.log"), "--project-root", str(root), "--outcome", "failure"])
            self.assertEqual(rc, 0)
            self.assertIn("本轮失败或未执行", out_buf.getvalue())

            # 2) 损坏日志不崩 CI
            bad_log = root / "bad.log"
            bad_log.write_text("{not-json\n", encoding="utf-8")
            out_buf, err_buf = io.StringIO(), io.StringIO()
            with redirect_stdout(out_buf), redirect_stderr(err_buf):
                rc = ci_summary.main(["--log", str(bad_log), "--project-root", str(root), "--outcome", "success"])
            self.assertEqual(rc, 0)
            self.assertIn("不符合 JSON v1 契约", out_buf.getvalue())
            self.assertTrue(err_buf.getvalue().strip())

            # 3) 无内容变更
            noop_log = root / "noop.log"
            noop_log.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "task": "full",
                        "status": "success",
                        "dry_run": False,
                        "changed_files": [],
                        "published": False,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            out_buf = io.StringIO()
            with redirect_stdout(out_buf), redirect_stderr(io.StringIO()):
                rc = ci_summary.main(["--log", str(noop_log), "--project-root", str(root), "--outcome", "success"])
            self.assertEqual(rc, 0)
            self.assertIn("无内容变更", out_buf.getvalue())

    def test_rejects_invalid_v1_schema_or_corrupt_report_safely(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "json").mkdir()
            log_file = root / "ok.log"
            log_file.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "task": "full",
                        "status": "success",
                        "dry_run": False,
                        "changed_files": ["json/build_report.json"],
                        "published": True,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "json" / "build_report.json").write_text('{"schema_version": 1, "categories": []}', encoding="utf-8")
            out_buf = io.StringIO()
            with redirect_stdout(out_buf), redirect_stderr(io.StringIO()):
                rc = ci_summary.main(["--log", str(log_file), "--project-root", str(root), "--outcome", "success"])
            self.assertEqual(rc, 0)
            self.assertIn("格式异常", out_buf.getvalue())

            # schema_version != 1 拒绝
            wrong_v = root / "wrong_v.log"
            wrong_v.write_text(json.dumps({"schema_version": 2, "task": "full"}) + "\n", encoding="utf-8")
            with redirect_stderr(io.StringIO()):
                self.assertIsNone(ci_summary.parse_runner_last_line(wrong_v))


if __name__ == "__main__":
    unittest.main()
