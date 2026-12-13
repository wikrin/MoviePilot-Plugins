"""种子格式化测试所需的下载器、媒体识别和存储环境。"""

import time
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from jinja2 import Template
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.dependencies.auth import get_current_active_superuser
from app.application import recognition
from app.db.adapters.transaction import TransactionalWriteRunner
from app.db.models.downloadhistory import DownloadFiles, DownloadHistory
from app.db.models.plugindata import PluginData
from app.db.oper.downloadhistory import DownloadHistoryOper
from app.db.oper.plugindata import PluginDataOper
from app.db.session import async_session_scope
from app.db.uow import transaction_runner_scope
from app.plugins import torrentformatter
from app.plugins.torrentformatter import TorrentFormatter, execution
from app.plugins.torrentformatter.downloaders import Downloader, DownloaderUnavailable
from app.plugins.torrentformatter.history import HistorySummaryCache
from app.plugins.torrentformatter.models import (
    DownloaderCapabilities,
    TorrentFile,
    TorrentInfo,
)
from app.schemas.types import MediaSource, MediaType
from app.sdk.media import MediaInfo

HASH = "a" * 40


@pytest.fixture
def persisted(environment):
    """用独立内存库验证宿主的真实提交、回滚与跨请求持久化。"""
    engine = create_engine(
        "sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    try:
        for model in (PluginData, DownloadHistory, DownloadFiles):
            model.__table__.create(engine)
        runner = TransactionalWriteRunner(
            sync_session=sessionmaker(bind=engine), async_session=async_session_scope
        )
        with transaction_runner_scope(sync=runner.sync, async_=runner.async_):
            environment.plugin.plugindata = PluginDataOper()
            environment.plugin.downloadhis = DownloadHistoryOper()
            yield environment
    finally:
        engine.dispose()


class FakeDownloader(Downloader):
    """
    仅修改不可变内存快照的下载器。

    :cvar capabilities: qBittorrent 能力集合
    """

    capabilities = DownloaderCapabilities(
        kind="qbittorrent", rename_torrent=True, file_move=True, auto_tmm=True
    )

    def __init__(self, snapshot: TorrentInfo):
        """
        保存内存种子与可控失败边界。

        :param snapshot: 初始状态
        """
        self.current = snapshot
        self.calls = []
        self.fail_kind = None
        self.unconfirmed_kind = None
        self.summary_reads = 0
        self.detail_reads = 0
        self.references = {}
        self.summary_error = None

    def _call(self, kind, torrent_hash, *values):
        """
        记录调用，可模拟明确异常或未确认的提交。

        :param kind: 调用类型
        :param torrent_hash: 精确 Hash
        :param values: 调用参数
        :return: 是否立即更新内存布局
        """
        assert torrent_hash == self.current.hash
        self.calls.append((kind, torrent_hash, *values))
        if kind == self.fail_kind:
            raise RuntimeError("模拟下载器调用失败")
        return kind != self.unconfirmed_kind

    def set_auto_tmm(self, torrent_hash, enable):
        """
        更新自动管理状态。

        :param torrent_hash: Hash
        :param enable: 目标值
        """
        if self._call("auto_tmm", torrent_hash, enable):
            self.current = replace(self.current, auto_tmm=enable)

    def set_torrent_save_path(self, torrent_hash, location, move=True):
        """
        更新保存位置，或模拟尚未确认。

        :param torrent_hash: Hash
        :param location: 新位置
        :param move: 统一签名
        """
        if self._call("save_path", torrent_hash, location):
            self.current = replace(self.current, save_path=location)

    def torrents_rename(self, torrent_hash, old_path, new_torrent_name):
        """
        修改独立名称。

        :param torrent_hash: Hash
        :param old_path: 原名
        :param new_torrent_name: 新名
        """
        if self._call("name", torrent_hash, new_torrent_name):
            self.current = replace(self.current, name=new_torrent_name)

    def rename_file(self, torrent_hash, old_path, new_path):
        """
        精确匹配原文件路径。

        :param torrent_hash: Hash
        :param old_path: 原相对路径
        :param new_path: 新相对路径
        """
        if self._call("file", torrent_hash, old_path, new_path):
            assert any(file.name == old_path for file in self.current.files)
            files = tuple(
                replace(file, name=new_path) if file.name == old_path else file
                for file in self.current.files
            )
            name = (
                new_path
                if self.capabilities.kind == "transmission"
                and len(files) == 1
                and "/" not in new_path
                else self.current.name
            )
            self.current = replace(self.current, files=files, name=name)

    def torrents_info(self, torrent_hash=None, include_files=True):
        """
        提供摘要、详情或可信转种 ID 查找。

        :param torrent_hash: Hash/可信内部 ID
        :param include_files: 是否返回明细
        :return: 内存快照
        """
        if include_files:
            self.detail_reads += 1
        else:
            self.summary_reads += 1
            if self.summary_error:
                raise self.summary_error
        if isinstance(torrent_hash, int):
            item = self.references.get(torrent_hash)
        else:
            item = (
                self.current
                if self.current
                and (torrent_hash is None or torrent_hash == self.current.hash)
                else None
            )
        return [item if include_files else replace(item, files=())] if item else []


@pytest.fixture
def retry_clock(monkeypatch):
    """
    仅替换宿主 retry 的模块时间引用，记录等待且保留其他时间接口。

    :param monkeypatch: 每例恢复模块引用的隔离替换工具
    :return: 含 waits/sleep/time/monotonic 的可控时钟，不修改全局 time 模块
    """
    from app.runtime import execution as runtime_execution

    clock = SimpleNamespace(waits=[], time=time.time, monotonic=time.monotonic)
    clock.sleep = clock.waits.append
    monkeypatch.setattr(runtime_execution, "time", clock)
    return clock


@pytest.fixture
def environment(monkeypatch):
    """
    建立每例独立的服务和路径记录，持久化回调可证明先备份再调用。

    :param monkeypatch: 隔离替换工具
    :return: 插件、内存数据、双下载器和 ASGI 客户端
    """
    plugin = object.__new__(TorrentFormatter)
    plugin.init_plugin({})
    plugin._history_summary_cache = HistorySummaryCache(clock=lambda: 0)
    store, foreign, writes = {}, {}, []
    original = TorrentInfo(
        "Raw.Movie.2024",
        "/downloads",
        10,
        HASH,
        files=(TorrentFile("Root/old.mkv", 10, index=0),),
    )
    a, b = FakeDownloader(original), FakeDownloader(original)
    adapters = {"A": a, "B": b}

    def get_data(plugin_id, key=None):
        """
        返回拷贝，读取不会改变持久化内存。

        :param plugin_id: 数据所属插件
        :param key: 数据键
        :return: 保存的值
        """
        if plugin_id != type(plugin).__name__:
            if key is None:
                return [
                    SimpleNamespace(key=name, value=deepcopy(value))
                    for (owner, name), value in foreign.items()
                    if owner == plugin_id
                ]
            return deepcopy(foreign.get((plugin_id, key)))
        if key is None:
            return [
                SimpleNamespace(key=name, value=deepcopy(value))
                for name, value in store.items()
            ]
        return deepcopy(store.get(key))

    def save_data(plugin_id, key, value):
        """
        记录备份时下载器已经发生的调用。

        :param plugin_id: 数据所属插件
        :param key: 数据键
        :param value: 值
        """
        assert plugin_id == type(plugin).__name__
        writes.append((key, list(a.calls)))
        store[key] = deepcopy(value)

    plugin.plugindata = SimpleNamespace(
        get_data=get_data,
        save=save_data,
        del_data=lambda plugin_id, key: store.pop(key, None),
    )
    plugin.systemconfig = Mock()
    plugin.systemconfig.get.return_value = []
    # 宿主 MetaInfo 在解析文件名时按需读取自定义识别规则。
    monkeypatch.setattr(
        recognition, "get_configured_system_config", lambda: plugin.systemconfig
    )
    histories, files = [], []
    plugin.downloadhis = Mock()

    def query_histories(filters, page):
        rows = [row for row in histories if row.download_hash == filters.download_hash]
        start = (page.page - 1) * page.count
        return rows[start : start + page.count], len(rows)

    plugin.downloadhis.query.side_effect = query_histories
    plugin.downloadhis.get_files_by_hash.side_effect = lambda download_hash: [
        row for row in files if row.download_hash == download_hash
    ]
    plugin.downloadhis.get_by_hash.return_value = None
    plugin.transferhis = Mock()
    plugin.transferhis.get_by_media_identity.return_value = None
    media = MediaInfo(
        media_source=MediaSource.TMDB,
        media_id="42",
        type=MediaType.MOVIE,
        title="Movie",
        year="2024",
    )
    plugin.chain = Mock()
    plugin.chain.recognize_media.return_value = media
    renders = []

    def render(template, meta, mediainfo, file_ext=None):
        """
        使用 Jinja2 真解析验证模板，不调用外部命名插件。

        :param template: 模板
        :param meta: 文件元数据
        :param mediainfo: 已识别媒体
        :param file_ext: 扩展名
        :return: 路径
        """
        renders.append(template)
        season = f"{meta.begin_season:02d}" if meta.begin_season is not None else ""
        episode = f"{meta.begin_episode:02d}" if meta.begin_episode is not None else ""
        return Path(
            Template(template).render(
                title=mediainfo.title,
                year=mediainfo.year,
                fileExt=file_ext or "",
                season=season,
                season_episode=(
                    f"S{season}E{episode}"
                    if episode
                    else f"S{season}"
                    if season
                    else ""
                ),
                episode=episode,
                part="",
                videoFormat="",
            )
        )

    def resolve(name):
        if name not in adapters:
            raise DownloaderUnavailable(f"下载器 {name} 不可用")
        return adapters[name]

    plugin.format_path = render
    monkeypatch.setattr(torrentformatter, "resolve_downloader", resolve)
    services = {name: SimpleNamespace(config={"name": name}) for name in adapters}
    helper = SimpleNamespace(get_service=lambda name: services.get(name))
    monkeypatch.setattr(torrentformatter, "DownloaderHelper", lambda: helper)

    monkeypatch.setattr(execution, "time", SimpleNamespace(sleep=lambda _: None))
    app = FastAPI()
    app.dependency_overrides[get_current_active_superuser] = lambda: SimpleNamespace(
        is_superuser=True
    )
    for route in plugin.get_api():
        config = dict(route)
        config.pop("auth")
        app.add_api_route(**config)
    with TestClient(app) as client:
        yield SimpleNamespace(
            plugin=plugin,
            store=store,
            foreign=foreign,
            writes=writes,
            a=a,
            b=b,
            adapters=adapters,
            services=services,
            original=original,
            media=media,
            renders=renders,
            histories=histories,
            files=files,
            client=client,
        )
