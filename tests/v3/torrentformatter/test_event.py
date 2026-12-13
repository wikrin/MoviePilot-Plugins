"""
下载添加事件的暂态白名单、宿主短重试、去重与执行前后边界。
"""

from dataclasses import asdict, replace
from threading import Thread
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from app.plugins.torrentformatter import _EventTask, _TorrentNotReady
from app.plugins.torrentformatter.downloaders import DownloaderUnavailable
from app.plugins.torrentformatter.models import identity_key
from app.plugins.torrentformatter.planner import TorrentReadiness
from fastapi import HTTPException

HASH = "a" * 40


def download_event(env, downloader="A"):
    """
    构造保留已识别媒体的同步下载事件，不访问真实事件总线。

    :param env: 内存插件环境
    :param downloader: 显式下载器名称
    :return: 兼容现有事件入口的对象
    """
    return SimpleNamespace(
        event_data={
            "downloader": downloader,
            "hash": HASH,
            "context": SimpleNamespace(meta_info=None, media_info=env.media),
        }
    )


def unready_snapshot(original, reason):
    """
    为三个可重试原因构造详情，普通状态文本不直接触发重试。

    :param original: 文件完整的原始快照
    :param reason: metadata/files/moving
    :return: 尚未就绪的不可变快照
    """
    if reason == "moving":
        return replace(original, moving=True, state="checkingDL")
    if reason == "metadata":
        return replace(
            original, metadata_complete=False, files=(), total_size=0, state="metaDL"
        )
    return replace(original, files=(), total_size=0, state="downloading")


@pytest.mark.parametrize("reason", ["metadata", "files", "moving"])
def test_unready_event_rereads_then_processes_once(environment, retry_clock, reason):
    """
    第一次详情未就绪不写备份，恢复后使用新详情处理一次且保留事件媒体。

    :param environment: 内存插件环境
    :param retry_clock: 无真实等待的宿主装饰器时钟
    :param reason: 可重试白名单原因
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    original = env.a.current
    env.a.current = unready_snapshot(original, reason)

    def become_ready(delay):
        """
        在锁外等待边界恢复真实文件列表。

        :param delay: 宿主装饰器要求的等待秒数
        """
        retry_clock.waits.append(delay)
        assert not env.a.calls and not env.store.get("history_v2")
        assert not env.plugin._preview_store._items
        env.a.current = replace(original, state="downloading")

    retry_clock.sleep = become_ready
    env.plugin.event_process_main(download_event(env))
    assert retry_clock.waits == [3]
    assert [call[0] for call in env.a.calls] == ["save_path"]
    assert len(env.store["history_v2"]) == 1
    record = env.plugin._find_record("A", HASH)[1]
    assert record["before"]["total_size"] == original.total_size
    assert record["before"]["files"][0]["name"] == original.files[0].name
    assert not env.store.get("pending_v2") and not env.plugin._event_tasks
    env.plugin.chain.recognize_media.assert_not_called()


@pytest.mark.parametrize("reason", ["metadata", "files", "moving"])
def test_unready_exhaustion_keeps_reason_without_backup(
    environment, retry_clock, reason
):
    """
    持续暂态最多读三次并等待 3/6 秒，耗尽只记录待处理原因。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param reason: 可重试白名单原因
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    env.a.current = unready_snapshot(env.a.current, reason)
    env.plugin.event_process_main(download_event(env))
    assert retry_clock.waits == [3, 6]
    assert env.a.detail_reads == 3 and not env.a.calls
    assert not env.store.get("history_v2")
    assert not any(key.startswith("operation:") for key in env.store)
    pending = env.store["pending_v2"][identity_key("A", HASH)]
    expected = {
        "metadata": "磁力种子元信息尚未就绪",
        "files": "文件明细尚未就绪，不能安全规划",
        "moving": "种子正在移动或校验，请等待完成",
    }
    assert pending["message"] == expected[reason]
    assert not env.plugin._event_tasks and not env.plugin._preview_store._items


@pytest.mark.parametrize("reason", ["metadata", "files", "moving"])
def test_preflight_unready_discards_only_event_token(
    environment, retry_clock, monkeypatch, reason
):
    """
    预览后才出现暂态也重读重规划，旧事件 token 被清理但手动预览不受影响。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param monkeypatch: 精确注入预览后的状态变化
    :param reason: 可重试白名单原因
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    original = env.a.current
    manual = env.client.post(
        "/preview", json={"downloader": "A", "torrent_hash": HASH}
    ).json()["preview_token"]
    freeze = env.plugin._freeze_preview
    tokens = []

    def freeze_then_change(preview, *args, **kwargs):
        """
        仅在首个事件计划冻结后使详情未就绪。

        :param preview: 就绪计划
        :param args: 原冻结位置参数
        :param kwargs: 原冻结关键字参数
        :return: 真实冻结预览
        """
        frozen = freeze(preview, *args, **kwargs)
        tokens.append(frozen.preview_token)
        if len(tokens) == 1:
            env.a.current = unready_snapshot(original, reason)
        return frozen

    def become_ready(delay):
        """
        确认清理发生于等待前，且不清除其他请求的 token。

        :param delay: 宿主装饰器等待秒数
        """
        retry_clock.waits.append(delay)
        assert tokens[0] not in env.plugin._preview_store._items
        assert manual in env.plugin._preview_store._items
        assert not env.a.calls
        env.a.current = replace(original, state="downloading")

    monkeypatch.setattr(env.plugin, "_freeze_preview", freeze_then_change)
    retry_clock.sleep = become_ready
    env.plugin.event_process_main(download_event(env))
    assert retry_clock.waits == [3] and len(tokens) == 2
    assert tokens[0] != tokens[1]
    assert f"operation:{tokens[0]}" not in env.store
    assert env.store[f"operation:{tokens[1]}"]["status"] == "success"
    assert manual in env.plugin._preview_store._items
    assert not env.plugin._preview_store.discard_unclaimed(tokens[1])
    assert env.plugin._preview_store.lookup(tokens[1])[1].status == "success"
    assert [call[0] for call in env.a.calls] == ["save_path"]


@pytest.mark.parametrize(
    "change",
    [
        "name",
        "path",
        "size",
        "file_name",
        "file_size",
        "file_index",
        "selected",
        "auto_tmm",
        "config",
        "database",
        "excluded_tag",
        "history",
    ],
)
def test_busy_preflight_cannot_hide_real_conflict(
    environment, retry_clock, monkeypatch, change
):
    """
    忙碌同时发生真实冲突时立即拒绝，不能把任意 409 解释为暂态。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param monkeypatch: 冻结后冲突注入
    :param change: 不能被忙碌掩盖的校验变化
    """
    env = environment
    env.plugin.load_config({"event_enabled": True, "exclude_tags": "protected"})
    original = env.a.current
    freeze = env.plugin._freeze_preview

    def freeze_then_conflict(preview, *args, **kwargs):
        """
        真实冻结后注入一项冲突，并让状态同时处于校验中。

        :param preview: 真实计划
        :param args: 原冻结位置参数
        :param kwargs: 原冻结关键字参数
        :return: 冻结预览
        """
        frozen = freeze(preview, *args, **kwargs)
        env.a.current = replace(original, moving=True, state="checkingDL")
        if change == "config":
            env.services["A"].config["name"] = "替换连接"
        elif change == "database":
            env.histories.append(
                SimpleNamespace(
                    id=1, downloader="A", download_hash=HASH, path="/changed"
                )
            )
        elif change == "history":
            env.store[HASH] = asdict(original)
            env.store["processed"] = {HASH: "A"}
        else:
            values = {
                "name": {"name": "changed"},
                "path": {"save_path": "/changed"},
                "size": {"total_size": 20},
                "file_name": {
                    "files": (replace(original.files[0], name="changed.mkv"),)
                },
                "file_size": {"files": (replace(original.files[0], size=20),)},
                "file_index": {"files": (replace(original.files[0], index=7),)},
                "selected": {"files": (replace(original.files[0], selected=False),)},
                "auto_tmm": {"auto_tmm": True},
                "excluded_tag": {"tags": ("protected",)},
            }
            env.a.current = replace(env.a.current, **values[change])
        return frozen

    monkeypatch.setattr(env.plugin, "_freeze_preview", freeze_then_conflict)
    env.plugin.event_process_main(download_event(env))
    assert not retry_clock.waits and not env.a.calls
    assert not env.plugin._preview_store._items and not env.plugin._event_tasks
    assert not any(key.startswith("operation:") for key in env.store)


@pytest.mark.parametrize("change", ["state", "tags", "category", "priority", "order"])
def test_harmless_preflight_changes_do_not_need_event_retry(
    environment, retry_clock, monkeypatch, change
):
    """
    事件预览后发生普通状态或附属字段变化，应直接执行而不是走延迟重试。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param monkeypatch: 预览后附属字段变化注入
    :param change: 不影响稳定布局的字段
    """
    env = environment
    env.plugin.load_config({"event_enabled": True, "exclude_tags": "protected"})
    env.a.current = replace(
        env.a.current,
        total_size=20,
        state="queuedDL",
        files=(
            env.a.current.files[0],
            replace(env.a.current.files[0], index=1, name="other.mkv"),
        ),
    )
    original = env.a.current
    freeze = env.plugin._freeze_preview

    def freeze_then_change(preview, *args, **kwargs):
        """
        冻结真实计划后只改附属状态，不改文件选择与布局。

        :param preview: 就绪计划
        :param args: 原冻结位置参数
        :param kwargs: 原冻结关键字参数
        :return: 真实冻结预览
        """
        frozen = freeze(preview, *args, **kwargs)
        values = {
            "state": {"state": "downloading"},
            "tags": {"tags": ("site", "safe")},
            "category": {"category": "other"},
            "priority": {
                "files": tuple(replace(file, priority=7) for file in original.files)
            },
            "order": {"files": tuple(reversed(original.files))},
        }
        env.a.current = replace(original, **values[change])
        return frozen

    monkeypatch.setattr(env.plugin, "_freeze_preview", freeze_then_change)
    env.plugin.event_process_main(download_event(env))
    assert not retry_clock.waits
    assert [call[0] for call in env.a.calls] == ["save_path"]
    assert len(env.store["history_v2"]) == 1


@pytest.mark.parametrize("excluded", ["tag", "directory", "history"])
def test_initial_busy_exclusion_is_not_retried(environment, retry_clock, excluded):
    """
    初始详情已被排除或已有记录时，忙碌也不能触发延迟重试。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param excluded: 排除或已处理条件
    """
    env = environment
    config = {"event_enabled": True}
    if excluded == "tag":
        config["exclude_tags"] = "protected"
        env.a.current = replace(env.a.current, tags=("protected",))
    elif excluded == "directory":
        config["exclude_dirs"] = "/downloads"
    else:
        env.store[HASH] = asdict(env.original)
        env.store["processed"] = {HASH: "A"}
    env.plugin.load_config(config)
    env.a.current = replace(env.a.current, moving=True, state="checkingDL")
    env.plugin.event_process_main(download_event(env))
    assert not retry_clock.waits and not env.a.calls
    assert not env.plugin._event_tasks


@pytest.mark.parametrize(
    "change", ["config", "database", "history", "disable", "stop", "reload"]
)
def test_waiting_task_rechecks_ownership_and_facts(environment, retry_clock, change):
    """
    等待期间变更配置/记录或停止重载，下一次尝试在查询下载器前终止。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param change: 等待期间发生的终止条件
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    original = env.a.current
    env.a.current = unready_snapshot(original, "metadata")

    def invalidate(delay):
        """
        在一次等待中恢复详情并注入终止条件。

        :param delay: 宿主要求的等待秒数
        """
        retry_clock.waits.append(delay)
        env.a.current = original
        if change == "config":
            env.services["A"].config["name"] = "替换连接"
        elif change == "database":
            env.histories.append(
                SimpleNamespace(
                    id=1, downloader="A", download_hash=HASH, path="/changed"
                )
            )
        elif change == "history":
            env.store[HASH] = asdict(original)
            env.store["processed"] = {HASH: "A"}
        elif change == "disable":
            env.plugin.load_config({"event_enabled": False})
        elif change == "stop":
            env.plugin.stop_service()
        else:
            env.plugin.init_plugin({"event_enabled": True})

    retry_clock.sleep = invalidate
    env.plugin.event_process_main(download_event(env))
    assert retry_clock.waits == [3] and env.a.detail_reads == 1
    assert not env.a.calls and not env.plugin._event_tasks
    if change in {"disable", "stop", "reload"}:
        assert not env.store.get("pending_v2")


def test_old_task_cannot_remove_new_generation_identity(environment, retry_clock):
    """
    旧事件从等待返回后，不能清除同 Hash 新代次注册的活跃任务。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    env.a.current = unready_snapshot(env.a.current, "metadata")
    key = identity_key("A", HASH)
    replacements = []

    def replace_owner(delay):
        """
        模拟停止与新实例代次在同一复合身份上的注册。

        :param delay: 宿主装饰器等待秒数
        """
        retry_clock.waits.append(delay)
        old = env.plugin._event_tasks[key]
        env.plugin.stop_service()
        env.plugin.load_config({"event_enabled": True})
        task = replace(old, generation=env.plugin._event_generation)
        assert isinstance(task, _EventTask)
        replacements.append(task)
        env.plugin._event_tasks[key] = task

    retry_clock.sleep = replace_owner
    env.plugin.event_process_main(download_event(env))
    assert env.plugin._event_tasks[key] is replacements[0]
    assert retry_clock.waits == [3] and env.a.detail_reads == 1
    assert not env.store.get("pending_v2") and not env.a.calls
    env.plugin.stop_service()


def test_final_old_generation_failure_cannot_write_pending(
    environment, retry_clock, monkeypatch
):
    """
    最后一次暂态异常传播前实例已停止，也不得把耗尽原因写回新状态。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param monkeypatch: 最后一次尝试失效注入
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    env.a.current = unready_snapshot(env.a.current, "metadata")
    process = env.plugin._auto_process
    calls = []

    def stop_on_last_failure(*args, **kwargs):
        """
        在最后一次暂态失败已经发生、外层尚未记录时停止实例。

        :param args: 自动处理位置参数
        :param kwargs: 自动处理关键字参数
        :return: 正常自动结果，本例始终产生暂态异常
        """
        calls.append(True)
        try:
            return process(*args, **kwargs)
        except _TorrentNotReady:
            if len(calls) == 3:
                env.plugin.stop_service()
            raise

    monkeypatch.setattr(env.plugin, "_auto_process", stop_on_last_failure)
    env.plugin.event_process_main(download_event(env))
    assert len(calls) == 3 and retry_clock.waits == [3, 6]
    assert not env.store.get("pending_v2") and not env.a.calls


def test_duplicate_event_is_merged_without_resetting_attempts(environment, retry_clock):
    """
    同身份的重复事件包括大写 Hash，在等待中合并且不重置重试预算。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    original = env.a.current
    env.a.current = unready_snapshot(original, "metadata")
    event = download_event(env)

    def send_duplicate(delay):
        """
        重发同身份事件，验证未增加下载器查询，再恢复原任务。

        :param delay: 宿主装饰器等待秒数
        """
        retry_clock.waits.append(delay)
        duplicate = download_event(env)
        duplicate.event_data["hash"] = HASH.upper()
        env.plugin.event_process_main(duplicate)
        assert env.a.detail_reads == 1
        env.a.current = original

    retry_clock.sleep = send_duplicate
    env.plugin.event_process_main(event)
    assert retry_clock.waits == [3]
    assert [call[0] for call in env.a.calls] == ["save_path"]
    assert len(env.store["history_v2"]) == 1 and not env.plugin._event_tasks


def test_same_hash_on_other_downloader_is_independent(environment, retry_clock):
    """
    等待 A 的同 Hash 事件不能误合并或影响 B 下载器。

    :param environment: 双下载器内存环境
    :param retry_clock: 宿主重试时钟
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    original = env.a.current
    env.a.current = unready_snapshot(original, "moving")

    def process_other(delay):
        """
        在 A 锁外等待时完成 B，保留 A 的活跃身份。

        :param delay: 宿主装饰器等待秒数
        """
        retry_clock.waits.append(delay)
        env.plugin.event_process_main(download_event(env, "B"))
        assert identity_key("A", HASH) in env.plugin._event_tasks
        env.a.current = original

    retry_clock.sleep = process_other
    env.plugin.event_process_main(download_event(env))
    assert retry_clock.waits == [3]
    assert [call[0] for call in env.a.calls] == ["save_path"]
    assert [call[0] for call in env.b.calls] == ["save_path"]
    assert len(env.store["history_v2"]) == 2


def test_retry_wait_releases_plugin_lock(environment, retry_clock):
    """
    用另一线程实际取得插件锁，证明宿主 sleep 不在任一重入锁层内。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    original = env.a.current
    env.a.current = unready_snapshot(original, "moving")
    acquired = []

    def acquire_from_other_thread():
        """
        有界取得并释放插件锁，避免失败测试永久等待。
        """
        success = env.plugin._lock.acquire(timeout=0.5)
        acquired.append(success)
        if success:
            env.plugin._lock.release()

    def check_lock(delay):
        """
        等待时启动锁验证线程并恢复种子就绪。

        :param delay: 宿主装饰器等待秒数
        """
        retry_clock.waits.append(delay)
        thread = Thread(target=acquire_from_other_thread)
        thread.start()
        thread.join(timeout=1)
        assert not thread.is_alive()
        env.a.current = original

    retry_clock.sleep = check_lock
    env.plugin.event_process_main(download_event(env))
    assert acquired == [True] and retry_clock.waits == [3]
    assert [call[0] for call in env.a.calls] == ["save_path"]


@pytest.mark.parametrize(
    "failure", ["missing", "unavailable", "recognition", "template", "http_conflict"]
)
def test_other_failures_do_not_trigger_retry(
    environment, retry_clock, monkeypatch, failure
):
    """
    缺失、不可用、识别/模板和普通 HTTP 冲突不是就绪白名单。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param monkeypatch: 明确失败边界注入
    :param failure: 非暂态失败类型
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    event = download_event(env)
    if failure == "missing":
        env.a.current = None
    elif failure == "unavailable":
        from app.plugins import torrentformatter

        monkeypatch.setattr(
            torrentformatter,
            "resolve_downloader",
            Mock(side_effect=DownloaderUnavailable("下载器不可用")),
        )
    elif failure == "recognition":
        event.event_data["context"] = None
        env.plugin.chain.recognize_media.side_effect = RuntimeError("识别失败")
    elif failure == "template":
        env.plugin.load_config({"event_enabled": True, "format_save_path": "{{ broken"})
    else:
        monkeypatch.setattr(
            env.plugin,
            "_auto_process",
            Mock(side_effect=HTTPException(409, "真实冲突")),
        )
    env.plugin.event_process_main(event)
    assert not retry_clock.waits and not env.a.calls
    assert not env.store.get("history_v2") and not env.plugin._event_tasks


@pytest.mark.parametrize(
    "outcome",
    ["verifying", "partial", "write_error", "typed_after_claim", "typed_after_rpc"],
)
def test_started_operation_is_never_replayed(
    environment, retry_clock, monkeypatch, outcome
):
    """
    进入执行器后，即便异常恰好与暂态同类型，也不能重放操作或删除已领取 token。

    :param environment: 内存插件环境
    :param retry_clock: 宿主重试时钟
    :param monkeypatch: 执行与持久化边界替身
    :param outcome: 未确认、部分成功或执行阶段异常
    """
    env = environment
    env.plugin.load_config({"event_enabled": True})
    persist = env.plugin._persist_execution
    if outcome == "verifying":
        env.a.unconfirmed_kind = "save_path"
    elif outcome == "partial":
        monkeypatch.setattr(
            env.plugin, "_sync_database", Mock(side_effect=RuntimeError("数据库失败"))
        )
    else:

        def fail_persist(record):
            """
            保留真实初始备份，只在指定的执行阶段注入异常。

            :param record: 执行器记录
            """
            if outcome == "typed_after_claim" or record.get("actual"):
                if outcome.startswith("typed_"):
                    raise _TorrentNotReady(
                        "A", HASH, TorrentReadiness("metadata", "执行阶段异常")
                    )
                raise OSError("执行后保存失败")
            persist(record)

        monkeypatch.setattr(env.plugin, "_persist_execution", fail_persist)
    env.plugin.event_process_main(download_event(env))
    assert not retry_clock.waits and not env.plugin._event_tasks
    assert len(env.plugin._preview_store._items) == 1
    token, ticket = next(iter(env.plugin._preview_store._items.items()))
    assert ticket.claimed and not env.plugin._preview_store.discard_unclaimed(token)
    if outcome == "typed_after_claim":
        assert not env.a.calls and not env.store.get("history_v2")
    else:
        assert [call[0] for call in env.a.calls] == ["save_path"]
        assert (
            env.plugin._find_record("A", HASH)[1]["before"]["save_path"] == "/downloads"
        )
    if outcome in {"verifying", "partial"}:
        assert ticket.result.status == outcome
