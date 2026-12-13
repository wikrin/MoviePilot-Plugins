"""
CureTMDBAnime 决策引擎的离线回归测试。
"""

from datetime import date, timedelta
from types import SimpleNamespace

import pytest

from app.plugins.curetmdbanime.engine import MetaCorrectionUseCase, RangeDecisionEngine
from app.sdk.media import MetaInfo
from app.plugins.curetmdbanime.models import (
    AdjustmentCandidate,
    EpisodePoint,
    EpisodeRange,
    ProductionCycle,
    ReleaseInfo,
    ShowContext,
)


def _build_context(
    season_lengths: dict[int, int],
    production_cycles: tuple[ProductionCycle, ...] = (),
    *,
    tmdb_mapping: dict[EpisodePoint, EpisodePoint] | None = None,
) -> ShowContext:
    """
    根据各季集数构造离线剧集上下文。
    """
    points = tuple(
        EpisodePoint(season=season, episode=episode)
        for season in sorted(season_lengths)
        for episode in range(1, season_lengths[season] + 1)
    )
    point_to_absolute = {point: absolute for absolute, point in enumerate(points, start=1)}
    return ShowContext(
        tmdbid=123,
        group_id=456,
        existing_points=frozenset(points),
        season_episodes={season: list(range(1, length + 1)) for season, length in season_lengths.items()},
        point_to_absolute=point_to_absolute,
        absolute_to_point={absolute: point for point, absolute in point_to_absolute.items()},
        production_cycles=production_cycles,
        tmdb_mapping=tmdb_mapping or {},
    )


def _build_cycle(
    *,
    season: int,
    start_absolute: int,
    end_absolute: int,
    start_date: date | None = None,
    end_date: date | None = None,
    episode_count: int = 3,
) -> ProductionCycle:
    """
    构造一个与逻辑季对应的播出周期。
    """
    return ProductionCycle(
        cycle_id=season,
        start_absolute=start_absolute,
        end_absolute=end_absolute,
        points=tuple(EpisodePoint(season=season, episode=episode) for episode in range(1, episode_count + 1)),
        reason="test",
        start_date=start_date,
        end_date=end_date,
    )


def _release(
    episode_range: EpisodeRange,
    *,
    publish_date: date | None = None,
) -> ReleaseInfo:
    """
    构造不触发外部 I/O 的发布信息。
    """
    return ReleaseInfo(
        title="离线回归资源",
        parsed_range=episode_range,
        publish_date=publish_date,
    )


def _tmdb_episodes_for(air_dates: dict[int, str]):
    """
    返回播出窗口测试使用的 TMDB 集数桩。
    """
    return lambda **_kwargs: [
        SimpleNamespace(episode_number=episode, air_date=air_date) for episode, air_date in sorted(air_dates.items())
    ]


def test_empty_mapping_uses_unique_release_window() -> None:
    """
    外部映射为空时，唯一播出窗口应将默认 S01 改到目标季。
    """
    season_one = _build_cycle(
        season=1,
        start_absolute=1,
        end_absolute=3,
        start_date=date(2024, 1, 1),
        end_date=date(2024, 1, 31),
    )
    season_two = _build_cycle(
        season=2,
        start_absolute=4,
        end_absolute=6,
        start_date=date(2025, 4, 1),
        end_date=date(2025, 4, 30),
    )
    context = _build_context({1: 3, 2: 3}, production_cycles=(season_one, season_two))
    episode_loader = _tmdb_episodes_for({1: "2025-04-01", 2: "2025-04-10", 3: "2025-04-20"})

    decision = RangeDecisionEngine(
        grace_episodes=0,
        assume_season_by_window=True,
        episode_loader=episode_loader,
    ).decide(
        _release(
            EpisodeRange(EpisodePoint(1, 2), EpisodePoint(1, 2)),
            publish_date=date(2025, 4, 15),
        ),
        context,
    )

    assert decision.final_range == EpisodeRange(EpisodePoint(2, 2), EpisodePoint(2, 2))
    assert decision.selected_candidate is not None
    assert decision.selected_candidate.strategy == "season_by_window"


def test_missing_release_date_keeps_original_range() -> None:
    """
    没有发布时间时，即使存在多个播出周期也应保持原始范围。
    """
    cycles = (
        _build_cycle(
            season=1,
            start_absolute=1,
            end_absolute=3,
            start_date=date(2024, 1, 1),
            end_date=date(2024, 1, 31),
        ),
        _build_cycle(
            season=2,
            start_absolute=4,
            end_absolute=6,
            start_date=date(2025, 1, 1),
            end_date=date(2025, 1, 31),
        ),
    )
    original = EpisodeRange(EpisodePoint(1, 2), EpisodePoint(1, 2))

    decision = RangeDecisionEngine(
        grace_episodes=0,
        assume_season_by_window=True,
    ).decide(_release(original), _build_context({1: 3, 2: 3}, cycles))

    assert decision.final_range == original
    assert decision.selected_candidate is None


def test_unique_absolute_episode_locates_next_logical_season() -> None:
    """
    原始集号越过当前季上限时，应按唯一累计集序定位目标季集。
    """
    original = EpisodeRange(EpisodePoint(1, 4), EpisodePoint(1, 4))

    decision = RangeDecisionEngine(grace_episodes=0).decide(
        _release(original),
        _build_context({1: 3, 2: 3}),
    )

    assert decision.final_range == EpisodeRange(EpisodePoint(2, 1), EpisodePoint(2, 1))
    assert decision.selected_candidate is not None
    assert decision.selected_candidate.strategy == "absolute_episode"


def test_air_date_gap_selects_split_cycle_for_relative_episode_number() -> None:
    """
    发布时间落入长间隔后的周期时，按该周期相对集号定位 TMDB 集数。
    """
    context = _build_context({1: 26})
    first_air_date = date(2025, 1, 1)
    episodes = []
    for episode_number in range(1, 27):
        if episode_number <= 13:
            air_date = first_air_date + timedelta(days=(episode_number - 1) * 7)
        else:
            air_date = first_air_date + timedelta(days=12 * 7 + 98 + (episode_number - 14) * 7)
        episodes.append(
            SimpleNamespace(
                episode_number=episode_number,
                air_date=air_date.isoformat(),
            )
        )

    cycles = MetaCorrectionUseCase._build_season_production_cycles(
        season=1,
        season_points=tuple(sorted(context.existing_points, key=lambda point: point.episode)),
        point_to_absolute=context.point_to_absolute,
        episodes=episodes,
        gap_days=90,
        fallback_start_date=first_air_date,
        fallback_end_date=None,
    )
    context = ShowContext(
        tmdbid=context.tmdbid,
        group_id=context.group_id,
        existing_points=context.existing_points,
        season_episodes=context.season_episodes,
        point_to_absolute=context.point_to_absolute,
        absolute_to_point=context.absolute_to_point,
        production_cycles=cycles,
    )

    decision = RangeDecisionEngine(grace_episodes=0).decide(
        _release(
            EpisodeRange(EpisodePoint(2, 4), EpisodePoint(2, 4)),
            publish_date=date(2025, 7, 23),
        ),
        context,
    )

    assert len(cycles) == 2
    assert decision.final_range == EpisodeRange(EpisodePoint(1, 17), EpisodePoint(1, 17))


def test_ambiguous_production_cycles_do_not_rewrite() -> None:
    """
    相同相对集序命中多个制作周期时，不应猜测目标季。
    """
    cycles = (
        _build_cycle(season=2, start_absolute=1, end_absolute=3),
        _build_cycle(season=3, start_absolute=4, end_absolute=6),
    )
    original = EpisodeRange(EpisodePoint(1, 2), EpisodePoint(1, 2))
    context = _build_context({2: 3, 3: 3}, cycles)

    decision = RangeDecisionEngine(grace_episodes=0).decide(
        _release(original),
        context,
    )

    assert decision.final_range == original
    assert decision.selected_candidate is None


@pytest.mark.parametrize(
    ("target_range", "season_lengths", "point_to_absolute"),
    (
        (
            EpisodeRange(EpisodePoint(1, 3), EpisodePoint(1, 3)),
            {1: 2},
            {EpisodePoint(1, 1): 1, EpisodePoint(1, 2): 2},
        ),
        (
            EpisodeRange(EpisodePoint(1, 1), EpisodePoint(1, 3)),
            {1: 3},
            {
                EpisodePoint(1, 1): 1,
                EpisodePoint(1, 3): 3,
            },
        ),
    ),
    ids=("future_episode", "non_contiguous_range"),
)
def test_invalid_future_or_non_contiguous_target_is_rejected(
    target_range: EpisodeRange,
    season_lengths: dict[int, int],
    point_to_absolute: dict[EpisodePoint, int],
) -> None:
    """
    目标包含未来集或非连续集时，应拒绝候选并回退原始范围。
    """
    original = EpisodeRange(EpisodePoint(1, 1), EpisodePoint(1, 1))
    context = _build_context(season_lengths)
    object.__setattr__(context, "point_to_absolute", point_to_absolute)
    object.__setattr__(
        context,
        "absolute_to_point",
        {absolute: point for point, absolute in point_to_absolute.items()},
    )
    candidate = AdjustmentCandidate(
        original_range=original,
        target_range=target_range,
        strategy="test_invalid_target",
        strategy_name="无效目标测试",
    )

    decision = RangeDecisionEngine(grace_episodes=0).decide(
        _release(original),
        context,
        candidates=[candidate],
    )

    assert decision.final_range == original
    assert decision.selected_candidate is None
    assert len(decision.rejected_candidates) == 1
    assert len(decision.rejected_candidates[0].reasons) == 1
    assert "目标范围" in decision.rejected_candidates[0].reasons[0]
    assert len(decision.reasons) == 1
    assert "保持原始范围 S01E01" in decision.reasons[0]
    assert "候选未采用原因" not in decision.reasons[0]


def test_complete_mapping_reason_contains_strategy_and_target() -> None:
    """
    采用完整映射时，最终原因应说明映射依据与目标范围。
    """
    original_point = EpisodePoint(1, 2)
    target_point = EpisodePoint(2, 2)
    decision = RangeDecisionEngine(grace_episodes=0).decide(
        _release(EpisodeRange(original_point, original_point)),
        _build_context({1: 3, 2: 3}, tmdb_mapping={original_point: target_point}),
    )

    assert decision.reasons == ("按完整外部映射改写：S01E02 映射为 S02E02，映射覆盖完整且目标范围连续。",)


def test_release_window_reason_contains_date_and_target_season() -> None:
    """
    按播出窗口改写时，最终原因应包含发布时间与目标季。
    """
    cycles = (
        _build_cycle(
            season=1,
            start_absolute=1,
            end_absolute=3,
            start_date=date(2024, 1, 1),
            end_date=date(2024, 1, 31),
        ),
        _build_cycle(
            season=2,
            start_absolute=4,
            end_absolute=6,
            start_date=date(2025, 4, 1),
            end_date=date(2025, 4, 30),
        ),
    )
    context = _build_context({1: 3, 2: 3}, cycles)
    decision = RangeDecisionEngine(
        grace_episodes=0,
        assume_season_by_window=True,
        episode_loader=_tmdb_episodes_for({1: "2025-04-01", 2: "2025-04-10", 3: "2025-04-20"}),
    ).decide(
        _release(
            EpisodeRange(EpisodePoint(1, 2), EpisodePoint(1, 2)),
            publish_date=date(2025, 4, 15),
        ),
        context,
    )

    assert len(decision.reasons) == 1
    assert "发布时间 2025-04-15" in decision.reasons[0]
    assert "命中 S02 播出窗口" in decision.reasons[0]
    assert "S01E02 调整为 S02E02" in decision.reasons[0]


def test_future_target_air_date_is_reported_as_primary_reason() -> None:
    """
    目标集播出日期晚于资源发布时间时，最终原因应保留该明确冲突。
    """
    cycles = (
        _build_cycle(
            season=1,
            start_absolute=1,
            end_absolute=3,
            start_date=date(2024, 1, 1),
            end_date=date(2024, 1, 31),
        ),
        _build_cycle(
            season=2,
            start_absolute=4,
            end_absolute=6,
            start_date=date(2025, 4, 1),
            end_date=date(2025, 4, 30),
        ),
    )
    decision = RangeDecisionEngine(
        grace_episodes=0,
        assume_season_by_window=True,
        episode_loader=_tmdb_episodes_for({1: "2025-04-01", 2: "2025-04-20", 3: "2025-04-25"}),
    ).decide(
        _release(
            EpisodeRange(EpisodePoint(1, 2), EpisodePoint(1, 2)),
            publish_date=date(2025, 4, 15),
        ),
        _build_context({1: 3, 2: 3}, cycles),
    )

    assert decision.final_range == EpisodeRange(EpisodePoint(1, 2), EpisodePoint(1, 2))
    assert decision.reasons == (
        "保持原始范围 S01E02：推断目标 S02E02 的播出日期 2025-04-20 晚于资源发布时间 2025-04-15。",
    )


def test_absolute_episode_reason_contains_known_season_limit() -> None:
    """
    按累计集序改写时，最终原因应说明原季上限与唯一目标。
    """
    decision = RangeDecisionEngine(grace_episodes=0).decide(
        _release(EpisodeRange(EpisodePoint(1, 4), EpisodePoint(1, 4))),
        _build_context({1: 3, 2: 3}),
    )

    assert len(decision.reasons) == 1
    assert "超过 S01 已知最大集数 E03" in decision.reasons[0]
    assert "累计集序唯一定位为 S02E01" in decision.reasons[0]


def test_ambiguous_production_cycles_reason_lists_conflicting_targets() -> None:
    """
    多个制作周期能解释相对集号时，原因应明确列出歧义目标。
    """
    cycles = (
        _build_cycle(season=2, start_absolute=1, end_absolute=3),
        _build_cycle(season=3, start_absolute=4, end_absolute=6),
    )
    original = EpisodeRange(EpisodePoint(1, 2), EpisodePoint(1, 2))
    decision = RangeDecisionEngine(grace_episodes=0).decide(
        _release(original),
        _build_context({2: 3, 3: 3}, cycles),
    )

    assert len(decision.reasons) == 1
    assert "相对集号 E02 同时对应 S02E02、S03E02" in decision.reasons[0]
    assert "目标不唯一" in decision.reasons[0]


def test_complete_mapping_has_priority_over_release_window() -> None:
    """
    完整外部映射与播出窗口冲突时，应优先采用完整映射结果。
    """
    cycles = (
        _build_cycle(
            season=1,
            start_absolute=1,
            end_absolute=3,
            start_date=date(2024, 1, 1),
            end_date=date(2024, 1, 31),
        ),
        _build_cycle(
            season=2,
            start_absolute=4,
            end_absolute=6,
            start_date=date(2025, 1, 1),
            end_date=date(2025, 1, 31),
        ),
        _build_cycle(
            season=3,
            start_absolute=7,
            end_absolute=9,
            start_date=date(2026, 1, 1),
            end_date=date(2026, 1, 31),
        ),
    )
    original_point = EpisodePoint(1, 2)
    mapped_point = EpisodePoint(2, 2)
    context = _build_context({1: 3, 2: 3, 3: 3}, cycles, tmdb_mapping={original_point: mapped_point})

    def unexpected_episode_loader(**_kwargs: object) -> list[object]:
        """
        在完整映射命中后拒绝任何播出窗口查询。
        """

        raise AssertionError("完整映射命中后不应查询播出窗口")

    decision = RangeDecisionEngine(
        grace_episodes=0,
        assume_season_by_window=True,
        episode_loader=unexpected_episode_loader,
    ).decide(
        _release(
            EpisodeRange(original_point, original_point),
            publish_date=date(2026, 1, 15),
        ),
        context,
    )

    assert decision.final_range == EpisodeRange(mapped_point, mapped_point)
    assert decision.selected_candidate is not None
    assert decision.selected_candidate.strategy == "explicit_mapping"


