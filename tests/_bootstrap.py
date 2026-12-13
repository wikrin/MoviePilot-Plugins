"""仅定位 MoviePilot，隔离配置、建表和插件包注入均由宿主实现。"""

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
backend = Path(os.environ.get("MOVIEPILOT_BACKEND_PATH") or ROOT.parent / "MoviePilot").expanduser()
if not (backend / "app").is_dir():
    raise RuntimeError(f"未找到 MoviePilot 后端 {backend}，请设置 MOVIEPILOT_BACKEND_PATH")
sys.path.insert(0, str(backend.resolve()))

from app.testing.bootstrap import prepare_v3_backend  # noqa: E402
from app.testing.network import block_real_network  # noqa: E402

__all__ = ["ROOT", "block_real_network", "prepare_v3_backend"]
