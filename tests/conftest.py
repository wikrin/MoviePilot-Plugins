"""在 pytest 导入插件级 conftest 和测试模块之前准备 V3 宿主。"""

from ._bootstrap import ROOT, block_real_network, prepare_v3_backend  # noqa: F401

prepare_v3_backend(ROOT)


def pytest_addoption(parser):
    parser.addoption("--federation", action="store_true", help="使用 Chromium 验证插件已发布的联邦组件")


def pytest_sessionfinish(session, exitstatus):
    """关闭宿主后台资源，数据库和临时配置目录由共享 bootstrap 回收。"""
    from app.application.messaging.message import stop_message
    from app.runtime.log import shutdown_log_writer

    messages_stopped = stop_message()
    logs_stopped = shutdown_log_writer()
    if not (messages_stopped and logs_stopped):
        session.exitstatus = exitstatus or 1
