"""日程快照、按身份补全、缓存失效及在途任务隔离。"""

from concurrent.futures import Future
from copy import deepcopy
from unittest.mock import Mock

import pytest
from app.plugins import subscribecal as calendar
from app.plugins.subscribecal import SubscriptionEnrichmentRequest
from app.schemas.mediaserver import ExistMediaInfo
from app.schemas.types import MediaSource, MediaType


@pytest.fixture
def jobs(monkeypatch):
    """用真实 Future 控制完成顺序，轮询和过期测试都不等待实际时间。"""
    pending = []

    def submit(query, sub):
        future = Future()
        pending.append((future, query, sub))
        return future

    def finish():
        while pending:
            future, query, sub = pending.pop(0)
            try:
                result = query(sub)
            except OSError as error:
                future.set_exception(error)
            else:
                future.set_result(result)

    monkeypatch.setattr(calendar, "ThreadPoolExecutor", lambda **kwargs: Mock(submit=submit))
    return pending, finish


@pytest.fixture
def snapshot(plugin, subscription, monkeypatch):
    monkeypatch.setattr(plugin, "get_date_strings", lambda *_: {"2026-07-20"})
    plugin.save_data(plugin.get_sub_key(subscription), {
        "1": {"uid": "a", "episode": 1, "season": 2, "dtstart": "20260720T130000Z", "summary": "原日程"},
        "2": {"uid": "b", "episode": 2, "season": 2, "dtstart": "20260720T140000Z"},
        "old": {"uid": "c", "episode": 1, "season": 1, "dtstart": "20260720T150000Z"},
        # 旧数据超出窗口，无须校验或投影到响应中。
        "outside": {"dtstart": "20260719T130000Z", "season": "invalid"},
    })
    return plugin.get_calendar_events()


def targets(plugin, subs, *, refresh=False):
    return SubscriptionEnrichmentRequest(
        subscriptions=[{"id": sub.id, "key": plugin._enrichment_key(sub)} for sub in subs],
        refresh_library=refresh,
    )


def test_snapshot_to_enrichment_round_trip(client, plugin, jobs, servers, snapshot):
    pending, finish = jobs
    servers("films")
    plugin.chain.media_exists.return_value = ExistMediaInfo(seasons={2: [1, 4]})
    plugin.chain.tmdb_info.return_value = {
        "name": "正式剧名", "original_name": "Original", "episode_run_time": [24, 26, True, None, 0, -1],
        "genres": [{"name": " 动画"}, {"name": "动画"}, {}, {"name": "科幻"}],
    }
    events = client.get("/events").json()
    assert [item["uid"] for item in events] == ["a", "b", "c"]
    assert [item["library_pending"] for item in events] == [True, True, False]
    assert all(item["title"] == "示例剧集" and item["metadata_pending"] for item in events)
    assert all(item["library_state"] == "unknown" for item in events)
    assert not pending and not plugin.chain.mock_calls
    target = {"id": events[0]["id"], "key": events[0]["enrichment_key"]}
    body = {"subscriptions": [target, {**target, "key": "old"}, target, {"id": 9, "key": "deleted"}]}
    first = client.post("/subscriptions/enrichment", json=body).json()
    assert first[0] == first[2] and first[0]["library_pending"] and first[0]["metadata_pending"]
    for invalid in (first[1], first[3]):
        assert not invalid["valid"] and not invalid["library_pending"] and not invalid["metadata_pending"]
        assert invalid["title"] is None and not invalid["library_states"]
    assert len(pending) == 2
    finish()
    patch = client.post("/subscriptions/enrichment", json=body).json()[0]
    assert patch["library_states"] == {"1": "complete", "2": "none", "3": "none", "4": "complete"}
    assert not patch["library_pending"] and not patch["metadata_pending"]
    assert (patch["title"], patch["original_title"], patch["genres"]) == ("正式剧名", "Original", ["动画", "科幻"])
    assert not {"summary", "dtstart", "dtend", "poster"}.intersection(patch)
    refreshed = client.get("/events").json()
    assert [item["library_state"] for item in refreshed] == ["complete", "none", "unknown"]
    assert (refreshed[0]["title"], refreshed[0]["summary"], refreshed[0]["runtime"]) == ("正式剧名", "原日程", 25)
    assert not pending
    plugin.chain.tmdb_info.assert_called_once_with(tmdbid="42", mtype=MediaType.TV)
    plugin.chain.media_exists.assert_called_once()


@pytest.mark.parametrize("bad", [{}, {"id": 7}, {"id": True, "key": "a"}, {"id": "7", "key": "a"},
                                 {"id": 0, "key": "a"}, {"id": 7, "key": ""}])
def test_enrichment_validates_each_target_before_submitting_jobs(client, jobs, bad):
    assert client.post("/subscriptions/enrichment", json={"subscriptions": [bad]}).status_code == 422
    assert not jobs[0]


@pytest.mark.parametrize("change", [
    {"season": 3}, {"media_source": MediaSource.Douban.value}, {"media_id": "43"},
    {"type": MediaType.MOVIE.value}, {"episode_group": "new"}, {"last_update": "2026-07-25"},
    {"total_episode": 6}, {"start_episode": 2},
])
def test_old_identity_cannot_apply_late_results(plugin, subscriptions, subscription, jobs, servers, change):
    pending, finish = jobs
    servers("main")
    plugin.chain.media_exists.return_value = ExistMediaInfo(seasons={2: [1]})
    request = targets(plugin, subscriptions)
    assert plugin.enrich_subscriptions(request)[0].library_pending
    for field, value in change.items():
        setattr(subscription, field, value)
    finish()
    item, = plugin.enrich_subscriptions(request)
    assert not item.valid and not item.library_states and not pending
    assert plugin._collect_library_states(subscriptions, schedule=False) == ({}, {subscription.id})


def test_metadata_deduplicates_seasons_while_library_keeps_them_separate(plugin, subscriptions, subscription, jobs, servers):
    pending, finish = jobs
    other = deepcopy(subscription)
    other.id, other.season = 8, 3
    subscriptions.append(other)
    servers("main")
    plugin.chain.tmdb_info.return_value = {"name": "原剧名"}
    plugin.chain.media_exists.return_value = ExistMediaInfo(seasons={2: [1], 3: [2]})
    request = targets(plugin, subscriptions)
    plugin.enrich_subscriptions(request)
    plugin.enrich_subscriptions(request)
    assert len(pending) == 3
    finish()
    second, third = plugin.enrich_subscriptions(request)
    assert second.title == third.title == "原剧名"
    assert second.library_states[1] == "complete" and third.library_states[1] == "none"
    assert third.library_states[2] == "complete"
    assert plugin.chain.tmdb_info.call_count == 1 and plugin.chain.media_exists.call_count == 2


def test_bounded_polls_drain_all_requested_subscriptions(plugin, subscriptions, subscription, jobs, servers):
    pending, finish = jobs
    servers("main")
    for id_ in range(8, 13):
        other = deepcopy(subscription)
        other.id, other.media_id = id_, str(id_)
        subscriptions.append(other)
    request = targets(plugin, subscriptions)
    for expected in [(6, 6), (4, 2), (2, 0), (0, 0)]:
        result = plugin.enrich_subscriptions(request)
        assert (sum(i.metadata_pending for i in result), sum(i.library_pending for i in result)) == expected
        assert len(pending) == min(expected[0], 2) + min(expected[1], 4)
        finish()
    assert plugin.chain.media_exists.call_count == plugin.chain.tmdb_info.call_count == 6


def test_explicit_refresh_preserves_stale_evidence_until_original_deadline(
    plugin, subscriptions, servers, jobs, snapshot, monkeypatch,
):
    pending, finish = jobs
    clock = Mock(return_value=0)
    monkeypatch.setattr(calendar, "monotonic", clock)
    servers("main")
    plugin.chain.tmdb_info.return_value = {"name": "正式剧名"}
    plugin.chain.media_exists.side_effect = [ExistMediaInfo(seasons={2: [1]}), OSError("offline"), None]
    request = targets(plugin, subscriptions)
    plugin.enrich_subscriptions(request)
    finish()
    assert plugin.get_calendar_events()[0].library_state == "complete"
    clock.return_value = 5
    refreshing, = plugin.enrich_subscriptions(targets(plugin, subscriptions, refresh=True))
    assert refreshing.library_pending and refreshing.library_states[1] == "complete"
    assert not refreshing.metadata_pending and len(pending) == 1
    finish()
    clock.return_value = 19
    stale, = plugin.enrich_subscriptions(request)
    assert not stale.library_pending and stale.library_states[1] == "complete" and not pending
    # The failed refresh is harvested only on this poll, so its 15-second retry window starts now.
    clock.return_value = 34
    assert plugin.get_calendar_events()[0].library_pending and not pending
    clock.return_value = plugin._library_ttl + plugin._library_stale_ttl
    expired = plugin.get_calendar_events()[0]
    assert expired.library_state == "unknown" and expired.title == "正式剧名"
    plugin.enrich_subscriptions(request)
    finish()
    assert plugin.get_calendar_events()[0].library_state == "none"


def test_metadata_failure_retries_without_discarding_schedule(plugin, subscriptions, jobs, snapshot, servers, monkeypatch):
    pending, finish = jobs
    clock = Mock(return_value=0)
    monkeypatch.setattr(calendar, "monotonic", clock)
    servers("main")
    plugin.chain.tmdb_info.side_effect = [OSError("offline"), {"name": "重试成功"}]
    request = targets(plugin, subscriptions)
    plugin.enrich_subscriptions(request)
    finish()
    cached, = plugin.enrich_subscriptions(request)
    assert not cached.metadata_pending and cached.title == "示例剧集" and not pending
    clock.return_value = 15
    assert plugin.enrich_subscriptions(request)[0].metadata_pending
    finish()
    assert plugin.get_calendar_events()[0].title == "重试成功"


def test_stop_drops_inflight_work_and_blocks_old_generation(plugin, subscriptions, jobs, snapshot, servers):
    pending, finish = jobs
    servers("main")
    plugin.chain.tmdb_info.return_value = {"name": "旧会话"}
    plugin.chain.media_exists.return_value = ExistMediaInfo(seasons={2: [1]})
    generation = plugin._library_generation
    plugin.enrich_subscriptions(targets(plugin, subscriptions))
    assert len(pending) == 2
    plugin.stop_service()
    finish()
    assert plugin._collect_library_states(subscriptions, generation=generation) == ({}, set())
    assert plugin._collect_display_metadata(subscriptions, generation=generation) == ({}, set())
    item = plugin.get_calendar_events()[0]
    assert item.library_state == "unknown" and item.title == "示例剧集" and not pending


def test_movie_enrichment_has_no_season_and_uses_episode_zero(plugin, subscription, subscriptions, jobs, servers, monkeypatch):
    subscription.type = MediaType.MOVIE.value
    monkeypatch.setattr(plugin, "get_date_strings", lambda *_: {"2026-07-20"})
    plugin.save_data(plugin.get_sub_key(subscription), {"film": {"dtstart": "20260720T130000Z", "season": 2}})
    servers("films")
    plugin.chain.media_exists.return_value = ExistMediaInfo(type=MediaType.MOVIE)
    plugin.chain.tmdb_info.return_value = {"title": "电影", "runtime": 100}
    request = targets(plugin, subscriptions)
    plugin.enrich_subscriptions(request)
    jobs[1]()
    patch, = plugin.enrich_subscriptions(request)
    assert patch.season is None and patch.library_states == {0: "complete"}
    event, = plugin.get_calendar_events()
    assert event.season is None and event.episode is None
    assert (event.title, event.runtime, event.library_state) == ("电影", 100, "complete")
