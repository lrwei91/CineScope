import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch


AUTOMATION_DIR = Path(__file__).resolve().parents[1] / "scripts" / "automation"
os.sys.path.insert(0, str(AUTOMATION_DIR))

import run_update  # noqa: E402
from run_update import (  # noqa: E402
    FETCH_TIMEOUT_SECONDS,
    PROJECT_ROOT,
    UpdateLock,
    _diagnose_fetch_failure,
    collect_changed_files,
    ensure_clean_for_publish,
    ensure_publish_branch_ready,
    execute_task,
    fetch_origin_with_retry,
    persist_staged_douban_cache,
    promote,
    publish,
    publish_allows_unrelated_worktree_changes,
    reconcile_remote_before_promote,
    resolve_staging_base_dir,
)
from trailer_report import diff_trailers, snapshot  # noqa: E402
from tv_status_sync import (  # noqa: E402
    format_updated_line,
    is_finished,
)  # type: ignore[reportMissingImports]


def _completed(stdout: str = "", stderr: str = "", returncode: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class UpdateLockAndPublishGuardTests(unittest.TestCase):
    def setUp(self):
        fetch = patch("run_update.fetch_origin_with_retry", return_value=True)
        self.fetch = fetch.start()
        self.addCleanup(fetch.stop)

    @patch("run_update._diagnose_fetch_failure", return_value="stub")
    @patch("run_update.subprocess.run")
    def test_fetch_failure_stops_before_worktree_or_merge(self, run, _diagnosis):
        self.fetch.return_value = False
        with self.assertRaisesRegex(RuntimeError, "fetch"):
            ensure_publish_branch_ready()
        run.assert_not_called()

    @patch("run_update._diagnose_fetch_failure", return_value="stub")
    def test_fetch_failure_message_carries_diagnosis(self, _diagnosis):
        self.fetch.return_value = False
        with self.assertRaisesRegex(RuntimeError, "诊断：stub"):
            ensure_publish_branch_ready()

    def test_rejects_second_live_lock_and_releases_on_exception(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            lock_path = Path(temporary_dir) / "update.lock"
            with self.assertRaises(RuntimeError):
                with UpdateLock(lock_path):
                    with self.assertRaises(RuntimeError):
                        with UpdateLock(lock_path):
                            pass
                    raise RuntimeError("boom")
            self.assertFalse(lock_path.exists())

    def test_staging_base_dir_is_outside_repo_and_rejects_in_repo_override(self):
        default_base = resolve_staging_base_dir()
        self.assertFalse(default_base.is_relative_to(PROJECT_ROOT.resolve()))
        with patch.dict(os.environ, {"CINESCOPE_STAGING_BASE_DIR": str(PROJECT_ROOT / ".cache" / "staging")}):
            with self.assertRaises(ValueError):
                resolve_staging_base_dir()

    def test_publish_collection_ignores_non_whitelisted_paths_and_cache(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            (root / "json").mkdir()
            (root / "scripts").mkdir()
            (root / ".cache" / "douban").mkdir(parents=True)
            (root / "json" / "__automation_test__.json").write_text("{}", encoding="utf-8")
            (root / "scripts" / "not-public.txt").write_text("no", encoding="utf-8")
            (root / ".cache" / "douban" / "suggest_matches.json").write_text("{}", encoding="utf-8")
            self.assertEqual(collect_changed_files(root), ["json/__automation_test__.json"])

    @patch("run_update.subprocess.run")
    def test_publish_clean_check_only_scopes_changed_files(self, run):
        run.return_value = _completed(stdout="")
        ensure_clean_for_publish(["json/changed.json"])
        self.assertEqual(
            run.call_args_list[0].args[0],
            ["git", "status", "--porcelain", "--", "json/changed.json"],
        )

    @patch("run_update.subprocess.run")
    def test_publish_rejects_dirty_output_paths(self, run):
        run.return_value = _completed(stdout=" M json/data.json\n")
        with self.assertRaisesRegex(RuntimeError, "output paths"):
            ensure_clean_for_publish(["json/data.json"])

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_publish_branch_fast_forwards_when_remote_is_ahead(self, run, _in_progress):
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(stdout=""),
            _completed(returncode=1),
            _completed(returncode=0),
            _completed(returncode=0),
            _completed(stdout="abc123\n"),
        ]

        head = ensure_publish_branch_ready()

        self.assertEqual(head, "abc123")
        self.assertEqual(
            run.call_args_list[5].args[0],
            ["git", "merge", "--ff-only", "origin/main"],
        )

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_publish_branch_rejects_non_main_and_prestaged_index(self, run, _in_progress):
        run.side_effect = [_completed(stdout="review/t5\n")]
        with self.assertRaisesRegex(RuntimeError, "main branch"):
            ensure_publish_branch_ready()

        run.reset_mock()
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout="scripts/local.py\n"),
        ]
        with self.assertRaisesRegex(RuntimeError, "pre-staged index"):
            ensure_publish_branch_ready()

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_publish_branch_rejects_dirty_worktree_for_non_output_scoped_tasks(self, run, _in_progress):
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(stdout=" M scripts/local.py\n"),
        ]

        with self.assertRaisesRegex(RuntimeError, "clean worktree"):
            ensure_publish_branch_ready()

        self.assertEqual(len(run.call_args_list), 3)

    def test_only_output_scoped_tasks_allow_unrelated_worktree_changes(self):
        self.assertTrue(publish_allows_unrelated_worktree_changes("tv-status"))
        self.assertTrue(publish_allows_unrelated_worktree_changes("douban-cache"))
        self.assertTrue(publish_allows_unrelated_worktree_changes("douban-match"))
        self.assertTrue(publish_allows_unrelated_worktree_changes("trailers"))
        self.assertFalse(publish_allows_unrelated_worktree_changes("full"))

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_publish_branch_allows_unrelated_worktree_changes_for_output_scoped_tasks(self, run, _in_progress):
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(stdout=""),
            _completed(returncode=0),
            _completed(returncode=0),
            _completed(stdout="deadbeef\n"),
        ]

        head = ensure_publish_branch_ready(allow_unrelated_worktree_changes=True)
        self.assertEqual(head, "deadbeef")
        self.assertEqual(
            run.call_args_list[2].args[0],
            ["git", "status", "--porcelain", "--untracked-files=no", "--", "json", "posters"],
        )

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_publish_branch_rejects_local_ahead_and_diverged_unpushed_commits(self, run, _in_progress):
        # local_ahead: 绝不顺带把本地未推送的无关提交推到远端
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(stdout=""),
            _completed(returncode=0),
            _completed(returncode=1),
        ]
        with self.assertRaisesRegex(RuntimeError, "unexpected unpushed commits"):
            ensure_publish_branch_ready()

        # diverged: 绝不自动 merge 夹带本地提交
        run.reset_mock()
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(stdout=""),
            _completed(returncode=1),
            _completed(returncode=1),
        ]
        with self.assertRaisesRegex(RuntimeError, "diverged"):
            ensure_publish_branch_ready()

    @patch("run_update._merge_in_progress", return_value=True)
    @patch("run_update.subprocess.run")
    def test_publish_branch_never_runs_during_existing_merge(self, run, _in_progress):
        with self.assertRaisesRegex(RuntimeError, "merge is already in progress"):
            ensure_publish_branch_ready()
        run.assert_not_called()

    def test_fetch_uses_shared_policy_with_repo_timeout(self):
        calls = []

        class FakeHelpers:
            @staticmethod
            def safe_fetch(repo, *, timeout=None):
                calls.append((repo, timeout))
                return True

        with patch("run_update.load_shared_git_helpers", return_value=FakeHelpers):
            self.assertTrue(fetch_origin_with_retry())

        self.assertEqual(calls, [(PROJECT_ROOT, FETCH_TIMEOUT_SECONDS)])

    @patch("run_update.load_shared_git_helpers", return_value=None)
    @patch("run_update.time.sleep")
    @patch("run_update.subprocess.run")
    def test_fetch_fallback_retries_after_timeout(self, run, sleep, _load):
        run.side_effect = [
            subprocess.TimeoutExpired(cmd=["git", "fetch"], timeout=60),
            _completed(returncode=0),
        ]

        self.assertTrue(fetch_origin_with_retry())

        self.assertEqual(run.call_count, 2)
        sleep.assert_called_once()

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_reconcile_fast_forwards_when_remote_advanced_on_disjoint_files(self, run, _in_progress):
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(returncode=1),
            _completed(returncode=0),
            _completed(stdout="README.md\n"),
            _completed(returncode=0),
        ]

        reconcile_remote_before_promote(["json/tv_cn_complete.json"])

        self.assertEqual(
            run.call_args_list[-1].args[0],
            ["git", "merge", "--ff-only", "origin/main"],
        )

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_reconcile_refuses_to_overwrite_overlapping_remote_advance(self, run, _in_progress):
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(returncode=1),
            _completed(returncode=0),
            _completed(stdout="json/tv_cn_complete.json\n"),
        ]

        with self.assertRaisesRegex(RuntimeError, "overlapping output files.*json/tv_cn_complete.json"):
            reconcile_remote_before_promote(["json/tv_cn_complete.json"])

    @patch("run_update._merge_in_progress", return_value=False)
    @patch("run_update.subprocess.run")
    def test_reconcile_is_noop_when_remote_equal_and_rejects_divergence(self, run, _in_progress):
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(returncode=0),
            _completed(returncode=0),
        ]
        reconcile_remote_before_promote(["json/tv_cn_complete.json"])

        run.reset_mock()
        run.side_effect = [
            _completed(stdout="main\n"),
            _completed(stdout=""),
            _completed(returncode=1),
            _completed(returncode=1),
        ]
        with self.assertRaisesRegex(RuntimeError, "diverged"):
            reconcile_remote_before_promote(["json/tv_cn_complete.json"])

    @patch("run_update.push_main_with_retry", return_value=True)
    @patch("run_update.subprocess.run")
    def test_publish_returns_true_when_push_succeeds_and_rejects_non_whitelist(self, run, _push):
        with self.assertRaises(ValueError):
            publish("tv-status", [".cache/douban/suggest_matches.json"])
        run.assert_not_called()

        run.side_effect = [
            _completed(stdout=""),
            _completed(returncode=0),
            _completed(returncode=1),
            _completed(returncode=0),
        ]

        self.assertTrue(publish("tv-status", ["json/tv_cn_complete.json"]))

        self.assertEqual(run.call_args_list[1].args[0], ["git", "add", "--", "json/tv_cn_complete.json"])
        self.assertIs(run.call_args_list[1].kwargs.get("stdout"), os.sys.stderr)
        self.assertEqual(
            run.call_args_list[-1].args[0][:4],
            ["git", "commit", "--only", "-m"],
        )
        self.assertIs(run.call_args_list[-1].kwargs.get("stdout"), os.sys.stderr)

    def test_promote_rejects_internal_symlinks_on_source_and_destination(self):
        with tempfile.TemporaryDirectory() as temporary_dir:
            root = Path(temporary_dir)
            project = root / "project"
            staged = root / "staging"
            (project / "json").mkdir(parents=True)
            (staged / "json").mkdir(parents=True)
            (project / "json" / "movie_cn_complete.json").write_text('{"movies": []}', encoding="utf-8")
            (staged / "json" / "other.json").write_text('{"movies": [{"id": 9}]}', encoding="utf-8")

            # 1) staging 内部文件软链：staging/json/movie_cn_complete.json -> staging/json/other.json
            src_link = staged / "json" / "movie_cn_complete.json"
            src_link.symlink_to(staged / "json" / "other.json")
            with self.assertRaisesRegex(RuntimeError, "symlink"):
                promote(staged, ["json/movie_cn_complete.json"], project_root=project)
            self.assertEqual(
                (project / "json" / "movie_cn_complete.json").read_text(encoding="utf-8"),
                '{"movies": []}',
            )

            # 2) staging 祖先目录软链：staging/json -> staging/real_json
            staged_dir_link = root / "staging_dir_link"
            (staged_dir_link / "real_json").mkdir(parents=True)
            (staged_dir_link / "real_json" / "movie_cn_complete.json").write_text('{"movies": [{"id": 1}]}', encoding="utf-8")
            (staged_dir_link / "json").symlink_to(staged_dir_link / "real_json")
            with self.assertRaisesRegex(RuntimeError, "symlink"):
                promote(staged_dir_link, ["json/movie_cn_complete.json"], project_root=project)

            # 3) 目标侧内部文件软链：project/json/movie_cn_complete.json -> project/json/other_target.json
            src_link.unlink()
            (staged / "json" / "movie_cn_complete.json").write_text('{"movies": [{"id": 2}]}', encoding="utf-8")
            (project / "json" / "other_target.json").write_text('{"movies": [{"id": 0}]}', encoding="utf-8")
            (project / "json" / "movie_cn_complete.json").unlink()
            (project / "json" / "movie_cn_complete.json").symlink_to(project / "json" / "other_target.json")
            with self.assertRaisesRegex(RuntimeError, "symlink"):
                promote(staged, ["json/movie_cn_complete.json"], project_root=project)
            self.assertEqual(
                (project / "json" / "other_target.json").read_text(encoding="utf-8"),
                '{"movies": [{"id": 0}]}',
            )

    @patch("run_update.push_main_with_retry", return_value=True)
    @patch("run_update.subprocess.run")
    def test_publish_redirects_git_add_and_commit_stdout_to_stderr_preserving_stdout_json(self, run, _push):
        def fake_run(cmd, *args, **kwargs):
            if cmd[:2] == ["git", "diff"] and "--name-only" in cmd:
                return _completed(stdout="")
            if cmd[:2] == ["git", "diff"] and "--quiet" in cmd:
                return _completed(returncode=1)
            if cmd[:2] in (["git", "add"], ["git", "commit"]):
                target_stream = kwargs.get("stdout") or os.sys.stdout
                print(f"[fake {cmd[1]}] summary line", file=target_stream)
                return _completed(returncode=0)
            return _completed(returncode=0)

        run.side_effect = fake_run
        out_buf, err_buf = io.StringIO(), io.StringIO()
        with redirect_stdout(out_buf), redirect_stderr(err_buf):
            self.assertTrue(publish("trailers", ["json/movie_cn_complete.json"]))
        self.assertEqual(out_buf.getvalue(), "")
        self.assertIn("[fake commit] summary line", err_buf.getvalue())

    @patch("run_update.push_main_with_retry", return_value=False)
    @patch("run_update.subprocess.run")
    def test_push_failure_preserves_work_when_remote_advanced(self, run, _push):
        run.side_effect = [
            _completed(stdout=""),
            _completed(returncode=0),
            _completed(returncode=1),
            _completed(returncode=0),
            _completed(returncode=0, stdout="1\n"),
        ]

        with self.assertRaisesRegex(RuntimeError, "advanced.*kept"):
            publish("tv-status", ["json/tv_cn_complete.json"])

        commands = [call.args[0][1] for call in run.call_args_list]
        self.assertEqual(commands, ["diff", "add", "diff", "commit", "rev-list"])

    @patch("run_update.push_main_with_retry", return_value=False)
    @patch("run_update.subprocess.run")
    def test_push_failure_keeps_commit_when_remote_unchanged(self, run, _push):
        run.side_effect = [
            _completed(stdout=""),
            _completed(returncode=0),
            _completed(returncode=1),
            _completed(returncode=0),
            _completed(returncode=0, stdout="0\n"),
        ]

        with self.assertRaisesRegex(RuntimeError, "kept"):
            publish("tv-status", ["json/tv_cn_complete.json"])

        self.assertNotIn(
            ["git", "reset", "--mixed", "origin/main"],
            [call.args[0] for call in run.call_args_list],
        )


class ScopedTaskAndContractTests(unittest.TestCase):
    @patch("run_update.run_command")
    def test_tv_only_update_skips_movie_cache_but_still_validates(self, run):
        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            staging.mkdir()
            with patch.dict(os.environ, {"CATEGORY_IDS": "tv_cn"}):
                execute_task("full", staging, dry_run=True, allow_large_drop=False)
        commands = [call.args[0] for call in run.call_args_list]
        self.assertEqual(len(commands), 2)
        self.assertIn("scripts/generate_douban_catalog.mjs", commands[0])
        self.assertIn("scripts/validate-data.mjs", commands[1])

    @patch("run_update.run_command")
    def test_movie_and_unscoped_updates_keep_movie_cache_refresh(self, run):
        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            staging.mkdir()
            for category_ids in ("", "movie_cn,tv_cn"):
                with self.subTest(category_ids=category_ids):
                    run.reset_mock()
                    with patch.dict(os.environ, {"CATEGORY_IDS": category_ids}):
                        execute_task("full", staging, dry_run=True, allow_large_drop=False)
                    self.assertIn("scripts/generate_maoyan_cache.mjs", run.call_args_list[0].args[0])
                    self.assertEqual(run.call_count, 3)

    @patch("run_update.run_command")
    def test_douban_cache_passes_apply_only_when_not_dry_run(self, run):
        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            (staging / "json").mkdir(parents=True)
            movie = {"douban_link_google": "https://movie.douban.com/subject/123/", "douban_link_verified": True}
            for suffix in ("complete", "latest"):
                (staging / f"json/movie_cn_{suffix}.json").write_text(json.dumps({"movies": [movie]}))

            def simulate_segment(args, **kwargs):
                if "--segment" in args:
                    (staging / "douban-segment.json").write_text('{"ids":["123"],"not_found":["123"]}')

            run.side_effect = simulate_segment
            with patch.dict(os.environ, {"DOUBAN_MATCH_BUDGET": "0"}), patch.object(
                run_update, "PROJECT_ROOT", Path(tmp) / "project"
            ):
                execute_task("douban-cache", staging, dry_run=True, allow_large_drop=False)
                self.assertIn("--dry-run", run.call_args_list[0].args[0])
                self.assertNotIn("--apply", run.call_args_list[0].args[0])

                run.reset_mock()
                execute_task("douban-cache", staging, dry_run=False, allow_large_drop=False)
                self.assertIn("--apply", run.call_args_list[0].args[0])
                self.assertNotIn("--dry-run", run.call_args_list[0].args[0])
                self.assertEqual(run.call_args_list[0].kwargs["env"]["CINESCOPE_OUTPUT_ROOT"], str(staging.resolve()))

    @patch("run_update.run_command")
    def test_trailers_task_uses_lightweight_refresh_script(self, run):
        with tempfile.TemporaryDirectory() as tmp:
            staging = Path(tmp) / "staging"
            staging.mkdir()
            execute_task("trailers", staging, dry_run=False, allow_large_drop=False)
        commands = [call.args[0] for call in run.call_args_list]
        self.assertEqual(len(commands), 2)
        self.assertIn("scripts/refresh_trailers.mjs", commands[0])
        self.assertNotIn("scripts/generate_douban_catalog.mjs", commands[0])
        self.assertIn("scripts/validate-data.mjs", commands[1])

    def test_main_emits_last_line_json_v1_on_success_and_failure_without_persisting_cache_on_dry_run_or_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_project = root / "project"
            staging_base = root / "staging-base"
            (fake_project / ".cache" / "douban").mkdir(parents=True)
            (fake_project / "json").mkdir(parents=True)
            formal_cache = fake_project / ".cache" / "douban" / "suggest_matches.json"
            formal_cache.write_text('{"movie_cn:keep": {"status": "matched", "subject_id": "444"}}\n', encoding="utf-8")

            def fake_copy_baseline(staged_root: Path, **_kwargs) -> None:
                (staged_root / "json").mkdir(parents=True, exist_ok=True)
                (staged_root / ".cache" / "douban").mkdir(parents=True, exist_ok=True)
                (staged_root / ".cache" / "douban" / "suggest_matches.json").write_text(
                    '{"movie_cn:new": {"status": "matched", "subject_id": "999"}}\n', encoding="utf-8"
                )

            with patch.dict(os.environ, {"CINESCOPE_STAGING_BASE_DIR": str(staging_base)}), patch.object(
                run_update, "PROJECT_ROOT", fake_project
            ), patch.object(run_update, "LOCK_PATH", fake_project / ".cache" / "automation" / "update.lock"), patch.object(
                run_update, "copy_tracked_json_baseline", side_effect=fake_copy_baseline
            ):
                # 1) --dry-run 成功路径：输出合规末行 JSON v1，且绝不覆盖正式缓存
                out_buf, err_buf = io.StringIO(), io.StringIO()
                with patch.object(run_update, "execute_task", return_value={"new_items": 0}), redirect_stdout(
                    out_buf
                ), redirect_stderr(err_buf):
                    code = run_update.main(["--task", "trailers", "--dry-run"])
                self.assertEqual(code, 0)
                payload = json.loads(out_buf.getvalue().strip().splitlines()[-1])
                self.assertEqual(payload["schema_version"], 1)
                self.assertEqual(payload["task"], "trailers")
                self.assertEqual(payload["status"], "success")
                self.assertEqual(payload["dry_run"], True)
                self.assertEqual(payload["published"], False)
                self.assertIsInstance(payload["changed_files"], list)
                self.assertIn("movie_cn:keep", json.loads(formal_cache.read_text(encoding="utf-8")))

                # 2) validate 失败路径：输出合规末行 JSON v1 (status=failed)，绝不覆盖正式缓存，且释放锁
                out_buf, err_buf = io.StringIO(), io.StringIO()
                with patch.object(run_update, "execute_task", side_effect=RuntimeError("validate failed")), redirect_stdout(
                    out_buf
                ), redirect_stderr(err_buf):
                    code = run_update.main(["--task", "trailers"])
                self.assertEqual(code, 1)
                fail_payload = json.loads(out_buf.getvalue().strip().splitlines()[-1])
                self.assertEqual(fail_payload["schema_version"], 1)
                self.assertEqual(fail_payload["task"], "trailers")
                self.assertEqual(fail_payload["status"], "failed")
                self.assertEqual(fail_payload["dry_run"], False)
                self.assertEqual(fail_payload["published"], False)
                self.assertEqual(fail_payload["changed_files"], [])
                self.assertIn("validate failed", fail_payload["error"])
                self.assertIn("movie_cn:keep", json.loads(formal_cache.read_text(encoding="utf-8")))
                self.assertFalse((fake_project / ".cache" / "automation" / "update.lock").exists())

    def test_two_round_external_staging_prevents_404_revival_and_keeps_cache_out_of_git(self):
        import douban_probe_404 as probe
        import douban_suggest_match as suggest_match

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            staging_round1 = root / "ext-staging-round1"
            staging_round2 = root / "ext-staging-round2"
            (project / "json").mkdir(parents=True)
            (project / ".cache" / "douban" / "subjects" / "movie").mkdir(parents=True)
            (staging_round1 / "json").mkdir(parents=True)
            (staging_round2 / "json").mkdir(parents=True)

            # 正式仓库初始状态：movie_cn 含 333(将确认 404)，本地缓存含 333 + 444(健康)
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
            for fname in ("movie_cn_complete.json", "movie_cn_latest.json"):
                (project / "json" / fname).write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")
                (staging_round1 / "json" / fname).write_text(json.dumps(movie_payload, ensure_ascii=False), encoding="utf-8")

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
                            "rating": 7.5,
                        },
                        "movie_cn:m-444": {
                            "status": "matched",
                            "subject_id": "444",
                            "link": "https://movie.douban.com/subject/444/",
                            "type": "movie",
                            "title": "健康电影",
                            "year": "2026",
                            "rating": 8.2,
                        },
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )

            # 第 1 轮：外置 staging 清理 333，校验通过后 promote JSON 并原子持久化本地 .cache/douban/
            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging_round1)},
            ):
                with patch.object(probe, "probe_missing_ids", return_value=([], ["333"], [])):
                    self.assertEqual(probe.main(["--apply"]), 0)
                # 同步模拟 staging subject 缓存
                staged_subject = staging_round1 / ".cache" / "douban" / "subjects" / "movie" / "444.json"
                staged_subject.parent.mkdir(parents=True, exist_ok=True)
                staged_subject.write_text('{"subject_id":"444","payload":{"id":"444","title":"健康电影"}}\n', encoding="utf-8")

            changed_round1 = collect_changed_files(staging_round1, project_root=project)
            self.assertEqual(sorted(changed_round1), ["json/movie_cn_complete.json", "json/movie_cn_latest.json"])
            self.assertFalse(any(p.startswith(".cache/") for p in changed_round1))

            promote(staging_round1, changed_round1, project_root=project)
            persisted = persist_staged_douban_cache(staging_round1, project_root=project)
            self.assertIn(".cache/douban/suggest_matches.json", persisted)
            self.assertIn(".cache/douban/subjects/movie/444.json", persisted)
            self.assertTrue((project / ".cache" / "douban" / "subjects" / "movie" / "444.json").is_file())

            # 第 2 轮：新建独立外部 staging，继承已清 JSON 与本地缓存，运行补链 --budget 0
            for fname in ("movie_cn_complete.json", "movie_cn_latest.json"):
                (staging_round2 / "json" / fname).write_text(
                    (project / "json" / fname).read_text(encoding="utf-8"), encoding="utf-8"
                )

            class DummyClient:
                def __init__(self, **_kwargs):
                    self.request_count = 0

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return None

            with patch.dict(
                os.environ,
                {"CINESCOPE_PROJECT_ROOT": str(project), "CINESCOPE_OUTPUT_ROOT": str(staging_round2)},
            ), patch.object(suggest_match, "DoubanSearchClient", DummyClient):
                self.assertEqual(suggest_match.main(["--categories", "movie_cn", "--budget", "0"]), 0)

            # 333 绝不复活，444 健康映射完好保留，且 .cache/ 不进入待发布变更
            round2_movies = json.loads((staging_round2 / "json" / "movie_cn_complete.json").read_text(encoding="utf-8"))[
                "movies"
            ]
            self.assertIsNone(round2_movies[0]["douban_link_google"])
            self.assertFalse(round2_movies[0]["douban_link_verified"])
            final_formal_cache = json.loads(formal_cache.read_text(encoding="utf-8"))
            self.assertNotIn("movie_cn:m-333", final_formal_cache)
            self.assertIn("movie_cn:m-444", final_formal_cache)
            changed_round2 = collect_changed_files(staging_round2, project_root=project)
            self.assertEqual(changed_round2, [])


class TrailerReportTests(unittest.TestCase):
    def _write_catalogs(self, root: Path, trailer=None):
        (root / "json").mkdir(parents=True)
        for name in ("movie_cn_latest", "movie_cn_complete", "tv_cn_latest", "tv_cn_complete"):
            key = "shows" if name.startswith("tv") else "movies"
            title_key = "name" if key == "shows" else "title"
            payload = {key: [{"id": 1, title_key: "作品", "trailers": [trailer] if trailer else []}]}
            (root / "json" / f"{name}.json").write_text(json.dumps(payload), encoding="utf-8")

    def test_trailer_diff_deduplicates_latest_and_complete(self):
        with tempfile.TemporaryDirectory() as before_dir, tempfile.TemporaryDirectory() as after_dir:
            before_root = Path(before_dir)
            after_root = Path(after_dir)
            self._write_catalogs(before_root)
            self._write_catalogs(after_root, {"bvid": "BV1", "title": "预告"})
            report = diff_trailers(snapshot(before_root), after_root)
            self.assertEqual(report["new_items"], 1)
            self.assertEqual(len(report["items"]), 1)


class TvStatusOutputTests(unittest.TestCase):
    def test_format_updated_line_lists_changed_shows_one_per_line(self):
        self.assertEqual(
            format_updated_line([{"name": "剧甲"}, {"name": "剧乙"}]),
            "📊 本次更新：\n📊 剧甲\n📊 剧乙",
        )

    def test_format_updated_line_is_empty_without_names(self):
        self.assertEqual(format_updated_line([]), "")
        self.assertEqual(format_updated_line([{"name": "  "}]), "")

    def test_in_production_false_counts_as_finished_without_status_text(self):
        self.assertTrue(
            is_finished(
                {
                    "status": "",
                    "episodes_info": "",
                    "in_production": False,
                }
            )
        )

    def test_in_production_true_is_not_finished_without_status_text(self):
        self.assertFalse(
            is_finished(
                {
                    "status": "",
                    "episodes_info": "",
                    "in_production": True,
                }
            )
        )


class FetchDiagnosisTests(unittest.TestCase):
    """fetch 失败时补的自我诊断：链路问题与凭据问题要能分开。"""

    REMOTE = _completed(stdout="git@github.com:lrwei91/CineScope.git\n")

    def diagnose(self, *, stdout: str = "", stderr: str = "") -> str:
        with patch(
            "run_update.subprocess.run",
            side_effect=[self.REMOTE, _completed(stdout=stdout, stderr=stderr, returncode=255)],
        ):
            return _diagnose_fetch_failure()

    def test_publickey_failure_points_at_credentials(self):
        hint = self.diagnose(stderr="git@github.com: Permission denied (publickey).")
        self.assertIn("公钥", hint)

    def test_connection_refused_points_at_local_proxy(self):
        hint = self.diagnose(stderr="ssh: connect to host github.com port 22: Connection refused")
        self.assertIn("代理", hint)

    def test_authenticated_probe_points_at_remote_side(self):
        hint = self.diagnose(
            stdout=(
                "Hi lrwei91! You've successfully authenticated, "
                "but GitHub does not provide shell access.\n"
            )
        )
        self.assertIn("认证正常", hint)

    def test_probe_timeout_points_at_link(self):
        with patch(
            "run_update.subprocess.run",
            side_effect=[self.REMOTE, subprocess.TimeoutExpired(cmd="ssh", timeout=12)],
        ):
            self.assertIn("超时", _diagnose_fetch_failure())

    def test_unparsable_remote_points_at_remote_config(self):
        with patch(
            "run_update.subprocess.run",
            side_effect=[_completed(stdout="/local/path/repo\n")],
        ):
            self.assertIn("remote", _diagnose_fetch_failure())


if __name__ == "__main__":
    unittest.main()
