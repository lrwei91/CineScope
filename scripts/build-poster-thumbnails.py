#!/usr/bin/env python3
"""Generate small static JPEG thumbnails (and optional AVIF siblings) without changing source posters or JSON."""

from __future__ import annotations

import argparse
import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

ALLOWED_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}
JPEG_SIZE = (360, 720)
AVIF_SIZE = (320, 640)


def detect_avif_support() -> bool:
    """Probe Pillow AVIF encoding in memory instead of hard-coding a Pillow version."""
    try:
        buffer = io.BytesIO()
        Image.new("RGB", (4, 4), "#542459").save(buffer, "AVIF", quality=50)
        return buffer.tell() > 0
    except Exception:
        return False


def _safe_target_path(poster: Path, source: Path, output: Path, suffix: str = ".jpg") -> Path:
    relative = poster.relative_to(source)
    target = (output / f"{relative.as_posix()}{suffix}").resolve()
    if not target.is_relative_to(output):
        raise ValueError(f"Thumbnail path escapes output directory: {target}")
    return target


def _encode(image: Image.Image, target: Path, fmt: str, **save_kwargs: Any) -> int:
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f"{target.name}.tmp-{os.getpid()}-{id(image)}")
    try:
        image.save(temporary, fmt, **save_kwargs)
        temporary.replace(target)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise
    return target.stat().st_size


def _convert_one(
    poster: Path, source: Path, output: Path, build_avif: bool = False
) -> tuple[int, int, int]:
    jpeg_target = _safe_target_path(poster, source, output, ".jpg")
    avif_target = _safe_target_path(poster, source, output, ".avif") if build_avif else None
    with Image.open(poster) as opened:
        image = ImageOps.exif_transpose(opened)
        if image.mode != "RGB":
            rgba = image.convert("RGBA")
            image = Image.new("RGB", rgba.size, "white")
            image.paste(rgba, mask=rgba.getchannel("A"))

        jpeg_image = image.copy()
        jpeg_image.thumbnail(JPEG_SIZE, Image.Resampling.LANCZOS)
        jpeg_bytes = _encode(
            jpeg_image, jpeg_target, "JPEG", quality=74, optimize=True, progressive=True
        )

        avif_bytes = 0
        if build_avif and avif_target is not None:
            try:
                avif_image = image.copy()
                avif_image.thumbnail(AVIF_SIZE, Image.Resampling.LANCZOS)
                candidate = _encode(avif_image, avif_target, "AVIF", quality=50)
                if candidate >= jpeg_bytes:
                    try:
                        retry_image = image.copy()
                        retry_image.thumbnail(AVIF_SIZE, Image.Resampling.LANCZOS)
                        candidate = _encode(retry_image, avif_target, "AVIF", quality=38)
                    except Exception:
                        # 重试失败时保留已成功写入的 q50 文件。
                        candidate = avif_target.stat().st_size
                # 即便单张 AVIF 仍大于 JPEG 也保留，保证全量覆盖、不产生单图 404 空洞；
                # 是否整体启用 AVIF 由 build-site.mjs 按全量覆盖与总字节收益决定。
                avif_bytes = candidate
            except Exception:
                avif_target.unlink(missing_ok=True)
                avif_bytes = 0
    return poster.stat().st_size, jpeg_bytes, avif_bytes


def build(source: Path, output: Path, *, build_avif: bool | None = None) -> dict[str, Any]:
    resolved_source = source.resolve()
    resolved_output = output.resolve()
    if resolved_output == resolved_source or resolved_output.is_relative_to(resolved_source):
        raise ValueError("Thumbnail output must be outside the source posters")

    avif_supported = detect_avif_support() if build_avif is not False else False
    use_avif = avif_supported and build_avif is not False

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
    avif_count = 0
    avif_bytes_total = 0
    workers = max(1, min(8, os.cpu_count() or 1))
    if workers > 1 and len(posters) > 1:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for orig, thumb, avif in pool.map(
                lambda p: _convert_one(p, resolved_source, resolved_output, use_avif), posters
            ):
                count += 1
                original_bytes += orig
                thumbnail_bytes += thumb
                if avif > 0:
                    avif_count += 1
                    avif_bytes_total += avif
    else:
        for poster in posters:
            orig, thumb, avif = _convert_one(
                poster, resolved_source, resolved_output, use_avif
            )
            count += 1
            original_bytes += orig
            thumbnail_bytes += thumb
            if avif > 0:
                avif_count += 1
                avif_bytes_total += avif
    return {
        "count": count,
        "original_bytes": original_bytes,
        "thumbnail_bytes": thumbnail_bytes,
        "avif_count": avif_count,
        "avif_bytes": avif_bytes_total,
        "avif_supported": avif_supported,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="生成静态海报缩略图")
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--no-avif",
        action="store_true",
        help="跳过 AVIF 缩略图，仅生成 JPEG 兼容版本",
    )
    args = parser.parse_args()
    print(
        json.dumps(
            build(args.source, args.output, build_avif=False if args.no_avif else None)
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
