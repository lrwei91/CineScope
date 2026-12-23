#!/usr/bin/env python3
"""给缺豆瓣链接的条目补链、补豆瓣封面。

背景：中日韩美剧历史回捞后，部分条目仅来自 TMDB，``douban_link_google`` 为空。
经 BrowserSkill 登录态 Chrome 同源 fetch ``/rexxar/api/v2/search`` 获取候选，
再以 curl 下载合法豆瓣图床封面（``m_ratio_poster`` 规格）并经魔数校验后原子落盘。

流程（只处理缺链条目）：
1. 按片名/原名/别名批量搜索候选
2. 规范化标题全等 + 有效年份 ±1 + 明确影视类型一致 + 唯一最高置信候选才算命中
3. 命中 → 写 douban_link_google / douban_rating / douban_link_verified，封面落地
4. 未命中且全部查询正常返回 → 写入 30 天可过期负缓存（网络异常/坏 JSON/缺响应绝不写负缓存）

结果写入 ``.cache/douban/suggest_matches.json``（原子替换），默认 ``--budget`` 为 150。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browser_skill_loader import BrowserSkillUnavailable, load_browser_skill_client  # noqa: E402
from douban_common import (  # noqa: E402
    DEFAULT_DOUBAN_MATCH_BUDGET,
    atomic_write_bytes,
    atomic_write_json,
    is_valid_image_bytes,
    resolve_output_root,
    resolve_project_root,
    season_zero,
)

PROJECT_ROOT = resolve_project_root()
OUTPUT_ROOT = resolve_output_root()
CACHE_DIR = PROJECT_ROOT / ".cache" / "douban"
MATCH_CACHE = CACHE_DIR / "suggest_matches.json"

KIND_BY_CATEGORY: dict[str, str] = {
    "movie_cn": "movie",
    "tv_cn": "tv",
    "tv_cn_variety": "tv",
    "tv_jp": "tv",
    "tv_kr": "tv",
    "tv_us": "tv",
}
DEFAULT_CATEGORIES = "movie_cn,tv_cn,tv_jp,tv_kr,tv_us"

DOUBAN_MOBILE_ORIGIN = "https://m.douban.com"
DOUBAN_MOBILE_ANCHOR = "/movie/"
SUBJECT_URL = "https://movie.douban.com/subject/{sid}/"
DOUBAN_POSTER_URL = "https://img9.doubanio.com/view/photo/m_ratio_poster/public/p{pid}.jpg"

CURL_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

SEASON_SUFFIX = re.compile(
    r"(?:第\s*[0-9一二三四五六七八九十]+\s*季|season\s*\d+|s\d{1,2})$", re.IGNORECASE
)
PUNCTUATION = re.compile(r"[\s:：·•'\"’“”.,，、!！?？\-—–_()（）\[\]【】]")
POSTER_ID = re.compile(r"/p(\d+)\.jpg")
FOUR_DIGIT_YEAR = re.compile(r"^(\d{4})")

CANARY_QUERY = "辐射"
BACKOFF_RAW = os.environ.get("DOUBAN_MATCH_BACKOFF_SECONDS", "60,120,180,300,300")
BATCH_BACKOFF_SECONDS = tuple(
    int(part) for part in BACKOFF_RAW.split(",") if part.strip().isdigit()
)
TIME_BUDGET_SECONDS = float(os.environ.get("DOUBAN_MATCH_TIME_BUDGET_SECONDS", "0") or 0)
DEADLINE_AT = time.monotonic() + TIME_BUDGET_SECONDS if TIME_BUDGET_SECONDS > 0 else None
SUSPECT_BATCH_SIZE = 8
SUSPECT_EMPTY_RATIO = 0.95
CACHE_FLUSH_INTERVAL = 20
UNMATCHED_TTL_DAYS = 30

SESSION_LOST_PATTERN = re.compile(
    r"session not registered|already stopped|session_idle_timeout|no such session", re.IGNORECASE
)


class MatchError(RuntimeError):
    """匹配流程的可识别异常（限流/预算/客户端错误）。"""


def _check_deadline() -> None:
    if DEADLINE_AT is not None and time.monotonic() >= DEADLINE_AT:
        raise MatchError("本轮时间预算已用尽，先跳过剩余分类")


# ---------------------------------------------------------------- 纯函数（可测试）


def normalize_title(value: Any) -> str:
    """与生成器 normalizeLookupText 一致：去控制符、标点与空格后小写。"""
    text = str(value or "")
    text = re.sub(r"[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200d\ufeff]", "", text)
    text = PUNCTUATION.sub("", text)
    return text.strip().lower()


def strip_season(key: str) -> str:
    stripped = SEASON_SUFFIX.sub("", key)
    return stripped or key


def title_key_variants(*values: Any) -> list[str]:
    keys: list[str] = []
    for value in values:
        key = normalize_title(value)
        if not key:
            continue
        for candidate in (key, strip_season(key)):
            if candidate and candidate not in keys:
                keys.append(candidate)
    return keys


def parse_valid_year(value: Any) -> int | None:
    """严格提取合法四位年份（1900–2100），缺失或非法返回 None。"""
    match = FOUR_DIGIT_YEAR.match(str(value or "").strip())
    if not match:
        return None
    year = int(match.group(1))
    return year if 1900 <= year <= 2100 else None


def is_tv_item(kind: str) -> bool:
    return kind == "tv"


def item_title(item: dict[str, Any], kind: str) -> str:
    return str((item.get("name") if is_tv_item(kind) else item.get("title")) or "")


def item_original_title(item: dict[str, Any], kind: str) -> str:
    return str(
        (item.get("original_name") if is_tv_item(kind) else item.get("original_title")) or ""
    )


def item_date(item: dict[str, Any], kind: str) -> str:
    if is_tv_item(kind):
        first = season_zero(item)
        return str(item.get("first_air_date") or first.get("air_date") or "")
    return str(item.get("release_date") or "")


def douban_link_of(item: dict[str, Any], kind: str) -> str:
    season = season_zero(item) if is_tv_item(kind) else {}
    return str(season.get("douban_link_google") or item.get("douban_link_google") or "")


def poster_of(item: dict[str, Any], kind: str) -> str:
    season = season_zero(item) if is_tv_item(kind) else {}
    return str(season.get("poster_path") or item.get("poster_path") or "")


def build_queries(item: dict[str, Any], kind: str, limit: int = 3) -> list[str]:
    values: list[Any] = [item_title(item, kind), item_original_title(item, kind)]
    aka = item.get("aka")
    if isinstance(aka, list):
        values.extend(aka[:4])
    queries: list[str] = []
    for value in values:
        text = str(value or "").strip()
        if len(text) < 2 or text in queries:
            continue
        queries.append(text)
        if len(queries) >= limit:
            break
    return queries


def candidate_from_search(entry: dict[str, Any]) -> dict[str, Any] | None:
    """把 rexxar 搜索结果摊平成匹配用的候选结构。"""
    target = (entry or {}).get("target") or {}
    subject_id = str(target.get("id") or entry.get("target_id") or "").strip()
    title = str(target.get("title") or "").strip()
    if not subject_id or not title:
        return None
    rating = (target.get("rating") or {}).get("value")
    return {
        "id": subject_id,
        "title": title,
        "year": str(target.get("year") or "")[:4],
        "type": str(entry.get("target_type") or "").strip(),
        "img": str(target.get("cover_url") or ""),
        "rating": rating if isinstance(rating, (int, float)) and rating else None,
        "episode": str(target.get("episodes_count") or ""),
    }


def score_candidate(item: dict[str, Any], kind: str, candidate: dict[str, Any]) -> int | None:
    """返回匹配得分（越小越好），None 表示不可接受。

    严格规则：标题全等 + 双方年份均为合法 4 位年份且差值 <= 1 + 明确影视类型一致。
    """
    target_year = parse_valid_year(item_date(item, kind))
    candidate_year = parse_valid_year(candidate.get("year"))
    if target_year is None or candidate_year is None:
        return None

    diff = abs(candidate_year - target_year)
    if diff > 1:
        return None

    expected_type = "tv" if is_tv_item(kind) else "movie"
    candidate_type = str(candidate.get("type") or "").strip().lower()
    if candidate_type != expected_type:
        return None

    titles = title_key_variants(
        item_title(item, kind),
        item_original_title(item, kind),
        *(item.get("aka") or [])[:6],
    )
    candidate_title = normalize_title(candidate.get("title"))
    candidate_sub = normalize_title(candidate.get("sub_title"))
    if not titles or not (candidate_title or candidate_sub):
        return None

    exact = False
    for title in titles:
        for cand in (candidate_title, strip_season(candidate_title), candidate_sub, strip_season(candidate_sub)):
            if cand and cand == title:
                exact = True
                break
        if exact:
            break
    if not exact:
        return None

    return diff


def pick_best(item: dict[str, Any], kind: str, candidates: list[dict[str, Any]]) -> dict[str, Any] | None:
    """选出唯一最高置信候选；若多个不同 subject ID 并列最优则返回 None。"""
    scored: list[tuple[int, int, dict[str, Any]]] = []
    seen_ids: set[str] = set()
    for candidate in candidates:
        score = score_candidate(item, kind, candidate)
        if score is None:
            continue
        cid = str(candidate.get("id") or "").strip()
        if cid and cid in seen_ids:
            continue
        if cid:
            seen_ids.add(cid)
        has_episode = bool(str(candidate.get("episode") or "").strip())
        tie_break = 0 if (is_tv_item(kind) == has_episode) else 1
        scored.append((score, tie_break, candidate))
    if not scored:
        return None
    scored.sort(key=lambda entry: (entry[0], entry[1]))
    if len(scored) > 1 and (scored[0][0], scored[0][1]) == (scored[1][0], scored[1][1]):
        return None
    return scored[0][2]


def poster_id_from_cover(cover_url: str) -> str:
    match = POSTER_ID.search(str(cover_url or ""))
    return match.group(1) if match else ""


def is_allowed_poster_url(url: str) -> bool:
    """仅允许 HTTPS 豆瓣图床（*.doubanio.com）默认端口地址。"""
    raw = str(url or "").strip()
    if not raw:
        return False
    try:
        parsed = urlparse(raw)
    except ValueError:
        return False
    hostname = (parsed.hostname or "").lower()
    return (
        parsed.scheme == "https"
        and parsed.port is None
        and not parsed.username
        and not parsed.password
        and (hostname == "doubanio.com" or hostname.endswith(".doubanio.com"))
    )


def poster_candidates(cover_url: str) -> list[str]:
    """优先用 p-id 拼标准规格，拿不到再退回合法的原始豆瓣封面地址。"""
    pid = poster_id_from_cover(cover_url)
    urls: list[str] = []
    if pid:
        urls.append(DOUBAN_POSTER_URL.format(pid=pid))
    if cover_url and is_allowed_poster_url(str(cover_url)):
        urls.append(str(cover_url))
    return urls


# ---------------------------------------------------------------- 缓存


def load_cache(path: Path | None = None) -> dict[str, Any]:
    target = path if path is not None else MATCH_CACHE
    if not target.exists():
        return {}
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_cache(cache: dict[str, Any], path: Path | None = None) -> None:
    target = path if path is not None else MATCH_CACHE
    atomic_write_json(target, cache, indent=2, ensure_ascii=False, sort_keys=True)


def cache_entry_expired(entry: dict[str, Any], ttl_days: int = UNMATCHED_TTL_DAYS) -> bool:
    """未命中的记录会过期重试，避免豆瓣后来补了条目却永久跳过。"""
    checked = str(entry.get("checked_at") or "")
    if not checked:
        return False
    try:
        checked_at = datetime.fromisoformat(checked.replace("Z", "+00:00"))
    except ValueError:
        return True
    if checked_at.tzinfo is None:
        checked_at = checked_at.replace(tzinfo=timezone.utc)
    age = datetime.now(timezone.utc) - checked_at
    return age.days >= ttl_days


# ---------------------------------------------------------------- BrowserSkill 通道


SEARCH_BATCH_CODE = """
(async () => {
  const queries = %s;
  const out = {};
  for (const q of queries) {
    await new Promise(r => setTimeout(r, %d));
    try {
      const url = '/rexxar/api/v2/search?q=' + encodeURIComponent(q) + '&count=%d';
      const resp = await fetch(url, {credentials: 'include', headers: {'Content-Type': 'application/json'}});
      if (resp.status !== 200) {
        return {blocked: resp.status, results: out};
      }
      const text = await resp.text();
      let payload = null;
      let parseError = false;
      try { payload = text ? JSON.parse(text) : null; } catch (e) { parseError = true; }
      if (parseError || !payload || typeof payload !== 'object') {
        out[q] = {status: resp.status, banned: '', items: [], parse_error: true, error: 'invalid json'};
        continue;
      }
      const items = (payload.subjects && payload.subjects.items) || [];
      out[q] = {status: resp.status, banned: payload.banned || '', items: items};
    } catch (error) {
      out[q] = {status: 0, banned: '', items: [], error: String(error)};
    }
  }
  return out;
})()
"""


def _import_browser_skill_client() -> Any:
    try:
        return load_browser_skill_client()
    except BrowserSkillUnavailable as exc:
        raise MatchError(str(exc)) from exc


class DoubanSearchClient:
    """基于 BrowserSkill 登录态 Chrome 的豆瓣搜索客户端。"""

    def __init__(self, delay_ms: int = 450, batch_size: int = 10, count: int = 10, max_retries: int = 2):
        self.delay_ms = delay_ms
        self.batch_size = batch_size
        self.count = count
        self.max_retries = max_retries
        self.request_count = 0
        self.last_query_errors: set[str] = set()
        self._client: Any | None = None

    def __enter__(self) -> DoubanSearchClient:
        client_cls = _import_browser_skill_client()
        self._client = client_cls()
        self._client.start()
        self._client.navigate(DOUBAN_MOBILE_ORIGIN + DOUBAN_MOBILE_ANCHOR, timeout=90)
        return self

    def restart(self) -> None:
        if self._client is not None:
            try:
                self._client.stop()
            except Exception:  # noqa: BLE001
                pass
        self._client = None
        self.__enter__()

    def __exit__(self, *exc_info: Any) -> None:
        if self._client is not None:
            try:
                self._client.stop()
            except Exception:  # pragma: no cover
                pass
            self._client = None

    def _evaluate(self, code: str, timeout: float = 120) -> Any:
        assert self._client is not None
        result = self._client.evaluate(code, timeout=timeout)
        return result.get("value") if isinstance(result, dict) else result

    def search(self, queries: list[str]) -> dict[str, list[dict[str, Any]]]:
        """批量搜索；将单查询异常记入 ``self.last_query_errors``，供调用方跳过负缓存。"""
        results = None
        for attempt, wait in enumerate((0, *BATCH_BACKOFF_SECONDS)):
            if wait:
                time.sleep(wait)
            _check_deadline()
            try:
                results = self._search_raw(queries)
                break
            except MatchError as error:
                if not _is_throttle_error(error) or attempt == len(BATCH_BACKOFF_SECONDS):
                    raise
        assert results is not None
        if len(queries) >= SUSPECT_BATCH_SIZE:
            empties = sum(1 for query in queries if not results.get(query))
            if empties / len(queries) >= SUSPECT_EMPTY_RATIO:
                raise MatchError(
                    f"搜索返回大面积空结果（{empties}/{len(queries)}），疑似限流；"
                    "本轮不写未命中缓存，稍后重试"
                )
        return results

    def _search_raw(self, queries: list[str]) -> dict[str, list[dict[str, Any]]]:
        out: dict[str, list[dict[str, Any]]] = {}
        query_errors: set[str] = set()
        for start in range(0, len(queries), self.batch_size):
            _check_deadline()
            chunk = queries[start : start + self.batch_size]
            chunk = [CANARY_QUERY, *[query for query in chunk if query != CANARY_QUERY]]
            payload = None
            for attempt in range(self.max_retries + 1):
                try:
                    payload = self._evaluate(
                        SEARCH_BATCH_CODE
                        % (json.dumps(chunk, ensure_ascii=False), self.delay_ms, self.count)
                    )
                    break
                except Exception as exc:  # noqa: BLE001
                    if attempt == self.max_retries:
                        raise MatchError(f"bsk evaluate 失败: {exc}") from exc
                    if SESSION_LOST_PATTERN.search(str(exc)):
                        self.restart()
                    else:
                        time.sleep(2.0 * (attempt + 1))
            if not isinstance(payload, dict):
                query_errors.update(chunk)
                continue
            if payload.get("blocked"):
                raise MatchError(
                    f"豆瓣搜索接口封锁（HTTP {payload['blocked']}），本批已中止，稍后重试"
                )
            self.request_count += len(chunk)
            canary_entry = payload.get(CANARY_QUERY) or {}
            canary = canary_entry.get("items") or []
            if not canary or canary_entry.get("error") or canary_entry.get("parse_error"):
                raise MatchError(
                    "豆瓣搜索金丝雀在本批无结果，判定限流；本轮不写未命中缓存，稍后重试"
                )
            for query in chunk:
                if query not in payload or not isinstance(payload.get(query), dict):
                    query_errors.add(query)
                    out[query] = []
                    continue
                entry = payload[query]
                if entry.get("status") != 200 or entry.get("error") or entry.get("parse_error") or entry.get("banned"):
                    query_errors.add(query)
                    out[query] = []
                    continue
                candidates = [candidate_from_search(item) for item in (entry.get("items") or [])]
                out[query] = [c for c in candidates if c]
        self.last_query_errors = query_errors
        return out


# ---------------------------------------------------------------- 封面


def _curl_bytes(url: str, referer: str, retries: int = 2) -> bytes | None:
    """下载豆瓣图床封面（强制校验域名、HTTP 状态与 JPEG/PNG/WebP 魔数）。"""
    if not is_allowed_poster_url(url):
        return None
    for attempt in range(retries + 1):
        try:
            result = subprocess.run(
                [
                    "curl",
                    "-fsSL",
                    "-m",
                    "25",
                    "-A",
                    CURL_UA,
                    "-H",
                    f"Referer: {referer}",
                    url,
                ],
                capture_output=True,
                timeout=40,
            )
            if result.returncode == 0 and is_valid_image_bytes(result.stdout):
                return result.stdout
        except (OSError, subprocess.SubprocessError):
            pass
        if attempt < retries:
            time.sleep(1.0 * (attempt + 1))
    return None


def _write_poster(relative: Path, urls: list[str], referer: str) -> str | None:
    target = OUTPUT_ROOT / relative
    if target.exists() and is_valid_image_bytes(target.read_bytes()):
        return relative.as_posix()
    existing = PROJECT_ROOT / relative
    if existing.exists() and is_valid_image_bytes(existing.read_bytes()):
        return relative.as_posix()
    for url in urls:
        blob = _curl_bytes(url, referer)
        if blob:
            atomic_write_bytes(target, blob)
            return relative.as_posix()
    return None


def download_poster(category: str, subject_id: str, cover_url: str) -> str | None:
    return _write_poster(
        Path("posters") / "douban" / category / f"{subject_id}.jpg",
        poster_candidates(cover_url),
        "https://movie.douban.com/",
    )


# ---------------------------------------------------------------- 写回数据


def apply_match(item: dict[str, Any], kind: str, link: str, rating: Any, poster: str | None) -> None:
    if is_tv_item(kind):
        seasons = item.setdefault("seasons", [{}])
        if not seasons or not isinstance(seasons[0], dict):
            seasons.insert(0, {})
        season = seasons[0]
        season["douban_link_google"] = link
        season["douban_link_verified"] = True
        if rating:
            season["douban_rating"] = rating
        if poster:
            season["poster_path"] = poster
            item["poster_path"] = poster
    else:
        item["douban_link_google"] = link
        item["douban_link_verified"] = True
        if rating:
            item["douban_rating"] = rating
        if poster:
            item["poster_path"] = poster


def apply_poster(item: dict[str, Any], kind: str, poster: str) -> None:
    if is_tv_item(kind):
        seasons = item.setdefault("seasons", [{}])
        if seasons and isinstance(seasons[0], dict):
            seasons[0]["poster_path"] = poster
        item["poster_path"] = poster
    else:
        item["poster_path"] = poster


# ---------------------------------------------------------------- 主流程


def repair_posters(category: str, kind: str, items: list[dict[str, Any]], cache: dict[str, Any], *, dry_run: bool) -> int:
    repaired = 0
    for item in items:
        if not douban_link_of(item, kind):
            continue
        current = poster_of(item, kind)
        if current and not current.startswith("/") and not current.startswith("http"):
            if (OUTPUT_ROOT / current).exists():
                continue
        if dry_run:
            continue
        poster = None
        cached = cache.get(f"{category}:{item.get('id')}") or {}
        if cached.get("status") == "matched" and cached.get("poster_url"):
            poster = download_poster(category, cached["subject_id"], cached["poster_url"])
            if poster:
                cached["poster"] = poster
        if poster and poster != current:
            apply_poster(item, kind, poster)
            repaired += 1
    return repaired


def sync_latest(category: str, kind: str, items: list[dict[str, Any]], *, dry_run: bool) -> int:
    """把 complete 里的豆瓣字段同步到 latest（原子写盘）。"""
    latest_path = OUTPUT_ROOT / "json" / f"{category}_latest.json"
    if not latest_path.exists():
        return 0
    payload = json.loads(latest_path.read_text(encoding="utf-8"))
    latest_items = payload.get("shows") if is_tv_item(kind) else payload.get("movies")
    if not isinstance(latest_items, list):
        return 0
    source = {str(item.get("id")): item for item in items}
    updated = 0
    for item in latest_items:
        origin = source.get(str(item.get("id")))
        if not origin:
            continue
        origin_season = season_zero(origin) if is_tv_item(kind) else {}
        target_season = season_zero(item) if is_tv_item(kind) else {}
        changed = False
        for key in ("douban_link_google", "douban_link_verified", "douban_rating"):
            value = origin_season.get(key) if is_tv_item(kind) else origin.get(key)
            if not value:
                continue
            if is_tv_item(kind):
                if target_season.get(key) != value:
                    target_season[key] = value
                    changed = True
            elif item.get(key) != value:
                item[key] = value
                changed = True
        poster = poster_of(origin, kind)
        if poster and not poster.startswith("/") and poster_of(item, kind) != poster:
            if is_tv_item(kind) and target_season:
                target_season["poster_path"] = poster
            item["poster_path"] = poster
            changed = True
        if changed:
            updated += 1
    if updated and not dry_run:
        atomic_write_json(latest_path, payload)
    return updated


def process_category(
    category: str,
    kind: str,
    client: DoubanSearchClient | None,
    cache: dict[str, Any],
    *,
    budget: int,
    dry_run: bool,
) -> dict[str, Any]:
    _check_deadline()
    path = OUTPUT_ROOT / "json" / f"{category}_complete.json"
    if not path.exists():
        return {"category": category, "skipped": "missing json"}
    payload = json.loads(path.read_text(encoding="utf-8"))
    items = payload.get("shows") if is_tv_item(kind) else payload.get("movies")
    if not isinstance(items, list):
        return {"category": category, "skipped": "unexpected json shape"}

    stats: dict[str, Any] = {
        "category": category,
        "total": len(items),
        "missing_link": 0,
        "matched": 0,
        "unmatched": 0,
        "skipped_errors": 0,
        "poster_from_douban": 0,
        "cache_hits": 0,
        "budget_exhausted": False,
        "changed": False,
    }

    pending: list[tuple[dict[str, Any], str]] = []
    for item in items:
        if douban_link_of(item, kind):
            continue
        stats["missing_link"] += 1
        cache_key = f"{category}:{item.get('id')}"
        cached = cache.get(cache_key) or {}
        if cached.get("status") == "matched":
            poster = cached.get("poster")
            if not dry_run and (not poster or not (OUTPUT_ROOT / poster).exists()):
                poster = download_poster(category, cached["subject_id"], cached.get("poster_url") or "")
                if poster:
                    cached["poster"] = poster
            apply_match(item, kind, cached["link"], cached.get("rating"), poster)
            stats["matched"] += 1
            stats["cache_hits"] += 1
            stats["changed"] = True
            continue
        if cached.get("status") == "unmatched" and not cache_entry_expired(cached):
            stats["unmatched"] += 1
            continue
        if len(pending) >= budget:
            stats["budget_exhausted"] = True
            continue
        pending.append((item, cache_key))

    repaired = repair_posters(category, kind, items, cache, dry_run=dry_run)
    if repaired:
        stats["poster_from_douban"] += repaired
        stats["changed"] = True

    if pending:
        assert client is not None
        queries: list[str] = []
        for item, _key in pending:
            for query in build_queries(item, kind):
                if query not in queries:
                    queries.append(query)
        search_results = client.search(queries)
        query_errors: set[str] = set(getattr(client, "last_query_errors", set()) or ())

        chosen: dict[int, dict[str, Any]] = {}
        errored_indices: set[int] = set()
        for index, (item, _key) in enumerate(pending):
            item_queries = build_queries(item, kind)
            if not item_queries:
                continue
            for query in item_queries:
                if query in query_errors:
                    errored_indices.add(index)
                    continue
                candidate = pick_best(item, kind, search_results.get(query) or [])
                if candidate:
                    chosen[index] = candidate
                    break

        updated_since_flush = 0
        for index, (item, cache_key) in enumerate(pending):
            candidate = chosen.get(index)
            if not candidate:
                # 若任意查询发生网络异常/坏 JSON/缺响应，绝不写入 30 天负缓存。
                if index in errored_indices:
                    stats["skipped_errors"] += 1
                    continue
                stats["unmatched"] += 1
                cache[cache_key] = {
                    "status": "unmatched",
                    "checked_at": datetime.now(timezone.utc).isoformat(),
                }
                updated_since_flush += 1
            else:
                subject_id = str(candidate["id"])
                link = SUBJECT_URL.format(sid=subject_id)
                rating = candidate.get("rating")
                cover_url = str(candidate.get("img") or "")
                poster = None if dry_run else download_poster(category, subject_id, cover_url)
                if poster:
                    stats["poster_from_douban"] += 1
                apply_match(item, kind, link, rating, poster)
                cache[cache_key] = {
                    "status": "matched",
                    "subject_id": subject_id,
                    "link": link,
                    "rating": rating,
                    "poster": poster,
                    "poster_url": cover_url,
                    "title": candidate.get("title"),
                    "year": candidate.get("year"),
                    "checked_at": datetime.now(timezone.utc).isoformat(),
                }
                stats["matched"] += 1
                stats["changed"] = True
                updated_since_flush += 1

            if updated_since_flush >= CACHE_FLUSH_INTERVAL:
                save_cache(cache)
                updated_since_flush = 0

    save_cache(cache)
    latest_updated = sync_latest(category, kind, items, dry_run=dry_run)
    stats["latest_synced"] = latest_updated
    if (stats["changed"] or latest_updated) and not dry_run:
        atomic_write_json(path, payload)
    return stats


THROTTLE_MARKERS = ("限流", "金丝雀", "大面积空结果", "时间预算", "封锁")


def _is_throttle_error(error: Exception) -> bool:
    text = str(error)
    return any(marker in text for marker in THROTTLE_MARKERS)


def main() -> int:
    parser = argparse.ArgumentParser(description="补豆瓣链接与封面")
    parser.add_argument("--categories", default=os.environ.get("CATEGORIES", DEFAULT_CATEGORIES))
    parser.add_argument(
        "--budget",
        type=int,
        default=DEFAULT_DOUBAN_MATCH_BUDGET,
        help=f"每个分类单轮最多处理条数（默认 {DEFAULT_DOUBAN_MATCH_BUDGET}）",
    )
    parser.add_argument("--delay-ms", type=int, default=2000, help="浏览器内请求间隔（毫秒）")
    parser.add_argument("--batch-size", type=int, default=10)
    parser.add_argument("--count", type=int, default=10, help="每次搜索返回候选数")
    parser.add_argument("--until-empty", action="store_true", help="反复小批次推进直到没有待补条目")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    categories = [value.strip() for value in args.categories.split(",") if value.strip()]
    unknown = [value for value in categories if value not in KIND_BY_CATEGORY]
    if unknown:
        print(f"未知分类: {', '.join(unknown)}", file=sys.stderr)
        return 2

    cache = load_cache()
    total_requests = 0
    rounds = 0
    while True:
        try:
            rounds += 1
            remaining = 0
            with DoubanSearchClient(
                delay_ms=args.delay_ms, batch_size=args.batch_size, count=args.count
            ) as client:
                for category in categories:
                    stats = process_category(
                        category,
                        KIND_BY_CATEGORY[category],
                        client,
                        cache,
                        budget=args.budget,
                        dry_run=args.dry_run,
                    )
                    if stats.get("budget_exhausted"):
                        remaining += 1
                    print(json.dumps({**stats, "round": rounds}, ensure_ascii=False), flush=True)
                total_requests += client.request_count
        except MatchError as error:
            if _is_throttle_error(error):
                print(
                    json.dumps({"status": "skipped", "reason": str(error)[:200]}, ensure_ascii=False),
                    flush=True,
                )
                return 0
            raise
        if not args.until_empty or remaining == 0:
            break
        print(
            json.dumps({"round_done": rounds, "categories_with_backlog": remaining}, ensure_ascii=False),
            flush=True,
        )
    print(
        json.dumps(
            {
                "requests": total_requests,
                "cache_entries": len(cache),
                "rounds": rounds,
                "dry_run": args.dry_run,
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
