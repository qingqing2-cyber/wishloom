/**
 * 数据根目录 —— 全仓唯一一份「数据放哪」的判断。
 *
 * 为什么单独拆一个文件（2026-12-05）：
 *   `core/store.js` 里的 `homeRoot()` 会先探「软件目录/userdata 能不能真写进去」，
 *   不可写时退到 `%APPDATA%/许愿台`。但账号库（豆包 / 可灵 / 账号状态）、
 *   flow 轨迹、动效风格的用户层文档这几个模块**不能 import store.js**
 *   （`local-paths.js`、`novel-fs.js` 都依赖 store，反向依赖会成环，
 *   而且顶层取值会在循环里命中 TDZ），于是它们各自抄了一份
 *   `process.env.MANJU_STUDIO_HOME || join(APP_ROOT,'userdata')` ——
 *   少了「可写探测」这一步。
 *
 *   后果只在安装版上出现：装进 `C:\Program Files\...` 之后软件目录只读，
 *   store 那边正确地退到了 %APPDATA%，这几处却仍然往 asar/Program Files 里
 *   `mkdirSync`，于是「登录账号存不住」「轨迹写不出」这类问题只发生在用户机器上，
 *   开发机永远复现不了。
 *
 *   所以把这段判断抽成**零依赖**模块：谁要数据根就来拿，不必 import store。
 *   store.js 现在也 re-export 这里的实现，保证全仓只有一套优先级。
 */

import { mkdirSync, writeFileSync, unlinkSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { readStoragePathSettings } from './storage-paths.js'

/** 软件根目录（core/ 的上一层）。打包成 asar 时同样成立。 */
export const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 探一次「这个目录能不能真写进去」。
 *
 * 用 mkdir + 写一个探针文件判断，比 accessSync(W_OK) 可靠：
 * Windows 上 ACL 会让 accessSync 给出假阳性。
 */
/**
 * 探一次「这个目录能不能真写进去」。
 *
 * 用 mkdir + 写一个探针文件判断，比 accessSync(W_OK) 可靠：
 * Windows 上 ACL 会让 accessSync 给出假阳性。
 *
 * 2026-12-06 审计：原来只测「能建文件、能删文件」。可全仓的保存都是
 * **先写临时文件、再 rename 覆盖目标**（`store.writeProject`、`manuscript`、
 * `skills-pack` 全这样），而 rename 覆盖已存在的文件是另一回事 ——
 * 目标只读、被杀软锁住、或者目录在只允许创建不允许改名的网络盘上时，
 * 建文件那步会成功、rename 那步才 EPERM。于是探测给出「可写」，
 * 真正保存时却失败，而且报错发生在用户已经写了半小时之后。
 *
 * 所以这里补一次 rename 探测：建两个探针，改名覆盖，再删掉。
 * 成本是一次 write + 一次 rename，跟 homeRoot() 的缓存配合后每个目录只跑一次。
 */
export function canWriteDir(dir) {
  const a = join(dir, '.write-probe')
  const b = join(dir, '.write-probe-2')
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(a, 'ok')
    writeFileSync(b, 'ok')
    // rename 覆盖：这是保存路径真正依赖的操作
    renameSync(b, a)
    return true
  } catch {
    return false
  } finally {
    // 不管成功失败都收拾干净；删不掉也不影响结论（下次探测会覆盖同名文件）
    try { unlinkSync(a) } catch { /* 本来就没建成 */ }
    try { unlinkSync(b) } catch { /* 已被 rename 掉 */ }
  }
}

/** 探测结果缓存 —— homeRoot() 每次拼路径都会调用，不能每次都碰磁盘。
 *  只缓存「某个目录能不能写」这个探测结论，不缓存 MANJU_STUDIO_HOME：
 *  测试会在用例之间切那个环境变量，缓存住就会串味（实测 11 个用例因此失败）。
 *  用 Map 而不是单值：便携版和安装版要分别记住自己的探测结果。 */
const writableCache = new Map()
export function canWriteCached(dir) {
  if (!writableCache.has(dir)) writableCache.set(dir, canWriteDir(dir))
  return writableCache.get(dir)
}

/**
 * 便携版（electron-builder `portable` target）真正该放数据的地方。
 *
 * 坑：portable 的 exe 启动时会把自己**解压到 %TEMP%\\<随机目录>** 再运行，
 * 所以 `APP_ROOT`（= asar 所在目录）指向的是那个临时目录 —— 它当然可写，
 * 于是 userdata 会落在临时目录里，**用户一关程序数据全没**，而且便携版
 * 「拷走整个文件夹」的预期也落空。
 *
 * electron-builder 会把原始 exe 所在目录通过 `PORTABLE_EXECUTABLE_DIR` 传进来，
 * 这里优先用它：数据跟着 exe 走，拷 U 盘/换机器一起搬。
 * 那个目录不可写（放在只读盘、Program Files、光盘）时返回 null，交回上层退到 %APPDATA%。
 */
function portableHome() {
  const dir = process.env.PORTABLE_EXECUTABLE_DIR
  if (!dir) return null
  const target = join(dir, 'userdata')
  return canWriteCached(target) ? target : null
}

/**
 * 数据根。优先级：
 *   1. MANJU_STUDIO_HOME 环境变量（测试/多开/临时沙箱用，poc 脚本都靠它隔离）
 *   2. 便携版：exe 旁边的 userdata/（见 portableHome()，不能用 APP_ROOT，那是临时解压目录）
 *   3. 软件目录下的 userdata/（绿色版/开发机：整个目录一起备份/迁移）
 *   4. 软件目录不可写时（安装版装在 Program Files）→ %APPDATA%/许愿台
 */
export function homeRoot() {
  // 运行测试或明确指定数据根时完全隔离用户级路径设置，避免测试串到真实数据。
  const envHome = process.env.MANJU_STUDIO_HOME
  if (envHome) return envHome

  const configured = readStoragePathSettings().dataRoot
  if (configured) return configured

  const portable = portableHome()
  if (portable) return portable

  if (canWriteCached(join(APP_ROOT, 'userdata'))) return join(APP_ROOT, 'userdata')

  // 软件目录只读：退到用户漫游目录。这里不 import electron，
  // 好让 core 层在纯 Node 环境（测试、poc 脚本）下也能跑。
  const roaming =
    process.env.APPDATA ||
    process.env.XDG_CONFIG_HOME ||
    join(homedir(), '.config')
  return join(roaming, '许愿台')
}

export function dataRoot() {
  return homeRoot()
}

export function projectsRoot() {
  if (process.env.MANJU_STUDIO_HOME) return join(dataRoot(), 'projects')
  return readStoragePathSettings().projectsRoot || join(dataRoot(), 'projects')
}

/** 测试用：清掉可写探测缓存（切了 MANJU_STUDIO_HOME 之后想重探时调用）。 */
export function resetWriteProbe() {
  writableCache.clear()
}

/**
 * 「首选目录能写就用它，不能写就退到数据根下的同名子目录」。
 *
 * 为什么需要它（2026-12-06 审计）：装 skill 包 / 装插件这类操作**要往软件目录里写文件**。
 * 开发机、绿色版、便携版都能写，一切正常；可一旦装进 `C:\Program Files\...`，
 * 软件目录就只读（asar 更不可能写），于是「导入 Skill 包」必失败，而且报的是
 * `EPERM: operation not permitted, mkdir 'C:\Program Files\...\skills-novel\xxx'`
 * —— 用户看不出这是权限问题，只会以为软件坏了。
 *
 * 所以落点改成动态的：能写就写软件目录（跟仓库/程序一起走，方便用户自己翻），
 * 不能写就退到 `<数据根>/<sub>`（安装版是 `%APPDATA%\许愿台\<sub>`），
 * 而 skills.js 的 skillDirs() 本来就会扫 `<数据根>/plugins/skill*`，
 * 这里退到的目录必须也在扫描范围内 —— 所以 sub 用 `plugins/skill` / `plugins/skill-novel`。
 */
export function writableOrDataRoot(preferred, sub) {
  if (preferred && canWriteCached(preferred)) return preferred
  return join(dataRoot(), sub)
}
