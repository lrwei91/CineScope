"""Pure helpers for comparing trailer assignments between catalog snapshots."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any


CATEGORY_FILES: tuple[str, ...] = (
    "movie_cn_latest",
    "movie_cn_complete",
    "tv_cn_latest",
    "tv_cn_complete",
)


def _normalize_title(value: str) -> str:
    value = re.sub(r"\(\d{4}\)", "", value or "")
    return re.sub(r"\s+", " ", value).strip().lower()


def _trailer_key(trailer: Any) -> str:
    if not isinstance(trailer, dict):
        return ""
    bvid = str(trailer.get("bvid") or "").strip()
    if bvid:
        return f"bvid:{bvid}"
    url = str(trailer.get("url") or "").strip()
    if url:
        return f"url:{url}"
    title = str(trailer.get("title") or "").strip()
    published = str(trailer.get("publishedAt") or "").strip()
    return f"title:{title}|{published}" if title else ""


def _load_items(root: Path, name: str) -> list[dict[str, Any]]:
    target = Path(root) / "json" / f"{name}.json"
    if not target.is_file():
        return []
    try:
        payload = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        print(f"读取预告片快照失败 ({target}): {exc}", file=sys.stderr)
        return []
    if not isinstance(payload, dict):
        return []
    key = "shows" if name.startswith("tv") else "movies"
    raw_items = payload.get(key, [])
    return [item for item in raw_items if isinstance(item, dict)] if isinstance(raw_items, list) else []


def snapshot(root: Path, names: tuple[str, ...] = CATEGORY_FILES) -> dict[str, dict[str, set[str]]]:
    result: dict[str, dict[str, set[str]]] = {}
    for name in names:
        rows: dict[str, set[str]] = {}
        for item in _load_items(root, name):
            raw_trailers = item.get("trailers", [])
            if not isinstance(raw_trailers, list):
                continue
            keys = {_trailer_key(trailer) for trailer in raw_trailers}
            keys.discard("")
            if not keys:
                continue
            item_id = str(item.get("id") or "")
            if item_id:
                rows[item_id] = keys
            title = _normalize_title(str(item.get("title") or item.get("name") or ""))
            if title:
                rows.setdefault(f"title::{title}", keys)
        result[name] = rows
    return result


def diff_trailers(before: dict[str, dict[str, set[str]]], after_root: Path) -> dict[str, Any]:
    changed: dict[str, dict[str, Any]] = {}
    for name in CATEGORY_FILES:
        previous = before.get(name, {})
        for item in _load_items(after_root, name):
            item_id = str(item.get("id") or "")
            title = str(item.get("title") or item.get("name") or "").strip()
            if not item_id or not title:
                continue
            raw_trailers = item.get("trailers", [])
            current = (
                {_trailer_key(trailer) for trailer in raw_trailers}
                if isinstance(raw_trailers, list)
                else set()
            )
            current.discard("")
            old = previous.get(item_id)
            if old is None:
                old = previous.get(f"title::{_normalize_title(title)}", set())
            added = sorted(current - old)
            if not added:
                continue
            entry = changed.setdefault(
                item_id,
                {"id": item_id, "title": title, "added": set(), "is_new": not old},
            )
            entry["added"].update(added)
            entry["is_new"] = bool(entry["is_new"] and not old)

    items = [
        {**entry, "added": sorted(entry["added"])}
        for entry in changed.values()
    ]
    items.sort(key=lambda item: item["title"])
    return {
        "new_items": sum(1 for item in items if item["is_new"]),
        "updated_items": sum(1 for item in items if not item["is_new"]),
        "items": items,
    }
