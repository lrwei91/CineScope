#!/usr/bin/env python3
"""Generate small static JPEGs without changing source posters or JSON."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
from PIL import Image, ImageOps


def _convert_one(poster: Path, source: Path, output: Path):
    target = output / (str(poster.relative_to(source)) + '.jpg')
    target.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(poster) as opened:
        image = ImageOps.exif_transpose(opened)
        image.thumbnail((360, 720), Image.Resampling.LANCZOS)
        if image.mode != 'RGB':
            rgba = image.convert('RGBA')
            image = Image.new('RGB', rgba.size, 'white')
            image.paste(rgba, mask=rgba.getchannel('A'))
        temporary = target.with_name(f'{target.name}.tmp-{os.getpid()}-{id(poster)}')
        image.save(temporary, 'JPEG', quality=74, optimize=True, progressive=True)
        temporary.replace(target)
    return poster.stat().st_size, target.stat().st_size


def build(source: Path, output: Path):
    source, output = source.resolve(), output.resolve()
    if output == source or output.is_relative_to(source):
        raise ValueError('Thumbnail output must be outside the source posters')
    posters = [
        poster for poster in sorted(source.rglob('*'))
        if poster.is_file() and not poster.is_symlink() and poster.suffix.lower() in {'.jpg', '.jpeg', '.png', '.webp'}
    ]
    count = original_bytes = thumbnail_bytes = 0
    workers = max(1, min(8, os.cpu_count() or 1))
    if workers > 1 and len(posters) > 1:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for orig, thumb in pool.map(lambda p: _convert_one(p, source, output), posters):
                count += 1
                original_bytes += orig
                thumbnail_bytes += thumb
    else:
        for poster in posters:
            orig, thumb = _convert_one(poster, source, output)
            count += 1
            original_bytes += orig
            thumbnail_bytes += thumb
    return {'count': count, 'original_bytes': original_bytes, 'thumbnail_bytes': thumbnail_bytes}


if __name__ == '__main__':
    import json
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.output)))
