import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { dataRoot, projectsRoot } from './data-root.js'
import { configFile } from './store.js'
import { readStoragePathSettings, storagePathsFile, writeStoragePathSettings } from './storage-paths.js'

const PATH_KINDS = new Set(['dataRoot', 'projectsRoot', 'configFile'])
const nowStamp = () => {
  const d = new Date()
  const p = (n, len = 2) => String(n).padStart(len, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

function canonical(p) {
  return path.resolve(String(p || '').trim())
}

function samePath(a, b) {
  const left = canonical(a)
  const right = canonical(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function isWithin(parent, child) {
  const rel = path.relative(canonical(parent), canonical(child))
  if (!rel) return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function requireAbsolute(value, label) {
  const text = String(value || '').trim()
  if (!text || !path.isAbsolute(text)) throw new Error(`${label}必须是绝对路径`)
  return canonical(text)
}

function configuredPaths() {
  const settings = readStoragePathSettings()
  return {
    dataRoot: dataRoot(),
    projectsRoot: projectsRoot(),
    configFile: configFile(),
    backupDir: settings.backupDir || path.join(os.homedir(), '许愿台备份'),
    custom: {
      dataRoot: Boolean(settings.dataRoot),
      projectsRoot: Boolean(settings.projectsRoot),
      configFile: Boolean(settings.configFile),
      backupDir: Boolean(settings.backupDir),
    },
    environmentOverride: Boolean(process.env.MANJU_STUDIO_HOME),
  }
}

export function getStoragePathInfo() {
  return configuredPaths()
}

async function pathExists(p) {
  try { return await fs.lstat(p) } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

let operationBusy = false

async function withStorageOperation(run) {
  if (operationBusy) throw new Error('已有存储操作正在进行')
  operationBusy = true
  try { return await run() } finally { operationBusy = false }
}

function statSyncOrNull(p) {
  try { return fsSync.lstatSync(p) } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

// Inspect every existing ancestor, including junctions, before trusting a lexical
// path. realpath also catches Windows short-name/case aliases. Missing suffixes
// are resolved against the nearest real ancestor; no directory is created here.
function inspectPath(p) {
  const absolute = canonical(p)
  let ancestor = absolute
  let stat = statSyncOrNull(ancestor)
  while (!stat) {
    const parent = path.dirname(ancestor)
    if (samePath(parent, ancestor)) throw new Error(`无法解析路径：${absolute}`)
    ancestor = parent
    stat = statSyncOrNull(ancestor)
  }
  const physical = path.resolve(fsSync.realpathSync.native(ancestor), path.relative(ancestor, absolute))
  for (let current = ancestor; ; current = path.dirname(current)) {
    const node = fsSync.lstatSync(current)
    if (node.isSymbolicLink()) throw new Error(`不支持符号链接或目录联接：${current}`)
    if (!node.isFile() && !node.isDirectory()) throw new Error(`不支持的文件系统节点：${current}`)
    if (!samePath(current, absolute) && !node.isDirectory()) throw new Error(`路径的上级不是文件夹：${current}`)
    if (samePath(current, path.dirname(current))) break
  }
  return { path: absolute, physical, stat: samePath(ancestor, absolute) ? stat : null }
}

function requireKind(info, kind) {
  if (info.stat && !(kind === 'directory' ? info.stat.isDirectory() : info.stat.isFile())) {
    throw new Error(`路径不是${kind === 'directory' ? '文件夹' : '普通文件'}：${info.path}`)
  }
  return info
}

function parseObject(text, label) {
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('必须是 JSON 对象')
    return value
  } catch (error) {
    throw new Error(`${label}无法读取：${error?.message || error}`)
  }
}

function readTextOrNull(file) {
  try { return fsSync.readFileSync(file, 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function readStableSettings() {
  const info = requireKind(inspectPath(storagePathsFile()), 'file')
  const text = readTextOrNull(info.path)
  if (text != null) {
    const raw = parseObject(text, '稳定路径清单')
    for (const key of ['dataRoot', 'projectsRoot', 'configFile', 'backupDir']) {
      if (raw[key] != null && raw[key] !== '' && (typeof raw[key] !== 'string' || !path.isAbsolute(raw[key].trim()))) {
        throw new Error(`稳定路径清单中的 ${key} 必须是绝对路径`)
      }
    }
  }
  return { ...info, text, settings: readStoragePathSettings({ strict: true }) }
}

function readProjectIndex(active) {
  const info = requireKind(inspectPath(path.join(active.dataRoot, 'project-roots.json')), 'file')
  const text = readTextOrNull(info.path)
  const roots = text == null ? {} : parseObject(text, '项目根索引')
  const references = []
  for (const [id, value] of Object.entries(roots)) {
    if (value === '') continue // A legacy empty entry means the default root.
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value.trim())) {
      throw new Error(`项目根索引中的 ${id} 不是有效的绝对路径`)
    }
    references.push({ id, ...requireKind(inspectPath(value), 'directory') })
  }
  return { ...info, text, roots, references }
}

function storageContext() {
  const stable = readStableSettings()
  const active = configuredPaths()
  const index = readProjectIndex(active)
  const sources = [
    { key: 'dataRoot', kind: 'directory', path: active.dataRoot },
    { key: 'projectsRoot', kind: 'directory', path: active.projectsRoot },
    { key: 'configFile', kind: 'file', path: active.configFile },
    { key: 'configBackup', kind: 'file', path: `${active.configFile}.bak`, optional: true },
    { key: 'projectIndex', kind: 'file', path: index.path, optional: true },
    { key: 'pathSettings', kind: 'file', path: stable.path, optional: true },
    ...index.references.map((ref, i) => ({ key: `externalProject${i + 1}`, kind: 'directory', path: ref.path, projectId: ref.id })),
  ].map((item) => ({ ...item, ...requireKind(inspectPath(item.path), item.kind) }))
  return { active, stable, index, sources }
}

function assertTextUnchanged(file, text) {
  requireKind(inspectPath(file), 'file')
  if (readTextOrNull(file) !== text) throw new Error(`操作期间源文件发生变化，未提交：${file}`)
}

function assertMigrationTarget(kind, target, context) {
  const isFile = kind === 'configFile'
  const targets = [target, ...(isFile ? [`${target}.bak`] : [])]
  const source = context.sources.find((item) => item.key === kind)
  // Installed builds may bootstrap both files under APPDATA/许愿台. In that
  // layout the manifest alone must be committed in the old dataRoot; its copied
  // historical version is inert because storagePathsFile() stays fixed.
  if ((kind === 'projectsRoot' && isWithin(source.physical, context.stable.physical)) ||
      (isFile && [source.physical, `${source.physical}.bak`].some((p) => samePath(p, context.stable.physical)))) {
    throw new Error('稳定路径清单不能作为配置文件迁移，也不能包含在项目迁移源内')
  }
  for (const p of targets) {
    const info = requireKind(inspectPath(p), isFile ? 'file' : 'directory')
    if (isWithin(info.physical, context.stable.physical) || samePath(info.physical, context.stable.physical)) {
      throw new Error('目标不能包含或覆盖稳定路径清单')
    }
    for (const other of context.sources) {
      if (isWithin(other.physical, info.physical) || isWithin(info.physical, other.physical) ||
          (info.stat?.isFile() && other.stat?.isFile() && sameNode(info.stat, other.stat))) {
        throw new Error(`目标与数据源重叠或使用了路径别名：${other.path}`)
      }
    }
  }
}

async function fileSha256(file) {
  const hash = createHash('sha256')
  const input = fsSync.createReadStream(file, { flags: fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW || 0) })
  for await (const chunk of input) hash.update(chunk)
  return hash.digest('hex')
}

// A snapshot records relative names, empty directories, sizes and every file's
// digest. Equal totals alone must never certify a renamed or corrupted tree.
async function snapshot(root, kind) {
  const info = requireKind(inspectPath(root), kind)
  if (!info.stat) return null
  const nodes = new Map()
  const walk = async (file, relative) => {
    const st = await fs.lstat(file)
    if (st.isSymbolicLink()) throw new Error(`不支持符号链接或目录联接：${file}`)
    if (st.isDirectory()) {
      nodes.set(relative, { kind: 'directory' })
      for (const name of (await fs.readdir(file)).sort()) await walk(path.join(file, name), relative ? `${relative}/${name}` : name)
    } else if (st.isFile()) {
      const sha256 = await fileSha256(file)
      const after = await fs.lstat(file)
      if (!after.isFile() || after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ino !== st.ino) {
        throw new Error(`校验期间文件发生变化：${file}`)
      }
      nodes.set(relative, { kind: 'file', size: st.size, sha256 })
    } else {
      throw new Error(`不支持的文件系统节点：${file}`)
    }
  }
  await walk(root, '')
  return nodes
}

function assertSnapshot(expected, actual, label) {
  if (expected == null || actual == null) {
    if (expected !== actual) throw new Error(`复制校验失败，源存在状态改变：${label}`)
    return
  }
  if (expected.size !== actual.size) throw new Error(`复制校验失败，文件或目录清单不一致：${label}`)
  for (const [relative, node] of expected) {
    if (JSON.stringify(node) !== JSON.stringify(actual.get(relative))) {
      throw new Error(`复制校验失败，路径、大小或内容不一致：${label} / ${relative}`)
    }
  }
}

function snapshotStats(nodes) {
  let files = 0
  let bytes = 0
  for (const node of nodes?.values() || []) {
    if (node.kind === 'file') { files++; bytes += node.size }
  }
  return { files, bytes }
}

async function copyVerified(source, destination, kind) {
  const original = await snapshot(source, kind)
  if (original) {
    if (kind === 'directory') {
      await fs.cp(source, destination, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true })
    } else {
      await fs.copyFile(source, destination, fsSync.constants.COPYFILE_EXCL)
    }
  } else if (kind === 'directory') {
    await fs.mkdir(destination)
  }
  const expected = original ? new Map(original) : kind === 'directory' ? new Map([['', { kind: 'directory' }]]) : null
  assertSnapshot(original, await snapshot(source, kind), source)
  assertSnapshot(expected, await snapshot(destination, kind), destination)
  return { source, destination, kind, original, expected }
}

async function writeStagedJson(copy, relative, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  await fs.writeFile(path.join(copy.destination, relative), text, { encoding: 'utf8', mode: 0o600 })
  copy.expected.set(relative, { kind: 'file', size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') })
}

async function rebaseCopiedProjects(copy, kind, target, context) {
  const source = context.sources.find((item) => item.key === kind)
  const pinned = kind === 'dataRoot' && context.stable.settings.projectsRoot
    ? inspectPath(context.stable.settings.projectsRoot).physical : null
  const relocate = (current) => {
    const physical = inspectPath(current).physical
    if (!isWithin(source.physical, physical) || (pinned && isWithin(pinned, physical))) return current
    return path.resolve(target, path.relative(source.physical, physical))
  }
  const roots = { ...context.index.roots }
  let changed = false
  for (const ref of context.index.references) {
    // Even a disconnected project registered under the migrated source keeps
    // its reference: relocate the reference in the copy, but never invent or
    // copy project data that was not present.
    const next = relocate(ref.path)
    if (!samePath(ref.path, next)) { roots[ref.id] = next; changed = true }
  }
  for (const [relative, node] of copy.expected) {
    if (node.kind !== 'file' || path.posix.basename(relative) !== 'project.json') continue
    const oldDir = path.resolve(copy.source, path.posix.dirname(relative))
    const newDir = relocate(oldDir)
    if (samePath(oldDir, newDir)) continue
    const project = parseObject(await fs.readFile(path.join(copy.destination, relative), 'utf8'), `项目文件 ${relative}`)
    if (project.root != null && typeof project.root !== 'string') throw new Error(`项目 root 不是字符串：${relative}`)
    // The copied directory is authoritative; when an independent projectsRoot
    // pins that directory, relocate() returns its old path and it stays intact.
    project.root = newDir
    await writeStagedJson(copy, relative, project)
  }
  if (changed && kind === 'dataRoot') await writeStagedJson(copy, 'project-roots.json', roots)
  return { roots, changed }
}

function sameNode(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.isDirectory() === b.isDirectory()
}

async function prepareTarget(file, kind) {
  const info = requireKind(inspectPath(file), kind)
  if (info.stat && (kind === 'directory' ? (await fs.readdir(file)).length !== 0 : info.stat.size !== 0)) {
    throw new Error(`目标${kind === 'directory' ? '文件夹不是空的' : '文件非空'}，不会覆盖：${file}`)
  }
  return { ...info, kind, removed: false, published: false, ownedStat: null }
}

async function releaseEmptyTarget(item) {
  const current = requireKind(inspectPath(item.path), item.kind)
  if (item.stat) {
    if (!sameNode(item.stat, current.stat) || (item.kind === 'directory' ? (await fs.readdir(item.path)).length !== 0 : current.stat.size !== 0)) {
      throw new Error(`操作期间目标发生变化，不会覆盖：${item.path}`)
    }
    if (item.kind === 'directory') await fs.rmdir(item.path)
    else await fs.unlink(item.path)
    item.removed = true
  } else if (current.stat) {
    throw new Error(`操作期间目标已被占用，不会覆盖：${item.path}`)
  }
}

async function publishTarget(copy, item) {
  await releaseEmptyTarget(item)
  if (!copy.expected) return // First launch: let the store create a valid config, never an empty JSON file.
  if (item.kind === 'directory') await fs.rename(copy.destination, item.path)
  else await fs.link(copy.destination, item.path) // Atomic no-clobber publication, unlike rename over a file.
  item.published = true
  item.ownedStat = await fs.lstat(item.path)
  assertSnapshot(copy.expected, await snapshot(item.path, item.kind), item.path)
}

async function rollbackTargets(items) {
  for (const item of [...items].reverse()) {
    if (item.published) {
      const current = await pathExists(item.path)
      if (current && !sameNode(item.ownedStat, current)) throw new Error(`回滚目标被其他程序替换，未删除：${item.path}`)
      if (current) await fs.rm(item.path, { recursive: item.kind === 'directory', force: true })
    }
    if (item.removed && !(await pathExists(item.path))) {
      if (item.kind === 'directory') await fs.mkdir(item.path)
      else await fs.writeFile(item.path, '', { flag: 'wx' })
    }
  }
}

async function atomicWriteText(file, text) {
  const temp = `${file}.wishloom-tmp-${randomUUID()}`
  try {
    await fs.writeFile(temp, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (await fs.readFile(temp, 'utf8') !== text) throw new Error(`写入校验失败：${file}`)
    await fs.rename(temp, file)
  } finally {
    await fs.rm(temp, { force: true })
  }
}

function missingSources(context) {
  return context.sources.filter((item) => !item.stat && !item.optional)
    .map(({ key, path: sourcePath, projectId }) => ({ key, sourcePath, ...(projectId ? { projectId } : {}) }))
}

async function failWithCleanup(error, cleanups) {
  const errors = [error]
  for (const cleanup of cleanups) {
    try { await cleanup() } catch (failure) { errors.push(failure) }
  }
  if (errors.length > 1) throw new AggregateError(errors, `${error.message}；回滚/清理未全部完成：${errors.slice(1).map((e) => e.message).join('；')}`)
  throw error
}

export async function migrateStoragePath(kind, rawTarget) {
  return withStorageOperation(async () => {
    if (!PATH_KINDS.has(kind)) throw new Error('不支持修改的路径类型')
    if (process.env.MANJU_STUDIO_HOME) throw new Error('MANJU_STUDIO_HOME 环境变量正在覆盖路径设置；移除该变量后再修改')

    const context = storageContext()
    const target = requireAbsolute(rawTarget, '目标路径')
    const source = canonical(context.active[kind])
    if (samePath(source, target)) return { changed: false, path: source }
    assertMigrationTarget(kind, target, context)
    const isFile = kind === 'configFile'
    const targets = [await prepareTarget(target, isFile ? 'file' : 'directory')]
    if (isFile) targets.push(await prepareTarget(`${target}.bak`, 'file'))
    const missing = missingSources(context)
    const warnings = missing.map((item) => `源不存在，索引引用仍保留（迁移根内的引用跟随重定位）：${item.sourcePath}`)
    const parent = path.dirname(target)
    await fs.mkdir(parent, { recursive: true })
    requireKind(inspectPath(parent), 'directory')
    const stage = await fs.mkdtemp(path.join(parent, `.${path.basename(target)}.wishloom-migrating-`))
    const copies = []
    let indexChanged = false
    try {
      copies.push(await copyVerified(source, path.join(stage, 'payload'), isFile ? 'file' : 'directory'))
      if (isFile) copies.push(await copyVerified(`${source}.bak`, path.join(stage, 'recovery'), 'file'))
      for (let i = 0; i < copies.length; i++) {
        const expectedSource = context.sources.find((item) => item.key === (i === 0 ? kind : 'configBackup'))
        if (Boolean(copies[i].original) !== Boolean(expectedSource.stat)) throw new Error(`操作期间源存在状态改变：${copies[i].source}`)
      }
      const rebased = isFile ? { changed: false } : await rebaseCopiedProjects(copies[0], kind, target, context)
      // The index lives in dataRoot, not projectsRoot. Only this commit metadata
      // may change there; project sources and external projects stay untouched.
      if (kind === 'projectsRoot' && rebased.changed && isWithin(inspectPath(source).physical, context.index.physical)) {
        throw new Error('项目源包含当前数据根索引，无法在保留旧源的同时单独迁移；先迁移数据根')
      }
      if (kind === 'dataRoot' && isWithin(inspectPath(source).physical, context.stable.physical)) {
        // Keep the active bootstrap file exactly where storagePathsFile() expects
        // it. The original tree otherwise remains unchanged; this one settings
        // file is the commit record needed to make restart use the copy.
        await fs.rm(path.join(copies[0].destination, path.relative(source, context.stable.path)), { force: true })
        copies[0].expected.delete(path.relative(source, context.stable.path).split(path.sep).join('/'))
      }
      for (const copy of copies) {
        assertSnapshot(copy.original, await snapshot(copy.source, copy.kind), copy.source)
        assertSnapshot(copy.expected, await snapshot(copy.destination, copy.kind), copy.destination)
      }
      assertTextUnchanged(context.index.path, context.index.text)
      assertTextUnchanged(context.stable.path, context.stable.text)
      let files = 0
      let bytes = 0
      for (let i = 0; i < copies.length; i++) {
        await publishTarget(copies[i], targets[i])
        const stats = snapshotStats(copies[i].expected)
        files += stats.files
        bytes += stats.bytes
      }
      // Check again after publication, before either live metadata file changes.
      for (const copy of copies) assertSnapshot(copy.original, await snapshot(copy.source, copy.kind), copy.source)
      assertTextUnchanged(context.index.path, context.index.text)
      assertTextUnchanged(context.stable.path, context.stable.text)
      if (kind === 'projectsRoot' && rebased.changed) {
        indexChanged = true
        await atomicWriteText(context.index.path, `${JSON.stringify(rebased.roots, null, 2)}\n`)
      }
      // The bootstrap manifest is the final commit point. The caller must freeze
      // new business IPCs and restart immediately after a changed result.
      writeStoragePathSettings({ [kind]: target })
      try { await fs.rm(stage, { recursive: true, force: true }) } catch (error) {
        warnings.push(`迁移已提交，但暂存清理失败：${stage}：${error.message}`)
      }
      return { changed: true, path: target, files, bytes, restartRequired: true, missingSources: missing, warnings }
    } catch (error) {
      return failWithCleanup(error, [
        ...(indexChanged ? [() => atomicWriteText(context.index.path, context.index.text)] : []),
        () => rollbackTargets(targets),
        () => fs.rm(stage, { recursive: true, force: true }),
      ])
    }
  })
}

function assertBackupTarget(backupDir, context) {
  const info = requireKind(inspectPath(backupDir), 'directory')
  for (const source of context.sources) {
    if (isWithin(source.physical, info.physical)) {
      throw new Error(`备份目录不能位于数据源内部或使用其别名：${source.path}`)
    }
  }
  return info
}

export function setBackupDirectory(rawPath) {
  if (operationBusy) throw new Error('已有存储操作正在进行')
  const backupDir = requireAbsolute(rawPath, '备份目录')
  const context = storageContext()
  assertBackupTarget(backupDir, context)
  assertTextUnchanged(context.stable.path, context.stable.text)
  writeStoragePathSettings({ backupDir })
  return backupDir
}

function collectBackupSources(context) {
  const directories = []
  for (const item of context.sources.filter((source) => source.stat && source.kind === 'directory')) {
    if (!directories.some((other) => samePath(other.physical, item.physical))) directories.push(item)
  }
  const topDirs = directories.filter((item) => !directories.some((other) =>
    !samePath(other.physical, item.physical) && isWithin(other.physical, item.physical)))
  const copies = topDirs.map((item, i) => ({ ...item, backupPath: `sources/dir-${String(i + 1).padStart(2, '0')}` }))
  let fileCount = 0
  const sources = context.sources.map((item) => {
    const base = { key: item.key, sourcePath: item.path, kind: item.kind, exists: Boolean(item.stat), projectId: item.projectId }
    if (!item.stat) return { ...base, backupPath: null, copy: false }
    const container = copies.find((other) => other.kind === 'directory' && isWithin(other.physical, item.physical))
    if (container) {
      const relative = path.relative(container.physical, item.physical).split(path.sep).join('/')
      return { ...base, backupPath: [container.backupPath, relative].filter(Boolean).join('/'), copy: item.key === container.key && samePath(item.physical, container.physical) }
    }
    // Numbered names prevent a config named storage-paths.json (or two external
    // config/recovery files with the same basename) from overwriting each other.
    let file = copies.find((other) => other.kind === 'file' &&
      (samePath(other.physical, item.physical) || sameNode(other.stat, item.stat)))
    const copy = !file
    if (!file) {
      file = { ...item, backupPath: `sources/file-${String(++fileCount).padStart(2, '0')}-${path.basename(item.path)}` }
      copies.push(file)
    }
    return { ...base, backupPath: file.backupPath, copy }
  })
  return { sources, copies }
}

export async function createManualBackup(rawBackupDir = '') {
  return withStorageOperation(async () => {
    const context = storageContext()
    const backupDir = requireAbsolute(rawBackupDir || context.active.backupDir, '备份目录')
    assertBackupTarget(backupDir, context)
    const { sources, copies: items } = collectBackupSources(context)
    const missing = missingSources(context)
    const warnings = missing.map((item) => `源不存在，清单保留了该引用但本次无法复制：${item.sourcePath}`)
    await fs.mkdir(backupDir, { recursive: true })
    assertBackupTarget(backupDir, context)
    const name = `${nowStamp()}-${randomUUID()}`
    const finalDir = path.join(backupDir, name)
    const stage = path.join(backupDir, `.${name}.partial`)
    assertBackupTarget(finalDir, context)
    if (await pathExists(finalDir)) throw new Error(`备份目标已存在：${finalDir}`)
    await fs.mkdir(stage, { mode: 0o700 })
    const copies = []
    let totalFiles = 0
    let totalBytes = 0
    try {
      for (const item of items) {
        const destination = path.join(stage, item.backupPath)
        await fs.mkdir(path.dirname(destination), { recursive: true })
        const copy = await copyVerified(item.path, destination, item.kind)
        if (!copy.original) throw new Error(`备份期间源消失，未完成备份：${item.path}`)
        copies.push({ ...copy, backupPath: item.backupPath })
        const stats = snapshotStats(copy.expected)
        totalFiles += stats.files
        totalBytes += stats.bytes
      }
      for (const item of context.sources) {
        const current = requireKind(inspectPath(item.path), item.kind)
        if (Boolean(current.stat) !== Boolean(item.stat)) throw new Error(`备份期间源存在状态改变：${item.path}`)
      }
      for (const copy of copies) {
        assertSnapshot(copy.original, await snapshot(copy.source, copy.kind), copy.source)
        assertSnapshot(copy.expected, await snapshot(copy.destination, copy.kind), copy.destination)
      }
      assertTextUnchanged(context.index.path, context.index.text)
      assertTextUnchanged(context.stable.path, context.stable.text)
      const manifest = {
        format: 1,
        status: missing.length ? 'completed-with-missing-sources' : 'complete',
        createdAt: new Date().toISOString(),
        files: totalFiles,
        bytes: totalBytes,
        sources,
        missingSources: missing,
        warnings,
        verification: {
          algorithm: 'sha256',
          entries: copies.flatMap((copy) => [...copy.expected].map(([relativePath, node]) => ({
            backupPath: [copy.backupPath, relativePath].filter(Boolean).join('/'), ...node,
          }))),
        },
      }
      const manifestText = `${JSON.stringify(manifest, null, 2)}\n`
      const manifestFile = path.join(stage, 'manifest.json')
      await fs.writeFile(manifestFile, manifestText, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      if (await fs.readFile(manifestFile, 'utf8') !== manifestText) throw new Error('备份清单写入校验失败')
      if (await pathExists(finalDir)) throw new Error(`备份目标已被占用，不会覆盖：${finalDir}`)
      await fs.rename(stage, finalDir)
      return { path: finalDir, files: totalFiles, bytes: totalBytes, missingSources: missing, warnings }
    } catch (error) {
      return failWithCleanup(error, [() => fs.rm(stage, { recursive: true, force: true })])
    }
  })
}
