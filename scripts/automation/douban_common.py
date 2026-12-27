"""豆瓣自动化工具链公共辅助模块。

集中维护路径解析、真实代码根/配置根双重 staging 写入保护、严格 ASCII 数字与
HTTPS URL 校验（先于 strip 检查控制字符）、统一缓存有效性判断、season[0] 安全
读取、图片魔数校验、原子落盘与 BrowserSkill 懒加载调用包装。
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urljoin, urlsplit

REPO_ROOT = Path(__file__).resolve().parents[2]
PROJECT_ROOT = REPO_ROOT
DEFAULT_DOUBAN_MATCH_BUDGET = 150
DEFAULT_SUBJECT_CACHE_TTL_DAYS = 7
DEFAULT_BLOCKED_404_TTL_DAYS = 1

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


class AccessBlocked(RuntimeError):
    """站点拒绝访问或进入登录/验证页面，必须停止本轮。"""


def has_control_chars(raw: str) -> bool:
    """检测字符串是否包含 ASCII 控制字符（含 \\t/\\n/\\r/\\x00/\\x7f）。"""
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw)


def _has_control_chars(raw: str) -> bool:
    return has_control_chars(raw)


def resolve_repo_root() -> Path:
    """返回脚本所在的真实代码根目录（不受任何环境变量影响）。"""
    return REPO_ROOT.resolve()


def resolve_project_root() -> Path:
    """返回配置的项目根目录（优先 CINESCOPE_PROJECT_ROOT，默认真实代码根）。"""
    env_root = os.environ.get("CINESCOPE_PROJECT_ROOT", "").strip()
    return Path(env_root).resolve() if env_root else REPO_ROOT.resolve()


def has_explicit_output_root(override: str | Path | None = None) -> bool:
    """判断是否显式指定了独立输出根（参数 override 或 CINESCOPE_OUTPUT_ROOT）。"""
    return override is not None or bool(os.environ.get("CINESCOPE_OUTPUT_ROOT", "").strip())


def resolve_output_root(override: str | Path | None = None) -> Path:
    """返回数据输出根目录（优先参数覆盖，其次 CINESCOPE_OUTPUT_ROOT，默认配置项目根）。"""
    if override is not None:
        return Path(override).resolve()
    env_output = os.environ.get("CINESCOPE_OUTPUT_ROOT", "").strip()
    if env_output:
        return Path(env_output).resolve()
    return resolve_project_root()


def _protected_roots(project_root: Path | None = None) -> tuple[Path, ...]:
    roots: list[Path] = []
    for candidate in (REPO_ROOT.resolve(), resolve_project_root().resolve()):
        if candidate not in roots:
            roots.append(candidate)
    if project_root is not None:
        resolved = project_root.resolve()
        if resolved not in roots:
            roots.append(resolved)
    return tuple(roots)


def is_staging_output_root(output_root: Path, project_root: Path | None = None) -> bool:
    """判断 ``output_root`` 是否位于所有受保护根（真实代码根 + 配置项目根）之外。"""
    resolved_output = output_root.resolve()
    return all(
        resolved_output != root and not resolved_output.is_relative_to(root)
        for root in _protected_roots(project_root)
    )


def resolve_project_suggest_cache_path(project_root: Path | None = None) -> Path:
    """始终返回正式项目根下的 ``suggest_matches.json``（不受 CINESCOPE_OUTPUT_ROOT 影响）。"""
    resolved_project = (project_root if project_root is not None else resolve_project_root()).resolve()
    return resolved_project / ".cache" / "douban" / "suggest_matches.json"


def resolve_suggest_cache_path(
    output_root: Path | None = None,
    project_root: Path | None = None,
    *,
    for_write: bool = False,
) -> Path:
    """返回 ``suggest_matches.json`` 路径；显式输出根写入时强制校验 staging，绝不静默回落正式目录。"""
    resolved_project = (project_root if project_root is not None else resolve_project_root()).resolve()
    explicit = output_root is not None or has_explicit_output_root()
    resolved_output = (output_root if output_root is not None else resolve_output_root()).resolve()
    if for_write and explicit:
        target = resolved_output / ".cache" / "douban" / "suggest_matches.json"
        assert_staging_output_root(resolved_output, resolved_project, target_paths=(target,))
        return target
    if not for_write and output_root is not None and resolved_output == resolved_project:
        return resolved_project / ".cache" / "douban" / "suggest_matches.json"
    base = resolved_output if (explicit and is_staging_output_root(resolved_output, resolved_project)) else resolved_project
    return base / ".cache" / "douban" / "suggest_matches.json"


def resolve_subject_cache_dir(
    kind: str,
    *,
    output_root: Path | None = None,
    project_root: Path | None = None,
    for_write: bool = False,
) -> Path:
    """返回豆瓣 subject 缓存目录；显式输出根写入时强制校验 staging，绝不静默回落正式仓库。"""
    media = "tv" if kind == "tv" else "movie"
    resolved_project = (project_root if project_root is not None else resolve_project_root()).resolve()
    explicit = output_root is not None or has_explicit_output_root()
    resolved_output = (output_root if output_root is not None else resolve_output_root()).resolve()
    if for_write and explicit:
        target_dir = resolved_output / ".cache" / "douban" / "subjects" / media
        assert_staging_output_root(resolved_output, resolved_project, target_paths=(target_dir,))
        return target_dir
    return resolved_project / ".cache" / "douban" / "subjects" / media


def assert_staging_output_root(
    output_root: Path,
    project_root: Path | None = None,
    target_paths: tuple[Path, ...] = (),
) -> None:
    """同时保护真实代码根与配置项目根，并校验每个目标（含未解引用父目录与末级）严格归属 staging 根。"""
    protected = _protected_roots(project_root)
    resolved_output = output_root.resolve()
    for root in protected:
        if resolved_output == root or resolved_output.is_relative_to(root):
            raise ValueError(
                f"拒绝写入受保护仓库目录 {root}（当前输出目录: {resolved_output}）；"
                "请设置位于仓库之外的独立 staging CINESCOPE_OUTPUT_ROOT。"
            )
    for raw_target in target_paths:
        target = Path(raw_target)
        # 拒绝文件级符号链接目标（防正式目录内符号链接指向 staging 文件，导致 mkstemp/os.replace 改写正式父目录）
        if target.is_symlink():
            raise ValueError(
                f"拒绝写入符号链接路径 {target}；写入目标必须为 staging 目录内的普通路径。"
            )
        parent_resolved = target.parent.resolve()
        logical_target = parent_resolved / target.name
        resolved_target = target.resolve()
        for candidate in (logical_target, resolved_target):
            for root in protected:
                if candidate == root or candidate.is_relative_to(root):
                    raise ValueError(
                        f"拒绝写入受保护仓库路径 {candidate}（命中受保护根 {root}）；请检查 staging 目录及符号链接。"
                    )
            if candidate == resolved_output or not candidate.is_relative_to(resolved_output):
                raise ValueError(
                    f"拒绝写入越界路径 {candidate}（必须位于 staging 输出目录 {resolved_output} 内）。"
                )


def resolve_path_under_root(root: Path, *parts: str) -> Path | None:
    """将相对片段解析为严格归属 ``root`` 内部的规范路径（防路径穿越与符号链接逃逸）。"""
    clean_parts: list[str] = []
    for part in parts:
        text = str(part or "")
        if not text or _has_control_chars(text) or text in {".", ".."}:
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
    """仅接受非空纯 ASCII 数字（在 strip 前拒绝制表符/换行等控制字符）。"""
    if isinstance(value, bool) or value is None:
        return False
    if isinstance(value, int):
        return value >= 0
    if not isinstance(value, str):
        return False
    if _has_control_chars(value):
        return False
    return bool(_ASCII_DIGITS.fullmatch(value.strip()))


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


def safe_urljoin(base: str, url: str) -> str | None:
    """安全封装 ``urljoin``，遇到控制字符或畸形 URL（如未闭合 ``[``）返回 None。"""
    if not isinstance(base, str) or not isinstance(url, str):
        return None
    if _has_control_chars(base) or _has_control_chars(url):
        return None
    try:
        return urljoin(base.strip(), url.strip())
    except ValueError:
        return None


def parse_strict_https_url(url: str | None) -> Any | None:
    """严格解析无控制字符、无 userinfo、默认端口、无分号路径参数的 HTTPS URL。"""
    if not isinstance(url, str):
        return None
    if _has_control_chars(url) or "\\" in url:
        return None
    raw = url.strip()
    if not raw or any(ch.isspace() for ch in raw):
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
    """严格从标准 HTTPS 豆瓣详情 URL 提取纯 ASCII 数字 subject ID。"""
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
    """仅从 ``douban_link_verified is True`` 且合法的豆瓣链接提取纯 ASCII 数字 subject ID。"""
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
    """统一判断 subject 缓存是否有效且未过期（严格拒绝未来时间戳与坏 payload）。"""
    if not is_ascii_digits(subject_id) or not isinstance(entry, dict):
        return False
    sid = str(subject_id).strip()

    entry_sid = entry.get("subject_id")
    if entry_sid is not None:
        if not is_ascii_digits(entry_sid) or str(entry_sid).strip() != sid:
            return False

    fetched_raw = entry.get("fetched_at")
    if not isinstance(fetched_raw, str) or _has_control_chars(fetched_raw) or not fetched_raw.strip():
        return False
    try:
        fetched_at = datetime.fromisoformat(fetched_raw.strip().replace("Z", "+00:00"))
    except ValueError:
        return False
    if fetched_at.tzinfo is None:
        fetched_at = fetched_at.replace(tzinfo=timezone.utc)

    current = now if now is not None else datetime.now(timezone.utc)
    age_seconds = (current - fetched_at).total_seconds()
    # 严格拒绝未来 fetched_at（不留未来容差）
    if age_seconds < 0:
        return False

    blocked = entry.get("blocked_status")
    if blocked is not None:
        return blocked == 404 and age_seconds < blocked_404_ttl_days * 86400

    payload = entry.get("payload")
    if not isinstance(payload, dict):
        return False
    if payload.get("code") not in (None, 0, "0", ""):
        return False
    if any(payload.get(key) not in (None, False, "") for key in ("error", "msg", "message", "banned")):
        return False
    payload_id = payload.get("id")
    if not is_ascii_digits(payload_id) or str(payload_id).strip() != sid:
        return False
    payload_title = payload.get("title")
    if not isinstance(payload_title, str) or not payload_title.strip():
        return False
    rating = payload.get("rating")
    if rating is not None:
        if isinstance(rating, dict):
            r_val = rating.get("value")
            if r_val is not None:
                if isinstance(r_val, bool) or not isinstance(r_val, (int, float)):
                    return False
                if not math.isfinite(float(r_val)) or float(r_val) <= 0 or float(r_val) > 10:
                    return False
            for count_key in ("count", "star_count"):
                c_val = rating.get(count_key)
                if c_val is not None:
                    if isinstance(c_val, bool) or not isinstance(c_val, (int, float)):
                        return False
                    if not math.isfinite(float(c_val)) or float(c_val) < 0:
                        return False
        elif isinstance(rating, (int, float)) and not isinstance(rating, bool):
            if not math.isfinite(float(rating)) or float(rating) <= 0 or float(rating) > 10:
                return False
        else:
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


def contains_non_finite(value: Any) -> bool:
    """递归检查数据结构中是否包含 NaN / Infinity 等非有限浮点值。"""
    if isinstance(value, float):
        return not math.isfinite(value)
    if isinstance(value, dict):
        return any(contains_non_finite(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(contains_non_finite(v) for v in value)
    return False


def sanitize_suggest_cache(data: Any) -> dict[str, Any]:
    """剔除 ``suggest_matches.json`` 中含 NaN/Infinity 的坏条目，保留所有健康映射。"""
    if not isinstance(data, dict):
        return {}
    cleaned: dict[str, Any] = {}
    dropped = 0
    for key, entry in data.items():
        if contains_non_finite(entry):
            dropped += 1
            continue
        cleaned[key] = entry
    if dropped:
        print(f"⚠ 已隔离 {dropped} 条含非有限数值的旧缓存条目", file=sys.stderr)
    return cleaned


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
    text = json.dumps(
        payload,
        ensure_ascii=ensure_ascii,
        indent=indent,
        sort_keys=sort_keys,
        allow_nan=False,
    ) + "\n"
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
