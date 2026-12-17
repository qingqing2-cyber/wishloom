import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { storagePathsFile, readStoragePathSettings, writeStoragePathSettings } from '../core/storage-paths.js'
import { dataRoot, projectsRoot } from '../core/data-root.js'
import { configFile } from '../core/store.js'

function isolated(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-paths-'))
  const keys = ['MANJU_STUDIO_HOME', 'MANJU_STORAGE_PATHS_FILE', 'PORTABLE_EXECUTABLE_DIR', 'APPDATA', 'XDG_CONFIG_HOME']
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
  process.env.MANJU_STORAGE_PATHS_FILE = path.join(dir, 'bootstrap', 'storage-paths.json')
  process.env.PORTABLE_EXECUTABLE_DIR = path.join(dir, 'portable')
  try { return fn(dir) } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('没有清单时保持既有默认路径关系，不自动创建备份', () => isolated((dir) => {
  assert.deepEqual(readStoragePathSettings(), {})
  assert.equal(dataRoot(), path.join(dir, 'portable', 'userdata'))
  assert.equal(projectsRoot(), path.join(dataRoot(), 'projects'))
  assert.equal(configFile(), path.join(dataRoot(), 'config.json'))
  assert.equal(fs.existsSync(storagePathsFile()), false)
  assert.equal(fs.existsSync(path.join(dir, 'backup')), false)
}))

test('启动清单可独立覆盖三个业务路径，未覆盖的跟随数据根', () => isolated((dir) => {
  const data = path.join(dir, 'data')
  writeStoragePathSettings({ dataRoot: data })
  assert.equal(dataRoot(), data)
  assert.equal(projectsRoot(), path.join(data, 'projects'))
  assert.equal(configFile(), path.join(data, 'config.json'))
  const projects = path.join(dir, 'books')
  const config = path.join(dir, 'private', 'settings.json')
  writeStoragePathSettings({ projectsRoot: projects, configFile: config, backupDir: path.join(dir, 'backup') })
  writeStoragePathSettings({ dataRoot: path.join(dir, 'new-data') })
  assert.equal(projectsRoot(), projects)
  assert.equal(configFile(), config)
  writeStoragePathSettings({ projectsRoot: '', configFile: null })
  assert.equal(projectsRoot(), path.join(dir, 'new-data', 'projects'))
  assert.equal(configFile(), path.join(dir, 'new-data', 'config.json'))
}))

test('MANJU_STUDIO_HOME 优先级最高，隔离用户级业务路径覆盖', () => isolated((dir) => {
  writeStoragePathSettings({ dataRoot: path.join(dir, 'custom'), projectsRoot: path.join(dir, 'books'), configFile: path.join(dir, 'settings.json') })
  const sandbox = path.join(dir, 'sandbox')
  process.env.MANJU_STUDIO_HOME = sandbox
  assert.equal(dataRoot(), sandbox)
  assert.equal(projectsRoot(), path.join(sandbox, 'projects'))
  assert.equal(configFile(), path.join(sandbox, 'config.json'))
}))

test('路径清单原子更新保留其他设置，拒绝相对路径和未知键', () => isolated((dir) => {
  writeStoragePathSettings({ dataRoot: path.join(dir, 'data'), backupDir: path.join(dir, 'backup') })
  const before = fs.readFileSync(storagePathsFile(), 'utf8')
  assert.throws(() => writeStoragePathSettings({ configFile: 'relative.json' }), /绝对路径/)
  assert.throws(() => writeStoragePathSettings({ badKey: path.join(dir, 'bad') }), /不支持/)
  assert.equal(fs.readFileSync(storagePathsFile(), 'utf8'), before)
  assert.equal(fs.readdirSync(path.dirname(storagePathsFile())).some((name) => name.endsWith('.tmp')), false)
  fs.writeFileSync(storagePathsFile(), '{ broken')
  assert.throws(() => writeStoragePathSettings({ backupDir: path.join(dir, 'next') }), /读取路径设置失败/)
  assert.equal(fs.readFileSync(storagePathsFile(), 'utf8'), '{ broken')
}))

test('新进程仍从稳定清单恢复路径，而不是寻找旧 config.json', () => isolated((dir) => {
  const settings = { dataRoot: path.join(dir, 'data'), projectsRoot: path.join(dir, 'books'), configFile: path.join(dir, 'private', 'cfg.json') }
  writeStoragePathSettings(settings)
  const script = `import { dataRoot, projectsRoot } from './core/data-root.js'; import { configFile } from './core/store.js'; console.log(JSON.stringify({dataRoot:dataRoot(),projectsRoot:projectsRoot(),configFile:configFile()}))`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('../', import.meta.url), env: process.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), settings)
}))
