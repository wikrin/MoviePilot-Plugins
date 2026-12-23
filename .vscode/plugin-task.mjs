import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// VS Code 传入相对工作区的当前文件，前后端的任意子目录都定位到同版本插件。
const [, , task, file] = process.argv
const [root, plugin] = (file || '').split(/[\\/]/)
const version = /^(?:plugins|frontend)\.(v[23])$/.exec(root)?.[1]
if (!version || !plugin || plugin === '..' || !['build', 'dev'].includes(task)) {
  throw new Error('请从 V2 或 V3 插件目录内的文件运行前端任务。')
}
const cwd = join('frontend.' + version, plugin)
if (!existsSync(join(cwd, 'package.json'))) {
  throw new Error('未找到插件前端目录 ' + cwd)
}
const result = spawnSync('yarn', [task], { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
