"""豆瓣自动化工具链公共辅助模块。

集中维护路径解析、严格豆瓣 subject ID 提取、season[0] 安全读取、
图片魔数校验、原子 JSON/二进制写盘与 BrowserSkill 懒加载调用包装。
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DOUBAN_MATCH_BUDGET = 150

KIND_BY_CATEGORY: dict[str, str] = {
    "movie_cn": "movie",
    "douban_top250": "movie",
    "tv_cn": "tv",
    "tv_cn_variety": "tv",
    "tv_jp": "tv",
    "tv_kr": "tv",
    "tv_us": "tv",
}

_MOVIE_SUBJECT_PATH = re.compile(r"^/subject/(\d+)/?$")
_MOBILE_SUBJECT_PATH = re.compile(r"^/movie/subject/(\d+)/?$")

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


def resolve_category_kind(category_id: str) -> str:
    """根据分类 ID 返回 'movie' 或 'tv'。"""
    normalized = str(category_id or "").strip()
    if normalized in KIND_BY_CATEGORY:
        return KIND_BY_CATEGORY[normalized]
    return "tv" if normalized.startswith("tv_") else "movie"


def season_zero(item: dict[str, Any] | None) -> dict[str, Any]:
    """安全读取剧集条目的 seasons[0] 字典，缺失或异常结构时返回空字典。"""
    if not isinstance(item, dict):
        return {}
    seasons = item.get("seasons")
    if isinstance(seasons, list) and seasons and isinstance(seasons[0], dict):
        return seasons[0]
    return {}


def extract_douban_subject_id_from_url(url: str | None) -> str | None:
    """严格从标准 HTTPS 豆瓣详情 URL 提取数字 subject ID。

    仅接受默认端口、无 userinfo 的以下两种精确路径：
    - ``https://movie.douban.com/subject/<digits>/?``
    - ``https://m.douban.com/movie/subject/<digits>/?``
    """
    raw = str(url or "").strip()
    if not raw:
        return None
    try:
        parsed = urlparse(raw)
    except ValueError:
        return None
    if parsed.scheme != "https" or parsed.port is not None or parsed.username or parsed.password:
        return None
    if parsed.hostname == "movie.douban.com":
        match = _MOVIE_SUBJECT_PATH.match(parsed.path)
        return match.group(1) if match else None
    if parsed.hostname == "m.douban.com":
        match = _MOBILE_SUBJECT_PATH.match(parsed.path)
        return match.group(1) if match else None
    return None


def extract_verified_douban_subject_id(item: dict[str, Any] | None, kind: str) -> str | None:
    """仅从 ``douban_link_verified is True`` 且合法的豆瓣链接提取数字 subject ID。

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
    """懒加载 BrowserSkill 客户端并返回 ``call(action, args=None, timeout=30)``。

    仅在首次实际调用或启动时才导入 ``browser_skill_loader``，确保纯函数与单元测试
    在无 BrowserSkill 环境下也能安全导入各脚本模块。
    """
    from browser_skill_loader import BrowserSkillUnavailable, load_browser_skill_module

    _ = session  # 保留参数签名兼容调用方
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
