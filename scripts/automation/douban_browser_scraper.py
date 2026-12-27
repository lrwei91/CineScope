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
import math
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from douban_probe_404 import AccessBlocked, access_denied  # noqa: E402
from douban_common import (  # noqa: E402
    DEFAULT_SUBJECT_CACHE_TTL_DAYS,
    assert_staging_output_root,
    atomic_write_json,
    extract_douban_subject_id_from_url,
    has_explicit_output_root,
    is_ascii_digits,
    is_subject_cache_fresh,
    resolve_category_kind,
    resolve_output_root,
    resolve_path_under_root,
    resolve_project_root,
    resolve_subject_cache_dir,
    safe_urljoin,
)

SCHEMA_VERSION = 2
CACHE_TTL_DAYS = DEFAULT_SUBJECT_CACHE_TTL_DAYS
NAV_TIMEOUT = 60
EVAL_TIMEOUT = 20

# 仅匹配明确拦截/错误页特征，排除正常影片页顶部导航栏的“登录/注册”。
_BLOCKED_TITLES = {"登录豆瓣", "页面不存在", "404", "404 Not Found", "没有访问权限", "禁止访问", "异常请求", "访问受限"}
_BLOCKED_PAGE_MARKERS = (
    "登录豆瓣",
    "请先登录",
    "账号登录",
    "验证码",
    "安全验证",
    "滑块",
    "异常请求",
    "访问频繁",
    "操作过于频繁",
    "请求过于频繁",
    "访问受限",
    "禁止访问",
    "没有访问权限",
    "你想访问的页面不存在",
)

_MOVIE_TYPES = {"movie"}
_TV_TYPES = {"tvseries", "tvepisode"}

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


def cache_path(kind: str, subject_id: str, *, for_write: bool = False) -> Path:
    """校验纯 ASCII 数字 ID 并返回严格归属缓存根目录的路径。

    显式指定 ``CINESCOPE_OUTPUT_ROOT`` 时，``for_write=True`` 无条件强制校验独立 staging
    （拒绝指向受保护根或其子目录/符号链接逃逸，绝不静默回落正式仓库）。
    """
    if not is_ascii_digits(subject_id):
        raise ValueError(f"非法的豆瓣 subject ID: {subject_id!r}")
    sid = str(subject_id).strip()
    explicit = has_explicit_output_root()
    output_root = resolve_output_root()
    project_root = resolve_project_root()
    if for_write and explicit:
        assert_staging_output_root(output_root, project_root)
    target_dir = resolve_subject_cache_dir(
        kind,
        output_root=output_root if explicit else None,
        project_root=project_root,
        for_write=for_write,
    )
    resolved = resolve_path_under_root(target_dir, f"{sid}.json")
    if resolved is None:
        raise ValueError(f"缓存路径越界: {kind}/{sid}")
    if for_write and explicit:
        assert_staging_output_root(output_root, project_root, target_paths=(resolved,))
    return resolved


def is_cache_fresh_and_valid(
    entry: Any,
    subject_id: str,
    *,
    ttl_days: int = CACHE_TTL_DAYS,
    blocked_404_ttl_days: int = 1,
    now: datetime | None = None,
) -> bool:
    """复用共享缓存有效性规则判断结构完整度、阻断状态与 TTL。"""
    return is_subject_cache_fresh(
        entry,
        subject_id,
        ttl_days=ttl_days,
        blocked_404_ttl_days=blocked_404_ttl_days,
        now=now,
    )


def write_cache(kind: str, subject_id: str, payload: dict[str, Any]) -> None:
    p = cache_path(kind, subject_id, for_write=True)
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
  const result = {
    ld: null,
    info: '',
    rating: null,
    intro: '',
    title: '',
    url: location.href,
    bodyText: (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 600),
  };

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
    if not isinstance(rating, dict) or not rating.get("value") or rating["value"] in ("尚未", "暂无"):
        return (None, 0)
    if isinstance(rating["value"], bool):
        return (None, 0)
    try:
        v = float(rating["value"])
    except (TypeError, ValueError):
        return (None, 0)
    if not math.isfinite(v) or v <= 0 or v > 10:
        return (None, 0)
    try:
        c = int(rating.get("count", "0") or 0)
    except (TypeError, ValueError):
        c = 0
    return (v, c if c >= 0 else 0)


def _clean_name(name: str) -> str:
    """去除英文名后缀，如 '陈思诚 Sicheng Chen' -> '陈思诚'。"""
    return re.split(r"\s+[A-Z]", name)[0].strip()


def _build_payload(subject_id: str, raw: dict[str, Any], *, is_tv: bool) -> dict[str, Any]:
    ld = raw.get("ld") if isinstance(raw.get("ld"), dict) else {}
    info_text = str(raw.get("info") or "")
    rating = raw.get("rating") if isinstance(raw.get("rating"), dict) else None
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
            if not isinstance(d, dict):
                continue
            n = str(d.get("name", "")).strip()
            if n:
                directors.append({"name": _clean_name(n)})
    if not actors and ld.get("actor"):
        actors_raw = ld["actor"] if isinstance(ld["actor"], list) else []
        for a in actors_raw[:20]:
            if not isinstance(a, dict):
                continue
            n = str(a.get("name", "")).strip()
            if n:
                actors.append({"name": _clean_name(n)})

    rating_value, rating_count = _rating_or_none(rating)

    genres = ld.get("genre", [])
    if isinstance(genres, str):
        genres = [g.strip() for g in genres.split("/") if g.strip()]
    elif not isinstance(genres, list):
        genres = []

    poster_url = str(ld.get("image") or "")
    if pubdate:
        year = pubdate[0][:4] if pubdate[0] else ""
    elif is_tv and ld.get("datePublished"):
        year = str(ld["datePublished"])[:4]
    else:
        year = ""

    director_names = " ".join(d["name"] for d in directors[:2])
    actor_names = " ".join(a["name"] for a in actors[:3])
    genre_str = " ".join(str(g) for g in genres)
    parts = [p for p in [year, "/ ".join(countries) if countries else "", genre_str, director_names, actor_names] if p]
    card_subtitle = " / ".join(parts)

    media_kind = "tv" if is_tv else "movie"
    payload: dict[str, Any] = {
        "id": str(subject_id),
        "type": media_kind,
        "subtype": media_kind,
        "title": str(ld.get("name") or "").strip(),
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


def _ld_type_matches_kind(ld_type: Any, kind: str) -> bool:
    if isinstance(ld_type, str):
        types = {ld_type.strip().lower()}
    elif isinstance(ld_type, list):
        types = {str(item).strip().lower() for item in ld_type if isinstance(item, str)}
    else:
        return False
    if kind == "tv":
        return bool(types & _TV_TYPES) and not (types & _MOVIE_TYPES)
    return bool(types & _MOVIE_TYPES) and not (types & _TV_TYPES)


def _extract_explicit_ld_subject_id(value: str, final_url: str) -> str | None:
    """要求 JSON-LD 的 url/@id 本身包含明确 subject 路径，禁止空白/#fragment/?query 继承 page_url。"""
    if not isinstance(value, str):
        return None
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        return None
    raw = value.strip()
    if not raw or raw.startswith("#") or raw.startswith("?"):
        return None
    try:
        parsed = urlsplit(raw)
    except ValueError:
        return None
    if not parsed.path or parsed.path == "/":
        return None
    if parsed.scheme or parsed.netloc:
        return extract_douban_subject_id_from_url(raw)
    if not (parsed.path.startswith("/subject/") or parsed.path.startswith("/movie/subject/")):
        return None
    resolved = safe_urljoin(final_url, raw)
    return extract_douban_subject_id_from_url(resolved) if resolved is not None else None


def validate_scraped_page(
    subject_id: str,
    kind: str,
    final_url: str,
    raw: Any,
) -> tuple[dict[str, Any] | None, str | None]:
    """严格校验页面 URL、JSON-LD url/@id 身份、@type 大类与去空白标题，防错页/串类覆写缓存。"""
    if not is_ascii_digits(subject_id):
        return None, "invalid subject id"
    sid = str(subject_id).strip()
    if extract_douban_subject_id_from_url(final_url) != sid:
        return None, f"final_url mismatch: {final_url}"
    if not isinstance(raw, dict):
        return None, "raw payload is not an object"

    page_url = raw.get("url")
    if not isinstance(page_url, str) or extract_douban_subject_id_from_url(page_url) != sid:
        return None, f"page url missing or mismatch: {page_url!r}"

    title_text = str(raw.get("title") or "").strip()
    body_text = str(raw.get("bodyText") or "").strip()
    if title_text in _BLOCKED_TITLES or any(marker in title_text or marker in body_text for marker in _BLOCKED_PAGE_MARKERS):
        return None, f"blocked/error page: {title_text or 'anti-bot marker'}"

    ld = raw.get("ld")
    if not isinstance(ld, dict):
        return None, "missing valid JSON-LD object"

    if not _ld_type_matches_kind(ld.get("@type"), kind):
        return None, f"JSON-LD @type mismatch: expected {kind}, got {ld.get('@type')!r}"

    identity_values: list[str] = []
    for key in ("url", "@id"):
        if key not in ld or ld.get(key) is None:
            continue
        value = ld.get(key)
        if not isinstance(value, str):
            return None, f"invalid JSON-LD {key} type"
        ld_sid = _extract_explicit_ld_subject_id(value, final_url)
        if ld_sid != sid:
            return None, f"JSON-LD {key} mismatch or missing subject path: {value!r}"
        identity_values.append(ld_sid)

    if not identity_values:
        return None, "JSON-LD missing url/@id identity"

    ld_name = ld.get("name")
    if not isinstance(ld_name, str) or not ld_name.strip():
        return None, "empty JSON-LD title"

    payload = build_movie_payload(sid, raw) if kind == "movie" else build_tv_payload(sid, raw)
    if str(payload.get("id") or "").strip() != sid or not str(payload.get("title") or "").strip():
        return None, "payload identity check failed"
    return payload, None


def _has_fresh_cached_entry(kind: str, sid: str) -> bool:
    for for_write in (True, False):
        try:
            cp = cache_path(kind, sid, for_write=for_write)
        except ValueError:
            continue
        if not cp.exists():
            continue
        try:
            existing = json.loads(cp.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            continue
        if is_cache_fresh_and_valid(existing, sid):
            return True
    return False


def scrape_ids(ids: list[str], kind: str, delay: float = 2.0, *, stop_on_block: bool = False) -> tuple[int, int]:
    """批量抓取并原子写入 cache（staging 写输出根），返回 ``(ok_count, fail_count)``。"""
    ok = 0
    fail = 0

    for i, raw_sid in enumerate(ids):
        if not is_ascii_digits(raw_sid):
            print(f"[{i + 1}/{len(ids)}] {kind}/{raw_sid} ... ❌ 非法 subject ID", file=sys.stderr, flush=True)
            fail += 1
            continue
        sid = str(raw_sid).strip()

        url = f"https://movie.douban.com/subject/{sid}/"
        print(f"[{i + 1}/{len(ids)}] {kind}/{sid} ...", end=" ", flush=True)

        try:
            cache_path(kind, sid, for_write=True)
        except ValueError as exc:
            print(f"❌ {exc}", file=sys.stderr, flush=True)
            fail += 1
            continue

        if _has_fresh_cached_entry(kind, sid):
            print("✅ 已缓存 (跳过)")
            ok += 1
            continue

        nav = call("navigate", {"url": url}, timeout=NAV_TIMEOUT)
        final_url = str(nav.get("final_url") or "") if isinstance(nav, dict) else ""
        if stop_on_block and isinstance(nav, dict) and (access_denied(nav) or (
                final_url and extract_douban_subject_id_from_url(final_url) != sid)):
            raise AccessBlocked("豆瓣页面跳转或受限")
        if not isinstance(nav, dict) or nav.get("ok") is False or not final_url:
            print(
                f"❌ navigate: {nav.get('error', 'unknown') if isinstance(nav, dict) else 'invalid response'}",
                file=sys.stderr,
                flush=True,
            )
            fail += 1
            continue
        if extract_douban_subject_id_from_url(final_url) != sid:
            print(f"❌ 页面重定向/外域拦截: {final_url}", file=sys.stderr, flush=True)
            fail += 1
            continue

        if delay > 0:
            time.sleep(delay)

        eval_res = call("evaluate", {"code": EXTRACT_CODE}, timeout=EVAL_TIMEOUT)
        if stop_on_block and isinstance(eval_res, dict) and access_denied(eval_res):
            raise AccessBlocked("豆瓣拒绝读取页面")
        value = eval_res.get("value") if isinstance(eval_res, dict) else None
        if not isinstance(eval_res, dict) or eval_res.get("ok") is False or not isinstance(value, str) or not value:
            print(
                f"❌ evaluate: {eval_res.get('error') if isinstance(eval_res, dict) else 'invalid response'}",
                file=sys.stderr,
                flush=True,
            )
            fail += 1
            continue

        try:
            raw = json.loads(value)
        except (TypeError, json.JSONDecodeError) as exc:
            print(f"❌ JSON parse: {exc}", file=sys.stderr, flush=True)
            fail += 1
            continue

        payload, error_reason = validate_scraped_page(sid, kind, final_url, raw)
        if payload is None:
            if stop_on_block and isinstance(raw, dict) and (
                access_denied(raw) or (error_reason or "").startswith(("blocked/", "page url"))
            ):
                raise AccessBlocked("豆瓣页面受限")
            print(f"❌ 校验失败 ({error_reason})，保留旧缓存", file=sys.stderr, flush=True)
            fail += 1
            continue

        write_cache(kind, sid, payload)
        print(f"✅ {payload['title']}")
        ok += 1

    print(f"\n完成: {ok} 成功, {fail} 失败")
    return ok, fail


def resolve_build_report_path(report_path: Path | None = None) -> Path:
    """报告路径优先读 ``CINESCOPE_OUTPUT_ROOT``，不存在时回退 ``PROJECT_ROOT``。"""
    if report_path is not None:
        return report_path
    output_report = resolve_output_root() / "json" / "build_report.json"
    if output_report.is_file():
        return output_report
    return resolve_project_root() / "json" / "build_report.json"


def _extract_403_ids(fb: dict[str, Any], cat_id: str) -> tuple[list[str], int | str]:
    """按状态提取 403 样本 ID，防止把混合 404 的 legacy sampleIds 全部误标为 403。"""
    raw_by_status = fb.get("byStatus")
    by_status: dict[str, Any] = {}
    if isinstance(raw_by_status, dict):
        by_status = dict(raw_by_status)
    elif isinstance(raw_by_status, list):
        for entry in raw_by_status:
            if isinstance(entry, (list, tuple)) and len(entry) == 2:
                by_status[str(entry[0])] = entry[1]
    if "403" not in by_status:
        return [], 0

    raw_count = by_status["403"]
    count_label: int | str = len(raw_count) if isinstance(raw_count, (list, tuple, set, dict)) else raw_count

    sample_by_status = fb.get("sampleIdsByStatus")
    if isinstance(sample_by_status, dict) and isinstance(sample_by_status.get("403"), list):
        candidates = sample_by_status["403"]
    elif isinstance(raw_count, list):
        candidates = raw_count
    elif set(by_status.keys()) == {"403"} and isinstance(fb.get("sampleIds"), list):
        candidates = fb["sampleIds"]
    else:
        print(
            f"[{cat_id}] fallback_summary 含多状态 ({sorted(by_status.keys())}) 且缺 403 专属样本列表，跳过以免混入非 403 ID",
            file=sys.stderr,
        )
        return [], count_label

    clean_ids = [str(x).strip() for x in candidates if is_ascii_digits(x)]
    return clean_ids, count_label


def get_failed_ids_from_report(report_path: Path | None = None) -> dict[str, list[str]]:
    """从 build_report.json 按分类提取 403 失败的合法数字 ID。"""
    target_report = resolve_build_report_path(report_path)
    if not target_report.exists():
        print(f"找不到 {target_report}", file=sys.stderr)
        return {}

    report = json.loads(target_report.read_text(encoding="utf-8"))
    result: dict[str, list[str]] = {}

    for cat in report.get("categories", []):
        if not isinstance(cat, dict):
            continue
        fb = cat.get("fallback_summary", {})
        if not isinstance(fb, dict) or fb.get("total", 0) == 0:
            continue
        cat_id = str(cat.get("id") or "unknown")
        ids, count_label = _extract_403_ids(fb, cat_id)
        if ids:
            result[cat_id] = ids
            print(f"[{cat_id}] 403 失败: {count_label} 个，样本: {', '.join(ids[:5])}...")

    return result


def group_failed_ids_by_kind(failed_by_category: dict[str, list[str]]) -> dict[str, list[str]]:
    """按分类 kind 将失败 ID 分组为 ``{'movie': [...], 'tv': [...]}``（去重保序，仅保留合法 ASCII 数字 ID）。"""
    grouped: dict[str, list[str]] = {"movie": [], "tv": []}
    for cat_id, ids in failed_by_category.items():
        kind = resolve_category_kind(cat_id)
        for sid in ids:
            if is_ascii_digits(sid):
                clean = str(sid).strip()
                if clean not in grouped[kind]:
                    grouped[kind].append(clean)
    return grouped


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="豆瓣详情缓存补充工具 (BrowserSkill)")
    ap.add_argument("--kind", choices=["movie", "tv"], default="movie")
    ap.add_argument("--ids", nargs="*", help="豆瓣 subject ID 列表")
    ap.add_argument("--file", help="从文件读取 ID（每行一个）")
    ap.add_argument("--report", action="store_true", help="从 build_report.json 按分类 kind 提取失败 ID 并抓取")
    ap.add_argument("--delay", type=float, default=2.0, help="请求间隔(秒)")
    ap.add_argument("--stop-on-block", action="store_true", help="遇到登录、验证或拦截页停止本批")
    ap.add_argument("--skip-daemon-check", action="store_true", help="跳过 daemon 预检")
    args = ap.parse_args(argv)

    if not args.skip_daemon_check and not check_daemon():
        return 1

    total_ok = 0
    total_fail = 0
    try:
        if args.file:
            file_path = Path(args.file)
            if not file_path.is_file():
                print(f"找不到 ID 文件: {file_path}", file=sys.stderr)
                return 1
            ids = [x.strip() for x in file_path.read_text(encoding="utf-8").split() if x.strip()]
            print(f"从 {args.file} 读取 {len(ids)} 个 ID")
            total_ok, total_fail = scrape_ids(ids, args.kind, args.delay, stop_on_block=args.stop_on_block)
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
                ok, fail = scrape_ids(ids, kind, args.delay, stop_on_block=args.stop_on_block)
                total_ok += ok
                total_fail += fail
        elif args.ids:
            total_ok, total_fail = scrape_ids(args.ids, args.kind, args.delay, stop_on_block=args.stop_on_block)
        else:
            ap.print_help()
            return 0
    except AccessBlocked as exc:
        print(str(exc), file=sys.stderr)
        return 4
    finally:
        close = close_client()
        if close.get("stopped"):
            print(f"BrowserSkill session 已关闭: {', '.join(close['stopped'])}")

    if total_ok == 0 and total_fail > 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
