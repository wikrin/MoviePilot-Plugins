import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildTorrentTree,
  diffSegments,
  flattenVisibleTree,
  folderIds,
} from '../../../../frontend.v3/torrentformatter/src/utils/torrentTree.js'

const snapshot = {
  save_path: 'D:\\下载\\',
  files: [
    { index: 9, name: '简介.txt' },
    { index: 15, name: '剧集\\第10集.mkv', selected: false },
    { index: 6, name: '剧集/第2集.mkv' },
  ],
}
const rename = { id: 'file:6', kind: 'file', file_id: 6, before: '剧集/第2集.mkv', after: '剧集/E02.mkv', status: 'changed' }
const move = { id: 'save_path', kind: 'save_path', before: 'D:/下载', after: 'D:/归档', status: 'changed' }
const expandedRows = root => flattenVisibleTree(root, new Set(folderIds(root)))

test('折叠目录隐藏后代，展开后按自然顺序显示并保留下载器索引、层级和同级位置', () => {
  const tree = buildTorrentTree(snapshot, [rename])
  assert.deepEqual(flattenVisibleTree(tree).map(row => row.name), ['D:/下载/', '剧集', '简介.txt'])
  assert.deepEqual(expandedRows(tree).filter(row => row.type === 'file').map(row => [
    row.fileId, row.name, row.depth, row.position, row.siblingCount, row.selected, row.status,
  ]), [
    [6, '第2集.mkv', 2, 1, 2, true, 'changed'],
    [15, '第10集.mkv', 2, 2, 2, false, 'unchanged'],
    [9, '简介.txt', 1, 2, 2, true, 'unchanged'],
  ])
  assert.equal(tree.count, 3)
  assert.equal(tree.relatedCount, 1)
})

test('只看相关项与路径搜索同时生效，保留匹配文件的祖先并重算统计', () => {
  const options = { onlyChanged: true, search: '  .MKV  ' }
  const tree = buildTorrentTree(snapshot, [rename], options)
  assert.deepEqual(expandedRows(tree).map(row => row.path), ['D:/下载/', 'D:/下载/剧集', 'D:/下载/剧集/第2集.mkv'])
  assert.equal(tree.count, 1)
  assert.equal(tree.children[0].relatedCount, 1)
  const empty = buildTorrentTree(snapshot, [rename], { ...options, search: '第10集' })
  assert.equal(empty.count, 0)
  assert.deepEqual(empty.children, [])
})

test('仅移动保存路径也影响所有文件，但不冒充相对文件名已修改', () => {
  const tree = buildTorrentTree(snapshot, [move], { onlyChanged: true })
  assert.equal(tree.relatedCount, 3)
  for (const file of expandedRows(tree).filter(row => row.type === 'file')) {
    assert.equal(file.locationChanged, true)
    assert.equal(file.status, 'unchanged')
  }
})

test('实际布局排除未发生的移动与改名，同时保留未确认操作的具体失败原因', () => {
  const tree = buildTorrentTree(snapshot, [move, rename], {
    actual: true, onlyChanged: true,
    operations: [{ change: rename, status: 'failed', message: '文件被占用' }],
  })
  const files = expandedRows(tree).filter(row => row.type === 'file')
  assert.deepEqual(files.map(row => [row.fileId, row.status, row.locationChanged, row.operationStatus, row.reason]), [
    [6, 'unchanged', false, 'failed', '文件被占用'],
  ])
})

test('特殊目录名和重名文件均能独立展开与定位', () => {
  const tree = buildTorrentTree({ save_path: '/下载', files: [
    { index: 1, name: '__proto__/constructor/重名.mkv' },
    { index: 1, name: '__proto__/constructor/重名.mkv' },
  ] })
  const rows = expandedRows(tree)
  assert.deepEqual(rows.map(row => row.name), ['/下载', '__proto__', 'constructor', '重名.mkv', '重名.mkv'])
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length)
  assert.equal(rows[4].parentId, rows[2].id)
})

test('大目录折叠时不展开文件，跳过的样本仍能在相关项中查看原因', () => {
  const files = Array.from({ length: 1000 }, (_, index) => ({ index, name: `合集/片段${index}.mkv` }))
  const changes = [{ id: 'file:999', kind: 'file', file_id: 999, status: 'skipped', reason: '样本' }]
  const tree = buildTorrentTree({ files }, changes)
  assert.equal(tree.count, files.length)
  assert.deepEqual(flattenVisibleTree(tree).map(row => row.type), ['folder', 'folder'])
  assert.equal(expandedRows(tree).at(-1).fileId, 999)
  const filtered = buildTorrentTree({ files }, changes, { onlyChanged: true })
  assert.equal(filtered.count, 1)
  assert.equal(expandedRows(filtered).at(-1).reason, '样本')
})

test('路径差异按完整 Unicode 字符切分，纯插入和重复字符不会导致前后缀重叠', () => {
  assert.deepEqual(diffSegments('电影/𠮷.mkv', '电影/𠮶.mkv'), { prefix: '电影/', removed: '𠮷', added: '𠮶', suffix: '.mkv' })
  assert.deepEqual(diffSegments('剧.mkv', '剧<上>.mkv'), { prefix: '剧', removed: '', added: '<上>', suffix: '.mkv' })
  assert.deepEqual(diffSegments('aaa', 'aa'), { prefix: 'aa', removed: 'a', added: '', suffix: '' })
})
