#!/usr/bin/env python3
"""Generate small static JPEG thumbnails without changing source posters or JSON."""

from __future__ import annotations

import argparse
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

ALLOWED_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}


def _safe_target_path(poster: Path, source: Path, output: Path) -> Path:
    relative = poster.relative_to(source)
    target = (output / f"{relative.as_posix()}.jpg").resolve()
    if not target.is_relative_to(output):
        raise ValueError(f"Thumbnail path escapes output directory: {target}")
    return target


def _convert_one(poster: Path, source: Path, output: Path) -> tuple[int, int]:
    target = _safe_target_path(poster, source, output)
    target.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(poster) as opened:
        image = ImageOps.exif_transpose(opened)
        image.thumbnail((360, 720), Image.Resampling.LANCZOS)
        if image.mode != "RGB":
            rgba = image.convert("RGBA")
            image = Image.new("RGB", rgba.size, "white")
            image.paste(rgba, mask=rgba.getchannel("A"))
        temporary = target.with_name(f"{target.name}.tmp-{os.getpid()}-{id(poster)}")
        try:
            image.save(temporary, "JPEG", quality=74, optimize=True, progressive=True)
            temporary.replace(target)
        except Exception:
            temporary.unlink(missing_ok=True)
            raise
    return poster.stat().st_size, target.stat().st_size


def build(source: Path, output: Path) -> dict[str, Any]:
    resolved_source = source.resolve()
    resolved_output = output.resolve()
    if resolved_output == resolved_source or resolved_output.is_relative_to(resolved_source):
        raise ValueError("Thumbnail output must be outside the source posters")

    posters = [
        poster
        for poster in sorted(resolved_source.rglob("*"))
        if (
            poster.is_file()
            and not poster.is_symlink()
            and poster.suffix.lower() in ALLOWED_SUFFIXES
            and poster.resolve().is_relative_to(resolved_source)
        )
    ]

    count = 0
    original_bytes = 0
    thumbnail_bytes = 0
    workers = max(1, min(8, os.cpu_count() or 1))
    if workers > 1 and len(posters) > 1:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for orig, thumb in pool.map(
                lambda p: _convert_one(p, resolved_source, resolved_output), posters
            ):
                count += 1
                original_bytes += orig
                thumbnail_bytes += thumb
    else:
        for poster in posters:
            orig, thumb = _convert_one(poster, resolved_source, resolved_output)
            count += 1
            original_bytes += orig
            thumbnail_bytes += thumb
    return {
        "count": count,
        "original_bytes": original_bytes,
        "thumbnail_bytes": thumbnail_bytes,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="生成静态海报缩略图")
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.output)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
