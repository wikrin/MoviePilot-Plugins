"""
纯计划、路径安全与短期 token 的行为验证。
"""

from dataclasses import replace

import pytest
from app.plugins.torrentformatter.execution import (
    PreviewExpired,
    PreviewStore,
    project_database_paths,
)
from app.plugins.torrentformatter.models import (
    DownloaderCapabilities,
    ExecutionResponse,
    FormatterRules,
    FrozenPlan,
    MediaBrief,
    RuleOverrides,
    TorrentFile,
    TorrentInfo,
    identity_key,
)
from app.plugins.torrentformatter.planner import (
    append_save_path,
    build_format_preview,
    exclusion_reason,
    fingerprint,
    snapshot_changed_fields,
    snapshot_fingerprint,
    torrent_readiness,
    validate_relative,
)


@pytest.mark.parametrize("change", ["none", "name", "auto_tmm", "priority"])
def test_database_paths_preserved_without_layout_changes(change):
    """
    非布局修改和回查不规范化路径，也不校验未变化的旧数据库字段。

    :param change: 非路径变化
    """
    before = TorrentInfo(
        "Raw.Movie.2024",
        "/downloads/",
        10,
        "a" * 40,
        files=(TorrentFile("Root/old.mkv", 10, index=0),),
    )
    updates = {
        "none": {},
        "name": {"name": "Movie (2024)"},
        "auto_tmm": {"auto_tmm": True},
        "priority": {"files": (replace(before.files[0], priority=7, selected=False),)},
    }
    actual = replace(before, save_path="/downloads", **updates[change])
    db = {
        "history": {"1": {"path": "/downloads/"}},
        "files": {
            "2": {
                "fullpath": "/downloads/Root/old.mkv",
                "savepath": "/downloads/",
                "filepath": "old.mkv",
            },
            "3": {
                "fullpath": "/downloads/Root/old.mkv",
                "savepath": "/unrelated/",
                "filepath": "Root/old.mkv",
            },
        },
    }
    projected = project_database_paths(db, before, actual)
    assert projected == db
    assert projected is not db and projected["files"]["2"] is not db["files"]["2"]


@pytest.mark.parametrize(
    ("original", "addition", "expected"),
    [
        ("/downloads", "Movie/Season 1", "/downloads/Movie/Season 1"),
        ("/downloads/Movie/Season 1", "Movie/Season 1", "/downloads/Movie/Season 1"),
        ("/downloads/Movie", "Movie/Season 1", "/downloads/Movie/Season 1"),
        ("D:/downloads/Movie", "movie/Season 1", "D:/downloads/Movie/Season 1"),
        ("//server/share/Movie", "Movie", "//server/share/Movie"),
    ],
)
def test_append_longest_overlap(original, addition, expected):
    """
    多层目录重复不会再次附加。

    :param original: 原目录
    :param addition: 相对追加路径
    :param expected: 预计目录
    """
    assert append_save_path(original, addition) == expected


@pytest.mark.parametrize(
    "target",
    [
        "",
        ".",
        "../escape",
        "A/../escape",
        "/absolute",
        "D:/absolute",
        "//server/path",
        "x\x00mkv",
    ],
)
def test_relative_paths_cannot_escape(target):
    """
    非空且不越界的相对目标才可执行。

    :param target: 非法路径
    """
    with pytest.raises(ValueError):
        validate_relative(target)


@pytest.mark.parametrize("target", ["bad:name.mkv", "NUL.mkv", "COM1", "Movie."])
def test_windows_filename_restrictions(target):
    """
    Windows 非法字符和保留名有明确错误。

    :param target: 不支持的名称
    """
    with pytest.raises(ValueError):
        validate_relative(target, windows=True)


def test_temporary_false_and_empty_are_not_discarded():
    """
    请求级 False、空字符串与 null 清空不污染全局。
    """
    base = FormatterRules(rename_file=True, rename_torrent=True)
    draft = RuleOverrides(
        rename_file=False, format_save_path="", format_torrent_name=None
    )
    effective = draft.apply(base)
    assert not effective.rename_file
    assert effective.rename_torrent
    assert effective.format_save_path == effective.format_torrent_name == ""
    assert base.rename_file and base.format_save_path


def test_composite_identity_escapes_delimiters():
    """
    下载器中的冒号不会形成同一个复合身份。
    """
    assert identity_key("A:B", "ab") != identity_key("A", "B:ab")
    assert identity_key("下载器", "AB").endswith(":ab")


def test_exclusions_are_path_boundaries_and_exact_tags():
    """
    不把保护目录的名称子串误当作整条路径。
    """
    torrent = TorrentInfo("Movie", "/downloads/protected-extra", 0, "a" * 40)
    assert not exclusion_reason(torrent, "/downloads/protected", "")
    assert exclusion_reason(
        replace(torrent, save_path="/downloads/protected/a"), "/downloads/protected", ""
    )
    assert exclusion_reason(torrent, "", " ")
    assert not exclusion_reason(replace(torrent, tags=("safe",)), "", "unsafe")


def make_preview(torrent, rules=None, capabilities=None, file_renderer=None):
    """
    使用无副作用的渲染器构造纯计划。

    :param torrent: 原快照
    :param rules: 规则
    :param capabilities: 能力
    :param file_renderer: 文件目标
    :return: 只读计划
    """
    return build_format_preview(
        downloader="A",
        torrent=torrent,
        rules=rules or FormatterRules(),
        capabilities=capabilities
        or DownloaderCapabilities(
            kind="qbittorrent", file_move=True, rename_torrent=True
        ),
        render_torrent=lambda _: "Movie",
        render_file=file_renderer or (lambda *_: "Movie.mkv"),
        media=MediaBrief(title="Movie", media_type="movie"),
    )


def test_directory_move_is_not_counted_as_file_rename():
    """
    根目录移动仅一项，全路径影响与相对文件改名分别统计。
    """
    torrent = TorrentInfo(
        "Movie",
        "/downloads",
        10,
        "a" * 40,
        files=(TorrentFile("Root/a.mkv", 10, index=0),),
    )
    result = make_preview(torrent)
    assert result.counts.save_path == result.counts.affected_files == 1
    assert result.counts.files == 0
    assert result.before.files == result.after.files


def test_screen_words_actually_skip_the_file():
    """
    命中屏蔽词不能继续执行内层重命名。
    """
    torrent = TorrentInfo(
        "Movie",
        "/downloads",
        10,
        "a" * 40,
        files=(TorrentFile("Sample.mkv", 10, index=0),),
    )
    called = []
    result = build_format_preview(
        downloader="A",
        torrent=torrent,
        rules=FormatterRules(rename_file=True),
        capabilities=DownloaderCapabilities(kind="qbittorrent", file_move=True),
        render_torrent=lambda _: "Movie",
        render_file=lambda *_: called.append(True),
        exclude_words=("sample",),
    )
    assert not called
    assert result.changes[2].status == "skipped"
    assert result.after.files == torrent.files


@pytest.mark.parametrize(
    "targets", [("same.mkv", "same.mkv"), ("b.mkv", "a.mkv"), ("b.mkv", "b.mkv")]
)
def test_duplicates_swaps_and_existing_targets_block_execution(targets):
    """
    不通过调用顺序尝试覆盖或交换已有文件。

    :param targets: 各文件目标
    """
    torrent = TorrentInfo(
        "Movie",
        "/downloads",
        20,
        "a" * 40,
        files=(TorrentFile("a.mkv", 10, index=0), TorrentFile("b.mkv", 10, index=1)),
    )
    result = make_preview(
        torrent,
        FormatterRules(rename_file=True),
        file_renderer=lambda file, _: targets[file.index],
    )
    assert result.status == "blocked"
    assert any(change.status == "invalid" for change in result.changes)


def test_transmission_cannot_pretend_to_rename_or_rearrange():
    """
    不支持操作不进入目标快照，仍可支持目录移动。
    """
    torrent = TorrentInfo(
        "old",
        "/downloads",
        10,
        "a" * 40,
        files=(TorrentFile("Root/a.mkv", 10, index=0),),
    )
    result = make_preview(
        torrent,
        FormatterRules(rename_file=True, rename_torrent=True),
        DownloaderCapabilities(kind="transmission"),
    )
    assert result.after.files == torrent.files and result.after.name == torrent.name
    assert result.counts.unsupported == 2 and result.counts.files == 0


@pytest.mark.parametrize(
    "change", ["state", "category", "tags", "priority", "order", "readiness"]
)
def test_fingerprint_ignores_non_layout_changes(change):
    """
    普通状态、标签、分类、非零优先级及列表重排不属于稳定布局。

    :param change: 不应令摘要失效的字段
    """
    original = TorrentInfo(
        "old",
        "/downloads",
        20,
        "a" * 40,
        files=(TorrentFile("a.mkv", 10, index=0), TorrentFile("b.mkv", 10, index=1)),
    )
    updates = {
        "state": {"state": "downloading"},
        "category": {"category": "other"},
        "tags": {"tags": ("new", "safe")},
        "priority": {
            "files": tuple(replace(file, priority=7) for file in original.files)
        },
        "order": {"files": tuple(reversed(original.files))},
        "readiness": {"moving": True, "metadata_complete": False},
    }
    actual = replace(original, **updates[change])
    assert snapshot_fingerprint(original) == snapshot_fingerprint(actual)
    assert snapshot_changed_fields(original, actual) == ()


@pytest.mark.parametrize(
    "change",
    [
        "hash",
        "name",
        "save_path",
        "total_size",
        "auto_tmm",
        "file_name",
        "file_size",
        "file_index",
        "selected",
    ],
)
def test_fingerprint_keeps_identity_layout_and_selection(change):
    """
    每项执行依赖事实的变化都有摘要差异和明确字段诊断。

    :param change: 必须使计划失效的实质变化
    """
    original = TorrentInfo(
        "old",
        "/downloads",
        10,
        "a" * 40,
        files=(TorrentFile("a.mkv", 10, index=0),),
    )
    updates = {
        "hash": {"hash": "b" * 40},
        "name": {"name": "new"},
        "save_path": {"save_path": "/elsewhere"},
        "total_size": {"total_size": 20},
        "auto_tmm": {"auto_tmm": True},
        "file_name": {"files": (replace(original.files[0], name="new.mkv"),)},
        "file_size": {"files": (replace(original.files[0], size=20),)},
        "file_index": {"files": (replace(original.files[0], index=7),)},
        "selected": {"files": (replace(original.files[0], selected=False),)},
    }
    actual = replace(original, **updates[change])
    field = "files" if change.startswith("file_") or change == "selected" else change
    assert snapshot_fingerprint(original) != snapshot_fingerprint(actual)
    assert snapshot_changed_fields(original, actual) == (field,)


@pytest.mark.parametrize("size", [0, 10])
def test_empty_file_details_cannot_be_planned_even_at_zero_size(size):
    """
    新任务暂报大小零不等于文件明细已就绪，不能生成执行 token。

    :param size: 暂报的总大小
    """
    torrent = TorrentInfo("old", "/downloads", size, "a" * 40)
    assert torrent_readiness(torrent).code == "files"
    result = make_preview(torrent)
    assert result.status == "blocked" and result.preview_token is None
    assert result.before == result.after


def test_zero_byte_file_with_details_is_ready():
    """
    合法零字节文件有稳定明细，不被误当成元数据缺失。
    """
    torrent = TorrentInfo(
        "old",
        "/downloads",
        0,
        "a" * 40,
        files=(TorrentFile("empty.mkv", 0, index=0),),
    )
    assert torrent_readiness(torrent).code == "ready"
    assert make_preview(torrent).status == "ready"


def test_preview_store_is_bounded_expiring_and_isolated():
    """
    对外修改副本不能篡改服务端缓存；过期和淘汰均拒绝。
    """
    now = [0]
    store = PreviewStore(ttl=10, capacity=2, clock=lambda: now[0])
    torrent = TorrentInfo(
        "old",
        "/downloads",
        0,
        "a" * 40,
        files=(TorrentFile("empty.mkv", 0, index=0),),
    )
    preview = make_preview(torrent)
    plan = FrozenPlan(preview, snapshot_fingerprint(torrent), fingerprint({}))
    first = store.put(plan)
    second = store.put(plan)
    second.preview.after = torrent
    assert store.lookup(second.preview.preview_token)[
        0
    ].preview.after.save_path.endswith("Movie")
    store.put(plan)
    with pytest.raises(PreviewExpired):
        store.lookup(first.preview.preview_token)
    now[0] = 11
    with pytest.raises(PreviewExpired):
        store.lookup(second.preview.preview_token)


def test_discard_unclaimed_preserves_started_tokens_and_receipts():
    """
    自动清理只删除未执行计划，已开始的 token 和回执不能被重试抹掉。
    """
    torrent = TorrentInfo(
        "old",
        "/downloads",
        10,
        "a" * 40,
        files=(TorrentFile("a.mkv", 10, index=0),),
    )
    store = PreviewStore()
    plan = FrozenPlan(
        make_preview(torrent), snapshot_fingerprint(torrent), fingerprint({})
    )
    fresh = store.put(plan).preview.preview_token
    started = store.put(plan).preview.preview_token
    receipt = store.put(plan).preview.preview_token
    assert store.discard_unclaimed(fresh)
    assert not store.discard_unclaimed(fresh)
    with pytest.raises(PreviewExpired):
        store.lookup(fresh)
    store.claim(started)
    assert not store.discard_unclaimed(started)
    with pytest.raises(PreviewExpired, match="已开始执行"):
        store.lookup(started)
    result = ExecutionResponse(
        status="success",
        message="已确认",
        operation_id=receipt,
        downloader="A",
        torrent_hash=torrent.hash,
    )
    store.complete(receipt, result)
    assert not store.discard_unclaimed(receipt)
    assert store.lookup(receipt)[1] == result


def test_database_projection_keeps_null_and_unrelated_paths():
    """
    仅改路径边界和精确文件对应，不用全局子串替换。
    """
    before = TorrentInfo(
        "old",
        "/downloads/a",
        10,
        "a" * 40,
        files=(TorrentFile("Root/old.mkv", 10, index=0),),
    )
    actual = replace(
        before,
        save_path="/downloads/a/Movie",
        files=(TorrentFile("Movie.mkv", 10, index=0),),
    )
    db = {
        "history": {"1": {"path": "/downloads/a-extra/unchanged"}},
        "files": {
            "2": {
                "filepath": "Root/old.mkv",
                "savepath": None,
                "fullpath": "/downloads/a/Root/old.mkv",
            }
        },
    }
    updated = project_database_paths(db, before, actual)
    assert updated["history"]["1"]["path"] == db["history"]["1"]["path"]
    assert updated["files"]["2"]["savepath"] is None
    assert updated["files"]["2"]["fullpath"] == "/downloads/a/Movie/Movie.mkv"
    assert db["files"]["2"]["filepath"] == "Root/old.mkv"
