"""Focused regressions for CureTMDbAnime correction boundaries."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.plugins.curetmdbanime import patch as patch_module
from app.plugins.curetmdbanime.config import CureTMDbAnimeConfig
from app.plugins.curetmdbanime.correction import CorrectionService
from app.plugins.curetmdbanime.engine import RangeDecisionEngine
from app.plugins.curetmdbanime.models import (
    AdjustmentCandidate,
    EpisodePoint,
    EpisodeRange,
    ProductionCycle,
    ReleaseInfo,
    ShowContext,
)
from app.sdk.config import settings
from app.sdk.media import Context, MediaInfo, MetaInfo


@pytest.fixture(autouse=True)
def configured_system_config(monkeypatch):
    """为真实 MetaInfo 解析器提供隔离的空系统配置。"""
    from app.application import configuration

    monkeypatch.setattr(
        configuration,
        "_configured_system_config",
        SimpleNamespace(get=lambda _key: None),
    )


@pytest.fixture
def manager():
    patches = patch_module.MonkeyPatchManager()
    try:
        yield patches
    finally:
        patches.unpatch_all()


@pytest.fixture
def history():
    return SimpleNamespace(
        torrent_name="Yasei.no.Last.Boss.ga.Arawareta.S02E01-E12.2026.WEB-DL",
        torrent_description="",
        seasons="S02",
        episodes="E01-E12",
    )


@pytest.mark.parametrize(
    ("suffix", "parsed_season"), [("2026", None), ("WEB-DL.2026", 1)], ids=("missing", "implicit_s01")
)
def test_history_maps_implicit_file_season_using_seed_season(history, suffix, parsed_season) -> None:
    """无季号文件按宿主默认 S01 展示时，历史映射仍以原资源季号计算并写回。"""
    service = _make_correction_service({})
    meta = MetaInfo(title=f"Yasei.no.Last.Boss.ga.Arawareta.E05.{suffix}.mkv")
    mediainfo = MediaInfo(tmdb_info=_show_info())

    assert meta.begin_season == parsed_season
    assert meta.season_list == [1] and meta.total_season == 0
    assert meta.episode_list == [5]
    service.correct_meta(meta, mediainfo, downloadhistory=history, source="transfer")

    assert meta.begin_season == 2 and meta.episode_list == [5]
    service._load_mapping.assert_not_called()
    record = service._record.call_args.kwargs
    assert record["strategy"] == "download_history_range"
    assert record["result"] == "changed"


def test_history_does_not_override_explicit_s01(history) -> None:
    service = _make_correction_service({})
    meta = MetaInfo(title="Yasei.no.Last.Boss.ga.Arawareta.S01E05.2026.mkv")
    assert meta.begin_season == 1 and meta.total_season == 1

    service.correct_meta(meta, MediaInfo(tmdb_info=_show_info()), downloadhistory=history, source="transfer")

    assert meta.season_list == [1] and meta.episode_list == [5]
    assert service._record.call_args.kwargs["result"] == "unchanged"
    assert service._record.call_args.kwargs["strategy"] == ""


def _make_correction_service(mapping: dict[tuple[int, int], tuple[int, int]]) -> CorrectionService:
    service = CorrectionService(
        runtime=SimpleNamespace(base_url="http://mapping.invalid", generation=1),
        patch_manager=SimpleNamespace(get_torrent_pubdate=Mock(return_value=None)),
        chain=Mock(),
        config_provider=lambda: CureTMDbAnimeConfig(enabled=True),
        history_provider=lambda: None,
    )
    service._load_mapping = Mock(return_value=mapping)
    service._record = Mock()
    return service


def _show_info() -> dict:
    return {
        "id": 123,
        "name": "Example Show",
        "media_type": "tv",
        "genre_ids": list(settings.ANIME_GENREIDS),
        "status": "Ended",
        "seasons": [{"season_number": season, "episode_count": 12} for season in (1, 2)],
    }


@pytest.mark.parametrize("clear_media", [False, True], ids=("full", "cleared"))
def test_recognition_then_subscription_does_not_apply_mapping_twice(manager, clear_media) -> None:
    """宿主精简媒体信息前后，订阅均从首次识别的 E05 决策。"""
    service = _make_correction_service({(1, 5): (1, 6), (1, 6): (1, 7)})
    manager.patch_themoviedbmodule(service.correct_meta)
    manager.patch_match_owner(service.correct_meta)
    meta = MetaInfo(title="Example.Show.S01E05.2026.WEB-DL.mkv")
    expected = MetaInfo(title=meta.title)
    expected.set_season([1])
    expected.set_episode([6])
    module = object.__new__(patch_module.TheMovieDbModule)
    media = module._build_media_info_result(_show_info(), meta, 123, None, [])
    assert meta.episode_list == [6]
    assert meta.to_dict() == expected.to_dict()
    if clear_media:
        media.clear()
        service.chain.tmdb_info.return_value = _show_info()

    patch_module.match_._record_match_resource(
        Context(meta_info=meta, media_info=media), "rejected", "季、集范围不符合订阅"
    )

    assert meta.season_list == [1] and meta.episode_list == [6]
    assert [(call.kwargs["source"], call.kwargs["result"]) for call in service._record.call_args_list] == [
        ("recognition", "changed"), ("subscription", "unchanged")
    ]


def test_reprocessing_applies_updated_mapping_to_original_coordinates() -> None:
    service = _make_correction_service({(1, 5): (1, 6)})
    meta = MetaInfo(title="Example.Show.S01E05.2026.WEB-DL.mkv")
    media = MediaInfo(tmdb_info=_show_info())
    service.correct_meta(meta, media, source="recognition")
    assert meta.episode_list == [6]

    service._load_mapping.return_value = {(1, 5): (1, 8), (1, 6): (1, 7)}
    service.correct_meta(meta, media, source="subscription")
    assert meta.episode_list == [8]


def test_reprocessing_respects_an_external_episode_change() -> None:
    service = _make_correction_service({(1, 5): (1, 6), (1, 8): (1, 9)})
    meta = MetaInfo(title="Example.Show.S01E05.2026.WEB-DL.mkv")
    media = MediaInfo(tmdb_info=_show_info())
    service.correct_meta(meta, media, source="recognition")
    assert meta.episode_list == [6]
    meta.set_episode([8])
    service.correct_meta(meta, media, source="subscription")
    assert meta.episode_list == [9]


def _show_context(mapping: dict[EpisodePoint, EpisodePoint]) -> ShowContext:
    points = tuple(
        EpisodePoint(season, episode)
        for season, length in ((1, 3), (2, 4))
        for episode in range(1, length + 1)
    )
    point_to_absolute = {point: index for index, point in enumerate(points, start=1)}
    return ShowContext(
        tmdbid=123,
        group_id=0,
        existing_points=frozenset(points),
        season_episodes={1: [1, 2, 3], 2: [1, 2, 3, 4]},
        point_to_absolute=point_to_absolute,
        absolute_to_point={index: point for point, index in point_to_absolute.items()},
        production_cycles=(),
        tmdb_mapping=mapping,
    )


@pytest.mark.parametrize(
    "mapping",
    (
        {
            EpisodePoint(1, 1): EpisodePoint(2, 1),
            EpisodePoint(1, 2): EpisodePoint(2, 4),
            EpisodePoint(1, 3): EpisodePoint(2, 3),
        },
        {
            EpisodePoint(1, 1): EpisodePoint(2, 1),
            EpisodePoint(1, 3): EpisodePoint(2, 4),
        },
    ),
    ids=("non_contiguous_complete_mapping", "partial_endpoint_conflict"),
)
def test_explicit_mapping_does_not_synthesize_conflicting_range(mapping) -> None:
    """逐集映射中间点或已知终点冲突时，不构造未经映射支持的连续范围。"""
    original = EpisodeRange(EpisodePoint(1, 1), EpisodePoint(1, 3))
    decision = RangeDecisionEngine(grace_episodes=0).decide(
        ReleaseInfo(title="Example", parsed_range=original),
        _show_context(mapping),
    )

    assert decision.final_range == original
    assert decision.selected_candidate is None
    assert all(candidate.strategy != "explicit_mapping" for candidate in decision.candidates)


@pytest.mark.parametrize("complete", [False, True], ids=("partial", "complete"))
def test_consistent_mapping_keeps_all_three_episodes(complete) -> None:
    original = EpisodeRange(EpisodePoint(1, 1), EpisodePoint(1, 3))
    mapping = {EpisodePoint(1, i): EpisodePoint(2, i + 1) for i in ((1, 2, 3) if complete else (1, 3))}
    decision = RangeDecisionEngine(grace_episodes=0).decide(
        ReleaseInfo(title="Example", parsed_range=original), _show_context(mapping)
    )
    assert decision.final_range == EpisodeRange(EpisodePoint(2, 2), EpisodePoint(2, 4))
    assert decision.selected_candidate.strategy == "explicit_mapping"


def test_cross_season_mapping_checks_the_middle_against_absolute_order() -> None:
    original = EpisodeRange(EpisodePoint(1, 1), EpisodePoint(1, 3))
    mapping = {
        EpisodePoint(1, 1): EpisodePoint(1, 3),
        EpisodePoint(1, 2): EpisodePoint(1, 4),
        EpisodePoint(1, 3): EpisodePoint(2, 2),
    }
    decision = RangeDecisionEngine(grace_episodes=0).decide(
        ReleaseInfo(title="Example", parsed_range=original), _show_context(mapping)
    )
    assert decision.final_range == original
    assert "S01E02 应映射为 S01E04" in decision.rejected_candidates[0].reasons[0]


def test_release_window_cannot_override_known_endpoint() -> None:
    original = EpisodeRange(EpisodePoint(1, 1), EpisodePoint(1, 3))
    context = _show_context({EpisodePoint(1, 3): EpisodePoint(2, 4)})
    cycle = ProductionCycle(
        cycle_id=2, start_absolute=4, end_absolute=7,
        points=tuple(EpisodePoint(2, i) for i in range(1, 5)), reason="第二季",
        start_date=date(2026, 4, 1), end_date=date(2026, 4, 30),
    )
    decision = RangeDecisionEngine(
        assume_season_by_window=True,
        episode_loader=lambda **_: [SimpleNamespace(episode_number=3, air_date="2026-04-10")],
    ).decide(
        ReleaseInfo(title="Example", parsed_range=original, publish_date=date(2026, 4, 15)),
        replace(context, production_cycles=(cycle,)),
    )
    assert decision.final_range == original
    assert decision.rejected_candidates[0].strategy == "season_by_window"
    assert "S01E03 应映射为 S02E04" in decision.rejected_candidates[0].reasons[0]


def test_weaker_candidate_cannot_override_partial_explicit_mapping() -> None:
    """累计集数等较弱候选不得越过已知逐集映射的反证。"""
    original = EpisodeRange(EpisodePoint(1, 1), EpisodePoint(1, 3))
    context = _show_context(
        {
            EpisodePoint(1, 1): EpisodePoint(2, 1),
            EpisodePoint(1, 3): EpisodePoint(2, 4),
        }
    )
    candidate = AdjustmentCandidate(
        original_range=original,
        target_range=EpisodeRange(EpisodePoint(2, 1), EpisodePoint(2, 3)),
        strategy="weaker_inference",
        strategy_name="弱推断",
    )

    decision = RangeDecisionEngine(grace_episodes=0).decide(
        ReleaseInfo(title="Example", parsed_range=original), context, candidates=[candidate]
    )

    assert decision.final_range == original
    assert decision.selected_candidate is None
    assert len(decision.rejected_candidates) == 1
    assert "显式映射冲突" in decision.rejected_candidates[0].reasons[0]


@pytest.mark.parametrize("asynchronous", [False, True], ids=("sync", "async"))
@pytest.mark.parametrize("group_loaded", [True, False], ids=("loaded", "unavailable"))
def test_recognition_correction_runs_after_episode_group_result(manager, asynchronous, group_loaded) -> None:
    """走宿主真实的结果构建与分组逻辑。标准 S02E05 在剧集组中为 S01E17。"""
    service = _make_correction_service({(1, 17): (2, 5)})
    manager.patch_themoviedbmodule(service.correct_meta)
    meta = MetaInfo(title="Example.Show.S01E17.2026.WEB-DL.mkv")
    info = _show_info()
    info["episode_groups"] = {"results": [{"id": "group-42", "type": 1}]}
    group_seasons = [{"order": 1, "episodes": [{"episode_number": i} for i in range(1, 25)]}]
    module = object.__new__(patch_module.TheMovieDbModule)
    arguments = (info, meta, 123, "group-42", group_seasons if group_loaded else [])
    media = (
        asyncio.run(module._async_build_media_info_result(*arguments))
        if asynchronous
        else module._build_media_info_result(*arguments)
    )

    assert meta.season_list == [1] and meta.episode_list == [17]
    service._load_mapping.assert_not_called()
    if group_loaded:
        assert media.episode_group == "group-42" and media.seasons == {1: list(range(1, 25))}
        record = service._record.call_args.kwargs
        assert record["source"] == "recognition" and record["result"] == "unchanged"
    else:
        assert media.episode_group is None and media.seasons[2][4] == 5
        service._record.assert_not_called()


def test_cleared_episode_group_does_not_reload_standard_seasons() -> None:
    service = _make_correction_service({(1, 17): (2, 5)})
    service.chain.tmdb_info.return_value = _show_info()
    meta = MetaInfo(title="Example.Show.S01E17.2026.WEB-DL.mkv")
    media = MediaInfo(tmdb_info=_show_info(), episode_group="group-42")
    media.clear()
    service.correct_meta(meta, media, source="subscription")
    assert meta.season_list == [1] and meta.episode_list == [17]
    assert service._record.call_args.kwargs["result"] == "skipped"
    service.chain.tmdb_info.assert_not_called()
    service._load_mapping.assert_not_called()
