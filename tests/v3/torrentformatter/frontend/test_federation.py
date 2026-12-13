"""生产联邦入口的配置和单种子工作台在浏览器宿主中运行。"""

pytest_plugins = ("tests.v3.federation",)

def test_published_remote_exposes_and_styles_config_and_page(torrent_federation_host):
    result = torrent_federation_host.exposed("torrentformatter", ["Config", "Page"])
    assert result["names"] == {"Config": "Config", "Page": "Page"}
    assert result["setups"] == {"Config": "function", "Page": "function"}
    assert result["moduleCount"] == 2
    assert any("Page-Bymhez4k.css" in path for path in result["styles"])

def test_federated_workbench_saves_only_the_selected_plugin_instance(torrent_federation_host):
    torrent_federation_host.exposed("torrentformatter", ["Config", "Page"])
    mounted = torrent_federation_host.install_vue_and_stubs(
        "Page", {"pluginId": "Copy/1", "startSection": "automation"}
    )
    assert mounted == {"name": "Page", "setup": "function"}
    page = torrent_federation_host.page
    page.wait_for_function("document.querySelector('.tf-heading h2')?.textContent === '选择插件的工作方式'")
    assert "演示下载器" in page.locator("#app").inner_text()
    assert page.locator(".tf-torrent-list").count() == 0
    assert page.evaluate("window.__federationTest.calls.some(([method,path]) => method === 'get' && path === 'plugin/Copy%2F1')")

    page.get_by_role("checkbox", name="启用下载事件自动处理").check()
    page.get_by_role("button", name="保存全局配置").click()
    page.wait_for_function("window.__federationTest.saved.length === 1")
    saved = page.evaluate("window.__federationTest.saved[0]")
    assert saved[0] == "plugin/Copy%2F1"
    assert saved[1]["event_enabled"] is True
    assert saved[1]["cron_enabled"] is False
    page.evaluate("window.__federationTest.app.unmount()")
