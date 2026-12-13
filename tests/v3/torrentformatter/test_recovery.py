"""
恢复、部分失败、转种目标与旧数据兼容。
"""

from copy import deepcopy
from dataclasses import asdict, replace
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from app.plugins.torrentformatter.models import (
    DownloaderCapabilities,
    TorrentFile,
)

HASH = "a" * 40


def create_processing(env, **overrides):
    """
    处理指定种子后返回回执。

    :param env: 测试环境
    :param overrides: 临时规则
    :return: 执行 JSON
    """
    plan = env.client.post(
        "/preview",
        json={"downloader": "A", "torrent_hash": HASH, "overrides": overrides},
    ).json()
    assert plan["status"] == "ready", plan
    return env.client.post(
        "/process", json={"preview_token": plan["preview_token"]}
    ).json()


def recovery(env, **target):
    """
    只读请求恢复方向。

    :param env: 测试环境
    :param target: 原记录或转种目标
    :return: HTTP 响应
    """
    return env.client.post(
        "/preview",
        json={"downloader": "A", "torrent_hash": HASH, "mode": "recover", **target},
    )


@pytest.mark.parametrize("move", [False, True])
def test_name_change_only_syncs_database_after_path_move(environment, monkeypatch, move):
    """
    显示名步骤不写库；后续移动仍同步路径，名称-only 恢复和回查也不写库。

    :param environment: 内存插件环境
    :param monkeypatch: 隔离数据库写入边界
    :param move: 是否在修改显示名后移动保存目录
    """
    env = environment
    env.files.append(
        SimpleNamespace(
            id=1,
            downloader="A",
            download_hash=HASH,
            fullpath="/downloads/Root/old.mkv",
            savepath="/downloads/",
            filepath="old.mkv",
        )
    )
    write_calls = []
    writer = Mock(side_effect=lambda *args: write_calls.append(list(env.a.calls)))
    monkeypatch.setattr(env.plugin, "_write_database_cas", writer)
    overrides = {"rename_torrent": True}
    if not move:
        overrides["format_save_path"] = ""
    result = create_processing(env, **overrides)
    assert result["status"] == "success"
    if move:
        writer.assert_called_once()
        assert [call[0] for call in write_calls[0]] == ["name", "save_path"]
        patches = writer.call_args.args[2]
        assert patches[0][2]["fullpath"].startswith(env.a.current.save_path + "/")
    else:
        writer.assert_not_called()
        record = env.plugin._find_record("A", HASH)[1]
        env.plugin._sync_database(record, env.a.current)
        restore = recovery(env).json()
        assert env.client.post(
            "/recover_from_history",
            json={
                "downloader": "A",
                "torrent_hash": HASH,
                "preview_token": restore["preview_token"],
            },
        ).json()[0]
        writer.assert_not_called()


def test_name_only_can_be_restored_and_replayed(environment):
    """
    名称-only 恢复成功也清理记录，重复 token 不再调用。
    """
    env = environment
    assert (
        create_processing(env, format_save_path="", rename_torrent=True)["status"]
        == "success"
    )
    before = deepcopy(env.store)
    restore = recovery(env).json()
    assert restore["counts"]["name"] == 1 and env.store == before
    payload = {
        "downloader": "A",
        "torrent_hash": HASH,
        "preview_token": restore["preview_token"],
    }
    assert env.client.post("/recover_from_history", json=payload).json()[0]
    calls = list(env.a.calls)
    assert env.client.post("/recover_from_history", json=payload).json()[0]
    assert env.a.calls == calls and env.a.current == env.original
    assert not env.store["history_v2"]


@pytest.mark.parametrize("change", ["tags", "category", "priority", "state"])
def test_restore_accepts_non_layout_changes_and_format_exclusions(environment, change):
    """
    恢复不受格式化排除条件额外阻塞，非布局变化也不让恢复 token 失效。

    :param environment: 内存插件环境
    :param change: 恢复预览后发生的非布局变化
    """
    env = environment
    assert create_processing(env)["status"] == "success"
    env.plugin.load_config({"exclude_dirs": "/downloads", "exclude_tags": "protected"})
    restore = recovery(env).json()
    assert restore["status"] == "ready"
    updates = {
        "tags": {"tags": ("protected",)},
        "category": {"category": "other"},
        "priority": {
            "files": tuple(replace(file, priority=7) for file in env.a.current.files)
        },
        "state": {"state": "downloading"},
    }
    env.a.current = replace(env.a.current, **updates[change])
    response = env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    )
    assert response.status_code == 200 and response.json()[0]
    assert env.a.current.save_path == env.original.save_path
    assert env.a.current.name == env.original.name
    assert env.a.current.files[0].name == env.original.files[0].name
    assert not env.plugin._find_record("A", HASH)
    if change == "tags":
        assert env.a.current.tags == ("protected",)
    elif change == "priority":
        assert env.a.current.files[0].priority == 7


def test_restore_preflight_unready_does_not_retry_or_clear_backup(
    environment, retry_clock
):
    """
    恢复执行前才进入校验时仍是单次 409，不复用事件重试或清除原备份。

    :param environment: 内存插件环境
    :param retry_clock: 无真实等待的宿主时钟
    """
    env = environment
    assert create_processing(env)["status"] == "success"
    env.plugin.load_config({"event_enabled": True})
    restore = recovery(env).json()
    calls = list(env.a.calls)
    env.a.current = replace(env.a.current, moving=True, state="checkingDL")
    response = env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    )
    assert response.status_code == 409 and not retry_clock.waits
    assert env.a.calls == calls and env.plugin._find_record("A", HASH)


def test_auto_management_is_restored_last(environment):
    """
    恢复路径后才能还原自动管理。
    """
    env = environment
    env.a.current = replace(env.a.current, auto_tmm=True)
    assert create_processing(env)["status"] == "success"
    assert not env.a.current.auto_tmm
    env.a.calls.clear()
    restore = recovery(env).json()
    assert restore["counts"]["auto_tmm"] == 1
    assert env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    ).json()[0]
    assert env.a.current.auto_tmm
    assert [item[0] for item in env.a.calls] == ["save_path", "auto_tmm"]


def test_partial_failure_preserves_original_then_recovers(environment):
    """
    部分修改失败后不重复格式化，原始快照仍可恢复。
    """
    env = environment
    env.a.fail_kind = "name"
    result = create_processing(env, rename_file=True, rename_torrent=True)
    assert result["status"] != "success" and result["can_recover"]
    assert env.a.current.files != env.original.files
    found = env.plugin._find_record("A", HASH)
    assert found[1]["before"]["files"][0]["name"] == env.original.files[0].name
    assert (
        env.client.post(
            "/preview", json={"downloader": "A", "torrent_hash": HASH}
        ).json()["status"]
        == "blocked"
    )
    restore = recovery(env).json()
    assert restore["status"] == "ready"
    assert env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    ).json()[0]
    assert env.a.current == env.original and not env.b.calls


def test_failed_recovery_does_not_delete_backup(environment):
    """
    恢复未确认时保留原备份及恢复日志。
    """
    env = environment
    create_processing(env)
    restore = recovery(env).json()
    env.a.fail_kind = "save_path"
    result = env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    ).json()
    assert result[0] is False and env.plugin._find_record("A", HASH)
    assert env.client.get("/history").json()["total"] == 1


def test_file_count_and_size_mismatch_block_recovery(environment):
    """
    不对错位或大小变化的文件盲目 zip 恢复。
    """
    env = environment
    create_processing(env)
    env.a.current = replace(
        env.a.current, files=(TorrentFile("different.mkv", 99, index=0),)
    )
    response = recovery(env)
    assert response.json()["status"] == "blocked"
    assert "不一致" in response.json()["message"]
    assert env.plugin._find_record("A", HASH)
    env.a.current = replace(env.a.current, files=())
    assert recovery(env).json()["status"] == "blocked"


def test_legacy_preview_never_migrates_and_restore_matches_verified_order(environment):
    """
    无索引旧备份在数量和大小验证后恢复，迁移仅发生于执行。
    """
    env = environment
    old = asdict(env.original)
    old["files"] = [
        {"name": file["name"], "size": file["size"], "priority": file["priority"]}
        for file in old["files"]
    ]
    env.store[HASH] = old
    env.store["processed"] = {HASH: "A"}
    env.a.current = replace(
        env.a.current,
        name="renamed",
        save_path="/downloads/Movie",
        files=(TorrentFile("new.mkv", 10, index=0),),
    )
    stored = deepcopy(env.store)
    restore = recovery(env).json()
    assert restore["status"] == "ready" and env.store == stored
    assert env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    ).json()[0]
    assert (
        env.a.current == env.original
        and HASH not in env.store
        and not env.store["processed"]
    )


def test_already_restored_state_can_clear_history_without_mutating(environment):
    """
    与备份一致也需确认，但不产生不必要的 RPC。
    """
    env = environment
    create_processing(env)
    env.a.current = env.original
    env.a.calls.clear()
    restore = recovery(env).json()
    assert restore["status"] == "ready" and not any(
        item["status"] == "changed" for item in restore["changes"]
    )
    assert env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    ).json()[0]
    assert not env.a.calls and not env.store["history_v2"]


def test_replaced_backup_invalidates_restore_token(environment):
    """
    即使实际种子不变，备份被替换也不得使用旧目标。
    """
    env = environment
    result = create_processing(env)
    restore = recovery(env).json()
    env.store[f"operation:{result['operation_id']}"]["before"]["name"] = "replaced"
    calls = list(env.a.calls)
    response = env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    )
    assert response.status_code == 409 and env.a.calls == calls


def test_transferred_target_is_queried_and_only_target_is_restored(environment):
    """
    转种记录的下载器和 Hash 用于真实查询，不使用旧客户端状态。
    """
    env = environment
    create_processing(env, rename_file=True, rename_torrent=True)
    env.b.current = env.a.current
    env.a.current = replace(env.a.current, hash="b" * 40)
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {
        "to_download": "B",
        "to_download_id": HASH,
    }
    env.a.calls.clear()
    restore = recovery(env).json()
    assert restore["downloader"] == "B" and restore["status"] == "ready"
    assert env.client.post(
        "/recover_from_history",
        json={
            "downloader": "A",
            "torrent_hash": HASH,
            "preview_token": restore["preview_token"],
        },
    ).json()[0]
    assert env.b.current == env.original and not env.a.calls


def test_reused_transmission_id_uses_stable_hash_instead(environment):
    """
    数字 ID 被重用时仍只定位原 Hash，绝不使用该 ID 指向的其他种子。
    """
    env = environment
    create_processing(env)
    env.b.capabilities = DownloaderCapabilities(kind="transmission")
    env.b.references[7] = replace(env.original, hash="c" * 40)
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {
        "to_download": "B",
        "to_download_id": 7,
    }
    response = recovery(env)
    assert response.status_code == 200 and response.json()["downloader"] == "B"
    assert response.json()["torrent_hash"] == HASH and not env.b.calls
    env.b.current = replace(env.original, hash="c" * 40)
    env.a.current = replace(env.original, hash="b" * 40)
    missing = recovery(env)
    assert missing.status_code == 404 and not env.b.calls
    assert env.plugin._find_record("A", HASH)


def test_preserving_files_keeps_backup_for_transfer(environment):
    """
    转种删除原种但保留文件时不能连带丢失备份。
    """
    env = environment
    create_processing(env)
    stored = deepcopy(env.store)
    env.plugin.on_remove_torrents(HASH, delete_file=False, downloader="A")
    assert env.store == stored


def test_restore_then_new_rule_processing(environment):
    """
    完整恢复后才允许新规则，备份仍基于原始而非累加目录。
    """
    env = environment
    create_processing(env)
    restore = recovery(env).json()
    assert env.client.post("/recover_from_history", json={"downloader": "A", "torrent_hash": HASH, "preview_token": restore["preview_token"]}).json()[0]
    result = create_processing(env, format_save_path="Second")
    assert result["status"] == "success" and env.a.current.save_path == "/downloads/Second"
    assert env.plugin._find_record("A", HASH)[1]["before"]["save_path"] == "/downloads"
