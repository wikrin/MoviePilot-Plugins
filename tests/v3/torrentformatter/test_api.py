"""
手动 API、只读预览、执行安全及自动入口回归。
"""

from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import pytest
from app.plugins.torrentformatter.downloaders import (
    QbittorrentDownloader,
    TransmissionDownloader,
)
from app.plugins.torrentformatter.models import TorrentFile
from app.plugins.torrentformatter.planner import snapshot_fingerprint, torrent_readiness
from app.schemas.types import MediaSource, MediaType

HASH = "a" * 40


def preview(env, **extra):
    """
    请求 A 下载器的完整预览。

    :param env: 测试环境
    :param extra: 本次覆盖
    :return: HTTP 响应
    """
    return env.client.post(
        "/preview", json={"downloader": "A", "torrent_hash": HASH, **extra}
    )


def test_transferred_torrent_is_processed_in_list_and_detail(environment):
    """转种目标显示原备份身份及识别结果，浏览列表无须读取文件。"""
    env = environment
    plan = preview(env).json()
    result = env.client.post("/process", json={"preview_token": plan["preview_token"]})
    assert result.json()["status"] == "success"
    env.foreign["TorrentTransfer", f"A-{HASH}"] = {"to_download": "B", "to_download_id": HASH}
    env.b.current = env.a.current
    listing = env.client.get("/torrents", params={"downloader": "B", "query": " RAW.movie "}).json()
    assert listing["total"] == 1 and listing["items"][0]["processed"]
    assert env.b.summary_reads == 1 and env.b.detail_reads == 0
    detail = env.client.get(
        "/torrent_detail", params={"downloader": "B", "torrent_hash": HASH.upper()}
    ).json()
    assert detail["processed"] and detail["history_id"] == f"A:{HASH}"
    assert detail["media"] == plan["media"]
    assert detail["torrent"]["files"][0]["name"] == env.b.current.files[0].name
    assert not env.b.calls


def test_preview_has_no_backup_rpc_or_database_mutations(environment):
    """
    手动指定和临时覆盖只有计划，不改任何持久状态。
    """
    env = environment
    stored, rules = deepcopy(env.store), env.plugin.effective_rules()
    response = preview(
        env,
        media={"media_id": "42", "media_type": "movie"},
        overrides={"rename_file": True, "rename_torrent": True},
    )
    assert response.status_code == 200 and response.json()["status"] == "ready"
    assert response.json()["media"]["source"] == "manual"
    assert response.json()["counts"]["files"] == 1
    assert (
        env.store == stored and not env.writes and not env.a.calls and not env.b.calls
    )
    env.plugin.downloadhis._execute_sync_write.assert_not_called()
    assert env.plugin.effective_rules() == rules
    kwargs = env.plugin.chain.recognize_media.call_args.kwargs
    assert (
        kwargs["media_source"] == MediaSource.TMDB
        and kwargs["media_id"] == "42"
        and kwargs["mtype"] == MediaType.MOVIE
    )


@pytest.mark.parametrize(
    "payload",
    [
        {"torrent_hash": ""},
        {"torrent_hash": "a;b"},
        {"media": {"media_id": "0", "media_type": "movie"}},
        {"media": {"media_id": "42", "media_type": "movie", "title": "伪造标题"}},
        {"season": -1},
    ],
)
def test_invalid_identity_and_forged_media_are_rejected(environment, payload):
    """
    不能通过空 Hash 全选或伪造媒体对象注入名称。

    :param environment: 测试环境
    :param payload: 非法输入
    """
    assert preview(environment, **payload).status_code == 422
    assert not environment.a.calls


def test_token_only_process_rejects_client_paths(environment):
    """
    执行 API 不允许传入客户端目标路径。
    """
    token = preview(environment).json()["preview_token"]
    response = environment.client.post(
        "/process", json={"preview_token": token, "save_path": "/arbitrary"}
    )
    assert response.status_code == 422
    assert not environment.a.calls


def test_execute_freezes_rendering_and_keeps_other_downloader_untouched(environment):
    """
    只执行指定身份，备份发生在首次调用之前，重复提交不重做。
    """
    env = environment
    plan = preview(env, overrides={"rename_file": True, "rename_torrent": True}).json()
    render_count = len(env.renders)
    token = plan["preview_token"]
    response = env.client.post("/process", json={"preview_token": token})
    assert response.status_code == 200 and response.json()["status"] == "success"
    assert env.a.current.save_path == plan["after"]["save_path"]
    assert env.a.current.files[0].name == plan["after"]["files"][0]["name"]
    assert env.b.current == env.original and not env.b.calls
    assert len(env.renders) == render_count
    assert env.writes[0] == (f"operation:{token}", [])
    calls = list(env.a.calls)
    assert (
        env.client.post("/process", json={"preview_token": token}).json()["status"]
        == "success"
    )
    assert env.a.calls == calls
    assert env.client.get("/history").json()["total"] == 1
    assert (
        env.client.get("/torrent_data", params={"torrent_hash": HASH}).json()[
            "save_path"
        ]
        == env.original.save_path
    )
    assert preview(env).json()["status"] == "blocked"


@pytest.mark.parametrize(
    "change",
    [
        "path",
        "file",
        "excluded_tags",
        "selected",
        "auto_tmm",
        "config",
        "database",
        "reload",
        "unknown_token",
    ],
)
def test_stale_or_unknown_preview_cannot_execute(environment, change):
    """
    旧预览不能覆盖新的布局、排除条件、规则或下载记录。

    :param environment: 测试环境
    :param change: 失效情形
    """
    env = environment
    if change == "excluded_tags":
        env.plugin.load_config({"exclude_tags": "protected"})
    token = preview(env).json()["preview_token"]
    if change == "path":
        env.a.current = replace(env.a.current, save_path="/changed")
    elif change == "file":
        env.a.current = replace(
            env.a.current, files=(TorrentFile("changed.mkv", 10, index=0),)
        )
    elif change == "excluded_tags":
        env.a.current = replace(env.a.current, tags=("protected",))
    elif change == "selected":
        env.a.current = replace(
            env.a.current, files=(replace(env.a.current.files[0], selected=False),)
        )
    elif change == "auto_tmm":
        env.a.current = replace(env.a.current, auto_tmm=True)
    elif change == "config":
        env.plugin.load_config({"rename_file": True})
    elif change == "database":
        env.histories.append(
            SimpleNamespace(
                id=1, downloader="A", download_hash=HASH, path="/new-record"
            )
        )
    elif change == "reload":
        env.plugin.stop_service()
    else:
        token = "0" * 32
    assert env.client.post("/process", json={"preview_token": token}).status_code == 409
    assert not env.a.calls and not env.store


@pytest.mark.parametrize(
    "change", ["state", "category", "tags", "priority", "file_order"]
)
def test_harmless_changes_do_not_invalidate_manual_preview(environment, change):
    """
    普通下载状态、非排除标签、分类、优先级和文件列表重排可以直接执行。

    :param environment: 内存插件环境
    :param change: 不影响稳定布局的变化
    """
    env = environment
    env.a.current = replace(
        env.a.current,
        total_size=20,
        state="queuedDL",
        files=(TorrentFile("a.mkv", 10, index=0), TorrentFile("b.mkv", 10, index=1)),
    )
    token = preview(env).json()["preview_token"]
    updates = {
        "state": {"state": "downloading"},
        "category": {"category": "other"},
        "tags": {"tags": ("site", "safe")},
        "priority": {
            "files": tuple(replace(file, priority=7) for file in env.a.current.files)
        },
        "file_order": {"files": tuple(reversed(env.a.current.files))},
    }
    env.a.current = replace(env.a.current, **updates[change])
    result = env.client.post("/process", json={"preview_token": token})
    assert result.status_code == 200 and result.json()["status"] == "success"
    assert [call[0] for call in env.a.calls] == ["save_path"]


def test_manual_preflight_and_main_false_do_not_retry(environment, retry_clock):
    """
    手动执行的暂态仍返回 409，旧 main 的 False 也不被装饰器自动重试。

    :param environment: 内存插件环境
    :param retry_clock: 无真实等待的宿主时钟
    """
    env = environment
    token = preview(env).json()["preview_token"]
    env.a.current = replace(env.a.current, moving=True, state="checkingDL")
    result = env.client.post("/process", json={"preview_token": token})
    assert result.status_code == 409 and not retry_clock.waits
    reads = env.a.detail_reads
    assert env.plugin.main(downloader="A", torrent_hash=HASH) is False
    assert env.a.detail_reads == reads + 1 and not retry_clock.waits
    assert not env.a.calls and not env.store.get("history_v2")


def test_preflight_logs_changed_fields_without_file_list(environment, monkeypatch):
    """
    状态前后值和实际字段有明确诊断，不把完整文件名或路径列表打印到日志。

    :param environment: 内存插件环境
    :param monkeypatch: 插件日志边界替身
    """
    from unittest.mock import Mock

    from app.plugins import torrentformatter

    env = environment
    env.a.current = replace(env.a.current, state="queuedDL")
    token = preview(env).json()["preview_token"]
    logs = Mock()
    monkeypatch.setattr(torrentformatter, "logger", logs)
    env.a.current = replace(
        env.a.current,
        state="downloading",
        save_path="/private-directory",
        files=(TorrentFile("private-file.mkv", 10, index=0),),
    )
    result = env.client.post("/process", json={"preview_token": token})
    assert result.status_code == 409
    message = logs.warn.call_args.args[0]
    assert HASH in message and "queuedDL -> downloading" in message
    assert "变化字段=save_path,files" in message
    assert "private-file" not in message and "private-directory" not in message


@pytest.mark.parametrize(
    ("state", "code"),
    [
        ("metaDL", "metadata"),
        ("forcedMetaDL", "metadata"),
        ("moving", "moving"),
        ("checkingUP", "moving"),
        ("checkingDL", "moving"),
        ("checkingResumeData", "moving"),
        ("queuedDL", "ready"),
        ("stalledDL", "ready"),
        ("downloading", "ready"),
    ],
)
def test_qb_states_map_only_real_unready_conditions(state, code):
    """
    qB 原生状态只把元数据、移动/校验映射为未就绪，普通连接/下载状态允许。

    :param state: qB 原生状态
    :param code: 应有的就绪原因码
    """
    from unittest.mock import Mock

    raw = Mock()
    raw.torrents_info.return_value = [
        {
            "hash": HASH,
            "name": "Movie",
            "save_path": "/downloads",
            "total_size": 10,
            "state": state,
        }
    ]
    raw.torrents_files.return_value = [
        {"name": "a.mkv", "size": 10, "index": 0, "priority": 1}
    ]
    adapter = QbittorrentDownloader(SimpleNamespace(qbc=raw))
    assert torrent_readiness(adapter.get_torrent(HASH)).code == code


@pytest.mark.parametrize("priority", [0, 1, 6])
def test_qb_priority_gate_preserves_only_download_selection(priority):
    """
    qB 非零优先级高低不改变摘要，零优先级必须因文件选择改变而失效。

    :param priority: 调整后的 qB 原生优先级
    """
    from unittest.mock import Mock

    raw = Mock()
    raw.torrents_info.return_value = [
        {
            "hash": HASH,
            "name": "Movie",
            "save_path": "/downloads",
            "total_size": 10,
            "state": "downloading",
        }
    ]
    raw.torrents_files.return_value = [
        {"name": "a.mkv", "size": 10, "index": 0, "priority": 1}
    ]
    adapter = QbittorrentDownloader(SimpleNamespace(qbc=raw))
    before = adapter.get_torrent(HASH)
    raw.torrents_files.return_value[0]["priority"] = priority
    after = adapter.get_torrent(HASH)
    assert after.files[0].selected == (priority != 0)
    assert (snapshot_fingerprint(before) == snapshot_fingerprint(after)) == (
        priority != 0
    )


def test_missing_torrent_keeps_existing_records(environment):
    """
    用户删除种子后不能把缺失状态提示为成功或删掉备份。
    """
    env = environment
    plan = preview(env).json()
    env.a.current = replace(env.a.current, hash="b" * 40)
    response = env.client.post(
        "/process", json={"preview_token": plan["preview_token"]}
    )
    assert response.status_code == 404 and not env.a.calls


def test_only_name_changes_are_backed_up(environment):
    """
    名称-only 也有恢复入口，不以路径更新作为备份条件。
    """
    env = environment
    plan = preview(
        env, overrides={"format_save_path": "", "rename_torrent": True}
    ).json()
    assert plan["counts"]["name"] == 1 and plan["counts"]["save_path"] == 0
    assert (
        env.client.post(
            "/process", json={"preview_token": plan["preview_token"]}
        ).json()["status"]
        == "success"
    )
    assert env.client.get("/history").json()["total"] == 1


def test_excluded_torrent_is_skipped_without_recognition(environment):
    """
    手动和自动都遵守排除，自动跳过不记成功。
    """
    env = environment
    env.plugin.load_config({"exclude_dirs": "/downloads"})
    assert preview(env).json()["status"] == "blocked"
    env.plugin.chain.recognize_media.assert_not_called()
    assert env.plugin.main(downloader="A", torrent_hash=HASH) is False
    assert not env.a.calls and not env.store.get("history_v2")


def test_filename_metadata_missing_episode_is_not_guessed(environment):
    """
    手动指定电视剧也不会按文件顺序编造集数。
    """
    env = environment
    env.media.type = MediaType.TV
    env.a.current = replace(
        env.a.current, files=(TorrentFile("unknown.mkv", 10, index=0),)
    )
    plan = preview(
        env,
        media={"media_id": "42", "media_type": "tv"},
        season=1,
        overrides={"rename_file": True},
    ).json()
    assert plan["counts"]["files"] == 0 and plan["counts"]["skipped"] == 1
    assert plan["after"]["files"][0]["name"] == "unknown.mkv"


def test_invalid_jinja_is_a_blocked_preview(environment):
    """
    模板语法错误不能造成部分写入。
    """
    plan = preview(environment, overrides={"format_save_path": "{{ broken"}).json()
    assert plan["status"] == "blocked" and plan["preview_token"] is None
    assert not environment.a.calls and not environment.store


def test_backup_storage_failure_prevents_rpc(environment, monkeypatch):
    """
    备份无法持久化时不能开始修改。

    :param environment: 测试环境
    :param monkeypatch: 模拟存储故障
    """
    env = environment
    token = preview(env).json()["preview_token"]

    def fail(**kwargs):
        """
        模拟插件存储不可用。

        :param kwargs: 写入参数
        """
        raise OSError("backup unavailable")

    monkeypatch.setattr(env.plugin, "save_data", fail)
    with pytest.raises(OSError):
        env.client.post("/process", json={"preview_token": token})
    assert not env.a.calls


def test_unconfirmed_move_is_not_reported_complete(environment):
    """
    请求接受但回读未生效时显示验证中，记录仍在。
    """
    env = environment
    env.a.unconfirmed_kind = "save_path"
    token = preview(env).json()["preview_token"]
    result = env.client.post("/process", json={"preview_token": token}).json()
    assert result["status"] == "verifying" and result["can_recover"]
    assert env.client.get("/history").json()["total"] == 1


def test_automatic_event_and_cron_use_same_backup_path(environment):
    """
    事件和定时都有实例级处理历史，已处理身份不再重复修改。
    """
    env = environment
    env.plugin.load_config({"event_enabled": True, "downloader": ["A", "B"]})
    event = SimpleNamespace(
        event_data={
            "downloader": "A",
            "hash": HASH,
            "context": SimpleNamespace(meta_info=None, media_info=env.media),
        }
    )
    env.plugin.event_process_main(event)
    assert env.a.calls and not env.b.calls
    count = len(env.a.calls)
    env.plugin.cron_process_main()
    assert len(env.a.calls) == count and env.b.calls
    assert env.client.get("/history").json()["total"] == 2
    assert env.client.get("/torrent_data", params={"torrent_hash": HASH}).json() is None
    assert env.client.get(
        "/torrent_data", params={"torrent_hash": HASH, "downloader": "B"}
    ).json()


def test_qb_summary_does_not_fetch_files():
    """
    摘要一次 RPC，不访问每个种子 .files 属性。
    """
    from unittest.mock import Mock

    raw = Mock()
    raw.torrents_info.return_value = [
        {"hash": HASH, "name": "Movie", "save_path": "/downloads", "total_size": 10, "tags": ""}
    ]
    adapter = QbittorrentDownloader(SimpleNamespace(qbc=raw))
    assert adapter.list_torrents()[0].files == ()
    raw.torrents_files.assert_not_called()
    raw.torrents_files.return_value = [{"name": "a.mkv", "size": 10, "index": 7, "priority": 1}]
    assert adapter.get_torrent(HASH).files[0].index == 7
    raw.torrents_files.assert_called_once_with(torrent_hash=HASH)


def test_transmission_basename_and_capability_rejection():
    """
    不把新相对路径传给 RPC name 字段。
    """
    from unittest.mock import Mock

    raw = Mock()
    adapter = TransmissionDownloader(SimpleNamespace(trc=raw))
    adapter.rename_file(HASH, "Root/old.mkv", "Root/new.mkv")
    raw.rename_torrent_path.assert_called_once_with(
        torrent_id=HASH, location="Root/old.mkv", name="new.mkv"
    )
    with pytest.raises(ValueError):
        adapter.rename_file(HASH, "Root/old.mkv", "Season 1/new.mkv")
    with pytest.raises(NotImplementedError):
        adapter.torrents_rename(HASH, "old", "new")
    with pytest.raises(NotImplementedError):
        adapter.set_auto_tmm(HASH, True)


def test_download_database_scope_and_original_fields(persisted):
    """
    真实隔离 SQLite 只更新 A，恢复原始字段后才清理历史。
    """
    env = persisted
    oper = env.plugin.downloadhis
    for downloader in ("A", "B"):
        oper.add(
            downloader=downloader,
            download_hash=HASH,
            path="/downloads/Root/old.mkv",
            type="电影",
            title="Movie",
            media_source="themoviedb",
            media_id="42",
            torrent_name="Raw.Movie.2024",
        )
        oper.add_files(
            [
                {
                    "downloader": downloader,
                    "download_hash": HASH,
                    "fullpath": "/downloads/Root/old.mkv",
                    "savepath": "/downloads",
                    "filepath": "Root/old.mkv",
                    "state": 1,
                }
            ]
        )
    plan = preview(
        env,
        media={"media_id": "42", "media_type": "movie"},
        overrides={"rename_file": True},
    ).json()
    assert (
        env.client.post(
            "/process", json={"preview_token": plan["preview_token"]}
        ).json()["status"]
        == "success"
    )
    rows = oper.get_files_by_hash(HASH)
    owned = {row.downloader: row for row in rows}
    assert owned["A"].fullpath == plan["after"]["save_path"] + "/Movie (2024).mkv"
    assert owned["B"].fullpath == "/downloads/Root/old.mkv"
    recovery = preview(env, mode="recover").json()
    assert env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": recovery["preview_token"],
        },
    ).json()[0]
    assert all(
        row.fullpath == "/downloads/Root/old.mkv"
        for row in oper.get_files_by_hash(HASH)
    )
