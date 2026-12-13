"""隔离宿主服务，保留插件自身的配置、缓存与事件序列化。"""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import pytz
from app.api.dependencies.auth import get_current_active_user_async
from app.db.models.subscribe import Subscribe
from app.plugins import subscribecal as calendar
from app.schemas.types import MediaSource, MediaType
from app.sdk.plugin.base import _PluginBase
from fastapi import FastAPI
from fastapi.testclient import TestClient


class MemoryCalendarCache:
    """测试作用域内的媒体元数据缓存，不共享宿主进程的区域缓存。"""

    def __init__(self):
        self.values = {}

    def exists(self, *, key, **_kwargs):
        return key in self.values

    def get(self, *, key, **_kwargs):
        return deepcopy(self.values.get(key))

    def set(self, *, key, value, **_kwargs):
        self.values[key] = deepcopy(value)


@pytest.fixture
def subscription():
    return Subscribe(
        id=7, name="示例剧集", year="2026", type=MediaType.TV.value,
        media_source=MediaSource.TMDB.value, media_id="42", season=2,
        total_episode=4, start_episode=0, date="2026-07-01 00:00:00", vote=8.0,
    )


@pytest.fixture
def subscriptions(monkeypatch, subscription):
    items = [subscription]
    repository = Mock()
    repository.list.return_value = items
    repository.get.side_effect = lambda key: next((s for s in items if s.id == key), None)
    monkeypatch.setattr(calendar, "SubscribeOper", lambda: repository)
    return items


@pytest.fixture
def plugin(monkeypatch, subscriptions):
    # 保留子类构造的代际锁、去重表和缓存，隔离宿主链及持久化边界。
    monkeypatch.setattr(_PluginBase, "__init__", lambda self: None)
    monkeypatch.setattr(calendar, "TZ", pytz.timezone("Asia/Shanghai"))
    result_cache = MemoryCalendarCache()
    monkeypatch.setattr(calendar, "result_cache", result_cache)
    monkeypatch.setattr(calendar, "settings", SimpleNamespace(
        LOCAL_EXISTS_SEARCH=False, APP_DOMAIN="", API_V1_STR="/api/v1",
        API_TOKEN="", GITHUB_TOKEN="", PROXY=None, TZ="Asia/Shanghai",
    ))
    instance = calendar.SubscribeCal()
    store = {}
    instance.get_data = lambda key: deepcopy(store.get(key))
    instance.save_data = lambda key, value: store.__setitem__(key, deepcopy(value))
    instance.del_data = lambda key: store.pop(key, None)
    instance.update_config = Mock()
    instance.chain = Mock(spec=["tmdb_info", "media_exists", "media_files"])
    instance.chain.tmdb_info.return_value = None
    instance.chain.media_exists.return_value = None
    instance.chain.media_files.return_value = []
    yield instance
    instance.stop_service()


@pytest.fixture
def client(plugin):
    app = FastAPI()
    app.dependency_overrides[get_current_active_user_async] = lambda: SimpleNamespace(is_superuser=True)
    for route in plugin.get_api():
        route.pop("auth")  # 由宿主消费，FastAPI 只接收其余参数。
        app.add_api_route(**route)
    with TestClient(app) as http:
        yield http


@pytest.fixture
def servers(monkeypatch):
    """按服务器名逐个控制服务类型、在线状态和查询结果。"""
    configs = {}
    services = {}
    helper = SimpleNamespace(get_configs=lambda: configs, get_services=lambda: services)
    monkeypatch.setattr(calendar, "MediaServerHelper", lambda: helper)

    def add(name, kind="emby", *, online=True):
        configs[name] = SimpleNamespace(type=kind)
        if online:
            services[name] = object()

    return add
