"""历史状态的实时刷新、并发读取和执行中的写入保护。"""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, replace
from datetime import datetime, timezone
from threading import Event
from types import SimpleNamespace

import pytest

from app.plugins.torrentformatter import history
from app.plugins.torrentformatter.history import HistorySummaryCache


def test_history_refresh_respects_expiration_and_connection_identity(environment):
    """复用离线状态时保留核验时间，手动刷新、到期和连接变更都重新核验。"""
    env = environment
    now = 0
    env.plugin._history_summary_cache = HistorySummaryCache(
        ttl=5,
        clock=lambda: now,
        wall_clock=lambda: datetime.fromtimestamp(now, timezone.utc),
    )
    env.store["processed"] = {env.original.hash: "A"}
    env.store[env.original.hash] = asdict(env.original)

    def presence(**query):
        return env.client.get("/history", params=query).json()["items"][0]["presence"]

    env.a.summary_error = ConnectionError("暂时离线")
    offline = presence()
    assert offline["state"] == "unavailable" and not offline["cached"]
    env.a.summary_error = None
    now = 1
    cached = presence()
    assert cached["state"] == "unavailable" and cached["cached"]
    assert cached["checked_at"] == offline["checked_at"]
    refreshed = presence(fresh=True)
    assert refreshed["state"] == "available" and not refreshed["cached"]
    assert refreshed["checked_at"] != offline["checked_at"]
    env.a.current = None
    now = 5
    assert presence()["state"] == "available"
    now = 6
    assert presence()["state"] == "missing"
    env.services["A"].config["name"] = "新连接"
    env.a.current = env.original
    assert presence()["state"] == "available"
    assert env.a.summary_reads == 4 and not env.a.detail_reads


def test_cold_reads_share_one_summary_without_sharing_mutable_results(environment, monkeypatch):
    """两个并发请求共享同一份冷查询，调用方修改结果不会污染另一请求或后续缓存。"""
    env = environment
    cache = HistorySummaryCache(clock=lambda: 0)
    started, waiting, release = Event(), Event(), Event()

    class WaitSignal(Event):
        def wait(self, timeout=None):
            waiting.set()
            return super().wait(timeout=5)

    # 只监听本插件的等待点，先确认第二个请求已经等待，再放行首个查询。
    monkeypatch.setattr(history, "threading", SimpleNamespace(Event=WaitSignal))

    def load():
        started.set()
        assert release.wait(timeout=5)
        return env.a.list_torrents()

    with ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(cache.read, "A", "连接", load)
        try:
            assert started.wait(timeout=5)
            second = workers.submit(cache.read, "A", "连接", load)
            assert waiting.wait(timeout=5)
        finally:
            release.set()
        owner, follower = first.result(timeout=5), second.result(timeout=5)
    assert not owner.cached and follower.cached
    assert owner.checked_at == follower.checked_at
    owner.snapshots.clear()
    assert follower.snapshots[env.original.hash].name == env.original.name
    follower.snapshots.clear()
    assert cache.read("A", "连接", load).snapshots[env.original.hash].name == env.original.name
    assert env.a.summary_reads == 1


@pytest.mark.parametrize("reset", ["invalidate", "clear"])
def test_delayed_read_cannot_overwrite_newer_state(environment, reset):
    """在途查询失效后，即使旧结果最后才到达，后续浏览仍应显示新状态。"""
    env = environment
    cache = HistorySummaryCache(clock=lambda: 0)
    started, release = Event(), Event()

    def slow_read():
        snapshots = env.a.list_torrents()
        started.set()
        assert release.wait(timeout=5)
        return snapshots

    with ThreadPoolExecutor(max_workers=1) as workers:
        previous = workers.submit(cache.read, "A", "连接", slow_read)
        try:
            assert started.wait(timeout=5)
            if reset == "invalidate":
                cache.invalidate({"A"})
            else:
                cache.clear()
            env.a.current = replace(env.original, moving=True)
            current = cache.read("A", "连接", env.a.list_torrents)
            assert current.snapshots[env.original.hash].moving and not current.cached
        finally:
            release.set()
        assert not previous.result(timeout=5).snapshots[env.original.hash].moving
    latest = cache.read("A", "连接", env.a.list_torrents)
    assert latest.cached and latest.snapshots[env.original.hash].moving
    assert env.a.summary_reads == 2


def test_status_and_batch_delete_while_formatting(environment, monkeypatch):
    """移动尚未返回时允许只读回查，拒绝整批删除和重复提交，完成后幂等返回成功。"""
    env = environment
    target = {"downloader": "A", "torrent_hash": env.original.hash}
    token = env.client.post("/preview", json=target).json()["preview_token"]
    payload = {"preview_token": token}
    started, release = Event(), Event()
    move = env.a.set_torrent_save_path

    def delayed_move(*args):
        started.set()
        assert release.wait(timeout=5)
        move(*args)

    monkeypatch.setattr(env.a, "set_torrent_save_path", delayed_move)
    with ThreadPoolExecutor(max_workers=1) as workers:
        executing = workers.submit(env.client.post, "/process", json=payload)
        try:
            assert started.wait(timeout=5)
            selected = env.client.get("/history").json()["items"][0]
            batch = {
                "confirmed": True,
                "items": [{
                    "history_id": selected["id"],
                    "delete_signature": selected["presence"]["delete_signature"],
                }],
            }
            detail_reads = env.a.detail_reads
            status = env.client.get("/operation_status", params={"operation_id": token}).json()
            assert status["status"] == "verifying" and status["can_recover"]
            assert env.client.post("/delete_history_batch", json=batch).status_code == 409
            assert env.client.post("/process", json=payload).status_code == 409
            assert env.a.detail_reads == detail_reads and not env.a.calls
            assert env.store[f"operation:{token}"]["before"]["save_path"] == env.original.save_path
        finally:
            release.set()
        result = executing.result(timeout=5).json()
    assert result["status"] == "success"
    assert env.client.post("/process", json=payload).json() == result
    assert [call[0] for call in env.a.calls] == ["save_path"]
    assert not env.client.get("/history").json()["items"][0]["presence"]["cached"]
