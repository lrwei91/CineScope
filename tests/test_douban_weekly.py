"""隔离的周更演练。仅合成电影和模拟上下游，不连接浏览器、Git 远端或线上接口。"""

import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

AUTOMATION = Path(__file__).resolve().parents[1] / "scripts/automation"
sys.path.insert(0, str(AUTOMATION))
import ci_summary  # noqa: E402
import douban_cache_refresh as refresh  # noqa: E402
import douban_schedule as schedule  # noqa: E402
import douban_weekly as weekly  # noqa: E402
import run_update as runner  # noqa: E402


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def subject(root, sid):
    return root / ".cache/douban/subjects/movie" / f"{sid}.json"


def cache(sid, days=0):
    fetched = datetime.now(timezone.utc) - timedelta(days=days)
    return {"subject_id": sid, "fetched_at": fetched.isoformat(), "payload": {"id": sid, "title": "电影"}}


def catalog(root, ids):
    movies = [
        {"id": i, "douban_link_google": f"https://movie.douban.com/subject/{sid}/",
         "douban_link_verified": True, "douban_rating": 7}
        for i, sid in enumerate(ids, start=1)
    ]
    for name in ("complete", "latest"):
        write(root / f"json/movie_cn_{name}.json", {"movies": movies, "metadata": {"total_items": len(movies)}})


def baseline(stage):
    shutil.copytree(runner.PROJECT_ROOT / "json", stage / "json")


class WeeklyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.project = self.root / "project"
        self.staging = self.root / "staging"
        self.checkpoint = weekly.checkpoint_path(self.project)
        self.lock = self.checkpoint.with_name("update.lock")
        self.attempts, self.downstream = [], []
        self.invalid, self.absent = set(), set()
        self.run_command = runner.run_command
        self.environment = {
            "PATH": os.environ["PATH"], "CINESCOPE_STAGING_BASE_DIR": str(self.staging),
            "DOUBAN_MATCH_BUDGET": "0", "PYTHONDONTWRITEBYTECODE": "1",
        }
        for patcher in (
            patch.dict(os.environ, self.environment, clear=True),
            patch.object(runner, "PROJECT_ROOT", self.project),
            patch.object(runner, "LOCK_PATH", self.lock),
            patch.object(runner, "copy_tracked_json_baseline", baseline),
            patch.object(runner, "run_command", side_effect=self.command),
            patch.object(runner, "publish", side_effect=AssertionError("禁止真实发布")),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        catalog(self.project, ["1", "2", "3"])

    def command(self, args, *, env, timeout):
        stage = Path(env["CINESCOPE_OUTPUT_ROOT"])
        if "--segment" in args:
            ids = args[args.index("--segment") + 1:]
            self.assertLessEqual(len(ids), int(env.get("DOUBAN_CACHE_CHUNK_SIZE", "10")))
            self.assertGreater(timeout, 0)
            self.attempts.extend(ids)
            for sid in ids:
                if sid not in self.absent:
                    write(subject(stage, sid), cache("999" if sid in self.invalid else sid))
            write(stage / "douban-segment.json", {"ids": ids, "not_found": list(self.absent.intersection(ids))})
        else:
            self.downstream.append(Path(args[1]).name)
            if "--dry-run" in args:
                with patch.dict(os.environ, env), patch.object(refresh, "probe_missing_ids") as probe, \
                        patch.object(refresh, "run_scraper") as scraper:
                    self.assertEqual(refresh.main(["--dry-run"]), 0)
                    probe.assert_not_called()
                    scraper.assert_not_called()
            if "scripts/generate_douban_catalog.mjs" in args:
                self.assertEqual(env["CATEGORY_IDS"], "movie_cn")
                write(stage / "json/build_report.json", {"test": True})

    def invoke(self, *args):
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = runner.main(["--task", "douban-cache", *args])
        result = json.loads(out.getvalue().splitlines()[-1])
        self.assertEqual(code, {"partial": 3, "failed": 1, "success": 0}[result["status"]])
        if result["status"] != "success":
            self.assertFalse(result["published"])
            self.assertEqual(result["changed_files"], [])
        return result

    def scheduled(self, mode, hour, expected=0):
        def call(root, selected, env):
            self.assertEqual(root, self.project)
            self.assertIn(selected, ("seed", "resume"))
            result = self.invoke("--cache-only", *(["--resume-cache"] if selected == "resume" else []))
            return {"partial": 3, "failed": 1, "success": 0}[result["status"]], result

        out = io.StringIO()
        with patch.object(schedule, "invoke", side_effect=call), patch.object(schedule, "quiet_window", return_value=False), \
                patch.object(schedule.time, "time", return_value=hour * 3600), redirect_stdout(out):
            self.assertEqual(schedule.run(self.project, mode, self.environment), expected)
        self.assertEqual(bool(out.getvalue().strip()), bool(expected))
        path = self.checkpoint.with_name("douban-schedule.json")
        return read(path) if path.exists() else {}

    def test_887_cache_only_resume_until_ready_then_weekly_consumes_without_fetch(self):
        ids = [str(i) for i in range(1, 888)]
        catalog(self.project, [*ids, "888", "3"])
        write(subject(self.project, "888"), cache("888"))
        self.assertEqual(self.scheduled("resume", 0), {})
        self.absent.add("2")
        for i in range(9):
            state = self.scheduled("seed" if not i else "resume", i + 1)
            self.assertEqual(state["status"], "partial" if i < 8 else "ready")
            self.assertEqual(state["remaining"], max(0, 887 - 100 * (i + 1)))
            self.assertEqual(self.attempts, ids[:100 * (i + 1)])
        self.assertEqual(self.scheduled("resume", 20), state)
        self.assertEqual(self.invoke("--cache-only", "--resume-cache")["metrics"]["stop"], "idle")
        self.assertEqual(self.downstream, [])
        self.assertFalse(subject(self.project, "1").exists())
        self.assertTrue(read(self.project / "json/movie_cn_latest.json")["movies"][1]["douban_link_verified"])
        self.assertEqual(self.invoke()["status"], "success")
        self.assertEqual(self.attempts, ids)
        self.assertFalse(self.checkpoint.exists())
        self.assertEqual(self.scheduled("resume", 21), state)
        self.assertEqual(self.downstream, ["generate_douban_catalog.mjs", "validate-data.mjs"])

    def test_schedule_requires_fresh_proof_and_rejects_zero_progress_and_timeout(self):
        os.environ["DOUBAN_CACHE_LIMIT"] = "1"
        result = self.invoke("--cache-only")
        old = {"cached": {}, "not_found": {}}

        def check(payload, previous=old):
            return schedule.classify(3, payload, "weekly", self.checkpoint, previous)

        self.assertEqual(check(result), "partial")
        current = read(self.checkpoint)
        self.assertEqual(check(result, current), "checkpoint")
        self.assertEqual(check({**result, "published": True}), "receipt")
        for fields in ({"resolved": 0}, {"remaining": 0}, {"attempted": 2}, {"stop": "timeout"},
                       {"stop": "worker"}, {"stop": "blocked"}, {"stop": "invalid"}):
            self.assertNotEqual(check({**result, "metrics": {**result["metrics"], **fields}}), "partial")
        current["cached"]["1"]["payload"]["id"] = "2"
        write(self.checkpoint, current)
        self.assertEqual(check(result), "checkpoint")
        self.checkpoint.unlink()
        self.assertEqual(check(result), "checkpoint")

    def test_backoff_stops_after_one_retry_and_access_block_stops_immediately(self):
        self.invalid.update(["1", "2", "3"])
        state = self.scheduled("seed", 1, 1)
        self.assertEqual(state["status"], "invalid")
        self.assertEqual(self.scheduled("resume", 4), state)
        self.assertEqual(self.scheduled("resume", 8, 1)["attempts"], 2)
        self.scheduled("resume", 22)
        self.assertEqual(len(self.attempts), 6)
        with patch.object(runner, "run_command", side_effect=weekly.AccessBlocked("受限")) as worker:
            self.assertEqual(self.scheduled("seed", 24, 1)["status"], "blocked")
            self.scheduled("resume", 40)
            worker.assert_called_once()
        with patch.object(runner, "run_command", side_effect=TimeoutError()) as worker:
            self.assertEqual(self.scheduled("seed", 41, 1)["status"], "timeout")
            self.scheduled("resume", 42)
            worker.assert_called_once()

    def test_resume_checks_lock_corruption_and_invocation_boundaries(self):
        for extra in (["--publish", "--cache-only"], ["--resume-cache"], ["--dry-run", "--cache-only"]):
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                runner.parse_arguments(["--task", "douban-cache", *extra])
        with patch.object(schedule.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "{}")) as proc:
            for mode in ("seed", "resume", "weekly"):
                schedule.invoke(self.project, mode, {})
                args, kwargs = proc.call_args
                self.assertEqual("--publish" in args[0], mode == "weekly")
                self.assertEqual("--cache-only" in args[0], mode != "weekly")
                self.assertEqual("--resume-cache" in args[0], mode == "resume")
                self.assertEqual(kwargs["env"]["DOUBAN_MATCH_BUDGET"], "0")
        os.environ["DOUBAN_CACHE_LIMIT"] = "1"
        self.scheduled("seed", 1)
        with runner.UpdateLock():
            self.assertEqual(self.scheduled("resume", 2, 1)["status"], "lock")
        write(self.checkpoint, {"version": 1})
        self.assertEqual(self.scheduled("resume", 10, 1)["status"], "checkpoint")
        self.scheduled("resume", 20)
        self.assertEqual(self.attempts, ["1"])

    def test_unreadable_update_lock_is_not_stolen_and_missing_progress_is_reported(self):
        os.environ["DOUBAN_CACHE_LIMIT"] = "1"
        self.scheduled("seed", 1)
        self.lock.write_text("")
        self.assertEqual(self.scheduled("resume", 2, 1)["status"], "lock")
        self.assertTrue(self.lock.exists())
        self.lock.unlink()
        self.scheduled("resume", 10)
        self.checkpoint.unlink()
        self.assertEqual(self.scheduled("resume", 12, 1)["status"], "checkpoint")
        self.scheduled("resume", 24)
        self.assertEqual(self.attempts, ["1", "2"])

    def test_redirect_or_verification_stops_probe_before_second_request(self):
        for nav in ({"status": 429}, {"final_url": "https://accounts.douban.com/"},
                    {"final_url": "https://movie.douban.com/subject/1/"}):
            visits = []

            def call(action, args, timeout):
                if action == "navigate":
                    visits.append(args["url"])
                    return nav
                return {"value": json.dumps({"title": "安全验证"})}

            with self.assertRaises(weekly.AccessBlocked):
                refresh.probe_missing_ids(["1", "2"], delay=0, caller=call, stop_on_block=True, verbose=False)
            self.assertEqual(len(visits), 1)

    def test_dry_run_does_not_touch_progress_or_run_match_even_with_budget(self):
        os.environ["DOUBAN_MATCH_BUDGET"] = "150"
        write(self.checkpoint, {"unchanged": 1})
        result = self.invoke("--dry-run")
        self.assertEqual(result["status"], "success")
        self.assertEqual(self.downstream, ["douban_cache_refresh.py", "validate-data.mjs"])
        self.assertEqual(read(self.checkpoint), {"unchanged": 1})
        self.assertFalse((self.project / ".cache/douban").exists())
        self.assertFalse(self.lock.exists())

    def test_867_distinct_ids_default_cap_aging_duplicate_and_original_cache(self):
        ids = [str(i) for i in range(1, 868)]
        catalog(self.project, [*ids, "3", "3", "888", "../x"])
        healthy = cache("888")
        write(subject(self.project, "888"), healthy)
        for round_index in range(9):
            result = self.invoke()
            expected = min(867, (round_index + 1) * 100)
            self.assertEqual(self.attempts, ids[:expected])
            self.assertEqual(result["metrics"]["remaining"], 867 - expected)
            self.assertEqual(result["metrics"]["attempted"], 100 if round_index < 8 else 67)
            if round_index < 8:
                self.assertEqual(result["status"], "partial")
                self.assertFalse(subject(self.project, "1").exists())
                self.assertEqual(self.downstream, [])
                if round_index == 0:
                    # 跨过 Python 缓存的 7 天有效期，不重复抓第一批，也不伪造新时间戳。
                    state = read(self.checkpoint)
                    state["cached"]["1"] = aged = cache("1", days=60)
                    write(self.checkpoint, state)
        self.assertEqual(result["status"], "success")
        self.assertEqual(self.downstream, ["generate_douban_catalog.mjs", "validate-data.mjs"])
        self.assertEqual(read(subject(self.project, "1")), aged)
        self.assertEqual(read(subject(self.project, "888")), healthy)
        self.assertEqual(len(list(subject(self.project, "1").parent.glob("*.json"))), 868)
        self.assertFalse(self.checkpoint.exists())

    def test_failures_and_404_rotate_and_replay_only_on_complete(self):
        os.environ["DOUBAN_CACHE_LIMIT"] = "2"
        catalog(self.project, ["1", "2", "3", "4", "1"])
        suggest = self.project / ".cache/douban/suggest_matches.json"
        write(suggest, {sid: {"status": "matched", "subject_id": sid} for sid in ("1", "2", "3")})
        old = cache("1", days=15)
        write(subject(self.project, "1"), old)
        self.invalid.add("1")
        self.absent.add("2")
        self.assertEqual(self.invoke()["status"], "partial")
        self.assertEqual(read(subject(self.project, "1")), old)
        self.assertIn("2", read(suggest))
        self.assertTrue(read(self.project / "json/movie_cn_latest.json")["movies"][1]["douban_link_verified"])
        self.assertEqual(self.invoke()["status"], "partial")
        self.assertEqual(self.attempts, ["1", "2", "3", "4"])
        self.assertEqual(self.invoke()["status"], "failed")
        self.assertEqual(read(subject(self.project, "1")), old)
        self.assertEqual(self.downstream, [])
        self.invalid.clear()
        self.assertEqual(self.invoke()["status"], "success")
        self.assertEqual(self.attempts, ["1", "2", "3", "4", "1", "1"])
        self.assertEqual(set(read(suggest)), {"1", "3"})
        for name in ("complete", "latest"):
            data = read(self.project / f"json/movie_cn_{name}.json")
            self.assertEqual(len(data["movies"]), 5)
            self.assertFalse(data["movies"][1]["douban_link_verified"])
            self.assertIsNone(data["movies"][1]["douban_rating"])

    def test_bad_checkpoint_payload_requeued_and_changed_baseline_respected(self):
        os.environ["DOUBAN_CACHE_LIMIT"] = "2"
        self.absent.add("2")
        self.invoke()
        state = read(self.checkpoint)
        state["cached"]["1"]["payload"]["title"] = ""
        state["pending"].extend(["3", "3"])
        write(self.checkpoint, state)
        catalog(self.project, ["1", "2", "4"])
        new = cache("2")
        write(subject(self.project, "2"), new)
        self.assertEqual(self.invoke()["status"], "success")
        self.assertEqual(self.attempts, ["1", "2", "1", "4"])
        self.assertEqual(read(subject(self.project, "2")), new)
        self.assertTrue(read(self.project / "json/movie_cn_complete.json")["movies"][1]["douban_link_verified"])

    def test_corrupt_progress_and_symlink_fail_closed(self):
        write(self.checkpoint, {"version": 1, "pending": ["../x"], "cached": {}, "not_found": {}})
        self.assertEqual(self.invoke()["status"], "failed")
        self.checkpoint.unlink()
        other = self.root / "other"
        self.checkpoint.symlink_to(other)
        self.assertEqual(self.invoke()["status"], "failed")
        self.assertFalse(other.exists())
        self.assertEqual(self.attempts, [])

    def test_invalid_arguments_and_concurrent_lock(self):
        for key in ("DOUBAN_CACHE_LIMIT", "DOUBAN_CACHE_CHUNK_SIZE", "DOUBAN_CACHE_BUDGET_SECONDS"):
            for bad in ("", "0", "-1", "1.5", "NaN", "９"):
                with self.subTest(key=key, value=bad), patch.dict(os.environ, {key: bad}):
                    self.assertEqual(self.invoke()["status"], "failed")
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            refresh.main(["--limit", "0"])
        with runner.UpdateLock(self.lock):
            self.assertEqual(self.invoke()["status"], "failed")
            self.assertTrue(self.lock.exists())
        self.assertFalse(self.checkpoint.exists())
        self.assertEqual(self.attempts, [])

    def test_timeout_saves_successes_and_advances_head_even_if_only_one_chunk(self):
        def timeout(args, *, env, **kwargs):
            write(subject(Path(env["CINESCOPE_OUTPUT_ROOT"]), "3"), cache("3"))
            raise subprocess.TimeoutExpired("synthetic", 1)

        with patch.object(runner, "run_command", side_effect=timeout):
            result = self.invoke()
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["metrics"]["remaining"], 2)
        self.assertEqual(read(self.checkpoint)["pending"], ["2", "1"])
        self.assertEqual(self.invoke()["status"], "success")
        self.assertEqual(self.attempts, ["2", "1"])

    @unittest.skipUnless(os.name == "posix", "requires POSIX process groups")
    def test_real_worker_deadline_and_retry_with_fake_browser_only(self):
        # 隔离项目只含真实分段脚本与合成客户端。没有浏览器加载器、登录态或业务数据。
        scripts = self.project / "scripts/automation"
        scripts.mkdir(parents=True)
        for name in ("douban_cache_refresh", "douban_probe_404", "douban_common",
                     "douban_browser_scraper", "douban_weekly"):
            shutil.copyfile(AUTOMATION / f"{name}.py", scripts / f"{name}.py")
        (scripts / "browser_skill_loader.py").write_text("""
import json, os, signal, sys, time
BrowserSkillUnavailable = RuntimeError
def load_browser_skill_module():
    time.sleep = lambda seconds: None
    return sys.modules[__name__]
class BrowserSkillClient:
    @staticmethod
    def doctor(timeout): return []
    def start(self): pass
    def stop(self): return {}
    def command(self, action, args, timeout):
        if action == "navigate":
            self.url = args["url"]
            if "HANG" in os.environ: signal.pause()
            return {"final_url": self.url}
        sid = self.url.split("/")[-2]
        page = {"url": self.url, "title": "404" if sid == "2" else "电影"}
        if "hasLd" in args["code"] and sid == "3":
            return {"ok": False, "error": "unknown"}
        page["ld"] = {"url": self.url, "@type": "Movie", "name": "电影"}
        return {"value": json.dumps(page)}
""", encoding="utf-8")

        def run_worker(args, **kwargs):
            if "scripts/automation/douban_cache_refresh.py" in args:
                with tempfile.TemporaryFile(mode="w+") as messages, redirect_stderr(messages):
                    return self.run_command(args, **kwargs)
            return self.command(args, **kwargs)

        with patch.object(runner, "run_command", side_effect=run_worker):
            with patch.dict(os.environ, {"HANG": "1", "DOUBAN_CACHE_BUDGET_SECONDS": "1"}):
                result = self.invoke()
            self.assertEqual(result["status"], "partial")
            self.assertTrue(ci_summary._is_valid_runner_v1(result))
            summary = ci_summary.render_summary(publish_outcome="failure", tmdb_available="",
                                                runner_result=result, build_report=None)
            self.assertIn("部分进度", summary)
            self.assertFalse(ci_summary._is_valid_runner_v1({**result, "published": True}))
            self.assertEqual(read(self.checkpoint)["pending"], ["2", "3", "1"])
            self.assertEqual(self.downstream, [])
            self.assertEqual(self.invoke()["status"], "success")
        self.assertEqual(read(subject(self.project, "3"))["payload"]["id"], "3")
        self.assertFalse(subject(self.project, "2").exists())
        self.assertIsNone(read(self.project / "json/movie_cn_latest.json")["movies"][1]["douban_rating"])

    @unittest.skipUnless(hasattr(signal, "SIGKILL"), "requires SIGKILL")
    def test_sigkill_loses_only_inflight_segment_and_recovers_stale_lock(self):
        os.environ["DOUBAN_CACHE_CHUNK_SIZE"] = "1"
        driver = """
from test_douban_weekly import *
runner.PROJECT_ROOT = Path(sys.argv[1])
runner.LOCK_PATH = weekly.checkpoint_path(runner.PROJECT_ROOT).with_name('update.lock')
runner.copy_tracked_json_baseline = baseline
def fake(args, *, env, **kwargs):
    ids = args[args.index('--segment')+1:]
    stage = Path(env['CINESCOPE_OUTPUT_ROOT'])
    if ids == ['2']:
        os.kill(os.getpid(), signal.SIGKILL)
    write(subject(stage, ids[0]), cache(ids[0]))
    write(stage / 'douban-segment.json', {'ids': ids, 'not_found': []})
runner.run_command = fake
sys.exit(runner.main(['--task','douban-cache']))
"""
        child = subprocess.run([sys.executable, "-B", "-c", driver, str(self.project)],
                               cwd=Path(__file__).parent, capture_output=True, timeout=10)
        self.assertEqual(child.returncode, -signal.SIGKILL, child.stderr)
        self.assertTrue(self.lock.exists())
        self.assertEqual(read(self.checkpoint)["pending"], ["3", "2"])
        self.assertFalse(subject(self.project, "1").exists())
        self.assertEqual(self.invoke()["status"], "success")
        self.assertEqual(self.attempts, ["3", "2"])
        self.assertFalse(self.lock.exists())
        self.assertFalse(self.checkpoint.exists())

    def test_validation_failure_then_resume_no_refetch_and_simulated_publish(self):
        os.environ["DOUBAN_MATCH_BUDGET"] = "2"

        def fail_validation(args, **kwargs):
            if "scripts/validate-data.mjs" in args:
                raise RuntimeError("合成校验失败")
            self.command(args, **kwargs)

        with patch.object(runner, "run_command", side_effect=fail_validation):
            self.assertEqual(self.invoke()["status"], "failed")
        self.assertFalse(subject(self.project, "1").exists())
        self.assertFalse((self.project / "json/build_report.json").exists())
        self.assertEqual(read(self.checkpoint)["pending"], [])
        self.downstream.clear()
        # 用内存参数和完全替换的 Git 边界验证成功分支，不执行任何发布命令。
        args = runner.parse_arguments(["--task", "douban-cache"])
        args.publish = True
        with patch.object(runner, "parse_arguments", return_value=args), \
                patch.object(runner, "ensure_publish_branch_ready", return_value="stub"), \
                patch.object(runner, "reconcile_remote_before_promote") as reconcile, \
                patch.object(runner, "ensure_clean_for_publish"), patch.object(runner, "publish", return_value=True) as publish:
            result = self.invoke()
        self.assertTrue(result["published"])
        self.assertEqual(self.attempts, ["1", "2", "3"])
        self.assertEqual(self.downstream, ["douban_suggest_match.py", "generate_douban_catalog.mjs", "validate-data.mjs"])
        reconcile.assert_called_once()
        publish.assert_called_once_with("douban-cache", ["json/build_report.json"])
        self.assertFalse(self.checkpoint.exists())


if __name__ == "__main__":
    unittest.main()
