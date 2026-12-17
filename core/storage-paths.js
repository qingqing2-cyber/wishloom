import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const KEYS = new Set(['dataRoot', 'projectsRoot', 'configFile', 'backupDir'])

/**
 * Small bootstrap manifest kept outside all user-selectable storage locations.
 * Moving config.json or the data root therefore cannot make path overrides vanish.
 */
export function storagePathsFile() {
  const override = String(process.env.MANJU_STORAGE_PATHS_FILE || '').trim()
  if (override) return resolve(override)
  const profileRoot = process.env.APPDATA || process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(profileRoot, '许愿台', 'storage-paths.json')
}

function validObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function readStoragePathSettings({ strict = false } = {}) {
  const file = storagePathsFile()
  try {
    const raw = validObject(JSON.parse(readFileSync(file, 'utf8')))
    const out = {}
    for (const key of KEYS) {
      const value = typeof raw[key] === 'string' ? raw[key].trim() : ''
      if (value && isAbsolute(value)) out[key] = resolve(value)
    }
    return out
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    if (strict) throw new Error(`读取路径设置失败：${file}：${error?.message || error}`)
    return {}
  }
}

export function writeStoragePathSettings(patch) {
  const current = readStoragePathSettings({ strict: true })
  const next = { ...current }
  for (const [key, value] of Object.entries(patch || {})) {
    if (!KEYS.has(key)) throw new Error(`不支持的路径设置：${key}`)
    if (value == null || value === '') {
      delete next[key]
      continue
    }
    const text = String(value).trim()
    if (!isAbsolute(text)) throw new Error(`${key} 必须是绝对路径`)
    next[key] = resolve(text)
  }

  const file = storagePathsFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* temp may not have been created */ }
    throw new Error(`写入路径设置失败：${file}：${error?.message || error}`)
  }
  return next
}

export function storagePathSettingKeys() {
  return [...KEYS]
}

export function storagePathSettingsFileExists() {
  return existsSync(storagePathsFile())
}
