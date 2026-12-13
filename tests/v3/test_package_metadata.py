"""V3 插件发布信息校验。"""

import json
from importlib import import_module

import pytest

from .._bootstrap import ROOT

PACKAGES = json.loads((ROOT / "package.v3.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("plugin_id", tuple(PACKAGES))
def test_package_metadata_matches_plugin_version(plugin_id: str) -> None:
    """每个已发布插件的版本须与索引一致，且当前版本须有更新日志。"""
    metadata = PACKAGES[plugin_id]
    module = import_module(f"app.plugins.{plugin_id.lower()}")
    plugin = getattr(module, plugin_id)

    assert plugin.plugin_version == metadata["version"]
    assert metadata["history"][plugin.plugin_version].strip()
