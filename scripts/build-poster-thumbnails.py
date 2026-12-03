#!/usr/bin/env python3
"""Generate small static JPEGs without changing source posters or JSON."""
import argparse
import os
from pathlib import Path
from PIL import Image, ImageOps


def build(source: Path, output: Path):
    source, output = source.resolve(), output.resolve()
    if output == source or output.is_relative_to(source):
        raise ValueError('Thumbnail output must be outside the source posters')
    count = original_bytes = thumbnail_bytes = 0
    for poster in sorted(source.rglob('*')):
        if not poster.is_file() or poster.is_symlink() or poster.suffix.lower() not in {'.jpg', '.jpeg', '.png', '.webp'}:
            continue
        target = output / (str(poster.relative_to(source)) + '.jpg')
        target.parent.mkdir(parents=True, exist_ok=True)
        # Preserve only the current build's referenced posters; callers use a fresh release.
        with Image.open(poster) as opened:
            image = ImageOps.exif_transpose(opened)
            image.thumbnail((360, 720), Image.Resampling.LANCZOS)
            if image.mode != 'RGB':
                rgba = image.convert('RGBA')
                image = Image.new('RGB', rgba.size, 'white')
                image.paste(rgba, mask=rgba.getchannel('A'))
            temporary = target.with_name(target.name + '.tmp-' + str(os.getpid()))
            image.save(temporary, 'JPEG', quality=74, optimize=True)
            temporary.replace(target)
        count += 1
        original_bytes += poster.stat().st_size
        thumbnail_bytes += target.stat().st_size
    return {'count': count, 'original_bytes': original_bytes, 'thumbnail_bytes': thumbnail_bytes}


if __name__ == '__main__':
    import json
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.output)))
