"""订阅日历 V3 媒体身份与宿主查询合同回归测试。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from app.plugins.subscribecal import CalendarInfo, SubscribeCal
from app.schemas.subscribe import Subscribe
from app.schemas.types import MediaSource, MediaType

REPO_ROOT = Path(__file__).resolve().parents[3]


def make_subscribe(**kwargs) -> Subscribe:
    """构造 V3 订阅测试对象。"""
    values = {
        "name": "示例剧集",
        "year": "2026",
        "type": MediaType.TV.value,
        "season": 1,
        "date": "2026-08-27 00:00:00",
        "media_source": MediaSource.TMDB,
        "media_id": "12345",
    }
    values.update(kwargs)
    return Subscribe(**values)


def test_tmdb_identity_is_preserved_in_calendar_key() -> None:
    """日历缓存键同时保留来源、媒体 ID、年份和季度。"""
    subscribe = make_subscribe()

    assert SubscribeCal.get_sub_key(subscribe) == (
        f"__key_{subscribe.media_source}_12345_2026_1__"
    )


def test_calendar_key_keeps_non_tmdb_source_separate() -> None:
    """不同媒体来源使用不同日历缓存键。"""
    tmdb = make_subscribe(media_source=MediaSource.TMDB, media_id="12345")
    douban = make_subscribe(media_source=MediaSource.Douban, media_id="12345")

    assert SubscribeCal.get_sub_key(tmdb) != SubscribeCal.get_sub_key(douban)
    assert SubscribeCal.get_sub_key(douban) == (
        f"__key_{douban.media_source}_12345_2026_1__"
    )


@pytest.mark.parametrize("media_id", (None, "", " ", "0"))
def test_schema_rejects_incomplete_media_identity(media_id: str | None) -> None:
    """media_source 与无效 media_id 不得构成不完整订阅。"""
    with pytest.raises(ValueError):
        make_subscribe(media_id=media_id)


def test_non_numeric_media_id_remains_source_scoped() -> None:
    """未解析媒体 ID 的日历键仍隔离于来源和其他订阅。"""
    subscribe = make_subscribe(media_id="not-a-number")
    assert SubscribeCal.get_sub_key(subscribe) == (
        f"__key_{subscribe.media_source}_not-a-number_2026_1__"
    )


def test_calendar_query_uses_the_subscribe_media_id(monkeypatch: pytest.MonkeyPatch) -> None:
    """日历查询把订阅的媒体 ID 原样传入 TMDB 链。"""
    calls = []

    class ChainStub:
        def tmdb_info(self, **kwargs):
            calls.append(kwargs)
            return {"episodes": [{"id": 1, "air_date": "2026-08-27", "episode_number": 1}]}

    class CacheStub:
        def exists(self, **_kwargs):
            return False

        def set(self, **_kwargs):
            return None

    module = __import__("app.plugins.subscribecal", fromlist=["result_cache"])
    monkeypatch.setattr(module, "result_cache", CacheStub())
    plugin = object.__new__(SubscribeCal)
    plugin.chain = ChainStub()

    result = plugin.fetch_calendar_info(make_subscribe(), cache=False)

    assert result and result[0].id == 1
    assert calls == [{"tmdbid": "12345", "mtype": MediaType.TV, "season": 1}]


def test_average_time_queries_download_history_by_media_identity(
        monkeypatch: pytest.MonkeyPatch,
) -> None:
    """下载历史查询必须同时传递 TMDB 来源和 media_id。"""
    calls = []

    class DownloadHistoryStub:
        """记录下载历史查询参数的替身。"""

        def get_last_by(self, **kwargs):
            calls.append(kwargs)
            return []

    module = __import__("app.plugins.subscribecal", fromlist=["DownloadHistoryOper"])
    monkeypatch.setattr(module, "DownloadHistoryOper", DownloadHistoryStub)
    plugin = object.__new__(SubscribeCal)
    plugin._interval_minutes = 15

    result = plugin.estimate_airtime_offset_minutes(
        make_subscribe(),
        [CalendarInfo(id=1, air_date="2026-08-27", episode_number=1)],
    )

    assert result is None
    assert calls == [{
        "mtype": MediaType.TV.value,
        "title": "示例剧集",
        "year": "2026",
        "season": "S01",
        "media_source": MediaSource.TMDB,
        "media_id": "12345",
    }]


def test_subscribe_schema_exposes_media_id_without_legacy_tmdbid() -> None:
    """订阅使用媒体 ID，且不再暴露旧 TMDB ID 字段。"""
    subscribe = make_subscribe()
    assert subscribe.media_id == "12345"
    assert not hasattr(subscribe, "tmdbid")


def test_package_metadata_matches_plugin_version() -> None:
    """V3 索引、插件类版本与旧索引禁用标记必须一致。"""
    v3_package = json.loads((REPO_ROOT / "package.v3.json").read_text(encoding="utf-8"))
    v2_package = json.loads((REPO_ROOT / "package.v2.json").read_text(encoding="utf-8"))

    assert v3_package["SubscribeCal"]["version"] == "2.1.0"
    assert v3_package["SubscribeCal"]["name"] == "订阅日历"
    assert v3_package["SubscribeCal"]["author"] == "wikrin"
    assert v3_package["SubscribeCal"]["system_version"] == ">=3.2.8"
    assert v2_package["SubscribeCal"]["v3"] is False
    assert SubscribeCal.plugin_version == v3_package["SubscribeCal"]["version"]


def test_dashboard_declares_its_v3_federated_vue_view(plugin) -> None:
    """宿主仪表盘指向插件自己的 Vue 联邦组件。"""
    dashboard = plugin.get_dashboard("")
    assert dashboard[1]["render_mode"] == "vue"
    assert dashboard[2] is None
