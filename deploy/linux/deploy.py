#!/usr/bin/env python3
"""CineScope static releases: validate, switch atomically, verify, then prune."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

REVISION = re.compile(r"^[0-9a-f]{40}$")
REPOSITORY_PATTERN = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
ALLOWED_VERIFY_SCHEMES = {"http", "https"}
POSTER_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp")


def run(*args: str, **kwargs: Any) -> subprocess.CompletedProcess[Any]:
    if kwargs.get("shell"):
        raise ValueError("shell=True is forbidden in deploy.py")
    return subprocess.run(list(args), check=True, timeout=600, **kwargs)


def validate_repository(repository: str) -> str:
    clean = str(repository or "").strip()
    if not REPOSITORY_PATTERN.fullmatch(clean) or ".." in clean:
        raise ValueError(f"Invalid repository identifier: {repository!r}")
    return clean


def validate_verify_base_url(base_url: str) -> str:
    raw = str(base_url or "").strip()
    parsed = urlsplit(raw)
    if parsed.scheme not in ALLOWED_VERIFY_SCHEMES or not parsed.netloc:
        raise ValueError(f"Unsupported verify base URL: {base_url!r}")
    return raw.rstrip("/")


def unpack(archive: Path, destination: Path) -> None:
    resolved_dest = destination.resolve()
    with tarfile.open(archive) as bundle:
        members = bundle.getmembers()
        for member in members:
            member_path = Path(member.name)
            if member_path.is_absolute() or ".." in member_path.parts:
                raise RuntimeError("Unsafe source archive member")
            target = (resolved_dest / member.name).resolve()
            if (
                (target != resolved_dest and not target.is_relative_to(resolved_dest))
                or member.issym()
                or member.islnk()
                or not (member.isfile() or member.isdir())
            ):
                raise RuntimeError("Unsafe source archive member")
        try:
            bundle.extractall(resolved_dest, members=members, filter="data")
        except TypeError:
            bundle.extractall(resolved_dest, members=members)


def _assert_tree_has_no_escaping_symlinks(site: Path) -> None:
    resolved_site = site.resolve()
    for entry in resolved_site.rglob("*"):
        if entry.is_symlink():
            target = entry.resolve()
            if target != resolved_site and not target.is_relative_to(resolved_site):
                raise RuntimeError(f"Escaping symlink in site bundle: {entry}")


def _first_poster_relative(site: Path, subdir: str) -> str | None:
    folder = site / subdir
    if not folder.is_dir():
        return None
    for candidate in sorted(folder.rglob("*")):
        if candidate.is_file() and candidate.suffix.lower() in POSTER_EXTENSIONS:
            return candidate.relative_to(site).as_posix()
    return None


def verify(site: Path, base_url: str) -> None:
    clean_base = validate_verify_base_url(base_url)
    resolved_site = site.resolve()
    files: list[str] = ["index.html", "app.js", "style.css", "manifest.webmanifest"]
    json_dir = resolved_site / "json"
    if json_dir.is_dir():
        files.extend(p.relative_to(resolved_site).as_posix() for p in sorted(json_dir.glob("*.json")))
    # Include a real local poster and thumbnail in the HTTP verification when present.
    poster_rel = _first_poster_relative(resolved_site, "posters")
    if poster_rel:
        files.append(poster_rel)
    thumb_rel = _first_poster_relative(resolved_site, "poster-thumbnails")
    if thumb_rel:
        files.append(thumb_rel)

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for relative in files:
        local_file = (resolved_site / relative).resolve()
        if not local_file.is_relative_to(resolved_site) or not local_file.is_file():
            raise RuntimeError(f"Missing or unsafe local file for verification: {relative}")
        request = urllib.request.Request(
            f"{clean_base}/{relative}",
            headers={"User-Agent": "CineScope-deploy"},
        )
        with opener.open(request, timeout=20) as response:
            actual = hashlib.sha256(response.read()).digest()
        if actual != hashlib.sha256(local_file.read_bytes()).digest():
            raise RuntimeError("HTTP content mismatch: " + relative)


def switch_link(root: Path, target: Path) -> None:
    resolved_root = root.resolve()
    resolved_target = target.resolve()
    releases_root = resolved_root / "releases"
    if not resolved_target.is_relative_to(releases_root):
        raise ValueError(f"Refusing to point current link outside releases/: {resolved_target}")
    temporary = resolved_root / f"current-next-{os.getpid()}"
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(resolved_target)
    temporary.replace(resolved_root / "current")


def publish(site: Path, revision: str, root: Path, base_url: str) -> None:
    if not REVISION.fullmatch(revision):
        raise ValueError("Expected a full Git commit SHA")
    resolved_site = site.resolve()
    if not resolved_site.is_dir():
        raise RuntimeError(f"Site build directory does not exist: {resolved_site}")
    _assert_tree_has_no_escaping_symlinks(resolved_site)

    resolved_root = root.resolve()
    releases = resolved_root / "releases"
    releases.mkdir(parents=True, exist_ok=True)
    current = resolved_root / "current"
    previous = current.resolve() if current.is_symlink() else None
    release = (releases / revision).resolve()
    if release.parent != releases:
        raise ValueError(f"Unsafe release target: {release}")
    if release.exists():
        raise RuntimeError("Release already exists: " + revision)

    shutil.copytree(resolved_site, release, symlinks=False)
    (release / ".deployed-revision").write_text(revision + "\n", encoding="utf-8")
    switch_link(resolved_root, release)
    try:
        verify(release, base_url)
    except Exception as exc:
        print(f"Verification failed for {revision}, rolling back: {exc}", file=sys.stderr, flush=True)
        if previous and previous.is_relative_to(releases):
            switch_link(resolved_root, previous)
        else:
            current.unlink(missing_ok=True)
        shutil.rmtree(release, ignore_errors=True)
        raise

    # Only delete precisely named release directories after the new one passes.
    for old in releases.iterdir():
        if old != release and old.is_dir() and not old.is_symlink() and REVISION.fullmatch(old.name):
            shutil.rmtree(old)
    print("Deployed " + revision, flush=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deploy validated CineScope static release")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--source", type=Path, help="Validated local source tree for initial deployment")
    parser.add_argument("--revision")
    args = parser.parse_args(argv)

    root = Path(os.environ.get("CINESCOPE_ROOT", "/srv/cinescope"))
    state = Path(os.environ.get("CINESCOPE_STATE", "/var/lib/cinescope"))
    repository = validate_repository(os.environ.get("CINESCOPE_REPOSITORY", "lrwei91/CineScope"))
    base_url = validate_verify_base_url(os.environ.get("CINESCOPE_VERIFY_URL", "http://127.0.0.1:18081"))
    state.mkdir(parents=True, exist_ok=True)

    with (state / "deploy.lock").open("w", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0

        if args.source:
            if not args.revision or not REVISION.fullmatch(args.revision):
                parser.error("--source requires --revision with full commit SHA")
            revision = args.revision
        else:
            response = run(
                "curl",
                "-fsSL",
                "--retry",
                "2",
                "--max-time",
                "45",
                "--",
                f"https://api.github.com/repos/{repository}/commits/main",
                capture_output=True,
                text=True,
            )
            revision = str(json.loads(response.stdout).get("sha") or "")
            if not REVISION.fullmatch(revision):
                raise RuntimeError("Invalid remote commit SHA")

        marker = root / "current" / ".deployed-revision"
        deployed = marker.read_text(encoding="utf-8").strip() if marker.exists() else None
        if args.check:
            print(json.dumps({"deployed": deployed, "remote": revision, "update_available": deployed != revision}))
            return 0
        if deployed == revision:
            return 0

        with tempfile.TemporaryDirectory(prefix="build-", dir=state):
            if args.source:
                source = args.source.resolve()
            else:
                # A shallow Git cache transfers changed objects instead of downloading
                # hundreds of MB of unchanged posters with every data update.
                source = (state / "source").resolve()
                source.mkdir(exist_ok=True)
                if not (source / ".git").exists():
                    run("git", "init", "--", str(source))
                has_head = (
                    subprocess.run(
                        ["git", "rev-parse", "--verify", "HEAD"],
                        cwd=source,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=30,
                    ).returncode
                    == 0
                )
                negotiation = ["--negotiation-tip=HEAD"] if has_head else []
                run(
                    "git",
                    "-c",
                    "http.version=HTTP/1.1",
                    "-c",
                    "gc.auto=0",
                    "fetch",
                    "--no-tags",
                    "--depth=1",
                    *negotiation,
                    "--",
                    f"https://github.com/{repository}.git",
                    revision,
                    cwd=source,
                )
                run("git", "checkout", "--force", "--detach", revision, cwd=source)

            environment = dict(os.environ, SITE_OUTPUT_DIR=".site")
            run("npm", "run", "check", cwd=source, env=environment)
            run("npm", "run", "build:site", cwd=source, env=environment)
            publish(source / ".site", revision, root, base_url)
            if not args.source:
                shutil.rmtree(source / ".site", ignore_errors=True)
                cache_dir = source / ".cache"
                if cache_dir.is_dir():
                    for backup in cache_dir.glob("build-site-*"):
                        shutil.rmtree(backup, ignore_errors=True)
                run("git", "update-ref", "refs/heads/deployed", revision, cwd=source)
                run("git", "reflog", "expire", "--expire=now", "--all", cwd=source)
                run("git", "gc", "--prune=now", cwd=source)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError, json.JSONDecodeError, subprocess.SubprocessError) as exc:
        print(f"Deploy failed: {exc}", file=sys.stderr, flush=True)
        raise SystemExit(1)
