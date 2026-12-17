import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { after, test } from 'node:test'

// Even module initialization is isolated from the developer's real profile.
const suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wishloom-storage-manager-tests-'))
const envKeys = ['MANJU_STUDIO_HOME', 'MANJU_STORAGE_PATHS_FILE']
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
process.env.MANJU_STUDIO_HOME = path.join(suiteRoot, 'bootstrap-home')
process.env.MANJU_STORAGE_PATHS_FILE = path.join(suiteRoot, 'bootstrap', 'storage-paths.json')
const manager = await import('../core/storage-manager.js')
const paths = await import('../core/storage-paths.js')
const roots = await import('../core/data-root.js')
const store = await import('../core/store.js')

function restoreEnvironment(values) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

after(async () => {
  restoreEnvironment(previousEnv)
  roots.resetWriteProbe()
  await fs.rm(suiteRoot, { recursive: true, force: true })
})

async function put(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : `${JSON.stringify(content, null, 2)}\n`)
}

async function json(file) { return JSON.parse(await fs.readFile(file, 'utf8')) }
async function exists(file) {
  try { await fs.lstat(file); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function setup(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(suiteRoot, 'case-'))
  const data = path.join(dir, 'data')
  const projects = path.join(data, 'projects')
  const config = path.join(data, 'config.json')
  const stable = path.join(dir, 'profile', 'storage-paths.json')
  const backups = path.join(dir, 'backups')
  delete process.env.MANJU_STUDIO_HOME
  process.env.MANJU_STORAGE_PATHS_FILE = stable
  await put(stable, { dataRoot: data, ...(options.settings || {}) })
  if (!options.missing) {
    await fs.mkdir(projects, { recursive: true })
    await put(config, { marker: 'private-config', key: 'test-only' })
    await put(`${config}.bak`, { marker: 'recovery-config' })
    await put(path.join(data, 'account-state.json'), { isolated: true })
  }
  t.after(() => {
    roots.resetWriteProbe()
    process.env.MANJU_STUDIO_HOME = path.join(suiteRoot, 'bootstrap-home')
    process.env.MANJU_STORAGE_PATHS_FILE = path.join(suiteRoot, 'bootstrap', 'storage-paths.json')
  })
  return { dir, data, projects, config, stable, backups, index: path.join(data, 'project-roots.json'), target: path.join(dir, 'destination') }
}

async function project(root, id, recordedRoot = root) {
  await put(path.join(root, 'project.json'), { id, name: `project-${id}`, root: recordedRoot, chapters: [] })
  await put(path.join(root, 'assets', 'image.bin'), Buffer.from([0, 255, 11, 37]))
  await fs.mkdir(path.join(root, 'empty-subdir'), { recursive: true })
}

async function tree(root) {
  if (!await exists(root)) return null
  const result = {}
  async function walk(file, relative) {
    const st = await fs.lstat(file)
    if (st.isDirectory()) {
      result[relative] = 'directory'
      for (const name of (await fs.readdir(file)).sort()) await walk(path.join(file, name), relative ? `${relative}/${name}` : name)
    } else if (st.isFile()) result[relative] = (await fs.readFile(file)).toString('base64')
    else result[relative] = 'unsupported'
  }
  await walk(root, '')
  return result
}

async function noStages(root) {
  if (!await exists(root)) return
  for (const name of await fs.readdir(root)) {
    assert.doesNotMatch(name, /wishloom-migrating-|\.partial$|wishloom-tmp-/)
    const full = path.join(root, name)
    if ((await fs.lstat(full)).isDirectory()) await noStages(full)
  }
}

async function mockCopy(t, callback) {
  const original = fs.cp
  t.mock.method(fs, 'cp', async (...args) => {
    await original(...args)
    await callback(...args)
  })
}

function mockStableFailure(t, stable) {
  const original = fsSync.renameSync
  t.mock.method(fsSync, 'renameSync', function (from, to) {
    if (path.resolve(String(to)) === path.resolve(stable)) throw new Error('injected manifest commit failure')
    return original.call(fsSync, from, to)
  })
  syncBuiltinESMExports()
  t.after(() => {
    fsSync.renameSync = original
    syncBuiltinESMExports()
  })
}

test('data migration copies and rehashes, rebases default and indexed projects, keeps source/external roots', async (t) => {
  const f = await setup(t)
  const standard = path.join(f.projects, 'ordinary')
  const custom = path.join(f.data, 'custom', 'registered')
  const external = path.join(f.dir, 'external')
  const missing = path.join(f.data, 'disconnected-project')
  await project(standard, 'ordinary', '')
  await project(custom, 'custom')
  await project(external, 'outside')
  await put(f.index, { custom, outside: external, disconnected: missing })
  const original = await tree(f.data)
  const externalBefore = await tree(external)
  const result = await manager.migrateStoragePath('dataRoot', f.target)
  assert.equal(result.changed, true)
  assert.equal(result.restartRequired, true)
  assert.ok(result.files > 0)
  assert.ok(result.bytes > 0)
  assert.equal(roots.dataRoot(), f.target)
  assert.equal(roots.projectsRoot(), path.join(f.target, 'projects'))
  assert.equal(store.configFile(), path.join(f.target, 'config.json'))
  assert.deepEqual(await json(path.join(f.target, 'config.json.bak')), { marker: 'recovery-config' })
  assert.deepEqual(await json(path.join(f.target, 'project-roots.json')), {
    custom: path.join(f.target, 'custom', 'registered'), outside: external, disconnected: path.join(f.target, 'disconnected-project'),
  })
  assert.equal((await json(path.join(f.target, 'projects', 'ordinary', 'project.json'))).root, path.join(f.target, 'projects', 'ordinary'))
  assert.equal((await json(path.join(f.target, 'custom', 'registered', 'project.json'))).root, path.join(f.target, 'custom', 'registered'))
  assert.deepEqual(await tree(f.data), original)
  assert.deepEqual(await tree(external), externalBefore)
  assert.ok(result.missingSources.some((item) => item.projectId === 'disconnected'))
  assert.ok(result.warnings.length)
  await noStages(f.dir)
})

test('data migration retains independently configured projects/config outside data', async (t) => {
  const f = await setup(t)
  const independent = path.join(f.dir, 'independent-projects')
  const config = path.join(f.dir, 'settings', 'keys.json')
  await project(path.join(independent, 'one'), 'one')
  await put(config, { independent: true })
  await put(`${config}.bak`, { recovery: true })
  await put(f.stable, { dataRoot: f.data, projectsRoot: independent, configFile: config })
  await put(f.index, { one: path.join(independent, 'one') })
  const beforeProjects = await tree(independent)
  const beforeConfig = await fs.readFile(config, 'utf8')
  await manager.migrateStoragePath('dataRoot', f.target)
  assert.equal(roots.projectsRoot(), independent)
  assert.equal(store.configFile(), config)
  assert.equal((await json(path.join(f.target, 'project-roots.json'))).one, path.join(independent, 'one'))
  assert.deepEqual(await tree(independent), beforeProjects)
  assert.equal(await fs.readFile(config, 'utf8'), beforeConfig)
})

test('explicit paths inside old data stay pinned while unpinned indexed roots relocate', async (t) => {
  const f = await setup(t)
  const pinned = path.join(f.projects, 'pinned')
  const carried = path.join(f.data, 'custom', 'carried')
  await project(pinned, 'pinned')
  await project(carried, 'carried')
  await put(f.stable, { dataRoot: f.data, projectsRoot: f.projects, configFile: f.config })
  await put(f.index, { pinned, carried })
  const before = await tree(f.data)
  await manager.migrateStoragePath('dataRoot', f.target)
  assert.equal(roots.projectsRoot(), f.projects)
  assert.equal(store.configFile(), f.config)
  assert.equal((await json(path.join(f.target, 'projects', 'pinned', 'project.json'))).root, pinned)
  assert.equal((await json(path.join(f.target, 'custom', 'carried', 'project.json'))).root, path.join(f.target, 'custom', 'carried'))
  assert.deepEqual(await json(path.join(f.target, 'project-roots.json')), { pinned, carried: path.join(f.target, 'custom', 'carried') })
  assert.deepEqual(await tree(f.data), before)
})

test('projects migration rebases copied metadata and commit index, not old projects or external roots', async (t) => {
  const f = await setup(t)
  const registered = path.join(f.projects, 'one')
  const ordinary = path.join(f.projects, 'two')
  const outside = path.join(f.dir, 'outside')
  const missing = path.join(f.projects, 'unplugged')
  await project(registered, 'one')
  await project(ordinary, 'two', path.join(f.dir, 'stale-location'))
  await project(outside, 'outside')
  await put(f.index, { one: registered, outside, unplugged: missing })
  const original = await tree(f.projects)
  const externalBefore = await tree(outside)
  await fs.mkdir(f.target)
  const result = await manager.migrateStoragePath('projectsRoot', f.target)
  assert.equal(result.changed, true)
  assert.equal(roots.dataRoot(), f.data)
  assert.equal(roots.projectsRoot(), f.target)
  assert.deepEqual(await json(f.index), { one: path.join(f.target, 'one'), outside, unplugged: path.join(f.target, 'unplugged') })
  assert.equal((await json(path.join(f.target, 'one', 'project.json'))).root, path.join(f.target, 'one'))
  assert.equal((await json(path.join(f.target, 'two', 'project.json'))).root, path.join(f.target, 'two'))
  assert.deepEqual(await tree(f.projects), original)
  assert.deepEqual(await tree(outside), externalBefore)
  await noStages(f.dir)
})

test('projects migration with no index does not create or remove the source index', async (t) => {
  const f = await setup(t)
  await project(path.join(f.projects, 'one'), 'one', '')
  await manager.migrateStoragePath('projectsRoot', f.target)
  assert.equal(await exists(f.index), false)
  assert.equal((await json(path.join(f.target, 'one', 'project.json'))).root, path.join(f.target, 'one'))
})

test('config migration carries byte-identical primary and .bak, supports empty targets, preserves old source', async (t) => {
  const f = await setup(t)
  const target = path.join(f.target, 'settings.json')
  await put(target, '')
  await put(`${target}.bak`, '')
  const main = await fs.readFile(f.config)
  const recovery = await fs.readFile(`${f.config}.bak`)
  const result = await manager.migrateStoragePath('configFile', target)
  assert.equal(result.files, 2)
  assert.deepEqual(await fs.readFile(target), main)
  assert.deepEqual(await fs.readFile(`${target}.bak`), recovery)
  assert.deepEqual(await fs.readFile(f.config), main)
  assert.deepEqual(await fs.readFile(`${f.config}.bak`), recovery)
  assert.equal(store.configFile(), target)
  await noStages(f.dir)
})

test('first launch config migration creates no invalid empty JSON and preserves a recovery-only config', async (t) => {
  const f = await setup(t, { missing: true })
  const target = path.join(f.target, 'config.json')
  const first = await manager.migrateStoragePath('configFile', target)
  assert.equal(first.files, 0)
  assert.equal(await exists(target), false)
  assert.ok(first.missingSources.some((item) => item.key === 'configFile'))
  await put(`${target}.bak`, { recovered: true })
  const next = path.join(f.dir, 'recovery-only', 'config.json')
  const second = await manager.migrateStoragePath('configFile', next)
  assert.equal(second.files, 1)
  assert.equal(await exists(next), false)
  assert.deepEqual(await json(`${next}.bak`), { recovered: true })
})

test('missing data/projects sources migrate as empty directories with explicit missing-source warnings', async (t) => {
  const f = await setup(t, { missing: true })
  const result = await manager.migrateStoragePath('dataRoot', f.target)
  assert.equal(result.files, 0)
  assert.deepEqual(await fs.readdir(f.target), [])
  assert.ok(result.missingSources.some((item) => item.key === 'dataRoot'))
  assert.equal(await exists(f.data), false)
  const projectsTarget = path.join(f.dir, 'new-projects')
  const next = await manager.migrateStoragePath('projectsRoot', projectsTarget)
  assert.equal(next.files, 0)
  assert.deepEqual(await fs.readdir(projectsTarget), [])
})

test('nonempty destinations are never merged or overwritten, including a config .bak collision', async (t) => {
  const f = await setup(t)
  const before = await fs.readFile(f.stable, 'utf8')
  await put(path.join(f.target, 'keep.txt'), 'existing-data')
  await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /不会覆盖|不是空/)
  assert.equal(await fs.readFile(path.join(f.target, 'keep.txt'), 'utf8'), 'existing-data')
  const target = path.join(f.dir, 'new-config.json')
  await put(`${target}.bak`, 'keep-recovery')
  await assert.rejects(manager.migrateStoragePath('configFile', target), /不会覆盖|非空/)
  assert.equal(await exists(target), false)
  assert.equal(await fs.readFile(`${target}.bak`, 'utf8'), 'keep-recovery')
  assert.equal(await fs.readFile(f.stable, 'utf8'), before)
})

test('recursive, ancestor, other-root and indexed-external target overlaps are rejected before writing', async (t) => {
  const f = await setup(t)
  const external = path.join(f.dir, 'external')
  await project(external, 'ext')
  await put(f.index, { ext: external })
  const original = await tree(f.dir)
  for (const [kind, target] of [
    ['dataRoot', path.join(f.data, 'nested')],
    ['dataRoot', f.dir],
    ['projectsRoot', path.join(f.data, 'new-projects')],
    ['dataRoot', path.join(external, 'nested')],
    ['configFile', path.join(f.projects, 'settings.json')],
    ['configFile', f.stable],
    ['dataRoot', path.dirname(f.stable)],
  ]) await assert.rejects(manager.migrateStoragePath(kind, target), /重叠|递归|稳定路径/)
  assert.deepEqual(await tree(f.dir), original)
})

test('symlink/junction aliases in target ancestors and source children are refused', async (t) => {
  const f = await setup(t)
  const alias = path.join(f.dir, 'alias')
  await fs.symlink(f.data, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(manager.migrateStoragePath('dataRoot', path.join(alias, 'nested')), /符号链接|联接/)
  await assert.rejects(manager.createManualBackup(path.join(alias, 'backups')), /符号链接|联接/)
  const bad = path.join(f.data, 'linked-child')
  await fs.symlink(f.projects, bad, process.platform === 'win32' ? 'junction' : 'dir')
  const before = await fs.readFile(f.stable, 'utf8')
  await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /符号链接|联接/)
  await assert.rejects(manager.createManualBackup(f.backups), /符号链接|联接/)
  assert.equal(await fs.readFile(f.stable, 'utf8'), before)
  assert.equal(await exists(f.target), false)
  assert.deepEqual(await fs.readdir(f.backups), [])
  await noStages(f.dir)
})

test('file hard-link aliases and wrong-type sources/targets are rejected', async (t) => {
  const f = await setup(t)
  const hardlink = path.join(f.dir, 'alias-config.json')
  await fs.link(f.config, hardlink)
  await assert.rejects(manager.migrateStoragePath('configFile', hardlink), /别名|重叠|不会覆盖/)
  await put(f.target, 'not-a-directory')
  await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /不是文件夹/)
  await fs.rm(f.projects, { recursive: true })
  await put(f.projects, 'source-is-a-file')
  await assert.rejects(manager.migrateStoragePath('projectsRoot', path.join(f.dir, 'other')), /不是文件夹/)
})

test('installed layout keeps the active stable manifest at its fixed old location and backup includes it', async (t) => {
  const f = await setup(t)
  const inside = path.join(f.data, 'storage-paths.json')
  await put(inside, { dataRoot: f.data, backupDir: f.backups })
  process.env.MANJU_STORAGE_PATHS_FILE = inside
  const oldConfig = await fs.readFile(f.config, 'utf8')
  const result = await manager.migrateStoragePath('dataRoot', f.target)
  assert.equal(result.changed, true)
  assert.equal(process.env.MANJU_STORAGE_PATHS_FILE, inside)
  assert.equal(roots.dataRoot(), f.target)
  assert.equal(await exists(path.join(f.target, 'storage-paths.json')), false)
  assert.equal(JSON.parse(await fs.readFile(inside, 'utf8')).dataRoot, f.target)
  assert.equal(await fs.readFile(f.config, 'utf8'), oldConfig)
  const backup = await manager.createManualBackup(f.backups)
  const manifest = await json(path.join(backup.path, 'manifest.json'))
  const setting = manifest.sources.find((item) => item.key === 'pathSettings')
  assert.equal(setting.exists, true)
  assert.equal(await exists(path.join(backup.path, setting.backupPath)), true)
  assert.deepEqual(await json(path.join(backup.path, setting.backupPath)), JSON.parse(await fs.readFile(inside, 'utf8')))
})

test('MANJU_STUDIO_HOME overrides every configured business root and prevents migration', async (t) => {
  const f = await setup(t)
  const envHome = path.join(f.dir, 'isolated-env')
  await put(path.join(envHome, 'config.json'), { env: true })
  await fs.mkdir(path.join(envHome, 'projects'))
  await put(f.stable, { dataRoot: f.data, projectsRoot: f.target, configFile: path.join(f.dir, 'ignored-config.json') })
  process.env.MANJU_STUDIO_HOME = envHome
  const info = manager.getStoragePathInfo()
  assert.equal(info.dataRoot, envHome)
  assert.equal(info.projectsRoot, path.join(envHome, 'projects'))
  assert.equal(info.configFile, path.join(envHome, 'config.json'))
  assert.equal(info.environmentOverride, true)
  await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /MANJU_STUDIO_HOME/)
  const backup = await manager.createManualBackup(f.backups)
  const manifest = await json(path.join(backup.path, 'manifest.json'))
  assert.equal(manifest.sources.find((item) => item.key === 'dataRoot').sourcePath, envHome)
})

test('corrupt/malformed indices and stable manifests abort instead of silently dropping references', async (t) => {
  const f = await setup(t)
  for (const value of ['{broken', [], { project: 'relative-path' }, { project: null }]) {
    await put(f.index, value)
    await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /项目根索引/)
    await assert.rejects(manager.createManualBackup(f.backups), /项目根索引/)
  }
  await fs.rm(f.index)
  await put(f.stable, '{broken')
  await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /稳定路径清单/)
  assert.equal(await exists(f.target), false)
  assert.equal(await exists(f.backups), false)
})

test('unparseable copied project metadata fails without touching originals', async (t) => {
  const f = await setup(t)
  await put(path.join(f.projects, 'one', 'project.json'), '{broken')
  const before = await tree(f.data)
  await assert.rejects(manager.migrateStoragePath('projectsRoot', f.target), /项目文件/)
  assert.deepEqual(await tree(f.data), before)
  assert.equal(await exists(f.target), false)
  await noStages(f.dir)
})

test('directory copy verification detects same-size corruption despite identical totals', async (t) => {
  const f = await setup(t)
  await put(path.join(f.projects, 'content.txt'), 'abcd')
  const stableBefore = await fs.readFile(f.stable, 'utf8')
  await mockCopy(t, async (_source, destination) => {
    await fs.writeFile(path.join(destination, 'content.txt'), 'wxyz')
  })
  await assert.rejects(manager.migrateStoragePath('projectsRoot', f.target), /校验失败/)
  assert.equal(await fs.readFile(f.stable, 'utf8'), stableBefore)
  assert.equal(await exists(f.target), false)
  assert.equal(await fs.readFile(path.join(f.projects, 'content.txt'), 'utf8'), 'abcd')
  await noStages(f.dir)
})

test('directory copy verification checks exact relative names, not just counts/sizes', async (t) => {
  const f = await setup(t)
  await put(path.join(f.projects, 'first.txt'), 'same')
  await mockCopy(t, async (_source, destination) => {
    await fs.rename(path.join(destination, 'first.txt'), path.join(destination, 'other.txt'))
  })
  await assert.rejects(manager.migrateStoragePath('projectsRoot', f.target), /校验失败/)
  assert.equal(await exists(f.target), false)
  await noStages(f.dir)
})

test('a source mutation during copying is detected and no new effective path is committed', async (t) => {
  const f = await setup(t)
  await put(path.join(f.projects, 'content.txt'), 'abcd')
  const stableBefore = await fs.readFile(f.stable, 'utf8')
  await mockCopy(t, async (source) => {
    await fs.writeFile(path.join(source, 'content.txt'), 'wxyz')
  })
  await assert.rejects(manager.migrateStoragePath('projectsRoot', f.target), /校验失败|发生变化/)
  assert.equal(await fs.readFile(f.stable, 'utf8'), stableBefore)
  assert.equal(await exists(f.target), false)
  await noStages(f.dir)
})

test('index and settings updates occurring during copying are not overwritten', async (t) => {
  const f = await setup(t)
  await mockCopy(t, async () => {
    await put(f.index, { newProject: path.join(f.dir, 'new-external') })
  })
  await assert.rejects(manager.migrateStoragePath('projectsRoot', f.target), /发生变化/)
  assert.deepEqual(await json(f.index), { newProject: path.join(f.dir, 'new-external') })
  assert.equal(await exists(f.target), false)
  await noStages(f.dir)
})

test('late target occupation is refused without deleting the occupant', async (t) => {
  const f = await setup(t)
  await mockCopy(t, async () => {
    await put(path.join(f.target, 'concurrent.txt'), 'do-not-delete')
  })
  await assert.rejects(manager.migrateStoragePath('projectsRoot', f.target), /已被占用|发生变化/)
  assert.equal(await fs.readFile(path.join(f.target, 'concurrent.txt'), 'utf8'), 'do-not-delete')
  assert.equal(roots.projectsRoot(), f.projects)
  await noStages(f.dir)
})

test('manifest commit failure rolls back project index byte-for-byte and restores an empty target', async (t) => {
  const f = await setup(t)
  const source = path.join(f.projects, 'one')
  await project(source, 'one')
  await put(f.index, `{ "one": ${JSON.stringify(source)} }\n`)
  await fs.mkdir(f.target)
  const indexBefore = await fs.readFile(f.index, 'utf8')
  const stableBefore = await fs.readFile(f.stable, 'utf8')
  const sourceBefore = await tree(f.projects)
  mockStableFailure(t, f.stable)
  await assert.rejects(manager.migrateStoragePath('projectsRoot', f.target), /manifest commit failure/)
  assert.equal(await fs.readFile(f.index, 'utf8'), indexBefore)
  assert.equal(await fs.readFile(f.stable, 'utf8'), stableBefore)
  assert.deepEqual(await fs.readdir(f.target), [])
  assert.deepEqual(await tree(f.projects), sourceBefore)
  assert.equal(roots.projectsRoot(), f.projects)
  await noStages(f.dir)
})

test('manifest commit failure removes a published data copy, leaving old data and effective paths unchanged', async (t) => {
  const f = await setup(t)
  const original = await tree(f.data)
  mockStableFailure(t, f.stable)
  await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /manifest commit failure/)
  assert.equal(await exists(f.target), false)
  assert.deepEqual(await tree(f.data), original)
  assert.equal(roots.dataRoot(), f.data)
  await noStages(f.dir)
})

test('config commit failure rolls back both published files and restores existing empty placeholders', async (t) => {
  const f = await setup(t)
  const target = path.join(f.dir, 'new-config.json')
  await put(target, '')
  await put(`${target}.bak`, '')
  mockStableFailure(t, f.stable)
  await assert.rejects(manager.migrateStoragePath('configFile', target), /manifest commit failure/)
  assert.equal((await fs.stat(target)).size, 0)
  assert.equal((await fs.stat(`${target}.bak`)).size, 0)
  assert.equal(store.configFile(), f.config)
  assert.deepEqual(await json(f.config), { marker: 'private-config', key: 'test-only' })
  await noStages(f.dir)
})

test('manual backup covers all roots, recovery config, disk index and stable manifest without basename collisions', async (t) => {
  const f = await setup(t)
  const separateProjects = path.join(f.dir, 'separate-projects')
  const config = path.join(f.dir, 'keys', 'storage-paths.json')
  const external = path.join(f.dir, 'external')
  const offline = path.join(f.dir, 'offline-project')
  await project(path.join(separateProjects, 'default'), 'default')
  await project(external, 'external')
  await put(config, { config: true })
  await put(`${config}.bak`, { recovery: true })
  await put(f.stable, { dataRoot: f.data, projectsRoot: separateProjects, configFile: config })
  await put(f.index, { ext: external, duplicate: external, offline })
  const before = await tree(f.data)
  const result = await manager.createManualBackup(f.backups)
  const manifest = await json(path.join(result.path, 'manifest.json'))
  assert.equal(manifest.files, result.files)
  assert.equal(manifest.bytes, result.bytes)
  assert.equal(manifest.status, 'completed-with-missing-sources')
  assert.equal(manifest.verification.algorithm, 'sha256')
  const byKey = (key) => manifest.sources.find((item) => item.key === key)
  for (const key of ['dataRoot', 'projectsRoot', 'configFile', 'configBackup', 'projectIndex', 'pathSettings']) {
    assert.ok(byKey(key).exists)
    assert.ok(await exists(path.join(result.path, byKey(key).backupPath)))
  }
  const externalSources = manifest.sources.filter((item) => item.projectId === 'ext' || item.projectId === 'duplicate')
  assert.equal(externalSources.length, 2)
  assert.equal(externalSources[0].backupPath, externalSources[1].backupPath)
  assert.equal(manifest.sources.find((item) => item.projectId === 'offline').backupPath, null)
  assert.ok(result.missingSources.some((item) => item.projectId === 'offline'))
  assert.notEqual(byKey('configFile').backupPath, byKey('pathSettings').backupPath)
  assert.deepEqual(await json(path.join(result.path, byKey('configFile').backupPath)), { config: true })
  assert.deepEqual(await json(path.join(result.path, byKey('configBackup').backupPath)), { recovery: true })
  assert.deepEqual(await json(path.join(result.path, byKey('projectIndex').backupPath)), { ext: external, duplicate: external, offline })
  assert.deepEqual(await tree(f.data), before)
  for (const entry of manifest.verification.entries.filter((item) => item.kind === 'file')) {
    const bytes = await fs.readFile(path.join(result.path, entry.backupPath))
    assert.equal(bytes.length, entry.size)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256)
  }
  assert.equal(result.files, manifest.verification.entries.filter((item) => item.kind === 'file').length)
  await noStages(f.backups)
})

test('backup source nesting/deduplication includes indexed parent directories without repeated copies', async (t) => {
  const f = await setup(t)
  const parent = path.join(f.dir, 'library')
  const child = path.join(parent, 'book')
  await project(parent, 'parent')
  await project(child, 'child')
  await put(f.index, { child, parent, childAgain: child })
  const result = await manager.createManualBackup(f.backups)
  const manifest = await json(path.join(result.path, 'manifest.json'))
  const refs = Object.fromEntries(manifest.sources.filter((item) => item.projectId).map((item) => [item.projectId, item]))
  assert.equal(refs.child.backupPath, `${refs.parent.backupPath}/book`)
  assert.equal(refs.child.backupPath, refs.childAgain.backupPath)
  const actualFiles = Object.entries(await tree(result.path)).filter(([name, value]) => name !== 'manifest.json' && value !== 'directory')
  assert.equal(actualFiles.length, result.files)
})

test('manual backup reads current on-disk index instead of cached or existence-filtered project roots', async (t) => {
  const f = await setup(t)
  const first = path.join(f.dir, 'first')
  const second = path.join(f.dir, 'second')
  await project(first, 'first')
  await project(second, 'second')
  await put(f.index, { first })
  store.listProjectRoots() // Deliberately prime store's process-lifetime cache.
  await put(f.index, { second })
  const result = await manager.createManualBackup(f.backups)
  const manifest = await json(path.join(result.path, 'manifest.json'))
  assert.ok(manifest.sources.some((item) => item.projectId === 'second' && item.exists))
  assert.equal(manifest.sources.some((item) => item.projectId === 'first'), false)
})

test('backup refuses any source-contained or symlink-aliased destination; setter does not change paths', async (t) => {
  const f = await setup(t)
  const external = path.join(f.dir, 'external')
  await project(external, 'external')
  await put(f.index, { external })
  const before = await fs.readFile(f.stable, 'utf8')
  for (const dest of [path.join(f.data, 'backup'), path.join(f.projects, 'backup'), path.join(external, 'backup')]) {
    assert.throws(() => manager.setBackupDirectory(dest), /数据源/)
    await assert.rejects(manager.createManualBackup(dest), /数据源/)
    assert.equal(await exists(dest), false)
  }
  assert.equal(await fs.readFile(f.stable, 'utf8'), before)
  assert.equal(manager.setBackupDirectory(f.backups), f.backups)
  assert.equal(await exists(f.backups), false) // Setting a destination never auto-runs a backup.
  assert.equal(paths.readStoragePathSettings().backupDir, f.backups)
})

test('manual backup never removes previous snapshots and has collision-free names', async (t) => {
  const f = await setup(t)
  await put(path.join(f.backups, 'old-backup', 'keep.txt'), 'old-snapshot')
  const first = await manager.createManualBackup(f.backups)
  const original = await tree(first.path)
  const second = await manager.createManualBackup(f.backups)
  assert.notEqual(first.path, second.path)
  assert.deepEqual(await tree(first.path), original)
  assert.equal(await fs.readFile(path.join(f.backups, 'old-backup', 'keep.txt'), 'utf8'), 'old-snapshot')
  assert.equal((await fs.readdir(f.backups)).length, 3)
})

test('failed backup copy/hash verification cleans partials and leaves existing snapshots intact', async (t) => {
  const f = await setup(t)
  await put(path.join(f.backups, 'old', 'keep.txt'), 'preserve')
  await put(path.join(f.data, 'content.txt'), 'abcd')
  await mockCopy(t, async (source, destination) => {
    if (source === f.data) await fs.writeFile(path.join(destination, 'content.txt'), 'wxyz')
  })
  await assert.rejects(manager.createManualBackup(f.backups), /校验失败/)
  assert.deepEqual(await fs.readdir(f.backups), ['old'])
  assert.equal(await fs.readFile(path.join(f.backups, 'old', 'keep.txt'), 'utf8'), 'preserve')
  await noStages(f.backups)
})

test('backup copy errors and manifest write errors do not leave fake complete snapshots', async (t) => {
  const f = await setup(t)
  const original = fs.writeFile
  t.mock.method(fs, 'writeFile', async (...args) => {
    if (path.basename(String(args[0])) === 'manifest.json') throw new Error('injected manifest write failure')
    return original(...args)
  })
  await assert.rejects(manager.createManualBackup(f.backups), /manifest write failure/)
  assert.deepEqual(await fs.readdir(f.backups), [])
  await noStages(f.backups)
})

test('first-launch backup preserves missing-source information rather than inventing sources', async (t) => {
  const f = await setup(t, { missing: true })
  const missing = path.join(f.dir, 'offline')
  await put(f.index, { offline: missing })
  const result = await manager.createManualBackup(f.backups)
  const manifest = await json(path.join(result.path, 'manifest.json'))
  assert.equal(manifest.status, 'completed-with-missing-sources')
  assert.equal(manifest.sources.find((item) => item.projectId === 'offline').sourcePath, missing)
  assert.ok(result.warnings.some((message) => message.includes(missing)))
  assert.equal(await exists(f.projects), false)
  assert.equal(await exists(f.config), false)
})

test('overlapping storage operations are serialized by rejection, including sync backup-setting writes', async (t) => {
  const f = await setup(t)
  const original = fs.cp
  let entered
  let release
  const waitEntered = new Promise((resolve) => { entered = resolve })
  const waitRelease = new Promise((resolve) => { release = resolve })
  t.mock.method(fs, 'cp', async (...args) => {
    entered()
    await waitRelease
    return original(...args)
  })
  const first = manager.createManualBackup(f.backups)
  await waitEntered
  await assert.rejects(manager.migrateStoragePath('dataRoot', f.target), /正在进行/)
  await assert.rejects(manager.createManualBackup(path.join(f.dir, 'second-backups')), /正在进行/)
  assert.throws(() => manager.setBackupDirectory(path.join(f.dir, 'other-backups')), /正在进行/)
  release()
  const result = await first
  assert.ok(await exists(path.join(result.path, 'manifest.json')))
})
