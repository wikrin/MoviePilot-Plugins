"""
历史实时位置、转种链、搜索筛选及安全删除的回归验证。
"""
from copy import deepcopy
from dataclasses import asdict, replace

import pytest
from sqlalchemy import event

from app.db.oper.plugindata import PluginDataOper
from app.plugins.torrentformatter.models import identity_key

HASH = "a" * 40


def process(env, name="A"):
    """
    创建一条具备原始快照的记录。

    :param env: 测试环境
    :param name: 下载器
    :return: 处理回执
    """
    plan = env.client.post("/preview", json={"downloader": name, "torrent_hash": HASH}).json()
    assert plan["status"] == "ready", plan
    result = env.client.post("/process", json={"preview_token": plan["preview_token"]}).json()
    assert result["status"] == "success", result
    return result


def item(env, downloader=None, **query):
    """
    读取一个匹配历史项。

    :param env: 测试环境
    :param query: 筛选
    :return: 历史项
    """
    rows = env.client.get("/history", params=query).json()["items"]
    return next(row for row in rows if row["downloader"] == downloader) if downloader else rows[0]


def delete(env, selected, **overrides):
    """
    发送带确认签名的插件历史删除请求。

    :param env: 测试环境
    :param selected: 已核验历史
    :param overrides: 非法或更新的请求参数
    :return: HTTP 回执
    """
    return env.client.post(
        "/delete_history", json={**selection(selected), "confirmed": True, **overrides}
    )


def selection(row):
    return {"history_id": row["id"], "delete_signature": row["presence"]["delete_signature"]}


def lookup(env, *ids):
    response = env.client.post("/history_lookup", json={"history_ids": ids})
    assert response.status_code == 200, response.text
    return response.json()["results"]


def delete_batch(env, *items):
    response = env.client.post("/delete_history_batch", json={"items": items, "confirmed": True})
    assert response.status_code == 200, response.text
    return response.json()


def stored(env):
    return {row.key: row.value for row in env.plugin.get_data()}


def test_missing_source_is_reported_without_touching_backup(environment):
    """
    不扫描无关联下载器猜测位置；原位置缺失只提示，不自动删除。
    """
    env = environment
    process(env)
    env.a.current = None
    before = deepcopy(env.store)
    selected = item(env)
    assert selected["presence"]["state"] == "missing"
    assert not selected["restorable"] and selected["presence"]["can_delete"]
    assert env.store == before and not env.b.calls
    assert env.b.summary_reads == 0


def test_transfer_target_is_found_even_if_original_downloader_is_removed(environment):
    """
    原下载器不存在仍优先验证已知转种目标，不误报种子丢失。
    """
    env = environment
    process(env)
    env.b.current = env.a.current
    env.adapters.pop("A")
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {"to_download": "B", "to_download_id": HASH}
    selected = item(env)
    assert selected["presence"]["state"] == "transferred" and selected["restorable"]
    assert selected["presence"]["target_downloader"] == "B"
    assert "已转种" in selected["presence"]["message"]
    assert env.a.summary_reads == 0


def test_multiple_transfers_use_last_existing_target(environment):
    """
    连续转种 A→B→C 采用稳定 Hash 查 C，也阻止直接再次格式化。
    """
    env = environment
    process(env)
    c = type(env.a)(env.a.current)
    env.adapters["C"] = c
    env.a.current = env.b.current = None
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {"to_download": "B", "to_download_id": 7}
    env.foreign[("TorrentTransfer", f"B-{HASH}")] = {"to_download": "C", "to_download_id": HASH}
    selected = item(env)
    assert selected["presence"]["target_downloader"] == "C"
    assert len(selected["presence"]["locations"]) == 3
    assert env.plugin._has_history("C", HASH)
    preview = env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH, "mode": "recover"}).json()
    assert preview["status"] == "ready" and preview["downloader"] == "C"


def test_missing_transfer_target_can_fall_back_to_existing_source(environment):
    """
    已确认转种目标丢失时才回退仍存在的源种子。
    """
    env = environment
    process(env)
    env.b.current = None
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {"to_download": "B", "to_download_id": HASH}
    selected = item(env)
    assert selected["presence"]["state"] == "available"
    assert selected["presence"]["target_downloader"] == "A" and selected["restorable"]
    assert "后续转种目标已不存在" in selected["presence"]["message"]


def test_offline_transfer_is_unknown_not_missing_or_source_fallback(environment):
    """
    无法连接最终目标不能声称已删除，也不能擅自恢复之前位置。
    """
    env = environment
    process(env)
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {"to_download": "Removed", "to_download_id": HASH}
    selected = item(env)
    assert selected["presence"]["state"] == "unavailable" and not selected["restorable"]
    assert "无法确认" in selected["presence"]["message"]
    assert env.a.summary_reads == 0


@pytest.mark.parametrize("mapping", [{"to_download": "A", "to_download_id": HASH}, {"to_download": "B", "to_download_id": "b" * 40}, {"to_download": "B"}])
def test_invalid_transfer_is_explicit_and_can_be_manually_discarded(persisted, mapping):
    """
    循环、错误 Hash 和缺失目标都不当成可恢复或已删除。

    :param persisted: 独立数据库环境
    :param mapping: 非法转种
    """
    env = persisted
    process(env)
    env.plugin.save_data(f"A-{HASH}", mapping, plugin_id="TorrentTransfer")
    selected = item(env)
    assert selected["presence"]["state"] == "conflict" and not selected["restorable"]
    assert delete(env, selected).status_code == 200
    assert env.plugin.get_data(f"A-{HASH}", plugin_id="TorrentTransfer") == mapping


def test_delete_removes_only_plugin_backup_and_logs(persisted):
    """删除记录不删除种子、文件，不改下载历史或其他下载器的同 Hash 备份。"""
    env = persisted
    a_result = process(env)
    b_result = process(env, "B")
    env.plugin.downloadhis.add_files([{"download_hash": HASH, "downloader": "A", "fullpath": "/保留"}])
    env.plugin.downloadhis.add(
        download_hash=HASH, downloader="A", path="/保留", type="电影", title="Movie",
        media_source="themoviedb", media_id="42",
    )
    env.a.current = None
    selected = item(env, downloader="A")
    calls, b_snapshot = list(env.a.calls), env.b.current
    response = delete(env, selected)
    assert response.status_code == 200 and response.json()["status"] == "deleted"
    assert env.a.calls == calls and env.b.current == b_snapshot
    assert env.plugin.get_data(f"operation:{a_result['operation_id']}") is None
    assert env.plugin.get_data(f"operation:{b_result['operation_id']}")
    assert not env.plugin._record_by_id(identity_key("A", HASH))
    assert env.plugin._record_by_id(identity_key("B", HASH))
    assert env.plugin.downloadhis.get_by_hash(HASH).path == "/保留"
    assert [row.fullpath for row in env.plugin.downloadhis.get_files_by_hash(HASH)] == ["/保留"]
    assert env.client.post("/process", json={"preview_token": a_result["operation_id"]}).status_code == 409


def test_delete_of_transferred_record_does_not_touch_target_seed(persisted):
    """转种后删除源备份只放弃恢复能力，实际目标仍保留。"""
    env = persisted
    process(env)
    env.b.current = env.a.current
    env.a.current = None
    env.plugin.save_data(f"A-{HASH}", {"to_download": "B", "to_download_id": HASH}, "TorrentTransfer")
    selected = item(env)
    before = env.b.current
    assert delete(env, selected).status_code == 200
    assert env.b.current == before and not env.b.calls


@pytest.mark.parametrize("confirmed", [False, None])
def test_delete_requires_explicit_confirmation(environment, confirmed):
    """
    不能省略或拒绝确认后仍执行。

    :param environment: 测试环境
    :param confirmed: 未确认值
    """
    env = environment
    process(env)
    selected = item(env)
    assert delete(env, selected, confirmed=confirmed).status_code == 422
    assert env.plugin._record_by_id(selected["id"])


@pytest.mark.parametrize("change", ["backup", "reappeared", "transfer"])
def test_changed_record_or_location_requires_new_delete_confirmation(environment, change):
    """
    用户看到的记录/位置改变时不能直接删除新的状态。

    :param environment: 测试环境
    :param change: 改变类型
    """
    env = environment
    result = process(env)
    moved = env.a.current
    env.a.current = None
    selected = item(env)
    if change == "backup":
        env.store[f"operation:{result['operation_id']}"]["before"]["name"] = "new backup"
    elif change == "reappeared":
        env.a.current = moved
    else:
        env.b.current = moved
        env.foreign[("TorrentTransfer", f"A-{HASH}")] = {"to_download": "B", "to_download_id": HASH}
    assert delete(env, selected).status_code == 409
    assert env.plugin._record_by_id(selected["id"])


def test_moving_seed_and_active_executor_cannot_lose_backup(environment):
    """
    移动/校验和执行中的备份都不允许删除。
    """
    env = environment
    process(env)
    env.a.current = replace(env.a.current, moving=True)
    selected = item(env)
    assert selected["presence"]["state"] == "busy" and not selected["presence"]["can_delete"]
    assert delete(env, selected).status_code == 409
    env.a.current = replace(env.a.current, moving=False)
    selected = item(env)
    env.plugin._lock.acquire()
    try:
        assert delete(env, selected).status_code == 409
    finally:
        env.plugin._lock.release()


def test_backup_missing_is_explicit_and_record_can_be_removed(persisted):
    """索引仍在但备份丢失时提供清理，不伪装可恢复。"""
    env = persisted
    result = process(env)
    env.plugin.del_data(f"operation:{result['operation_id']}")
    selected = item(env)
    assert selected["presence"]["state"] == "backup_missing" and not selected["restorable"]
    assert delete(env, selected).status_code == 200


def test_ambiguous_legacy_owners_are_not_reassigned_after_single_deletion(persisted):
    """清理一个旧归属后通知重查剩余身份，不能将不明备份自动授予另一下载器。"""
    env = persisted
    env.plugin.save_data("processed", {HASH.upper(): "A"})
    env.plugin.save_data("pending", {HASH.upper(): "B"})
    env.plugin.save_data(HASH.upper(), asdict(env.original))
    first = item(env, downloader="A")
    result = delete_batch(env, selection(first))
    assert result["removed_history_ids"] == [first["id"]]
    assert result["invalidated_history_ids"] == [identity_key("B", HASH)]
    assert env.plugin.get_data(HASH.upper())["name"] == env.original.name
    assert env.plugin.get_data("pending") == {HASH.upper(): "B"}
    second = item(env, downloader="B")
    assert not second["restorable"] and second["presence"]["state"] == "backup_missing"
    assert delete(env, second).status_code == 200
    assert env.plugin.get_data(HASH.upper()) is None


def test_history_search_filters_before_paging_and_fetches_one_summary(environment):
    """
    状态筛选不只过滤当前页，摘要 RPC 不随记录数增长。
    """
    env = environment
    for index in range(6):
        value = f"{index + 1:040x}"
        op = f"{index + 1:032x}"
        snapshot = asdict(replace(env.original, hash=value, name=f"Entry {index}"))
        env.store[f"operation:{op}"] = {"before": snapshot, "downloader": "A", "torrent_hash": value}
        env.store.setdefault("history_v2", {})[identity_key("A", value)] = {"operation_id": op, "last_operation_id": op, "downloader": "A", "torrent_hash": value,
                                                                         "name": f"Entry {index}", "save_path": "/archive", "files_count": 1, "status": "partial" if index % 2 else "success", "created_at": str(index)}
    env.a.current = None
    response = env.client.get("/history", params={"query": "Entry", "presence_filter": "missing", "result_filter": "partial", "page": 2, "page_size": 2}).json()
    assert response["total"] == 3 and len(response["items"]) == 1
    assert response["items"][0]["name"] == "Entry 1"
    assert env.a.summary_reads == 1 and env.a.detail_reads == 0


def test_history_search_matches_known_transfer_target(environment):
    """
    可以按转种目标下载器搜索，来源仍保持原历史身份。
    """
    env = environment
    process(env)
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {"to_download": "B", "to_download_id": HASH}
    found = env.client.get("/history", params={"query": "B", "presence_filter": "transferred"}).json()
    assert found["total"] == 1 and found["items"][0]["downloader"] == "A"


def test_transfer_change_invalidates_existing_recovery_plan(environment):
    """
    确认前又转种时不能用旧计划恢复之前的下载器。
    """
    env = environment
    process(env)
    env.b.current = env.a.current
    env.foreign[("TorrentTransfer", f"A-{HASH}")] = {"to_download": "B", "to_download_id": HASH}
    plan = env.client.post("/preview", json={"downloader": "A", "torrent_hash": HASH, "mode": "recover"}).json()
    env.adapters["C"] = type(env.a)(env.b.current)
    env.foreign[("TorrentTransfer", f"B-{HASH}")] = {"to_download": "C", "to_download_id": HASH}
    response = env.client.post("/recover_from_history", json={"downloader": "A", "torrent_hash": HASH, "preview_token": plan["preview_token"]})
    assert response.status_code == 409 and not env.b.calls


def test_cross_page_lookup_rechecks_known_and_missing_records_in_request_order(environment):
    """批量核验绕过旧摘要，区分备份已删与种子丢失，同下载器只取一次摘要。"""
    env = environment
    process(env)
    other_hash = "b" * 40
    env.store["processed"] = {other_hash.upper(): "A"}
    env.store[other_hash.upper()] = asdict(replace(env.original, hash=other_hash, name="旧备份"))
    first = item(env, page=1, page_size=1)
    second = item(env, page=2, page_size=1)
    assert first["restorable"] and not second["restorable"]
    env.a.current = replace(env.original, hash=other_hash)
    before, calls = deepcopy(env.store), list(env.a.calls)
    reads, details = env.a.summary_reads, env.a.detail_reads
    removed_id = identity_key("B", HASH)
    results = lookup(env, second["id"], removed_id, first["id"])
    assert [(row["history_id"], row["status"]) for row in results] == [
        (second["id"], "found"), (removed_id, "not_found"), (first["id"], "found")
    ]
    legacy, removed, modern = (row["item"] for row in results)
    assert legacy["legacy"] and legacy["name"] == "旧备份" and legacy["restorable"]
    assert removed is None
    assert modern["presence"]["state"] == "missing" and not modern["restorable"]
    assert modern["presence"]["delete_signature"] != first["presence"]["delete_signature"]
    assert not modern["presence"]["cached"] and not legacy["presence"]["cached"]
    assert env.a.summary_reads == reads + 1 and env.a.detail_reads == details
    assert env.store == before and env.a.calls == calls


@pytest.mark.parametrize("case", ["empty", "duplicate", "too_many", "empty_id"])
def test_invalid_history_batches_do_not_apply_any_selection(persisted, case):
    """批量查询及删除都拒绝空批次、重复身份、超限和夹带的空身份。"""
    env = persisted
    process(env)
    chosen = selection(item(env))
    before = stored(env)
    ids = {
        "empty": [],
        "duplicate": [chosen["history_id"]] * 2,
        "too_many": [chosen["history_id"], *(f"B:{n:040x}" for n in range(100))],
        "empty_id": [chosen["history_id"], ""],
    }[case]
    body = {"items": [{**chosen, "history_id": key} for key in ids], "confirmed": True}
    assert env.client.post("/history_lookup", json={"history_ids": ids}).status_code == 422
    assert env.client.post("/delete_history_batch", json=body).status_code == 422
    assert stored(env) == before


def test_batch_delete_requires_confirmation_of_every_item(persisted):
    """未确认或任一项缺少签名时，整批不得删除。"""
    env = persisted
    process(env)
    chosen = selection(item(env))
    before = stored(env)
    for body in (
        {"items": [chosen]},
        {"items": [chosen], "confirmed": False},
        {"items": [chosen, {"history_id": identity_key("B", HASH)}], "confirmed": True},
    ):
        assert env.client.post("/delete_history_batch", json=body).status_code == 422
    assert stored(env) == before


def test_batch_delete_keeps_conflicts_and_busy_items_in_place(persisted):
    """混合回执保留原顺序，仅移除已删除及已不存在项，保留忙碌和状态变化的备份。"""
    env = persisted
    env.adapters["C"] = type(env.a)(env.original)
    tokens = {name: process(env, name)["operation_id"] for name in ("A", "B", "C")}
    chosen = {row["downloader"]: selection(row) for row in env.client.get("/history").json()["items"]}
    env.a.current = None
    env.b.current = replace(env.b.current, moving=True)
    removed = identity_key("D", HASH)
    calls = {name: list(adapter.calls) for name, adapter in env.adapters.items()}
    result = delete_batch(
        env, chosen["B"], {**chosen["B"], "history_id": removed}, chosen["C"], chosen["A"]
    )
    assert result["status"] == "partial"
    assert [(row["history_id"], row["status"]) for row in result["results"]] == [
        (chosen["B"]["history_id"], "busy"), (removed, "not_found"),
        (chosen["C"]["history_id"], "deleted"), (chosen["A"]["history_id"], "conflict"),
    ]
    assert not result["results"][0]["presence"]["can_delete"]
    assert result["results"][3]["presence"]["state"] == "missing"
    assert result["removed_history_ids"] == [removed, chosen["C"]["history_id"]]
    assert result["affected_targets"] == [{"downloader": "C", "torrent_hash": HASH}]
    assert set(env.plugin.get_data("history_v2")) == {identity_key(name, HASH) for name in ("A", "B")}
    for name, token in tokens.items():
        replay = env.client.post("/process", json={"preview_token": token})
        assert replay.status_code == (409 if name == "C" else 200)
        assert env.adapters[name].calls == calls[name]


def test_batch_cleanup_includes_failed_recovery_logs_and_transfer_targets(persisted):
    """一次清理多个原备份和失败恢复日志，保留转种映射、其他分身及无关待处理记录。"""
    env = persisted
    tokens = [process(env, name)["operation_id"] for name in ("A", "B")]
    env.adapters["C"] = type(env.a)(env.a.current)
    env.adapters["C"].fail_kind = "save_path"
    transfer = {"to_download": "C", "to_download_id": HASH}
    env.plugin.save_data(f"A-{HASH}", transfer, "TorrentTransfer")
    recovery = env.client.post("/recover_from_history", json={"downloader": "A", "torrent_hash": HASH})
    assert recovery.json()[0] is False
    index = env.plugin.get_data("history_v2")
    recovery_token = index[identity_key("A", HASH)]["last_operation_id"]
    assert recovery_token not in tokens and env.plugin.get_data(f"operation:{recovery_token}")
    env.plugin.save_data("history_v2", index, "其他分身")
    pending = {identity_key("D", HASH): {"message": "尚未处理"}}
    env.plugin.save_data("pending_v2", {**pending, identity_key("A", HASH): {"message": "旧记录"}})
    chosen = [selection(row) for row in env.client.get("/history").json()["items"]]
    result = delete_batch(env, *chosen)
    assert result["status"] == "success"
    assert result["removed_history_ids"] == [row["history_id"] for row in chosen]
    assert {row["downloader"] for row in result["affected_targets"]} == {"A", "B", "C"}
    assert env.plugin.get_data("history_v2") == {}
    assert env.plugin.get_data("pending_v2") == pending
    for token in (*tokens, recovery_token):
        assert env.client.get("/operation_status", params={"operation_id": token}).status_code == 404
    assert env.plugin.get_data(f"A-{HASH}", "TorrentTransfer") == transfer
    assert env.plugin.get_data("history_v2", "其他分身") == index
    replay = delete_batch(env, *chosen)
    assert [row["status"] for row in replay["results"]] == ["not_found", "not_found"]
    assert replay["affected_targets"] == []


@pytest.mark.parametrize("failure", ["delete", "commit"])
def test_batch_storage_failure_rolls_back_all_candidates(persisted, monkeypatch, failure):
    """删除中途与最终提交失败时都回滚整批，旧回执和备份仍可用，原签名可重试。"""
    env = persisted
    tokens = [process(env, name)["operation_id"] for name in ("A", "B")]
    chosen = [selection(row) for row in env.client.get("/history").json()["items"]]
    before = stored(env)
    calls = list(env.a.calls), list(env.b.calls)
    injected = []

    def fail(*args):
        injected.append(failure)
        raise OSError("模拟存储故障")

    with monkeypatch.context() as patch:
        if failure == "delete":
            remove = PluginDataOper.del_data

            def fail_after_delete(oper, plugin_id, key):
                remove(oper, plugin_id, key)
                fail()

            patch.setattr(PluginDataOper, "del_data", fail_after_delete)
        else:
            execute = env.plugin.plugindata._execute_sync_write

            def fail_at_commit(operation):
                def stage(session):
                    result = operation(session)
                    event.listen(session, "before_commit", fail, once=True)
                    return result

                return execute(stage)

            patch.setattr(env.plugin.plugindata, "_execute_sync_write", fail_at_commit)
        result = delete_batch(env, *chosen)
    assert injected == [failure]
    assert result["status"] == "failed" and [row["status"] for row in result["results"]] == ["failed"] * 2
    assert not result["removed_history_ids"] and not result["invalidated_history_ids"]
    assert not result["affected_targets"] and stored(env) == before
    for token in tokens:
        assert env.client.post("/process", json={"preview_token": token}).json()["status"] == "success"
    assert (env.a.calls, env.b.calls) == calls
    assert delete_batch(env, *chosen)["status"] == "success"


@pytest.mark.parametrize(("change", "expected"), [
    ("backup", "conflict"), ("transfer", "conflict"), ("running", "busy"), ("removed", "not_found"),
])
def test_batch_rechecks_persisted_state_before_writing(persisted, monkeypatch, change, expected):
    """实时核验后发生并发变更，写入时按最新事实保留变化项，其他候选仍可删除。"""
    env = persisted
    op_a = f"operation:{process(env)['operation_id']}"
    op_b = f"operation:{process(env, 'B')['operation_id']}"
    a_id, b_id = identity_key("A", HASH), identity_key("B", HASH)
    chosen = [selection(row["item"]) for row in lookup(env, a_id, b_id)]
    execute = env.plugin.plugindata._execute_sync_write
    other = PluginDataOper()
    plugin_id = type(env.plugin).__name__

    def change_then_write(operation):
        if change == "backup":
            record = other.get_data(plugin_id, op_a)
            record["before"]["name"] = "新备份"
            other.save(plugin_id, op_a, record)
        elif change == "transfer":
            other.save("TorrentTransfer", f"A-{HASH}", {"to_download": "C", "to_download_id": HASH})
        elif change == "running":
            other.save(plugin_id, "operation:" + "d" * 32, {"history_id": a_id, "running": True})
        else:
            index = other.get_data(plugin_id, "history_v2")
            index.pop(a_id)
            other.save(plugin_id, "history_v2", index)
            other.del_data(plugin_id, op_a)
        return execute(operation)

    monkeypatch.setattr(env.plugin.plugindata, "_execute_sync_write", change_then_write)
    result = delete_batch(env, *chosen)
    assert [row["status"] for row in result["results"]] == [expected, "deleted"]
    assert result["removed_history_ids"] == ([a_id, b_id] if change == "removed" else [b_id])
    assert env.plugin.get_data(op_b) is None
    if change == "removed":
        assert env.plugin.get_data("history_v2") == {}
    else:
        assert set(env.plugin.get_data("history_v2")) == {a_id}
        assert env.plugin.get_data(op_a)["before"]["name"] == (
            "新备份" if change == "backup" else env.original.name
        )
    if change == "running":
        assert not result["results"][0]["presence"]["can_delete"]
