import assert from 'node:assert/strict'
import test from 'node:test'
import { createTorrentFormatterApi } from '../../../../frontend.v3/torrentformatter/src/api/torrentformatter.js'
import { createMockApi } from '../../../../frontend.v3/torrentformatter/src/dev/mockApi.js'

// 演示接口只在请求入口模拟网络延迟，用测试时钟推进，不等待真实时间。
function demo(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const memory = createMockApi()
  const api = createTorrentFormatterApi(memory)
  function respond(promise) {
    t.mock.timers.runAll()
    return promise
  }
  return { memory, api, respond }
}

test('离线与已不存在的历史状态可区分，筛选转种记录并删除备份不会影响目标下载任务', async t => {
  const { memory, api, respond } = demo(t)
  memory.setScenario('offline')
  const offline = (await respond(api.history())).items[0]
  assert.equal(offline.presence.state, 'unavailable')
  assert.equal(offline.restorable, false)
  memory.setScenario('history-missing')
  const missing = (await respond(api.history())).items[0]
  assert.equal(missing.presence.state, 'missing')
  assert.equal(missing.presence.can_delete, true)
  memory.setScenario('history-transferred')
  assert.equal((await respond(api.history(1, 20, { presence_filter: 'missing' }))).total, 0)
  const { items: [item] } = await respond(api.history(1, 20, {
    query: 'Transmission', presence_filter: 'transferred', result_filter: 'legacy',
  }))
  assert.equal(item.id, missing.id)
  assert.notEqual(item.downloader, item.presence.target_downloader)
  const target = { downloader: item.presence.target_downloader, torrent_hash: item.torrent_hash }
  const before = await respond(api.detail(target))
  const receipt = await respond(api.deleteHistory(item))
  assert.equal(receipt.results[0].status, 'deleted')
  assert.deepEqual((await respond(api.detail(target))).torrent, before.torrent)
  assert.equal((await respond(api.history())).total, 0)
})

for (const [scenario, status] of [['normal', 'success'], ['partial', 'partial']]) {
  test(`演示环境${status === 'success' ? '完成处理' : '部分失败'}后可恢复原布局，临时规则不改写全局配置`, async t => {
    const { memory, api, respond } = demo(t)
    memory.setScenario(scenario)
    const settings = memory.getConfig()
    const target = { downloader: 'qBittorrent', torrent_hash: '1'.repeat(40) }
    const before = (await respond(api.detail(target))).torrent
    const plan = await respond(api.preview({
      ...target, mode: 'format', overrides: { rename_torrent: false, format_save_path: '临时目录' },
    }))
    assert.equal(plan.status, 'ready')
    assert.deepEqual((await respond(api.detail(target))).torrent, before)
    const result = await respond(api.process(plan.preview_token))
    assert.equal(result.status, status)
    if (status === 'partial') {
      assert.ok(result.operations.some(row => row.status === 'failed'))
      assert.ok(result.operations.some(row => row.status === 'pending'))
    } else {
      assert.equal(result.actual.save_path, `${before.save_path}/临时目录`)
      assert.equal(result.actual.name, before.name)
    }
    assert.ok((await respond(api.detail(target))).processed)
    const recovery = await respond(api.preview({ ...target, mode: 'recover' }))
    await respond(api.recover(target, recovery.preview_token))
    const restored = await respond(api.detail(target))
    assert.deepEqual(restored.torrent, before)
    assert.equal(restored.processed, false)
    assert.deepEqual(memory.getConfig(), settings)
  })
}
