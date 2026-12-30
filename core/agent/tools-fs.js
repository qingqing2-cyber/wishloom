/**
 * 「文件系统 / 插件正文 / 预设」这一套 —— **只有维护者（通用预设）能用**。
 *
 * 为什么单独一张表、而且制作与写作 Agent 一个都看不到：
 *   这三样动的是「这个软件的地基」。
 *   · 文件系统：写错一个路径就能把 userdata 里的项目全带走；
 *   · 插件正文：改的是正在被 require 的代码，改坏了整个软件起不来；
 *   · 预设：改的是 Agent 自己的人格 —— 制作 Agent 若能改自己的预设，
 *     它就能把「不许出图」改成「随便出图」，那道人墙就白设了。
 *   用户 m03544 的原话：「文件系统、插件/skill 正文都只让维护者这种通用预设操作，
 *   预设也可以只让让维护者这种通用预设操作，但是也只能改除了维护者之外的 agent 预设。」
 *
 * 两条硬规矩（写在这里，不靠人设提醒）：
 *   ① 预设的写操作一律拒绝 scope==='any' 的目标 —— 维护者不能改自己，也不能改
 *      别的通用预设。判据在 updatePreset / removePreset 里，这里再拦一次。
 *   ② 文件系统给的是**真权限**，所以危险动作（删目录、跑命令）都要求 confirm: true。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { dataRoot, projectFile, getProjectRoot } from '../store.js'
import { pluginsRoot } from '../plugins.js'
import { skillDirs, installDirFor } from './skills.js'
import { readSkillFiles, safeName } from '../skills-pack.js'
import {
  listPresets,
  scopeOf,
  addPreset,
  updatePreset,
  removePreset,
  setActivePreset,
  getActivePreset,
  activeByRunner,
  readPresetPrompt,
} from '../agent-presets.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

const clip = (s, n = 400) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 项目目录：相对路径的落脚点。 */
function projectDir(ctx) {
  const id = String(ctx?.projectId ?? '')
  if (!id) return dataRoot()
  // 2026-12-09（用户 m41212 截图：agent 去读 E:\AI短剧\userdata\C46 报 ENOENT）：
  // 原来这里硬拼 dataRoot()/projects/<id>，可这本书是用「自定义文件夹」打开的
  // （project-roots.json 把《神烦》指到 E:\AI小说文件\神烦），真实的正文/章纲根本不在
  // userdata 下 —— 于是相对路径全落到一个不存在的目录上。改成问 store 要真实根。
  try {
    const root = getProjectRoot(id)
    if (root && fs.existsSync(root)) return path.resolve(root)
  } catch {
    /* 问不到就退回老算法 */
  }
  try {
    return path.dirname(path.join(dataRoot(), 'projects', id, 'project.json'))
  } catch {
    return dataRoot()
  }
}

/**
 * 把用户/模型给的路径解析成绝对路径。
 * 相对路径先按项目目录算，不存在再按 userdata 算 —— 模型写 `导出/x.txt`
 * 时想的是项目里，写 `mcp/node_modules` 时想的是 userdata，两种都得认。
 */
function resolvePath(p, ctx, opts = {}) {
  const raw = String(p ?? '').trim()
  if (!raw) return ''
  // MCP 只读口子（ctx.mcp）：相对路径钉死在项目目录里，绝对路径与 ../ 越界一律拒绝。
  // 2026-12-19 审计：反向 MCP 之前直接放行绝对路径，配合本机端口可读任意本机文件。
  if (ctx?.mcp) {
    if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) return ''
    const root = path.resolve(projectDir(ctx))
    const abs = path.resolve(root, raw)
    if (abs !== root && !abs.startsWith(root + path.sep)) return ''
    return abs
  }
  if (path.isAbsolute(raw)) return path.normalize(raw)
  const inProj = path.resolve(projectDir(ctx), raw)
  if (fs.existsSync(inProj)) return inProj
  // 2026-12-19：写类工具（新建文件）的相对路径就是相对项目目录。以前新文件不存在会落到
  // dataRoot 根目录（write_file('note.txt') 写到数据根而不是项目里，项目里找不到）。
  // 读/列目录保持老行为：相对路径可能指数据根下的路径（比如 mcp/node_modules）。
  if (opts.forWrite && String(ctx?.projectId ?? '').trim()) return inProj
  return path.resolve(dataRoot(), raw)
}

/**
 * 危险目录黑名单：删/写这些地方要额外确认。
 *
 * 判据不是「敏感」，而是「删掉之后这个软件或这台机器就不好使了」：
 * 盘符根、userdata 根、应用根、Windows 目录、用户主目录。
 *
 * 分两档：
 *   · EXACT —— 只拦它本身。userdata 根与用户主目录必须这样：导出、写配置都要
 *     落在 userdata 下面，全拦掉的话工具就没法干活了。
 *   · TREE —— 连它下面所有东西一起拦。只有系统目录走这档：
 *     往 C:\Windows 里写一个文件就可能让整台机器起不来，没有正当用途。
 */
const GUARDED_EXACT = () => {
  const out = []
  const push = (p) => {
    try {
      if (p) out.push(path.resolve(p).toLowerCase())
    } catch {
      /* 无效路径直接跳过 */
    }
  }
  // 盘符根要拦「数据所在盘」和「当前工作目录所在盘」两个。
  // 原来只拦 cwd 那个盘：打包后 cwd 是快捷方式目录（可能在 C:），
  // 而 userdata 在 D:/E:，那个盘的根就漏在保护之外了。
  push(path.parse(dataRoot()).root)
  try { push(path.parse(process.cwd()).root) } catch { /* cwd 取不到就算了 */ }
  push(dataRoot())
  push(path.resolve(dataRoot(), '..'))
  if (process.env.SystemRoot) push(process.env.SystemRoot)
  if (process.env.USERPROFILE) push(process.env.USERPROFILE)
  return out
}

/** 连子树一起拦的目录。 */
const GUARDED_TREE = () => {
  const out = []
  try {
    if (process.env.SystemRoot) out.push(path.resolve(process.env.SystemRoot).toLowerCase())
  } catch {
    /* 没有就算了 */
  }
  return out
}

const under = (low, base) => low === base || low.startsWith(base.endsWith('\\') ? base : `${base}\\`)

function guarded(abs) {
  const low = path.resolve(abs).toLowerCase()
  for (const g of GUARDED_TREE()) {
    if (under(low, g)) return g
  }
  for (const g of GUARDED_EXACT()) {
    if (low === g) return g
    // 盘符根（C:\）没有父级，单独判
    if (/^[a-z]:\\?$/.test(g) && low === g.replace(/\\$/, '')) return g
  }
  return ''
}

/**
 * 这条命令是不是 PowerShell 语法（2026-12-26 实测：模型在 Windows 上直接写
 * `Get-ChildItem … | Where-Object { $_.Name … }`，交给 cmd.exe 会报「不是内部或外部命令」
 * 或直接退出码 5 且 stderr 为空 —— 模型看不到原因只会反复重试）。
 * 认出来就改用 powershell.exe 执行，并带 UTF-8 输出前缀避免中文乱码。
 */
export function looksPowerShellCommand(cmd) {
  const s = String(cmd || '').trim()
  if (!s) return false
  if (/^(Get|Set|New|Remove|Test|Join|Split|Select|Where|ForEach|Start|Stop|Copy|Move|Rename|Write|Out|Import|Export|Invoke|Measure|Sort|Group|ConvertTo|ConvertFrom)-/i.test(s)) return true
  if (/\|\s*(Where-Object|ForEach-Object|Select-Object|Sort-Object|Measure-Object)\b/i.test(s)) return true
  if (/\$_\.|\$env:[A-Za-z_]|-ErrorAction\b|-Recurse\b|-Path\b|-Directory\b/i.test(s)) return true
  return false
}

/** 跑一条命令。异步 spawn —— 同步会把这个 Electron 主进程卡死。 */
function run(cmd, args, { cwd, timeoutMs = 120000, env, shell } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    let child
    const finish = (code, note) => {
      if (done) return
      done = true
      resolve({ code, out: out.slice(-6000), err: err.slice(-6000), note: note || '' })
    }
    try {
      child = spawn(cmd, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: shell === undefined ? process.platform === 'win32' : Boolean(shell),
      })
    } catch (e) {
      return finish(-1, `起不来：${e?.message || e}`)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已经没了 */
      }
      finish(-1, `超过 ${Math.round(timeoutMs / 1000)} 秒还没结束，已经掐掉`)
    }, timeoutMs)
    child.stdout?.on('data', (b) => {
      out += b.toString('utf8')
    })
    child.stderr?.on('data', (b) => {
      err += b.toString('utf8')
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      finish(-1, `起不来：${e?.message || e}`)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish(code ?? -1, '')
    })
  })
}

/** 找一份已装插件（或 skill）的落盘位置。 */
function pluginDirOf(type, name) {
  const root = pluginsRoot(dataRoot())
  const dir = path.join(root, String(type || ''), String(name || ''))
  if (fs.existsSync(dir)) return dir
  // 单文件插件（node / tool / ext）带扩展名，界面上的名字就是文件名
  const one = path.join(root, String(type || ''), String(name || ''))
  for (const ext of ['.js', '.mjs', '.cjs']) {
    if (fs.existsSync(one + ext)) return one + ext
  }
  return ''
}

/** 找一份已装 skill 的目录。 */
function skillDirOf(name, ctx) {
  const want = safeName(name)
  const modes = [String(ctx?.projectMode || 'drama') === 'novel' ? 'novel' : 'drama', 'drama', 'novel']
  for (const m of [...new Set(modes)]) {
    for (const base of skillDirs(m)) {
      const dir = path.join(base, want)
      if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir
    }
  }
  return ''
}

export const FS_TOOLS = [
  // ---------------------------------------------------------------- 文件系统
  {
    name: 'list_dir',
    kind: 'read',
    label: '列目录',
    desc: '列一个目录下有什么（名字、是文件还是目录、大小、修改时间）。相对路径按项目目录算，找不到再按 userdata 算。用来「先看看有什么再动手」。',
    params: { path: '目录路径，不填就是项目目录', depth: '往下看几层，默认 1，最多 3' },
    run: async (ctx, a) => {
      const dir = resolvePath(a?.path || '.', ctx)
      const depth = Math.min(3, Math.max(1, Number(a?.depth) || 1))
      const walk = async (d, lv, out) => {
        let ents = []
        try {
          ents = await fsp.readdir(d, { withFileTypes: true })
        } catch (e) {
          out.push({ path: d, error: String(e?.message || e) })
          return
        }
        for (const e of ents.slice(0, 400)) {
          const abs = path.join(d, e.name)
          let size = 0
          let mtime = ''
          try {
            const st = await fsp.stat(abs)
            size = st.size
            mtime = new Date(st.mtimeMs).toISOString().slice(0, 19).replace('T', ' ')
          } catch {
            /* 读不到就算了 */
          }
          out.push({ path: abs, name: e.name, dir: e.isDirectory(), size, mtime })
          if (e.isDirectory() && lv < depth) await walk(abs, lv + 1, out)
        }
      }
      const out = []
      await walk(dir, 1, out)
      if (!out.length) return bad(`这个目录是空的，或者根本不存在：${dir}`)
      return ok(`${dir} 下 ${out.length} 项`, { dir, entries: out.slice(0, 200) })
    },
  },
  {
    name: 'read_file',
    kind: 'read',
    label: '读文件',
    desc: '读一个文本文件的内容。二进制文件会告诉你「这是二进制、多大」，不会把乱码灌进来。默认只读前 8000 字，够看清结构。',
    params: { path: '文件路径', offset: '从第几个字符开始，默认 0', limit: '读多少字，默认 8000' },
    run: async (ctx, a) => {
      const file = resolvePath(a?.path, ctx)
      if (!file) return bad('要给 path')
      try {
        const st = await fsp.stat(file)
        if (st.isDirectory()) return bad(`${file} 是个目录，用 list_dir 看它里面。`)
        const buf = await fsp.readFile(file)
        const head = buf.subarray(0, 4096)
        if (head.includes(0)) return bad(`${file} 是二进制文件（${st.size} 字节），读不出文本。`)
        const text = buf.toString('utf8')
        const off = Math.max(0, Number(a?.offset) || 0)
        const lim = Math.min(40000, Math.max(200, Number(a?.limit) || 8000))
        return ok(`${file}（共 ${text.length} 字，读到 ${off}~${Math.min(text.length, off + lim)}）`, {
          file,
          total: text.length,
          text: text.slice(off, off + lim),
          truncated: off + lim < text.length,
        })
      } catch (e) {
        // 2026-12-09（m41212）：模型报「读不了」时不知道自己在读哪 —— 把两处落脚目录都写清楚，
        // 它才不会接着去猜 E:\AI短剧\userdata\C46 这种路径。
        if (e?.code === 'ENOENT') {
          const raw = String(a?.path ?? '')
          if (!path.isAbsolute(raw)) {
            return bad(
              `没找到「${raw}」：先按项目目录 ${projectDir(ctx)} 找，没有再按 ${dataRoot()} 找，两边都没有。` +
                '用 ls 看目录，或者用 glob / grep 找。',
            )
          }
          return bad(`${file} 不存在。用 ls 看它上一级，或者 glob / grep 找。`)
        }
        return bad(`读不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'write_file',
    kind: 'write',
    label: '写文件',
    desc: '把文本写到文件里（父目录不存在会自动建）。append 填 true 就是追加。**写之前先 read_file 看一眼**，整份覆盖会把原有内容冲掉。路径不许落在盘符根 / userdata 根 / 系统目录上。',
    params: { path: '文件路径', text: '要写的内容（也认 content）', append: 'true 就是追加，默认覆盖' },
    run: async (ctx, a) => {
      const file = resolvePath(a?.path, ctx, { forWrite: true })
      if (!file) return bad('要给 path')
      // 模型有时写 content 而不是 text（跟别的工具混了）—— 两个都认，别让它白写一次。
      const text = String(a?.text ?? a?.content ?? '')
      if (text === '' && a?.text === undefined && a?.content === undefined) return bad('要给 text（要写的内容）')
      const g = guarded(file)
      if (g) return bad(`${file} 落在受保护的位置（${g}），不能直接写。换一个具体一点的路径。`)
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true })
        // Windows PowerShell 5.1 对「没有 BOM 的 .ps1」按系统 ANSI（GBK）解析 —— UTF-8 中文路径/人名全乱码报错，
        // 模型看不到 stderr 以为脚本能用而白耗步骤（2026-12-26 实测）。写/追加 .ps1 自动确保开头只有一个 UTF-8 BOM。
        const isPs1 = /\.ps1$/i.test(file)
        if (a?.append === true) {
          let needBom = false
          if (isPs1) {
            try {
              const ex = await fsp.readFile(file)
              needBom = ex.length === 0 || !(ex[0] === 0xEF && ex[1] === 0xBB && ex[2] === 0xBF)
            } catch { needBom = true }
          }
          const payload = needBom && !text.startsWith('﻿') ? `﻿${text}` : text
          await fsp.appendFile(file, payload, 'utf8')
        } else {
          const payload = isPs1 && !text.startsWith('﻿') ? `﻿${text}` : text
          await fsp.writeFile(file, payload, 'utf8')
        }
        const st = await fsp.stat(file)
        return ok(`${a?.append === true ? '追加' : '写入'} ${text.length} 字到 ${file}（现在 ${st.size} 字节）`, { file, bytes: st.size })
      } catch (e) {
        return bad(`写不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'edit_file',
    kind: 'write',
    label: '局部改文件',
    // 2026-12-19：WorkBuddy 专家原文里的 Edit 工具在许愿台没有对应物（只有整份覆盖的 write_file）。
    // 补一个真正的「按 old_string 精确替换」——也是维护者/专家都能安全改片段的手。
    desc: '把文件里的一段文本换成另一段：按 old_string 精确匹配（必须和文件里一字不差）。默认只换一处，匹配到多处会报错；replace_all 填 true 才全部替换。找不到原文本也会报错，不会瞎改。',
    params: {
      path: '文件路径',
      old_string: '要被替换的原文本（必须与文件里一字不差）',
      new_string: '替换成的新文本',
      replace_all: 'true = 替换所有匹配；默认 false（必须唯一匹配，否则报错）',
    },
    run: async (ctx, a) => {
      const file = resolvePath(a?.path, ctx, { forWrite: true })
      if (!file) return bad('要给 path')
      const oldS = a?.old_string
      const newS = a?.new_string
      if (typeof oldS !== 'string' || oldS === '') return bad('要给 old_string（要被替换的原文本，不能为空）')
      if (typeof newS !== 'string') return bad('要给 new_string（替换成的新文本，可以为空串）')
      if (oldS === newS) return bad('old_string 和 new_string 一模一样，不用改')
      const g = guarded(file)
      if (g) return bad(`${file} 落在受保护的位置（${g}），不能直接改。换一个具体一点的路径。`)
      let text
      try {
        text = await fsp.readFile(file, 'utf8')
      } catch (e) {
        return bad(`读不了：${e?.code === 'ENOENT' ? `${file} 不存在` : e?.message || e}`)
      }
      // 统计出现次数（按字面量切，不走正则，避免用户文本里的 . * 被当语法）
      const parts = text.split(oldS)
      const count = parts.length - 1
      if (count <= 0) return bad('文件里找不到 old_string 原文（要一字不差，包括缩进和换行）。先用 read_file 看一眼。')
      if (count > 1 && a?.replace_all !== true) {
        return bad(`old_string 在文件里出现了 ${count} 处，不唯一。多写几行上下文让它唯一，或填 replace_all:true 全部替换。`)
      }
      const changed = a?.replace_all === true ? count : 1
      const next = a?.replace_all === true ? parts.join(newS) : parts[0] + newS + parts.slice(1).join(oldS)
      try {
        await fsp.writeFile(file, next, 'utf8')
        return ok(`改了 ${changed} 处（${file}）`, { file, changed })
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'move_file',
    kind: 'write',
    label: '改名 / 移动',
    desc: '把一个文件或目录挪到新位置（同盘是改名，跨盘是复制后删）。目标已存在会拒，不会覆盖。',
    params: { from: '原路径', to: '新路径' },
    run: async (ctx, a) => {
      const src = resolvePath(a?.from, ctx)
      const dst = resolvePath(a?.to, ctx)
      if (!src || !dst) return bad('要给 from 和 to')
      if (guarded(src) || guarded(dst)) return bad('源或目标落在受保护的位置上，不能动。')
      if (fs.existsSync(dst)) return bad(`目标已存在：${dst}。先删掉它，或者换个名字。`)
      try {
        await fsp.mkdir(path.dirname(dst), { recursive: true })
        await fsp.rename(src, dst)
        return ok(`已把 ${src} 挪到 ${dst}`, { from: src, to: dst })
      } catch (e) {
        return bad(`挪不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'delete_file',
    kind: 'write',
    label: '删文件 / 删目录',
    desc: '删掉一个文件或**整个目录**（不可恢复）。必须传 confirm: true。盘符根、userdata 根、系统目录一律拒。删之前跟用户确认删的是哪一条。',
    params: { path: '要删的路径', confirm: '必须写 true' },
    run: async (ctx, a) => {
      if (a?.confirm !== true) return bad('要删必须传 confirm: true —— 这一步不可恢复，先跟用户确认。')
      const p = resolvePath(a?.path, ctx)
      if (!p) return bad('要给 path')
      const g = guarded(p)
      if (g) return bad(`${p} 是受保护的位置（${g}），不能删。`)
      try {
        const st = await fsp.stat(p)
        await fsp.rm(p, { recursive: st.isDirectory(), force: false })
        return ok(`已删 ${st.isDirectory() ? '目录' : '文件'}：${p}`, { path: p })
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'run_command',
    kind: 'write',
    label: '跑一条命令',
    desc: '在指定目录跑一条命令，把 stdout / stderr 收回来（各留最后 6000 字）。默认超时 120 秒。Windows 下可以直接写 PowerShell 命令（Get-ChildItem / Where-Object / $_ 这类会自动改用 PowerShell 执行，中文输出不乱码）；node / npm / git 等普通命令照常。**这是真执行**：装依赖、跑脚本、git 都靠它；也能删东西，所以动手前把命令原样念给用户听。',
    params: {
      command: '要跑的命令（整条，例如 npm install -g foo）',
      cwd: '在哪个目录跑，不填项目目录',
      timeoutMs: '超时毫秒数，默认 120000',
    },
    run: async (ctx, a) => {
      const cmd = String(a?.command ?? '').trim()
      if (!cmd) return bad('要给 command')
      const cwd = resolvePath(a?.cwd || '.', ctx)
      const timeoutMs = Math.min(1800000, Math.max(1000, Number(a?.timeoutMs) || 120000))
      try {
        const st = await fsp.stat(cwd)
        if (!st.isDirectory()) return bad(`${cwd} 不是目录。`)
      } catch {
        return bad(`工作目录不存在：${cwd}`)
      }
      // Windows：PowerShell 语法自动换 powershell.exe 跑（cmd.exe 不认这些 cmdlet）；
      // 输出前缀把控制台编码切成 UTF-8，中文不再乱码。普通命令仍走 cmd（node/npm/git 的 PATH 行为不变）。
      const win = process.platform === 'win32'
      const usePs = win && looksPowerShellCommand(cmd)
      const psCmd = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${cmd}`
      const psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd]
      let r = usePs
        ? await run('powershell.exe', psArgs, { cwd, timeoutMs, shell: false })
        : await run(cmd, [], { cwd, timeoutMs })
      let via = usePs ? '（按 PowerShell 执行）' : ''
      // Electron 里 cmd.exe 偶发「退出码 5 + stdout/stderr 全空」：同一句改用 PowerShell 再试一次，
      // 宁可多一跳，也别让模型对着空错误瞎猜。
      if (!usePs && win && r.code === 5 && !r.out && !r.err) {
        const r2 = await run('powershell.exe', psArgs, { cwd, timeoutMs: Math.min(timeoutMs, 90000), shell: false })
        if (r2.code === 0 || r2.out || r2.err) { r = r2; via = '（cmd 起不来，已改用 PowerShell）' }
      }
      const okRun = r.code === 0
      const head = okRun ? `跑完了（退出码 0）${via}` : `没跑成（退出码 ${r.code}${r.note ? '，' + r.note : ''}）${via}`
      return {
        ok: okRun,
        summary: `${head}：${cmd.slice(0, 80)}`,
        code: r.code,
        note: r.note,
        cwd,
        stdout: clip(r.out, 6000),
        stderr: clip(r.err, 6000),
      }
    },
  },

  // ------------------------------------------------------------ 插件 / skill 正文
  {
    name: 'read_plugin_body',
    kind: 'read',
    label: '读插件正文',
    desc: '读一份已装插件的源码正文。type 是 node / tool / ext / skill / agent；name 是界面上那个名字。改之前必须先读 —— 否则你不知道自己改的是什么。',
    params: { type: '插件类型：node / tool / ext / skill / agent', name: '插件名', maxChars: '读多少字，默认 12000' },
    run: async (ctx, a) => {
      const type = String(a?.type ?? '').trim()
      const name = String(a?.name ?? '').trim()
      if (!type || !name) return bad('要给 type 和 name')
      const p = pluginDirOf(type, name)
      if (!p) return bad(`没找到 ${type}/${name}。先用 list_plugins 看装了什么。`)
      try {
        const st = await fsp.stat(p)
        if (st.isDirectory()) {
          const files = await fsp.readdir(p)
          return ok(`${type}/${name} 是个目录，里面 ${files.length} 个文件`, { path: p, dir: true, files: files.slice(0, 100) })
        }
        const text = await fsp.readFile(p, 'utf8')
        const max = Math.min(40000, Math.max(1000, Number(a?.maxChars) || 12000))
        return ok(`${type}/${name}（${text.length} 字）`, { path: p, total: text.length, text: text.slice(0, max), truncated: text.length > max })
      } catch (e) {
        return bad(`读不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'write_plugin_body',
    kind: 'write',
    label: '改插件正文',
    desc: '覆盖或局部替换一份插件的源码。给了 find 就是「把这唯一一处 old 换成 new」（find 必须恰好出现一次，否则拒）；不给 find 就是整份覆盖。改完用 reload_plugin 让它生效。**改坏会起不来** —— 先 read_plugin_body 看清，再改。',
    params: {
      type: '插件类型：node / tool / ext',
      name: '插件名',
      text: '整份新内容（不给 find 时必填）',
      find: '要替换的那一段原文（必须唯一）',
      replace: '替换成什么',
    },
    run: async (ctx, a) => {
      const type = String(a?.type ?? '').trim()
      const name = String(a?.name ?? '').trim()
      if (!type || !name) return bad('要给 type 和 name')
      const p = pluginDirOf(type, name)
      if (!p) return bad(`没找到 ${type}/${name}。`)
      try {
        const st = await fsp.stat(p)
        if (st.isDirectory()) return bad(`${type}/${name} 是目录型插件，正文在里面的具体文件里 —— 用 read_file / write_file 直接改那个文件。`)
        const find = a?.find === undefined ? '' : String(a.find)
        if (find) {
          const old = await fsp.readFile(p, 'utf8')
          const n = old.split(find).length - 1
          if (n === 0) return bad('find 这段在文件里找不到 —— 一个字都别猜，先 read_plugin_body 把原文读回来。')
          if (n > 1) return bad(`find 这段出现了 ${n} 次，不是唯一的。多写几个字把它锁到一处。`)
          const next = old.replace(find, String(a?.replace ?? ''))
          await fsp.writeFile(p, next, 'utf8')
          return ok(`已替换 ${type}/${name} 的一处（${find.length} 字 → ${String(a?.replace ?? '').length} 字）`, { path: p })
        }
        const text = String(a?.text ?? '')
        if (!text.trim()) return bad('要么给 text（整份覆盖），要么给 find + replace。')
        await fsp.writeFile(p, text, 'utf8')
        return ok(`已整份覆盖 ${type}/${name}（${text.length} 字）`, { path: p })
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'read_skill_body',
    kind: 'read',
    label: '读 skill 正文',
    desc: '读一份已装 skill 的全部文件（SKILL.md + 附带脚本）。文本给正文，二进制给 base64 前若干字符。改 skill 之前必须先读。',
    params: { name: 'skill 名' },
    run: async (ctx, a) => {
      const name = String(a?.name ?? '').trim()
      if (!name) return bad('要给 name')
      const dir = skillDirOf(name, ctx)
      if (!dir) return bad(`没找到 skill「${name}」。先用 list_skills 看装了哪些。`)
      try {
        // readSkillFiles(name, root) 读的是 root/name —— 所以 root 要传 skill 目录的上一级
        const files = readSkillFiles(path.basename(dir), path.dirname(dir))
        return ok(`skill「${name}」共 ${files.length} 个文件`, {
          dir,
          files: files.map((f) => ({ path: f.path, encoding: f.encoding, content: clip(f.content, 12000) })),
        })
      } catch (e) {
        return bad(`读不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'write_skill_body',
    kind: 'write',
    label: '改 skill 正文',
    desc: '写一份 skill 里的某个文件（相对 skill 目录，例如 SKILL.md 或 scripts/run.py）。目录不存在会自动建；只能写进这份 skill 自己的目录里，不能写到别处。',
    params: { name: 'skill 名', file: '相对路径，例如 SKILL.md', text: '要写的内容' },
    run: async (ctx, a) => {
      const name = String(a?.name ?? '').trim()
      const rel = String(a?.file ?? '').trim()
      if (!name || !rel) return bad('要给 name 和 file')
      if (rel.includes('..') || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return bad('file 必须是 skill 目录内的相对路径，不许带 .. 或盘符。')
      const dir = skillDirOf(name, ctx) || path.join(installDirFor(String(ctx?.projectMode || 'drama') === 'novel' ? 'novel' : 'drama'), safeName(name))
      try {
        const abs = path.join(dir, rel)
        await fsp.mkdir(path.dirname(abs), { recursive: true })
        await fsp.writeFile(abs, String(a?.text ?? ''), 'utf8')
        return ok(`已写 ${name}/${rel}（${String(a?.text ?? '').length} 字）`, { file: abs })
      } catch (e) {
        return bad(`写不了：${e?.message || e}`)
      }
    },
  },

  // ------------------------------------------------------------------- 预设
  {
    name: 'list_presets',
    kind: 'read',
    label: '列预设',
    desc: '列出全部 agent 预设：id、名字、归属（scope）、是不是内置、当前在用哪个。scope=any 的是「通用预设」（维护者这一类），两个模式共用一份；其余是某个模式专属。',
    params: {},
    run: async () => {
      try {
        const root = dataRoot()
        const by = activeByRunner(root)
        const items = listPresets(root).map((p) => {
          const sc = scopeOf(p)
          // 通用预设两个模式共用一个坑，所以在任一模式里被选中都算「在用」
          const on = sc === 'any' ? by.maker === p.id || by.novel === p.id : by[sc] === p.id
          return {
            id: p.id,
            name: p.name,
            scope: sc,
            builtin: Boolean(p.builtin),
            active: on,
            description: clip(p.description, 160),
          }
        })
        const act = getActivePreset(root, '') || null
        return ok(`共 ${items.length} 个预设`, { presets: items, active: act?.id || '' })
      } catch (e) {
        return bad(`列不出来：${e?.message || e}`)
      }
    },
  },
  {
    name: 'switch_preset',
    kind: 'write',
    label: '切换预设',
    desc: '把某个预设设为「在用」。切的是专属预设就只影响它那个模式；切的是通用预设（scope=any）就两个模式一起换。切之前跟用户说一句 —— 这会改变接下来谁在干活。',
    params: { preset: '预设 id 或名字' },
    run: async (ctx, a) => {
      const key = String(a?.preset ?? a?.id ?? '').trim()
      if (!key) return bad('要给 preset')
      try {
        const root = dataRoot()
        const all = listPresets(root)
        const hit = all.find((p) => p.id === key) || all.find((p) => p.name === key)
        if (!hit) return bad(`没有这个预设：${key}`)
        setActivePreset(root, hit.id)
        const sc = scopeOf(hit)
        return ok(`已切到「${hit.name}」${sc === 'any' ? '（通用预设，两个模式一起换）' : ''}`, { presetId: hit.id, scope: sc })
      } catch (e) {
        return bad(`切不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'read_preset',
    kind: 'read',
    label: '读预设正文',
    desc: '读一个预设的人设正文（那段提示词）。改之前先读。',
    params: { preset: '预设 id 或名字' },
    run: async (ctx, a) => {
      const key = String(a?.preset ?? a?.id ?? '').trim()
      if (!key) return bad('要给 preset')
      try {
        const root = dataRoot()
        const hit = listPresets(root).find((p) => p.id === key) || listPresets(root).find((p) => p.name === key)
        if (!hit) return bad(`没有这个预设：${key}`)
        const text = readPresetPrompt(root, hit.id) || ''
        return ok(`「${hit.name}」正文 ${text.length} 字`, {
          presetId: hit.id,
          scope: scopeOf(hit),
          builtin: Boolean(hit.builtin),
          text: clip(text, 20000),
        })
      } catch (e) {
        return bad(`读不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'add_preset',
    kind: 'write',
    label: '新建预设',
    desc: '新建一个 agent 预设。scope=drama / novel 就是给那个模式专用。**不能建通用预设（scope=any）** —— 通用预设归用户自己在预设页里管，你建了也改不动，只会留一堆谁也收拾不了的东西。',
    params: { name: '预设名', scope: 'drama / novel，默认 drama', description: '一句话说明它是干什么的', prompt: '人设正文（那段提示词）' },
    run: async (ctx, a) => {
      const name = String(a?.name ?? '').trim()
      if (!name) return bad('要给 name')
      const sc = String(a?.scope ?? 'drama').trim() || 'drama'
      if (!['drama', 'novel', 'any'].includes(sc)) return bad(`scope 只能是 drama / novel，你给的是 ${sc}`)
      if (sc === 'any') {
        return bad('不能新建通用预设（scope=any）—— 通用预设两个模式共用、而且建完就改不动了。要加通用的，请让用户在预设页里手动加。')
      }
      try {
        const p = addPreset(dataRoot(), {
          name,
          scope: sc,
          description: String(a?.description ?? ''),
          prompt: String(a?.prompt ?? ''),
        })
        return ok(`已建预设「${p.name}」（${p.id}，${sc === 'any' ? '通用' : sc === 'novel' ? '小说' : '短剧'}）`, { presetId: p.id, scope: sc })
      } catch (e) {
        return bad(`建不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'update_preset',
    kind: 'write',
    label: '改预设',
    desc: '改一个预设的名字 / 说明 / 人设正文 / 归属。**只能改专属预设（scope 是 drama 或 novel），通用预设一律拒绝** —— 这是用户定的规矩：维护者不能改自己，也不能改别的通用预设。',
    params: { preset: '预设 id 或名字', patch: '要改的字段：name / description / prompt / scope' },
    run: async (ctx, a) => {
      const key = String(a?.preset ?? a?.id ?? a?.name ?? '').trim()
      if (!key) return bad('要给 preset')
      // 容错：模型常把 name / description / prompt 直接摊在顶层，忘了包 patch。
      let patch = a?.patch
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        const rest = { ...(a || {}) }
        delete rest.preset
        delete rest.id
        delete rest.name
        patch = Object.keys(rest).length ? rest : null
      }
      if (!patch) return bad('要给 patch 对象（或者把要改的字段直接写在参数里）')
      try {
        const root = dataRoot()
        const hit = listPresets(root).find((p) => p.id === key) || listPresets(root).find((p) => p.name === key)
        if (!hit) return bad(`没有这个预设：${key}`)
        if (scopeOf(hit) === 'any') {
          return bad(`「${hit.name}」是通用预设（scope=any），不能改 —— 通用预设两边共用，改它等于同时改了两个模式的 Agent。要动它请让用户自己在预设页里改。`)
        }
        if (patch.scope && scopeOf({ scope: String(patch.scope) }) === 'any') {
          return bad('不能把一个专属预设改成通用预设 —— 那样它会变成两个模式共用、而且之后谁也改不回来。')
        }
        const p = updatePreset(root, hit.id, patch)
        return ok(`已改预设「${p.name}」：${Object.keys(patch).join('、')}`, { presetId: p.id })
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'remove_preset',
    kind: 'write',
    label: '删预设',
    desc: '删掉一个预设。**只能删专属预设（drama / novel），通用预设和内置预设一律拒绝**。删之前跟用户确认。',
    params: { preset: '预设 id 或名字', confirm: '必须写 true' },
    run: async (ctx, a) => {
      if (a?.confirm !== true) return bad('要删预设必须传 confirm: true —— 先跟用户确认删的是哪一个。')
      const key = String(a?.preset ?? a?.id ?? '').trim()
      if (!key) return bad('要给 preset')
      try {
        const root = dataRoot()
        const hit = listPresets(root).find((p) => p.id === key) || listPresets(root).find((p) => p.name === key)
        if (!hit) return bad(`没有这个预设：${key}`)
        if (scopeOf(hit) === 'any') return bad(`「${hit.name}」是通用预设，不能删。`)
        if (hit.builtin) return bad(`「${hit.name}」是内置预设，删不掉 —— 只能改它的正文。`)
        removePreset(root, hit.id)
        return ok(`已删预设「${hit.name}」（${hit.id}）`)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
]

/**
 * 搜索类工具：grep / glob。
 *
 * 2026-12-09 用户 m41212：小说 Agent 想找「第46章在哪」，软件里没有 grep/glob，
 * 它只能一章一章 read —— 一次会话读几十个文件、慢且烧上下文，还读错目录。
 * 这两个是只读的，所以不走维护者那道门（MAINTAIN_ONLY），三个模式都能用。
 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', 'dist', 'dist-final', 'dist-final2', 'dist-final4', 'vendor', '__pycache__', '.cache'])

/** 简单 glob → 正则：支持 ** / * / ?。 */
function globToRe(pat) {
  const s = String(pat || '**/*').replace(/\\/g, '/')
  let out = '^'
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '*') {
      if (s[i + 1] === '*') {
        out += '.*'
        i += 1
        if (s[i + 1] === '/') i += 1
      } else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else if ('.+^${}()|[]\\'.includes(ch)) out += '\\' + ch
    else out += ch
  }
  return new RegExp(out + '$', 'i')
}

/** 走树收文件；跳过依赖/构建目录，最多 maxFiles 个。 */
async function walkFiles(root, { maxFiles = 3000, maxDepth = 8 } = {}) {
  const out = []
  const walk = async (dir, lv) => {
    if (out.length >= maxFiles || lv > maxDepth) return
    let ents = []
    try {
      ents = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      if (out.length >= maxFiles) return
      if (e.name.startsWith('.') && e.isDirectory()) continue
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name.toLowerCase())) continue
        await walk(abs, lv + 1)
      } else out.push(abs)
    }
  }
  await walk(root, 1)
  return out
}

/** 文本判断：前 4KB 有 NUL 就当二进制。 */
async function looksBinary(file) {
  try {
    const fh = await fsp.open(file, 'r')
    const buf = Buffer.alloc(4096)
    const { bytesRead } = await fh.read(buf, 0, 4096, 0)
    await fh.close()
    return buf.subarray(0, bytesRead).includes(0)
  } catch {
    return true
  }
}

export const SEARCH_TOOLS = [
  {
    name: 'grep',
    kind: 'read',
    label: '搜内容',
    desc:
      '在一个目录里搜文本（默认整个项目目录）。pattern 是正则；include 限定文件名（如 *.md、正文.md）；返回「文件 / 第几行 / 那一行内容」。' +
      '想找「某章在哪、哪段写了什么」就用它，别一章一章 read。',
    params: {
      pattern: '要搜的内容（正则，纯文字也行）',
      path: '在哪个目录里搜，不填就是项目目录',
      include: '只搜这些文件名，支持逗号分隔或多个 *.md，默认全是文本文件',
      ignoreCase: 'true 忽略大小写，默认 true',
      limit: '最多返回多少处，默认 60',
      maxFiles: '最多翻多少个文件，默认 3000',
    },
    run: async (ctx, a) => {
      const pat = String(a?.pattern ?? a?.query ?? a?.q ?? '').trim()
      if (!pat) return bad('要给 pattern（要搜的内容）')
      let re
      try {
        re = new RegExp(pat, a?.ignoreCase === false ? '' : 'i')
      } catch {
        re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      }
      const root = resolvePath(a?.path || '.', ctx)
      const limit = Math.min(300, Math.max(1, Number(a?.limit) || 60))
      const inc = String(a?.include || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => globToRe(x.includes('/') ? x : '**/' + x))
      const files = await walkFiles(root, { maxFiles: Math.min(20000, Number(a?.maxFiles) || 3000) })
      const matches = []
      let scanned = 0
      for (const f of files) {
        if (matches.length >= limit) break
        if (inc.length && !inc.some((r) => r.test(f.replace(/\\/g, '/')))) continue
        if (await looksBinary(f)) continue
        scanned += 1
        let text = ''
        try {
          text = await fsp.readFile(f, 'utf8')
        } catch {
          continue
        }
        const lines = text.split(/\r?\n/)
        for (let i = 0; i < lines.length && matches.length < limit; i += 1) {
          if (re.test(lines[i])) {
            matches.push({ file: f, line: i + 1, text: lines[i].trim().slice(0, 200) })
          }
        }
      }
      if (!matches.length) {
        return ok(`在 ${scanned} 个文本文件里没找到「${pat}」。换个词，或者用 list_dir 看看目录结构。`, { matches: [], scanned })
      }
      return ok(
        `${root} 下找到 ${matches.length} 处（翻了 ${scanned} 个文本文件）` + (matches.length >= limit ? '，已经到上限' : ''),
        { root, matches, scanned },
      )
    },
  },
  {
    name: 'glob',
    kind: 'read',
    label: '按名字找文件',
    desc: '按文件名模式找文件（如 **/*.md、第*章/正文.md、*.json），默认在项目目录下找。找文件用这个，比 list_dir 一层层翻快。',
    params: { pattern: '文件名模式，默认 **/*', path: '从哪个目录开始，不填就是项目目录', limit: '最多返回多少个，默认 120' },
    run: async (ctx, a) => {
      const pat = String(a?.pattern || '**/*').trim()
      const root = resolvePath(a?.path || '.', ctx)
      const limit = Math.min(500, Math.max(1, Number(a?.limit) || 120))
      const re = globToRe(pat)
      const files = await walkFiles(root, { maxFiles: 20000 })
      const hits = []
      for (const f of files) {
        const rel = path.relative(root, f).replace(/\\/g, '/')
        if (re.test(rel) || re.test(f.replace(/\\/g, '/'))) {
          hits.push({ path: f, rel })
          if (hits.length >= limit) break
        }
      }
      if (!hits.length) return ok(`${root} 下没有匹配「${pat}」的文件`, { root, files: [] })
      return ok(`${root} 下 ${hits.length} 个文件匹配「${pat}」` + (hits.length >= limit ? '，已经到上限' : ''), { root, files: hits })
    },
  },
]
