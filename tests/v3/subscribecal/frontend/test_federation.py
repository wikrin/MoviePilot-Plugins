"""生产联邦入口公开的配置、仪表盘和日程页面在浏览器宿主中工作。"""

from datetime import datetime, timedelta, timezone
from pathlib import Path

pytest_plugins = ("tests.v3.federation",)


def _assert_published_style(page, component):
    """校验宿主加载了本次发布的组件样式，且浏览器已解析出 CSS 规则。"""
    root = Path(__file__).resolve().parents[4]
    assets = root / "plugins.v3/subscribecal/dist/assets"
    styles = list(assets.glob(f"{component}-*.css"))
    assert len(styles) == 1, styles
    page.wait_for_function(
        """path => Array.from(document.querySelectorAll('link[rel="stylesheet"]')).some(
          link => link.href === new URL(path, location.origin).href && link.sheet?.cssRules.length > 0
        )""",
        arg="/" + styles[0].relative_to(root).as_posix(),
    )


def test_published_remote_exposes_and_styles_all_host_components(federation_host):
    result = federation_host.exposed("subscribecal", ["Config", "Dashboard", "AppPage"])
    assert result["names"] == {"Config": "Config", "Dashboard": "Dashboard", "AppPage": "AppPage"}
    assert all(value == "function" for value in result["setups"].values())
    assert result["moduleCount"] == 3
    for component in ("Config", "Dashboard", "AppPage"):
        _assert_published_style(federation_host.page, component)


def _today_event():
    now = datetime.now().astimezone()
    local_start = now.replace(hour=13, minute=0, second=0, microsecond=0)
    start = local_start.astimezone(timezone.utc)
    end = start + timedelta(minutes=45)
    stamp = lambda value: value.strftime("%Y%m%dT%H%M%SZ")
    return {
        "id": 7,
        "uid": "calendar-test-event",
        "summary": "[3/8] 原日历标题",
        "title": "浏览器验收剧集",
        "original_title": "Browser fixture",
        "type": "电视剧",
        "season": 2,
        "episode": 3,
        "dtstart": stamp(start),
        "dtend": stamp(end),
        "poster": "",
        "genres": ["动画"],
        "library_state": "unknown",
    }

def test_remote_dashboard_and_app_page_render_the_host_schedule_and_filters(federation_host):
    federation_host.exposed("subscribecal", ["Config", "Dashboard", "AppPage"])
    event = _today_event()
    dashboard = federation_host.install_vue_and_stubs(
        "Dashboard", {"pluginId": "Calendar/one", "allowRefresh": True}, [event]
    )
    assert dashboard["name"] == "Dashboard"
    page = federation_host.page
    page.wait_for_function("document.querySelector('.dashboard-event h3')?.textContent === '浏览器验收剧集'")
    assert "1 部 · 1 个事件" in page.locator(".dashboard-summary").inner_text()
    page.locator(".dashboard-header a").click()
    assert page.evaluate("location.hash") == "#/plugin-app/Calendar%2Fone/main"
    page.evaluate("window.__federationTest.app.unmount(); document.querySelector('#app').replaceChildren()")

    # Use the already-initialized remote; each browser share scope is initialized once.
    app = federation_host.install_vue_and_stubs(
        "AppPage", {"pluginId": "Calendar/one", "allowRefresh": True}, [event]
    )
    assert app == {"name": "AppPage", "setup": "function"}
    page.wait_for_function("document.querySelector('.schedule-card .title')?.textContent === '浏览器验收剧集'")
    calls_before_filter = page.evaluate("window.__federationTest.calls.length")
    page.get_by_role("searchbox", name="搜索我的剧集").fill("不匹配")
    assert "没有符合条件的剧集" in page.locator(".empty-state").inner_text()
    page.get_by_role("button", name="清除筛选").click()
    assert page.locator(".schedule-card .title").inner_text() == "浏览器验收剧集"
    assert page.evaluate("window.__federationTest.calls.length") == calls_before_filter
    _assert_published_style(page, "AppPage")
