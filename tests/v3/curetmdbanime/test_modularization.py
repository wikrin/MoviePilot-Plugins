"""模块化回归：真实入口装配/宿主路由包装，隔离存储、进程和网络。"""

from __future__ import annotations

import asyncio
import importlib.util
import inspect
import sys
import threading
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
from app.plugins import curetmdbanime as plugin_module
from app.plugins.curetmdbanime.config import ControlRequest, CureTMDbAnimeConfig
from app.plugins.curetmdbanime.history import HistoryStore
from app.plugins.curetmdbanime.models import (
    EpisodePoint,
    EpisodeRange,
    RangeAdjustmentDecision,
)
from app.plugins.curetmdbanime.runtime import ServiceError
from app.runtime.extensions.plugin.projection import PluginProjection
from app.sdk import cache as cache_sdk
from app.sdk.config import settings
from app.sdk.media import MetaInfo
from app.sdk.plugin.base import _PluginBase
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from test_management import (
    Meta,
    log_health,
    log_page,
    record,
    stream_request,
    upstream_result,
)
from test_management import (
    sdk_log_stream as sdk_log_stream,  # noqa: PLC0414 -- 显式复用 pytest fixture
)


@pytest.fixture
def plugin_factory(monkeypatch, tmp_path):
    """只替换宿主基础设施；真实构造组件、启停线程、代次及补丁回调。"""
    created = []

    def base_init(plugin):
        values = {}
        plugin.chain = Mock()

        def get_data(key=None):
            if key is not None:
                return deepcopy(values.get(key))
            return [SimpleNamespace(key=key, value=deepcopy(value)) for key, value in values.items()]

        plugin.get_data = Mock(side_effect=get_data)
        plugin.save_data = Mock(side_effect=lambda *, key, value: values.__setitem__(key, deepcopy(value)))
        plugin.del_data = Mock(side_effect=lambda *, key: values.pop(key, None))

    monkeypatch.setattr(_PluginBase, "__init__", base_init)

    def create(package=plugin_module):
        patches = Mock()
        patches.is_patched.return_value = False
        patches.get_torrent_pubdate.return_value = None
        monkeypatch.setattr(package, "MonkeyPatchManager", Mock(return_value=patches))
        monkeypatch.setattr(package, "settings", SimpleNamespace(PLUGIN_DATA_PATH=tmp_path))
        plugin = package.CureTMDbAnime()
        created.append(plugin)
        # 真实 start()/stop() 管理一个可退出的空工作线程，不启动二进制或访问公网。
        plugin.runtime._run = Mock(side_effect=lambda: plugin.runtime.event.wait())
        plugin.runtime.download = Mock()

        def probe():
            plugin.runtime.health = log_health()
            return plugin.runtime.health

        def request(path, *_args, **_kwargs):
            if path.startswith("/cache/mapping/"):
                return {"1": {"13": {"season": "2", "episode": "1"}}}
            if path.startswith("/management/logs"):
                return log_page()
            return upstream_result()

        plugin.runtime.probe = Mock(side_effect=probe)
        plugin.runtime.request = Mock(side_effect=request)
        return plugin

    yield create
    for plugin in reversed(created):
        plugin.stop_service()


def projected_app(plugin, instance_id="CTMDbATest"):
    routes = PluginProjection({instance_id: plugin}, log=Mock()).apis()
    app = FastAPI()
    for route in routes:
        assert route["auth"] == "bear"
        app.add_api_route(**{key: value for key, value in route.items() if key != "auth"})
    return app, routes


@contextmanager
def instance_package(name):
    """与宿主一样在实例专属包中执行入口；退出时只清理此测试命名空间。"""
    filename = Path(plugin_module.__file__).resolve()
    spec = importlib.util.spec_from_file_location(name, filename, submodule_search_locations=[str(filename.parent)])
    package = importlib.util.module_from_spec(spec)
    sys.modules[name] = package
    try:
        spec.loader.exec_module(package)
        yield package
    finally:
        for module_name in tuple(sys.modules):
            if module_name == name or module_name.startswith(name + "."):
                sys.modules.pop(module_name)


def anime_media():
    return SimpleNamespace(
        tmdb_id=123, title="动画", type=SimpleNamespace(name="TV"),
        genre_ids=list(settings.ANIME_GENREIDS), seasons={1: list(range(1, 14))},
    )


def test_entry_assembles_components_and_stable_host_callbacks(plugin_factory):
    plugin = plugin_factory()
    assert plugin.history is None and plugin.monitor.history is None
    assert plugin.runtime.config is None and plugin.runtime.thread is None
    assert plugin.management.runtime is plugin.runtime
    assert plugin.correction.runtime is plugin.runtime
    assert plugin.correction.chain is plugin.chain
    assert plugin.correction.patch_manager is plugin.patch_manager
    assert plugin.monitor.runtime is plugin.runtime
    assert plugin.monitor.management is plugin.management
    assert plugin.api.runtime is plugin.runtime
    assert plugin.api.monitor is plugin.monitor
    assert plugin.api.management is plugin.management
    assert plugin.api.logs.runtime is plugin.runtime
    assert plugin.api.logs.management is plugin.management
    assert plugin.runtime.ready.__self__ is plugin
    assert plugin.runtime.disconnected.__self__ is plugin
    assert not plugin.runtime.directory.exists()
    for route in plugin.get_api():
        owner = plugin.api.logs if route["path"].startswith("/logs") else plugin.api
        assert route["endpoint"].__self__ is owner
    services = {row["id"]: row for row in plugin.get_service()}
    assert services["CTMDbAHistoryCleanup"]["func"] == plugin.cleanup_expired_history
    assert services["CTMDbAHistoryCleanup"]["kwargs"] == {"hours": 6}
    assert services["CTMDbAUpstreamMonitor"]["func"] == plugin.collect_upstream_history
    assert services["CTMDbAUpstreamMonitor"]["kwargs"] == {"minutes": 30}
    for name in ("get_status", "get_logs", "get_log_stream", "control_service", "_load_mapping", "_record"):
        assert name not in plugin.__class__.__dict__


def test_initialization_keeps_order_and_single_command_lock_owner(plugin_factory, monkeypatch):
    plugin = plugin_factory()
    events = []

    class TracedHistory(HistoryStore):
        def __init__(self, owner, max_records):
            assert plugin.runtime.command_lock.locked()
            events.append("history")
            super().__init__(owner, max_records)

        def prune(self):
            events.append("prune")
            super().prune()

    def track(name, method):
        def invoke(*args, **kwargs):
            assert plugin.runtime.command_lock.locked()
            events.append(name)
            return method(*args, **kwargs)
        return invoke

    monkeypatch.setattr(plugin_module, "HistoryStore", TracedHistory)
    monkeypatch.setattr(plugin.runtime, "stop", track("stop", plugin.runtime.stop))
    monkeypatch.setattr(plugin.monitor, "prepare", track("monitor", plugin.monitor.prepare))
    monkeypatch.setattr(plugin.correction, "configure", track("correction", plugin.correction.configure))
    monkeypatch.setattr(plugin.runtime, "start", track("start", plugin.runtime.start))
    plugin.init_plugin({"enabled": True, "history_max_records": 300})
    assert events == ["stop", "history", "prune", "monitor", "correction", "start"]
    assert plugin.history.max_records == 300
    assert not plugin.runtime.command_lock.locked()


def test_correction_history_init_failure_still_aborts_before_monitor_and_start(plugin_factory, monkeypatch):
    plugin = plugin_factory()
    use_case = plugin.correction.use_case
    monkeypatch.setattr(HistoryStore, "prune", Mock(side_effect=OSError("storage unavailable")))
    with pytest.raises(OSError):
        plugin.init_plugin({"enabled": True})
    assert plugin.runtime.thread is None and plugin.monitor.history is None
    assert plugin.correction.use_case is use_case
    assert not plugin.runtime.command_lock.locked()


def test_projected_endpoints_preserve_signatures_and_http_contract(plugin_factory, sdk_log_stream):
    plugin = plugin_factory()
    raw = {row["path"]: row for row in plugin.get_api()}
    app, routes = projected_app(plugin)
    assert len(routes) == 10
    for route in routes:
        path = route["path"].removeprefix("/CTMDbATest")
        assert inspect.signature(route["endpoint"]) == inspect.signature(raw[path]["endpoint"])
        assert inspect.iscoroutinefunction(route["endpoint"]) == (path == "/logs/stream")
    plugin.init_plugin({"enabled": True, "service_mode": "external", "management_token": "secret"})
    with TestClient(app) as client:
        assert client.get("/CTMDbATest/status").status_code == 200
        assert client.post("/CTMDbATest/probe").status_code == 200
        assert client.get("/CTMDbATest/upstreams").status_code == 200
        assert client.get("/CTMDbATest/history?result=invalid").status_code == 422
        assert client.get("/CTMDbATest/history/records").status_code == 422
        assert client.post("/CTMDbATest/control", json={"action": "invalid"}).status_code == 422
        assert client.post("/CTMDbATest/control", json={"action": "stop"}).status_code == 409
        assert client.post("/CTMDbATest/history/cleanup", json={"scope": "all"}).status_code == 400
        assert client.get("/CTMDbATest/logs?limit=0").status_code == 422
        assert client.get("/CTMDbATest/logs?after=0&before=1").status_code == 400
        result = client.get(
            "/CTMDbATest/logs/stream?after=5",
            headers={"Last-Event-ID": "invalid", "Authorization": "Bearer moviepilot-secret"},
        )
        assert result.status_code == 200 and result.content == sdk_log_stream.payload
        assert result.headers["x-accel-buffering"] == "no"
    assert sdk_log_stream.opened == sdk_log_stream.closed == 1
    assert sdk_log_stream.factory.call_args.kwargs["headers"]["Authorization"] == "Bearer secret"
    assert "moviepilot-secret" not in str(sdk_log_stream.factory.call_args)
    assert app.openapi()["paths"]["/CTMDbATest/control"]["post"]["requestBody"]
    assert not plugin.runtime.command_lock.locked()


def test_registered_endpoints_follow_configuration_history_and_generation_reload(plugin_factory):
    plugin = plugin_factory()
    components = (plugin.management, plugin.correction, plugin.monitor, plugin.api, plugin.api.logs)
    app, _ = projected_app(plugin)
    with TestClient(app) as client:
        plugin.init_plugin({
            "enabled": True, "service_mode": "external", "external_url": "http://first:8632",
            "management_token": "first-token", "history_max_records": 150,
        })
        record(plugin.history)
        previous_history, previous_use_case = plugin.history, plugin.correction.use_case
        generation = plugin.runtime.generation
        plugin.init_plugin({
            "enabled": True, "service_mode": "external", "external_url": "http://second:8632/prefix/",
            "management_token": "second-token", "history_max_records": 600, "enable_correction": False,
            "grace_episodes": 5, "assume_season_by_window": True, "production_cycle_gap_days": 180,
        })
        assert components == (plugin.management, plugin.correction, plugin.monitor, plugin.api, plugin.api.logs)
        assert plugin.history is not previous_history
        assert plugin.api.history is plugin.correction.history is plugin.history
        assert plugin.api.config is plugin.correction.config is plugin.monitor.config is plugin.config
        assert plugin.correction.use_case is not previous_use_case
        assert plugin.correction.use_case.grace_episodes == 5
        assert plugin.correction.use_case.assume_season_by_window is True
        assert plugin.correction.use_case.production_cycle_gap_days == 180
        assert plugin.runtime.generation == generation + 1
        assert plugin.runtime.config is not plugin.config
        status = client.get("/CTMDbATest/status").json()
        assert status["address"] == "http://second:8632/prefix"
        assert status["enabled"] is True and status["correction_enabled"] is False
        history = client.get("/CTMDbATest/history").json()
        assert history["max_records"] == 600 and history["total"] == 1
        assert client.post("/CTMDbATest/probe").status_code == 200
        assert plugin.runtime.token == "second-token"


def test_connection_stop_and_reload_restore_patches_without_rebinding_callbacks(plugin_factory):
    plugin = plugin_factory()
    ready, disconnected = plugin.runtime.ready, plugin.runtime.disconnected
    plugin.init_plugin({"enabled": True})
    plugin.runtime.ready(plugin.runtime.base_url, plugin.runtime.event)
    plugin.runtime.ready(plugin.runtime.base_url, plugin.runtime.event)
    plugin.patch_manager.patch_build_url.assert_called_once()
    plugin.patch_manager.patch_meta_enhancement.assert_called_once_with(plugin.correct_meta)
    cancelled = threading.Event()
    cancelled.set()
    plugin.runtime.ready("http://ignored", cancelled)
    plugin.patch_manager.patch_build_url.assert_called_once()
    plugin.stop_service()
    plugin.patch_manager.unpatch_all.assert_called_once()
    assert plugin._active_address is None
    plugin.stop_service()
    plugin.patch_manager.unpatch_all.assert_called_once()
    plugin.init_plugin({"enabled": True, "enable_correction": False, "port": 8633})
    assert plugin.runtime.ready is ready and plugin.runtime.disconnected is disconnected
    plugin.runtime.ready(plugin.runtime.base_url, plugin.runtime.event)
    assert plugin.patch_manager.patch_build_url.call_count == 2
    assert plugin.patch_manager.patch_meta_enhancement.call_count == 1


@pytest.mark.parametrize("action", ["start", "restart", "stop", "download", "update"])
def test_control_actions_keep_local_lifecycle_and_monitoring_rules(plugin_factory, action):
    plugin = plugin_factory()
    plugin.init_plugin({"enabled": True})
    if action == "start":
        plugin.stop_service()
    generation = plugin.runtime.generation
    result = plugin.api.control_service(ControlRequest(action=action))
    assert result["enabled"] is True
    assert not plugin.runtime.command_lock.locked()
    if action in {"start", "restart"}:
        assert plugin.runtime.thread.is_alive()
        assert plugin.runtime.generation == generation + 1
        assert not plugin.runtime.event.is_set()
        assert plugin.monitor.monitoring()
    else:
        assert plugin.runtime.thread is None and plugin.runtime.state == "stopped"
        assert not plugin.monitor.monitoring()
        assert plugin.runtime.event.is_set() == (action == "stop")
    assert plugin.runtime.download.call_count == (1 if action in {"download", "update"} else 0)


def test_busy_duplicate_and_disabled_start_guards_do_not_mutate_lifecycle(plugin_factory):
    plugin = plugin_factory()
    plugin.init_plugin({"enabled": True})
    generation = plugin.runtime.generation
    plugin.runtime.command_lock.acquire()
    try:
        with pytest.raises(HTTPException) as error:
            plugin.api.control_service(ControlRequest(action="restart"))
        assert error.value.status_code == 409
        plugin.monitor.collect()
        assert plugin.monitor.history.snapshot()["checked_at"] is None
        assert not plugin.runtime.event.is_set()
    finally:
        plugin.runtime.command_lock.release()
    with pytest.raises(HTTPException) as error:
        plugin.api.control_service(ControlRequest(action="start"))
    assert error.value.status_code == 409 and plugin.runtime.generation == generation
    plugin.init_plugin({"enabled": False})
    with pytest.raises(HTTPException) as error:
        plugin.api.control_service(ControlRequest(action="restart"))
    assert error.value.status_code == 409 and plugin.runtime.thread is None
    assert not plugin.runtime.command_lock.locked()


def test_mapping_cache_keeps_legacy_region_address_id_and_generation_keys(plugin_factory):
    plugin = plugin_factory()
    loader = plugin.correction._load_mapping
    assert loader.cache_region == "app.plugins.curetmdbanime:CureTMDbAnime:_load_mapping"
    loader.cache_clear()
    plugin.runtime.request.side_effect = None
    plugin.runtime.request.return_value = {
        "1": {"13": {"season": "2", "episode": "1"}, "14": None, "bad": {}, "15": {"season": "invalid", "episode": 1}},
        "2": [],
    }
    try:
        assert loader("http://mapping-one", 7654321, 8) == {(1, 13): (2, 1)}
        assert loader("http://mapping-one", 7654321, 8) == {(1, 13): (2, 1)}
        plugin.correction.configure(CureTMDbAnimeConfig(grace_episodes=5))
        loader("http://mapping-one", 7654321, 8)
        assert plugin.runtime.request.call_count == 1
        loader("http://mapping-two", 7654321, 8)
        loader("http://mapping-one", 7654321, 9)
        loader("http://mapping-one", 7654322, 8)
        assert plugin.runtime.request.call_args_list == [
            call("/cache/mapping/7654321", timeout=2, address="http://mapping-one"),
            call("/cache/mapping/7654321", timeout=2, address="http://mapping-two"),
            call("/cache/mapping/7654321", timeout=2, address="http://mapping-one"),
            call("/cache/mapping/7654322", timeout=2, address="http://mapping-one"),
        ]
        plugin.runtime.request.return_value = []
        for _ in range(2):
            with pytest.raises(ServiceError):
                loader("http://invalid-mapping", 7654321, 8)
        assert plugin.runtime.request.call_count == 6
    finally:
        loader.cache_clear()


def test_instance_packages_keep_state_tokens_data_and_two_hour_cache_isolated(plugin_factory, monkeypatch):
    cache_decorator = Mock(wraps=cache_sdk.cached)
    monkeypatch.setattr(cache_sdk, "cached", cache_decorator)
    name = "app.plugins.curetmdbanime_modular_test_clone"
    with instance_package(name) as package:
        package.CureTMDbAnime.__name__ = "CureTMDbAnime_TestClone"
        original = plugin_factory()
        cloned = plugin_factory(package)
        original.init_plugin({"enabled": True})
        cloned.init_plugin({"enabled": True})
        assert original.runtime is not cloned.runtime
        assert original.api is not cloned.api and original.monitor is not cloned.monitor
        assert original.runtime.directory != cloned.runtime.directory
        assert original.management.token() != cloned.management.token()
        original.save_data(key="instance-only", value={"owner": "original"})
        assert cloned.get_data(key="instance-only") is None
        record(original.history)
        assert cloned.history.groups()["total"] == 0
        original.monitor.history.record(upstream_result())
        assert cloned.monitor.history.snapshot()["checked_at"] is None
        assert cloned.runtime.ready.__self__ is cloned
        assert cloned.api.__class__.__module__ == name + ".api"
        assert cloned.correction.__class__.__module__ == name + ".correction"
        assert cloned.correction._load_mapping.cache_region == name + ":CureTMDbAnime:_load_mapping"
        assert call(region=name + ":CureTMDbAnime:_load_mapping", ttl=7200) in cache_decorator.call_args_list
        original.stop_service()
        cloned.stop_service()


@pytest.mark.parametrize("change", [{"external_url": "http://changed:8632"}, {"management_token": "new-token"}, {"enabled": False}])
def test_reload_invalidates_inflight_sse_and_reclaims_resources(plugin_factory, sdk_log_stream, change):
    plugin = plugin_factory()
    plugin.init_plugin({"enabled": True, "service_mode": "external", "management_token": "secret"})
    sdk_log_stream.blocked = True

    async def exercise():
        response = await stream_request(plugin)
        try:
            assert await anext(response.body_iterator) == b": heartbeat\n\n"
            pending = asyncio.create_task(anext(response.body_iterator))
            await asyncio.sleep(0.01)
            await asyncio.to_thread(plugin.init_plugin, {**plugin.config.model_dump(), **change})
            with pytest.raises(StopAsyncIteration):
                await asyncio.wait_for(pending, timeout=2)
        finally:
            await response.aclose()
        assert sdk_log_stream.opened == sdk_log_stream.closed == 1
        assert sdk_log_stream.read_closed
        assert not plugin.runtime.command_lock.locked()

    asyncio.run(exercise())


@pytest.mark.parametrize("reason", ["no_meta", "no_media", "non_tv", "non_anime", "disabled", "offset_words"])
def test_correction_skip_branches_still_record_without_mapping_io(plugin_factory, reason):
    plugin = plugin_factory()
    plugin.init_plugin({"enabled": True})
    meta, media = Meta(), anime_media()
    correct = Mock()
    plugin.correction.use_case = SimpleNamespace(correct=correct)
    if reason == "no_meta":
        meta = None
    elif reason == "no_media":
        media = None
    elif reason == "non_tv":
        media.type.name = "MOVIE"
    elif reason == "non_anime":
        media.genre_ids = []
    elif reason == "disabled":
        plugin.config.enable_correction = False
    else:
        meta.apply_words = ["a >> b <> c"]
    assert plugin.correct_meta(meta, media) is meta
    last = plugin.history.groups()["items"][0]["last"]
    assert last["result"] == "skipped" and last["reason"]
    correct.assert_not_called()
    plugin.runtime.request.assert_not_called()


@pytest.mark.parametrize("title", ["动画", "Example.Anime.S01.1080p.WEB-DL"])
@pytest.mark.parametrize("has_tmdb_seasons", [True, False])
def test_correction_skips_missing_episodes_before_tmdb_or_mapping_io(
    plugin_factory, monkeypatch, title, has_tmdb_seasons
):
    from app.plugins.curetmdbanime import correction

    plugin = plugin_factory()
    plugin.init_plugin({"enabled": True})
    meta, media = MetaInfo(title=title, custom_words=[]), anime_media()
    assert not meta.episode_list
    if not has_tmdb_seasons:
        media.seasons = {}
    before = deepcopy(vars(meta))
    original_range = meta.season_episode
    correct = Mock(wraps=plugin.correction.use_case.correct)
    monkeypatch.setattr(plugin.correction.use_case, "correct", correct)
    mapping = Mock(return_value={})
    monkeypatch.setattr(plugin.correction, "_load_mapping", mapping)
    plugin.chain.tmdb_info.side_effect = AssertionError("不应查询 TMDB")
    log = Mock()
    monkeypatch.setattr(correction, "logger", log)

    assert plugin.correct_meta(meta, media, source="recognition") is meta
    assert vars(meta) == before
    last = plugin.history.records("TV:123")["items"][0]
    assert last["result"] == "skipped"
    assert last["reason"] == "资源未解析出集号，跳过季集修正"
    assert last["original_range"] == last["final_range"] == original_range
    assert last["source"] == "recognition"
    correct.assert_not_called()
    mapping.assert_not_called()
    plugin.chain.tmdb_info.assert_not_called()
    plugin.runtime.request.assert_not_called()
    plugin.patch_manager.get_torrent_pubdate.assert_not_called()
    log.warning.assert_not_called()


@pytest.mark.parametrize("has_episodes", [True, False])
def test_correction_prefers_download_history_and_keeps_attempt_source(plugin_factory, has_episodes):
    plugin = plugin_factory()
    plugin.init_plugin({"enabled": True})
    meta = Meta() if has_episodes else MetaInfo(title="Example.Anime.S01.1080p.WEB-DL", custom_words=[])
    media = anime_media()
    media.seasons = {}
    correct = Mock()
    plugin.correction.use_case = SimpleNamespace(correct=correct)
    history = SimpleNamespace(seasons="S02", episodes="E01-E02")
    assert plugin.correct_meta(meta, media, history, source="transfer") is meta
    assert meta.season_list == [2] and meta.episode_list == [1, 2]
    last = plugin.history.records("TV:123")["items"][0]
    assert last["result"] == "changed" and last["strategy"] == "download_history"
    assert last["source"] == "download_history"
    correct.assert_not_called()
    plugin.chain.tmdb_info.assert_not_called()
    plugin.runtime.request.assert_not_called()
    plugin.patch_manager.get_torrent_pubdate.assert_not_called()


def test_pubdate_source_and_failed_history_writes_do_not_escape_correction(plugin_factory, monkeypatch):
    from app.plugins.curetmdbanime import correction

    plugin = plugin_factory()
    plugin.init_plugin({"enabled": True})
    meta, media = Meta(), anime_media()
    original = EpisodeRange(EpisodePoint(1, 13), EpisodePoint(1, 13))
    decision = RangeAdjustmentDecision(original, original, None, reasons=("保持原始范围",))
    correct = Mock(return_value=decision)
    plugin.correction.use_case = SimpleNamespace(correct=correct)
    plugin.patch_manager.get_torrent_pubdate.return_value = "2026-07-05"
    loader = plugin.correction._load_mapping
    loader.cache_clear()
    try:
        assert plugin.correct_meta(meta, media, source="search") is meta
        assert correct.call_args.kwargs["publish_date"] == "2026-07-05"
        assert correct.call_args.kwargs["source"] == "torrent_pubdate"
        assert plugin.history.records("TV:123")["items"][0]["source"] == "torrent_pubdate"
        log = Mock()
        monkeypatch.setattr(correction, "logger", log)
        plugin.history.record = Mock(side_effect=OSError("storage unavailable"))
        assert plugin.correct_meta(meta, media) is meta
        log.error.assert_called_once_with("CTMDbA 修正历史写入失败，请检查插件数据存储")
    finally:
        loader.cache_clear()


