#!/usr/bin/env python3
"""豆瓣详情页缓存补充工具 — 通过 BrowserSkill（真实 Chrome 登录态）抓取页面。

用法：
  python scripts/automation/douban_browser_scraper.py --kind movie --ids 36053104 37293378
  python scripts/automation/douban_browser_scraper.py --kind tv --ids 123456
  python scripts/automation/douban_browser_scraper.py --report  # 从 build_report.json 按分类 kind 提取 403 失败 ID
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_common import (  # noqa: E402
    atomic_write_json,
    resolve_category_kind,
    resolve_project_root,
)

PROJECT_ROOT = resolve_project_root()
CACHE_DIR = PROJECT_ROOT / ".cache" / "douban" / "subjects"
BUILD_REPORT = PROJECT_ROOT / "json" / "build_report.json"
SCHEMA_VERSION = 2
CACHE_TTL_DAYS = 7
NAV_TIMEOUT = 60
EVAL_TIMEOUT = 20

_BSK: Any | None = None


def _load_bsk() -> tuple[Any, type[BaseException]]:
    from browser_skill_loader import load_browser_skill_module

    module = load_browser_skill_module()
    return module.BrowserSkillClient, getattr(module, "BrowserSkillError", RuntimeError)


def check_daemon() -> bool:
    """预检 BrowserSkill daemon、扩展和浏览器协议。"""
    client_cls, error_cls = _load_bsk()
    try:
        rows = client_cls.doctor(timeout=120)
    except (error_cls, OSError, TimeoutError) as exc:
        print(f"❌ BrowserSkill 预检失败: {exc}", file=sys.stderr)
        print("   修复: bsk doctor", file=sys.stderr)
        return False
    failures = [
        f"{row.get('name')}: {row.get('detail') or row.get('hint') or row.get('status')}"
        for row in rows
        if row.get("status") not in {"ok", "na"}
    ]
    if failures:
        print("❌ BrowserSkill 未就绪", file=sys.stderr)
        for failure in failures:
            print(f"   {failure}", file=sys.stderr)
        return False
    return True


def _client() -> Any:
    global _BSK
    if _BSK is None:
        client_cls, _ = _load_bsk()
        client = client_cls()
        client.start()
        _BSK = client
    return _BSK


def call(action: str, args: dict[str, Any] | None = None, timeout: float = 30) -> dict[str, Any]:
    """通过共享 BrowserSkill CLI 客户端执行页面动作。"""
    _, error_cls = _load_bsk()
    try:
        result = _client().command(action, args, timeout=timeout)
    except (error_cls, OSError, TimeoutError) as exc:
        return {"ok": False, "error": str(exc)}
    if isinstance(result, dict):
        result.setdefault("ok", True)
        return result
    return {"ok": False, "error": "unexpected response shape"}


def close_client() -> dict[str, Any]:
    global _BSK
    if _BSK is None:
        return {"stopped": []}
    try:
        return _BSK.stop() or {"stopped": []}
    finally:
        _BSK = None


def cache_path(kind: str, subject_id: str) -> Path:
    k = "tv" if kind == "tv" else "movie"
    return CACHE_DIR / k / f"{subject_id}.json"


def is_cache_fresh_and_valid(
    entry: Any,
    subject_id: str,
    *,
    ttl_days: int = CACHE_TTL_DAYS,
    now: datetime | None = None,
) -> bool:
    """校验缓存条目结构完整（id 匹配、非空 title、无 blocked_status）且未超过 TTL。"""
    if not isinstance(entry, dict):
        return False
    if entry.get("blocked_status") is not None:
        return False
    payload = entry.get("payload")
    if not isinstance(payload, dict):
        return False
    if str(payload.get("id") or "").strip() != str(subject_id).strip():
        return False
    if not str(payload.get("title") or "").strip():
        return False

    fetched_raw = str(entry.get("fetched_at") or "").strip()
    if not fetched_raw:
        return False
    try:
        fetched_at = datetime.fromisoformat(fetched_raw.replace("Z", "+00:00"))
    except ValueError:
        return False
    if fetched_at.tzinfo is None:
        fetched_at = fetched_at.replace(tzinfo=timezone.utc)
    current = now if now is not None else datetime.now(timezone.utc)
    return (current - fetched_at).total_seconds() < ttl_days * 86400


def write_cache(kind: str, subject_id: str, payload: dict[str, Any]) -> None:
    p = cache_path(kind, subject_id)
    entry = {
        "schema_version": SCHEMA_VERSION,
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "kind": kind,
        "subject_id": str(subject_id),
        "payload": payload,
        "blocked_status": None,
    }
    atomic_write_json(p, entry)


EXTRACT_CODE = """(() => {
  const result = {ld: null, info: '', rating: null, intro: '', title: ''};

  const ldEl = document.querySelector('script[type="application/ld+json"]');
  if (ldEl) {
    let text = ldEl.textContent;
    try { result.ld = JSON.parse(text); }
    catch(e) {
      text = text.replace(/[\\x00-\\x1f\\x7f]/g, '');
      try { result.ld = JSON.parse(text); } catch(e2) { result.ld = null; }
    }
  }

  const infoEl = document.querySelector('#info');
  if (infoEl) result.info = infoEl.innerText;

  const avgEl = document.querySelector('[property="v:average"]');
  const countEl = document.querySelector('.rating_sum');
  if (avgEl) {
    result.rating = {
      value: avgEl.innerText.trim(),
      count: countEl ? countEl.innerText.trim().replace(/[^\\d]/g, '') : '0'
    };
  }

  const introEl = document.querySelector('[property="v:summary"]');
  if (introEl) result.intro = introEl.innerText.trim();

  result.title = document.title || '';

  return JSON.stringify(result);
})()"""


def parse_info_text(info_text: str, is_tv: bool = False) -> dict[str, Any]:
    """从 #info 文本解析导演/主演/国家/语言/上映/又名/集数等。"""
    directors: list[dict[str, str]] = []
    actors: list[dict[str, str]] = []
    countries: list[str] = []
    languages: list[str] = []
    aka: list[str] = []
    pubdate: list[str] = []
    total_episodes = 0

    for line in info_text.split("\n"):
        line = line.strip()
        if line.startswith("导演:"):
            names = line.replace("导演:", "").strip()
            for n in names.split(" / "):
                n = n.strip()
                if n and n != "更多...":
                    directors.append({"name": n})
        elif line.startswith("主演:"):
            names = line.replace("主演:", "").strip()
            for n in names.split(" / "):
                n = n.strip()
                if n and n != "更多...":
                    actors.append({"name": n})
        elif line.startswith("制片国家/地区:"):
            countries = [x.strip() for x in line.replace("制片国家/地区:", "").strip().split("/") if x.strip()]
        elif line.startswith("语言:"):
            languages = [x.strip() for x in line.replace("语言:", "").strip().split("/") if x.strip()]
        elif line.startswith("上映日期:") or line.startswith("首播:"):
            key = "首播:" if is_tv else "上映日期:"
            dates = line.replace(key, "").strip()
            pubdate = [x.strip() for x in dates.split("/") if x.strip()]
        elif line.startswith("集数:") and is_tv:
            num = re.search(r"\d+", line)
            if num:
                total_episodes = int(num.group())
        elif line.startswith("又名:"):
            aka = [x.strip() for x in line.replace("又名:", "").strip().split("/") if x.strip()]

    return {
        "directors": directors,
        "actors": actors,
        "countries": countries,
        "languages": languages,
        "aka": aka,
        "pubdate": pubdate,
        "episodes_info": "",
        "total_episodes": total_episodes,
    }


def _rating_or_none(rating: dict[str, Any] | None) -> tuple[float | None, int]:
    if not rating or not rating.get("value") or rating["value"] in ("尚未", "暂无"):
        return (None, 0)
    try:
        v = float(rating["value"])
    except (TypeError, ValueError):
        return (None, 0)
    try:
        c = int(rating.get("count", "0") or 0)
    except (TypeError, ValueError):
        c = 0
    return (v, c)


def _clean_name(name: str) -> str:
    """去除英文名后缀，如 '陈思诚 Sicheng Chen' -> '陈思诚'。"""
    return re.split(r"\s+[A-Z]", name)[0].strip()


def _build_payload(subject_id: str, raw: dict[str, Any], *, is_tv: bool) -> dict[str, Any]:
    ld = raw.get("ld") or {}
    info_text = str(raw.get("info") or "")
    rating = raw.get("rating")
    intro = str(raw.get("intro") or "")

    parsed = parse_info_text(info_text, is_tv=is_tv)
    directors = parsed["directors"]
    actors = parsed["actors"]
    countries = parsed["countries"]
    languages = parsed["languages"]
    aka = parsed["aka"]
    pubdate = parsed["pubdate"]

    if not directors and ld.get("director"):
        ds = ld["director"] if isinstance(ld["director"], list) else [ld["director"]]
        for d in ds:
            n = str(d.get("name", "")).strip()
            if n:
                directors.append({"name": _clean_name(n)})
    if not actors and ld.get("actor"):
        for a in ld["actor"][:20]:
            n = str(a.get("name", "")).strip()
            if n:
                actors.append({"name": _clean_name(n)})

    rating_value, rating_count = _rating_or_none(rating)

    genres = ld.get("genre", [])
    if isinstance(genres, str):
        genres = [g.strip() for g in genres.split("/") if g.strip()]

    poster_url = str(ld.get("image") or "")
    if pubdate:
        year = pubdate[0][:4] if pubdate[0] else ""
    elif is_tv and ld.get("datePublished"):
        year = str(ld["datePublished"])[:4]
    else:
        year = ""

    director_names = " ".join(d["name"] for d in directors[:2])
    actor_names = " ".join(a["name"] for a in actors[:3])
    genre_str = " ".join(genres) if isinstance(genres, list) else str(genres)
    parts = [p for p in [year, "/ ".join(countries) if countries else "", genre_str, director_names, actor_names] if p]
    card_subtitle = " / ".join(parts)

    media_kind = "tv" if is_tv else "movie"
    payload: dict[str, Any] = {
        "id": str(subject_id),
        "type": media_kind,
        "subtype": media_kind,
        "title": str(ld.get("name") or ""),
        "original_title": "",
        "year": year,
        "pic": {"large": poster_url, "normal": poster_url},
        "cover_url": poster_url,
        "rating": {
            "value": rating_value,
            "count": rating_count,
            "star_count": rating_count,
        },
        "directors": directors,
        "actors": actors,
        "countries": countries,
        "languages": languages,
        "aka": aka,
        "genres": genres,
        "card_subtitle": card_subtitle,
        "intro": intro,
        "pubdate": pubdate if (not is_tv or pubdate) else [ld.get("datePublished") or ""],
        "episodes_info": parsed["episodes_info"],
        "episodes_count": parsed.get("total_episodes", 0) if is_tv else 0,
        "vendors": [],
        "vendor_icons": [],
        "linewatches": [],
        "trailers": [],
        "url": f"https://movie.douban.com/subject/{subject_id}/",
        "sharing_url": f"https://www.douban.com/doubanapp/dispatch/{media_kind}/{subject_id}",
    }
    if not is_tv:
        payload["durations"] = []
    return payload


def build_movie_payload(subject_id: str, raw: dict[str, Any]) -> dict[str, Any]:
    return _build_payload(subject_id, raw, is_tv=False)


def build_tv_payload(subject_id: str, raw: dict[str, Any]) -> dict[str, Any]:
    return _build_payload(subject_id, raw, is_tv=True)


def scrape_ids(ids: list[str], kind: str, delay: float = 2.0) -> None:
    """批量抓取并原子写入 cache（校验 TTL 与缓存完整性）。"""
    ok = 0
    fail = 0

    for i, sid in enumerate(ids):
        url = f"https://movie.douban.com/subject/{sid}/"
        print(f"[{i + 1}/{len(ids)}] {kind}/{sid} ...", end=" ", flush=True)

        cp = cache_path(kind, sid)
        if cp.exists():
            try:
                existing = json.loads(cp.read_text(encoding="utf-8"))
                if is_cache_fresh_and_valid(existing, sid):
                    print("✅ 已缓存 (跳过)")
                    ok += 1
                    continue
            except (OSError, json.JSONDecodeError):
                pass

        nav = call("navigate", {"url": url}, timeout=NAV_TIMEOUT)
        final_url = str(nav.get("final_url") or "")
        if nav.get("ok") is False or not final_url:
            print(f"❌ navigate: {nav.get('error', 'unknown')}")
            fail += 1
            continue
        if f"/subject/{sid}/" not in final_url:
            print(f"❌ 页面重定向/拦截: {final_url}")
            fail += 1
            continue

        if delay > 0:
            time.sleep(delay)

        eval_res = call("evaluate", {"code": EXTRACT_CODE}, timeout=EVAL_TIMEOUT)
        value = eval_res.get("value")
        if eval_res.get("ok") is False or not isinstance(value, str) or not value:
            print(f"❌ evaluate: {eval_res.get('error') or f'value={value}'}")
            fail += 1
            continue

        try:
            raw = json.loads(value)
        except (TypeError, json.JSONDecodeError) as exc:
            print(f"❌ JSON parse: {exc}")
            fail += 1
            continue

        payload = build_movie_payload(sid, raw) if kind == "movie" else build_tv_payload(sid, raw)
        if not payload.get("title"):
            print("❌ 解析失败 (无 title)")
            fail += 1
            continue

        write_cache(kind, sid, payload)
        print(f"✅ {payload['title']}")
        ok += 1

    print(f"\n完成: {ok} 成功, {fail} 失败")


def get_failed_ids_from_report(report_path: Path | None = None) -> dict[str, list[str]]:
    """从 build_report.json 按分类提取 403 失败的样本 ID（修复对 int 调用 len 的 Bug）。"""
    target_report = report_path if report_path is not None else BUILD_REPORT
    if not target_report.exists():
        print(f"找不到 {target_report}")
        return {}

    report = json.loads(target_report.read_text(encoding="utf-8"))
    result: dict[str, list[str]] = {}

    for cat in report.get("categories", []):
        fb = cat.get("fallback_summary", {})
        if not isinstance(fb, dict) or fb.get("total", 0) == 0:
            continue
        raw_by_status = fb.get("byStatus", {})
        by_status = dict(raw_by_status) if isinstance(raw_by_status, (dict, list)) else {}
        if "403" in by_status:
            cat_id = str(cat.get("id") or "unknown")
            ids = [str(x) for x in (fb.get("sampleIds") or []) if str(x).strip()]
            raw_count = by_status["403"]
            count_label = len(raw_count) if isinstance(raw_count, (list, tuple, set, dict)) else raw_count
            if ids:
                result[cat_id] = ids
                print(f"[{cat_id}] 403 失败: {count_label} 个，样本: {', '.join(ids[:5])}...")

    return result


def group_failed_ids_by_kind(failed_by_category: dict[str, list[str]]) -> dict[str, list[str]]:
    """按分类 kind 将失败 ID 分组为 ``{'movie': [...], 'tv': [...]}``（去重保序）。"""
    grouped: dict[str, list[str]] = {"movie": [], "tv": []}
    for cat_id, ids in failed_by_category.items():
        kind = resolve_category_kind(cat_id)
        for sid in ids:
            clean = str(sid).strip()
            if clean and clean not in grouped[kind]:
                grouped[kind].append(clean)
    return grouped


def main() -> int:
    ap = argparse.ArgumentParser(description="豆瓣详情缓存补充工具 (BrowserSkill)")
    ap.add_argument("--kind", choices=["movie", "tv"], default="movie")
    ap.add_argument("--ids", nargs="*", help="豆瓣 subject ID 列表")
    ap.add_argument("--file", help="从文件读取 ID（每行一个）")
    ap.add_argument("--report", action="store_true", help="从 build_report.json 按分类 kind 提取失败 ID 并抓取")
    ap.add_argument("--delay", type=float, default=2.0, help="请求间隔(秒)")
    ap.add_argument("--skip-daemon-check", action="store_true", help="跳过 daemon 预检")
    args = ap.parse_args()

    if not args.skip_daemon_check and not check_daemon():
        return 1

    try:
        if args.file:
            ids = [x.strip() for x in Path(args.file).read_text(encoding="utf-8").split() if x.strip()]
            print(f"从 {args.file} 读取 {len(ids)} 个 ID")
            scrape_ids(ids, args.kind, args.delay)
        elif args.report:
            failed = get_failed_ids_from_report()
            if not failed:
                print("没有发现 403 失败记录")
                return 0
            grouped = group_failed_ids_by_kind(failed)
            for kind, ids in grouped.items():
                if not ids:
                    continue
                print(f"\n[{kind}] 共 {len(ids)} 个失败 ID，开始抓取...")
                scrape_ids(ids, kind, args.delay)
        elif args.ids:
            scrape_ids(args.ids, args.kind, args.delay)
        else:
            ap.print_help()
    finally:
        close = close_client()
        if close.get("stopped"):
            print(f"BrowserSkill session 已关闭: {', '.join(close['stopped'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
