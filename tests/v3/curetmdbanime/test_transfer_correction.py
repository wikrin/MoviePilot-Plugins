"""Transfer regressions using the real correction engine and planning hook.

The MoviePilot host is not part of this repository. Host adapters are isolated
per test; plugin modules, mapping decisions and transfer patches run unchanged.
"""

import hashlib
import importlib
import logging
import sys
import types
import unittest
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


PLUGIN_PATH = Path(__file__).resolve().parents[3] / "plugins.v3" / "curetmdbanime"
PACKAGE = "_curetmdbanime_transfer_tests"


@dataclass
class FileMeta:
    season_list: list[int]
    episode_list: list[int]
    title: str = ""
    subtitle: str = "file subtitle"
    year: str = "2026"
    apply_words: list[str] = field(default_factory=list)
    org_string: str | None = None

    def __post_init__(self):
        if not self.title:
            self.title = f"Yasei.no.Last.Boss.ga.Arawareta.{self.season_episode.replace(' ', '')}.2026.mkv"

    @property
    def begin_season(self):
        return self.season_list[0] if self.season_list else None

    @property
    def total_season(self):
        return len(self.season_list)

    @property
    def season_episode(self):
        seasons = "-".join(f"S{value:02d}" for value in self.season_list)
        if not self.episode_list:
            return seasons
        episodes = f"E{min(self.episode_list):02d}"
        if len(self.episode_list) > 1:
            episodes += f"-E{max(self.episode_list):02d}"
        return f"{seasons} {episodes}"

    def set_season(self, seasons):
        self.season_list = seasons

    def set_episode(self, episodes):
        self.episode_list = episodes


class HostCache:
    def __init__(self, **kwargs):
        self.values = {}

    def get(self, key, *, region):
        return self.values.get((region, key))

    def set(self, key, value, *, region):
        self.values[region, key] = value


class PlanningOwner:
    def _TransferChain__build_planning_input(self, task):
        return tuple(task.meta.season_list), tuple(task.meta.episode_list)


class TransferCorrectionTests(unittest.TestCase):
    def setUp(self):
        # Restore all host and private plugin modules after each test so these
        # adapters cannot affect other plugins' tests in the same interpreter.
        modules = {}

        def module(name, **attributes):
            if name not in modules:
                modules[name] = types.ModuleType(name)
                if "." in name:
                    parent, child = name.rsplit(".", 1)
                    setattr(module(parent), child, modules[name])
            modules[name].__dict__.update(attributes)
            return modules[name]

        settings = SimpleNamespace(
            ANIME_GENREIDS=[16], CONF=SimpleNamespace(torrents=32, meta=3600)
        )
        module("app.db.models.downloadhistory", DownloadHistory=SimpleNamespace)
        module("app.sdk.cache", Cache=HostCache, cached=lambda **kwargs: lambda func: func)
        module("app.sdk.config", settings=settings)
        module("app.sdk.logging", logger=logging.getLogger(__name__))
        self.parsed_titles = {}

        def parse_meta(title, subtitle=None):
            # Host parsing is an input boundary: explicit fixtures describe its
            # output; range correspondence and transfer decisions are real code.
            return self.parsed_titles.get((title, subtitle)) or FileMeta([], [], title=title)

        self.parse_meta = Mock(side_effect=parse_meta)
        module(
            "app.sdk.media", MetaBase=FileMeta, MediaInfo=SimpleNamespace,
            TorrentInfo=SimpleNamespace, MetaInfo=self.parse_meta,
        )
        module("app.sdk.network", AsyncRequestUtils=object, UrlUtils=object)
        module(
            "app.sdk.utilities",
            StringUtils=SimpleNamespace(md5_hash=lambda value: hashlib.md5(value.encode()).hexdigest()),
        )
        module("app.adapters.network.http")
        module("app.chain.search.result")
        module("app.chain.subscribe.match")
        module("app.chain.transfer.plan", TransferPlanningOwner=PlanningOwner)
        module("app.modules.themoviedb", TheMovieDbModule=type("TheMovieDbModule", (), {}))
        module("app.modules.themoviedb.tmdbv3api.tmdb", TMDb=type("TMDb", (), {}))
        module(PACKAGE, __path__=[str(PLUGIN_PATH)])
        host_modules = patch.dict(sys.modules, modules)
        host_modules.start()
        self.addCleanup(host_modules.stop)

        correction = importlib.import_module(f"{PACKAGE}.correction")
        config = importlib.import_module(f"{PACKAGE}.config").CureTMDbAnimeConfig()
        self.patch_manager = importlib.import_module(f"{PACKAGE}.patch").MonkeyPatchManager()
        self.addCleanup(self.patch_manager.unpatch_all)
        self.records = Mock()
        self.runtime = Mock(base_url="http://mapping.invalid", generation=1)
        self.runtime.request.return_value = {}
        self.service = correction.CorrectionService(
            runtime=self.runtime,
            patch_manager=self.patch_manager,
            chain=Mock(),
            config_provider=lambda: config,
            history_provider=lambda: self.records,
        )
        self.service.configure(config)
        self.patch_manager.patch_transfer_planning(self.service.correct_meta)
        self.planner = PlanningOwner()
        self.media = SimpleNamespace(
            type=SimpleNamespace(name="TV"), genre_ids=[16], tmdb_id=123,
            title_year="野生的大魔王出现了！ (2025)",
            seasons={1: list(range(1, 13)), 2: list(range(1, 13))},
            tmdb_info={"last_episode_to_air": {
                "season_number": 2, "episode_number": 12, "air_date": "2026-12-17",
            }},
            next_episode_to_air={}, episode_group=0, status="Ended", number_of_seasons=2,
            season_info=[
                {"season_number": 1, "air_date": "2025-10-01"},
                {"season_number": 2, "air_date": "2026-10-01"},
            ],
        )
        self.download = SimpleNamespace(
            torrent_name="Yasei.no.Last.Boss.ga.Arawareta.S02.2026.WEB-DL",
            torrent_description="season pack", seasons="S02", episodes="E01-E12",
        )

    def transfer(self, meta, download):
        self.parsed_titles.setdefault(
            (meta.title, None), FileMeta(meta.season_list, meta.episode_list, title=meta.title)
        )
        task = SimpleNamespace(meta=meta, mediainfo=self.media, download_history=download)
        return self.planner._TransferChain__build_planning_input(task)

    def set_history_range(self, source_season, source_begin, source_end, target_season, target_begin, target_end):
        original = FileMeta([source_season], list(range(source_begin, source_end + 1)))
        self.download.torrent_name = original.title
        self.download.seasons = f"S{target_season:02d}"
        self.download.episodes = f"E{target_begin:02d}-E{target_end:02d}"
        self.parsed_titles[original.title, self.download.torrent_description] = original

    def test_single_file_reuses_history_target_without_online_mapping(self):
        self.set_history_range(1, 17, 17, 2, 5, 5)
        self.download.episodes = "E05"
        self.media.seasons = {}
        self.service.chain.tmdb_info.side_effect = RuntimeError("tmdb unavailable")
        self.runtime.request.side_effect = RuntimeError("mapping unavailable")
        self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (5,)))
        record = self.records.record.call_args.kwargs
        self.assertEqual(record["original_range"], "S01 E17")
        self.assertEqual(record["final_range"], "S02 E05")
        self.assertEqual(record["strategy"], "download_history_range")
        self.assertEqual(record["source"], "transfer")
        self.runtime.request.assert_not_called()

    def test_use_case_maps_history_before_loading_current_tmdb_context(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        raw = FileMeta([1], [17])
        self.parsed_titles[raw.title, None] = raw
        load_context = Mock(side_effect=RuntimeError("online context unavailable"))
        for season, episode, changed in ((1, 17, True), (2, 5, False)):
            with self.subTest(season=season, episode=episode):
                decision = self.service.use_case.correct(
                    meta=FileMeta([season], [episode], title=raw.title),
                    download_history=self.download,
                    load_context=load_context,
                )
                self.assertEqual(decision.final_range.format(), "S02E05")
                self.assertEqual(decision.changed, changed)
                self.assertEqual(decision.selected_candidate.strategy, "download_history_range")
        load_context.assert_not_called()

    def test_use_case_skips_offset_words_and_missing_episodes_without_online_context(self):
        for meta, reason in (
            (FileMeta([2], [5], apply_words=["title >> S02 <> E-12"]), "已应用季集偏移识别词，跳过重复调整"),
            (FileMeta([2], []), "资源未解析出集号，跳过季集修正"),
        ):
            with self.subTest(reason=reason):
                decision = self.service.use_case.correct(
                    meta=meta,
                    load_context=Mock(side_effect=RuntimeError("online context unavailable")),
                )
                self.assertTrue(decision.skipped)
                self.assertFalse(decision.changed)
                self.assertEqual(decision.reasons, (reason,))

    def test_explicit_season_pack_keeps_each_file_in_its_history_position(self):
        self.set_history_range(2, 1, 12, 2, 1, 12)
        for episode in range(1, 13):
            with self.subTest(episode=episode):
                self.assertEqual(self.transfer(FileMeta([2], [episode]), self.download), ((2,), (episode,)))
                self.assertEqual(self.records.record.call_args.kwargs["strategy"], "download_history_range")
        self.runtime.request.assert_not_called()

    def test_absolute_season_pack_uses_offset_for_each_file(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        for episode in range(1, 13):
            with self.subTest(episode=episode):
                self.assertEqual(
                    self.transfer(FileMeta([1], [episode + 12]), self.download), ((2,), (episode,))
                )
                self.assertEqual(self.records.record.call_args.kwargs["strategy"], "download_history_range")
        self.runtime.request.assert_not_called()

    def test_history_offset_preserves_multi_episode_file(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        self.assertEqual(self.transfer(FileMeta([1], [17, 18]), self.download), ((2,), (5, 6)))
        self.assertEqual(self.records.record.call_args.kwargs["final_range"], "S02 E05-E06")

    def test_whole_resource_file_maps_to_whole_history_range(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        self.assertEqual(
            self.transfer(FileMeta([1], list(range(13, 25))), self.download),
            ((2,), tuple(range(1, 13))),
        )

    def test_history_can_shift_within_same_season_in_both_directions(self):
        for source_begin, target_begin in ((1, 2), (2, 1)):
            with self.subTest(source_begin=source_begin, target_begin=target_begin):
                self.set_history_range(2, source_begin, source_begin + 11, 2, target_begin, target_begin + 11)
                episode = source_begin + 4
                meta = FileMeta([2], [episode])
                expected = ((2,), (target_begin + 4,))
                self.assertEqual(self.transfer(meta, self.download), expected)
                self.assertEqual(self.transfer(meta, self.download), expected)
                record = self.records.record.call_args.kwargs
                self.assertEqual(record["result"], "unchanged")
                self.assertEqual(record["strategy"], "download_history_range")

    def test_file_already_corrected_by_recognition_is_not_shifted_again(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        raw = FileMeta([1], [17])
        self.parsed_titles[raw.title, None] = raw
        meta = FileMeta([2], [5], title=raw.title)
        self.assertEqual(self.transfer(meta, self.download), ((2,), (5,)))
        self.assertEqual(self.records.record.call_args.kwargs["result"], "unchanged")
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "download_history_range")
        self.runtime.request.assert_not_called()

    def test_filename_without_season_uses_original_resources_season(self):
        self.set_history_range(2, 13, 24, 2, 1, 12)
        title = "Yasei.no.Last.Boss.ga.Arawareta.E17.2026.mkv"
        self.parsed_titles[title, None] = FileMeta([], [17], title=title)
        self.assertEqual(self.transfer(FileMeta([2], [17], title=title), self.download), ((2,), (5,)))

    def test_history_target_is_not_reinterpreted_using_changed_tmdb_data(self):
        self.set_history_range(1, 17, 17, 2, 5, 5)
        self.media.seasons = {1: list(range(1, 25))}
        self.runtime.request.return_value = {"1": {"17": {"season": 1, "episode": 17}}}
        self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (5,)))
        self.runtime.request.assert_not_called()

    def test_different_range_lengths_fall_back_to_per_file_mapping(self):
        self.set_history_range(1, 13, 24, 2, 1, 11)
        self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
        self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (6,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_file_outside_original_range_does_not_reuse_history(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        self.assertEqual(self.transfer(FileMeta([1], [5]), self.download), ((1,), (5,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "")
        self.assertEqual(self.records.record.call_args.kwargs["result"], "unchanged")

    def test_unknown_original_range_does_not_assume_history_is_also_source(self):
        self.download.seasons = "S02"
        self.download.episodes = "E01-E12"
        self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
        self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (6,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_invalid_or_cross_season_history_ranges_fall_back(self):
        for seasons, episodes in (
            ("S01-S02", "E01-E12"), ("S02", "E12-E01"), ("S00", "E01-E12"),
            ("S02", "E00-E11"), ("S02", "E01,E03"), ("", "E01-E12"), ("S02", ""),
        ):
            with self.subTest(seasons=seasons, episodes=episodes):
                self.set_history_range(1, 13, 24, 2, 1, 12)
                self.download.seasons, self.download.episodes = seasons, episodes
                self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
                self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (6,)))
                self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_cross_season_or_discrete_original_range_falls_back(self):
        for seasons, episodes in (([1, 2], list(range(13, 25))), ([1], [13, 15, 24])):
            with self.subTest(seasons=seasons, episodes=episodes):
                self.set_history_range(1, 13, 24, 2, 1, 12)
                self.parsed_titles[self.download.torrent_name, self.download.torrent_description] = FileMeta(
                    seasons, episodes, title=self.download.torrent_name
                )
                self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
                self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (6,)))
                self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_changed_current_range_does_not_get_another_history_offset(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        raw = FileMeta([1], [17])
        self.parsed_titles[raw.title, None] = raw
        meta = FileMeta([2], [6], title=raw.title)
        self.assertEqual(self.transfer(meta, self.download), ((2,), (6,)))
        self.assertNotEqual(self.records.record.call_args.kwargs["strategy"], "download_history_range")

    def test_unparseable_filename_falls_back_to_per_file_mapping(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        title = "unparseable.mkv"
        self.parsed_titles[title, None] = FileMeta([], [], title=title)
        self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
        self.assertEqual(self.transfer(FileMeta([1], [17], title=title), self.download), ((2,), (6,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_parser_error_falls_back_to_per_file_mapping(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        self.parse_meta.side_effect = ValueError("unparseable original resource")
        self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
        self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (6,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_applied_offset_words_take_precedence_over_history_mapping(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        meta = FileMeta([2], [5], apply_words=["title >> S02 <> E-12"])
        self.assertEqual(self.transfer(meta, self.download), ((2,), (5,)))
        self.assertEqual(self.records.record.call_args.kwargs["result"], "skipped")
        self.parse_meta.assert_not_called()
        self.runtime.request.assert_not_called()

    def test_original_with_applied_words_is_not_treated_as_raw_range(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        original = self.parsed_titles[self.download.torrent_name, self.download.torrent_description]
        original.apply_words = ["original => corrected"]
        self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
        self.assertEqual(self.transfer(FileMeta([1], [17]), self.download), ((2,), (6,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_subscription_title_words_do_not_skip_history_correspondence(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        title = "Season.Title.E17.2026.mkv"
        self.parsed_titles[title, None] = FileMeta([1], [17], title=title)
        meta = FileMeta([1], [17], title=title, apply_words=["Season.Title => Series.Title"])
        self.assertEqual(self.transfer(meta, self.download), ((2,), (5,)))
        record = self.records.record.call_args.kwargs
        self.assertEqual(record["result"], "changed")
        self.assertEqual(record["strategy"], "download_history_range")
        self.runtime.request.assert_not_called()

    def test_filename_with_global_words_falls_back_to_per_file_mapping(self):
        self.set_history_range(1, 13, 24, 2, 1, 12)
        raw = FileMeta([1], [17], apply_words=["Season.Title => Series.Title"])
        self.parsed_titles[raw.title, None] = raw
        self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 6}}}
        meta = FileMeta([1], [17], title=raw.title, apply_words=["Season.Title => Series.Title"])
        self.assertEqual(self.transfer(meta, self.download), ((2,), (6,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_season_pack_preserves_each_files_episode(self):
        for episode in range(1, 13):
            with self.subTest(episode=episode):
                meta = FileMeta([2], [episode])
                self.assertEqual(self.transfer(meta, self.download), ((2,), (episode,)))
                record = self.records.record.call_args.kwargs
                self.assertEqual(record["original_range"], f"S02 E{episode:02d}")
                self.assertEqual(record["final_range"], f"S02 E{episode:02d}")
                self.assertEqual(record["result"], "unchanged")
                self.assertEqual(record["source"], "transfer")

    def test_single_episode_history_does_not_override_other_files(self):
        self.download.episodes = "E01"
        for episode in (2, 6, 7, 8, 9, 10):
            with self.subTest(episode=episode):
                self.assertEqual(
                    self.transfer(FileMeta([2], [episode]), self.download), ((2,), (episode,))
                )

    def test_cross_season_download_history_does_not_expand_file_range(self):
        self.download.seasons = "S01-S02"
        self.download.episodes = "E01-E24"
        self.assertEqual(self.transfer(FileMeta([2], [9]), self.download), ((2,), (9,)))

    def test_multi_episode_file_keeps_its_own_range(self):
        self.assertEqual(self.transfer(FileMeta([2], [5, 6]), self.download), ((2,), (5, 6)))

    def test_season_pack_still_uses_per_file_explicit_mapping(self):
        self.media.seasons = {1: list(range(1, 13)), 2: list(range(1, 13))}
        self.runtime.request.return_value = {
            "1": {str(episode + 12): {"season": 2, "episode": episode} for episode in range(1, 13)}
        }
        for episode in range(1, 13):
            with self.subTest(episode=episode):
                self.assertEqual(
                    self.transfer(FileMeta([1], [episode + 12]), self.download), ((2,), (episode,))
                )
                record = self.records.record.call_args.kwargs
                self.assertEqual(record["original_range"], f"S01 E{episode + 12:02d}")
                self.assertEqual(record["final_range"], f"S02 E{episode:02d}")
                self.assertEqual(record["strategy"], "explicit_mapping")
                self.assertEqual(record["result"], "changed")

    def test_missing_file_episode_is_not_filled_from_season_pack(self):
        self.assertEqual(self.transfer(FileMeta([2], []), self.download), ((2,), ()))
        record = self.records.record.call_args.kwargs
        self.assertEqual(record["result"], "skipped")
        self.assertEqual(record["reason"], "资源未解析出集号，跳过季集修正")
        self.runtime.request.assert_not_called()

    def test_applied_offset_words_are_not_applied_twice(self):
        self.runtime.request.return_value = {"2": {"5": {"season": 1, "episode": 5}}}
        meta = FileMeta([2], [5], apply_words=["title >> S02 <> E-12"])
        self.assertEqual(self.transfer(meta, self.download), ((2,), (5,)))
        self.assertEqual(self.records.record.call_args.kwargs["result"], "skipped")

    def test_without_download_history_still_corrects_file_mapping(self):
        self.runtime.request.return_value = {"1": {"17": {"season": 2, "episode": 5}}}
        self.assertEqual(self.transfer(FileMeta([1], [17]), None), ((2,), (5,)))
        self.assertEqual(self.records.record.call_args.kwargs["strategy"], "explicit_mapping")

    def test_original_torrent_pubdate_still_guides_window_correction(self):
        engine = self.service.use_case.decision_engine
        engine.assume_season_by_window = True
        engine.episode_loader = lambda **kwargs: [
            SimpleNamespace(episode_number=5, air_date="2026-10-10")
        ]
        torrent_key = hashlib.md5(
            f"{self.download.torrent_name}{self.download.torrent_description}".encode()
        ).hexdigest()
        self.patch_manager.cache_backend.set(
            torrent_key, "2026-10-15", region=self.patch_manager.CACHE_REGION
        )
        self.assertEqual(self.transfer(FileMeta([1], [5]), self.download), ((2,), (5,)))
        record = self.records.record.call_args.kwargs
        self.assertEqual(record["strategy"], "season_by_window")
        self.assertEqual(record["source"], "torrent_pubdate")
        self.assertEqual(record["result"], "changed")

    def test_mapping_failure_preserves_file_instead_of_copying_download_range(self):
        self.runtime.request.side_effect = RuntimeError("mapping unavailable")
        with self.assertLogs(__name__, level="WARNING"):
            self.assertEqual(self.transfer(FileMeta([2], [9]), self.download), ((2,), (9,)))
        record = self.records.record.call_args.kwargs
        self.assertEqual(record["result"], "failed")
        self.assertEqual(record["final_range"], "S02 E09")


if __name__ == "__main__":
    unittest.main()
