"""订阅日历的配置、数据刷新、下载记录推算和 ICS 输出。"""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock, call

from app.plugins import subscribecal as calendar
from app.plugins.subscribecal import CalendarEvent, CalendarInfo
from app.schemas.types import MediaSource, MediaType
from app.sdk.cache import is_fresh
from apscheduler.triggers.cron import CronTrigger


def test_sidebar_visibility_is_independent_of_schedule_and_dashboard(plugin):
    plugin.init_plugin({"calname": "  晚间追剧  ", "dashboard_size": 4})
    entry, = plugin.get_sidebar_nav()
    assert (entry["title"], entry["nav_key"], entry["permission"]) == ("晚间追剧", "main", "subscribe")
    assert not plugin.get_service()
    dashboard = plugin.get_dashboard("")
    assert dashboard[1]["render_mode"] == "vue" and dashboard[2] is None

    plugin.init_plugin({"enabled": True, "show_sidebar": False})
    assert not plugin.get_sidebar_nav()
    assert plugin.get_dashboard("") == dashboard
    assert plugin.get_service()[0]["kwargs"] == {"hours": 12}
    assert "dashboard_size" not in plugin.config.model_dump()
    plugin.load_config({"cron": "30 8 * * *", "show_sidebar": True, "calname": "  "})
    assert isinstance(plugin.get_service()[0]["trigger"], CronTrigger)
    assert plugin.get_sidebar_nav()[0]["title"] == "追剧日历"


def test_only_once_is_persisted_as_consumed_before_reload(plugin, monkeypatch):
    scheduler = Mock()
    monkeypatch.setattr(calendar, "BackgroundScheduler", scheduler)
    plugin.init_plugin({"onlyonce": True, "calname": "私人日程"})
    saved, = plugin.update_config.call_args.args
    assert saved["onlyonce"] is False and saved["calname"] == "私人日程"
    plugin.init_plugin(saved)
    scheduler.return_value.start.assert_called_once()
    scheduler.return_value.shutdown.assert_called_once()


def test_calendar_cache_is_scoped_to_source_media_and_season(plugin, subscription):
    fetched = []

    def lookup(tmdbid, mtype, season):
        fetched.append((tmdbid, mtype, season, is_fresh()))
        return {"episodes": [{"id": len(fetched), "air_date": "2026-07-20"}]}

    plugin.chain.tmdb_info.side_effect = lookup
    assert plugin.fetch_calendar_info(subscription)[0].id == 1
    assert plugin.fetch_calendar_info(subscription)[0].id == 1
    assert plugin.fetch_calendar_info(subscription, cache=False)[0].id == 2
    assert plugin.fetch_calendar_info(subscription)[0].id == 2
    subscription.season = 3
    assert plugin.fetch_calendar_info(subscription)[0].id == 3
    assert fetched == [("42", MediaType.TV, 2, False), ("42", MediaType.TV, 2, True), ("42", MediaType.TV, 3, False)]
    key = plugin.get_sub_key(subscription)
    subscription.media_source = MediaSource.Douban.value
    assert plugin.get_sub_key(subscription) != key


def test_episode_group_maps_to_subscribed_season_and_falls_back_to_tmdb(plugin, subscription, monkeypatch):
    subscription.episode_group = "group"
    api = Mock()
    api.get_tv_group_detail.side_effect = [{"episodes": [{"id": 9, "season_number": 1}]}, None]
    monkeypatch.setattr(calendar, "TmdbApi", lambda: api)
    episode, = plugin.fetch_calendar_info(subscription)
    assert (episode.id, episode.season_number) == (9, 2)
    api.get_tv_group_detail.assert_called_once_with(group_id="group", season=2)
    plugin.chain.tmdb_info.assert_not_called()
    plugin.chain.tmdb_info.return_value = {"episodes": [{"id": 10}]}
    assert plugin.fetch_calendar_info(subscription, cache=False)[0].id == 10


def test_full_update_skips_other_sources_and_cleans_removed_groups(plugin, subscriptions, subscription):
    for field, value in (("best_version", 1), ("media_source", MediaSource.Douban.value)):
        other = deepcopy(subscription)
        setattr(other, field, value)
        subscriptions.append(other)
    plugin.save_keys(["removed"])
    plugin.save_data("removed", {"old": {"uid": "obsolete"}})
    plugin.chain.tmdb_info.return_value = {"episodes": [
        {"id": 12, "air_date": "2026-07-20", "episode_number": 1, "season_number": 2},
        {"id": 13, "episode_number": 2},
    ]}
    plugin.full_update()
    plugin.chain.tmdb_info.assert_called_once_with(tmdbid="42", mtype=MediaType.TV, season=2)
    assert plugin.get_data("removed") is None
    key, = plugin.keys
    assert list(plugin.get_event_data(key)) == ["12"]
    assert plugin.get_event_data(key)["12"].summary == "[1/2]示例剧集 (2026)"
    subscriptions.clear()
    plugin.full_update()
    assert not plugin.keys and plugin.get_data(key) is None


def test_failed_metadata_refresh_preserves_saved_events(plugin, subscription):
    episode = CalendarInfo(id=1, air_date="2026-07-20", episode_number=1)
    key = plugin.update_subscription_events(subscription, [episode])
    plugin.save_keys([key])
    previous = plugin.get_event_data(key)
    plugin.full_update()
    assert plugin.get_event_data(key) == previous
    episode.air_date = "2026-07-21"
    plugin.update_subscription_events(subscription, [episode])
    updated = plugin.get_event_data(key)["1"]
    assert updated.uid == previous["1"].uid
    assert updated.dtstart == "20260720T160000Z"


def test_subscribe_and_attachment_share_stable_order_and_legacy_json(plugin, client):
    plugin.load_config({"calname": "我的追剧"})
    plugin.save_keys(["z", "a"])
    plugin.save_events({"a": {"1": CalendarEvent(uid="first", summary="电影", dtstart="20260719T160000Z")}})
    plugin.save_data("z", {"2": {"uid": "second", "summary": "番剧", "dtend": "20260720T155900Z"}})
    stream = plugin.iter_ics_content()
    header = next(stream)
    assert "X-WR-CALNAME:我的追剧" in header
    assert "VEVENT" not in header
    feed = client.get("/subscribe")
    download = client.get("/download/calendar.ics")
    assert feed.headers["content-type"].startswith("text/calendar")
    assert download.headers["content-disposition"] == "attachment; filename=calendar.ics"
    assert feed.text.index("UID:first") < feed.text.index("UID:second")
    for response in (feed, download):
        assert response.text.count("BEGIN:VEVENT") == response.text.count("END:VEVENT") == 2
        assert "SUMMARY:电影\n" in response.text and "SUMMARY:番剧\n" in response.text
        assert response.text.endswith("END:VCALENDAR")
        assert [s for s in response.text.splitlines() if s.startswith("UID:")] == ["UID:first", "UID:second"]


def test_empty_calendar_refreshes_movie_once_and_uses_local_day(plugin, subscription, client):
    subscription.type = MediaType.MOVIE.value
    subscription.season = None
    plugin.config.calc_time = True
    plugin.chain.tmdb_info.return_value = {"id": 1, "release_date": "2026-07-20", "runtime": 115}
    body = client.get("/subscribe").text
    assert "SUMMARY:示例剧集 (2026)" in body
    assert "DTSTART;VALUE=DATE-TIME:20260719T160000Z" in body
    assert "DTEND;VALUE=DATE-TIME:20260720T155900Z" in body
    assert client.get("/download/calendar.ics").text == body
    assert plugin.chain.tmdb_info.call_count == 1


def history(episodes, date, source="Subscribe|7"):
    return SimpleNamespace(episodes=episodes, date=f"2026-07-{date}", note={"source": source})


def test_airtime_ignores_initial_downloads_other_sources_and_backfills(plugin, subscription, monkeypatch):
    downloads = Mock()
    downloads.get_last_by.return_value = [
        history("E01", "01 00:09:59"), history("E02", "02 01:00:00", "Manual"),
        history("E03", "08 09:00:00"), history("E04-E05", "04 21:19:00"),
        history("E06", "06 21:31:00"), history("E07", "07 21:29:00"),
    ]
    monkeypatch.setattr(calendar, "DownloadHistoryOper", lambda: downloads)
    episodes = [CalendarInfo(episode_number=i, air_date=f"2026-07-{i:02}") for i in range(1, 8)]
    # 两集连播属于同一天，较晚补齐的 E03 不能影响当天播出时间。
    episodes[4].air_date = episodes[3].air_date
    assert plugin.estimate_airtime_offset_minutes(subscription, episodes) == 21 * 60 + 15
    assert downloads.get_last_by.call_args == call(
        mtype=subscription.type, title=subscription.name, year="2026", season="S02",
        media_source=MediaSource.TMDB.value, media_id="42",
    )
    downloads.get_last_by.return_value = downloads.get_last_by.return_value[:2]
    assert plugin.estimate_airtime_offset_minutes(subscription, episodes) is None


def test_timed_episodes_use_own_runtime_or_median_and_cross_midnight(plugin, subscription, monkeypatch):
    downloads = Mock()
    downloads.get_last_by.return_value = [history("E01", "20 23:54:00")]
    monkeypatch.setattr(calendar, "DownloadHistoryOper", lambda: downloads)
    plugin.load_config({"calc_time": True, "interval_minutes": 30})
    episodes = [CalendarInfo(id=i, episode_number=i, air_date="2026-07-20", runtime=runtime)
                for i, runtime in enumerate((20, None, 60), start=1)]
    key = plugin.update_subscription_events(subscription, episodes)
    events = list(plugin.get_event_data(key).values())
    assert {event.dtstart for event in events} == {"20260720T153000Z"}
    assert [event.dtend for event in events] == ["20260720T155000Z", "20260720T161000Z", "20260720T163000Z"]
    episodes[0].runtime = None
    plugin.update_subscription_events(subscription, episodes[:1])
    assert plugin.get_event_data(key)["1"].dtend == "20260720T155900Z"
