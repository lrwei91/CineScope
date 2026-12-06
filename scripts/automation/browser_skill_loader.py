"""BrowserSkill 客户端定位与导入。

2026-12-02 ``~/.hermes`` 已整体删除，原来各脚本里写死的
``sys.path.insert(0, ~/.hermes/scripts/lib)`` 变成死路径。客户端实际位于 Cindy
workspace 的 ``scripts/lib``，由 ``cindy-cron-proxy.py`` 通过 ``PYTHONPATH`` 注入。

这里把"在哪找、找不到怎么报"收成一份，避免三个 douban 脚本各写一遍、各踩一次。
查找顺序：

1. ``BROWSER_SKILL_LIB_DIR`` 环境变量
2. ``CINDY_WORKSPACE`` + ``/scripts/lib``
3. 仓库内 ``scripts/lib``（给 CI / vendored 副本留位置）
4. 已由 ``PYTHONPATH`` 提供的导入路径
"""

from __future__ import annotations

import importlib
import os
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[2]
BROWSER_SKILL_LIB_ENV = "BROWSER_SKILL_LIB_DIR"
MODULE_NAME = "browser_skill_client"


class BrowserSkillUnavailable(RuntimeError):
    """找不到 ``browser_skill_client``，消息里带已查目录与修复方式。"""


def candidate_dirs() -> list[Path]:
    """按优先级返回可能存放 ``browser_skill_client.py`` 的目录。"""
    dirs: list[Path] = []
    explicit = os.environ.get(BROWSER_SKILL_LIB_ENV, "").strip()
    if explicit:
        dirs.append(Path(explicit).expanduser())
    workspace = os.environ.get("CINDY_WORKSPACE", "").strip()
    if workspace:
        dirs.append(Path(workspace).expanduser() / "scripts" / "lib")
    dirs.append(PROJECT_ROOT / "scripts" / "lib")
    return dirs


def load_browser_skill_module() -> ModuleType:
    """导入并返回 ``browser_skill_client`` 模块。"""
    candidates = candidate_dirs()
    for directory in candidates:
        if (directory / f"{MODULE_NAME}.py").is_file():
            if str(directory) not in sys.path:
                sys.path.insert(0, str(directory))
            break
    try:
        return importlib.import_module(MODULE_NAME)
    except ImportError as exc:
        searched = "、".join(str(path) for path in candidates)
        raise BrowserSkillUnavailable(
            f"BrowserSkill 客户端不可用: {exc}（已查找 {searched}；"
            f"可用 {BROWSER_SKILL_LIB_ENV} 指定目录，或把 workspace/scripts/lib 加入 PYTHONPATH）"
        ) from exc


def load_browser_skill_client() -> Any:
    """导入并返回 ``BrowserSkillClient`` 类。"""
    return load_browser_skill_module().BrowserSkillClient
