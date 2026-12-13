"""
权限、异步结果、挂载映射和原子数据库更新的边界测试。
"""
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api.dependencies.auth import get_current_active_superuser
from app.plugins import torrentformatter
from app.plugins.torrentformatter.execution import project_database_paths
from app.plugins.torrentformatter.models import DownloaderCapabilities, FormatterRules, MediaBrief, TorrentFile, TorrentInfo, identity_key
from app.plugins.torrentformatter.planner import build_format_preview, validate_relative

HASH = "a" * 40


def test_source_operations_use_host_admin_permission(environment):
    """
    自定义 Jinja2 和源目录修改不能绕过宿主配置权限。
    """
    env = environment

    def deny():
        """
        模拟当前用户没有管理员权限。
        """
        raise HTTPException(403, "用户权限不足")
    env.client.app.dependency_overrides[get_current_active_superuser] = deny
    assert env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH}).status_code == 403
    assert env.client.get("/history").status_code == 403
    assert env.client.post("/history_lookup", json={"history_ids": [f"A:{HASH}"]}).status_code == 403
    batch = {"items": [{"history_id": f"A:{HASH}", "delete_signature": "0" * 64}], "confirmed": True}
    assert env.client.post("/delete_history_batch", json=batch).status_code == 403
    assert not env.a.calls and not env.store


def test_completed_async_move_updates_history_without_reissuing_rpc(environment):
    """
    状态回读确认后更新日志，不能再发一次移动。
    """
    env = environment
    env.a.unconfirmed_kind = "save_path"
    plan = env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH}).json()
    first = env.client.post("/process", json={"preview_token": plan["preview_token"]}).json()
    assert first["status"] == "verifying"
    calls = list(env.a.calls)
    env.a.current = replace(env.a.current, save_path=plan["after"]["save_path"])
    result = env.client.get("/operation_status", params={"operation_id": first["operation_id"]}).json()
    assert result["status"] == "success" and env.a.calls == calls
    assert env.store["history_v2"][identity_key("A", HASH)]["status"] == "success"
    assert env.client.post("/process", json={"preview_token": plan["preview_token"]}).json()["status"] == "success"
    assert env.a.calls == calls


def test_busy_status_is_verifying_not_false_failure(environment):
    """
    执行锁忙时只返回处理中，不伪装失败也不进行新的修改。
    """
    env = environment
    plan = env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH}).json()
    env.client.post("/process", json={"preview_token": plan["preview_token"]})
    env.plugin._lock.acquire()
    try:
        response = env.client.get("/operation_status", params={"operation_id": plan["preview_token"]})
        assert response.json()["status"] == "verifying"
    finally:
        env.plugin._lock.release()


def test_old_result_cannot_resurrect_cleared_history(environment):
    """
    旧格式化回查不得覆盖后续恢复状态。
    """
    env = environment
    plan = env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH}).json()
    env.client.post("/process", json={"preview_token": plan["preview_token"]})
    archived = deepcopy(env.store[f"operation:{plan['preview_token']}"])
    restore = env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH, "mode": "recover"}).json()
    env.client.post("/recover_from_history", json={"downloader": "A", "torrent_hash": HASH, "preview_token": restore["preview_token"]})
    env.store[f"operation:{plan['preview_token']}"] = archived
    env.client.get("/operation_status", params={"operation_id": plan["preview_token"]})
    assert not env.store["history_v2"]


@pytest.mark.parametrize(
    ("remote", "mapped"),
    [
        ("/downloads", "/host/downloads"),
        ("D:/downloads", "/mnt/downloader"),
        ("D:/downloads", "E:/host/downloads"),
    ],
)
def test_mounted_paths_follow_remote_directory_delta(remote, mapped):
    """
    宿主挂载根不同也能通过既有三字段关系投影，不硬替换路径子串。

    :param remote: 下载器根
    :param mapped: 宿主根
    """
    before = TorrentInfo(
        "old", remote, 10, HASH, files=(TorrentFile("Root/old.mkv", 10, index=0),)
    )
    actual = replace(
        before,
        save_path=remote + "/Movie",
        files=(TorrentFile("Movie.mkv", 10, index=0),),
    )
    db = {
        "history": {"1": {"path": mapped + "/Root/old.mkv"}},
        "files": {
            "2": {
                "fullpath": mapped + "/Root/old.mkv",
                "savepath": mapped,
                "filepath": "Root/old.mkv",
            }
        },
    }
    after = project_database_paths(db, before, actual)
    assert after["files"]["2"]["fullpath"] == mapped + "/Movie/Movie.mkv"
    assert after["history"]["1"]["path"] == mapped + "/Movie/Movie.mkv"
    assert project_database_paths(after, actual, before) == db


def test_cloud_or_uri_records_are_not_rewritten_as_local_paths():
    """
    不丢失未知协议，也不修改云盘对象地址。
    """
    before = TorrentInfo(
        "old", "/downloads", 10, HASH, files=(TorrentFile("old.mkv", 10, index=0),)
    )
    actual = replace(
        before,
        save_path="/downloads/Movie",
        files=(TorrentFile("Movie.mkv", 10, index=0),),
    )
    for prefix in ("u115:", "file://"):
        db = {
            "history": {"1": {"path": prefix + "/downloads/old.mkv"}},
            "files": {
                "2": {
                    "fullpath": prefix + "/downloads/old.mkv",
                    "savepath": prefix + "/downloads",
                    "filepath": "old.mkv",
                }
            },
        }
        assert project_database_paths(db, before, actual) == db


def test_windows_independent_display_name_is_case_sensitive_and_allows_colon():
    """
    显示名称不是 Windows 文件名，不能错误禁用大小写变化。
    """
    before = TorrentInfo(
        "movie",
        "D:/downloads",
        0,
        HASH,
        files=(TorrentFile("empty.mkv", 0, index=0),),
    )
    result = build_format_preview(
        downloader="A",
        torrent=before,
        rules=FormatterRules(rename_torrent=True, format_save_path=""),
        capabilities=DownloaderCapabilities(kind="qbittorrent", rename_torrent=True),
        render_torrent=lambda _: "Movie: A Story",
        render_file=lambda *_: "",
        media=MediaBrief(title="Movie", media_type="movie"),
    )
    assert result.status == "ready" and result.after.name == "Movie: A Story"


def test_ambiguous_legacy_backup_is_not_assigned_to_either_owner(environment):
    """
    旧 processed/pending 归属冲突时不猜测共用 Hash 备份。
    """
    env = environment
    env.store.update(processed={HASH: "A"}, pending={HASH: "B"})
    env.store[HASH] = {"name": "unknown", "hash": HASH}
    history = env.client.get("/history").json()
    assert history["total"] == 2 and all(not item["restorable"] for item in history["items"])
    assert env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH, "mode": "recover"}).status_code == 404


def test_long_rendered_path_is_blocked():
    """
    避免将无限膨胀结果提交给下载器。
    """
    with pytest.raises(ValueError):
        validate_relative("a" * 4097)


def test_atomic_database_cas_does_not_overwrite_concurrent_changes(persisted):
    """第二条文件发生并发修改时，第一条已更新的路径也要一起回滚。"""
    oper = persisted.plugin.downloadhis
    oper.add_files([
        {"downloader": "A", "download_hash": HASH, "fullpath": path}
        for path in ("/first", "/second")
    ])
    rows = {row.fullpath: row for row in oper.get_files_by_hash(HASH)}
    patches = [
        ("files", str(rows[path].id), {"fullpath": "/new" + path}, {"fullpath": path})
        for path in ("/first", "/second")
    ]
    oper._stage_update(rows["/second"], {"fullpath": "/external"})
    with pytest.raises(ValueError, match="已删除、改动或不属于当前下载器"):
        persisted.plugin._write_database_cas("A", HASH, patches)
    assert {row.fullpath for row in oper.get_files_by_hash(HASH)} == {"/first", "/external"}


def test_sdk_naming_boundary_is_reused(environment, monkeypatch):
    """
    生产渲染仍走宿主命名字典及路径扩展，不是另一个模板引擎。

    :param environment: 测试环境
    :param monkeypatch: SDK 边界替换
    """
    from unittest.mock import Mock
    handler = Mock()
    handler.get_naming_dict.side_effect = lambda meta, mediainfo, file_ext: {
        "title": mediainfo.title, "ext": file_ext, "edition": "加长版"
    }
    handler.get_rename_path.side_effect = lambda template_string, rename_dict: template_string.format(**rename_dict)
    monkeypatch.setattr(torrentformatter, "TransHandler", lambda: handler)
    path = torrentformatter.TorrentFormatter.format_path(
        "{title}-{edition}{ext}", SimpleNamespace(), environment.media, ".mkv"
    )
    assert path == "Movie-加长版.mkv"
