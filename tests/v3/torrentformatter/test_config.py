"""
完整 Pydantic 插件配置的兼容、校验、不可变性与读取回归。
"""

import pytest
from app.plugins.torrentformatter import TorrentFormatter, _EventTask
from app.plugins.torrentformatter.models import (
    FormatterRules,
    RuleOverrides,
    TorrentFormatterConfig,
)
from pydantic import ValidationError

CONFIG_FIELDS = {
    "cron",
    "cron_enabled",
    "event_enabled",
    "downloader",
    "exclude_tags",
    "exclude_dirs",
    "rename_torrent",
    "rename_file",
    "format_save_path",
    "format_torrent_name",
    "format_movie_path",
    "format_tv_path",
}


def test_saved_config_keeps_flat_naming_rules_on_round_trip():
    """扁平配置经 JSON 保存再载入后，保留开关、下载器和显式清空的模板。"""
    saved = {"downloader": ["A"], "rename_file": True, "format_save_path": ""}
    encoded = TorrentFormatterConfig.model_validate(saved).model_dump(mode="json")
    assert all(encoded[key] == value for key, value in saved.items())
    loaded = TorrentFormatterConfig.model_validate(encoded)
    assert loaded.naming_rules().rename_file and loaded.naming_rules().format_save_path == ""


def test_complete_config_loads_into_single_instance_model(environment):
    """
    已保存的调度、排除及命名设置均生效。
    """
    plugin = environment.plugin
    plugin.load_config(
        {
            "cron": "15 9 * * *",
            "cron_enabled": True,
            "event_enabled": True,
            "downloader": ["A", "B"],
            "exclude_dirs": "/protected",
            "exclude_tags": "manual",
            "rename_torrent": True,
            "rename_file": True,
            "format_save_path": "",
            "format_torrent_name": "{{title}}",
            "format_movie_path": "{{title}}{{fileExt}}",
            "format_tv_path": "{{title}}-{{episode}}{{fileExt}}",
        }
    )
    assert isinstance(plugin.config, TorrentFormatterConfig)
    assert plugin.config.downloader == ("A", "B")
    assert plugin.get_state()
    service = plugin.get_service()[0]
    assert str(service["trigger"].fields[5]) == "9"
    assert str(service["trigger"].fields[6]) == "15"
    rules = plugin.get_rules()
    assert rules.exclude_dirs == "/protected" and rules.exclude_tags == "manual"
    assert rules.effective.rename_file and rules.effective.format_save_path == ""


def test_null_clear_and_false_strings_are_correctly_normalized():
    """
    null 清空兼容保留，False 字符串不能被 bool(string) 误判为开启。
    """
    config = TorrentFormatterConfig.model_validate({key: None for key in CONFIG_FIELDS})
    assert (
        config.downloader == ()
        and config.format_save_path == config.format_tv_path == ""
    )
    assert not config.rename_file and not config.event_enabled
    false = TorrentFormatterConfig(
        cron_enabled="false",
        event_enabled="False",
        rename_file="0",
        rename_torrent="off",
    )
    assert not any(
        (
            false.cron_enabled,
            false.event_enabled,
            false.rename_file,
            false.rename_torrent,
        )
    )


def test_downloaders_and_config_instances_have_no_mutable_sharing():
    """
    原列表及序列化副本不影响已生效模型，配置字段也不能直接修改。
    """
    names = ["A"]
    first = TorrentFormatterConfig(downloader=names)
    second = TorrentFormatterConfig()
    names.append("B")
    first.model_dump(mode="json")["downloader"].append("C")
    assert first.downloader == ("A",) and second.downloader == ()
    with pytest.raises(ValidationError):
        first.event_enabled = True


@pytest.mark.parametrize(
    "values",
    [
        {"downloader": "A"},
        {"downloader": [None]},
        {"exclude_dirs": ["/path"]},
        {"rename_file": "not-a-bool"},
        {"format_movie_path": ["template"]},
        {"cron_enabled": True, "cron": "invalid"},
    ],
)
def test_bad_configuration_does_not_partially_replace_existing_state(
    environment, values
):
    """
    在替换前完整校验，非法输入不留下部分更新的配置。

    :param environment: 测试环境
    :param values: 非法配置
    """
    plugin = environment.plugin
    plugin.load_config({"event_enabled": True, "exclude_dirs": "/keep"})
    before = plugin.config
    with pytest.raises(ValidationError):
        plugin.load_config(values)
    assert plugin.config is before and plugin.config.exclude_dirs == "/keep"


def test_unknown_host_fields_are_ignored_without_mutating_input():
    """
    兼容宿主附加字段，不改动保存字典，模型仅保留自身字段。
    """
    saved = {"event_enabled": True, "_plugin_instance": "clone", "unused": {"x": 1}}
    model = TorrentFormatterConfig.model_validate(saved)
    assert model.event_enabled
    assert "unused" not in model.model_dump() and saved["unused"] == {"x": 1}


def test_disabled_schedule_keeps_expression_and_partial_config_resets_defaults(
    environment,
):
    """
    未开启的表达式不妨碍手动使用，重新加载部分配置不继承旧实例值。
    """
    plugin = environment.plugin
    plugin.load_config(
        {"cron": "unfinished", "cron_enabled": False, "event_enabled": True}
    )
    assert plugin.get_service() == [] and plugin.config.cron == "unfinished"
    plugin.load_config({})
    assert not plugin.get_state() and plugin.config.naming_rules() == FormatterRules()


def test_request_rule_overrides_never_replace_full_plugin_config(environment):
    """
    单次覆盖只投影到命名模型，调度、排除及下载器仍保持全局值。
    """
    plugin = environment.plugin
    plugin.load_config(
        {
            "event_enabled": True,
            "downloader": ["A"],
            "exclude_tags": "keep",
            "rename_file": True,
        }
    )
    before = plugin.config
    temporary = RuleOverrides(rename_file=False, format_save_path="").apply(
        plugin.effective_rules()
    )
    assert not temporary.rename_file and temporary.format_save_path == ""
    assert plugin.config is before and plugin.config.rename_file
    assert plugin.config.exclude_tags == "keep" and plugin.config.downloader == ("A",)


def test_invalid_reload_keeps_current_preview_cache(environment):
    """
    错误配置在停止服务前被拒绝，不清理仍可用的预览。
    """
    plugin = environment.plugin
    response = environment.client.post(
        "/preview", json={"downloader": "A", "torrent_hash": "a" * 40}
    ).json()
    token = response["preview_token"]
    before = plugin.config
    generation = plugin._event_generation
    with pytest.raises(ValidationError):
        plugin.init_plugin({"cron_enabled": True, "cron": "bad"})
    assert plugin.config is before and plugin._event_generation == generation
    assert not plugin._events_stopped
    result = environment.client.post("/process", json={"preview_token": token})
    assert result.json()["status"] == "success"


def test_event_lifecycle_is_instance_local(environment):
    """
    停止只令当前实例事件代次与身份失效，不污染另一实例或已保存配置。

    :param environment: 已初始化的内存插件环境
    """
    plugin = environment.plugin
    plugin.load_config({"event_enabled": True})
    other = object.__new__(TorrentFormatter)
    other.init_plugin({"event_enabled": True})
    generation = plugin._event_generation
    other_generation = other._event_generation
    key = "A:" + "a" * 40
    task = _EventTask("A", "a" * 40, generation, "config", {})
    other_task = _EventTask("A", "a" * 40, other_generation, "config", {})
    plugin._event_tasks[key] = task
    other._event_tasks[key] = other_task
    plugin.stop_service()
    assert plugin._event_generation == generation + 1
    assert plugin._events_stopped and not plugin._event_tasks
    assert plugin.config.event_enabled
    assert other._event_generation == other_generation and not other._events_stopped
    assert other._event_tasks[key] is other_task
    other.stop_service()
