"""豆瓣自动化工具链公共辅助模块。

集中维护路径解析、独立 staging 写入保护、严格 ASCII 数字/URL 校验、
缓存有效性判断、season[0] 安全读取、图片魔数校验、原子落盘与
BrowserSkill 懒加载调用包装。
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DOUBAN_MATCH_BUDGET = 150
DEFAULT_SUBJECT_CACHE_TTL_DAYS = 7
DEFAULT_BLOCKED_404_TTL_DAYS = 1
MAX_FUTURE_CLOCK_SKEW_SECONDS = 300

KIND_BY_CATEGORY: dict[str, str] = {
    "movie_cn": "movie",
    "douban_top250": "movie",
    "tv_cn": "tv",
    "tv_cn_variety": "tv",
    "tv_jp": "tv",
    "tv_kr": "tv",
    "tv_us": "tv",
}

_ASCII_DIGITS = re.compile(r"^[0-9]+$")
_MOVIE_SUBJECT_PATH = re.compile(r"^/subject/([0-9]+)/?$")
_MOBILE_SUBJECT_PATH = re.compile(r"^/movie/subject/([0-9]+)/?$")
_REXXAR_TV_PATH = re.compile(r"^/rexxar/api/v2/tv/([0-9]+)/?$")

_JPEG_MAGIC = b"\xff\xd8\xff"
_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_RIFF_MAGIC = b"RIFF"
_WEBP_MAGIC = b"WEBP"


def resolve_project_root() -> Path:
    """返回仓库根目录（不受 CINESCOPE_OUTPUT_ROOT 影响，缓存目录固定读此处）。"""
    env_root = os.environ.get("CINESCOPE_PROJECT_ROOT", "").strip()
    return Path(env_root).resolve() if env_root else PROJECT_ROOT


def resolve_output_root(override: str | Path | None = None) -> Path:
    """返回数据输出根目录（优先参数覆盖，其次 CINESCOPE_OUTPUT_ROOT，默认仓库根目录）。"""
    if override is not None:
        return Path(override).resolve()
    env_output = os.environ.get("CINESCOPE_OUTPUT_ROOT", "").strip()
    if env_output:
        return Path(env_output).resolve()
    return resolve_project_root()


def resolve_suggest_cache_path(
    output_root: Path | None = None,
    project_root: Path | None = None,
) -> Path:
    """返回 ``suggest_matches.json`` 路径；staging 模式下与正式仓库缓存隔离。"""
    resolved_project = (project_root if project_root is not None else resolve_project_root()).resolve()
    resolved_output = (output_root if output_root is not None else resolve_output_root()).resolve()
    base = resolved_output if resolved_output != resolved_project else resolved_project
    return base / ".cache" / "douban" / "suggest_matches.json"


def assert_staging_output_root(
    output_root: Path,
    project_root: Path | None = None,
    target_paths: tuple[Path, ...] = (),
) -> None:
    """校验写入目标位于正式 ``PROJECT_ROOT`` 之外的独立 staging 目录。"""
    resolved_project = (project_root if project_root is not None else resolve_project_root()).resolve()
    resolved_output = output_root.resolve()
    if resolved_output == resolved_project or resolved_output.is_relative_to(resolved_project):
        raise ValueError(
            f"拒绝写入正式仓库目录 {resolved_project}（当前输出目录: {resolved_output}）；"
            "请设置位于仓库之外的独立 staging CINESCOPE_OUTPUT_ROOT。"
        )
    for target in target_paths:
        resolved_target = target.resolve()
        if resolved_target == resolved_project or resolved_target.is_relative_to(resolved_project):
            raise ValueError(
                f"拒绝写入正式仓库路径 {resolved_target}；请使用独立 staging 输出目录。"
            )


def resolve_path_under_root(root: Path, *parts: str) -> Path | None:
    """将相对片段解析为严格归属 ``root`` 内部的规范路径，越界或非法片段返回 None。"""
    clean_parts: list[str] = []
    for part in parts:
        text = str(part or "")
        if not text or "\x00" in text or text in {".", ".."}:
            return None
        if "/" in text or "\\" in text:
            return None
        clean_parts.append(text)
    if not clean_parts:
        return None
    resolved_root = root.resolve()
    candidate = resolved_root.joinpath(*clean_parts).resolve()
    if candidate == resolved_root or not candidate.is_relative_to(resolved_root):
        return None
    return candidate


def resolve_category_kind(category_id: str) -> str:
    """根据分类 ID 返回 'movie' 或 'tv'。"""
    normalized = str(category_id or "").strip()
    if normalized in KIND_BY_CATEGORY:
        return KIND_BY_CATEGORY[normalized]
    return "tv" if normalized.startswith("tv_") else "movie"


def is_ascii_digits(value: Any) -> bool:
    """仅接受非空纯 ASCII 数字（拒绝全角数字、正负号、空白或路径字符）。"""
    if isinstance(value, bool):
        return False
    return bool(_ASCII_DIGITS.fullmatch(str(value or "").strip()))


def season_zero(item: dict[str, Any] | None) -> dict[str, Any]:
    """安全读取剧集条目的 seasons[0] 字典，缺失或异常结构时返回空字典。"""
    if not isinstance(item, dict):
        return {}
    seasons = item.get("seasons")
    if isinstance(seasons, list) and seasons and isinstance(seasons[0], dict):
        return seasons[0]
    return {}


def ensure_season_zero(item: dict[str, Any]) -> dict[str, Any]:
    """确保剧集条目存在 dict 类型的 ``seasons[0]`` 并返回它。"""
    seasons = item.get("seasons")
    if not isinstance(seasons, list):
        s0: dict[str, Any] = {}
        item["seasons"] = [s0]
        return s0
    if not seasons or not isinstance(seasons[0], dict):
        s0 = {}
        if seasons:
            seasons[0] = s0
        else:
            seasons.append(s0)
        return s0
    return seasons[0]


def parse_strict_https_url(url: str | None) -> Any | None:
    """严格解析无 userinfo、默认端口、无分号路径参数的 HTTPS URL。"""
    raw = str(url or "").strip()
    if not raw:
        return None
    if "\\" in raw or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in raw):
        return None
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError:
        return None
    if parsed.scheme != "https":
        return None
    if not parsed.netloc or "@" in parsed.netloc or parsed.netloc.endswith(":"):
        return None
    if port is not None and port != 443:
        return None
    if ";" in parsed.path:
        return None
    return parsed


def extract_douban_subject_id_from_url(url: str | None) -> str | None:
    """严格从标准 HTTPS 豆瓣详情 URL 提取纯 ASCII 数字 subject ID。

    仅接受无 userinfo、默认端口、无分号参数的以下精确路径：
    - ``https://movie.douban.com/subject/<ascii-digits>/?``
    - ``https://m.douban.com/movie/subject/<ascii-digits>/?``
    """
    parsed = parse_strict_https_url(url)
    if parsed is None:
        return None
    hostname = (parsed.hostname or "").lower()
    if hostname == "movie.douban.com":
        match = _MOVIE_SUBJECT_PATH.fullmatch(parsed.path)
        return match.group(1) if match else None
    if hostname == "m.douban.com":
        match = _MOBILE_SUBJECT_PATH.fullmatch(parsed.path)
        return match.group(1) if match else None
    return None


def extract_rexxar_tv_id_from_url(url: str | None) -> str | None:
    """严格校验 Rexxar TV API 最终响应 URL，提取纯 ASCII 数字剧集 ID。"""
    parsed = parse_strict_https_url(url)
    if parsed is None:
        return None
    if (parsed.hostname or "").lower() != "m.douban.com":
        return None
    match = _REXXAR_TV_PATH.fullmatch(parsed.path)
    return match.group(1) if match else None


def is_allowed_doubanio_url(url: str | None) -> bool:
    """仅允许无 userinfo、默认端口、无分号参数的 HTTPS ``*.doubanio.com`` 地址。"""
    parsed = parse_strict_https_url(url)
    if parsed is None:
        return False
    hostname = (parsed.hostname or "").lower()
    return hostname == "doubanio.com" or hostname.endswith(".doubanio.com")


def extract_verified_douban_subject_id(item: dict[str, Any] | None, kind: str) -> str | None:
    """仅从 ``douban_link_verified is True`` 且合法的豆瓣链接提取纯 ASCII 数字 subject ID。

    绝不回退使用 TMDB ``id``，缺链条目留给 ``douban-match`` 补链。
    """
    if not isinstance(item, dict):
        return None

    candidates: list[dict[str, Any]] = []
    if kind == "tv":
        s0 = season_zero(item)
        if s0:
            candidates.append(s0)
    candidates.append(item)

    for source in candidates:
        if source.get("douban_link_verified") is not True:
            continue
        sid = extract_douban_subject_id_from_url(source.get("douban_link_google"))
        if sid:
            return sid
    return None


def is_subject_cache_fresh(
    entry: Any,
    subject_id: str,
    *,
    ttl_days: int = DEFAULT_SUBJECT_CACHE_TTL_DAYS,
    blocked_404_ttl_days: int = DEFAULT_BLOCKED_404_TTL_DAYS,
    now: datetime | None = None,
) -> bool:
    """统一判断 subject 缓存是否有效且未过期。

    规则：
    - 拒绝非 dict、缺失/异常/未来 ``fetched_at``、ID 不匹配；
    - ``blocked_status == 404`` 仅在短冷却窗口内（默认 1 天）可视为已确认跳过；
    - ``blocked_status == 403`` 或其他非空阻断状态一律失效待重试；
    - 正常条目必须包含 dict ``payload``，且 ``payload.id == subject_id``、去空白后 ``title`` 非空。
    """
    sid = str(subject_id or "").strip()
    if not is_ascii_digits(sid) or not isinstance(entry, dict):
        return False

    entry_sid = entry.get("subject_id")
    if entry_sid is not None and str(entry_sid).strip() != sid:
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
    age_seconds = (current - fetched_at).total_seconds()
    if age_seconds < -MAX_FUTURE_CLOCK_SKEW_SECONDS:
        return False

    blocked = entry.get("blocked_status")
    if blocked is not None:
        return blocked == 404 and age_seconds < blocked_404_ttl_days * 86400

    payload = entry.get("payload")
    if not isinstance(payload, dict):
        return False
    if str(payload.get("id") or "").strip() != sid:
        return False
    if not str(payload.get("title") or "").strip():
        return False
    return age_seconds < ttl_days * 86400


def is_subject_cache_file_valid(
    cache_path: Path,
    subject_id: str,
    *,
    ttl_days: int = DEFAULT_SUBJECT_CACHE_TTL_DAYS,
    blocked_404_ttl_days: int = DEFAULT_BLOCKED_404_TTL_DAYS,
    now: datetime | None = None,
) -> bool:
    """读取缓存 JSON 并以统一规则判定是否有效且在 TTL 内。"""
    if not cache_path.is_file():
        return False
    try:
        entry = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return False
    return is_subject_cache_fresh(
        entry,
        subject_id,
        ttl_days=ttl_days,
        blocked_404_ttl_days=blocked_404_ttl_days,
        now=now,
    )


def is_valid_image_bytes(blob: bytes | None, *, min_bytes: int = 1024) -> bool:
    """校验下载字节满足最小体积且文件头为合法 JPEG / PNG / WebP。"""
    if not blob or len(blob) < min_bytes:
        return False
    if blob.startswith(_JPEG_MAGIC):
        return True
    if blob.startswith(_PNG_MAGIC):
        return True
    if len(blob) >= 12 and blob[:4] == _RIFF_MAGIC and blob[8:12] == _WEBP_MAGIC:
        return True
    return False


def atomic_write_bytes(target: Path, data: bytes) -> None:
    """同目录临时文件 + os.replace 原子落盘二进制数据。"""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.tmp-", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def atomic_write_json(
    target: Path,
    payload: Any,
    *,
    indent: int = 2,
    ensure_ascii: bool = False,
    sort_keys: bool = False,
) -> None:
    """同目录临时文件 + os.replace 原子落盘 UTF-8 JSON（末尾保留换行）。"""
    text = json.dumps(payload, ensure_ascii=ensure_ascii, indent=indent, sort_keys=sort_keys) + "\n"
    atomic_write_bytes(target, text.encode("utf-8"))


def make_lazy_browser_skill_caller(session: str | None = None) -> Callable[..., dict[str, Any]]:
    """懒加载 BrowserSkill 客户端并返回 ``call(action, args=None, timeout=30)``。"""
    from browser_skill_loader import BrowserSkillUnavailable, load_browser_skill_module

    _ = session
    client_holder: dict[str, Any] = {"client": None, "error_type": (OSError, TimeoutError)}

    def _ensure_started() -> tuple[Any | None, str | None]:
        if client_holder["client"] is not None:
            return client_holder["client"], None
        try:
            module = load_browser_skill_module()
            bsk_error = getattr(module, "BrowserSkillError", RuntimeError)
            client_holder["error_type"] = (bsk_error, BrowserSkillUnavailable, OSError, TimeoutError)
            client = module.BrowserSkillClient()
            client.start()
            client_holder["client"] = client
            return client, None
        except (BrowserSkillUnavailable, OSError, TimeoutError, RuntimeError) as exc:
            error_message = str(exc)
            return None, error_message

    def call(action: str, args: dict[str, Any] | None = None, timeout: float = 30) -> dict[str, Any]:
        client, init_error = _ensure_started()
        if init_error is not None or client is None:
            return {"ok": False, "error": init_error or "BrowserSkill unavailable"}
        try:
            result = client.command(action, args, timeout=timeout)
        except client_holder["error_type"] as exc:
            error_message = str(exc)
            return {"ok": False, "error": error_message}
        if isinstance(result, dict):
            result.setdefault("ok", True)
            return result
        return {"ok": False, "error": "unexpected response shape"}

    def close() -> None:
        client = client_holder.get("client")
        client_holder["client"] = None
        if client is None:
            return
        try:
            client.stop()
        except client_holder["error_type"]:
            pass

    setattr(call, "close", close)
    return call
