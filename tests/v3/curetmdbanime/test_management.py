"""离线测试：使用隔离的插件键值存储/本地 HTTP，不访问公网。"""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
from contextlib import asynccontextmanager
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from app.plugins.curetmdbanime import CureTMDbAnime
from app.plugins.curetmdbanime.api import PluginAPI
from app.plugins.curetmdbanime.config import (
    CleanupRequest,
    ControlRequest,
    CureTMDbAnimeConfig,
)
from app.plugins.curetmdbanime.correction import CorrectionService
from app.plugins.curetmdbanime.history import HistoryStore
from app.plugins.curetmdbanime.management import ManagementClient
from app.plugins.curetmdbanime.monitor import UpstreamMonitor
from app.plugins.curetmdbanime.models import (
    EpisodePoint,
    EpisodeRange,
    RangeAdjustmentDecision,
)
from app.plugins.curetmdbanime.runtime import ServiceController, ServiceError
from app.plugins.curetmdbanime.upstreams import UpstreamHistoryStore
from app.sdk.config import settings
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient


def log_entry(number):
    return {"id": number, "timestamp": "2026-07-05T10:20:30Z", "level": "info", "message": f"中文日志 {number}"}


def log_page(ids=(7, 8), *, after=10, older=True):
    return {
        "items": [log_entry(number) for number in ids], "next_after": after,
        "has_more": False, "next_before": ids[0] if ids else 0,
        "has_older": older if ids else False, "max_limit": 2000, "gap": False,
        "retention": {"oldest_id": 1, "newest_id": 10, "file_count": 2, "max_files": 5, "max_size_bytes": 10485760},
    }


def log_health(available=True):
    return {"service": "curetmdbanime", "api_version": 1, "version": "dev", "status": "healthy",
            "capabilities": {"logs": True, "persistent_logs": True, "log_stream": True, "upstreams": True},
            "management_auth_required": True, "logging": {**log_page()["retention"], "available": available}}


@pytest.fixture
def log_plugin(upstream_plugin):
    plugin = upstream_plugin
    plugin.runtime.health = log_health()
    plugin.runtime.probe = Mock(return_value=plugin.runtime.health)
    plugin.runtime.request = Mock(return_value=log_page())
    return plugin


def log_app(plugin):
    app = FastAPI()
    for route in plugin.get_api():
        assert route["auth"] == "bear"
        app.add_api_route(route["path"], route["endpoint"], methods=route["methods"],
                          response_model=route["response_model"],
                          **({"response_class": route["response_class"]} if "response_class" in route else {}))
    return app


@pytest.fixture
def sdk_log_stream(monkeypatch):
    from app.plugins.curetmdbanime import runtime

    state = SimpleNamespace(
        code=200, content_type="text/event-stream; charset=utf-8", opened=0, closed=0, reads=0,
        blocked=False, read_closed=False, calls=[],
        payload=(b": heartbeat\n\nid: 10\nevent: cursor\ndata: {\"after\":10}\n\n"
                 b"id: 11\nevent: log\ndata: " + json.dumps(log_entry(11), ensure_ascii=False).encode() + b"\n\n"
                 b"id: 11\nevent: reset\ndata: {\"reason\":\"history_pruned\"}\n\n"
                 b"event: error\ndata: {\"message\":\"replay unavailable\"}\n\n"),
    )

    class Client:
        @asynccontextmanager
        async def get_stream(self, url, **kwargs):
            state.calls.append((url, kwargs))
            state.opened += 1

            async def chunks():
                try:
                    if state.blocked:
                        state.reads += 1
                        yield b": heartbeat\n\n"
                        await asyncio.Event().wait()
                    else:
                        # 故意跨 UTF-8 和 SSE 帧切片，代理不得重组/丢失正文。
                        for offset in range(0, len(state.payload), 7):
                            state.reads += 1
                            await asyncio.sleep(0)
                            yield state.payload[offset:offset + 7]
                finally:
                    state.read_closed = True

            try:
                yield SimpleNamespace(status_code=state.code, headers={"content-type": state.content_type}, aiter_bytes=chunks)
            finally:
                state.closed += 1

    state.factory = Mock(return_value=Client())
    monkeypatch.setattr(runtime, "AsyncRequestUtils", state.factory)
    return state


@pytest.fixture
def store():
    values = {}
    plugin = Mock(spec=["get_data", "save_data", "del_data"])

    def get_data(key=None):
        if key is not None:
            return json.loads(values.get(key, "null"))
        return [
            SimpleNamespace(key=key, value=json.loads(value))
            for key, value in values.items()
        ]

    plugin.get_data.side_effect = get_data
    plugin.save_data.side_effect = lambda *, key, value: values.__setitem__(
        key, json.dumps(value)
    )
    plugin.del_data.side_effect = lambda *, key: values.pop(key, None)
    return HistoryStore(plugin, max_records=100)


def record(store, title="测试动画", result="changed", media_key="TV:123"):
    store.record(
        media_key=media_key,
        tmdb_id="123",
        title=title,
        resource_title="资源 E13",
        result=result,
        original_range="S01E13",
        final_range="S02E01",
        reason="测试",
        strategy="mapping",
        source="search",
    )


@pytest.fixture
def upstream_clock():
    return SimpleNamespace(now=1_700_000_000 // 1800 * 1800 + 30.0)


@pytest.fixture
def upstream_store(store, upstream_clock):
    return UpstreamHistoryStore(store.plugin, "target-a", clock=lambda: upstream_clock.now)


@pytest.fixture
def upstream_plugin(store, upstream_store, tmp_path):
    plugin = object.__new__(CureTMDbAnime)
    plugin.config = CureTMDbAnimeConfig(enabled=True, service_mode="external", management_token="secret")
    plugin.runtime = ServiceController(tmp_path, "binary", "1.4.0", Mock(), Mock())
    plugin.runtime.config = plugin.config
    plugin.runtime.state = "connecting"
    plugin.runtime.health = {"capabilities": {"upstreams": True}, "version": "dev"}
    plugin.runtime.probe = Mock(return_value=plugin.runtime.health)
    plugin.runtime.request = Mock(return_value=upstream_result())
    plugin.patch_manager = SimpleNamespace(is_patched=lambda: False)
    plugin.history = store
    plugin.chain = Mock()
    for method in ("get_data", "save_data", "del_data"):
        setattr(plugin, method, getattr(store.plugin, method))
    plugin.management = ManagementClient(plugin.runtime, plugin._management_token)
    plugin.correction = CorrectionService(
        runtime=plugin.runtime, patch_manager=plugin.patch_manager, chain=plugin.chain,
        config_provider=lambda: plugin.config, history_provider=lambda: plugin.history,
    )
    plugin.monitor = UpstreamMonitor(
        runtime=plugin.runtime, management=plugin.management, storage=plugin,
        config_provider=lambda: plugin.config,
    )
    plugin.monitor.history = upstream_store
    plugin.api = PluginAPI(
        runtime=plugin.runtime, patch_manager=plugin.patch_manager, management=plugin.management,
        monitor=plugin.monitor, config_provider=lambda: plugin.config,
        history_provider=lambda: plugin.history,
    )
    return plugin


def upstream_result(code=200, latency=100):
    return {"items": [
        {"name": name, "reachable": code != 0, "available": 200 <= code < 300,
         "status_code": code, "latency_ms": latency, "message": "probe result"}
        for name in UpstreamHistoryStore.names
    ]}


def test_management_client_reads_current_token_without_taking_command_lock(upstream_plugin):
    plugin = upstream_plugin
    plugin.runtime.command_lock.acquire()
    try:
        assert plugin.management.request("/management/upstreams", timeout=8) == upstream_result()
        assert plugin.runtime.token == "secret"
        plugin.config.management_token = "new-token"
        plugin.management.request("/management/upstreams")
        assert plugin.runtime.token == "new-token"
        assert plugin.runtime.probe.call_count == 2
        assert plugin.runtime.command_lock.locked()
    finally:
        plugin.runtime.command_lock.release()


@pytest.mark.parametrize("failure, code, message", [
    (ServiceError("failure token=secret"), 502, "failure token=[REDACTED]"),
    (ServiceError("storage unavailable", 503), 503, "storage unavailable"),
    (ServiceError("rate limited", 429), 429, "rate limited"),
    (ValueError("internal secret"), 502, "服务请求失败或超时"),
])
def test_management_client_raises_service_errors_not_http_exceptions(upstream_plugin, failure, code, message):
    upstream_plugin.runtime.request.side_effect = failure
    with pytest.raises(ServiceError) as error:
        upstream_plugin.management.request("/management/upstreams")
    assert error.value.status_code == code
    assert str(error.value) == message


def test_upstream_history_empty_is_unknown_and_read_only(upstream_store):
    result = upstream_store.snapshot()
    assert result["interval_seconds"] == 1800
    assert result["window_end"] - result["window_start"] == 86400
    assert result["checked_at"] is None
    assert [row["name"] for row in result["items"]] == ["tmdb", "tvdb", "bangumi"]
    for row in result["items"]:
        assert len(row["samples"]) == 48
        assert all(sample["state"] == "unknown" for sample in row["samples"])
        assert row["latest"] is None
        assert row["stats"]["sample_count"] == 0
        assert row["stats"]["reachable_count"] == 0
        for metric in ("reachability_percent", "avg_latency_ms", "p90_latency_ms"):
            assert row["stats"][metric] is None
    upstream_store.prune()
    upstream_store.plugin.save_data.assert_not_called()


def test_upstream_history_persists_and_correction_cleanup_preserves_it(
    upstream_store, upstream_clock, store
):
    store.plugin.save_data(key="local_management_token", value="secret")
    record(store)
    assert upstream_store.record(upstream_result())
    expected = upstream_store.snapshot()
    reloaded = UpstreamHistoryStore(store.plugin, "target-a", clock=lambda: upstream_clock.now)
    reloaded.prune()
    assert reloaded.snapshot() == expected
    assert store.cleanup(CleanupRequest(scope="all", confirmed=True)) == {"deleted": 1}
    assert reloaded.snapshot() == expected
    assert store.plugin.get_data(key="local_management_token") == "secret"
    assert expected["items"][0]["latest"]["checked_at"] == upstream_clock.now


@pytest.mark.parametrize("code", [401, 403, 429, 503])
def test_upstream_history_recomputes_reachability_from_saved_samples_without_rewriting(
    upstream_store, upstream_clock, code
):
    upstream_store.record(upstream_result(code))
    persisted = upstream_store.plugin.get_data(key=upstream_store.storage_key)
    assert all(item["available"] is False for item in persisted["samples"][0]["items"])
    upstream_store.plugin.reset_mock()
    reloaded = UpstreamHistoryStore(
        upstream_store.plugin, upstream_store.identity, clock=lambda: upstream_clock.now
    )
    for row in reloaded.snapshot()["items"]:
        assert row["stats"]["sample_count"] == 1
        assert row["stats"]["reachable_count"] == 1
        assert row["stats"]["reachability_percent"] == 100
    assert upstream_store.plugin.get_data(key=upstream_store.storage_key) == persisted
    upstream_store.plugin.save_data.assert_not_called()


def test_upstream_history_stats_distinguish_http_timeout_and_unknown(
    upstream_store, upstream_clock
):
    upstream_store.record(upstream_result(200, 100))
    upstream_clock.now += 1800
    upstream_store.record(upstream_result(401, 300))
    upstream_clock.now += 1800
    upstream_store.record(upstream_result(0, 5000))
    upstream_clock.now += 1800
    upstream_store.record(error="management unavailable token=secret")
    row = upstream_store.snapshot()["items"][0]
    assert [sample["state"] for sample in row["samples"][-4:]] == [
        "available", "degraded", "failed", "unknown"
    ]
    assert row["stats"] == {
        "sample_count": 3, "reachable_count": 2, "reachability_percent": 66.67,
        "latency_sample_count": 2, "avg_latency_ms": 200.0, "p90_latency_ms": 300,
    }
    assert row["samples"][-2]["latency_ms"] == 5000
    assert "secret" not in row["latest"]["message"]
    assert "[REDACTED]" in row["latest"]["message"]


def test_upstream_history_nearest_rank_p90_and_valid_zero_latency(upstream_store, upstream_clock):
    for latency in range(10, 101, 10):
        upstream_store.record(upstream_result(latency=latency))
        upstream_clock.now += 1800
    stats = upstream_store.snapshot()["items"][0]["stats"]
    assert stats["sample_count"] == 10
    assert stats["avg_latency_ms"] == 55
    assert stats["p90_latency_ms"] == 90
    upstream_clock.now += 48 * 1800
    upstream_store.record(upstream_result(latency=0))
    stats = upstream_store.snapshot()["items"][0]["stats"]
    assert stats["latency_sample_count"] == 1
    assert stats["avg_latency_ms"] == 0
    assert stats["p90_latency_ms"] == 0


def test_upstream_history_window_retention_and_current_gap(upstream_store, upstream_clock):
    for _ in range(60):
        upstream_store.record(upstream_result())
        upstream_clock.now += 1800
    result = upstream_store.snapshot()
    row = result["items"][0]
    assert len(row["samples"]) == 48
    assert row["stats"]["sample_count"] == 47
    assert row["samples"][0]["slot_start"] == result["window_start"]
    assert row["samples"][-1]["slot_end"] == result["window_end"]
    assert row["samples"][-1]["checked_at"] is None
    raw = upstream_store.plugin.get_data(key=upstream_store.storage_key)
    assert len(raw["samples"]) == 48
    upstream_store.plugin.reset_mock()
    upstream_store.snapshot()
    upstream_store.plugin.save_data.assert_not_called()
    upstream_store.prune()
    assert len(upstream_store.plugin.get_data(key=upstream_store.storage_key)["samples"]) == 47
    upstream_clock.now += 48 * 1800
    assert upstream_store.snapshot()["checked_at"] is None
    upstream_store.prune()
    assert upstream_store.plugin.get_data(key=upstream_store.storage_key)["samples"] == []


def test_upstream_history_deduplicates_without_overwriting(upstream_store, upstream_clock):
    assert upstream_store.needs_sample()
    assert upstream_store.record(upstream_result())
    expected = upstream_store.snapshot()
    upstream_store.plugin.reset_mock()
    assert not upstream_store.needs_sample()
    assert not upstream_store.record(upstream_result(503, 1000))
    assert upstream_store.snapshot() == expected
    upstream_store.plugin.save_data.assert_not_called()
    upstream_clock.now += 1800
    assert upstream_store.needs_sample()


def test_upstream_history_uses_attempt_start_slot_when_probe_crosses_boundary(
    upstream_store, upstream_clock
):
    sampled_at = upstream_clock.now
    upstream_clock.now += 1800
    assert upstream_store.record(upstream_result(), sampled_at=sampled_at)
    row = upstream_store.snapshot()["items"][0]
    assert row["samples"][-2]["state"] == "available"
    assert row["samples"][-2]["checked_at"] == upstream_clock.now
    assert row["samples"][-1]["state"] == "unknown"
    assert upstream_store.needs_sample()


@pytest.mark.parametrize("code", [200, 204, 401, 403, 429, 503, 0])
def test_upstream_history_reachability_rate_ignores_response_status(upstream_store, code):
    upstream_store.record(upstream_result(code))
    row = upstream_store.snapshot()["items"][0]
    expected = "available" if 200 <= code < 300 else "degraded" if code else "failed"
    assert row["latest"]["state"] == expected
    assert row["stats"]["sample_count"] == 1
    assert row["stats"]["reachable_count"] == (1 if code else 0)
    assert row["stats"]["reachability_percent"] == (100 if code else 0)


@pytest.mark.parametrize("latency", [None, -1, True, "100", float("nan"), float("inf"), 10**400])
def test_upstream_history_invalid_latency_is_not_zero(upstream_store, latency):
    upstream_store.record(upstream_result(401, latency=latency))
    row = upstream_store.snapshot()["items"][0]
    assert row["latest"]["latency_ms"] is None
    assert row["latest"]["reachable"] is True
    assert row["latest"]["available"] is False
    assert row["stats"]["sample_count"] == 1
    assert row["stats"]["reachable_count"] == 1
    assert row["stats"]["reachability_percent"] == 100
    assert row["stats"]["latency_sample_count"] == 0
    assert row["stats"]["avg_latency_ms"] is None
    assert row["stats"]["p90_latency_ms"] is None


def test_upstream_history_invalid_missing_and_duplicate_items_are_unknown(upstream_store):
    data = upstream_result()
    data["items"][0]["reachable"] = "true"
    data["items"].append(dict(data["items"][1]))
    data["items"] = [item for item in data["items"] if item["name"] != "bangumi"]
    upstream_store.record(data)
    for row in upstream_store.snapshot()["items"]:
        assert row["latest"]["state"] == "unknown"
        assert row["stats"]["sample_count"] == 0
        assert row["stats"]["reachable_count"] == 0
        assert row["stats"]["reachability_percent"] is None


def test_upstream_history_fingerprint_and_target_change(upstream_store, upstream_clock):
    fingerprint = UpstreamHistoryStore.fingerprint
    assert fingerprint({"mode": "local", "address": "http://a"}) == fingerprint(
        {"address": "http://a", "mode": "local"}
    )
    assert fingerprint({"address": "http://a"}) != fingerprint({"address": "http://b"})
    assert "secret" not in fingerprint({"proxy": "http://user:secret@proxy"})
    upstream_store.record(upstream_result())
    switched = UpstreamHistoryStore(upstream_store.plugin, "target-b", clock=lambda: upstream_clock.now)
    assert switched.snapshot()["checked_at"] is None
    switched.prune()
    raw = switched.plugin.get_data(key=switched.storage_key)
    assert raw["identity"] == "target-b"
    assert raw["samples"] == []


def test_upstream_history_failed_write_keeps_previous_samples(upstream_store, upstream_clock):
    upstream_store.record(upstream_result())
    upstream_clock.now += 1800
    expected = upstream_store.snapshot()
    upstream_store.plugin.save_data.side_effect = OSError("storage unavailable")
    with pytest.raises(OSError):
        upstream_store.record(upstream_result())
    assert upstream_store.snapshot() == expected
    assert upstream_store.needs_sample()


def test_upstream_monitor_registers_before_service_is_connected(upstream_plugin):
    assert upstream_plugin.get_state() is True
    services = {row["id"]: row for row in upstream_plugin.get_service()}
    assert services["CTMDbAHistoryCleanup"]["kwargs"] == {"hours": 6}
    monitor = services["CTMDbAUpstreamMonitor"]
    assert monitor["trigger"] == "interval"
    assert monitor["kwargs"] == {"minutes": 30}
    assert monitor["func"] == upstream_plugin.collect_upstream_history
    upstream_plugin.config.enabled = False
    assert upstream_plugin.get_state() is False


def test_upstream_monitor_only_scheduled_callback_records(upstream_plugin):
    plugin = upstream_plugin
    assert plugin.api.get_upstream_history()["checked_at"] is None
    assert plugin.api.probe_service()["health"]["capabilities"]["upstreams"]
    assert plugin.api.get_upstreams() == upstream_result()
    plugin.save_data.assert_not_called()
    monitor = next(row for row in plugin.get_service() if row["id"] == "CTMDbAUpstreamMonitor")
    monitor["func"]()
    assert plugin.save_data.call_count == 1
    expected = plugin.api.get_upstream_history()
    plugin.api.get_upstreams()
    monitor["func"]()  # 同格重复调用不重复探测、不写库
    assert plugin.api.get_upstream_history() == expected
    assert plugin.save_data.call_count == 1
    assert expected["items"][0]["stats"]["reachability_percent"] == 100
    assert not plugin.runtime.command_lock.locked()


def test_upstream_monitor_history_api_is_bear_and_read_only(upstream_plugin):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    for route in upstream_plugin.get_api():
        assert route["auth"] == "bear"
        app.add_api_route(route["path"], route["endpoint"], methods=route["methods"])
    with TestClient(app) as client:
        result = client.get("/upstreams/history")
        assert result.status_code == 200
        assert result.json()["interval_seconds"] == 1800
        assert result.json()["monitoring"] is True
        upstream_plugin.runtime.request.assert_not_called()
        upstream_plugin.runtime.probe.assert_not_called()
        upstream_plugin.save_data.assert_not_called()
        assert client.post("/probe").status_code == 200
        assert client.get("/upstreams").status_code == 200
        assert client.get("/upstreams/history").json()["checked_at"] is None
        upstream_plugin.save_data.assert_not_called()
        upstream_plugin.monitor.history = None
        assert client.get("/upstreams/history").status_code == 503


@pytest.mark.parametrize("method", ["probe_service", "get_upstreams"])
def test_upstream_monitor_manual_failures_never_change_persisted_metrics(
    upstream_plugin, upstream_clock, method
):
    plugin = upstream_plugin
    plugin.collect_upstream_history()
    upstream_clock.now += 1800
    expected = plugin.monitor.history.snapshot()
    persisted = plugin.get_data(key=UpstreamHistoryStore.storage_key)
    plugin.save_data.reset_mock()
    if method == "probe_service":
        plugin.runtime.probe.side_effect = ServiceError("service unreachable")
    else:
        plugin.runtime.request.side_effect = ServiceError("management token mismatch")
    with pytest.raises(HTTPException) as error:
        getattr(plugin.api, method)()
    assert error.value.status_code == 502
    assert plugin.monitor.history.snapshot() == expected
    assert plugin.get_data(key=UpstreamHistoryStore.storage_key) == persisted
    plugin.save_data.assert_not_called()
    assert not plugin.runtime.command_lock.locked()


@pytest.mark.parametrize("failure", ["health", "capability", "auth", "invalid"])
def test_upstream_monitor_management_failures_are_gray_not_upstream_outages(
    upstream_plugin, upstream_clock, failure
):
    plugin = upstream_plugin
    plugin.collect_upstream_history()
    upstream_clock.now += 1800
    if failure == "health":
        plugin.runtime.probe.side_effect = ServiceError("service connection failed token=secret")
    elif failure == "capability":
        plugin.runtime.probe.return_value = {"capabilities": {}}
    elif failure == "auth":
        plugin.runtime.request.side_effect = ServiceError("management token mismatch token=secret")
    else:
        plugin.runtime.request.return_value = {"items": "invalid"}
    plugin.collect_upstream_history()
    result = plugin.api.get_upstream_history()
    assert result["monitoring"] is True
    for row in result["items"]:
        assert row["latest"]["state"] == "unknown"
        assert row["latest"]["reachable"] is None
        assert "secret" not in row["latest"]["message"]
        assert row["stats"]["sample_count"] == 1
        assert row["stats"]["reachable_count"] == 1
        assert row["stats"]["reachability_percent"] == 100
    assert not plugin.runtime.command_lock.locked()


@pytest.mark.parametrize("pause", ["disabled", "stopped", "downloading", "event"])
def test_upstream_monitor_pauses_without_deleting_history(upstream_plugin, upstream_clock, pause):
    plugin = upstream_plugin
    plugin.collect_upstream_history()
    upstream_clock.now += 1800
    expected = plugin.monitor.history.snapshot()
    plugin.runtime.request.reset_mock()
    plugin.save_data.reset_mock()
    if pause == "disabled":
        plugin.config.enabled = False
    elif pause == "event":
        plugin.runtime.event.set()
    else:
        plugin.runtime.state = pause
    plugin.collect_upstream_history()
    result = plugin.api.get_upstream_history()
    assert result["monitoring"] is False
    assert "暂停" in result["message"]
    assert plugin.monitor.history.snapshot() == expected
    assert result["items"][0]["samples"][-1]["state"] == "unknown"
    plugin.runtime.request.assert_not_called()
    plugin.save_data.assert_not_called()


def test_upstream_monitor_busy_manual_and_control_do_not_create_false_failures(upstream_plugin):
    plugin = upstream_plugin
    plugin.config.service_mode = "local"
    plugin.save_data(key="local_management_token", value="secret")
    entered, release = threading.Event(), threading.Event()

    def request(*_args):
        entered.set()
        assert release.wait(5)
        return upstream_result()

    plugin.runtime.request.side_effect = request
    thread = threading.Thread(target=plugin.collect_upstream_history)
    thread.start()
    try:
        assert entered.wait(2)
        for operation in (
            plugin.api.probe_service,
            plugin.api.get_upstreams,
            lambda: plugin.api.control_service(ControlRequest(action="stop")),
        ):
            with pytest.raises(HTTPException) as error:
                operation()
            assert error.value.status_code == 409
        plugin.collect_upstream_history()  # 自动任务遇忙只跳过，不记录失败
        assert not plugin.runtime.event.is_set()
        assert plugin.monitor.history.snapshot()["checked_at"] is None
    finally:
        release.set()
        thread.join(timeout=5)
    assert not thread.is_alive()
    assert not plugin.runtime.command_lock.locked()
    row = plugin.monitor.history.snapshot()["items"][0]
    assert row["latest"]["state"] == "available"
    assert row["stats"]["sample_count"] == 1
    assert plugin.runtime.request.call_count == 1


def test_upstream_monitor_stop_waits_for_inflight_sample_then_pauses(upstream_plugin, upstream_clock):
    plugin = upstream_plugin
    entered, release = threading.Event(), threading.Event()

    def request(*_args):
        entered.set()
        assert release.wait(5)
        return upstream_result()

    plugin.runtime.request.side_effect = request
    collecting = threading.Thread(target=plugin.collect_upstream_history)
    collecting.start()
    stopping = threading.Thread(target=plugin.stop_service)
    try:
        assert entered.wait(2)
        stopping.start()
        assert not plugin.runtime.event.is_set()
    finally:
        release.set()
        collecting.join(timeout=5)
        if stopping.ident is not None:
            stopping.join(timeout=5)
    assert not collecting.is_alive() and not stopping.is_alive()
    assert plugin.runtime.event.is_set()
    upstream_clock.now += 1800
    plugin.collect_upstream_history()
    assert plugin.runtime.request.call_count == 1
    result = plugin.api.get_upstream_history()
    assert result["monitoring"] is False
    assert result["items"][0]["stats"]["sample_count"] == 1


def test_upstream_monitor_uses_effective_local_upstreams_only(upstream_plugin, monkeypatch):
    from app.plugins.curetmdbanime import runtime

    proxy_settings = SimpleNamespace(
        BANGUMI_PROXY_ENABLE=False, BANGUMI_API_DOMAIN="https://unused.bangumi",
        TMDB_API_DOMAIN="tmdb.example", PROXY_HOST="http://user:secret@proxy",
    )
    monkeypatch.setattr(runtime, "settings", proxy_settings)
    plugin = upstream_plugin
    plugin.config.service_mode = "local"
    identity = plugin.monitor.identity()
    plugin.config.enable_correction = False
    plugin.config.grace_episodes = 5
    plugin.config.source = "https://different-source/tv.json"
    plugin.config.management_token = "changed-token"
    plugin.config.bangumi_api_url = "https://unused-field.bangumi"
    plugin.config.external_url = "http://unused-container"
    assert plugin.monitor.identity() == identity
    plugin.config.source = "--proxy"  # 参数值不应误识别为启动选项
    assert plugin.monitor.identity() == identity
    plugin.config.tvdb_api_url = "https://different-tvdb"
    assert plugin.monitor.identity() != identity
    plugin.config.tvdb_api_url = CureTMDbAnimeConfig().tvdb_api_url
    plugin.config.port += 1
    assert plugin.monitor.identity() != identity
    plugin.config.port -= 1
    proxy_settings.BANGUMI_PROXY_ENABLE = True
    assert plugin.monitor.identity() != identity
    proxy_settings.BANGUMI_PROXY_ENABLE = False
    proxy_settings.PROXY_HOST = ""
    assert plugin.monitor.identity() != identity
    assert "secret" not in identity and "changed-token" not in identity


def test_upstream_monitor_reload_preserves_same_target_and_resets_changed_target(
    upstream_plugin, upstream_clock, monkeypatch
):
    from app.plugins.curetmdbanime import monitor as monitor_module

    class ClockedStore(UpstreamHistoryStore):
        def __init__(self, plugin, identity):
            super().__init__(plugin, identity, clock=lambda: upstream_clock.now)

    monkeypatch.setattr(monitor_module, "UpstreamHistoryStore", ClockedStore)
    plugin = upstream_plugin
    plugin.monitor.prepare()
    plugin.collect_upstream_history()
    expected = plugin.monitor.history.snapshot()
    plugin.runtime.start = Mock()
    config = plugin.config.model_dump()
    plugin.init_plugin(config)
    assert plugin.monitor.history.snapshot() == expected
    plugin.runtime.start.assert_called_once()
    plugin.init_plugin({**config, "management_token": "new-token", "grace_episodes": 5})
    assert plugin.monitor.history.snapshot() == expected
    plugin.init_plugin({**config, "external_url": "http://different-container:8632/prefix"})
    assert plugin.monitor.history.snapshot()["checked_at"] is None
    assert plugin.get_data(key=UpstreamHistoryStore.storage_key)["samples"] == []


def test_upstream_monitor_storage_errors_do_not_block_service_start_or_escape_task(
    upstream_plugin, upstream_clock, monkeypatch
):
    from app.plugins.curetmdbanime import monitor as monitor_module

    plugin = upstream_plugin
    plugin.collect_upstream_history()
    upstream_clock.now += 1800
    expected = plugin.monitor.history.snapshot()
    log = Mock()
    monkeypatch.setattr(monitor_module, "logger", log)
    plugin.save_data.side_effect = OSError("storage unavailable token=secret")
    plugin.collect_upstream_history()
    assert plugin.monitor.history.snapshot() == expected
    assert not plugin.runtime.command_lock.locked()
    plugin.runtime.start = Mock()
    plugin.init_plugin(plugin.config.model_dump())
    plugin.runtime.start.assert_called_once()
    assert log.warning.call_count >= 2
    assert all("secret" not in str(call) for call in log.warning.call_args_list)


def test_upstream_monitor_history_read_errors_are_503_and_do_not_probe(upstream_plugin):
    plugin = upstream_plugin
    plugin.get_data.side_effect = OSError("offline")
    with pytest.raises(HTTPException) as error:
        plugin.api.get_upstream_history()
    assert error.value.status_code == 503
    plugin.runtime.probe.assert_not_called()
    plugin.runtime.request.assert_not_called()
    plugin.save_data.assert_not_called()


def test_history_group_filter_pagination_retention_cleanup(store):
    record(store)
    record(store, result="unchanged")
    record(store, title="另一部", result="failed", media_key="TV:456")
    record(store, title="literal%_", result="skipped", media_key="TV:789")
    result = store.groups(page=1, page_size=1)
    assert result["total"] == 3 and len(result["items"]) == 1
    assert store.groups(query="%_")["total"] == 1  # 搜索通配符应按字面匹配
    assert store.groups(result="changed")["items"][0]["count"] == 1
    assert store.records("TV:123")["total"] == 2
    key = store.key_for("TV:456")
    records = store.plugin.get_data(key=key)
    records[0]["created_at"] = time.time() - 22 * 86400
    store.plugin.save_data(key=key, value=records)
    assert store.groups()["total"] == 2
    deleted = store.cleanup(
        CleanupRequest(scope="filtered", result="skipped", confirmed=True)
    )
    assert deleted["deleted"] == 1
    assert store.records("TV:123")["total"] == 2


@pytest.mark.parametrize("max_records, expected", [(100, 100), (200, 120)])
def test_history_quantity_bound_and_concurrent_recording(store, max_records, expected):
    store.max_records = max_records

    def write_records():
        for _ in range(40):
            record(store)

    threads = [threading.Thread(target=write_records) for _ in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert store.records("TV:123")["total"] == expected


def test_history_persists_via_plugin_key_value_storage(store):
    store.plugin.save_data(key="local_management_token", value="secret")
    record(store)
    reloaded = HistoryStore(store.plugin, max_records=100)
    row = reloaded.records("TV:123")["items"][0]
    assert row["title"] == "测试动画"
    assert row["original_range"] == "S01E13"
    assert row["final_range"] == "S02E01"
    assert isinstance(row["created_at"], float)
    assert len(row["id"]) == 32
    assert store.plugin.get_data(key="local_management_token") == "secret"
    assert not callable(CureTMDbAnime.__dict__.get("get_database_models"))


def test_history_empty_reads_do_not_write(store):
    assert store.groups()["total"] == 0
    assert store.records("TV:123")["items"] == []
    store.prune()
    assert store.cleanup(CleanupRequest(scope="all", confirmed=True)) == {"deleted": 0}
    store.plugin.save_data.assert_not_called()


def test_history_cleanup_all_preserves_unrelated_plugin_data(store):
    store.plugin.save_data(key="local_management_token", value="secret")
    record(store)
    assert store.cleanup(CleanupRequest(scope="all", confirmed=True)) == {"deleted": 1}
    assert store.records("TV:123")["total"] == 0
    assert store.plugin.get_data(key=store.key_for("TV:123")) is None
    assert store.plugin.get_data(key="local_management_token") == "secret"


def test_history_expired_cleanup_and_prune_persist_limits(store):
    record(store)
    record(store, media_key="TV:456")
    key = store.key_for("TV:123")
    records = store.plugin.get_data(key=key)
    records[0]["created_at"] = time.time() - 22 * 86400
    store.plugin.save_data(key=key, value=records)
    assert store.cleanup(CleanupRequest(scope="expired", confirmed=True)) == {
        "deleted": 1
    }
    assert store.plugin.get_data(key=key) is None
    record(store, media_key="TV:789")
    reloaded = HistoryStore(store.plugin, max_records=1)
    reloaded.prune()
    assert reloaded.groups()["total"] == 1
    assert reloaded.records("TV:789")["total"] == 1
    assert len(store.plugin.get_data(key=store.key_for("TV:789"))) == 1
    assert store.plugin.get_data(key=store.key_for("TV:456")) is None


def test_history_filtered_cleanup_combines_media_title_and_result(store):
    record(store, title="Anime", result="failed")
    record(store, title="Anime", result="changed")
    record(store, title="Anime", result="failed", media_key="TV:456")
    assert store.cleanup(
        CleanupRequest(
            scope="filtered",
            query=" anime ",
            result="failed",
            media_key="TV:123",
            confirmed=True,
        )
    ) == {"deleted": 1}
    assert store.records("TV:123")["items"][0]["result"] == "changed"
    assert store.records("TV:456")["total"] == 1


def test_history_media_keys_and_targeted_access(store):
    record(store)
    record(store, media_key="TV:456")
    store.plugin.reset_mock()
    record(store)
    store.plugin.get_data.assert_called_once_with(key=store.key_for("TV:123"))
    store.plugin.save_data.assert_called_once()
    assert store.plugin.save_data.call_args.kwargs["key"] == store.key_for("TV:123")
    store.plugin.reset_mock()
    assert store.records("TV:456")["total"] == 1
    store.plugin.get_data.assert_called_once_with(key=store.key_for("TV:456"))
    store.plugin.save_data.assert_not_called()


def test_history_global_limit_applies_across_media(store, monkeypatch):
    from app.plugins.curetmdbanime import history

    store.max_records = 2
    now = time.time()
    ticks = iter([now + second for second in range(100)])
    monkeypatch.setattr(history, "time", SimpleNamespace(time=lambda: next(ticks)))
    record(store)
    record(store, media_key="TV:456")
    record(store, media_key="TV:789")
    assert store.records("TV:123")["total"] == 0
    assert store.plugin.get_data(key=store.key_for("TV:123")) is None
    assert store.records("TV:456")["total"] == 1
    assert store.records("TV:789")["total"] == 1
    assert store.groups()["retention_days"] == 21


def test_history_retains_three_weeks_with_timestamp_boundary(store, monkeypatch):
    from app.plugins.curetmdbanime import history

    now = time.time()
    monkeypatch.setattr(history, "time", SimpleNamespace(time=lambda: now))
    record(store)
    key = store.key_for("TV:123")
    boundary = now - 21 * 86400
    original = store.plugin.get_data(key=key)[0]
    store.plugin.save_data(
        key=key,
        value=[
            {**original, "id": "old", "created_at": boundary - 1},
            {**original, "id": "boundary", "created_at": boundary},
            {**original, "id": "recent", "created_at": now - 20 * 86400},
        ],
    )
    store.prune()
    assert [row["id"] for row in store.records("TV:123")["items"]] == [
        "recent",
        "boundary",
    ]


def test_history_failed_write_preserves_persisted_records(store):
    record(store)
    store.plugin.save_data.side_effect = OSError("storage unavailable")
    with pytest.raises(OSError):
        record(store, media_key="TV:456")
    assert store.records("TV:123")["total"] == 1
    assert store.records("TV:456")["total"] == 0


def test_config_only_plugin_does_not_advertise_a_page():
    from app.runtime.extensions.plugin.contracts import supports_plugin_hook

    assert CureTMDbAnime.get_render_mode() == ("vue", "dist/assets")
    assert supports_plugin_hook(CureTMDbAnime, "get_form")
    assert not supports_plugin_hook(CureTMDbAnime, "get_page")
    assert CureTMDbAnime.get_page(None) is None


def test_external_mode_rejects_every_lifecycle_operation(upstream_plugin):
    plugin = upstream_plugin
    plugin.config = CureTMDbAnimeConfig(service_mode="external")
    for action in ("start", "stop", "restart", "download", "update"):
        with pytest.raises(HTTPException) as error:
            plugin.api.control_service(ControlRequest(action=action))
        assert error.value.status_code == 409


def test_config_url_validation():
    assert (
        CureTMDbAnimeConfig(external_url="http://container:8632/prefix/").external_url
        == "http://container:8632/prefix"
    )
    for value in (
        "file:///tmp/x",
        "http://user:password@host",
        "https://host?token=foo",
        "http://host:99999",
    ):
        with pytest.raises(ValueError):
            CureTMDbAnimeConfig(external_url=value)


def test_external_monitor_lifecycle_and_management_token(tmp_path):
    import json

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/prefix/management/health":
                data = {
                    "service": "curetmdbanime",
                    "api_version": 1,
                    "status": "healthy",
                    "version": "dev",
                    "capabilities": {"logs": True},
                }
                self.send_response(200)
            elif self.headers.get("Authorization") == "Bearer secret":
                data = {"items": []}
                self.send_response(200)
            else:
                data = {}
                self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(data).encode())

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    ready = threading.Event()
    controller = ServiceController(
        tmp_path, "binary", "1.4.0", lambda *_: ready.set(), Mock()
    )
    controller.start(
        CureTMDbAnimeConfig(
            service_mode="external",
            external_url=f"http://127.0.0.1:{server.server_port}/prefix",
        ),
        "secret",
    )
    try:
        assert ready.wait(3)
        assert controller.snapshot()["controllable"] is False
        assert controller.request("/management/logs") == {"items": []}
        controller.token = "wrong"
        with pytest.raises(ServiceError):
            controller.request("/management/logs")
    finally:
        controller.stop()
        server.shutdown()
        server.server_close()
    assert controller.thread is None and controller.state == "stopped"
    assert not controller.executable.exists()


class Meta:
    def __init__(self):
        self.title = "动画资源 E13"
        self.name = "动画"
        self.apply_words = []
        self.subtitle = ""
        self.season_list = [1]
        self.episode_list = [13]

    @property
    def season_episode(self):
        return f"S{self.season_list[0]:02d}E{self.episode_list[0]:02d}"

    def set_season(self, value):
        self.season_list = value

    def set_episode(self, value):
        self.episode_list = value


@pytest.mark.parametrize("result", ["changed", "unchanged", "skipped", "failed"])
def test_correction_records_all_outcomes(store, result):
    plugin = object.__new__(CureTMDbAnime)
    plugin.config = CureTMDbAnimeConfig(enabled=True)
    plugin.history = store
    plugin.runtime = SimpleNamespace(base_url="http://local", generation=1)
    plugin.patch_manager = SimpleNamespace(get_torrent_pubdate=lambda **_: None)
    plugin.correction = CorrectionService(
        runtime=plugin.runtime, patch_manager=plugin.patch_manager, chain=Mock(),
        config_provider=lambda: plugin.config, history_provider=lambda: plugin.history,
    )
    plugin.correction._load_mapping = lambda *_: {}
    original = EpisodeRange(EpisodePoint(1, 13), EpisodePoint(1, 13))
    final = (
        EpisodeRange(EpisodePoint(2, 1), EpisodePoint(2, 1))
        if result == "changed"
        else original
    )
    decision = RangeAdjustmentDecision(original, final, None, reasons=("测试原因",))
    correct = Mock(return_value=decision)
    if result == "failed":
        correct.side_effect = ValueError("bad range")
    plugin.correction.use_case = SimpleNamespace(correct=correct)
    meta = Meta()
    if result == "skipped":
        meta.apply_words = ["a >> b <> c"]
    media = SimpleNamespace(
        tmdb_id=123,
        title="动画",
        type=SimpleNamespace(name="TV"),
        genre_ids=list(settings.ANIME_GENREIDS),
        seasons={1: 13},
    )
    assert plugin.correct_meta(meta, media) is meta
    row = store.records("TV:123")["items"][0]
    assert row["result"] == result
    assert row["reason"]
    if result == "changed":
        assert row["final_range"] == "S02E01"


def test_process_metrics_are_scoped_to_pid_and_accumulate_tcp_counters(monkeypatch):
    from app.plugins.curetmdbanime import runtime

    controller = ServiceController(Path("/tmp"), "binary", "1.4.0", Mock(), Mock())
    process = SimpleNamespace(pid=4242)
    controller.process = process
    usage = iter([(2.0, 1024), (2.2, 2048)])
    counters = iter([{10: (100, 200)}, {10: (150, 280)}])
    ticks = iter([10.0, 11.0])
    monkeypatch.setattr(controller, "_read_process_usage", lambda _pid: next(usage))
    monkeypatch.setattr(
        controller, "_read_tcp_socket_counters", lambda _pid: next(counters)
    )
    monkeypatch.setattr(runtime.time, "monotonic", lambda: next(ticks))

    controller._sample_process_metrics(process)
    first = controller.process_metrics
    assert first["pid"] == 4242
    assert first["memory_bytes"] == 1024
    assert first["cpu_percent"] is None
    assert (first["network_rx_bytes"], first["network_tx_bytes"]) == (100, 200)

    controller._sample_process_metrics(process)
    second = controller.process_metrics
    assert second["memory_bytes"] == 2048
    assert second["cpu_percent"] == pytest.approx(20)
    assert (second["network_rx_bytes"], second["network_tx_bytes"]) == (150, 280)
    assert (second["network_rx_rate"], second["network_tx_rate"]) == (50, 80)


def test_status_snapshot_triggers_sampling_for_a_live_process(tmp_path, monkeypatch):
    controller = ServiceController(tmp_path, "binary", "1.4.0", Mock(), Mock())
    process = SimpleNamespace(pid=4242, poll=lambda: None)
    controller.process = process
    metrics = {"pid": 4242, "memory_bytes": 2048, "cpu_percent": 1.0}
    sample = Mock(
        side_effect=lambda _process: setattr(controller, "process_metrics", metrics)
    )
    monkeypatch.setattr(controller, "_sample_process_metrics", sample)

    status = controller.snapshot()

    sample.assert_called_once_with(process)
    assert status["process_metrics"] == metrics


def test_tcp_counters_only_include_the_requested_process(monkeypatch):
    from app.plugins.curetmdbanime import runtime

    output = "\n".join(
        [
            (
                'ESTAB 0 0 127.0.0.1:1 127.0.0.1:2 '
                'users:(("service",pid=4242,fd=7)) ino:10'
            ),
            " cubic bytes_sent:200 bytes_received:100",
            'ESTAB 0 0 127.0.0.1:3 127.0.0.1:4 users:(("other",pid=7,fd=3)) ino:11',
            " cubic bytes_sent:900 bytes_received:800",
        ]
    )
    monkeypatch.setattr(
        runtime.subprocess,
        "run",
        Mock(return_value=SimpleNamespace(returncode=0, stdout=output)),
    )
    assert ServiceController._read_tcp_socket_counters(4242) == {10: (100, 200)}


def test_tcp_socket_is_matched_by_process_fd_inode_without_ss_pid_metadata(monkeypatch):
    from app.plugins.curetmdbanime import runtime

    monkeypatch.setattr(
        ServiceController, "_process_socket_inodes", staticmethod(lambda _pid: {10})
    )
    monkeypatch.setattr(
        runtime.subprocess,
        "run",
        Mock(
            return_value=SimpleNamespace(
                returncode=0,
                stdout=(
                    "ESTAB 0 0 127.0.0.1:1 127.0.0.1:2 ino:10\n"
                    " cubic bytes_sent:200 bytes_received:100\n"
                ),
            )
        ),
    )

    assert ServiceController._read_tcp_socket_counters(4242) == {10: (100, 200)}


def test_binary_stdout_stderr_are_discarded_without_a_host_writer(tmp_path, monkeypatch):
    from app.plugins.curetmdbanime import runtime

    host_logger = Mock()
    monkeypatch.setattr(runtime, "logger", host_logger)
    ready = threading.Event()
    controller = ServiceController(tmp_path, "binary", "1.4.0", lambda *_: ready.set(), Mock())
    controller.read_version = lambda: "dev"
    controller.probe = Mock(return_value={})
    controller._sample_process_metrics = Mock()
    controller._arguments = lambda: [
        sys.executable, "-u", "-c",
        "import sys,threading; sys.stdout.write('stdout token=secret\\n'*20000); "
        "sys.stderr.write('stderr password=hidden\\n'*20000); threading.Event().wait(30)",
    ]
    controller.log("info", "二进制已安装")
    controller.start(CureTMDbAnimeConfig(enabled=True), "secret")
    try:
        assert ready.wait(3)
        assert controller.process.stdout is None and controller.process.stderr is None
        assert controller.snapshot()["pid"] is not None
        assert "logfile" not in controller.snapshot()
        assert not hasattr(controller, "binary_logs")
        assert not hasattr(controller, "prepare_logfile")
        assert not list(tmp_path.rglob("*.log"))
        host_logger.info.assert_called_once_with("二进制已安装")
        assert host_logger.method_calls == [("info", ("二进制已安装",), {})]
    finally:
        controller.stop()
    assert controller.process is None


def test_external_monitor_does_not_collect_logs_in_the_background(tmp_path):
    ready = threading.Event()
    controller = ServiceController(tmp_path, "binary", "1.4.0", lambda *_: ready.set(), Mock())

    def probe():
        controller.health = log_health()
        return controller.health

    controller.probe = probe
    controller.request = Mock(side_effect=AssertionError("monitor must not request logs"))
    controller.start(CureTMDbAnimeConfig(enabled=True, service_mode="external"), "secret")
    try:
        assert ready.wait(3)
        assert controller.snapshot()["log_available"] is True
        assert controller.snapshot()["log_stream_available"] is True
        controller.request.assert_not_called()
        assert not list(tmp_path.iterdir())
        assert not hasattr(controller, "_collect_external_logs")
    finally:
        controller.stop()


def test_status_log_availability_comes_from_binary_health(tmp_path):
    controller = ServiceController(tmp_path, "binary", "1.4.0", Mock(), Mock())
    assert controller.snapshot()["log_available"] is False
    controller.health = log_health()
    assert controller.snapshot()["log_available"] is True
    controller.health["logging"]["available"] = False
    assert controller.snapshot()["log_available"] is False
    assert controller.snapshot()["log_stream_available"] is True
    assert not list(tmp_path.iterdir())


def test_log_query_contract_and_encoded_filters(log_plugin):
    from urllib.parse import parse_qs, urlsplit

    with TestClient(log_app(log_plugin)) as client:
        response = client.get("/logs", params={"level": "ERROR", "keyword": "番剧 & a+b? /", "after": 0, "limit": 200})
        assert response.status_code == 200
        assert response.json() == log_page()
    path = log_plugin.runtime.request.call_args.args[0]
    params = parse_qs(urlsplit(path).query)
    assert params == {"level": ["error"], "keyword": ["番剧 & a+b? /"], "after": ["0"], "limit": ["200"]}
    assert log_plugin.runtime.token == "secret"
    log_plugin.save_data.assert_not_called()


@pytest.mark.parametrize("query, code", [
    ("limit=0", 422), ("limit=2001", 422), ("after=-1", 422), ("before=0", 422),
    ("before=18446744073709551616", 422), ("before=bad", 422), ("after=0&before=2", 400),
    ("before=1&before=2", 400), ("after=1&after=2", 400), ("limit=1&limit=2", 400), ("level=warning", 400),
])
def test_log_query_invalid_parameters_do_not_contact_service(log_plugin, query, code):
    with TestClient(log_app(log_plugin)) as client:
        assert client.get("/logs?" + query).status_code == code
    log_plugin.runtime.probe.assert_not_called()
    log_plugin.runtime.request.assert_not_called()


def test_log_keyword_is_bounded_by_utf8_bytes(log_plugin):
    with TestClient(log_app(log_plugin)) as client:
        assert client.get("/logs", params={"keyword": "番" * 1366}).status_code == 400
    log_plugin.runtime.request.assert_not_called()


@pytest.mark.parametrize("mutation", [
    lambda page: page.update(next_after=True),
    lambda page: page.update(has_more="true"),
    lambda page: page.update(retention={}),
    lambda page: page["retention"].update(max_size_bytes=True),
    lambda page: page["items"][0].update(id="7"),
    lambda page: page["items"][0].update(level=[]),
    lambda page: page["items"][0].update(timestamp="invalid"),
    lambda page: page["items"].reverse(),
    lambda page: page.update(next_before=8),
    lambda page: page.update(has_older="true"),
    lambda page: page.update(gap=True),
])
def test_log_query_rejects_malformed_pages(log_plugin, mutation):
    value = deepcopy(log_page())
    mutation(value)
    log_plugin.runtime.request.return_value = value
    with TestClient(log_app(log_plugin)) as client:
        assert client.get("/logs").status_code == 502


def test_logs_preserve_scanned_cursor_and_pruned_empty_history(log_plugin):
    with TestClient(log_app(log_plugin)) as client:
        value = log_page((4,), after=9)
        value.update(has_more=True, next_before=0, has_older=False)
        log_plugin.runtime.request.return_value = value
        result = client.get("/logs?after=1").json()
        assert result["next_after"] == 9 > result["items"][-1]["id"]
        empty = log_page((), after=10)
        log_plugin.runtime.request.return_value = empty
        assert client.get("/logs?after=9").json()["next_after"] == 10
        empty = log_page((), after=4)
        empty.update(gap=True, reset="history_pruned")
        empty["retention"]["oldest_id"] = 5
        log_plugin.runtime.request.return_value = empty
        result = client.get("/logs?before=5")
        assert result.status_code == 200
        assert result.json()["items"] == [] and result.json()["reset"] == "history_pruned"


def test_logs_old_forward_only_build_cannot_fake_earlier_history(log_plugin):
    value = log_page()
    value.pop("next_before"); value.pop("has_older")
    log_plugin.runtime.request.return_value = value
    with TestClient(log_app(log_plugin)) as client:
        assert client.get("/logs").status_code == 200
        assert client.get("/logs?before=9").status_code == 502
    log_plugin.runtime.request.return_value = log_page()
    with TestClient(log_app(log_plugin)) as client:
        assert client.get("/logs?before=7").status_code == 502


def test_log_storage_failure_is_503_not_successful_empty_history(log_plugin):
    log_plugin.runtime.probe.return_value = log_health(False)
    with TestClient(log_app(log_plugin)) as client:
        response = client.get("/logs")
        assert response.status_code == 503 and "存储" in response.json()["detail"]
    log_plugin.runtime.request.assert_not_called()


def test_log_management_capabilities_and_redacted_errors(log_plugin):
    with TestClient(log_app(log_plugin)) as client:
        log_plugin.runtime.probe.return_value = {"capabilities": {}}
        assert client.get("/logs").status_code == 502
        log_plugin.runtime.probe.return_value = log_health()
        log_plugin.runtime.request.side_effect = ServiceError("failure token=secret")
        response = client.get("/logs")
        assert response.status_code == 502 and "secret" not in response.text


def test_log_json_headers_optional_token_auth_and_storage_http_codes(tmp_path, monkeypatch):
    from app.plugins.curetmdbanime import runtime

    controller = ServiceController(tmp_path, "binary", "1.4.0", Mock(), Mock())
    controller.config = CureTMDbAnimeConfig(service_mode="external")
    response = SimpleNamespace(status_code=200, json=lambda: {"items": []})
    session = Mock()
    session.__enter__ = Mock(return_value=session); session.__exit__ = Mock(return_value=False)
    session.get.return_value = response
    monkeypatch.setattr(runtime.requests, "Session", Mock(return_value=session))
    controller.request("/management/logs")
    assert session.get.call_args.kwargs["headers"] == {}
    assert session.trust_env is False and session.get.call_args.kwargs["allow_redirects"] is False
    controller.token = "secret"
    controller.request("/management/logs")
    assert session.get.call_args.kwargs["headers"] == {"Authorization": "Bearer secret"}
    controller.request("/management/health")
    assert session.get.call_args.kwargs["headers"] == {}
    for upstream, plugin_code in ((401, 502), (403, 502), (503, 503), (429, 429), (404, 502)):
        response.status_code = upstream
        with pytest.raises(ServiceError) as error:
            controller.request("/management/logs")
        assert error.value.status_code == plugin_code


def test_sse_relay_preserves_frames_and_uses_sdk_security_options(log_plugin, sdk_log_stream):
    route = next(route for route in log_plugin.get_api() if route["path"] == "/logs/stream")
    assert route["response_model"] is None
    with TestClient(log_app(log_plugin)) as client:
        response = client.get("/logs/stream?after=5&keyword=" + "番剧", headers={"Authorization": "Bearer moviepilot-secret", "Last-Event-ID": "invalid"})
        assert response.status_code == 200
        assert response.content == sdk_log_stream.payload
        assert response.headers["content-type"].startswith("text/event-stream")
        assert response.headers["x-accel-buffering"] == "no"
        assert "no-cache" in response.headers["cache-control"]
    url, kwargs = sdk_log_stream.calls[0]
    assert url.endswith("/management/logs/stream")
    assert kwargs["params"]["after"] == 5 and kwargs["params"]["keyword"] == "番剧"
    assert kwargs["timeout"] == (5, 45, 5, 5)
    options = sdk_log_stream.factory.call_args.kwargs
    assert options["headers"]["Authorization"] == "Bearer secret"
    assert "moviepilot-secret" not in str(options)
    assert options["trust_env"] is False and options["follow_redirects"] is False and options["verify"] is True
    assert sdk_log_stream.opened == sdk_log_stream.closed == 1
    assert sdk_log_stream.read_closed is True
    assert not log_plugin.runtime.command_lock.locked()


@pytest.mark.parametrize("path, header, code", [
    ("/logs/stream", "4", 200), ("/logs/stream?after=0", "invalid", 200),
    ("/logs/stream?before=1", "", 400), ("/logs/stream?before=0", "", 422),
    ("/logs/stream?after=1&after=2", "", 400), ("/logs/stream", "-1", 400),
    ("/logs/stream", "18446744073709551616", 400), ("/logs/stream", "invalid", 400),
])
def test_sse_cursor_and_validation_contract(log_plugin, sdk_log_stream, path, header, code):
    with TestClient(log_app(log_plugin)) as client:
        assert client.get(path, headers={"Last-Event-ID": header}).status_code == code
    if code == 200:
        assert sdk_log_stream.calls[0][1]["params"]["after"] == (0 if "after=0" in path else 4)
    else:
        sdk_log_stream.factory.assert_not_called()


@pytest.mark.parametrize("upstream, plugin_code", [(401, 502), (403, 502), (503, 503), (429, 429)])
def test_sse_handshake_errors_close_upstream_before_returning(log_plugin, sdk_log_stream, upstream, plugin_code):
    sdk_log_stream.code = upstream
    with TestClient(log_app(log_plugin)) as client:
        response = client.get("/logs/stream")
        assert response.status_code == plugin_code
        assert "event-stream" not in response.headers["content-type"]
    assert sdk_log_stream.closed == 1 and sdk_log_stream.reads == 0


def test_sse_rejects_non_stream_and_missing_capability(log_plugin, sdk_log_stream):
    sdk_log_stream.content_type = "application/json"
    with TestClient(log_app(log_plugin)) as client:
        assert client.get("/logs/stream").status_code == 502
        log_plugin.runtime.probe.return_value = {"capabilities": {}}
        assert client.get("/logs/stream").status_code == 502
    assert sdk_log_stream.opened == sdk_log_stream.closed == 1


def test_sse_live_only_is_available_without_token_during_storage_failure(log_plugin, sdk_log_stream):
    log_plugin.config.management_token = ""
    log_plugin.runtime.probe.return_value = log_health(False)
    with TestClient(log_app(log_plugin)) as client:
        assert client.get("/logs").status_code == 503
        assert client.get("/logs/stream").status_code == 200
    assert "after" not in sdk_log_stream.calls[0][1]["params"]
    assert "Authorization" not in sdk_log_stream.factory.call_args.kwargs["headers"]


def stream_request(plugin):
    request = Request({"type": "http", "method": "GET", "path": "/logs/stream", "query_string": b"", "headers": []})
    return plugin.api.logs.get_log_stream(request, limit=200, after=0, before=None, level="", keyword="", last_event_id=None)


@pytest.mark.parametrize("change", ["event", "generation", "target", "disconnect", "cancel"])
def test_sse_cancellation_and_lifecycle_changes_reclaim_resources(log_plugin, sdk_log_stream, change):
    sdk_log_stream.blocked = True

    async def exercise():
        response = await stream_request(log_plugin)
        assert await anext(response.body_iterator) == b": heartbeat\n\n"
        pending = asyncio.create_task(anext(response.body_iterator))
        await asyncio.sleep(0.01)
        if change == "event":
            log_plugin.runtime.event.set()
        elif change == "generation":
            log_plugin.runtime.generation += 1
        elif change == "target":
            log_plugin.runtime.config = CureTMDbAnimeConfig(service_mode="external", external_url="http://other:8632")
        else:
            pending.cancel()
        try:
            await asyncio.wait_for(pending, timeout=2)
            pytest.fail("closed stream returned another chunk")
        except (StopAsyncIteration, asyncio.CancelledError):
            pass
        await response.aclose()
        assert sdk_log_stream.read_closed
        assert sdk_log_stream.closed == 1
        assert not log_plugin.runtime.command_lock.locked()
    asyncio.run(exercise())


def test_sse_resources_close_even_if_client_disconnects_before_body(log_plugin, sdk_log_stream):
    from starlette.requests import ClientDisconnect

    async def exercise():
        response = await stream_request(log_plugin)

        async def send(_):
            raise OSError("disconnected before response headers")

        async def receive():
            return {"type": "http.disconnect"}

        with pytest.raises((OSError, ClientDisconnect)):
            await response({"type": "http", "asgi": {"spec_version": "2.4"}}, receive, send)
        assert sdk_log_stream.closed == 1
        assert sdk_log_stream.reads == 0
    asyncio.run(exercise())


def test_control_failure_is_reported_in_plugin_logs_only(upstream_plugin, monkeypatch):
    from app.plugins.curetmdbanime import runtime

    host_logger = Mock()
    monkeypatch.setattr(runtime, "logger", host_logger)
    plugin = upstream_plugin
    plugin.config = CureTMDbAnimeConfig(enabled=True)
    plugin.runtime.config = plugin.config
    monkeypatch.setattr(
        plugin.runtime, "download", Mock(side_effect=ServiceError("token=secret"))
    )
    with pytest.raises(HTTPException) as error:
        plugin.api.control_service(ControlRequest(action="download"))
    assert error.value.status_code == 502
    assert "插件日志" in error.value.detail
    assert plugin.runtime.error == "token=[REDACTED]"
    host_logger.error.assert_called_once_with("token=[REDACTED]")
    assert not hasattr(plugin.runtime, "binary_logs")


def test_stop_does_not_clear_live_thread_event(tmp_path):
    controller = ServiceController(tmp_path, "binary", "1.4.0", Mock(), Mock())
    controller.thread = Mock()
    controller.thread.is_alive.return_value = True
    with pytest.raises(ServiceError):
        controller.stop()
    assert controller.event.is_set()
    assert controller.thread is not None


def test_download_failure_preserves_existing_binary(tmp_path, monkeypatch):
    import requests
    from app.plugins.curetmdbanime import runtime

    controller = ServiceController(tmp_path, "binary", "1.4.0", Mock(), Mock())
    controller.executable.write_bytes(b"previous binary")
    monkeypatch.setattr(
        runtime.requests, "get", Mock(side_effect=requests.ConnectionError("offline"))
    )
    with pytest.raises(requests.ConnectionError):
        controller.download()
    assert controller.executable.read_bytes() == b"previous binary"
    assert list(tmp_path.iterdir()) == [controller.executable]


def test_fastapi_contract_and_cleanup_confirmation(log_plugin):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    plugin = log_plugin
    plugin.config = CureTMDbAnimeConfig(service_mode="external")
    plugin.runtime.config = plugin.config
    app = FastAPI()
    for route in plugin.get_api():
        assert route["auth"] == "bear"
        app.add_api_route(
            route["path"],
            route["endpoint"],
            methods=route["methods"],
            response_model=route["response_model"],
        )
    with TestClient(app) as client:
        assert client.get("/status").status_code == 200
        status = client.get("/status").json()
        assert "logfile" not in status
        assert status["log_available"] is True and status["log_stream_available"] is True
        assert client.get("/logs").status_code == 200
        plugin.config = CureTMDbAnimeConfig(service_mode="external")
        assert client.get("/history?page=0").status_code == 422
        assert client.get("/history?result=invalid").status_code == 422
        assert client.get("/history?result=").status_code == 200
        assert client.post("/control", json={"action": "start"}).status_code == 409
        assert client.post("/history/cleanup", json={"scope": "all"}).status_code == 400
        assert (
            client.post(
                "/history/cleanup", json={"scope": "all", "confirmed": True}
            ).status_code
            == 200
        )
