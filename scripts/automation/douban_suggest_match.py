#!/usr/bin/env python3
"""给缺豆瓣链接的条目补链、补豆瓣封面。

流程（只处理缺链条目）：
1. 按片名/原名/别名跨查询汇总候选并做顺序无关全局评分
2. 规范化标题全等 + 严格 4 位有效年份 ±1 + 明确影视类型一致 + 季号不冲突 + 全局唯一最高置信候选才算命中
3. 命中 → 成组写入/清理顶层与首季豆瓣链接/核验/评分/计数，逐跳校验重定向下载合法豆瓣图床封面
4. 未命中且全部查询无损坏行/异常响应 → 写入 30 天可过期负缓存
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from browser_skill_loader import BrowserSkillUnavailable, load_browser_skill_client  # noqa: E402
from douban_common import (  # noqa: E402
    DEFAULT_DOUBAN_MATCH_BUDGET,
    KIND_BY_CATEGORY as COMMON_KIND_BY_CATEGORY,
    assert_staging_output_root,
    atomic_write_bytes,
    atomic_write_json,
    ensure_season_zero,
    extract_douban_subject_id_from_url,
    extract_verified_douban_subject_id,
    has_control_chars,
    has_explicit_output_root,
    is_allowed_doubanio_url,
    is_ascii_digits,
    is_valid_image_bytes,
    resolve_output_root,
    resolve_path_under_root,
    resolve_project_root,
    resolve_project_suggest_cache_path,
    resolve_suggest_cache_path,
    safe_urljoin,
    sanitize_suggest_cache,
    season_zero,
)

OUTPUT_ROOT = resolve_output_root()
_INITIAL_OUTPUT_ROOT = OUTPUT_ROOT


def _active_roots() -> tuple[Path, Path, bool]:
    """返回 ``(output_root, project_root, is_explicit_output)``。

    仅在显式指定 ``CINESCOPE_OUTPUT_ROOT`` 或单测显式覆写 ``OUTPUT_ROOT`` 时视为显式输出根，
    未设置时保持默认项目根直写模式，不误触发 staging 报错。
    """
    project_root = resolve_project_root()
    if OUTPUT_ROOT != _INITIAL_OUTPUT_ROOT:
        return OUTPUT_ROOT.resolve(), project_root, True
    if has_explicit_output_root():
        return resolve_output_root(), project_root, True
    return project_root, project_root, False

KIND_BY_CATEGORY: dict[str, str] = {
    category: kind for category, kind in COMMON_KIND_BY_CATEGORY.items() if category != "douban_top250"
}
DEFAULT_CATEGORIES = "movie_cn,tv_cn,tv_jp,tv_kr,tv_us"

DOUBAN_MOBILE_ORIGIN = "https://m.douban.com"
DOUBAN_MOBILE_ANCHOR = "/movie/"
SUBJECT_URL = "https://movie.douban.com/subject/{sid}/"
DOUBAN_POSTER_URL = "https://img9.doubanio.com/view/photo/m_ratio_poster/public/p{pid}.jpg"
MAX_POSTER_REDIRECTS = 3

CURL_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

_SEASON_PATTERN = re.compile(
    r"(?:第\s*([0-9]+|[一二三四五六七八九十]+)\s*季|season\s*([0-9]+)|s([0-9]{1,2}))$",
    re.IGNORECASE,
)
SEASON_SUFFIX = re.compile(
    r"(?:第\s*[0-9一二三四五六七八九十]+\s*季|season\s*\d+|s\d{1,2})$", re.IGNORECASE
)
PUNCTUATION = re.compile(r"[\s:：·•'\"’“”.,，、!！?？\-—–_()（）\[\]【】]")
POSTER_ID = re.compile(r"/p([0-9]+)\.jpg")
_ONLY_FOUR_DIGITS = re.compile(r"^([0-9]{4})$")
_ISO_DATE = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})$")
_YEAR_MONTH = re.compile(r"^([0-9]{4})-([0-9]{2})$")
_CN_YEAR = re.compile(r"^([0-9]{4})年")

_CN_DIGIT = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
_NON_MEDIA_TYPES = {
    "book",
    "music",
    "game",
    "celebrity",
    "person",
    "doulist",
    "group",
    "note",
    "topic",
    "event",
    "review",
    "photo_album",
    "status",
    "user",
    "podcast",
}
DOUBAN_SYNC_FIELDS = (
    "douban_link_google",
    "douban_link_verified",
    "douban_rating",
    "rating_count",
    "rating_star_count",
)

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


def _parse_cn_numeral(text: str) -> int | None:
    if not text:
        return None
    if is_ascii_digits(text):
        val = int(text)
        return val if val > 0 else None
    if text == "十":
        return 10
    if len(text) == 1 and text in _CN_DIGIT:
        return _CN_DIGIT[text]
    if text.startswith("十") and len(text) == 2 and text[1] in _CN_DIGIT:
        return 10 + _CN_DIGIT[text[1]]
    if text.endswith("十") and len(text) == 2 and text[0] in _CN_DIGIT:
        return _CN_DIGIT[text[0]] * 10
    if len(text) == 3 and text[1] == "十" and text[0] in _CN_DIGIT and text[2] in _CN_DIGIT:
        return _CN_DIGIT[text[0]] * 10 + _CN_DIGIT[text[2]]
    return None


def extract_season_number(value: Any) -> int | None:
    """从规范化标题末尾提取明确季号（如 第一季/Season 2/S03）。"""
    key = normalize_title(value)
    if not key:
        return None
    match = _SEASON_PATTERN.search(key)
    if not match:
        return None
    raw = match.group(1) or match.group(2) or match.group(3)
    return _parse_cn_numeral(raw)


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


def parse_candidate_year(value: Any) -> int | None:
    """严格解析候选年份：仅接受 4 位数字 ``YYYY`` 或合法 ISO 日期 ``YYYY-MM-DD``。"""
    if isinstance(value, bool) or value is None:
        return None
    text = str(value).strip()
    if _ONLY_FOUR_DIGITS.fullmatch(text):
        year = int(text)
        return year if 1900 <= year <= 2100 else None
    if _ISO_DATE.fullmatch(text):
        try:
            parsed = date.fromisoformat(text)
        except ValueError:
            return None
        return parsed.year if 1900 <= parsed.year <= 2100 else None
    return None


def parse_valid_year(value: Any) -> int | None:
    """解析条目日期中的有效四位年份（1900–2100），拒绝 ``2026-invalid`` / ``20260`` 等脏值。"""
    if isinstance(value, bool) or value is None:
        return None
    text = str(value).strip()
    cand_year = parse_candidate_year(text)
    if cand_year is not None:
        return cand_year
    ym_match = _YEAR_MONTH.fullmatch(text)
    if ym_match:
        year, month = int(ym_match.group(1)), int(ym_match.group(2))
        if 1900 <= year <= 2100 and 1 <= month <= 12:
            return year
        return None
    cn_match = _CN_YEAR.match(text)
    if cn_match:
        year = int(cn_match.group(1))
        return year if 1900 <= year <= 2100 else None
    return None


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


def _safe_rating(raw_rating: Any) -> float | None:
    """严格限定豆瓣评分有效区间 ``(0, 10]``，拒绝 bool、NaN/Inf、超范围值。"""
    if isinstance(raw_rating, dict):
        value = raw_rating.get("value")
    elif isinstance(raw_rating, (int, float)) and not isinstance(raw_rating, bool):
        value = raw_rating
    else:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    numeric = float(value)
    if not math.isfinite(numeric) or numeric <= 0 or numeric > 10:
        return None
    return numeric


_ERROR_KEYS = ("error", "banned", "code", "msg", "message")
_MEDIA_TYPES = {"movie", "tv"}


def _has_business_error(obj: dict[str, Any]) -> bool:
    return any(obj.get(key) not in (None, False, "", 0, "0") for key in _ERROR_KEYS)


def _classify_search_item(entry: Any) -> tuple[dict[str, Any] | None, str]:
    """逐行区分合法影视候选 / 合法非影视结果 / 损坏或业务异常行。

    先校验行及 ``target`` 业务错误，再过滤合法无错的非影视结果；
    影视候选要求有效 4 位年份，缺失/空/非法年份均标记为异常行防止误写 30 天负缓存。
    """
    if not isinstance(entry, dict):
        return None, "error"
    if _has_business_error(entry):
        return None, "error"

    target = entry.get("target")
    if target is not None and not isinstance(target, dict):
        return None, "error"
    if isinstance(target, dict) and _has_business_error(target):
        return None, "error"

    target_type = str(entry.get("target_type") or "").strip().lower()
    if target_type in _NON_MEDIA_TYPES:
        return None, "non_media"
    if target_type not in _MEDIA_TYPES:
        return None, "error"

    if not isinstance(target, dict):
        return None, "error"

    t_id_raw = target.get("id")
    outer_id_raw = entry.get("target_id")
    has_t_id = t_id_raw is not None and (not isinstance(t_id_raw, str) or t_id_raw != "")
    has_outer_id = outer_id_raw is not None and (not isinstance(outer_id_raw, str) or outer_id_raw != "")
    if has_t_id and not is_ascii_digits(t_id_raw):
        return None, "error"
    if has_outer_id and not is_ascii_digits(outer_id_raw):
        return None, "error"
    if has_t_id and has_outer_id and str(t_id_raw).strip() != str(outer_id_raw).strip():
        return None, "error"

    if not has_t_id and not has_outer_id:
        return None, "error"
    subject_id = str(t_id_raw if has_t_id else outer_id_raw).strip()
    title = target.get("title")
    if not isinstance(title, str) or not title.strip():
        return None, "error"

    raw_year = target.get("year")
    if parse_candidate_year(raw_year) is None:
        return None, "error"

    return {
        "id": subject_id,
        "title": title.strip(),
        "year": str(raw_year).strip(),
        "type": target_type,
        "img": str(target.get("cover_url") or ""),
        "rating": _safe_rating(target.get("rating")),
        "episode": str(target.get("episodes_count") or ""),
    }, "ok"


def candidate_from_search(entry: dict[str, Any]) -> dict[str, Any] | None:
    """把 rexxar 搜索结果摊平成匹配用的候选结构，严格校验 ID 一致性与有效评分。"""
    candidate, status = _classify_search_item(entry)
    return candidate if status == "ok" else None


def _seasons_compatible(item: dict[str, Any], kind: str, candidate: dict[str, Any]) -> bool:
    cand_season = extract_season_number(candidate.get("title")) or extract_season_number(candidate.get("sub_title"))
    title_season = extract_season_number(item_title(item, kind)) or extract_season_number(item_original_title(item, kind))
    meta_season: int | None = None
    if is_tv_item(kind):
        raw_sn = season_zero(item).get("season_number")
        if isinstance(raw_sn, int) and not isinstance(raw_sn, bool) and raw_sn >= 1:
            meta_season = raw_sn

    effective_item_season = title_season if title_season is not None else meta_season
    if effective_item_season is not None and cand_season is not None and effective_item_season != cand_season:
        return False
    # 当标题或元数据明确为第 >= 2 季时，禁止匹配无季号候选（防止误配第一季）。
    if effective_item_season is not None and effective_item_season >= 2 and cand_season is None:
        return False
    return True


def score_candidate(item: dict[str, Any], kind: str, candidate: dict[str, Any]) -> int | None:
    """返回匹配得分（越小越好），None 表示不可接受。"""
    target_year = parse_valid_year(item_date(item, kind))
    candidate_year = parse_candidate_year(candidate.get("year"))
    if target_year is None or candidate_year is None:
        return None

    diff = abs(candidate_year - target_year)
    if diff > 1:
        return None

    expected_type = "tv" if is_tv_item(kind) else "movie"
    candidate_type = str(candidate.get("type") or "").strip().lower()
    if candidate_type != expected_type:
        return None

    if not _seasons_compatible(item, kind, candidate):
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
    """顺序无关的全局评分：同一 subject ID 保留最佳得分候选，全局并列最优返回 None。"""
    best_by_id: dict[str, tuple[int, int, dict[str, Any]]] = {}
    anonymous_scored: list[tuple[int, int, dict[str, Any]]] = []
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        score = score_candidate(item, kind, candidate)
        if score is None:
            continue
        has_episode = bool(str(candidate.get("episode") or "").strip())
        tie_break = 0 if (is_tv_item(kind) == has_episode) else 1
        rank = (score, tie_break)
        cid = str(candidate.get("id") or "").strip()
        if cid:
            prev = best_by_id.get(cid)
            if prev is None or rank < (prev[0], prev[1]):
                best_by_id[cid] = (score, tie_break, candidate)
        else:
            anonymous_scored.append((score, tie_break, candidate))

    scored = list(best_by_id.values()) + anonymous_scored
    if not scored:
        return None
    scored.sort(key=lambda entry: (entry[0], entry[1], str(entry[2].get("id") or "")))
    if len(scored) > 1 and (scored[0][0], scored[0][1]) == (scored[1][0], scored[1][1]):
        return None
    return scored[0][2]


def is_cached_match_valid(item: dict[str, Any], kind: str, cached: Any) -> bool:
    """复用旧正缓存前重验链接、原始 ASCII 数字 ID、标题、严格年份、类型与季号一致性。"""
    if not isinstance(cached, dict) or cached.get("status") != "matched":
        return False
    raw_sid = cached.get("subject_id")
    if not is_ascii_digits(raw_sid):
        return False
    subject_id = str(raw_sid).strip()
    link_sid = extract_douban_subject_id_from_url(cached.get("link"))
    if link_sid != subject_id:
        return False
    expected_type = "tv" if is_tv_item(kind) else "movie"
    cached_type = str(cached.get("type") or "").strip().lower()
    if cached_type != expected_type:
        return False
    candidate = {
        "id": subject_id,
        "title": cached.get("title"),
        "year": cached.get("year"),
        "type": cached_type,
    }
    return score_candidate(item, kind, candidate) is not None


def poster_id_from_cover(cover_url: str) -> str:
    match = POSTER_ID.search(str(cover_url or ""))
    return match.group(1) if match else ""


def is_allowed_poster_url(url: str) -> bool:
    """仅允许无控制字符、无 userinfo、默认端口、无分号参数的 HTTPS ``*.doubanio.com`` 地址。"""
    return is_allowed_doubanio_url(url)


def poster_candidates(cover_url: str) -> list[str]:
    """优先用 p-id 拼标准规格，拿不到再退回合法的原始豆瓣封面地址。"""
    pid = poster_id_from_cover(cover_url)
    urls: list[str] = []
    if pid and is_ascii_digits(pid):
        urls.append(DOUBAN_POSTER_URL.format(pid=pid))
    if cover_url and is_allowed_poster_url(str(cover_url)):
        urls.append(str(cover_url))
    return urls


def parse_search_batch_entry(entry: Any) -> tuple[list[dict[str, Any]] | None, bool]:
    """严格区分单查询真实空结果与损坏行/业务异常响应。

    任一损坏行、错误对象或 ID 冲突行都会令整条查询标记为 ``is_error=True``，
    绝不折成空数组以防写入 30 天负缓存；合法非影视结果（如书籍/音乐）安全忽略。
    """
    if not isinstance(entry, dict):
        return None, True
    if entry.get("status") != 200:
        return None, True
    if entry.get("error") or entry.get("parse_error") or entry.get("banned") or entry.get("invalid_shape"):
        return None, True
    if _has_business_error(entry):
        return None, True
    subjects_obj = entry.get("subjects")
    if subjects_obj is not None:
        if not isinstance(subjects_obj, dict) or _has_business_error(subjects_obj):
            return None, True
    raw_items = entry.get("items")
    if not isinstance(raw_items, list):
        return None, True

    candidates: list[dict[str, Any]] = []
    for raw_item in raw_items:
        candidate, status = _classify_search_item(raw_item)
        if status == "error":
            return None, True
        if status == "ok" and candidate is not None:
            candidates.append(candidate)
    return candidates, False


# ---------------------------------------------------------------- 缓存


def _default_cache_paths(*, for_write: bool = False) -> tuple[Path, Path]:
    output_root, project_root, explicit = _active_roots()
    write_path = resolve_suggest_cache_path(
        output_root=output_root if explicit else None,
        project_root=project_root,
        for_write=for_write,
    )
    project_cache = resolve_project_suggest_cache_path(project_root)
    read_path = write_path if write_path.is_file() else project_cache
    return read_path, write_path


def load_cache(path: Path | None = None) -> dict[str, Any]:
    if path is not None:
        target = Path(path)
    else:
        target, _ = _default_cache_paths(for_write=False)
    if not target.exists():
        return {}
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        return sanitize_suggest_cache(data)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return {}


def save_cache(cache: dict[str, Any], path: Path | None = None) -> None:
    output_root, project_root, explicit = _active_roots()
    if path is not None:
        target = Path(path)
    else:
        _, target = _default_cache_paths(for_write=True)
    if explicit:
        assert_staging_output_root(output_root, project_root, target_paths=(target,))
    atomic_write_json(target, sanitize_suggest_cache(cache), indent=2, ensure_ascii=False, sort_keys=True)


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
      if (parseError || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
        out[q] = {status: resp.status, banned: '', items: null, parse_error: true, invalid_shape: true, error: 'invalid json'};
        continue;
      }
      const isErrCode = (v) => v !== undefined && v !== null && v !== false && v !== '' && v !== 0 && v !== '0';
      const code = payload.code;
      const errMsg = payload.error || payload.msg || payload.message || '';
      const subjectsObj = payload.subjects;
      const hasSubjects = subjectsObj && typeof subjectsObj === 'object' && !Array.isArray(subjectsObj) && Array.isArray(subjectsObj.items);
      const subjCode = hasSubjects ? subjectsObj.code : undefined;
      const subjBanned = hasSubjects ? (subjectsObj.banned || '') : '';
      const subjErr = hasSubjects ? (subjectsObj.error || subjectsObj.msg || subjectsObj.message || '') : '';
      if (isErrCode(code) || payload.banned || errMsg || !hasSubjects || isErrCode(subjCode) || subjBanned || subjErr) {
        const finalCode = isErrCode(code) ? code : (isErrCode(subjCode) ? subjCode : 0);
        const finalErr = errMsg || subjErr || (finalCode ? ('api code ' + finalCode) : (!hasSubjects ? 'missing subjects.items' : ''));
        out[q] = {status: resp.status, code: finalCode, banned: payload.banned || subjBanned, msg: errMsg || subjErr, items: null, invalid_shape: !hasSubjects, error: finalErr};
        continue;
      }
      out[q] = {status: resp.status, code: 0, banned: '', items: payload.subjects.items};
    } catch (error) {
      out[q] = {status: 0, banned: '', items: null, error: String(error)};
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

    def __init__(
        self,
        delay_ms: int = 450,
        batch_size: int = 10,
        count: int = 10,
        max_retries: int = 2,
    ) -> None:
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
            except (OSError, RuntimeError, TimeoutError, ValueError, BrowserSkillUnavailable) as exc:
                print(f"⚠ 关闭旧 BrowserSkill 会话失败: {type(exc).__name__}: {exc}", file=sys.stderr)
        self._client = None
        self.__enter__()

    def __exit__(self, *exc_info: Any) -> None:
        if self._client is not None:
            try:
                self._client.stop()
            except (OSError, RuntimeError, TimeoutError, ValueError, BrowserSkillUnavailable) as exc:
                print(f"⚠ 关闭 BrowserSkill 会话失败: {type(exc).__name__}: {exc}", file=sys.stderr)
            finally:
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
                except (OSError, RuntimeError, TimeoutError, ValueError, BrowserSkillUnavailable) as exc:
                    print(f"⚠ bsk evaluate 重试 ({attempt + 1}/{self.max_retries + 1}): {exc}", file=sys.stderr)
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
            canary_items, canary_err = parse_search_batch_entry(payload.get(CANARY_QUERY))
            if canary_err or not canary_items:
                raise MatchError(
                    "豆瓣搜索金丝雀在本批无结果，判定限流；本轮不写未命中缓存，稍后重试"
                )
            for query in chunk:
                candidates, is_error = parse_search_batch_entry(payload.get(query))
                if is_error or candidates is None:
                    query_errors.add(query)
                    out[query] = []
                else:
                    out[query] = candidates
        self.last_query_errors = query_errors
        return out


# ---------------------------------------------------------------- 封面


def _parse_http_status_and_location(raw_headers: str) -> tuple[int, str | None]:
    blocks = [b for b in re.split(r"\r?\n\r?\n", raw_headers.strip()) if b.strip()]
    if not blocks:
        return 0, None
    last = blocks[-1].splitlines()
    status_match = re.match(r"^HTTP/\S+\s+([0-9]{3})\b", last[0].strip())
    status = int(status_match.group(1)) if status_match else 0
    location: str | None = None
    for line in last[1:]:
        if ":" in line:
            name, value = line.split(":", 1)
            if name.strip().lower() == "location":
                location = value.strip()
    return status, location


def _curl_bytes(url: str, referer: str, retries: int = 2) -> bytes | None:
    """下载豆瓣图床封面（禁止自动跟随，上限 3 跳逐跳安全解析并校验 HTTPS *.doubanio.com）。"""
    for attempt in range(retries + 1):
        current_url = url
        with tempfile.TemporaryDirectory(prefix="cinescope-poster-") as tmp_dir:
            header_path = Path(tmp_dir) / "headers.txt"
            body_path = Path(tmp_dir) / "body.bin"
            for _hop in range(MAX_POSTER_REDIRECTS + 1):
                if not is_allowed_poster_url(current_url):
                    return None
                try:
                    result = subprocess.run(
                        [
                            "curl",
                            "-sS",
                            "-m",
                            "25",
                            "-A",
                            CURL_UA,
                            "-H",
                            f"Referer: {referer}",
                            "-D",
                            str(header_path),
                            "-o",
                            str(body_path),
                            current_url,
                        ],
                        capture_output=True,
                        timeout=40,
                    )
                except (OSError, subprocess.SubprocessError):
                    break
                if result.returncode != 0 or not header_path.is_file():
                    break
                status, location = _parse_http_status_and_location(
                    header_path.read_text(encoding="utf-8", errors="replace")
                )
                if status in {301, 302, 303, 307, 308}:
                    if not location:
                        return None
                    next_url = safe_urljoin(current_url, location)
                    if next_url is None or not is_allowed_poster_url(next_url):
                        return None
                    current_url = next_url
                    continue
                if status == 200 and body_path.is_file():
                    blob = body_path.read_bytes()
                    if is_valid_image_bytes(blob):
                        return blob
                break
        if attempt < retries:
            time.sleep(1.0 * (attempt + 1))
    return None


def _search_roots() -> list[Path]:
    """依次返回写入根（output_root）与正式只读根（project_root，去重）。"""
    output_root, project_root, _ = _active_roots()
    roots = [output_root]
    if project_root != output_root:
        roots.append(project_root)
    return roots


def _find_existing_subject_poster(category: str, subject_id: str) -> str | None:
    """依次在 staging 与正式只读根查找已存在的合法 subject 海报，保留磁盘实际大小写文件名。"""
    if category not in KIND_BY_CATEGORY or not is_ascii_digits(subject_id):
        return None
    sid = str(subject_id).strip()
    for base_root in _search_roots():
        folder = resolve_path_under_root(base_root, "posters", "douban", category)
        if folder is None or not folder.is_dir():
            continue
        try:
            entries = sorted(folder.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            if entry.is_symlink() or not entry.is_file():
                continue
            if entry.stem != sid or entry.suffix.lower() not in _ALLOWED_POSTER_SUFFIXES:
                continue
            resolved = resolve_path_under_root(base_root, "posters", "douban", category, entry.name)
            if resolved is None or not resolved.is_file():
                continue
            try:
                if is_valid_image_bytes(resolved.read_bytes()):
                    return Path("posters", "douban", category, entry.name).as_posix()
            except OSError:
                continue
    return None


def _write_poster(relative: Path, urls: list[str], referer: str) -> str | None:
    output_root, project_root, explicit = _active_roots()
    if explicit:
        assert_staging_output_root(output_root, project_root)
    raw_target = output_root.joinpath(*relative.parts)
    if explicit:
        assert_staging_output_root(output_root, project_root, target_paths=(raw_target,))
    target = resolve_path_under_root(output_root, *relative.parts)
    if target is None:
        return None
    if explicit:
        assert_staging_output_root(output_root, project_root, target_paths=(target,))
    if target.exists() and is_valid_image_bytes(target.read_bytes()):
        return relative.as_posix()
    existing = resolve_path_under_root(project_root, *relative.parts)
    if existing is not None and existing.exists() and is_valid_image_bytes(existing.read_bytes()):
        return relative.as_posix()
    for url in urls:
        blob = _curl_bytes(url, referer)
        if blob:
            atomic_write_bytes(target, blob)
            return relative.as_posix()
    return None


def download_poster(category: str, subject_id: str, cover_url: str) -> str | None:
    if category not in KIND_BY_CATEGORY or not is_ascii_digits(subject_id):
        return None
    output_root, project_root, explicit = _active_roots()
    if explicit:
        assert_staging_output_root(output_root, project_root)
    sid = str(subject_id).strip()
    existing_poster = _find_existing_subject_poster(category, sid)
    if existing_poster is not None:
        return existing_poster
    return _write_poster(
        Path("posters") / "douban" / category / f"{sid}.jpg",
        poster_candidates(cover_url),
        "https://movie.douban.com/",
    )


# ---------------------------------------------------------------- 写回数据


def _apply_douban_fields_to_target(
    target: dict[str, Any],
    link: str,
    rating: float | None,
    poster: str | None,
) -> None:
    link_changed = target.get("douban_link_google") != link
    target["douban_link_google"] = link
    target["douban_link_verified"] = True
    target["douban_rating"] = rating if rating is not None else None
    if link_changed or rating is None:
        if "rating_count" in target:
            target["rating_count"] = None
        if "rating_star_count" in target:
            target["rating_star_count"] = None
    if poster:
        target["poster_path"] = poster


def apply_match(item: dict[str, Any], kind: str, link: str, rating: Any, poster: str | None) -> None:
    safe_rating = _safe_rating(rating)
    if is_tv_item(kind):
        season = ensure_season_zero(item)
        _apply_douban_fields_to_target(season, link, safe_rating, poster)
        _apply_douban_fields_to_target(item, link, safe_rating, poster)
    else:
        _apply_douban_fields_to_target(item, link, safe_rating, poster)


def apply_poster(item: dict[str, Any], kind: str, poster: str) -> None:
    if is_tv_item(kind):
        season = ensure_season_zero(item)
        season["poster_path"] = poster
        item["poster_path"] = poster
    else:
        item["poster_path"] = poster


# ---------------------------------------------------------------- 主流程


def repair_posters(
    category: str,
    kind: str,
    items: list[dict[str, Any]],
    cache: dict[str, Any],
    *,
    dry_run: bool,
) -> int:
    roots = _search_roots()
    repaired = 0
    for item in items:
        if not douban_link_of(item, kind):
            continue
        item_sid = extract_verified_douban_subject_id(item, kind)
        if not item_sid:
            continue
        current = poster_of(item, kind)
        if current and not current.startswith("/") and not current.startswith("http"):
            parts = Path(current).parts
            has_existing = False
            for base_root in roots:
                resolved_current = resolve_path_under_root(base_root, *parts)
                if resolved_current is not None and resolved_current.is_file():
                    try:
                        if is_valid_image_bytes(resolved_current.read_bytes()):
                            has_existing = True
                            break
                    except OSError:
                        continue
            if has_existing:
                continue
        if dry_run:
            continue
        poster = None
        cached = cache.get(f"{category}:{item.get('id')}") or {}
        if is_cached_match_valid(item, kind, cached) and str(cached.get("subject_id") or "").strip() == item_sid:
            poster = _is_valid_expected_poster(cached.get("poster"), category, item_sid)
            if poster is None:
                poster = _find_existing_subject_poster(category, item_sid)
            if poster is None and cached.get("poster_url"):
                poster = download_poster(category, item_sid, cached["poster_url"])
            if poster:
                cached["poster"] = poster
        if poster and poster != current:
            apply_poster(item, kind, poster)
            repaired += 1
    return repaired


def _sync_field_group(origin: dict[str, Any], target: dict[str, Any]) -> bool:
    changed = False
    for key in DOUBAN_SYNC_FIELDS:
        if key in origin:
            if target.get(key) != origin.get(key):
                target[key] = origin.get(key)
                changed = True
        elif key in target:
            empty_value: Any = False if key == "douban_link_verified" else None
            if target.get(key) != empty_value:
                target[key] = empty_value
                changed = True
    return changed


def sync_latest(category: str, kind: str, items: list[dict[str, Any]], *, dry_run: bool) -> int:
    """把 complete 里的豆瓣字段完整成组同步到 latest（TV 同时覆盖顶层与首季）。"""
    output_root, project_root, explicit = _active_roots()
    if not dry_run and explicit:
        assert_staging_output_root(output_root, project_root)
    latest_path = resolve_path_under_root(output_root, "json", f"{category}_latest.json")
    if latest_path is None or not latest_path.exists():
        return 0
    if not dry_run and explicit:
        assert_staging_output_root(output_root, project_root, target_paths=(latest_path,))

    payload = json.loads(latest_path.read_text(encoding="utf-8"))
    latest_items = payload.get("shows") if is_tv_item(kind) else payload.get("movies")
    if not isinstance(latest_items, list):
        return 0
    source = {str(item.get("id")): item for item in items if isinstance(item, dict)}
    updated = 0
    for item in latest_items:
        if not isinstance(item, dict):
            continue
        origin = source.get(str(item.get("id")))
        if not origin:
            continue
        changed = _sync_field_group(origin, item)
        if is_tv_item(kind):
            origin_season = season_zero(origin)
            target_season = ensure_season_zero(item)
            if _sync_field_group(origin_season, target_season):
                changed = True
        poster = poster_of(origin, kind)
        if poster and not poster.startswith("/") and poster_of(item, kind) != poster:
            if is_tv_item(kind):
                ensure_season_zero(item)["poster_path"] = poster
            item["poster_path"] = poster
            changed = True
        if changed:
            updated += 1

    metadata = payload.get("metadata")
    total_fixed = not isinstance(metadata, dict) or metadata.get("total_items") != len(latest_items)
    if total_fixed:
        if not isinstance(metadata, dict):
            payload["metadata"] = {"total_items": len(latest_items)}
        else:
            metadata["total_items"] = len(latest_items)

    if (updated or total_fixed) and not dry_run:
        atomic_write_json(latest_path, payload)
    return updated if updated else (1 if total_fixed else 0)


_ALLOWED_POSTER_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}


def _is_valid_expected_poster(poster: Any, category: str, subject_id: str) -> str | None:
    """校验正缓存海报路径无控制字符、严格归属 ``posters/douban/<category>/<subject_id>.*`` 且通过魔数校验。

    校验通过返回规范相对 POSIX 路径，否则返回 None。
    """
    if not isinstance(poster, str) or has_control_chars(poster) or "\\" in poster:
        return None
    cleaned = poster.strip()
    if not cleaned or cleaned != poster:
        return None
    parts = Path(cleaned).parts
    if len(parts) != 4 or parts[0] != "posters" or parts[1] != "douban" or parts[2] != category:
        return None
    filename = parts[3]
    stem, suffix = Path(filename).stem, Path(filename).suffix.lower()
    if stem != subject_id or suffix not in _ALLOWED_POSTER_SUFFIXES:
        return None
    for base_root in _search_roots():
        resolved = resolve_path_under_root(base_root, *parts)
        if resolved is None or not resolved.is_file():
            continue
        try:
            if not is_valid_image_bytes(resolved.read_bytes()):
                continue
            dir_names = {entry.name for entry in resolved.parent.iterdir()}
        except OSError:
            continue
        actual_name = filename
        if filename not in dir_names:
            matched_name = next((name for name in dir_names if name.lower() == filename.lower()), None)
            if matched_name is not None:
                actual_name = matched_name
        return Path("posters", "douban", category, actual_name).as_posix()
    return None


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
    output_root, project_root, explicit = _active_roots()
    if not dry_run and explicit:
        assert_staging_output_root(output_root, project_root)
    path = resolve_path_under_root(output_root, "json", f"{category}_complete.json")
    if path is None or not path.exists():
        return {"category": category, "skipped": "missing json"}
    if not dry_run and explicit:
        assert_staging_output_root(output_root, project_root, target_paths=(path,))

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
        "new_unmatched": 0,
        "budget_exhausted": False,
        "changed": False,
    }

    pending: list[tuple[dict[str, Any], str]] = []
    for item in items:
        if douban_link_of(item, kind):
            continue
        stats["missing_link"] += 1
        cache_key = f"{category}:{item.get('id')}"
        cached = cache.get(cache_key)
        if is_cached_match_valid(item, kind, cached):
            assert isinstance(cached, dict)
            cached_sid = str(cached["subject_id"]).strip()
            raw_poster = cached.get("poster")
            canonical_poster = _is_valid_expected_poster(raw_poster, category, cached_sid)
            poster: str | None = canonical_poster
            if poster is None and not dry_run:
                poster = download_poster(category, cached_sid, cached.get("poster_url") or "")
            if poster and not dry_run:
                cached["poster"] = poster
            apply_match(item, kind, cached["link"], _safe_rating(cached.get("rating")), poster)
            stats["matched"] += 1
            stats["cache_hits"] += 1
            stats["changed"] = True
            continue
        if isinstance(cached, dict) and cached.get("status") == "unmatched" and not cache_entry_expired(cached):
            stats["unmatched"] += 1
            continue
        # 0 查询条目（如单字片名无别名）在占用预算前过滤，不空耗预算也不写 30 天负缓存。
        if not build_queries(item, kind):
            stats["skipped_errors"] += 1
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
        search_results = client.search(queries) if queries else {}
        query_errors: set[str] = set(getattr(client, "last_query_errors", set()) or ())

        chosen: dict[int, dict[str, Any]] = {}
        errored_indices: set[int] = set()
        for index, (item, _key) in enumerate(pending):
            item_queries = build_queries(item, kind)
            if not item_queries:
                errored_indices.add(index)
                continue
            aggregated: list[dict[str, Any]] = []
            has_error = False
            for query in item_queries:
                if query in query_errors:
                    has_error = True
                    continue
                for candidate in search_results.get(query) or []:
                    if not isinstance(candidate, dict):
                        continue
                    if is_ascii_digits(candidate.get("id")):
                        aggregated.append(candidate)
            if has_error:
                errored_indices.add(index)
                continue
            winner = pick_best(item, kind, aggregated)
            if winner is not None:
                chosen[index] = winner

        updated_since_flush = 0
        for index, (item, cache_key) in enumerate(pending):
            candidate = chosen.get(index)
            if not candidate:
                if index in errored_indices:
                    stats["skipped_errors"] += 1
                    continue
                stats["unmatched"] += 1
                stats["new_unmatched"] += 1
                cache[cache_key] = {
                    "status": "unmatched",
                    "checked_at": datetime.now(timezone.utc).isoformat(),
                }
                updated_since_flush += 1
            else:
                subject_id = str(candidate["id"])
                link = SUBJECT_URL.format(sid=subject_id)
                rating = _safe_rating(candidate.get("rating"))
                cover_url = str(candidate.get("img") or "")
                poster = None if dry_run else download_poster(category, subject_id, cover_url)
                if poster:
                    stats["poster_from_douban"] += 1
                apply_match(item, kind, link, rating, poster)
                cache[cache_key] = {
                    "status": "matched",
                    "subject_id": subject_id,
                    "link": link,
                    "type": "tv" if is_tv_item(kind) else "movie",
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

            if not dry_run and updated_since_flush >= CACHE_FLUSH_INTERVAL:
                save_cache(cache)
                updated_since_flush = 0

    if not dry_run:
        save_cache(cache)

    metadata = payload.get("metadata")
    total_fixed = not isinstance(metadata, dict) or metadata.get("total_items") != len(items)
    if total_fixed:
        if not isinstance(metadata, dict):
            payload["metadata"] = {"total_items": len(items)}
        else:
            metadata["total_items"] = len(items)

    latest_updated = sync_latest(category, kind, items, dry_run=dry_run)
    stats["latest_synced"] = latest_updated
    if (stats["changed"] or total_fixed) and not dry_run:
        atomic_write_json(path, payload)
    return stats


THROTTLE_MARKERS = ("限流", "金丝雀", "大面积空结果", "时间预算", "封锁")


def _is_throttle_error(error: Exception) -> bool:
    text = str(error)
    return any(marker in text for marker in THROTTLE_MARKERS)


def main(argv: list[str] | None = None) -> int:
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
    parser.add_argument("--until-empty", action="store_true", help="反复小批次推进直到没有待补条目或无进展")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    categories = [value.strip() for value in args.categories.split(",") if value.strip()]
    unknown = [value for value in categories if value not in KIND_BY_CATEGORY]
    if unknown:
        print(f"未知分类: {', '.join(unknown)}", file=sys.stderr)
        return 2

    if not args.dry_run and has_explicit_output_root():
        try:
            assert_staging_output_root(resolve_output_root(), resolve_project_root())
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2

    cache = load_cache()
    total_requests = 0
    rounds = 0
    while True:
        try:
            rounds += 1
            remaining = 0
            round_progress = 0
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
                    round_progress += int(stats.get("matched", 0)) - int(stats.get("cache_hits", 0))
                    round_progress += int(stats.get("new_unmatched", 0))
                    round_progress += int(stats.get("poster_from_douban", 0))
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
        if not args.until_empty or args.dry_run or remaining == 0:
            break
        if round_progress == 0:
            print(
                json.dumps({"status": "stopped_no_progress", "round": rounds}, ensure_ascii=False),
                file=sys.stderr,
                flush=True,
            )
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
